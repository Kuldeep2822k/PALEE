/**
 * Privacy-notice wiring in the CLI (#636 AC#7).
 *
 * Two things are proven here. The contract table is unit-tested elsewhere; this file
 * proves the *wiring* — the notice is shown before the first request to an endpoint,
 * recorded so it is not repeated, and shown again when the endpoint changes — and that
 * `loadConfig()` does not drop the stamp, which rebuilds configs from an allowlist and
 * would otherwise erase the consent record on the next write.
 *
 * The second half pins the review hardening (#636): the stamp is best-effort (lock,
 * read or write failures warn and the request still runs), the locked reload is strict
 * so a config that turns malformed while waiting for the lock is never replaced by a
 * stamp-only object, and the Windows profile-location guard skips rewriting a
 * stored-key config outside the profile.
 */

import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { PALEE_ARGV } from './palee-cli';
import configCommand, { shouldSkipNoticeStamp } from '../src/cli/config';
import type { NodeError } from '../src/types/errors';

function run(
  args: string[],
  configDir: string
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PALEE_CONFIG_DIR: configDir,
      // The temp config dir on a Windows runner sits outside the user profile, which
      // the #316 guard refuses for key storage. Normal runs opt out; the guard tests
      // below clear it explicitly.
      PALEE_ALLOW_INSECURE_CONFIG_DIR: '1',
    };
    delete env.PALEE_API_KEY;
    delete env.PALEE_JSON;
    delete env.PALEE_CANCEL_ON_EOF;
    const child = spawn(process.execPath, [...PALEE_ARGV, ...args], {
      cwd: path.resolve(__dirname, '..'),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

const writeConfig = (dir: string, baseUrl: string): void => {
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ model: 'test-model', baseUrl, apiKey: 'testkey-notice-4c7e21' }),
    'utf8'
  );
};

const readConfig = (dir: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;

/**
 * A stub completion endpoint.
 *
 * @param onRequest - Runs as the request lands, before the reply is written. A test
 * that asserts on state captured here is asserting on what was true *at send time*,
 * which is the only way to tell "notice, then request" from "request, then notice".
 */
const completionServer = (onRequest?: () => void): http.Server =>
  http.createServer((_req, res) => {
    onRequest?.();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });

const listen = async (target: http.Server): Promise<string> => {
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
};

const close = async (target: http.Server): Promise<void> => {
  target.closeAllConnections();
  await new Promise<void>((resolve) => target.close(() => resolve()));
};

describe('privacy notice wiring (#636 AC#7)', () => {
  let tempDir = '';
  let server: http.Server;
  let base = '';
  let requestCount = 0;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-notice-'));
    server = completionServer(() => { requestCount += 1; });
    base = await listen(server);
  });

  after(async () => {
    await close(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('the first request to an endpoint is preceded by the notice, and the stamp persists', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    // The endpoint reads the config itself when the request arrives, so the ordering
    // is observed instead of inferred from stderr after the child exits: a notice that
    // moved after the probe would still leave both the text and the stamp behind.
    let stampAtRequest: unknown;
    let originAtRequest: unknown;
    const endpoint = completionServer(() => {
      const atSend = readConfig(dir);
      stampAtRequest = atSend.aiPrivacyNoticeSeen;
      originAtRequest = atSend.aiPrivacyNoticeOrigin;
    });
    const endpointBase = await listen(endpoint);
    try {
      writeConfig(dir, endpointBase);

      const result = await run(['config', 'test-connection'], dir);

      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(
        stampAtRequest,
        true,
        'the notice must be recorded before the request is sent, not after it returns'
      );
      assert.strictEqual(
        originAtRequest,
        endpointBase,
        'the stamp in place at send time must name the endpoint actually called'
      );
      assert.match(result.stderr, /Privacy notice/, 'the notice must be shown before the request');
      assert.match(result.stderr, /Authorization header/, 'it must say what actually leaves');

      const saved = readConfig(dir);
      assert.strictEqual(saved.aiPrivacyNoticeSeen, true, 'showing the notice must be recorded');
      assert.strictEqual(saved.aiPrivacyNoticeOrigin, endpointBase);
    } finally {
      await close(endpoint);
    }
  });

  test('a second run against the same endpoint does not repeat the notice', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeConfig(dir, base);
    assert.strictEqual((await run(['config', 'test-connection'], dir)).status, 0);

    const second = await run(['config', 'test-connection'], dir);

    assert.strictEqual(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /Privacy notice/, 'once per endpoint, not once per run');
  });

  test('pointing the client at a different endpoint shows the notice again', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeConfig(dir, base);
    assert.strictEqual((await run(['config', 'test-connection'], dir)).status, 0);

    const other = completionServer();
    try {
      const otherBase = await listen(other);
      // Keep the existing stamp: the point of this test is a changed origin, not a
      // missing acknowledgement. Rewriting the file wholesale would test `first-run`.
      const previous = readConfig(dir);
      fs.writeFileSync(
        path.join(dir, 'config.json'),
        JSON.stringify({ ...previous, baseUrl: otherBase }),
        'utf8'
      );

      const result = await run(['config', 'test-connection'], dir);

      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, /Privacy notice/, 'a new endpoint is a new disclosure');
      assert.strictEqual(readConfig(dir).aiPrivacyNoticeOrigin, otherBase);
    } finally {
      await close(other);
    }
  });

  test('the notice is shown even when the request then fails', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    // Nothing listens on port 1: the request fails, but the disclosure already happened.
    writeConfig(dir, 'http://127.0.0.1:1/v1');

    const result = await run(['config', 'test-connection'], dir);

    assert.strictEqual(result.status, 5, result.stderr);
    assert.match(result.stderr, /Privacy notice/, 'an unreachable endpoint is still a disclosure');
  });

  test('a corrupt config is not overwritten by the notice stamp', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    const corrupt = `{ "model": "test-model", "baseUrl": "${base}/v1", }`;
    fs.writeFileSync(path.join(dir, 'config.json'), corrupt, 'utf8');
    const requestsBefore = requestCount;

    const result = await run(['config', 'test-connection'], dir);

    assert.strictEqual(
      result.status,
      2,
      `a corrupt config leaves no usable endpoint (usage error); got ${result.status}\n${result.stdout}${result.stderr}`
    );
    assert.match(result.stderr, /Corrupted configuration/, 'the forgiving loader keeps its existing warning');
    assert.strictEqual(
      fs.readFileSync(path.join(dir, 'config.json'), 'utf8'),
      corrupt,
      'the unreadable file must survive so the user can repair it'
    );
    assert.strictEqual(requestCount, requestsBefore, 'nothing may be sent to the endpoint named in corrupt bytes');
  });

  test('a read-only config directory warns but still reaches the provider', {
    skip:
      process.platform === 'win32'
        ? 'chmod is a no-op on Windows'
        : process.getuid?.() === 0
          ? 'root ignores directory permissions'
          : false,
  }, async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-ro-'));
    writeConfig(dir, base);
    const requestsBefore = requestCount;
    fs.chmodSync(dir, 0o500);
    try {
      const result = await run(['config', 'test-connection'], dir);
      assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /Privacy notice/, 'the disclosure happened before the failed stamp');
      assert.match(result.stderr, /Could not record the privacy notice/, 'the unwritable stamp is warned about');
      assert.match(result.stdout, /Provider reachable/);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.strictEqual(requestCount, requestsBefore + 1, 'the provider was still contacted');
  });

  test('a config write keeps the acknowledgement and its origin', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        model: 'first-model',
        baseUrl: base,
        aiPrivacyNoticeSeen: true,
        aiPrivacyNoticeOrigin: 'http://127.0.0.1:1',
      }),
      'utf8'
    );

    const result = await run(['config', 'set-model', 'second-model'], dir);

    assert.strictEqual(result.status, 0, result.stderr);
    const saved = readConfig(dir);
    assert.strictEqual(saved.model, 'second-model');
    assert.strictEqual(saved.aiPrivacyNoticeSeen, true, 'the acknowledgement must survive the reload');
    assert.strictEqual(saved.aiPrivacyNoticeOrigin, 'http://127.0.0.1:1');
  });
});

describe('notice stamping failures and Windows ACL guard (#636 review)', () => {
  let tempDir = '';
  let stdout: string[] = [];
  let stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalFetch = globalThis.fetch;
  let savedEnv: Record<string, string | undefined> = {};
  let savedExitCode: typeof process.exitCode = 0;
  let savedPlatform: PropertyDescriptor | undefined;
  const ENV_KEYS = [
    'PALEE_CONFIG_DIR',
    'PALEE_ALLOW_INSECURE_CONFIG_DIR',
    'PALEE_API_KEY',
    'PALEE_JSON',
    'USERPROFILE',
    'LOCALAPPDATA',
  ];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-notice-stamp-'));
    savedEnv = {};
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    savedExitCode = process.exitCode;
    savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    stdout = [];
    stderr = [];
    console.log = (...args: unknown[]) => { stdout.push(args.map(String).join(' ')); };
    console.error = (...args: unknown[]) => { stderr.push(args.map(String).join(' ')); };
    process.exitCode = 0;
    delete process.env.PALEE_API_KEY;
    delete process.env.PALEE_JSON;
    // The temp config dir on a Windows runner sits outside the profile; normal stamping
    // tests must reach the write path, so opt out by default. Guard tests clear it.
    process.env.PALEE_ALLOW_INSECURE_CONFIG_DIR = '1';
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    globalThis.fetch = originalFetch;
    process.exitCode = savedExitCode;
    if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform);
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function freshConfigDir(): string {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    process.env.PALEE_CONFIG_DIR = dir;
    return dir;
  }

  function seedConfig(dir: string, config: Record<string, unknown>): string {
    const text = JSON.stringify(config);
    fs.writeFileSync(path.join(dir, 'config.json'), text, 'utf8');
    return text;
  }

  test('both output modes report the measured provider round trip', async (t) => {
    seedConfig(freshConfigDir(), { baseUrl: 'https://gw.example/v1', model: 'demo' });
    let clock = 100;
    t.mock.method(performance, 'now', () => clock);
    globalThis.fetch = async () => {
      clock += 1234;
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    };
    await configCommand('test-connection', undefined, { json: true, stdin: null });
    assert.strictEqual(JSON.parse(stdout.join('')).latency_ms, 1234);
    stdout.length = 0;
    await configCommand('test-connection', undefined, { json: false, stdin: null });
    assert.match(stdout.join('\n'), /Reply:\s+OK \(1234 ms\)/);
  });

  function leftoverEntries(dir: string): string[] {
    return fs.readdirSync(dir).filter((name) => name !== 'config.json');
  }

  function stubFetchOk(): string[] {
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      calls.push(typeof input === 'string' ? input : String(input));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return calls;
  }

  function patchFs(key: string, replacement: unknown): () => void {
    const target = fs as unknown as Record<string, unknown>;
    const original = target[key];
    target[key] = replacement;
    return () => {
      target[key] = original;
    };
  }

  function fsError(code: string): NodeError {
    const err = new Error(`${code}: injected fault`) as NodeError;
    err.code = code;
    return err;
  }

  function defineWindowsPlatform(): () => void {
    assert.ok(savedPlatform !== undefined, 'process.platform must have a descriptor');
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    return () => {
      if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform);
    };
  }

  function pinProfileOutside(): void {
    process.env.USERPROFILE = 'C:\\Users\\fixture-alice';
    process.env.LOCALAPPDATA = 'C:\\Users\\fixture-alice\\AppData\\Local';
  }

  /**
   * Patches `fs.openSync` so the first `config.lock` creation rewrites `config.json`
   * with `replacement` before the lock is acquired: the deterministic form of a
   * concurrent write landing while this command waits for the lock.
   */
  function overwriteConfigAtLockAcquisition(
    configPath: string,
    lockPath: string,
    replacement: string
  ): { restore: () => void; overwrites: () => number } {
    const realOpen = fs.openSync;
    let overwrites = 0;
    const restore = patchFs('openSync', (...args: unknown[]) => {
      const [target, flags] = args;
      if (overwrites === 0 && target === lockPath && flags === 'wx') {
        overwrites += 1;
        fs.writeFileSync(configPath, replacement, 'utf8');
      }
      return Reflect.apply(realOpen, fs, args);
    });
    return { restore, overwrites: () => overwrites };
  }

  const CORRUPT_VARIANTS: ReadonlyArray<[string, string]> = [
    ['truncated JSON with an apiKey', '{"apiKey":"testkey-corrupt-5a4b3c"'],
    ['a lone brace', '{'],
    ['empty content', ''],
    ['JSON null', 'null'],
    ['a JSON array', '[]'],
    ['whitespace only', '   \n'],
  ];

  for (const [label, corrupt] of CORRUPT_VARIANTS) {
    test(`a config that turns malformed during the lock wait is warned about and left untouched (${label})`, async () => {
      const dir = freshConfigDir();
      seedConfig(dir, {
        baseUrl: 'https://gw.example/v1',
        apiKey: 'testkey-original-1a2b3c',
        model: 'test-model',
        vaultPath: '/vault',
      });
      const calls = stubFetchOk();
      const configPath = path.join(dir, 'config.json');
      const overwrite = overwriteConfigAtLockAcquisition(
        configPath,
        path.join(dir, 'config.lock'),
        corrupt
      );
      try {
        await configCommand('test-connection', undefined, { json: false, stdin: null });
      } finally {
        overwrite.restore();
      }

      assert.strictEqual(overwrite.overwrites(), 1, 'the locked acquisition must have observed the overwrite');
      assert.strictEqual(process.exitCode, 0, 'a skipped stamp must not fail a successful probe');
      assert.strictEqual(calls.length, 1, 'the provider request still runs');
      assert.strictEqual(fs.readFileSync(configPath, 'utf8'), corrupt, 'corrupt bytes must be untouched');
      assert.deepStrictEqual(leftoverEntries(dir), [], 'no lock or temp file may remain');
      const errText = stderr.join('\n');
      assert.match(errText, /Privacy notice/, 'the notice is still shown');
      assert.match(errText, /Could not record the privacy notice/, 'the skipped stamp is warned about');
      assert.doesNotMatch(errText, /Corrupted configuration/, 'the strict locked read reports its own warning');
      assert.doesNotMatch(errText, /testkey-corrupt/, 'corrupt content must never reach stderr');
      assert.match(stdout.join('\n'), /Provider reachable/);
    });
  }

  test('a concurrent valid config written during the lock wait keeps every field and gains the stamp', async () => {
    const dir = freshConfigDir();
    seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-original-1a2b3c',
      model: 'original-model',
    });
    const calls = stubFetchOk();
    const configPath = path.join(dir, 'config.json');
    const raced = {
      vaultPath: '/raced-vault',
      aiProvider: 'gemini',
      model: 'raced-model',
      baseUrl: 'https://raced.example/v1',
      apiKey: 'testkey-raced-9f8e7d',
      futureSettings: { profiles: ['a', 'b'], enabled: false },
      aiPrivacyNoticeSeen: false,
      aiPrivacyNoticeOrigin: 'https://old.example',
    };
    const overwrite = overwriteConfigAtLockAcquisition(
      configPath,
      path.join(dir, 'config.lock'),
      JSON.stringify(raced)
    );
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
    } finally {
      overwrite.restore();
    }

    assert.strictEqual(overwrite.overwrites(), 1, 'the locked acquisition must have observed the overwrite');
    assert.strictEqual(process.exitCode, 0);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(
      calls[0],
      'https://gw.example/v1/chat/completions',
      'the request uses the settings resolved before the lock, not the raced file'
    );
    const saved = readConfig(dir);
    assert.deepStrictEqual(saved, {
      ...raced,
      aiPrivacyNoticeSeen: true,
      aiPrivacyNoticeOrigin: 'https://gw.example',
    }, 'only the notice fields should change, even if a newer client added settings');
    assert.deepStrictEqual(leftoverEntries(dir), [], 'no lock or temp file may remain');
    assert.match(stderr.join('\n'), /Privacy notice/);
  });

  test('a locked read failure warns and continues without writing the stamp', async () => {
    const dir = freshConfigDir();
    const original = seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-original-1a2b3c',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const configPath = path.join(dir, 'config.json');
    const realRead = fs.readFileSync;
    let configReads = 0;
    const restore = patchFs('readFileSync', (...args: unknown[]) => {
      const [target] = args;
      if (typeof target === 'string' && target === configPath) {
        configReads += 1;
        if (configReads >= 2) throw fsError('EACCES');
      }
      return Reflect.apply(realRead, fs, args);
    });
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
    } finally {
      restore();
    }

    assert.ok(configReads >= 2, 'the locked strict read must have been attempted');
    assert.strictEqual(process.exitCode, 0);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), original, 'a failed read must not rewrite the file');
    assert.deepStrictEqual(leftoverEntries(dir), [], 'no lock or temp file may remain');
    const errText = stderr.join('\n');
    assert.match(errText, /Privacy notice/);
    assert.match(errText, /Could not record the privacy notice/);
    assert.doesNotMatch(errText, /testkey-original-1a2b3c/);
  });

  test('a lock failure while stamping warns, still probes, and leaves the config untouched', async () => {
    const dir = freshConfigDir();
    const original = seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-secret-7a6b5c',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const realOpen = fs.openSync;
    let lockFailures = 0;
    const restore = patchFs('openSync', (...args: unknown[]) => {
      const [target, flags] = args;
      if (typeof target === 'string' && target.endsWith('config.lock') && flags === 'wx') {
        lockFailures += 1;
        throw fsError('EACCES');
      }
      return Reflect.apply(realOpen, fs, args);
    });
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
    } finally {
      restore();
    }

    assert.ok(lockFailures >= 1, 'the injected lock fault must have fired');
    assert.strictEqual(process.exitCode, 0, 'a lock failure during stamping must not abort the diagnostic');
    assert.strictEqual(calls.length, 1, 'the provider request still runs');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), original);
    assert.deepStrictEqual(leftoverEntries(dir), [], 'no lock or temp file may remain');
    const errText = stderr.join('\n');
    assert.match(errText, /Privacy notice/, 'the notice precedes the warning');
    assert.match(errText, /Warning: Could not record the privacy notice/);
    assert.doesNotMatch(errText, /testkey-secret-7a6b5c/);
    assert.match(stdout.join('\n'), /Provider reachable/);
  });

  test('a config write failure while stamping warns, still probes, and leaves the config untouched', async () => {
    const dir = freshConfigDir();
    const original = seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-secret-8b7c6d',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const realOpen = fs.openSync;
    let writeFailures = 0;
    const restore = patchFs('openSync', (...args: unknown[]) => {
      const [target] = args;
      if (typeof target === 'string' && target.includes('.tmp.')) {
        writeFailures += 1;
        throw fsError('EROFS');
      }
      return Reflect.apply(realOpen, fs, args);
    });
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
    } finally {
      restore();
    }

    assert.ok(writeFailures >= 1, 'the injected write fault must have fired');
    assert.strictEqual(process.exitCode, 0);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), original);
    assert.deepStrictEqual(leftoverEntries(dir), [], 'no lock or temp file may remain');
    const errText = stderr.join('\n');
    assert.match(errText, /Privacy notice/);
    assert.match(errText, /Warning: Could not record the privacy notice/);
    assert.doesNotMatch(errText, /testkey-secret-8b7c6d/);
  });

  test('--json keeps stdout one document and emits the stamp warning as its own JSON line', async () => {
    const dir = freshConfigDir();
    seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-secret-json-1a2b',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const realOpen = fs.openSync;
    let lockFailures = 0;
    const restore = patchFs('openSync', (...args: unknown[]) => {
      const [target, flags] = args;
      if (typeof target === 'string' && target.endsWith('config.lock') && flags === 'wx') {
        lockFailures += 1;
        throw fsError('EACCES');
      }
      return Reflect.apply(realOpen, fs, args);
    });
    try {
      await configCommand('test-connection', undefined, { json: true, stdin: null });
    } finally {
      restore();
    }

    assert.ok(lockFailures >= 1, 'the injected lock fault must have fired');
    assert.strictEqual(process.exitCode, 0);
    assert.strictEqual(calls.length, 1);
    const outLines = stdout.join('\n').trim().split(/\r?\n/).filter((line) => line.trim() !== '');
    assert.strictEqual(outLines.length, 1, 'stdout carries exactly one JSON document');
    const doc = JSON.parse(outLines[0] ?? '') as Record<string, unknown>;
    assert.strictEqual(doc.status, 'ok');
    assert.strictEqual(doc.reachable, true);

    const errLines = stderr.join('\n').split(/\r?\n/).filter((line) => line.trim() !== '');
    const parsed = errLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(parsed.some((obj) => typeof obj.notice === 'string'), 'the notice is one JSON line');
    const warnings = parsed.filter((obj) => typeof obj.warning === 'string');
    assert.strictEqual(warnings.length, 1, 'exactly one warning JSON line');
    assert.match(String(warnings[0]?.warning), /Could not record the privacy notice/);
    assert.ok(parsed.every((obj) => !('error' in obj)), 'a successful probe emits no error object');
    assert.ok(!stderr.join('\n').includes('testkey-secret-json-1a2b'), 'the key never reaches stderr');
  });

  test('shouldSkipNoticeStamp skips only Windows stored-key configs outside the profile', (t) => {
    // These are synthetic Windows paths. Never resolve the UNC fixture over SMB.
    t.mock.method(fs.realpathSync, 'native', (file: fs.PathLike) => String(file));
    const roots = ['C:\\Users\\fixture-alice', 'C:\\Users\\fixture-alice\\AppData\\Local'];
    const outside = 'C:\\Users\\Public\\palee';
    const inside = 'C:\\Users\\fixture-alice\\AppData\\Local\\palee';
    const baseline = {
      platform: 'win32',
      hasStoredKey: true,
      dir: outside,
      roots,
      allowInsecureEnv: undefined as string | undefined,
    };

    assert.strictEqual(shouldSkipNoticeStamp(baseline), true, 'win32 + stored key + outside profile');
    for (const value of ['1', 'true', 'TRUE', ' true ']) {
      assert.strictEqual(
        shouldSkipNoticeStamp({ ...baseline, allowInsecureEnv: value }),
        false,
        `override ${JSON.stringify(value)} allows the write`
      );
    }
    for (const value of [undefined, '', '0', 'false', 'FALSE', 'no', 'off']) {
      assert.strictEqual(
        shouldSkipNoticeStamp({ ...baseline, allowInsecureEnv: value }),
        true,
        `override ${JSON.stringify(value)} keeps the guard active`
      );
    }
    assert.strictEqual(shouldSkipNoticeStamp({ ...baseline, hasStoredKey: false }), false, 'no stored key to expose');
    assert.strictEqual(shouldSkipNoticeStamp({ ...baseline, platform: 'linux' }), false);
    assert.strictEqual(shouldSkipNoticeStamp({ ...baseline, platform: 'darwin' }), false);
    assert.strictEqual(shouldSkipNoticeStamp({ ...baseline, dir: inside }), false, 'inside the profile is allowed');
    assert.strictEqual(
      shouldSkipNoticeStamp({ ...baseline, dir: 'C:\\Users\\fixture-alicia\\palee' }),
      true,
      'a sibling prefix is not containment'
    );
    assert.strictEqual(
      shouldSkipNoticeStamp({ ...baseline, dir: '\\\\server\\share\\palee' }),
      true,
      'a UNC share is outside the profile'
    );
    assert.strictEqual(shouldSkipNoticeStamp({ ...baseline, roots: [] }), true, 'empty roots cannot be verified');
  });

  test('Windows outside-profile config with a stored key skips the stamp, warns, and re-prompts next run', async () => {
    const dir = freshConfigDir();
    const original = seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-stored-win-1a2b',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const restorePlatform = defineWindowsPlatform();
    pinProfileOutside();
    delete process.env.PALEE_ALLOW_INSECURE_CONFIG_DIR;
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
      assert.strictEqual(process.exitCode, 0);
      assert.strictEqual(calls.length, 1, 'the provider is still contacted');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), original, 'no temp+rename on the stored-key file');
      assert.deepStrictEqual(leftoverEntries(dir), [], 'no lock or temp file may remain');
      const firstErr = stderr.join('\n');
      assert.match(firstErr, /Privacy notice/);
      assert.match(firstErr, /Could not record the privacy notice/);
      assert.match(firstErr, /PALEE_ALLOW_INSECURE_CONFIG_DIR=1/);
      assert.doesNotMatch(firstErr, /testkey-stored-win-1a2b/);

      stderr = [];
      stdout = [];
      process.exitCode = 0;
      await configCommand('test-connection', undefined, { json: false, stdin: null });
      assert.strictEqual(process.exitCode, 0);
      assert.strictEqual(calls.length, 2);
      assert.match(stderr.join('\n'), /Privacy notice/, 'a missing stamp re-prompts on the next run');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), original);
    } finally {
      restorePlatform();
    }
  });

  test('PALEE_API_KEY supplying the request key does not disarm the Windows guard for a stored key', async () => {
    const dir = freshConfigDir();
    const original = seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-stored-win-2b3c',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const restorePlatform = defineWindowsPlatform();
    pinProfileOutside();
    delete process.env.PALEE_ALLOW_INSECURE_CONFIG_DIR;
    process.env.PALEE_API_KEY = 'testkey-env-wins-9f8e7d';
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
      assert.strictEqual(process.exitCode, 0);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), original);
      const errText = stderr.join('\n');
      assert.match(errText, /Could not record the privacy notice/);
      assert.doesNotMatch(errText, /testkey-stored-win-2b3c/);
      assert.doesNotMatch(errText, /testkey-env-wins-9f8e7d/);
    } finally {
      restorePlatform();
    }
  });

  test('PALEE_ALLOW_INSECURE_CONFIG_DIR=1 overrides the Windows stamp guard and writes the stamp', async () => {
    const dir = freshConfigDir();
    seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      apiKey: 'testkey-stored-win-3c4d',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const restorePlatform = defineWindowsPlatform();
    pinProfileOutside();
    process.env.PALEE_ALLOW_INSECURE_CONFIG_DIR = '1';
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
      assert.strictEqual(process.exitCode, 0);
      assert.strictEqual(calls.length, 1);
      const saved = readConfig(dir);
      assert.strictEqual(saved.aiPrivacyNoticeSeen, true);
      assert.strictEqual(saved.aiPrivacyNoticeOrigin, 'https://gw.example');
      assert.strictEqual(saved.apiKey, 'testkey-stored-win-3c4d', 'the stored key survives the stamp write');
      assert.doesNotMatch(stderr.join('\n'), /Could not record the privacy notice/);
    } finally {
      restorePlatform();
    }
  });

  test('a Windows config without a stored key still gets the notice stamp outside the profile', async () => {
    const dir = freshConfigDir();
    seedConfig(dir, {
      baseUrl: 'https://gw.example/v1',
      model: 'test-model',
    });
    const calls = stubFetchOk();
    const restorePlatform = defineWindowsPlatform();
    pinProfileOutside();
    delete process.env.PALEE_ALLOW_INSECURE_CONFIG_DIR;
    try {
      await configCommand('test-connection', undefined, { json: false, stdin: null });
      assert.strictEqual(process.exitCode, 0);
      assert.strictEqual(calls.length, 1);
      const saved = readConfig(dir);
      assert.strictEqual(saved.aiPrivacyNoticeSeen, true, 'nothing secret is rewritten, so the stamp is written');
      assert.strictEqual(saved.aiPrivacyNoticeOrigin, 'https://gw.example');
      assert.doesNotMatch(stderr.join('\n'), /Could not record the privacy notice/);
    } finally {
      restorePlatform();
    }
  });
});
