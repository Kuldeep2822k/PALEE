import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { atomicWrite, computeFingerprint } from '../src/storage';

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
