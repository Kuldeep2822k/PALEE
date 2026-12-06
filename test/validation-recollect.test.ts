/**
 * `recollectAfterRepairs` — the report re-validation after `validate --fix`
 * (WS7-003).
 *
 * Contracts under test:
 * - The first snapshot stays authoritative for every note the pass did not
 *   touch, so a pass that changed nothing re-reads nothing.
 * - The memory subsystem is re-read whenever the pass could have changed it
 *   (a rebuild was attempted, even one that then conflicted) or the first
 *   collection failed to read it, because a transient failure the report keeps
 *   quoting makes `validate --fix` exit 3 over a vault that is already clean.
 * - `index.md` and the session list come from one coherent read: the index is
 *   read before the sessions it refers to, so a session committed during the
 *   pass cannot appear in the index while missing from `sessions` (a false
 *   unknown-session finding).
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { collectVault, recollectAfterRepairs } from '../src/validation/collect-vault';
import { runRules, validTopicMasteryRule } from '../src/validation';

const SESSION_A = 'S-20260830T100000-aaaa1111';
const SESSION_B = 'S-20260830T110000-bbbb2222';

/** Runs the body against an isolated empty vault directory. */
function withTempVault(fn: (vaultPath: string) => void): void {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-recollect-'));
  const vaultPath = path.join(tempDir, 'vault');
  fs.mkdirSync(vaultPath, { recursive: true });
  try {
    fn(vaultPath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Writes a schema-v1 topic note with the given assessment fields. */
function writeTopic(
  vaultPath: string,
  paleeId: string,
  extra: Record<string, string | number> = {}
): string {
  const frontmatter: Record<string, string | number> = {
    palee_schema: 1,
    palee_id: `'${paleeId}'`,
    title: `'A topic'`,
    difficulty: `'beginner'`,
    depends_on: '[]',
    topic_mastery: 0,
    ...extra,
  };
  const yaml = Object.entries(frontmatter)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
  const filePath = path.join(vaultPath, 'topic.md');
  fs.writeFileSync(filePath, `---\n${yaml}\n---\nBody text\n`);
  return filePath;
}

/** Writes a completed session note under `.palee/sessions/`. */
function writeSession(vaultPath: string, sessionId: string, startedAt: string): void {
  const dir = path.join(vaultPath, '.palee', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const yaml = [
    'palee_schema: 1',
    `session_id: "${sessionId}"`,
    'topic_id: "T-alpha"',
    `started_at: "${startedAt}"`,
    `ended_at: "${startedAt}"`,
    'status: "completed"',
  ].join('\n');
  fs.writeFileSync(path.join(dir, `${sessionId}.md`), `---\n${yaml}\n---\n# Session: ${sessionId}\n`);
}

/** Writes `.palee/index.md` listing the given session ids. */
function writeIndex(vaultPath: string, refs: string[]): void {
  fs.mkdirSync(path.join(vaultPath, '.palee'), { recursive: true });
  const body = [
    '---',
    'palee_schema: 1',
    'type: "session_index"',
    'updated_at: "2026-08-30"',
    '---',
    '# PALEE Session Index',
    '',
    `Total Sessions: ${refs.length}`,
    '',
    ...refs.map((ref) => `- [[${ref}]] - Topic: T-alpha (2026-08-30)`),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(vaultPath, '.palee', 'index.md'), body);
}

describe('recollectAfterRepairs: memory subsystem re-reads', () => {
  test('a memory read that failed collection is retried without a rebuild', () => {
    withTempVault((vaultPath) => {
      writeTopic(vaultPath, 'T-alpha');
      writeSession(vaultPath, SESSION_A, '2026-08-30T10:00:00.000Z');
      // A directory wearing the index's name: the component exists but cannot be
      // read, which is the shape a transient lock takes for the collector.
      fs.mkdirSync(path.join(vaultPath, '.palee', 'index.md'), { recursive: true });

      const first = collectVault(vaultPath);
      assert.ok(first.memoryReadErrors.length > 0, 'the unreadable index must be reported');
      assert.strictEqual(first.readIncomplete, true);

      // The obstruction is gone by the time the report is rebuilt, and the pass
      // did not rebuild the derived views (`derivedViewsAttempted: false`).
      fs.rmdirSync(path.join(vaultPath, '.palee', 'index.md'));
      writeIndex(vaultPath, [SESSION_A]);

      const after = recollectAfterRepairs(first, { rereadFiles: [], derivedViewsAttempted: false });
      assert.deepStrictEqual(after.memoryReadErrors, [], 'the error the disk no longer has must be dropped');
      assert.strictEqual(after.readIncomplete, false, 'the snapshot is complete again');
      assert.strictEqual(after.sessionIndex.state, 'ok');
    });
  });

  test('sessions are reloaded with the index a rebuild regenerated', () => {
    withTempVault((vaultPath) => {
      writeTopic(vaultPath, 'T-alpha');
      writeSession(vaultPath, SESSION_A, '2026-08-30T10:00:00.000Z');
      writeIndex(vaultPath, [SESSION_A]);

      const first = collectVault(vaultPath);
      assert.deepStrictEqual(first.sessions.map((s) => s.sessionId), [SESSION_A]);

      // A concurrent `session end` commits B and regenerates the index pointing
      // at it while the fix pass is running.
      writeSession(vaultPath, SESSION_B, '2026-08-30T11:00:00.000Z');
      writeIndex(vaultPath, [SESSION_A, SESSION_B]);

      const after = recollectAfterRepairs(first, { rereadFiles: [], derivedViewsAttempted: true });
      const ids = after.sessions.map((s) => s.sessionId);
      assert.deepStrictEqual(ids, [SESSION_A, SESSION_B], 'the reloaded list must include the new session');
      assert.strictEqual(after.sessionIndex.state, 'ok');
      assert.ok(
        after.sessionIndex.state === 'ok' && after.sessionIndex.refs?.includes(SESSION_B) === true,
        'the index the report carries names B, so the session list must too'
      );
      assert.strictEqual(after.readIncomplete, false);
    });
  });

  test('a pass that touched nothing keeps the snapshot instead of re-reading memory', () => {
    withTempVault((vaultPath) => {
      writeTopic(vaultPath, 'T-alpha');
      writeSession(vaultPath, SESSION_A, '2026-08-30T10:00:00.000Z');
      writeIndex(vaultPath, [SESSION_A]);

      const first = collectVault(vaultPath);
      writeSession(vaultPath, SESSION_B, '2026-08-30T11:00:00.000Z');
      writeIndex(vaultPath, [SESSION_A, SESSION_B]);

      const after = recollectAfterRepairs(first, { rereadFiles: [], derivedViewsAttempted: false });
      assert.deepStrictEqual(
        after.sessions.map((s) => s.sessionId),
        [SESSION_A],
        'no derived view was rebuilt, so the memory subsystem must not be re-read'
      );
      assert.strictEqual(after.sessionIndex, first.sessionIndex, 'the snapshot read is carried through unchanged');
    });
  });
});

describe('recollectAfterRepairs: notes the pass could not write', () => {
  test('a conflicted note is re-read and its now-stale finding drops out', () => {
    withTempVault((vaultPath) => {
      const drifted = {
        palee_id: 'T-alpha',
        conceptual: 0.8,
        practical: 0.7,
        debug: 0.9,
        feynman: 0.85,
        topic_mastery: 0.1,
      };
      const notePath = writeTopic(vaultPath, 'T-alpha', drifted);

      const first = collectVault(vaultPath);
      assert.strictEqual(
        runRules(first, [validTopicMasteryRule]).length,
        1,
        'the drifted mastery is the finding the pass would have repaired'
      );
      // The recollection speaks in the collector's own path spelling, which is
      // canonical: on macOS `/var` is a symlink to `/private/var`, so a path
      // built by hand from `os.tmpdir()` does not match what the loader recorded.
      const collectedPath = first.topics[0]?.filePath;
      assert.ok(collectedPath !== undefined, `the note must load as a topic: ${notePath}`);

      // Another writer corrected the note while the pass was running: the OCC
      // guard refuses the repair for exactly this reason, so the note is listed
      // among the paths the report has to re-read rather than among `written`.
      writeTopic(vaultPath, 'T-alpha', { ...drifted, topic_mastery: 0.82 });

      const untouched = recollectAfterRepairs(first, { rereadFiles: [], derivedViewsAttempted: false });
      assert.strictEqual(
        runRules(untouched, [validTopicMasteryRule]).length,
        1,
        'without the re-read the report keeps describing the pre-repair snapshot'
      );

      const after = recollectAfterRepairs(first, { rereadFiles: [collectedPath], derivedViewsAttempted: false });
      assert.strictEqual(
        runRules(after, [validTopicMasteryRule]).length,
        0,
        'the report must describe the note as it now is on disk'
      );
    });
  });
});
