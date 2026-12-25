import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import {
  writeNote,
  readNote,
  fileDigest,
  treeDigest,
  HUMAN_NOTE,
  startUndoSuite,
  stopUndoSuite,
  resetUndoVault,
} from './adopt-undo-helpers';

/**
 * Derived state and untracked notes: .palee/ views survive byte-identically,
 * and a vault-wide batch leaves notes that were never adopted alone.
 *
 * @remarks
 * Split from `test/cli-adopt-undo.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-undo-helpers.ts`.
 */

describe('palee adopt --undo reverses adoption without touching authored content', () => {
  let tempDir: string;
  let vaultDir: string;

  before(() => {
    const suite = startUndoSuite('palee-adopt-undo-derived-');
    tempDir = suite.tempDir;
    vaultDir = suite.vaultDir;
  });

  after(() => {
    stopUndoSuite(tempDir);
  });

  beforeEach(() => {
    resetUndoVault();
  });

  test('undo leaves .palee/ derived views byte-identical and names what still refers to the topic', () => {
    // `regenerateIndex` and `rebuildHotAndIndex` take `topic_id` from the session
    // note, never from the topic note, so un-adopting cannot stale either view: a
    // rebuild reproduces the bytes already on disk. Undo therefore writes nothing
    // into `.palee/` — and reports the reference instead of quietly orphaning it.
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);
    const topicId = /palee_id: (T-[0-9a-f-]+)/.exec(readNote(note))?.[1];
    assert.ok(topicId, 'the adopted id is readable so a session can name it');

    const started = runCLI(['session', 'start', '--topic', topicId as string]);
    assert.strictEqual(started.status, 0, started.stdout + started.stderr);
    const ended = runCLI(['session', 'end', '--topic', topicId as string]);
    assert.strictEqual(ended.status, 0, ended.stdout + ended.stderr);

    const paleeDir = path.join(vaultDir, '.palee');
    assert.ok(fs.existsSync(path.join(paleeDir, 'hot.md')), 'the derived views exist to be protected');
    const hotBeforeUndo = fs.readFileSync(path.join(paleeDir, 'hot.md'), 'utf8');
    assert.match(hotBeforeUndo, /last_session:/);
    assert.match(hotBeforeUndo, /active_topic: null/);
    const paleeBefore = treeDigest(paleeDir);

    const undo = runCLI(['adopt', note, '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);

    assert.strictEqual(treeDigest(paleeDir), paleeBefore, 'no byte under .palee/ was rewritten');
    assert.match(undo.stdout, /still name 1 un-adopted topic/, undo.stdout);
    assert.match(undo.stdout, new RegExp(topicId as string), undo.stdout);
    // #442 (bug 2): `session end` now clears hot.md's `active_topic` (an ended session
    // is not an active one), so the dangling reference to the un-adopted topic lives in
    // the canonical session note under `.palee/sessions/`, not in `hot.md active_topic`.
    assert.match(undo.stdout, /\.palee\/sessions\//, undo.stdout);

    // And the claim is checkable: validate reports the same dangling reference as a
    // warning, on the surface that owns it. #442 (bug 2): `end` clears hot.md's
    // active_topic, so the reference to the un-adopted topic lives in the session note
    // (`no-session-unknown-topic`) rather than in `hot.md active_topic`.
    const validate = runCLI(['validate', '--json']);
    assert.match(validate.stdout, /no-session-unknown-topic/, validate.stdout);
  });

  test('an untracked note loses nothing when the vault-wide batch scans it', () => {
    // The vault-wide case from the issue: most notes in the scope were never
    // adopted, so they must not be in the write set at all — a fingerprint
    // comparison, not a re-emit.
    const quiet = writeNote('quiet.md', '---\ntags: [scratch]\nmy_key: 1\n---\n\n# Quiet\n\nprose\n');
    const loud = writeNote('loud.md', '---\ntitle: Loud\n---\n# Loud\n');
    runCLI(['adopt', loud, '--yes']);

    const quietDigest = fileDigest(path.join(vaultDir, quiet));
    const undo = runCLI(['adopt', '--all', '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    assert.strictEqual(fileDigest(path.join(vaultDir, quiet)), quietDigest);
    assert.doesNotMatch(readNote('loud.md'), /palee_id/);
  });
});
