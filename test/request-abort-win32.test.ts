import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { requestAbortScope } from '../src/cli/request-abort';

function windowsPipe(t: TestContext, stdin = new PassThrough()) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = requestAbortScope({ stdin, platform: 'win32' });
  t.after(() => {
    scope.dispose();
    stdin.destroy();
  });
  return { stdin, scope };
}

// With the deadline frozen, a missing wake-up should fail instead of hanging.
function readyByNextTurn(ready: Promise<void>): Promise<boolean> {
  return Promise.race([ready.then(() => true), setImmediate(false)]);
}

test('Windows waits for delayed startup EOF without cancelling', async (t) => {
  const { stdin, scope } = windowsPipe(t);
  await setImmediate();
  t.mock.timers.tick(40);
  assert.equal(await readyByNextTurn(scope.ready), false);
  stdin.end();
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.equal(stdin.readableEnded, true);
  assert.equal(scope.signal.aborted, false);
  assert.equal(stdin.listenerCount('close'), 0);
});

test('a flowing pipe can still have startup EOF queued on the next tick', async (t) => {
  await Promise.resolve();
  const stdin = new PassThrough();
  stdin.resume();
  stdin.end();
  assert.equal(stdin.readableFlowing, true);
  assert.equal(stdin.readableEnded, false);
  const { scope } = windowsPipe(t, stdin);
  await setImmediate();
  assert.equal(stdin.readableEnded, true);
  assert.equal(scope.signal.aborted, false);
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('a flowing pipe keeps its reader and releases startup on data', async (t) => {
  const stdin = new PassThrough();
  const record = once(stdin, 'data');
  const { scope } = windowsPipe(t, stdin);
  assert.equal(await readyByNextTurn(scope.ready), false);
  stdin.write('record');
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.deepEqual(await record, [Buffer.from('record')]);
  assert.equal(stdin.readableFlowing, true);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('a silent Windows pipe arms cancellation at the startup deadline', async (t) => {
  const { stdin, scope } = windowsPipe(t);
  t.mock.timers.tick(249);
  assert.equal(await readyByNextTurn(scope.ready), false);
  t.mock.timers.tick(1);
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.equal(stdin.listenerCount('close'), 0);
  assert.equal(stdin.listenerCount('end'), 1);
  assert.equal(scope.signal.aborted, false);
  const ended = once(stdin, 'end');
  stdin.end();
  await ended;
  assert.equal(scope.signal.aborted, true);
});

test('incoming data ends the Windows startup wait without consuming input', async (t) => {
  const { stdin, scope } = windowsPipe(t);
  stdin.write('record');
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.equal(stdin.listenerCount('close'), 0);
  assert.deepEqual(stdin.read(), Buffer.from('record'));
  assert.equal(scope.signal.aborted, false);
});

test('closing the stream during startup releases the wait without cancelling', async (t) => {
  const { stdin, scope } = windowsPipe(t);
  stdin.destroy();
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.equal(scope.signal.aborted, false);
});

test('an interrupt during the initial read skips the startup wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stdin = new Readable({ read() { process.emit('SIGINT'); } });
  const scope = requestAbortScope({ stdin, platform: 'win32' });
  try {
    assert.equal(scope.signal.aborted, true);
    assert.equal(await readyByNextTurn(scope.ready), true);
    assert.equal(stdin.listenerCount('close'), 0);
  } finally {
    scope.dispose();
    stdin.destroy();
  }
});

test('an interrupt releases the startup wait and aborts immediately', async (t) => {
  const { scope } = windowsPipe(t);
  process.emit('SIGINT');
  assert.equal(await readyByNextTurn(scope.ready), true);
  assert.equal(scope.signal.aborted, true);
});

test('a native pipe with data releases the probe and lets the child exit with its writer open', async () => {
  // Freeze the deadline so only data can release the wait. Unlike PassThrough,
  // process.stdin relies on a pause event to stop its native read at disposal.
  const script = `
    const { requestAbortScope } = require('./src/cli/request-abort.ts');
    require('node:test').mock.timers.enable({ apis: ['setTimeout'] });
    const scope = requestAbortScope({ platform: 'win32' });
    process.stdout.write('waiting');
    scope.ready.then(() => {
      process.stdout.write(process.stdin.read());
      scope.dispose();
    });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], {
    env: { ...process.env, PALEE_CANCEL_ON_EOF: '1' },
    timeout: 10_000,
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  child.stdout.once('data', () => { child.stdin.write('record'); });
  const [status] = await once(child, 'close');
  assert.equal(status, 0, errors);
  assert.equal(output, 'waitingrecord');
});
