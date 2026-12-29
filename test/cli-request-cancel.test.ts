/**
 * CLI-level cancellation (#636, AC#6).
 *
 * The adapter-level abort is already proven in `test/ai-provider.test.ts:413-431`.
 * What was never proven is the CLI half: that a real `palee` process, sitting in a
 * request against a peer that never answers, stops when the user hits ctrl-c or
 * closes stdin (EOF) instead of waiting out the 30 s deadline.
 *
 * Driven through the CLI path on purpose: an in-process test would prove the helper,
 * not that `config test-connection` actually passes the signal.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { PALEE_ARGV } from './palee-cli';

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function cancelEnv(configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PALEE_CONFIG_DIR: configDir,
    // The notice stamp rewrites config.json on the success paths, and a temp config
    // dir on a Windows runner sits outside the profile the #316 guard checks.
    PALEE_ALLOW_INSECURE_CONFIG_DIR: '1',
  };
  delete env.PALEE_API_KEY;
  delete env.PALEE_JSON;
  delete env.PALEE_CANCEL_ON_EOF;
  return env;
}

function writeEndpointConfig(dir: string, baseUrl: string): void {
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ baseUrl, apiKey: 'testkey-cancel-1a2b3c', model: 'test-model' }),
    'utf8'
  );
}

/**
 * Spawns the CLI with a 10 s hard stop so a regression that ignores cancellation
 * costs ten seconds instead of the 30 s deadline.
 */
function spawnCli(
  args: string[],
  configDir: string,
  stdio: ['pipe' | 'ignore' | number, 'pipe', 'pipe'],
  cancelOnEof = false
): { child: ChildProcess; result: Promise<CliResult> } {
  const env = cancelEnv(configDir);
  if (cancelOnEof) env.PALEE_CANCEL_ON_EOF = '1';
  const child = spawn(process.execPath, [...PALEE_ARGV, ...args], {
    cwd: path.resolve(__dirname, '..'),
    env,
    stdio,
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  // An already-closed pipe or a kill can surface EPIPE; teardown must not crash the test.
  child.stdin?.on('error', () => {});
  const bailout = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const result = new Promise<CliResult>((resolve) => {
    child.on('close', (code) => {
      clearTimeout(bailout);
      child.stdin?.destroy();
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
  return { child, result };
}

describe('a ctrl-c during a provider request cancels it (#636 AC#6)', () => {
  let tempDir = '';
  let server: http.Server;
  let base = '';
  const sockets = new Set<import('node:net').Socket>();

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cancel-'));
    // A peer that accepts the request and never answers: the child is only released
    // by an abort or by its own deadline, which is exactly the distinction under test.
    server = http.createServer((_req, _res) => {
      // Deliberately no writeHead/end.
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('SIGINT aborts the in-flight request and exits 5 without waiting 30 s', {
    // Measured on Windows: with handlers installed for SIGINT/SIGTERM/SIGBREAK, a
    // spawned child is terminated by the OS (`signal=SIGINT`, handler never runs), so
    // this can only be proven where signals are real. CI runs it on Linux; the
    // composition and the signal plumbing are covered platform-independently in
    // test/cli-provider-probe.test.ts.
    skip:
      process.platform === 'win32'
        ? 'Windows cannot deliver SIGINT to a spawned child; proven in CI on Linux'
        : false,
  }, async () => {
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeEndpointConfig(configDir, base);

    const startedAt = Date.now();
    const { child, result } = spawnCli(['config', 'test-connection'], configDir, ['pipe', 'pipe', 'pipe']);

    // Interrupt only once the request is actually in flight: the handler is
    // installed immediately before the call, and a runner slow enough to still be
    // booting at 500 ms would die from the default disposition instead.
    let interrupted = false;
    const interrupt = (): void => {
      if (interrupted) return;
      interrupted = true;
      child.kill('SIGINT');
    };
    const onRequest = (): void => {
      server.off('request', onRequest);
      setTimeout(interrupt, 50);
    };
    server.on('request', onRequest);
    // Backstop for the case where the child never reaches the wire at all.
    const interrupter = setTimeout(interrupt, 5_000);
    const outcome = await result;
    clearTimeout(interrupter);
    server.off('request', onRequest);
    const elapsed = Date.now() - startedAt;

    assert.strictEqual(outcome.status, 5, `expected the I/O class; got ${outcome.status}\n${outcome.stdout}${outcome.stderr}`);
    assert.match(outcome.stderr, /cancelled/i, 'the failure must say it was cancelled, not that it timed out');
    assert.ok(elapsed < 10_000, `the process waited ${elapsed} ms; cancellation did not happen`);
  });

  test('closing stdin (EOF) aborts the in-flight request and exits 5 without waiting 30 s', async () => {
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeEndpointConfig(configDir, base);

    const startedAt = Date.now();
    const { child, result } = spawnCli(['config', 'test-connection'], configDir, ['pipe', 'pipe', 'pipe'], true);
    let requested = false;
    const onRequest = (): void => {
      server.off('request', onRequest);
      requested = true;
      // EOF is the cancellation signal: close our side of the child's stdin once the
      // request is on the wire and its scope is listening.
      child.stdin?.end();
    };
    server.on('request', onRequest);
    // Backstop: if the child never reaches the wire, close stdin once it has booted so
    // the test fails on status/elapsed rather than hanging.
    const eofFallback = setTimeout(() => child.stdin?.end(), 5_000);
    const outcome = await result;
    clearTimeout(eofFallback);
    server.off('request', onRequest);
    const elapsed = Date.now() - startedAt;

    assert.ok(requested, 'the request must reach the server before stdin closes');
    assert.strictEqual(outcome.status, 5, `expected the I/O class; got ${outcome.status}\n${outcome.stdout}${outcome.stderr}`);
    assert.match(outcome.stderr, /cancelled/i, 'EOF must report cancellation, not a timeout');
    assert.ok(elapsed < 10_000, `the process waited ${elapsed} ms; EOF cancellation did not happen`);
  });

  test('EOF cancels the second of two consecutive probes on the same pipe', async () => {
    // A real process.stdin defers stopping its native read after pause(). A
    // PassThrough cannot reproduce that race between successive requests.
    const script = `
      const { probeProvider } = require('./src/cli/provider-probe.ts');
      const config = { baseUrl: 'https://gw.example/v1', apiKey: 'test-key' };
      (async () => {
        await probeProvider(config, {
          transport: async () => Response.json({ choices: [{ message: { content: 'OK' } }] }),
        });
        await probeProvider(config, {
          timeoutMs: 2000,
          transport: (_, { signal }) => new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
            process.stdout.write('ready');
          }),
        });
      })().catch(err => console.error(err.message));
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...cancelEnv(tempDir), PALEE_CANCEL_ON_EOF: '1' },
      timeout: 10_000,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.stdout.once('data', () => child.stdin.end());
    const status = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    assert.strictEqual(status, 0, stderr);
    assert.match(stderr, /cancelled/i);
  });

  test('closing stdin under --json keeps stdout empty and reports a JSON cancellation error', async () => {
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeEndpointConfig(configDir, base);

    const startedAt = Date.now();
    const { child, result } = spawnCli(
      ['config', 'test-connection', '--json'],
      configDir,
      ['pipe', 'pipe', 'pipe'],
      true
    );
    const onRequest = (): void => {
      server.off('request', onRequest);
      setTimeout(() => child.stdin?.end(), 50);
    };
    server.on('request', onRequest);
    const eofFallback = setTimeout(() => child.stdin?.end(), 5_000);
    const outcome = await result;
    clearTimeout(eofFallback);
    server.off('request', onRequest);
    const elapsed = Date.now() - startedAt;

    assert.strictEqual(outcome.status, 5, `expected the I/O class; got ${outcome.status}\n${outcome.stdout}${outcome.stderr}`);
    assert.strictEqual(outcome.stdout.trim(), '', 'machine mode must not print a document on failure');
    const lines = outcome.stderr.split(/\r?\n/).filter((line) => line.trim() !== '');
    assert.ok(lines.length >= 1, 'an error object must be emitted');
    const parsed = lines.map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch (err: unknown) {
        return assert.fail(`every stderr line must be JSON: ${line} (${String(err)})`);
      }
    });
    assert.ok(
      parsed.some((obj) => typeof obj.error === 'string' && /cancelled/i.test(obj.error)),
      `expected a JSON cancellation error, got: ${outcome.stderr}`
    );
    assert.ok(elapsed < 10_000, `the process waited ${elapsed} ms; EOF cancellation did not happen`);
  });

  async function withOkServer(
    body: (baseUrl: string, hits: () => number) => Promise<void>
  ): Promise<void> {
    let hits = 0;
    const okServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        hits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
      });
    });
    await new Promise<void>((resolve) => okServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(okServer.address() as AddressInfo).port}`;
    try {
      await body(baseUrl, () => hits);
    } finally {
      okServer.closeAllConnections();
      await new Promise<void>((resolve) => okServer.close(() => resolve()));
    }
  }

  test('default spawnSync stdin is already closed when the probe starts', () => {
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeEndpointConfig(configDir, base);
    // The parent cannot serve HTTP while blocked inside spawnSync. Install a
    // successful, abort-aware transport in the child and leave stdio at its default.
    const preload = `
      import { setTimeout } from 'node:timers/promises';
      globalThis.fetch = async (_url, { signal }) => {
        await setTimeout(50, undefined, { signal });
        return Response.json({ choices: [{ message: { content: 'OK' } }] });
      };
    `;
    for (const cancelOnEof of [false, true]) {
      const env = cancelEnv(configDir);
      if (cancelOnEof) env.PALEE_CANCEL_ON_EOF = '1';
      const result = spawnSync(process.execPath, [
        '--import', 'data:text/javascript,' + encodeURIComponent(preload),
        ...PALEE_ARGV, 'config', 'test-connection',
      ], { env, encoding: 'utf8', timeout: 10_000 });
      assert.ifError(result.error);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Provider reachable/);
    }
  });

  test('a shared stdin pipe is left alone unless dedicated to cancellation', async () => {
    await withOkServer(async (baseUrl, hits) => {
      const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
      writeEndpointConfig(configDir, baseUrl);
      // Like a shell loop, pass our input descriptor to the CLI, then read it
      // after the CLI exits. Buffered bytes inside the CLI would be lost here.
      const wrapper = `
        require('node:child_process').execFileSync(process.execPath, process.argv.slice(1), {
          stdio: ['inherit', 'pipe', 'inherit'], timeout: 10000
        });
        process.stdin.pipe(process.stdout);
      `;
      const child = spawn(process.execPath, ['-e', wrapper, '--', ...PALEE_ARGV, 'config', 'test-connection'], {
        env: cancelEnv(configDir), timeout: 15000,
      });
      const record = 'a record for the parent\n';
      child.stdin.end(record);
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
      assert.strictEqual(status, 0);
      assert.strictEqual(output, record);
      assert.strictEqual(hits(), 1);
    });
  });

  test('stdin set to ignore (NUL / /dev/null) is not treated as EOF', async () => {
    await withOkServer(async (baseUrl, hits) => {
      const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
      writeEndpointConfig(configDir, baseUrl);
      const { result } = spawnCli(['config', 'test-connection', '--json'], configDir, ['ignore', 'pipe', 'pipe'], true);
      const outcome = await result;
      assert.strictEqual(outcome.status, 0, `${outcome.stdout}${outcome.stderr}`);
      assert.strictEqual(hits(), 1, 'the provider was contacted');
      assert.strictEqual(JSON.parse(outcome.stdout).reachable, true);
      assert.doesNotMatch(outcome.stderr, /cancelled/i);
      assert.doesNotMatch(outcome.stderr, /timed out/i);
    });
  });

  test('stdin redirected from an empty regular file is not treated as EOF', async () => {
    await withOkServer(async (baseUrl, hits) => {
      const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
      writeEndpointConfig(configDir, baseUrl);
      const emptyFile = path.join(
        tempDir,
        `empty-stdin-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
      );
      fs.writeFileSync(emptyFile, '');
      const fd = fs.openSync(emptyFile, 'r');
      try {
        const { result } = spawnCli(['config', 'test-connection'], configDir, [fd, 'pipe', 'pipe'], true);
        const outcome = await result;
        assert.strictEqual(outcome.status, 0, `${outcome.stdout}${outcome.stderr}`);
        assert.strictEqual(hits(), 1, 'the provider was contacted');
        assert.match(outcome.stdout, /Provider reachable/);
        assert.doesNotMatch(outcome.stderr, /cancelled/i);
        assert.doesNotMatch(outcome.stderr, /timed out/i);
      } finally {
        fs.closeSync(fd);
      }
    });
  });
});
