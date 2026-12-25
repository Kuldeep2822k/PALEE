import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { atomicWrite, computeFingerprint } from '../src/storage';

for (const stall of [false, true]) {
  test(`atomicWrite handles partial UTF-8 writes, stalled=${stall}`, async (t) => {
    const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-partial-'));
    t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
    const target = path.join(vault, 'note.md');
    const content = 'A🌿 café\n';
    fs.writeFileSync(target, 'original');
    const write = fs.writeSync;
    let calls = 0;
    const attempt = atomicWrite(vault, target, content, computeFingerprint('original'), {
      beforeCommit() {
        if (calls) return;
        t.mock.method(fs, 'writeSync', (fd: number, data: Buffer | string, offset = 0) => {
          calls++;
          if (stall && calls > 1) return 0;
          const bytes = Buffer.from(data);
          return write(fd, bytes, offset, Math.min(2, bytes.length - offset));
        });
      },
    });
    if (stall) {
      await assert.rejects(attempt, /no progress/);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), 'original');
      assert.ok(!fs.readdirSync(vault).some(name => name.startsWith('note.md.tmp.')));
    } else {
      await attempt;
      assert.strictEqual(fs.readFileSync(target, 'utf8'), content);
    }
    assert.ok(calls > 1);
  });
}

test('atomicWrite: a commit-point guard failure leaves the destination intact and no temp file', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-commit-guard-'));
  const target = path.join(vault, 'note.md');
  const original = 'original bytes\n';
  fs.writeFileSync(target, original, 'utf8');
  let calls = 0;
  try {
    await assert.rejects(
      atomicWrite(vault, target, 'replacement\n', computeFingerprint(original), {
        beforeCommit: () => {
          calls += 1;
          // First call (pre-write) passes; the commit-point call throws.
          if (calls === 2) throw new Error('commit guard refused');
        },
      }),
      /commit guard refused/
    );
    assert.strictEqual(fs.readFileSync(target, 'utf8'), original, 'destination bytes are unchanged');
    const temps = fs.readdirSync(vault).filter((name) => name.startsWith(path.basename(target) + '.tmp.'));
    assert.deepStrictEqual(temps, [], 'the temp file is cleaned up');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('atomicWrite: a passing commit guard writes the replacement', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-commit-guard-ok-'));
  const target = path.join(vault, 'note.md');
  fs.writeFileSync(target, 'original bytes\n', 'utf8');
  let calls = 0;
  try {
    await atomicWrite(vault, target, 'replacement\n', computeFingerprint('original bytes\n'), {
      beforeCommit: () => { calls += 1; },
    });
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'replacement\n');
    assert.ok(calls >= 2, 'the guard runs before the write and again at the commit point');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});
