import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { requestAbortScope } from '../src/cli/request-abort';

test('Windows tolerates delayed startup EOF but still cancels after dispatch', {
  skip: process.platform !== 'win32',
}, async () => {
  const closed = new PassThrough();
  const startup = requestAbortScope({ stdin: closed });
  try {
    setTimeout(() => closed.end(), 40);
    await startup.ready;
    assert.equal(closed.readableEnded, true);
    assert.equal(startup.signal.aborted, false);
  } finally {
    startup.dispose();
    closed.destroy();
  }

  const open = new PassThrough();
  const live = requestAbortScope({ stdin: open });
  try {
    await live.ready;
    assert.equal(live.signal.aborted, false);
    const ended = new Promise<void>((resolve) => { open.once('end', resolve); });
    open.end();
    await ended;
    assert.equal(live.signal.aborted, true);
  } finally {
    live.dispose();
    open.destroy();
  }
});
