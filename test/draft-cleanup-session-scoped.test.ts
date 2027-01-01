import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { CLI_SPAWN_TIMEOUT_MS } from './cli-spawn-env';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { sessionCommand } from '../src/cli/session';
import { saveConfig } from '../src/cli/config';
import { deleteSessionNote, deleteTopicDrafts, getConsumedDraftPaths, getTopicDrafts, loadSessions, recoverDraft, updateHotMemory, writeActiveSession, writeDraftCheckpoint, Lock } from '../src/storage';
import { getConsumedDraftPathsState } from '../src/storage/drafts';
import { parseFrontmatter, computeFingerprint } from '../src/storage/frontmatter';
import { readNoteSnapshotResult, MAX_SESSION_NOTE_BYTES, MAX_SESSION_FRONTMATTER_BYTES, sessionFrontmatterExceedsCap } from '../src/storage/note-snapshot';

/**
 * #565 (P3-02) — draft cleanup is session-scoped and lock-aware.
 *
 * `session end` used to call `deleteTopicDrafts(vaultPath, topicId)`, which
 * re-scanned `.palee/sessions/` at delete time and unlinked every same-topic
 * draft without taking the target's lock. Two consequences: a draft created
 * after the session's Tier-1 scan — a concurrent `session draft` on the same
 * topic — was destroyed although the ending session never recorded it, and the
 * unlink raced a concurrent `atomicWrite` on the same draft mid-rename.
 *
 * The fix passes the ending session's recorded draft list to `deleteTopicDrafts`
 * (only consumed checkpoints are deleted) and takes each target's lock before
 * the unlink, yielding like `clearActiveSession` when a live writer holds it.
 *
 * The deciding predicates are pinned at two levels: `deleteTopicDrafts` must
 * delete only the caller-supplied consumed list (removing the scoping param or
 * ignoring it deletes the untouched same-topic draft below), and `session end`
 * must leave a draft that appeared after its scan — and a draft whose target
 * lock is held — in place.
 */
describe('Draft cleanup session scoping and lock awareness (#565 P3-02)', () => {
  let tempDir: string;
  let vaultDir: string;
  let prevConfigDir: string | undefined;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-draft-scoped-'));
    vaultDir = path.join(tempDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });

    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    process.env.PALEE_CONFIG_DIR = tempDir;
    saveConfig({ vaultPath: vaultDir });

    // `session` resolves an explicit `--topic` against the vault, so every id the
    // actions below pass has to be a real adopted note.
    for (const id of ['T-scoped', 'T-race', 'T-locky']) {
      seedTopic(id);
    }
  });

  after(() => {
    process.exitCode = 0;
    if (prevConfigDir !== undefined) {
      process.env.PALEE_CONFIG_DIR = prevConfigDir;
    } else {
      delete process.env.PALEE_CONFIG_DIR;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.exitCode = undefined;
    const paleeDir = path.join(vaultDir, '.palee');
    if (fs.existsSync(paleeDir)) {
      fs.rmSync(paleeDir, { recursive: true, force: true });
    }
    fs.mkdirSync(paleeDir, { recursive: true });
  });

  /** Writes one minimal adopted topic note into the fixture vault. */
  function seedTopic(id: string): void {
    fs.writeFileSync(
      path.join(vaultDir, `${id}.md`),
      [
        '---',
        'palee_schema: 1',
        `palee_id: ${id}`,
        `title: ${id}`,
        'depends_on: []',
        'topic_mastery: 0',
        '---',
        '',
        `# ${id}`,
        '',
      ].join('\n'),
      'utf8'
    );
  }

  /** Absolute path of a draft checkpoint file with the supplied id. */
  function draftPath(draftId: string): string {
    return path.join(vaultDir, '.palee', 'sessions', `${draftId}.md`);
  }

  /** Writes one draft checkpoint file, returning its absolute path. */
  function writeDraft(draftId: string, topicId: string, startedAt: string): string {
    const target = draftPath(draftId);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `---\npalee_schema: 1\nsession_id: ${draftId}\ntopic_id: ${topicId}\nstarted_at: "${startedAt}"\nended_at: null\nstatus: draft\n---\n# Draft Session: ${draftId}\n\nDraft body\n`,
      'utf8'
    );
    return target;
  }

  function minutesAgo(minutes: number): string {
    return new Date(Date.now() - minutes * 60 * 1000).toISOString();
  }

  /** Confirmed session notes currently in `.palee/sessions/` (drafts excluded). */
  function completedSessionPaths(): string[] {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    if (!fs.existsSync(sessionsDir)) return [];
    return fs
      .readdirSync(sessionsDir)
      .sort()
      .filter((f) => f.startsWith('S-') && !f.startsWith('DRAFT-S-') && f.endsWith('.md'))
      .map((f) => path.join(sessionsDir, f));
  }

  test('deleteTopicDrafts counts an already-gone listed draft as deleted, not an error', () => {
    const survivor = writeDraft('DRAFT-S-jjjj0014', 'T-scoped', minutesAgo(10));
    const gone = draftPath('DRAFT-S-kkkk0015');
    assert.strictEqual(fs.existsSync(gone), false, 'the listed draft is absent before cleanup');

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [survivor, gone]);

    // The deciding assertion: a draft someone else already removed is the goal
    // state, not a cleanup failure. Reverting the read-side ENOENT branch files
    // it under `errors` and fails here.
    assert.deepStrictEqual(result.errors, [], 'a vanished draft is not a cleanup failure');
    assert.deepStrictEqual(result.deleted, [survivor, gone].sort(), 'both listed drafts are accounted for as deleted');
    assert.strictEqual(fs.existsSync(survivor), false, 'the draft still present is deleted');
    assert.strictEqual(fs.existsSync(gone), false);
  });

  test('recoverDraft reports a discard skipped by the target lock', async () => {
    const draft = writeDraft('DRAFT-S-gggg0011', 'T-scoped', minutesAgo(10));

    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      // The deciding assertion: the discard could not take the target's lock,
      // so the choice is reported as not applied. The pre-fix `recoverDraft`
      // resolved void here, and the interactive flow would start a session on
      // top of a draft the user asked to discard.
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'discard'), false);
      assert.strictEqual(fs.existsSync(draft), true, 'a locked draft must survive a skipped discard');
    } finally {
      lock.release();
    }
    // Once the holder is done, the same discard applies.
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'discard'), true);
    assert.strictEqual(fs.existsSync(draft), false);
  });

  test('recoverDraft reports deliberate keeps and a save skipped by the lock', async () => {
    const kept = writeDraft('DRAFT-S-hhhh0012', 'T-scoped', minutesAgo(10));
    assert.strictEqual(await recoverDraft(vaultDir, kept, 'ignore'), true);
    assert.strictEqual(await recoverDraft(vaultDir, kept, 'resume'), true);
    assert.strictEqual(fs.existsSync(kept), true, 'ignore and resume keep the draft by choice');

    const saved = writeDraft('DRAFT-S-iiii0013', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, saved);
    let skipReason: string | undefined;
    try {
      await lock.acquire();
      // The save itself lands (the session note is written before the draft is
      // retired), but the retiring unlink is skipped while the lock is held, and
      // the skip callback names the real cause.
      assert.strictEqual(
        await recoverDraft(vaultDir, saved, 'save', (reason) => {
          skipReason = reason;
        }),
        false
      );
      assert.strictEqual(fs.existsSync(saved), true, 'a locked draft must survive a skipped retirement');
    } finally {
      lock.release();
    }
    assert.strictEqual(skipReason, 'locked', 'a skipped retirement names the lock holder as its cause');
    // The retry is recognized as already saved (#328) and retires the draft.
    assert.strictEqual(await recoverDraft(vaultDir, saved, 'save'), true);
    assert.strictEqual(fs.existsSync(saved), false);
  });

  test('session end deletes exactly the drafts its note records; a draft created after the scan survives', async () => {
    const consumedEarly = writeDraft('DRAFT-S-11110005', 'T-race', minutesAgo(10));
    const consumedLate = writeDraft('DRAFT-S-22220006', 'T-race', minutesAgo(5));

    // Inject a same-topic draft at the moment the session note is renamed into
    // place: after the end handler's Tier-1 scan (which therefore never recorded
    // it) and before cleanup runs. `fs` is the fault-injection surface the suite
    // already uses; the injection must ride the first confirmed-session rename,
    // which in this flow is `writeSessionNote`'s `atomicWrite`.
    const injectedId = 'DRAFT-S-33330007';
    const injectedPath = draftPath(injectedId);
    const realRenameSync = fs.renameSync;
    const realWriteFileSync = fs.writeFileSync;
    let injected = false;
    (fs as unknown as { renameSync: (src: string, dest: string) => void }).renameSync = (src: string, dest: string) => {
      realRenameSync(src, dest);
      const base = path.basename(dest);
      if (!injected && base.startsWith('S-') && base.endsWith('.md') && dest.includes(path.join('.palee', 'sessions'))) {
        injected = true;
        realWriteFileSync(
          injectedPath,
          `---\npalee_schema: 1\nsession_id: ${injectedId}\ntopic_id: T-race\nstarted_at: "${minutesAgo(1)}"\nended_at: null\nstatus: draft\n---\n# Draft Session: ${injectedId}\n\nConcurrent draft body\n`,
          'utf8'
        );
      }
    };

    try {
      await sessionCommand('end', { topic: 'T-race' });
    } finally {
      fs.renameSync = realRenameSync;
    }

    assert.strictEqual(injected, true, 'the injection must have fired on the session-note rename');
    assert.deepStrictEqual(completedSessionPaths().length, 1, 'the end writes one confirmed session');

    const notePath = completedSessionPaths()[0];
    assert.ok(notePath !== undefined);
    const noteBody = parseFrontmatter(fs.readFileSync(notePath, 'utf8')).body;
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(consumedEarly)}`), 'the note records the scanned draft');
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(consumedLate)}`), 'the note records the scanned draft');
    assert.ok(!noteBody.includes(`Draft checkpoint: ${injectedId}.md`), 'the note never records the post-scan draft');

    // The deciding assertion: cleanup deletes the two drafts the session consumed,
    // and leaves the post-scan draft — which a concurrent `session draft` holds —
    // for the session that owns it. Reverting session.ts to the historical
    // `deleteTopicDrafts(vaultPath, topicId)` re-scan deletes it and fails here.
    assert.strictEqual(fs.existsSync(consumedEarly), false);
    assert.strictEqual(fs.existsSync(consumedLate), false);
    assert.strictEqual(fs.existsSync(injectedPath), true, 'a draft created after the session scan must survive cleanup');
  });

  test('cleanup checks the fingerprint after acquiring the target lock', () => {
    const draft = writeDraft('DRAFT-S-abcd0018', 'T-scoped', minutesAgo(10));
    const content = fs.readFileSync(draft, 'utf8');
    const fingerprint = computeFingerprint(content);
    const refreshedContent = content
      .replace('topic_id: T-scoped', 'topic_id: T-race')
      .replace('Draft body', 'Refreshed before lock acquisition');
    const acquireSync = Lock.prototype.acquireSync;
    let refreshed = false;
    Lock.prototype.acquireSync = function () {
      fs.writeFileSync(draft, refreshedContent);
      refreshed = true;
      acquireSync.call(this);
    };

    try {
      const result = deleteTopicDrafts(vaultDir, 'T-scoped', [draft], new Map([[draft, fingerprint]]));
      // The deciding assertion: the refresh is detected and named, not merely left
      // undeleted. A caller that infers "locked" from absence would tell the learner
      // to hunt for a process that does not exist.
      assert.deepStrictEqual(result.deleted, []);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(result.retained, [{ path: draft, reason: 'fingerprint_mismatch' }]);
    } finally {
      Lock.prototype.acquireSync = acquireSync;
    }
    assert.strictEqual(refreshed, true);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
    // A stale fingerprint must not authorize the unlink: the file on disk is the
    // refreshed revision, and the caller's snapshot names a different one.
    let staleReason: 'locked' | 'fingerprint_mismatch' | null = null;
    assert.strictEqual(
      deleteSessionNote(vaultDir, draft, fingerprint, (reason) => {
        staleReason = reason;
      }),
      false,
      'a stale fingerprint must not authorize the unlink'
    );
    assert.strictEqual(staleReason, 'fingerprint_mismatch');
    const lock = new Lock(vaultDir, draft);
    lock.acquireSync();
    lock.release();
  });

  test('a supplied fingerprint map never authorizes a path without a snapshot', () => {
    const draft = writeDraft('DRAFT-S-abcd0019', 'T-scoped', minutesAgo(10));
    const content = fs.readFileSync(draft, 'utf8');
    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [draft], new Map());

    assert.deepStrictEqual(result.deleted, []);
    assert.deepStrictEqual(result.errors, []);
    // Reported as retained-unverified: the caller learns the path was skipped, not
    // that cleanup succeeded.
    assert.deepStrictEqual(result.retained, [{ path: draft, reason: 'unverified' }]);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), content);
  });

  const refreshCases = [
    // Same topic, new bytes: this case must survive on the fingerprint guard, and
    // dies if `deleteSessionNote` stops checking it.
    { refreshedTopicId: 'T-race', label: 'refreshed in place' },
    // Topic rewritten after the scan: this one survives on the topic guard instead.
    // Naming the cases separately keeps the second from reading as fingerprint
    // coverage it never provided.
    { refreshedTopicId: 'T-scoped', label: 'whose topic changed after the scan' },
  ] as const;
  for (const { refreshedTopicId, label } of refreshCases) {
    test(`session end preserves a scanned checkpoint ${label}`, async () => {
      const draft = writeDraft('DRAFT-S-abcd0020', 'T-race', minutesAgo(10));
      const content = fs.readFileSync(draft, 'utf8');
      const refreshedContent = content
        .replace('topic_id: T-race', `topic_id: ${refreshedTopicId}`)
        .replace('Draft body', 'New checkpoint notes');
      const renameSync = fs.renameSync;
      let refreshed = false;
      fs.renameSync = (src, dest) => {
        renameSync(src, dest);
        if (!refreshed && path.basename(String(dest)).startsWith('S-') && String(dest).endsWith('.md')) {
          refreshed = true;
          const lock = new Lock(vaultDir, draft);
          lock.acquireSync();
          try {
            fs.writeFileSync(draft, refreshedContent);
          } finally {
            lock.release();
          }
        }
      };

      try {
        await sessionCommand('end', { topic: 'T-race' });
      } finally {
        fs.renameSync = renameSync;
      }
      assert.strictEqual(refreshed, true);
      assert.strictEqual(fs.existsSync(draft), true, 'a refreshed checkpoint must survive cleanup');
      assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
      assert.strictEqual(process.exitCode, undefined);
      const [sessionPath] = completedSessionPaths();
      assert.ok(sessionPath !== undefined);
      assert.ok(fs.readFileSync(sessionPath, 'utf8').includes(`Draft checkpoint: ${path.basename(draft)}`));
    });
  }

  test('session end leaves a scanned draft in place while its target lock is held', async () => {
    const unlocked = writeDraft('DRAFT-S-eeee0008', 'T-locky', minutesAgo(10));
    const locked = writeDraft('DRAFT-S-ffff0009', 'T-locky', minutesAgo(5));

    const lock = new Lock(vaultDir, locked);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-locky' });

      assert.strictEqual(fs.existsSync(unlocked), false, 'the unlocked draft is consumed as recorded');
      // The deciding assertion: the locked draft is yielded, not deleted. Removing
      // the target lock from `deleteSessionNote` unlinks it and fails here.
      assert.strictEqual(fs.existsSync(locked), true, 'a draft whose target lock is held must survive cleanup');
      // The yield is not a cleanup failure: the session still ends cleanly.
      assert.strictEqual(process.exitCode, undefined);
    } finally {
      lock.release();
    }

    // The session note was written before cleanup, so both scanned drafts stay
    // recorded as consumed markers there — the yield retires the file only.
    const notePath = completedSessionPaths()[0];
    assert.ok(notePath !== undefined);
    const noteBody = parseFrontmatter(fs.readFileSync(notePath, 'utf8')).body;
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(unlocked)}`));
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(locked)}`));
  });

  test('session start --interactive reports fingerprint mismatch (not lock contention or stdin close) even when piped EOF follows the answer', async () => {
    const draft = writeDraft('DRAFT-S-rrrr0021', 'T-scoped', minutesAgo(10));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed during interactive save');

    const realCreateInterface = readline.createInterface;
    const realRenameSync = fs.renameSync;
    const realConsoleError = console.error;
    const errors: string[] = [];

    const inputStream = new PassThrough();
    inputStream.write('s\n');
    // End-of-input follows the answer: EOF must not be reported as the reason a
    // pending draft was left behind when the real cause is a fingerprint mismatch.
    inputStream.end();

    readline.createInterface = (() => realCreateInterface({ input: inputStream, output: new PassThrough() })) as typeof readline.createInterface;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };
    let refreshed = false;
    fs.renameSync = (src, dest) => {
      realRenameSync(src, dest);
      if (!refreshed && path.basename(String(dest)).startsWith('S-') && String(dest).endsWith('.md')) {
        refreshed = true;
        fs.writeFileSync(draft, refreshedContent, 'utf8');
      }
    };

    try {
      await sessionCommand('start', { interactive: true, json: true, topic: 'T-scoped' });
    } finally {
      readline.createInterface = realCreateInterface;
      fs.renameSync = realRenameSync;
      console.error = realConsoleError;
      inputStream.end();
    }

    assert.strictEqual(process.exitCode, 2);
    const errText = errors.join('\n');
    assert.match(errText, /a draft changed during save and was kept on disk/);
    assert.doesNotMatch(errText, /a locked draft was left for its holder/);
    assert.doesNotMatch(errText, /stdin closed/);
    assert.strictEqual(fs.existsSync(path.join(vaultDir, '.palee', 'active-session.md')), false);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
  });

  test('recoverDraft save checks fingerprint under the writer target lock before retiring', async () => {
    const draft = writeDraft('DRAFT-S-uuuu0024', 'T-scoped', minutesAgo(10));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed right before target lock');

    const realAcquireSync = Lock.prototype.acquireSync;
    const realReadFileSync = fs.readFileSync;
    let lockedTargetPath: string | undefined;
    let refreshedBeforeLock = false;
    let verifiedLockHeldDuringFingerprintRead = false;
    Lock.prototype.acquireSync = function (this: Lock) {
      const target = (this as unknown as { targetPath?: string }).targetPath;
      if (!refreshedBeforeLock && String(target ?? '').includes('DRAFT-S-uuuu0024')) {
        refreshedBeforeLock = true;
        lockedTargetPath = target;
        fs.writeFileSync(draft, refreshedContent, 'utf8');
      }
      return realAcquireSync.call(this);
    };
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((
      target: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (
        refreshedBeforeLock &&
        !verifiedLockHeldDuringFingerprintRead &&
        path.resolve(String(target)) === fs.realpathSync(draft)
      ) {
        verifiedLockHeldDuringFingerprintRead = true;
        const probeLock = new Lock(vaultDir, draft);
        assert.throws(
          () => realAcquireSync.call(probeLock),
          /Lock conflict/,
          'writer target lock must be held while checking the draft fingerprint'
        );
      }
      return (realReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync;

    let skipReason: string | undefined;
    try {
      const resolved = await recoverDraft(vaultDir, draft, 'save', (reason) => {
        skipReason = reason;
      });
      assert.strictEqual(resolved, false);
    } finally {
      Lock.prototype.acquireSync = realAcquireSync;
      fs.readFileSync = realReadFileSync;
    }

    assert.strictEqual(refreshedBeforeLock, true);
    assert.strictEqual(verifiedLockHeldDuringFingerprintRead, true);
    assert.strictEqual(lockedTargetPath, fs.realpathSync(draft));
    assert.strictEqual(skipReason, 'fingerprint_mismatch');
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 1, 'the Save wrote its session note before the skipped retirement');
    const [savedPath] = sessions;
    assert.ok(savedPath !== undefined);
    assert.ok(fs.readFileSync(savedPath, 'utf8').includes('Draft body'), 'the saved note holds the draft notes');
    // Lock must be released when skipped so a subsequent writer lock succeeds immediately.
    const writerLock = new Lock(vaultDir, draft);
    writerLock.acquireSync();
    writerLock.release();
  });

  test('recoverDraft save retry writes updated notes when the draft changed after a lock-blocked save', async () => {
    const draft = writeDraft('DRAFT-S-kkkk0015', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    assert.strictEqual(completedSessionPaths().length, 1);

    const updatedContent = fs.readFileSync(draft, 'utf8').replace('Draft body', 'Updated draft body after lock');
    fs.writeFileSync(draft, updatedContent, 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the updated draft must be retired after saving');
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'updated notes must be saved as a new session instead of matching the old snapshot');
    assert.ok(sessions.some((p) => fs.readFileSync(p, 'utf8').includes('Updated draft body after lock')));
  });

  test('recoverDraft save retry writes updated notes on a heading-only refresh', async () => {
    const draft = writeDraft('DRAFT-S-pppp0019', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    assert.strictEqual(completedSessionPaths().length, 1);

    const refreshedWithHeading = fs
      .readFileSync(draft, 'utf8')
      .replace('# Draft Session: DRAFT-S-pppp0019', '# Session: Added user heading\n# Draft Session: DRAFT-S-pppp0019');
    fs.writeFileSync(draft, refreshedWithHeading, 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft must be retired after saving');
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'a heading-only refresh must not match the earlier snapshot');
    assert.ok(sessions.some((p) => fs.readFileSync(p, 'utf8').includes('# Session: Added user heading')));
  });

  test('recoverDraft save retry reuses the existing session when unchanged, even with a user-authored # Session: heading', async () => {
    const draft = writeDraft('DRAFT-S-qqqq0020', 'T-scoped', minutesAgo(10));
    const withUserHeading = fs
      .readFileSync(draft, 'utf8')
      .replace('# Draft Session: DRAFT-S-qqqq0020', '# Session: User heading\n# Draft Session: DRAFT-S-qqqq0020');
    fs.writeFileSync(draft, withUserHeading, 'utf8');

    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    const firstSessions = completedSessionPaths();
    assert.strictEqual(firstSessions.length, 1);

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false);
    assert.deepStrictEqual(completedSessionPaths(), firstSessions, 'unchanged retry must remain idempotent');
  });

  test('recoverDraft save retry writes a new session on a metadata-only started_at refresh', async (t) => {
    // Freeze recovery's clock, not the lock timers. Neither start should trigger the 24h clamp.
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2024-01-01T12:00:00Z') });
    const oldStartedAt = '2024-01-01T11:50:00.000Z';
    const newStartedAt = '2024-01-01T11:51:00.000Z';
    const draft = await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-ssss0022',
      { topic_id: 'T-scoped', started_at: oldStartedAt },
      'Metadata refresh body'
    );

    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    const firstSessions = completedSessionPaths();
    assert.strictEqual(firstSessions.length, 1);

    // Refresh only `started_at` within the ±60s tolerance window, keeping the body identical.
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-ssss0022',
      { topic_id: 'T-scoped', started_at: newStartedAt },
      'Metadata refresh body'
    );

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft must be retired after saving');
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'a metadata-only started_at refresh must not reuse the earlier session');
    const newSessionPath = sessions.find((p) => !firstSessions.includes(p));
    assert.ok(newSessionPath !== undefined);
    const { frontmatter } = parseFrontmatter(fs.readFileSync(newSessionPath, 'utf8'));
    assert.strictEqual(frontmatter?.started_at, newStartedAt);
  });

  test('getConsumedDraftPaths matches versioned fingerprints and stays conservative on legacy markers', async () => {
    const draft = writeDraft('DRAFT-S-mmmm0016', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-scoped' });
    } finally {
      lock.release();
    }

    const beforeRefresh = getTopicDrafts(vaultDir, 'T-scoped');
    assert.strictEqual(getConsumedDraftPaths(vaultDir, beforeRefresh).has(draft), true);

    const refreshedContent = fs.readFileSync(draft, 'utf8').replace('Draft body', 'Refreshed at same path');
    fs.writeFileSync(draft, refreshedContent, 'utf8');
    const afterRefresh = getTopicDrafts(vaultDir, 'T-scoped');
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, afterRefresh).has(draft),
      false,
      'a checkpoint refreshed at the same path must not be treated as already consumed'
    );

    const legacyDraft = writeDraft('DRAFT-S-nnnn0017', 'T-scoped', minutesAgo(8));
    const legacySession = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000001.md');
    fs.writeFileSync(
      legacySession,
      `---\npalee_schema: 1\nsession_id: S-20260101T000000-00000001\ntopic_id: T-scoped\nstarted_at: "${minutesAgo(8)}"\nended_at: "${minutesAgo(7)}"\nduration_minutes: 1\nstatus: completed\n---\n# Session: S-20260101T000000-00000001\n\nDraft checkpoint: ${path.basename(legacyDraft)}\n`,
      'utf8'
    );
    const legacyRecords = getTopicDrafts(vaultDir, 'T-scoped').filter((d) => d.path === legacyDraft);
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, legacyRecords).has(legacyDraft),
      true,
      'legacy path-only markers without a fingerprint remain conservatively consumed'
    );
  });

  test('save records the versioned checkpoint marker its retry matches on', async () => {
    const draft = writeDraft('DRAFT-S-uuuu0052', 'T-scoped', minutesAgo(10));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);

    const [sessionPath] = completedSessionPaths();
    assert.ok(sessionPath !== undefined);
    const { body } = parseFrontmatter(fs.readFileSync(sessionPath, 'utf8'));
    // The deciding assertion: the writer must emit the marker the retry looks for.
    // Without it a save still "succeeds" for every unit test (the legacy body match
    // covers it), and only an e2e retry notices the missing revision.
    assert.ok(
      body.includes(`Draft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`),
      'the saved note must record the exact revision it consumed'
    );
  });

  test('deleteTopicDrafts retains a listed completed note instead of unlinking it', () => {
    const sessionPath = writeCompletedNote(
      'S-20260101T000000-00000060.md',
      'S-20260101T000000-00000060',
      'Completed learning session for T-scoped.',
      minutesAgo(10)
    );
    const content = fs.readFileSync(sessionPath, 'utf8');

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [sessionPath]);

    // The deciding assertion: a caller-supplied path is not trusted to be a draft.
    // The historical re-scan got this guard from its DRAFT-S-*.md filter; an
    // allow-list bypasses that filter, so the note would otherwise be unlinked.
    assert.deepStrictEqual(result.deleted, []);
    assert.deepStrictEqual(result.retained, [{ path: sessionPath, reason: 'not_a_draft' }]);
    assert.strictEqual(fs.readFileSync(sessionPath, 'utf8'), content, 'a completed note is never unlinked');
  });

  test('Save retry writes a new session when a legacy note body differs', async () => {
    const draft = writeDraft('DRAFT-S-eeee0080', 'T-scoped', minutesAgo(10));
    const draftParsed = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const draftBody = draftParsed.body.trim();
    // Markerless note for the same draft, with every identity signal except the body
    // matching: same heading, same recorded start. Body equality is the only revision
    // proof a legacy note carries.
    writeCompletedNote(
      'S-20260101T000000-00000081.md',
      'S-20260101T000000-00000081',
      `${draftBody}\n\nolder notes`,
      String(draftParsed.frontmatter?.started_at ?? minutesAgo(10))
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is stored in the new session');
    // The deciding assertion: a different body cannot be shown to be the revision the
    // note saved, so the retry stores the current one instead of retiring it.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a legacy note with a different body must not absorb the draft'
    );
  });

  test('Save retry reuses a legacy note when the draft start is unreadable', async () => {
    // The draft is created unreadable-start first, and the note is written after it —
    // the order a crashed save leaves behind, which is the only proof a legacy note
    // can offer here.
    const draft = writeDraft('DRAFT-S-mmmm0061', 'T-scoped', 'not-a-date');
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const notePath = writeCompletedNote(
      'S-20260101T000000-00000062.md',
      'S-20260101T000000-00000062',
      draftBody,
      // The instant an earlier pass derived for this draft: the note it wrote is what
      // a retry has to recognise.
      new Date(Date.now() - 5000).toISOString()
    );
    // Make the write order unambiguous rather than trusting filesystem timestamp
    // granularity for two writes in the same millisecond.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(notePath, later, later);

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: a start derived from "now" is not stable across runs,
    // so the legacy match falls back to write order instead of demanding an exact
    // instant no earlier pass could have written.
    assert.deepStrictEqual(completedSessionPaths(), before, 'the legacy note is reused');
  });

  test('Save retry does not retire a refreshed draft against a legacy note', async () => {
    const draft = writeDraft('DRAFT-S-mmmm0063', 'T-scoped', 'not-a-date');
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    writeCompletedNote(
      'S-20260101T000000-00000064.md',
      'S-20260101T000000-00000064',
      draftBody,
      new Date(Date.now() - 5000).toISOString()
    );
    // A metadata-only refresh after the note: the body and the unreadable start both
    // stay as they were, so only the write order can distinguish this from an
    // unchanged retry.
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace('ended_at: null', 'ended_at: null\nreview_note: touched'), 'utf8');
    const newer = new Date(Date.now() + 5000);
    fs.utimesSync(draft, newer, newer);

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft is stored in the new session');
    // The deciding assertion: without write-order proof the note cannot have saved
    // this revision, so the retry writes a session instead of retiring the refresh.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a refreshed draft must not be retired against a note that predates it'
    );
  });

  test('recoverDraft save keeps the notes a lock-blocked session end never copied', async () => {
    const first = writeDraft('DRAFT-S-vvvv0025', 'T-scoped', minutesAgo(10));
    const second = writeDraft('DRAFT-S-wwww0026', 'T-scoped', minutesAgo(5));
    const lock = new Lock(vaultDir, first);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-scoped' });
    } finally {
      lock.release();
    }

    const afterEnd = completedSessionPaths();
    assert.strictEqual(afterEnd.length, 1);
    assert.strictEqual(fs.existsSync(first), true, 'locked draft survives session end');
    assert.strictEqual(fs.existsSync(second), false, 'unlocked draft is consumed and retired');

    // The end note records `first` as consumed but never copies its notes, so
    // answering "Save as session" must store them. Reusing that note would delete
    // the learner's writing while reporting success (#565 review).
    assert.strictEqual(await recoverDraft(vaultDir, first, 'save'), true);
    assert.strictEqual(fs.existsSync(first), false, 'Save retires the leftover draft');
    const afterSave = completedSessionPaths();
    assert.strictEqual(afterSave.length, 2, 'an end marker is not proof the notes were stored');
    const savedNote = afterSave.find((p) => !afterEnd.includes(p));
    assert.ok(savedNote !== undefined);
    assert.match(fs.readFileSync(savedNote, 'utf8'), /Draft body/, 'the notes survive in the new note');
  });

  test('recoverDraft save ignores unsupported-schema notes when checking alreadySavedSessionId, while reusing confirmed sessions', async () => {
    const startedAt = minutesAgo(10);
    const draft = writeDraft('DRAFT-S-yyyy0028', 'T-scoped', startedAt);
    const draftFingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    const snapshotMarker = `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${draftFingerprint}]`;

    // An unsupported-schema note carrying the exact versioned snapshot marker (plus a
    // marker for another draft) must not count as already saved.
    const unsupportedSessionPath = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000002.md');
    fs.writeFileSync(
      unsupportedSessionPath,
      [
        '---',
        'palee_schema: 2',
        'session_id: S-20260101T000000-00000002',
        'topic_id: T-scoped',
        `started_at: "${startedAt}"`,
        `ended_at: "${minutesAgo(5)}"`,
        'duration_minutes: 5',
        'status: completed',
        '---',
        '# Session: S-20260101T000000-00000002',
        '',
        `# Draft Session: ${path.basename(draft, '.md')}`,
        '',
        'Draft body',
        '',
        snapshotMarker,
        'Draft checkpoint: DRAFT-S-other [fingerprint: 0123456789abcdef]',
        '',
      ].join('\n'),
      'utf8'
    );

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'draft must be retired after saving a confirmed session');
    const afterUnsupported = completedSessionPaths();
    assert.strictEqual(afterUnsupported.length, 2, 'unsupported-schema note must not prevent writing a confirmed session');
    const confirmedSavedPath = afterUnsupported.find((p) => p !== unsupportedSessionPath);
    assert.ok(confirmedSavedPath !== undefined);
    const savedParsed = parseFrontmatter(fs.readFileSync(confirmedSavedPath, 'utf8'));
    assert.strictEqual(savedParsed.frontmatter?.palee_schema, 1);

    // Conversely, a confirmed (palee_schema: 1) note carrying the exact versioned snapshot marker
    // must still be recognized as already saved without writing a duplicate session.
    const confirmedDraft = writeDraft('DRAFT-S-zzzz0029', 'T-scoped', startedAt);
    const confirmedFingerprint = computeFingerprint(fs.readFileSync(confirmedDraft, 'utf8'));
    const confirmedMarker = `Draft checkpoint: ${path.basename(confirmedDraft)} [fingerprint: ${confirmedFingerprint}]`;
    const confirmedSessionPath = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000003.md');
    fs.writeFileSync(
      confirmedSessionPath,
      [
        '---',
        'palee_schema: 1',
        'session_id: S-20260101T000000-00000003',
        'topic_id: T-scoped',
        `started_at: "${startedAt}"`,
        `ended_at: "${minutesAgo(5)}"`,
        'duration_minutes: 5',
        'status: completed',
        '---',
        '# Session: S-20260101T000000-00000003',
        '',
        `# Draft Session: ${path.basename(confirmedDraft, '.md')}`,
        '',
        'Draft body',
        '',
        confirmedMarker,
        'Draft checkpoint: DRAFT-S-other [fingerprint: 0123456789abcdef]',
        '',
      ].join('\n'),
      'utf8'
    );

    const beforeConfirmedSave = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, confirmedDraft, 'save'), true);
    assert.strictEqual(fs.existsSync(confirmedDraft), false);
    assert.deepStrictEqual(
      completedSessionPaths(),
      beforeConfirmedSave,
      'confirmed session carrying the exact versioned marker must be reused without duplicating'
    );
  });

  /** Writes a completed session note in the pre-versioned layout (path-only or heading match). */
  function writeCompletedNote(fileName: string, sessionId: string, body: string, startedAt: string): string {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const target = path.join(sessionsDir, fileName);
    fs.writeFileSync(
      target,
      `---\npalee_schema: 1\nsession_id: ${sessionId}\ntopic_id: T-scoped\nstarted_at: "${startedAt}"\nended_at: "${startedAt}"\nduration_minutes: 1\nstatus: completed\n---\n# Session: ${sessionId}\n\n${body}\n`,
      'utf8'
    );
    return target;
  }

  test('getConsumedDraftPaths keeps the path-only contract the exported helper shipped with', () => {
    const draft = writeDraft('DRAFT-S-pppp0040', 'T-scoped', minutesAgo(10));
    writeCompletedNote(
      'S-20260101T000000-00000041.md',
      'S-20260101T000000-00000041',
      `Draft checkpoint: ${path.basename(draft)}`,
      minutesAgo(10)
    );

    // The deciding assertion: a caller holding only paths — the form this helper has
    // always accepted, and still part of the published storage surface — gets the
    // conservative answer. Narrowing the signature to records alone fails to compile
    // here, and at runtime would reach `path.basename(undefined)`.
    assert.strictEqual(getConsumedDraftPaths(vaultDir, [draft]).has(draft), true);

    // A path-only caller has no revision to compare, so a refresh at the same path
    // keeps the conservative answer rather than silently switching semantics.
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace('Draft body', 'Refreshed body'), 'utf8');
    assert.strictEqual(getConsumedDraftPaths(vaultDir, [draft]).has(draft), true);
  });

  test('getConsumedDraftPaths ignores a completed note this build does not claim', () => {
    const draft = writeDraft('DRAFT-S-qqqq0042', 'T-scoped', minutesAgo(10));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    const sessionId = 'S-20260101T000000-00000043';
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.writeFileSync(
      path.join(sessionsDir, `${sessionId}.md`),
      // palee_schema 2 is not a schema this build claims as canonical history.
      `---\npalee_schema: 2\nsession_id: ${sessionId}\ntopic_id: T-scoped\nstarted_at: "${minutesAgo(10)}"\nended_at: "${minutesAgo(9)}"\nstatus: completed\n---\n# Session: ${sessionId}\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]\n`,
      'utf8'
    );

    const records = getTopicDrafts(vaultDir, 'T-scoped');
    // The deciding assertion: recovery and the derived views require a confirmed
    // session, so a note they would not claim cannot prove a draft was consumed.
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      false,
      'an unsupported-schema note must not count as evidence of consumption'
    );
  });

  test('Save retry reuses its own note when a blank line sits before the trailing marker', async () => {
    const draft = writeDraft('DRAFT-S-rrrr0044', 'T-scoped', minutesAgo(10));
    const draftFile = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000045.md',
      'S-20260101T000000-00000045',
      // The layout `save` writes — notes, then the trailing marker — with a blank
      // line inserted before the marker while editing.
      `${draftFile.body.trim()}\n\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the consumed checkpoint is retired');
    // The deciding assertion: position does not matter for a note that carries the
    // notes, so the edited layout is recognised instead of duplicating the session.
    assert.deepStrictEqual(completedSessionPaths(), before, 'the edited layout must not duplicate the session');
  });

  test('Save retry reuses a note carrying a CRLF draft body', async () => {
    const draftId = 'DRAFT-S-cccc0070';
    const startedAt = minutesAgo(10);
    const crlfDraft = draftPath(draftId);
    fs.mkdirSync(path.dirname(crlfDraft), { recursive: true });
    const crlfBody = `# Draft Session: ${draftId}\r\n\r\nLine one\r\nLine two`;
    fs.writeFileSync(
      crlfDraft,
      `---\r\npalee_schema: 1\r\nsession_id: ${draftId}\r\ntopic_id: T-scoped\r\nstarted_at: "${startedAt}"\r\nended_at: null\r\nstatus: draft\r\n---\r\n${crlfBody}\r\n`,
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(crlfDraft, 'utf8'));
    const sessionId = 'S-20260101T000000-00000071';
    const marker = `Draft checkpoint: ${path.basename(crlfDraft)} [fingerprint: ${fingerprint}]`;
    fs.writeFileSync(
      path.join(vaultDir, '.palee', 'sessions', `${sessionId}.md`),
      `---\r\npalee_schema: 1\r\nsession_id: ${sessionId}\r\ntopic_id: T-scoped\r\nstarted_at: "${startedAt}"\r\nended_at: "${startedAt}"\r\nduration_minutes: 1\r\nstatus: completed\r\n---\r\n# Session: ${sessionId}\r\n\r\n${crlfBody}\r\n\r\n${marker}\r\n`,
      'utf8'
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, crlfDraft, 'save'), true);
    assert.strictEqual(fs.existsSync(crlfDraft), false, 'the draft is retired');
    // The deciding assertion: an unchanged CRLF revision must not look changed just
    // because the extracted body is rebuilt with LF.
    assert.deepStrictEqual(completedSessionPaths(), before, 'a CRLF body must not duplicate the session');
  });

  test('deleteTopicDrafts reports a draft that became unparseable as a cleanup error', () => {
    const draft = writeDraft('DRAFT-S-dddd0072', 'T-scoped', minutesAgo(10));
    const broken = fs.readFileSync(draft, 'utf8').replace('topic_id: T-scoped', 'topic_id: [unclosed');
    fs.writeFileSync(draft, broken, 'utf8');
    const fingerprint = computeFingerprint(broken);

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [draft], new Map([[draft, fingerprint]]));

    // The deciding assertion: a damaged checkpoint is a cleanup failure, not a
    // "no longer a checkpoint" retention — the documented outcome is the partial-
    // failure channel, so a learner learns to repair it.
    assert.strictEqual(result.errors.length, 1, 'a parse failure is a cleanup error');
    assert.deepStrictEqual(result.retained, [], 'a damaged file is not merely retained');
    assert.strictEqual(fs.existsSync(draft), true, 'nothing is deleted');
  });

  test('Save retry does not reuse a legacy note after a metadata-only refresh', async () => {
    const draftId = 'DRAFT-S-ssss0046';
    const originalStart = minutesAgo(10);
    const draft = writeDraft(draftId, 'T-scoped', originalStart);
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    writeCompletedNote(
      'S-20260101T000000-00000047.md',
      'S-20260101T000000-00000047',
      // No marker at all: a note written before checkpoints were versioned, matched
      // only by the draft heading and an identical body.
      draftBody,
      originalStart
    );

    // Refresh only the draft's `started_at`: the body stays byte-identical, so a
    // body-only match cannot tell this apart from an unchanged retry.
    const refreshedStart = new Date(Date.now() - 9.5 * 60 * 1000).toISOString();
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace(originalStart, refreshedStart), 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    const sessions = completedSessionPaths();
    // The deciding assertion: reusing the legacy note would retire the refresh and
    // keep the old start time. A metadata change the note cannot disprove must
    // produce a new session instead.
    assert.strictEqual(sessions.length, 2, 'a legacy note cannot absorb a refreshed started_at');
    const refreshedNote = sessions.find((p) => !p.endsWith('S-20260101T000000-00000047.md'));
    assert.ok(refreshedNote !== undefined);
    const { frontmatter } = parseFrontmatter(fs.readFileSync(refreshedNote, 'utf8'));
    assert.strictEqual(frontmatter?.started_at, refreshedStart, 'the refreshed start time is preserved');
  });

  test('Save retry still reuses an unchanged legacy note', async () => {
    const draftId = 'DRAFT-S-tttt0048';
    const start = minutesAgo(10);
    const draft = writeDraft(draftId, 'T-scoped', start);
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    writeCompletedNote(
      'S-20260101T000000-00000049.md',
      'S-20260101T000000-00000049',
      draftBody,
      start
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The companion assertion to the test above: the stricter identity rule must not
    // turn every legacy retry into a duplicate.
    assert.deepStrictEqual(completedSessionPaths(), before, 'an unchanged legacy retry reuses the note');
  });

  test('Save retry reuses a saved note that gained a preamble above the draft body', async () => {
    const draft = writeDraft('DRAFT-S-hhhh0094', 'T-scoped', minutesAgo(10));
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000095.md',
      'S-20260101T000000-00000095',
      `Reviewed the notes below before saving.\n\n${draftBody}\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: the notes are present as the tail of the body above the
    // exact marker, so an edit that only added a preamble must not duplicate the
    // session. A summary that does not end with the notes still fails to qualify.
    assert.deepStrictEqual(completedSessionPaths(), before, 'a preamble must not duplicate the session');
  });

  test('Save retry keeps a copied session heading inside the notes', async () => {
    const draftId = 'DRAFT-S-kkkk0101';
    const sessionId = 'S-20260101T000000-00000100';
    // A draft whose notes open with a line identical to the generated envelope — a
    // heading the learner copied out of a session note.
    const draftBody = `# Session: ${sessionId}\n\nNotes after a copied heading`;
    const draft = draftPath(draftId);
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(
      draft,
      `---\npalee_schema: 1\nsession_id: ${draftId}\ntopic_id: T-scoped\nstarted_at: "${minutesAgo(10)}"\nended_at: null\nstatus: draft\n---\n${draftBody}\n`,
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      `S-20260101T000000-00000100.md`,
      sessionId,
      `${draftBody}\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: only the writer's own envelope line is stripped, so an
    // identical heading inside the notes survives the comparison. Stripping every
    // matching line makes the note look like it lacks the notes and duplicates it.
    assert.deepStrictEqual(completedSessionPaths(), before, 'a copied heading must not duplicate the session');
  });

  test('Save retry treats an equal-mtime legacy match as unproven', async () => {
    const draft = writeDraft('DRAFT-S-llll0102', 'T-scoped', 'not-a-date');
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const notePath = writeCompletedNote(
      'S-20260101T000000-00000103.md',
      'S-20260101T000000-00000103',
      draftBody,
      new Date(Date.now() - 5000).toISOString()
    );
    // Metadata-only refresh, then give both files the same timestamp: ordering cannot
    // separate "the note already saved this" from "the draft changed after the note",
    // so the revision is unproven.
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace('ended_at: null', 'ended_at: null\nreview_note: touched'), 'utf8');
    const same = new Date(Date.now() + 5000);
    fs.utimesSync(draft, same, same);
    fs.utimesSync(notePath, same, same);

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft is stored in a new session');
    // The deciding assertion: equal mtimes prove nothing, and the safe outcome is a
    // duplicate rather than retiring a revision the note may never have recorded.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'an unprovable revision must not be retired'
    );
  });

  test('Save retry refuses a legacy match when another note records a different revision', async () => {
    const draft = writeDraft('DRAFT-S-mmmm0110', 'T-scoped', minutesAgo(10));
    const parsedDraft = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const draftBody = parsedDraft.body.trim();
    const start = String(parsedDraft.frontmatter?.started_at ?? minutesAgo(10));
    // Legacy note that would match on its own: same heading, same body, same recorded
    // start, and written after the draft.
    const legacyNote = writeCompletedNote(
      'S-20260101T000000-00000111.md',
      'S-20260101T000000-00000111',
      draftBody,
      start
    );
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(legacyNote, later, later);
    // A confirmed note that records a *different* revision of the same file.
    writeCompletedNote(
      'S-20260102T000000-00000112.md',
      'S-20260102T000000-00000112',
      `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${'0'.repeat(64)}]`,
      start
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is stored in the new session');
    // The deciding assertion: versioned evidence for another revision outranks a legacy
    // body match, so filename order cannot let the markerless note absorb the draft.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a legacy match must be vetoed by versioned evidence for another revision'
    );
  });

  test('Save retry finds the notes below the marker too', async () => {
    const draft = writeDraft('DRAFT-S-nnnn0113', 'T-scoped', minutesAgo(10));
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000114.md',
      'S-20260101T000000-00000114',
      // The learner moved the marker above the notes while editing the saved note.
      `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]\n\n${draftBody}`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: the notes are present outside the marker line, so the
    // note qualifies even though they sit below it.
    assert.deepStrictEqual(completedSessionPaths(), before, 'notes below the marker must still count');
  });

  test('getConsumedDraftPaths does not treat a short digest as versioned evidence', () => {
    const draft = writeDraft('DRAFT-S-oooo0115', 'T-scoped', minutesAgo(10));
    writeCompletedNote(
      'S-20260101T000000-00000116.md',
      'S-20260101T000000-00000116',
      // A path-only marker plus a malformed versioned line: only a full 64-character
      // digest is revision evidence, so the legacy line still decides.
      `Draft checkpoint: ${path.basename(draft)}\nDraft checkpoint: ${path.basename(draft)} [fingerprint: 0123456789abcdef]`,
      minutesAgo(10)
    );

    const records = getTopicDrafts(vaultDir, 'T-scoped');
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      true,
      'a short digest must not override a legacy marker'
    );
  });

  test('getConsumedDraftPaths lets versioned evidence outrank an older path-only marker', () => {
    const draft = writeDraft('DRAFT-S-iiii0096', 'T-scoped', minutesAgo(10));
    // Older note: a legacy path-only marker for this file.
    writeCompletedNote(
      'S-20260101T000000-00000097.md',
      'S-20260101T000000-00000097',
      `Draft checkpoint: ${path.basename(draft)}`,
      minutesAgo(10)
    );
    // Newer note: a versioned marker for a *different* revision of the same file.
    writeCompletedNote(
      'S-20260102T000000-00000098.md',
      'S-20260102T000000-00000098',
      `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${'0'.repeat(64)}]`,
      minutesAgo(5)
    );

    const records = getTopicDrafts(vaultDir, 'T-scoped');
    // The deciding assertion: a note-by-note decision would let the older path-only
    // marker win by being read first and report a refreshed checkpoint as consumed.
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      false,
      'versioned evidence for another revision must outrank a legacy path-only marker'
    );
  });

  test('deleteSessionNote reports a damaged lock directory instead of yielding to it', () => {
    const draft = writeDraft('DRAFT-S-jjjj0099', 'T-scoped', minutesAgo(10));
    // Discover the hashed lock path, then plant a plain file there: an invalid lock
    // directory that no holder owns.
    const probe = new Lock(vaultDir, draft);
    probe.acquireSync();
    const locksDir = path.join(vaultDir, '.palee', 'locks');
    const [lockEntry] = fs.readdirSync(locksDir);
    probe.release();
    assert.ok(lockEntry !== undefined);
    const lockPath = path.join(locksDir, lockEntry);
    fs.rmSync(lockPath, { recursive: true, force: true });
    fs.writeFileSync(lockPath, 'not a directory', 'utf8');

    let skippedReason: string | null = null;
    // The deciding assertion: a damaged lock tree has no holder to yield to, so it is
    // reported as needing repair instead of as ordinary contention.
    assert.throws(
      () => deleteSessionNote(vaultDir, draft, undefined, (reason) => { skippedReason = reason; }),
      /Lock repair needed/,
      'a damaged lock directory must surface its diagnostic'
    );
    assert.strictEqual(skippedReason, null, 'a damaged lock tree is not a live holder');
    assert.strictEqual(fs.existsSync(draft), true, 'nothing is deleted');
  });

  // #655 — a completed `session end` can leave a checkpoint it already
  // recorded behind (held lock, refresh during the pass). A later
  // non-interactive start must retire that consumed leftover under strict
  // versioned evidence instead of refusing on a decision already made — but a
  // marker proves consumption, not that the notes were copied, so it saves the
  // notes before unlinking.
  test('session start saves the consumed draft notes before retiring the marker-only leftover (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0001', 'T-scoped', minutesAgo(30));
    const draftContent = fs.readFileSync(draft, 'utf8');
    const draftBody = parseFrontmatter(draftContent).body.trim();
    const fingerprint = computeFingerprint(draftContent);
    const completionNote = writeCompletedNote(
      'S-gate0001.md',
      'S-gate0001',
      `Completed learning session for T-scoped.\nDuration: 1 min.\nDraft checkpoint: DRAFT-S-gate0001.md [fingerprint: ${fingerprint}]`,
      minutesAgo(30)
    );
    const before = completedSessionPaths();

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, undefined, 'a consumed leftover must not hold the start at exit 2');
    assert.strictEqual(fs.existsSync(draft), false, 'the already-consumed checkpoint is retired');
    assert.ok(
      !fs.readFileSync(completionNote, 'utf8').includes(draftBody),
      'the session-end completion note carries only the marker, not the notes'
    );
    const added = completedSessionPaths().filter((p) => !before.includes(p));
    const savedNote = added[0];
    assert.ok(savedNote !== undefined, 'a notes-bearing session is written before the draft is retired');
    assert.strictEqual(added.length, 1);
    const saved = fs.readFileSync(savedNote, 'utf8');
    assert.ok(saved.includes(draftBody), 'the draft notes are durably stored before the only copy is unlinked');
    assert.ok(saved.includes(`Draft checkpoint: DRAFT-S-gate0001.md [fingerprint: ${fingerprint}]`));
  });

  test('session start reuses a consumed note that already carries the draft notes (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0008', 'T-scoped', minutesAgo(30));
    const draftContent = fs.readFileSync(draft, 'utf8');
    const draftBody = parseFrontmatter(draftContent).body.trim();
    const fingerprint = computeFingerprint(draftContent);
    writeCompletedNote(
      'S-gate0008.md',
      'S-gate0008',
      `${draftBody}\n\nDraft checkpoint: DRAFT-S-gate0008.md [fingerprint: ${fingerprint}]`,
      minutesAgo(30)
    );
    const before = completedSessionPaths();

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, undefined, 'the consumed leftover does not hold the start at exit 2');
    assert.strictEqual(fs.existsSync(draft), false, 'the consumed checkpoint is retired');
    assert.strictEqual(
      completedSessionPaths().length,
      before.length,
      'a marked note that already carries the notes is reused instead of writing a duplicate'
    );
  });

  test('a refused phantom-topic start leaves a consumed leftover untouched (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0009', 'T-scoped', minutesAgo(30));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    const completionNote = writeCompletedNote(
      'S-gate0009.md',
      'S-gate0009',
      `Draft checkpoint: DRAFT-S-gate0009.md [fingerprint: ${fingerprint}]`,
      minutesAgo(30)
    );
    const before = completedSessionPaths();
    const completionBefore = fs.readFileSync(completionNote, 'utf8');
    const hotBefore = fs.existsSync(path.join(vaultDir, '.palee', 'hot.md'));

    await sessionCommand('start', { topic: 'T-does-not-exist-999' });
    assert.strictEqual(process.exitCode, 2, 'the phantom topic refuses the start');
    assert.strictEqual(fs.existsSync(draft), true, 'validation runs before any draft retirement');
    assert.strictEqual(fs.readFileSync(completionNote, 'utf8'), completionBefore);
    assert.strictEqual(completedSessionPaths().length, before.length, 'no session was saved');
    assert.strictEqual(
      fs.existsSync(path.join(vaultDir, '.palee', 'hot.md')),
      hotBefore,
      'no derived view was created'
    );
  });

  test('a draft refreshed after the gate snapshot is not saved or retired on stale evidence (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0010', 'T-scoped', minutesAgo(30));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const fingerprint = computeFingerprint(originalContent);
    writeCompletedNote(
      'S-gate0010.md',
      'S-gate0010',
      `Draft checkpoint: DRAFT-S-gate0010.md [fingerprint: ${fingerprint}]`,
      minutesAgo(30)
    );
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed body');
    const before = completedSessionPaths();
    const realReadSync = fs.readSync;
    let flipped = false;
    (fs as any).readSync = (...args: unknown[]) => {
      const result = (realReadSync as (...a: unknown[]) => number).apply(fs, args);
      if (!flipped) {
        flipped = true;
        fs.writeFileSync(draft, refreshedContent, 'utf8');
      }
      return result;
    };
    try {
      await sessionCommand('start', { topic: 'T-scoped' });
    } finally {
      (fs as any).readSync = realReadSync;
    }

    assert.strictEqual(process.exitCode, 2, 'the refreshed draft is not consumed by the old marker');
    assert.strictEqual(fs.existsSync(draft), true, 'the refreshed checkpoint survives');
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
    assert.strictEqual(completedSessionPaths().length, before.length, 'no session was written');
  });

  test('recoverDraft save refuses a draft whose snapshot fingerprint changed (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0011', 'T-scoped', minutesAgo(10));
    const before = completedSessionPaths();
    const reasons: string[] = [];
    const saved = await recoverDraft(
      vaultDir,
      draft,
      'save',
      (reason) => reasons.push(reason),
      'a'.repeat(64)
    );
    assert.strictEqual(saved, false);
    assert.deepStrictEqual(reasons, ['fingerprint_mismatch']);
    assert.strictEqual(fs.existsSync(draft), true, 'the draft is kept');
    assert.strictEqual(completedSessionPaths().length, before.length, 'no session is written');
  });

  test('recoverDraft save rescues a draft larger than the note source cap (#655 review)', async () => {
    const draft = draftPath('DRAFT-S-big00002');
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-big00002',
      { topic_id: 'T-scoped', started_at: minutesAgo(10) },
      'y'.repeat(600 * 1024)
    );
    const beforeSize = fs.statSync(draft).size;
    assert.ok(beforeSize > 512 * 1024, 'the fixture draft is over the normal read cap');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the oversized draft is retired after saving');
    const saved = completedSessionPaths();
    assert.strictEqual(saved.length, 1, 'its notes land in a completed session');
    assert.ok(fs.statSync(saved[0] as string).size > 512 * 1024, 'the saved note carries the oversized body');
  });

  test('recoverDraft save recognises its near-cap completed note on retry (#655 review)', async () => {
    const draft = draftPath('DRAFT-S-near00001');
    const probe = draftPath('DRAFT-S-near00002');
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-near00002',
      { topic_id: 'T-scoped', started_at: minutesAgo(10) },
      'p'
    );
    const draftOverhead = fs.statSync(probe).size - 1;
    fs.unlinkSync(probe);
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-near00001',
      { topic_id: 'T-scoped', started_at: minutesAgo(10) },
      'n'.repeat(512 * 1024 - draftOverhead - 32)
    );
    const draftSize = fs.statSync(draft).size;
    assert.ok(draftSize <= 512 * 1024, 'the fixture draft itself stays under the normal cap');

    const lock = new Lock(vaultDir, draft);
    await lock.acquire();
    let first: boolean;
    try {
      first = await recoverDraft(vaultDir, draft, 'save');
    } finally {
      lock.release();
    }
    assert.strictEqual(first, false, 'a held draft lock skips the unlink after writing');
    assert.strictEqual(fs.existsSync(draft), true, 'the draft survives the skipped unlink');
    const saved = completedSessionPaths();
    assert.strictEqual(saved.length, 1);
    assert.ok(
      fs.statSync(saved[0] as string).size > 512 * 1024,
      'the completed note crosses the normal cap after the marker/envelope is added'
    );

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true, 'the retry retires the draft');
    assert.strictEqual(fs.existsSync(draft), false);
    assert.strictEqual(completedSessionPaths().length, 1, 'the retry reuses the over-cap completed note instead of duplicating');
  });

  test('non-interactive start recognises a near-cap draft from its over-cap completed note (#655 review)', async () => {
    const draft = draftPath('DRAFT-S-near00003');
    const probe = draftPath('DRAFT-S-near00004');
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-near00004',
      { topic_id: 'T-scoped', started_at: minutesAgo(10) },
      'p'
    );
    const draftOverhead = fs.statSync(probe).size - 1;
    fs.unlinkSync(probe);
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-near00003',
      { topic_id: 'T-scoped', started_at: minutesAgo(10) },
      'n'.repeat(512 * 1024 - draftOverhead - 32)
    );
    const lock = new Lock(vaultDir, draft);
    await lock.acquire();
    let first: boolean;
    try {
      first = await recoverDraft(vaultDir, draft, 'save');
    } finally {
      lock.release();
    }
    assert.strictEqual(first, false, 'the lock retains the draft after writing its over-cap note');
    const saved = completedSessionPaths();
    assert.strictEqual(saved.length, 1);
    assert.ok(fs.statSync(saved[0] as string).size > 512 * 1024);
    assert.strictEqual(fs.existsSync(draft), true);

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(
      process.exitCode,
      undefined,
      'the gate candidate ceiling reaches the over-cap completion note and retires the leftover'
    );
    assert.strictEqual(fs.existsSync(draft), false, 'the consumed leftover is retired');
    assert.strictEqual(completedSessionPaths().length, 1, 'the saved session is reused');
  });

  test('readNoteSnapshotResult enforces exact maxBytes boundaries and detects growth (#655 review)', () => {
    const note = path.join(vaultDir, '.palee', 'snapshot-limit.md');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, '12345678', 'utf8');

    const exact = readNoteSnapshotResult(vaultDir, note, 8);
    assert.strictEqual(exact.ok, true, 'a file exactly at the cap is accepted');
    if (exact.ok) assert.strictEqual(exact.snapshot.content, '12345678');
    assert.strictEqual(exact.ok ? exact.snapshot.size : -1, 8);

    const over = readNoteSnapshotResult(vaultDir, note, 7);
    assert.strictEqual(over.ok, false, 'one byte over the cap is refused');
    if (!over.ok) assert.match(over.reason, /Oversized source/);

    fs.writeFileSync(note, 'abcd', 'utf8');
    const realReadSync = fs.readSync;
    let appended = false;
    (fs as any).readSync = (...args: unknown[]) => {
      const result = (realReadSync as (...a: unknown[]) => number).apply(fs, args);
      if (!appended) {
        appended = true;
        fs.appendFileSync(note, '!');
      }
      return result;
    };
    let grown: ReturnType<typeof readNoteSnapshotResult>;
    try {
      grown = readNoteSnapshotResult(vaultDir, note, 64);
    } finally {
      (fs as any).readSync = realReadSync;
    }
    assert.strictEqual(grown.ok, false, 'a file that grows after fstat is refused');
    if (!grown.ok) assert.match(grown.reason, /changed while being inspected/);
  });

  test('getConsumedDraftPaths disables legacy fallback for fingerprinted drafts when candidate evidence is incomplete (#655 review)', async () => {
    const legacyDraft = writeDraft('DRAFT-S-incomp001', 'T-scoped', minutesAgo(10));
    const legacyFingerprint = computeFingerprint(fs.readFileSync(legacyDraft, 'utf8'));
    const exactDraft = writeDraft('DRAFT-S-incomp002', 'T-scoped', minutesAgo(10));
    const exactFingerprint = computeFingerprint(fs.readFileSync(exactDraft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000090.md',
      'S-20260101T000000-00000090',
      'Draft checkpoint: DRAFT-S-incomp001.md',
      minutesAgo(5)
    );
    writeCompletedNote(
      'S-20260101T000000-00000091.md',
      'S-20260101T000000-00000091',
      `Draft checkpoint: DRAFT-S-incomp002.md [fingerprint: ${exactFingerprint}]`,
      minutesAgo(5)
    );
    // An unreadable/oversized candidate could have held another marker revision;
    // it must stop the legacy fallback for every fingerprinted draft, while an
    // exact versioned match and the path-only caller contract stay intact.
    const oversizedCandidate = path.join(
      vaultDir,
      '.palee',
      'sessions',
      'S-20260101T000000-00000092.md'
    );
    fs.writeFileSync(
      oversizedCandidate,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000092\ntopic_id: T-scoped\nstatus: completed\n---\n' +
        'z'.repeat(600 * 1024),
      'utf8'
    );
    const consumedState = getConsumedDraftPathsState(vaultDir, [
      { path: legacyDraft, fingerprint: legacyFingerprint },
      { path: exactDraft, fingerprint: exactFingerprint },
    ]);
    assert.strictEqual(consumedState.consumed.has(legacyDraft), false);
    assert.strictEqual(consumedState.uncertain.has(legacyDraft), true, 'legacy evidence with incomplete candidates is uncertain, not fresh');
    assert.strictEqual(consumedState.consumed.has(exactDraft), true);
    const consumed = getConsumedDraftPaths(vaultDir, [
      { path: legacyDraft, fingerprint: legacyFingerprint },
      { path: exactDraft, fingerprint: exactFingerprint },
    ]);
    assert.strictEqual(consumed.has(legacyDraft), false, 'legacy marker is not authoritative with incomplete candidates');
    assert.strictEqual(consumed.has(exactDraft), true, 'an exact versioned match still counts');
    const pathOnlyConsumed = getConsumedDraftPaths(vaultDir, [legacyDraft]);
    assert.strictEqual(pathOnlyConsumed.has(legacyDraft), true, 'path-only callers keep their existing contract');
  });

  test('recoverDraft save clears a markerless active topic belonging to the saved draft, preserves a different one (#655 review)', async () => {
    const startedAt = minutesAgo(30);
    const sameDraft = writeDraft('DRAFT-S-gate0014', 'T-scoped', startedAt);
    await updateHotMemory(vaultDir, null, 'T-scoped', '', startedAt);
    assert.strictEqual(await recoverDraft(vaultDir, sameDraft, 'save'), true);
    const clearedHot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(clearedHot.frontmatter?.active_topic, null, 'the completed markerless session is not left active');
    assert.strictEqual(clearedHot.frontmatter?.started_at, null);

    const otherStart = minutesAgo(20);
    const otherDraft = writeDraft('DRAFT-S-gate0015', 'T-other', otherStart);
    await updateHotMemory(vaultDir, null, 'T-scoped', '', startedAt);
    assert.strictEqual(await recoverDraft(vaultDir, otherDraft, 'save'), true);
    const preservedHot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(preservedHot.frontmatter?.active_topic, 'T-scoped', 'a different active session is preserved');
    assert.strictEqual(preservedHot.frontmatter?.started_at, startedAt);
  });

  test('session end keeps an uncertain legacy-marker draft out of its start time and cleanup (#655 review)', async () => {
    const oldStart = minutesAgo(30);
    const liveStart = minutesAgo(5);
    const uncertainDraft = writeDraft('DRAFT-S-old00001', 'T-scoped', oldStart);
    writeCompletedNote(
      'S-oldmarker01.md',
      'S-oldmarker01',
      'Draft checkpoint: DRAFT-S-old00001.md',
      oldStart
    );
    const unrelated = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000095.md');
    fs.mkdirSync(path.dirname(unrelated), { recursive: true });
    fs.writeFileSync(
      unrelated,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000095\ntopic_id: T-scoped\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T00:01:00.000Z"\nstatus: completed\n---\n' +
        'c'.repeat(600 * 1024),
      'utf8'
    );
    await writeActiveSession(vaultDir, {
      session_id: 'S-20260101T000000-00000096',
      topic_id: 'T-scoped',
      started_at: liveStart,
    });
    await sessionCommand('end', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, undefined);
    assert.strictEqual(fs.existsSync(uncertainDraft), true, 'the uncertain draft is not retired as part of the new session');
    const live = loadSessions(vaultDir).find((session) => session.sessionId === 'S-20260101T000000-00000096');
    assert.ok(live !== undefined);
    assert.strictEqual(live?.frontmatter?.started_at, liveStart, 'the live marker start is used, not the old draft start');
    assert.strictEqual(
      fs.readFileSync(live?.filePath as string, 'utf8').includes('DRAFT-S-old00001'),
      false,
      'the uncertain draft is not recorded as consumed by the new session'
    );
  });

  test('session end with only an uncertain draft refuses instead of creating fake sessions (#655 review)', async () => {
    const oldStart = minutesAgo(30);
    const uncertainDraft = writeDraft('DRAFT-S-fake0001', 'T-scoped', oldStart);
    writeCompletedNote(
      'S-fakemarker01.md',
      'S-fakemarker01',
      'Draft checkpoint: DRAFT-S-fake0001.md',
      oldStart
    );
    const unrelated = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000099.md');
    fs.writeFileSync(
      unrelated,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000099\ntopic_id: T-scoped\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T00:01:00.000Z"\nstatus: completed\n---\n' +
        'u'.repeat(600 * 1024),
      'utf8'
    );
    const before = fs.readdirSync(path.join(vaultDir, '.palee', 'sessions')).sort();
    await sessionCommand('end', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'refusing a phantom end uses the usage exit code');
    assert.strictEqual(
      fs.readdirSync(path.join(vaultDir, '.palee', 'sessions')).sort().join('\n'),
      before.join('\n'),
      'no new completed session is written when the only draft evidence is uncertain'
    );
    assert.strictEqual(fs.existsSync(uncertainDraft), true);
    process.exitCode = undefined;
    await sessionCommand('end', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'repeated refusal keeps the usage exit code');
    assert.strictEqual(
      fs.readdirSync(path.join(vaultDir, '.palee', 'sessions')).sort().join('\n'),
      before.join('\n'),
      'repeated end calls do not mint phantom sessions'
    );
  });

  test('session end with uncertain draft and markerless hot active ends legacy work but keeps the draft (#655 review)', async () => {
    const oldStart = minutesAgo(30);
    const uncertainDraft = writeDraft('DRAFT-S-hot00001', 'T-scoped', oldStart);
    writeCompletedNote(
      'S-hotmarker01.md',
      'S-hotmarker01',
      'Draft checkpoint: DRAFT-S-hot00001.md',
      oldStart
    );
    const unrelated = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000100.md');
    fs.writeFileSync(
      unrelated,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000100\ntopic_id: T-scoped\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T00:01:00.000Z"\nstatus: completed\n---\n' +
        'v'.repeat(600 * 1024),
      'utf8'
    );
    await updateHotMemory(vaultDir, null, 'T-scoped', '', oldStart);
    await sessionCommand('end', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, undefined, 'markerless hot active work still ends normally');
    assert.strictEqual(fs.existsSync(uncertainDraft), true, 'the uncertain draft survives');
    const ended = loadSessions(vaultDir).find(
      (session) =>
        !session.isDraft &&
        session.frontmatter?.started_at === oldStart &&
        session.sessionId !== 'S-hotmarker01'
    );
    assert.ok(ended !== undefined, 'the legacy active session was recorded');
    assert.strictEqual(
      fs.readFileSync(ended?.filePath as string, 'utf8').includes('DRAFT-S-hot00001'),
      false,
      'the uncertain draft is not recorded as consumed'
    );
  });

  test('recoverDraft save accepts a trailing-whitespace closing fence with a large body (#655 review)', async () => {
    const startedAt = minutesAgo(10);
    const draft = draftPath('DRAFT-S-fence0001');
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(
      draft,
      `---\npalee_schema: 1\nsession_id: DRAFT-S-fence0001\ntopic_id: T-scoped\nstarted_at: "${startedAt}"\nended_at: null\nstatus: draft\n--- \n` +
        'f'.repeat(20 * 1024),
      'utf8'
    );
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false);
    assert.strictEqual(completedSessionPaths().length, 1);
  });

  test('sessionFrontmatterExceedsCap matches parser closing fences, BOM and CRLF boundaries (#655 review)', () => {
    // Exact byte boundary through the three-byte closing fence prefix.
    assert.strictEqual(sessionFrontmatterExceedsCap('---\na: 1\n---\nbody', 12), false);
    assert.strictEqual(sessionFrontmatterExceedsCap('---\na: 1\n---\nbody', 11), true);
    // Closing fence trailing whitespace/text is body bytes, not header bytes.
    assert.strictEqual(
      sessionFrontmatterExceedsCap('---\na: 1\n--- \n' + 'b'.repeat(100 * 1024)),
      false
    );
    assert.strictEqual(
      sessionFrontmatterExceedsCap('---\na: 1\n---' + 'b'.repeat(100 * 1024)),
      false
    );
    assert.strictEqual(
      sessionFrontmatterExceedsCap('---\na: 1\n----\n' + 'b'.repeat(100 * 1024)),
      false
    );
    // BOM-prefixed headers use the same fence rules as parseFrontmatter.
    assert.strictEqual(
      sessionFrontmatterExceedsCap(
        '\uFEFF---\n' + 'key: 1\n'.repeat(3000) + '---\nbody'
      ),
      true
    );
    assert.strictEqual(sessionFrontmatterExceedsCap('\uFEFF---\na: 1\n---\nbody'), false);
    // CRLF counts both bytes per line ending; exact boundary and a fixture
    // that exceeds the cap only when the CR bytes are counted.
    const crlfExact = '---\r\nk: 1\r\n---\r\nbody';
    assert.strictEqual(sessionFrontmatterExceedsCap(crlfExact, 14), false);
    assert.strictEqual(sessionFrontmatterExceedsCap(crlfExact, 13), true);
    const manyCrlfLines = Array.from({ length: 1900 }, (_, index) => `k${index}: 1`).join('\r\n');
    assert.strictEqual(
      sessionFrontmatterExceedsCap('---\r\n' + manyCrlfLines + '\r\n---\r\nbody'),
      true
    );
    const shortCrlfLines = Array.from({ length: 1400 }, (_, index) => `k${index}: 1`).join('\r\n');
    assert.strictEqual(
      sessionFrontmatterExceedsCap('---\r\n' + shortCrlfLines + '\r\n---\r\nbody'),
      false
    );
    assert.ok(MAX_SESSION_FRONTMATTER_BYTES > 0);
  });

  test('recoverDraft save vetoes legacy reuse for a truncated candidate session (#655 review)', async () => {
    const draft = writeDraft('DRAFT-S-veto0003', 'T-scoped', minutesAgo(10));
    const draftParsed = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const legacyNote = writeCompletedNote(
      'S-20260101T000000-00000078.md',
      'S-20260101T000000-00000078',
      draftParsed.body.trim(),
      String(draftParsed.frontmatter?.started_at ?? minutesAgo(10))
    );
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(legacyNote, later, later);
    fs.writeFileSync(
      path.join(vaultDir, '.palee', 'sessions', 'S-20260102T000000-00000079.md'),
      '---\npalee_schema: 1\nsession_id: S-broken\nstatus: completed\n',
      'utf8'
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'the truncated candidate must veto the legacy match instead of being skipped'
    );
  });

  test('loadSessions classifies oversized, linked and truncated session notes as read/parse failures (#655 review)', async (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const oversizedPath = path.join(sessionsDir, 'S-20260101T000000-00000080.md');
    fs.writeFileSync(
      oversizedPath,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000080\ntopic_id: T-scoped\nstatus: completed\n---\n' +
        'o'.repeat(MAX_SESSION_NOTE_BYTES),
      'utf8'
    );
    const truncatedPath = path.join(sessionsDir, 'S-20260101T000000-00000081.md');
    fs.writeFileSync(
      truncatedPath,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000081\nstatus: completed\n',
      'utf8'
    );
    const realPath = path.join(sessionsDir, 'S-20260101T000000-00000082.md');
    writeCompletedNote(
      'S-20260101T000000-00000082.md',
      'S-20260101T000000-00000082',
      'Valid content',
      minutesAgo(10)
    );
    const recoveredPath = path.join(sessionsDir, 'S-20260101T000000-00000093.md');
    fs.writeFileSync(
      recoveredPath,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000093\ntopic_id: T-scoped\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T00:01:00.000Z"\nstatus: completed\n---\n' +
        'r'.repeat(600 * 1024),
      'utf8'
    );
    const hugeFrontmatterPath = path.join(sessionsDir, 'S-20260101T000000-00000094.md');
    fs.writeFileSync(
      hugeFrontmatterPath,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000094\ntopic_id: T-scoped\n' +
        'key: 1\n'.repeat(3000) +
        '---\nBody\n',
      'utf8'
    );
    const trailingFencePath = path.join(sessionsDir, 'S-20260101T000000-00000098.md');
    fs.writeFileSync(
      trailingFencePath,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-00000098\ntopic_id: T-scoped\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T00:01:00.000Z"\nstatus: completed\n--- \n' +
        'b'.repeat(20 * 1024),
      'utf8'
    );
    const linkPath = path.join(sessionsDir, 'S-20260101T000000-00000083.md');
    try {
      fs.symlinkSync(realPath, linkPath);
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    const loaded = loadSessions(vaultDir);
    const oversized = loaded.find((s) => s.filePath === oversizedPath);
    const truncated = loaded.find((s) => s.filePath === truncatedPath);
    const linked = loaded.find((s) => s.filePath === linkPath);
    const recovered = loaded.find((s) => s.filePath === recoveredPath);
    const hugeFrontmatter = loaded.find((s) => s.filePath === hugeFrontmatterPath);
    const trailingFence = loaded.find((s) => s.filePath === trailingFencePath);
    assert.ok(recovered !== undefined, 'a 600 KiB Save output is within the session loader ceiling');
    assert.strictEqual(recovered?.readError, undefined);
    assert.strictEqual(recovered?.frontmatter?.topic_id, 'T-scoped');
    assert.ok(trailingFence !== undefined, 'a closing fence with trailing whitespace still closes the header');
    assert.strictEqual(trailingFence?.readError, undefined);
    assert.strictEqual(trailingFence?.frontmatter?.topic_id, 'T-scoped');
    assert.ok(hugeFrontmatter?.readError !== undefined, 'frontmatter past the small fence cap is refused before YAML parse');
    assert.match(String(hugeFrontmatter?.readError), /frontmatter cap/);
    assert.strictEqual(hugeFrontmatter?.frontmatter ?? null, null);
    assert.ok(oversized?.readError !== undefined, 'a session note beyond the recovery ceiling is a read failure');
    assert.match(String(oversized?.readError), /Oversized source/);
    assert.ok(linked?.readError !== undefined, 'an in-vault symlink to session content is a read failure');
    assert.match(String(linked?.readError), /regular file/);
    assert.ok(truncated?.parseError !== undefined, 'a truncated header is a parse failure');
    assert.match(String(truncated?.parseError), /Unterminated session frontmatter/);
  });

  test('automatic Save during start preserves a markerless legacy active topic (#655 review)', async () => {
    const startedAt = minutesAgo(30);
    const draft = writeDraft('DRAFT-S-gate0013', 'T-scoped', startedAt);
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-gate0013.md',
      'S-gate0013',
      `Draft checkpoint: DRAFT-S-gate0013.md [fingerprint: ${fingerprint}]`,
      startedAt
    );
    await updateHotMemory(vaultDir, null, 'T-scoped', '', startedAt);

    await sessionCommand('start', {});
    assert.strictEqual(
      process.exitCode,
      undefined,
      'the preserved legacy active topic lets the unqualified start resolve'
    );
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-scoped');
    assert.notStrictEqual(
      hot.frontmatter?.started_at,
      startedAt,
      'automatic cleanup keeps the topic for resolution but resets the already-saved start clock'
    );
    assert.ok(
      !Number.isNaN(Date.parse(String(hot.frontmatter?.started_at))) &&
        Date.parse(String(hot.frontmatter?.started_at)) > Date.parse(startedAt),
      'the next start begins after the saved interval'
    );
    const savedCopy = completedSessionPaths()
      .map((candidate) => fs.readFileSync(candidate, 'utf8'))
      .find((content) => content.includes('Draft body'));
    assert.ok(savedCopy !== undefined, 'automatic cleanup wrote the notes into a completed session');
    const savedFm = parseFrontmatter(savedCopy).frontmatter;
    assert.strictEqual(savedFm?.duration_minutes, 0, 'automatic cleanup records no new study time');
    assert.strictEqual(savedFm?.ended_at, savedFm?.started_at);
    assert.strictEqual(fs.existsSync(draft), false, 'the leftover was saved and retired');
  });

  test('automatic cleanup with a matching markerless owner resets the start but keeps the topic (#655 review)', async () => {
    const startedAt = minutesAgo(30);
    const draft = writeDraft('DRAFT-S-gate0019', 'T-scoped', startedAt);
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-gate0019.md',
      'S-gate0019',
      `Draft checkpoint: DRAFT-S-gate0019.md [fingerprint: ${fingerprint}]`,
      startedAt
    );
    await updateHotMemory(vaultDir, null, 'T-scoped', '', startedAt);
    assert.strictEqual(
      await recoverDraft(vaultDir, draft, 'save', undefined, fingerprint, { automaticCleanup: true }),
      true
    );
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-scoped');
    assert.strictEqual(hot.frontmatter?.started_at, null, 'automatic cleanup resets only the start instant');
  });

  test('recoverDraft save compares equivalent start timestamp spellings as instants (#655 review)', async () => {
    const draft = writeDraft('DRAFT-S-gate0020', 'T-scoped', '2026-01-01T12:00:00.000+00:00');
    await updateHotMemory(vaultDir, null, 'T-scoped', '', '2026-01-01T12:00:00.000Z');
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(
      hot.frontmatter?.active_topic,
      null,
      'same topic and same start instant is the legacy session being saved, so Save clears it'
    );
  });

  test('recoverDraft save still recovers a draft with a wrong-typed topic id (#655 review)', async () => {
    const startedAt = minutesAgo(30);
    const draft = draftPath('DRAFT-S-badtype01');
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(
      draft,
      `---\npalee_schema: 1\nsession_id: DRAFT-S-badtype01\ntopic_id: 123\nstarted_at: "${startedAt}"\nended_at: null\nstatus: draft\n---\n# Draft Session: DRAFT-S-badtype01\n\nRecoverable notes\n`,
      'utf8'
    );
    await updateHotMemory(vaultDir, null, 'T-scoped', '', startedAt);
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    const saved = completedSessionPaths()[0];
    assert.ok(saved !== undefined);
    const savedFm = parseFrontmatter(fs.readFileSync(saved, 'utf8')).frontmatter;
    assert.strictEqual(savedFm?.topic_id, 'unknown');
  });

  test('non-interactive start re-scans drafts after automatic retirement (#655 review)', async () => {
    const startedAt = minutesAgo(30);
    const draft = writeDraft('DRAFT-S-gate0017', 'T-scoped', startedAt);
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-gate0017.md',
      'S-gate0017',
      `Draft checkpoint: DRAFT-S-gate0017.md [fingerprint: ${fingerprint}]`,
      startedAt
    );
    const concurrentPath = draftPath('DRAFT-S-gate0018');
    const concurrentContent = `---\npalee_schema: 1\nsession_id: DRAFT-S-gate0018\ntopic_id: T-scoped\nstarted_at: "${startedAt}"\nended_at: null\nstatus: draft\n---\n# Draft Session: DRAFT-S-gate0018\n\nConcurrent notes\n`;
    const realUnlinkSync = fs.unlinkSync;
    let injected = false;
    (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((target: fs.PathLike) => {
      const result = realUnlinkSync(target);
      if (!injected && path.basename(String(target)) === path.basename(draft)) {
        injected = true;
        fs.writeFileSync(concurrentPath, concurrentContent, 'utf8');
      }
      return result;
    }) as typeof fs.unlinkSync;
    try {
      await sessionCommand('start', { topic: 'T-scoped' });
    } finally {
      fs.unlinkSync = realUnlinkSync;
    }
    assert.strictEqual(injected, true, 'the concurrent draft appeared after the gate scan');
    assert.strictEqual(process.exitCode, 2, 'the new draft turns the start into a refusal');
    assert.strictEqual(fs.existsSync(draft), false);
    assert.strictEqual(fs.existsSync(concurrentPath), true, 'the concurrent draft remains unresolved');
  });

  test('session start keeps a draft whose only evidence is a legacy path-only marker (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0002', 'T-scoped', minutesAgo(30));
    writeCompletedNote('S-gate0002.md', 'S-gate0002', 'Draft checkpoint: DRAFT-S-gate0002.md', minutesAgo(30));

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'strict revision mode must not accept a legacy marker');
    assert.strictEqual(fs.existsSync(draft), true, 'the checkpoint stays on disk');
  });

  test('session start leaves a consumed draft it cannot retire and retires it on the next start (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0003', 'T-scoped', minutesAgo(30));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-gate0003.md',
      'S-gate0003',
      `Draft checkpoint: DRAFT-S-gate0003.md [fingerprint: ${fingerprint}]`,
      minutesAgo(30)
    );

    const before = completedSessionPaths();
    const lock = new Lock(vaultDir, draft);
    await lock.acquire();
    try {
      await sessionCommand('start', { topic: 'T-scoped' });
    } finally {
      lock.release();
    }
    assert.strictEqual(process.exitCode, 2, 'a consumed draft held by a live writer still refuses');
    assert.strictEqual(fs.existsSync(draft), true, 'the locked draft survives the gate');
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'the blocked retirement still saved the notes into a session before the unlink was skipped'
    );

    process.exitCode = undefined;
    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, undefined, 'the retry retires it and starts');
    assert.strictEqual(fs.existsSync(draft), false);
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'the retry reuses the saved session instead of writing another duplicate'
    );
  });

  test('getConsumedDraftPaths strictRevision ignores legacy evidence and keeps exact matches (#655)', () => {
    const draft = writeDraft('DRAFT-S-gate0004', 'T-scoped', minutesAgo(10));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote('S-gate0004.md', 'S-gate0004', 'Draft checkpoint: DRAFT-S-gate0004.md', minutesAgo(10));
    const records = [{ path: draft, fingerprint }];
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      true,
      'the default mode keeps its legacy path-only fallback'
    );
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records, { strictRevision: true }).has(draft),
      false,
      'strict mode requires an exact versioned marker'
    );
    writeCompletedNote(
      'S-gate0005.md',
      'S-gate0005',
      `Draft checkpoint: DRAFT-S-gate0004.md [fingerprint: ${fingerprint}]`,
      minutesAgo(5)
    );
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records, { strictRevision: true }).has(draft),
      true,
      'an exact versioned marker counts in strict mode'
    );
  });

  // #655 — when an interactive Save writes its session note but the draft's
  // unlink is skipped (here: a live lock), the machine summary used to name
  // the draft and the reason but not the session the Save resolved to.
  test('session start --interactive --json names the session a lock-skipped Save resolved to (#655)', async () => {
    const draft = writeDraft('DRAFT-S-pay0001', 'T-scoped', minutesAgo(10));
    const realCreateInterface = readline.createInterface;
    const realConsoleError = console.error;
    const errors: string[] = [];
    const inputStream = new PassThrough();
    inputStream.write('s\n');
    readline.createInterface = (() => realCreateInterface({ input: inputStream, output: new PassThrough() })) as typeof readline.createInterface;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    const lock = new Lock(vaultDir, draft);
    await lock.acquire();
    try {
      await sessionCommand('start', { interactive: true, json: true, topic: 'T-scoped' });
    } finally {
      lock.release();
      readline.createInterface = realCreateInterface;
      console.error = realConsoleError;
      inputStream.end();
    }

    assert.strictEqual(process.exitCode, 2);
    const jsonLine = errors.find((line) => line.includes('"draft_outcomes"'));
    assert.ok(jsonLine !== undefined, `the machine summary must carry per-draft outcomes:\n${errors.join('\n')}`);
    const payload = JSON.parse(jsonLine) as {
      draft_outcomes: Array<{ draft: string; reason: string; session_id: string | null }>;
    };
    const outcome = payload.draft_outcomes[0];
    assert.ok(outcome !== undefined);
    assert.strictEqual(outcome.draft, 'DRAFT-S-pay0001.md');
    assert.strictEqual(outcome.reason, 'locked');
    assert.ok(typeof outcome.session_id === 'string' && outcome.session_id.startsWith('S-'), 'the resolved session id is named');
    assert.strictEqual(
      fs.existsSync(path.join(vaultDir, '.palee', 'sessions', `${outcome.session_id}.md`)),
      true,
      'the named session is the note the Save wrote'
    );
    assert.strictEqual(fs.existsSync(draft), true, 'the locked draft is still kept');
  });

  test('interactive start keeps the menu for a consumed leftover and Ignore keeps the draft (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0006', 'T-scoped', minutesAgo(20));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-gate0006.md',
      'S-gate0006',
      `Draft checkpoint: DRAFT-S-gate0006.md [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const realCreateInterface = readline.createInterface;
    const inputStream = new PassThrough();
    inputStream.write('i\n');
    readline.createInterface = (() => realCreateInterface({ input: inputStream, output: new PassThrough() })) as typeof readline.createInterface;
    try {
      await sessionCommand('start', { interactive: true, topic: 'T-scoped' });
    } finally {
      readline.createInterface = realCreateInterface;
      inputStream.end();
    }

    assert.strictEqual(process.exitCode, undefined, 'the interactive menu resolves the leftover');
    assert.strictEqual(fs.existsSync(draft), true, 'the interactive gate must not delete the consumed draft');
  });

  test('non-interactive start refuses a draft refreshed after its marker and leaves it (#655)', async () => {
    const draft = writeDraft('DRAFT-S-gate0007', 'T-scoped', minutesAgo(20));
    writeCompletedNote(
      'S-gate0007.md',
      'S-gate0007',
      `Draft checkpoint: DRAFT-S-gate0007.md [fingerprint: ${'a'.repeat(64)}]`,
      minutesAgo(10)
    );

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'a fingerprint mismatch is not proof the current revision was consumed');
    assert.strictEqual(fs.existsSync(draft), true, 'the refreshed draft survives');
  });

  // #655 — a candidate session note that cannot be read must not be skipped
  // silently: it may record another revision, so it vetoes the legacy fallback.
  test('an unreadable candidate session vetoes legacy reuse instead of being skipped (#655)', async (t) => {
    const draft = writeDraft('DRAFT-S-veto0001', 'T-scoped', minutesAgo(10));
    const draftParsed = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const draftBody = draftParsed.body.trim();
    const start = String(draftParsed.frontmatter?.started_at ?? minutesAgo(10));
    const legacyNote = writeCompletedNote(
      'S-20260101T000000-00000071.md',
      'S-20260101T000000-00000071',
      draftBody,
      start
    );
    // Write-order proof that would normally let the legacy body match reuse.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(legacyNote, later, later);
    // A non-draft session that cannot be read: a link escaping the vault makes
    // the containment guard refuse in every scan that tries to read it.
    const outside = path.join(tempDir, 'outside-session.md');
    fs.writeFileSync(outside, 'unreadable candidate\n', 'utf8');
    try {
      fs.symlinkSync(outside, path.join(vaultDir, '.palee', 'sessions', 'S-20260102T000000-00000072.md'));
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is stored in a new session');
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'an unreadable candidate must veto the legacy match instead of being skipped'
    );
  });

  test('a malformed candidate session vetoes legacy reuse instead of being skipped (#655)', async () => {
    const draft = writeDraft('DRAFT-S-veto0002', 'T-scoped', minutesAgo(10));
    const draftParsed = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const legacyNote = writeCompletedNote(
      'S-20260101T000000-00000073.md',
      'S-20260101T000000-00000073',
      draftParsed.body.trim(),
      String(draftParsed.frontmatter?.started_at ?? minutesAgo(10))
    );
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(legacyNote, later, later);
    fs.writeFileSync(
      path.join(vaultDir, '.palee', 'sessions', 'S-20260102T000000-00000074.md'),
      '---\ntitle: [unclosed\n---\n# Session\n',
      'utf8'
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a malformed candidate must veto the legacy match instead of being skipped'
    );
  });

  test('non-interactive start does not follow a symlinked draft checkpoint (#655)', async (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const outside = path.join(tempDir, 'outside-draft.md');
    const outsideContent =
      '---\npalee_schema: 1\nsession_id: DRAFT-S-link0001\ntopic_id: T-scoped\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: null\nstatus: draft\n---\n# Draft\n\nOutside notes\n';
    fs.writeFileSync(outside, outsideContent, 'utf8');
    const fingerprint = computeFingerprint(outsideContent);
    writeCompletedNote(
      'S-20260101T000000-00000075.md',
      'S-20260101T000000-00000075',
      `Draft checkpoint: DRAFT-S-link0001.md [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );
    const linkPath = path.join(sessionsDir, 'DRAFT-S-link0001.md');
    try {
      fs.symlinkSync(outside, linkPath);
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'the symlinked draft must stay unresolved');
    assert.strictEqual(fs.lstatSync(linkPath).isSymbolicLink(), true);
    assert.strictEqual(fs.existsSync(outside), true);
  });

  test('non-interactive start refuses a FIFO draft checkpoint without blocking (#655)', async (t) => {
    if (process.platform === 'win32') {
      t.skip('mkfifo is POSIX-only');
      return;
    }
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const fifoPath = path.join(sessionsDir, 'DRAFT-S-fifo0001.md');
    try {
      execFileSync('mkfifo', [fifoPath], { timeout: CLI_SPAWN_TIMEOUT_MS });
    } catch {
      t.skip('mkfifo unavailable');
      return;
    }

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'a FIFO draft must be refused rather than hanging start');
    assert.strictEqual(fs.lstatSync(fifoPath).isFIFO(), true);
  });

  test('non-interactive start does not block on a FIFO candidate session note (#655)', async (t) => {
    if (process.platform === 'win32') {
      t.skip('mkfifo is POSIX-only');
      return;
    }
    const draft = writeDraft('DRAFT-S-fifo0002', 'T-scoped', minutesAgo(10));
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const fifoNote = path.join(sessionsDir, 'S-20260102T000000-00000077.md');
    try {
      execFileSync('mkfifo', [fifoNote], { timeout: CLI_SPAWN_TIMEOUT_MS });
    } catch {
      t.skip('mkfifo unavailable');
      return;
    }

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'the pending draft still refuses without reading the FIFO candidate');
    assert.strictEqual(fs.existsSync(draft), true, 'the pending draft stays on disk');
    assert.strictEqual(fs.lstatSync(fifoNote).isFIFO(), true);
  });

  test('non-interactive start refuses an oversized consumed draft at the cap (#655)', async () => {
    const draft = writeDraft('DRAFT-S-big00001', 'T-scoped', minutesAgo(10));
    const oversized = fs.readFileSync(draft, 'utf8') + 'x'.repeat(512 * 1024);
    fs.writeFileSync(draft, oversized, 'utf8');
    const fingerprint = computeFingerprint(oversized);
    writeCompletedNote(
      'S-20260101T000000-00000076.md',
      'S-20260101T000000-00000076',
      `Draft checkpoint: DRAFT-S-big00001.md [fingerprint: ${fingerprint}]`,
      minutesAgo(5)
    );

    await sessionCommand('start', { topic: 'T-scoped' });
    assert.strictEqual(process.exitCode, 2, 'an oversized draft is not read or retired');
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), oversized);
  });
});
