/**
 * The two halves of CLI cancellation that CAN be proven on every platform
 * (#636, AC#6).
 *
 * Windows cannot deliver SIGINT to a spawned child — verified on this host: with
 * handlers installed for SIGINT/SIGTERM/SIGBREAK, `child.kill()` terminated the
 * process with `signal=SIGINT` and the handler never ran. So the cross-process test
 * is skipped there and CI covers it on Linux; these tests prove the composition and
 * the signal plumbing without depending on OS signal delivery.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';

import { ProviderError, resolveProviderSettings, type Transport } from '../src/ai/provider';
import { probeProvider } from '../src/cli/provider-probe';
import { isStdinCancelChannel, requestAbortScope } from '../src/cli/request-abort';

const KEY = 'testkey-probe-9c4f10';

function settings() {
  return resolveProviderSettings(
    { baseUrl: 'https://gw.example/v1', apiKey: KEY, model: 'test-model' },
    {}
  );
}

function patchFstatSync(replacement: (fd: number) => unknown): () => void {
  const original = fs.fstatSync;
  (fs as unknown as { fstatSync: unknown }).fstatSync = replacement;
  return () => {
    (fs as unknown as { fstatSync: unknown }).fstatSync = original;
  };
}

describe('requestAbortScope (#636 AC#6)', () => {
  test('a SIGINT aborts the scope signal', () => {
    const scope = requestAbortScope({ stdin: null });
    try {
      assert.strictEqual(scope.signal.aborted, false);
      process.emit('SIGINT');
      assert.strictEqual(scope.signal.aborted, true, 'the signal must abort in-flight work');
    } finally {
      scope.dispose();
    }
  });

  test('a SIGTERM aborts the scope signal', () => {
    const scope = requestAbortScope({ stdin: null });
    try {
      process.emit('SIGTERM');
      assert.strictEqual(scope.signal.aborted, true, 'SIGTERM is a cancellation too');
    } finally {
      scope.dispose();
    }
  });

  test('dispose removes the listeners so a later SIGINT is not swallowed', () => {
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const scope = requestAbortScope({ stdin: null });
    assert.strictEqual(process.listenerCount('SIGINT'), sigintBefore + 1);
    assert.strictEqual(process.listenerCount('SIGTERM'), sigtermBefore + 1);
    scope.dispose();
    scope.dispose(); // idempotent
    assert.strictEqual(process.listenerCount('SIGINT'), sigintBefore);
    assert.strictEqual(process.listenerCount('SIGTERM'), sigtermBefore);
    process.emit('SIGINT');
    assert.strictEqual(scope.signal.aborted, false);
  });

  test('isStdinCancelChannel classifies fd 0 by raw mode bits and TTY', () => {
    // Fixture modes use the platform-independent raw values: a Windows pipe reports
    // mode 4096 even though `Stats.isFIFO()` is false there, and win32 has no
    // `fs.constants.S_IFSOCK`, so the helper compares raw bits.
    const cases: Array<{ name: string; isTTY: boolean; mode?: number | undefined; expected: boolean }> = [
      { name: 'a TTY is always a cancellation channel', isTTY: true, expected: true },
      { name: 'a TTY with a regular-file mode still counts', isTTY: true, mode: 0o100000, expected: true },
      { name: 'win32 pipe mode 4096', isTTY: false, mode: 4096, expected: true },
      { name: 'POSIX FIFO 0o10000', isTTY: false, mode: 0o10000, expected: true },
      { name: 'socket 0o140000', isTTY: false, mode: 0o140000, expected: true },
      { name: 'character device S_IFCHR 8192', isTTY: false, mode: 8192, expected: false },
      { name: 'NUL / /dev/null char device 0o20666', isTTY: false, mode: 0o20666, expected: false },
      { name: 'regular file 0o100000', isTTY: false, mode: 0o100000, expected: false },
      { name: 'omitted mode (EBADF)', isTTY: false, expected: false },
      { name: 'explicit undefined mode (EBADF)', isTTY: false, mode: undefined, expected: false },
    ];
    for (const c of cases) {
      assert.strictEqual(
        isStdinCancelChannel({ isTTY: c.isTTY, mode: c.mode }),
        c.expected,
        c.name
      );
    }
  });

  test('an injected stdin bypasses the fd-0 gate and aborts on EOF', async () => {
    const stdin = new PassThrough();
    let fstatCalls = 0;
    const restore = patchFstatSync(() => {
      fstatCalls += 1;
      const err = new Error('EBADF: bad file descriptor') as Error & { code?: string };
      err.code = 'EBADF';
      throw err;
    });
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const endBefore = stdin.listenerCount('end');
    const scope = requestAbortScope({ stdin });
    try {
      await scope.ready;
      assert.strictEqual(fstatCalls, 0, 'an explicit seam must not consult fd 0');
      assert.strictEqual(stdin.listenerCount('end'), endBefore + 1);
      assert.strictEqual(stdin.readableFlowing, false, 'watching EOF must not drain stdin');
      stdin.end();
      await new Promise<void>((resolve) => {
        if (scope.signal.aborted) {
          resolve();
          return;
        }
        scope.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      assert.strictEqual(scope.signal.aborted, true, 'EOF must abort the scope');
    } finally {
      scope.dispose();
      restore();
      stdin.destroy();
    }
    assert.strictEqual(stdin.listenerCount('end'), endBefore);
    assert.strictEqual(process.listenerCount('SIGINT'), sigintBefore);
    assert.strictEqual(process.listenerCount('SIGTERM'), sigtermBefore);
    assert.notStrictEqual(stdin.readableFlowing, true);
  });

  test('a stdin error is guarded and does not abort the request', () => {
    const stdin = new PassThrough();
    const scope = requestAbortScope({ stdin });
    try {
      stdin.emit('error', new Error('broken stdin pipe'));
      assert.strictEqual(scope.signal.aborted, false, 'a broken pipe is not the user cancelling');
    } finally {
      scope.dispose();
      stdin.destroy();
    }
  });

  test('dispose cancels pending Windows startup and removes only its own listeners', async (t) => {
    const clear = t.mock.method(globalThis, 'clearTimeout');
    const stdin = new PassThrough();
    assert.strictEqual(stdin.readableFlowing, null, 'a fresh PassThrough is not flowing');
    const endBefore = stdin.listenerCount('end');
    const errorBefore = stdin.listenerCount('error');
    const closeBefore = stdin.listenerCount('close');
    const scope = requestAbortScope({ stdin, platform: 'win32' });
    assert.strictEqual(stdin.listenerCount('close'), closeBefore + 1);
    assert.strictEqual(stdin.readableFlowing, false);
    assert.strictEqual(stdin.listenerCount('readable'), 1);
    assert.strictEqual(stdin.listenerCount('end'), endBefore + 1);
    assert.strictEqual(stdin.listenerCount('error'), errorBefore + 1);
    scope.dispose();
    scope.dispose();
    assert.strictEqual(clear.mock.callCount(), 1);
    assert.strictEqual(stdin.listenerCount('close'), closeBefore);
    assert.strictEqual(stdin.readableFlowing, false);
    assert.strictEqual(stdin.listenerCount('readable'), 0);
    assert.strictEqual(stdin.listenerCount('end'), endBefore);
    assert.strictEqual(stdin.listenerCount('error'), errorBefore);
    await scope.ready;
    assert.strictEqual(scope.signal.aborted, false);
    stdin.destroy();
  });

  test('dispose leaves an already-flowing stdin flowing', () => {
    const stdin = new PassThrough();
    stdin.resume();
    assert.strictEqual(stdin.readableFlowing, true, 'the fixture starts flowing');
    const scope = requestAbortScope({ stdin });
    try {
      scope.dispose();
      assert.strictEqual(stdin.readableFlowing, true, 'a stream that was already flowing must stay flowing');
    } finally {
      stdin.destroy();
    }
  });

  test('stdin: null disables stdin watching without touching fd 0 or process.stdin', () => {
    // Read the runner's stdin listener count before patching fs so accessing the lazy
    // getter cannot be mistaken for a call the scope made.
    const stdinEndBefore = process.stdin.listenerCount('end');
    let fstatCalls = 0;
    const restore = patchFstatSync(() => {
      fstatCalls += 1;
      throw new Error('stdin: null must not fstat fd 0');
    });
    const scope = requestAbortScope({ stdin: null });
    try {
      assert.strictEqual(fstatCalls, 0);
      assert.strictEqual(process.stdin.listenerCount('end'), stdinEndBefore);
      assert.strictEqual(scope.signal.aborted, false);
    } finally {
      scope.dispose();
      restore();
    }
  });
});

describe('probeProvider passes the signal to the adapter (#636 AC#6)', () => {
  test('a successful probe leaves buffered and incoming records available to the next reader', async () => {
    const stdin = new PassThrough();
    stdin.pause();
    stdin.write('before\n');
    const transport: Transport = async () => {
      stdin.write('during\n');
      await new Promise<void>((resolve) => setImmediate(resolve));
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    };
    try {
      await probeProvider(settings(), { transport, stdin });
      assert.strictEqual(stdin.readableFlowing, false);
      // Node 26 can return one write per unsized read. Check the entire buffer in order.
      assert.deepStrictEqual(stdin.read(stdin.readableLength), Buffer.from('before\nduring\n'));
    } finally {
      stdin.destroy();
    }
  });

  test('the diagnostic sends only the mandatory fields, like preflight', async () => {
    const transport: Transport = async (_url, init) => {
      assert.deepStrictEqual(Object.keys(JSON.parse(String(init.body))).sort(), ['messages', 'model']);
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    };
    await probeProvider(settings(), { transport, stdin: null });
  });

  test('SIGINT while waiting for stdin readiness prevents dispatch even with a custom transport', async () => {
    const stdin = new PassThrough();
    let requests = 0;
    const transport: Transport = async () => {
      requests++;
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    };
    const pending = probeProvider(settings(), { transport, stdin });
    process.emit('SIGINT');
    await assert.rejects(pending, { kind: 'network', message: /cancelled/ });
    assert.strictEqual(requests, 0);
    stdin.destroy();
  });

  test('a pipe closed before dispatch preserves the original probe settings', async () => {
    const stdin = new PassThrough();
    stdin.end();
    const original = settings();
    const transport: Transport = async (url, init) => {
      assert.strictEqual(init.signal?.aborted, false);
      assert.strictEqual(url, 'https://gw.example/v1/chat/completions');
      assert.strictEqual(new Headers(init.headers).get('authorization'), `Bearer ${KEY}`);
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    };
    const pending = probeProvider(original, { transport, stdin });
    original.baseUrl = 'https://later.example/v1';
    original.apiKey = 'later-test-key';
    assert.strictEqual((await pending).reply.text, 'OK');
  });

  test('an inherited environment override isolates the probe from the process key', async () => {
    const previous = process.env.PALEE_API_KEY;
    process.env.PALEE_API_KEY = 'ambient-test-key';
    const headers: Array<string | null> = [];
    class Options {
      constructor(readonly override: Record<string, string>) {}
      get env() { return this.override; }
      readonly stdin = null;
      readonly transport: Transport = async (_url, init) => {
        headers.push(new Headers(init.headers).get('authorization'));
        return Response.json({ choices: [{ message: { content: 'OK' } }] });
      };
    }
    try {
      const config = { baseUrl: 'https://gw.example/v1', apiKey: 'stored-test-key' };
      await probeProvider(config, new Options({ PALEE_API_KEY: KEY }));
      await probeProvider(config, new Options({}));
      assert.deepStrictEqual(headers, [`Bearer ${KEY}`, 'Bearer stored-test-key']);
    } finally {
      if (previous === undefined) delete process.env.PALEE_API_KEY;
      else process.env.PALEE_API_KEY = previous;
    }
  });

  test('an abort mid-flight surfaces as a cancellation, not a timeout', async () => {
    const controller = new AbortController();
    const transport: Transport = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        // Never resolves: only the abort releases this promise.
      });

    setTimeout(() => controller.abort(), 20);

    await assert.rejects(
      () => probeProvider(settings(), { transport, signal: controller.signal, timeoutMs: 30_000 }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'network');
        assert.match(err.message, /cancelled/i, 'a cancellation must not be reported as a timeout');
        return true;
      }
    );
  });

  test('an injected stdin EOF aborts an in-flight probe and disposal restores stdin', async () => {
    const stdin = new PassThrough();
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const transport: Transport = (_url, init) => {
      markStarted();
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const endBefore = stdin.listenerCount('end');
    const errorBefore = stdin.listenerCount('error');
    const pending = probeProvider(settings(), { transport, stdin, timeoutMs: 30_000 });
    await started;
    stdin.end();
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.strictEqual(err.kind, 'network');
      assert.match(err.message, /cancelled/i);
      return true;
    });
    assert.strictEqual(process.listenerCount('SIGINT'), sigintBefore);
    assert.strictEqual(process.listenerCount('SIGTERM'), sigtermBefore);
    assert.strictEqual(stdin.listenerCount('end'), endBefore);
    assert.strictEqual(stdin.listenerCount('error'), errorBefore);
    assert.notStrictEqual(stdin.readableFlowing, true);
    stdin.destroy();
  });

  test('a rejected construction does not leave signal listeners behind', async () => {
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    await assert.rejects(() =>
      // Hand-built settings bypass resolution, so the constructor's own validation is
      // what throws — after the scope exists. A leak here swallows every later ctrl-c.
      probeProvider({ baseUrl: 'not a url', model: 'test-model', keySource: 'config' }, { stdin: null })
    );
    assert.strictEqual(process.listenerCount('SIGINT'), sigintBefore);
    assert.strictEqual(process.listenerCount('SIGTERM'), sigtermBefore);
  });

  test('a probe makes one transport try, preserving the single 30 s budget', async () => {
    const calls: string[] = [];
    const transport: Transport = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({ error: 'down' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    };

    await assert.rejects(() => probeProvider(settings(), { transport, stdin: null }));

    assert.strictEqual(calls.length, 1, 'three 30 s tries would turn a 30 s check into ~91 s');
  });

  test('a reachable provider returns the reply and its round-trip time', async () => {
    const transport: Transport = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const result = await probeProvider(settings(), { transport, stdin: null });
    assert.strictEqual(result.reply.text, 'OK');
    assert.ok(result.elapsedMs >= 0);
    assert.match(result.endpoint, /\/chat\/completions$/);
  });
});
