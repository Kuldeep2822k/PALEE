import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sessionCommand } from '../src/cli/session';
import { saveConfig } from '../src/cli/config';
import { getRecordedDraftCheckpoints } from '../src/storage/drafts';
import {
  computeFingerprint,
  formatCheckpointMarker,
  Lock,
  parseFrontmatter,
  readActiveSession,
  hasCompletedSession,
  recoverDraft,
  loadSessions,
  rebuildHotAndIndex,
  updateHotMemory,
  clearActiveSession,
  deleteTopicDrafts,
  writeActiveSession,
  writeSessionNote,
} from '../src/storage';

/**
 * Session state is two files: `.palee/active-session.md` is canonical, and
 * `.palee/hot.md` is its derived view. These tests pin the cases where they
 * disagree: an interrupted `session start` (hot written, marker not), an
 * interrupted `session end` (note written, marker not cleared), and a later
 * start that replaces a completed marker. Every assertion is against the
 * file/CLI state a learner would see, not an internal helper.
 */
describe('Session canonical-marker semantics', () => {
  let tempDir: string;
  let vaultDir: string;
  let prevConfigDir: string | undefined;
  let capturedLogs: string[];
  let capturedWarnings: string[];
  let originalLog: typeof console.log;
  let originalWarn: typeof console.warn;

  before(() => {
    // Match atomicWrite's canonical paths in the open and rename hooks, even
    // when the runner's temporary directory is a symlink (macOS /var).
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-session-marker-')));
    vaultDir = path.join(tempDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    process.env.PALEE_CONFIG_DIR = tempDir;
    saveConfig({ vaultPath: vaultDir });
    for (const id of ['T-A', 'T-B']) seedTopic(id);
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
    if (fs.existsSync(paleeDir)) fs.rmSync(paleeDir, { recursive: true, force: true });
    fs.mkdirSync(paleeDir, { recursive: true });
    // The handlers print their banners and vault echo; capture them so a passing
    // run is quiet and a test can assert on the one line it cares about.
    capturedLogs = [];
    capturedWarnings = [];
    originalLog = console.log;
    originalWarn = console.warn;
    console.log = (message?: unknown) => {
      capturedLogs.push(String(message ?? ''));
    };
    console.warn = (message?: unknown) => {
      capturedWarnings.push(String(message ?? ''));
    };
  });

  afterEach(() => {
    console.log = originalLog;
    console.warn = originalWarn;
    process.exitCode = undefined;
    const paleeDir = path.join(vaultDir, '.palee');
    if (fs.existsSync(paleeDir)) fs.rmSync(paleeDir, { recursive: true, force: true });
  });

  /** Writes one minimal adopted topic note into the fixture vault. */
  function seedTopic(id: string): void {
    fs.writeFileSync(
      path.join(vaultDir, `${id}.md`),
      ['---', 'palee_schema: 1', `palee_id: ${id}`, `title: ${id}`, 'depends_on: []', 'topic_mastery: 0', '---', '', `# ${id}`, ''].join('\n'),
      'utf8'
    );
  }

  /** Seeds the canonical in-progress marker. */
  async function seedMarker(sessionId: string, topicId: string, startedAt: string): Promise<void> {
    await writeActiveSession(vaultDir, { session_id: sessionId, topic_id: topicId, started_at: startedAt });
  }

  /** Seeds a completed session note with the supplied body. */
  async function seedCompleted(sessionId: string, topicId: string, startedAt: string, body: string): Promise<string> {
    return writeSessionNote(
      vaultDir,
      { session_id: sessionId, topic_id: topicId, started_at: startedAt, ended_at: startedAt, duration_minutes: 0 },
      body
    );
  }

  /** Reads the only confirmed session note in the fixture vault. */
  function onlySessionNote(): { name: string; content: string } {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    const names = fs.existsSync(sessionsDir)
      ? fs.readdirSync(sessionsDir).filter((name) => name.startsWith('S-') && name.endsWith('.md'))
      : [];
    assert.strictEqual(names.length, 1, `expected exactly one session note, found ${names.join(', ')}`);
    const [name] = names;
    assert.ok(name !== undefined);
    return { name, content: fs.readFileSync(path.join(sessionsDir, name), 'utf8') };
  }

  /** Every session/checkpoint file and its bytes, for no-write assertions. */
  function sessionsSnapshot(): Array<[string, string]> {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    return fs.existsSync(sessionsDir)
      ? fs.readdirSync(sessionsDir).sort().map((name) => [
        name,
        fs.readFileSync(path.join(sessionsDir, name), 'utf8'),
      ])
      : [];
  }

  /**
   * Makes the holder's session-state record look like a crashed process.
   *
   * @remarks
   * A stale record is what lets another start acquire the state lock without
   * waiting out the real timeout. The hostname is foreign so liveness is decided
   * by the record's mtime, and the mtime is moved past every stale threshold.
   */
  function staleSessionStateRecord(stateLockPath: string): void {
    for (const name of fs.readdirSync(stateLockPath)) {
      if (!name.endsWith('.json')) continue;
      const recordPath = path.join(stateLockPath, name);
      const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      record.hostname = 'stale-host.invalid';
      fs.writeFileSync(recordPath, JSON.stringify(record));
      const past = new Date(0);
      fs.utimesSync(recordPath, past, past);
    }
  }

  test('a partial start warns about the marker it will replace, not the hot topic it just wrote', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-marker-old', 'T-A', started);
    // The state an interrupted `start --topic T-B` leaves: hot.md already names
    // T-B, the marker still owns the in-progress T-A session.
    await updateHotMemory(vaultDir, null, 'T-B', 'Partial start notes', started);

    await sessionCommand('start', { topic: 'T-B' });

    const warning = capturedWarnings.join('\n');
    assert.match(warning, /T-A/, 'the warning must name the session the marker holds');
    assert.match(warning, /will replace/, 'a retry of the other topic replaces that session');
    assert.doesNotMatch(warning, /continues it/, 'hot.md naming T-B does not make the retry a continuation');
  });

  test('topic-less draft attaches to the canonical session, not to the partially written hot topic', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-draft-owner', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-B', 'Partial start notes', started);

    await sessionCommand('draft', {});
    assert.strictEqual(process.exitCode, undefined);

    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    const drafts = fs.readdirSync(sessionsDir).filter((name) => name.startsWith('DRAFT-S-') && name.endsWith('.md'));
    assert.strictEqual(drafts.length, 1, 'one checkpoint is written');
    const [draft] = drafts;
    assert.ok(draft !== undefined);
    const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(sessionsDir, draft), 'utf8'));
    assert.strictEqual(frontmatter?.topic_id, 'T-A', 'the checkpoint belongs to the marker session');
    assert.strictEqual(frontmatter?.started_at, started, 'and inherits that session start');
  });

  test('topic-less end records the canonical session, not the partially written hot topic', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-end-owner', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-B', 'Partial start notes', started);

    await sessionCommand('end', {});
    assert.strictEqual(process.exitCode, undefined);

    const { content } = onlySessionNote();
    const { frontmatter } = parseFrontmatter(content);
    assert.strictEqual(frontmatter?.session_id, 'S-end-owner');
    assert.strictEqual(frontmatter?.topic_id, 'T-A');
  });

  test('clearActiveSession compares the session ID under the lock and never deletes a replacement marker', async () => {
    await seedMarker('S-owner', 'T-A', new Date().toISOString());
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');

    assert.strictEqual(await clearActiveSession(vaultDir, 'S-newer'), 'different');
    assert.strictEqual(fs.existsSync(markerPath), true, 'a marker owned by another session survives');

    assert.strictEqual(await clearActiveSession(vaultDir, 'S-owner'), 'cleared');
    assert.strictEqual(fs.existsSync(markerPath), false);
  });

  test('a retried end acknowledges the recorded note and leaves its checkpoint for recovery', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-retire01.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-retire01\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nStudy notes\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted(
      'S-retire01',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-retire01.md', fingerprint)}`
    );
    await seedMarker('S-retire01', 'T-A', started);

    await sessionCommand('end', {});
    assert.strictEqual(process.exitCode, undefined);
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-retire01/);
    assert.strictEqual(fs.existsSync(draftPath), true, 'the checkpoint is left in place: the note holds markers, not its notes');
    assert.strictEqual(fs.existsSync(path.join(vaultDir, '.palee', 'active-session.md')), false, 'and the marker is cleared');
  });

  test('an acknowledgement keeps a draft whose bytes no longer match the recorded revision', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-changed1.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-changed1\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nOriginal notes\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted(
      'S-changed1',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-changed1.md', fingerprint)}`
    );
    await seedMarker('S-changed1', 'T-A', started);
    fs.writeFileSync(draftPath, fs.readFileSync(draftPath, 'utf8').replace('Original notes', 'Edited after the end'), 'utf8');

    await sessionCommand('end', {});

    assert.strictEqual(process.exitCode, undefined);
    assert.strictEqual(fs.existsSync(draftPath), true, 'a changed checkpoint is not the revision the note consumed');
  });

  test('a start that replaces a completed marker preserves the note link, so the old end can still acknowledge', async () => {
    const started = new Date(Date.now() - 3_600_000).toISOString();
    await seedCompleted('S-completed-link', 'T-A', started, 'Completed learning session for T-A.');
    await seedMarker('S-completed-link', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Working memory', started);

    await sessionCommand('start', { topic: 'T-B' });
    assert.strictEqual(process.exitCode, undefined);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.last_session, 'S-completed-link', 'the completed note stays linked');

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, undefined, 'the retry names a topic that is already recorded');
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-completed-link/);
    const { content } = onlySessionNote();
    assert.match(content, /S-completed-link/, 'no second note is minted for the same end');
  });

  test('writeSessionNote is create-only: a second writer at the same session ID conflicts', async () => {
    const sessionData = {
      session_id: 'S-20260101T000000-aaaa1111',
      topic_id: 'T-A',
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: '2026-01-01T00:01:00.000Z',
      duration_minutes: 1,
    };
    const notePath = await writeSessionNote(vaultDir, sessionData, 'First completion');
    const original = fs.readFileSync(notePath, 'utf8');

    await assert.rejects(
      () => writeSessionNote(vaultDir, sessionData, 'Second completion'),
      (error: unknown) => {
        assert.strictEqual((error as { code?: string }).code, 'ECONFLICT');
        return true;
      }
    );
    assert.strictEqual(fs.readFileSync(notePath, 'utf8'), original, 'the completion note is never replaced');
  });

  test('the start warning sanitises the vault-controlled started_at', async () => {
    const hostileStart = '2026-01-01T00:00:00.000Z\u202Eevil';
    await seedMarker('S-hostile-start', 'T-A', hostileStart);
    await updateHotMemory(vaultDir, null, 'T-B', 'Notes', new Date().toISOString());

    await sessionCommand('start', { topic: 'T-B' });

    assert.ok(capturedWarnings.length > 0, 'fixture setup: the active session warning is emitted');
    assert.ok(
      !capturedWarnings.join('\n').includes('\u202E'),
      'a bidi override from the marker must not reach the terminal raw'
    );
  });

  test('a rebuild clears the projection only for the ending session instance', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-old-projection', 'T-A', started, 'Completed learning session for T-A.');
    await seedMarker('S-new-projection', 'T-A', started);
    await updateHotMemory(vaultDir, 'S-new-projection', 'T-A', 'Notes', started);
    const hotPath = path.join(vaultDir, '.palee', 'hot.md');

    await rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-A', endingSessionId: 'S-old-projection' });
    let hot = parseFrontmatter(fs.readFileSync(hotPath, 'utf8'));
    assert.strictEqual(
      hot.frontmatter?.active_topic,
      'T-A',
      'an older end must not blank the newer same-topic session from the derived view'
    );

    await rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-A', endingSessionId: 'S-new-projection' });
    hot = parseFrontmatter(fs.readFileSync(hotPath, 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, null);
  });

  test('a start continuing the marker keeps that marker start after an interrupted switch', async () => {
    const originalStart = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await seedMarker('S-continued-time', 'T-A', originalStart);
    // The state a switch to T-B leaves when it stopped after its hot.md write.
    await updateHotMemory(vaultDir, null, 'T-B', 'Partial switch notes', new Date().toISOString());

    await sessionCommand('start', {});
    assert.strictEqual(process.exitCode, undefined);

    const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
    assert.strictEqual(marker.frontmatter?.session_id, 'S-continued-time', 'the marker session is continued, not replaced');
    assert.strictEqual(
      marker.frontmatter?.started_at,
      originalStart,
      'the continued session keeps its own start, not the interrupted switch time from hot.md'
    );
  });

  test('an end retry resolves a recorded session whose topic note was deleted', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-deleted-note', 'T-A', started, 'Completed learning session for T-A.');
    await seedMarker('S-successor', 'T-B', started);
    await updateHotMemory(vaultDir, 'S-deleted-note', 'T-B', 'Notes', started);
    const topicNote = path.join(vaultDir, 'T-A.md');
    fs.unlinkSync(topicNote);

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, undefined, 'the retry names a recorded session, not a live topic lookup');
      assert.match(capturedLogs.join('\n'), /Session already recorded: S-deleted-note/);
      assert.strictEqual(onlySessionNote().name, 'S-deleted-note.md');
    } finally {
      seedTopic('T-A');
    }
  });

  test('an end retry acknowledges the recorded session when its consumed draft is still on disk', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-left0001.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-left0001\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nLeft by the interrupted end\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted(
      'S-left0001',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-left0001.md', fingerprint)}`
    );
    await seedMarker('S-left-successor', 'T-B', started);
    await updateHotMemory(vaultDir, 'S-left0001', 'T-B', 'Notes', started);

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, undefined, 'a consumed draft must not hide the recorded completion');
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-left0001/);
    assert.strictEqual(fs.existsSync(draftPath), true, 'the acknowledgement keeps the checkpoint for Save recovery');
  });

  test('an acknowledgement leaves a locked checkpoint in place and clears the marker', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-lock0001.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-lock0001\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nLocked revision\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted(
      'S-lock0001',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-lock0001.md', fingerprint)}`
    );
    await seedMarker('S-lock0001', 'T-A', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');

    const lock = new Lock(vaultDir, fs.realpathSync(draftPath));
    await lock.acquire();
    try {
      await sessionCommand('end', {});
      assert.strictEqual(process.exitCode, undefined);
      assert.strictEqual(fs.existsSync(markerPath), false, 'the marker clears: no cleanup is attempted');
      assert.strictEqual(fs.existsSync(draftPath), true, 'the checkpoint stays for Save recovery');
      assert.match(capturedWarnings.join('\n'), /left in place/, 'the retained checkpoint is reported');
    } finally {
      lock.release();
    }
  });

  test('default rebuild rejects a changed hot snapshot during the session scan', async (t) => {
    const started = new Date().toISOString();
    const note = await seedCompleted('S-scan', 'T-A', started, 'Notes');
    const hot = path.join(vaultDir, '.palee', 'hot.md');
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
      if (file === note) fs.writeFileSync(hot, 'Concurrent projection');
      return read(file, encoding);
    });
    await assert.rejects(rebuildHotAndIndex(vaultDir), { code: 'ECONFLICT' });
    assert.strictEqual(read(hot, 'utf8'), 'Concurrent projection');
  });

  for (const target of ['hot.md', 'index.md']) {
    test(`rebuild checks its original claim immediately before publishing ${target}`, async (t) => {
      const file = path.join(vaultDir, '.palee', target);
      const replacement = new Lock(vaultDir, path.join(vaultDir, '.palee', 'session-state'));
      fs.writeFileSync(file, 'original');
      const open = fs.openSync;
      let takeover = false;
      t.mock.method(fs, 'openSync', (name: string, flags: string, mode?: number) => {
        const fd = open(name, flags, mode);
        if (!takeover && String(name).startsWith(file + '.tmp.')) {
          takeover = true;
          staleSessionStateRecord(replacement.lockPath);
          replacement.acquireSync();
        }
        return fd;
      });
      try {
        await assert.rejects(rebuildHotAndIndex(vaultDir), { code: 'ECONFLICT' });
        assert.ok(takeover && replacement.isHeldSync());
        assert.strictEqual(fs.readFileSync(file, 'utf8'), 'original');
      } finally {
        replacement.release();
      }
    });
  }

  test('an ending rebuild clears the projection when the marker vanished after the scan', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-scan-owner', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const markerContent = fs.readFileSync(markerPath, 'utf8');
    const originalRead = fs.readFileSync;
    let markerReads = 0;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('active-session.md')) {
        markerReads += 1;
        if (markerReads > 1) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return markerContent;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    try {
      await rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-A', endingSessionId: 'S-scan-owner' });
    } finally {
      fs.readFileSync = originalRead;
    }

    assert.ok(markerReads > 1, 'fixture setup: the rebuild re-read the marker');
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(
      hot.frontmatter?.active_topic,
      null,
      'a marker that is gone at write time is not a newer owner — the projection must clear'
    );
  });

  test('updateHotMemory refuses a write whose captured expectation no longer matches', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);

    await assert.rejects(
      () => updateHotMemory(vaultDir, null, 'T-B', 'Notes', started, {
        fingerprint: '0'.repeat(64),
        expectExists: true,
      }),
      (error: unknown) => {
        assert.strictEqual((error as { code?: string }).code, 'ECONFLICT');
        return true;
      }
    );
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-A', 'the rejected write changed nothing');
  });

  test('a start mints a fresh ID when an overlapping end completes the marker session', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-reuse-race', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const originalRename = fs.renameSync;
    let injected = false;
    fs.renameSync = ((from: any, to: any) => {
      originalRename(from, to);
      // Commit the marker's note the moment start's hot.md write lands — the
      // window between the initial reuse decision and the final marker write.
      if (!injected && String(to).endsWith('hot.md')) {
        injected = true;
        fs.writeFileSync(
          path.join(vaultDir, '.palee', 'sessions', 'S-reuse-race.md'),
          `---\npalee_schema: 1\nsession_id: S-reuse-race\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`,
          'utf8'
        );
      }
    }) as typeof fs.renameSync;
    try {
      await sessionCommand('start', { topic: 'T-A' });
    } finally {
      fs.renameSync = originalRename;
    }

    assert.strictEqual(injected, true, 'fixture setup: the end committed inside the start write');
    assert.strictEqual(process.exitCode, undefined);
    const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
    assert.notStrictEqual(
      marker.frontmatter?.session_id,
      'S-reuse-race',
      'a start must not publish an ID an overlapping end already completed'
    );
    assert.notStrictEqual(marker.frontmatter?.started_at, started, 'the replacement starts now');
    const reuseHot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.notStrictEqual(reuseHot.frontmatter?.started_at, started, 'hot.md tracks the replacement start');
  });

  test('a draft cannot use a recorded session to authorize a checkpoint for a deleted topic', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-recorded-draft', 'T-A', started, 'Completed learning session for T-A.');
    await seedMarker('S-draft-successor', 'T-B', started);
    await updateHotMemory(vaultDir, 'S-recorded-draft', 'T-B', 'Notes', started);
    const topicNote = path.join(vaultDir, 'T-A.md');
    fs.unlinkSync(topicNote);

    try {
      await sessionCommand('draft', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, 2, 'an old completion never authorizes a new draft');
      const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
      const drafts = fs.existsSync(sessionsDir)
        ? fs.readdirSync(sessionsDir).filter((name) => name.startsWith('DRAFT-S-'))
        : [];
      assert.deepStrictEqual(drafts, [], 'no checkpoint is written for the deleted topic');
    } finally {
      seedTopic('T-A');
    }
  });

  test('an acknowledgement never unlinks the checkpoint its note names', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-err00001.md');
    fs.writeFileSync(draftPath, '---\npalee_schema: 1\nsession_id: DRAFT-S-err00001\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nUnreadable at retirement\n', 'utf8');
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted(
      'S-err00001',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-err00001.md', fingerprint)}`
    );
    await seedMarker('S-err00001', 'T-A', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');

    await sessionCommand('end', {});

    assert.strictEqual(process.exitCode, undefined);
    assert.strictEqual(fs.existsSync(markerPath), false, 'the marker is cleared');
    assert.strictEqual(fs.existsSync(draftPath), true, 'the checkpoint is the only copy of its notes and stays');
    assert.match(capturedWarnings.join("\\n"), /left in place/);
  });

  test('a deleted topic ID does not bind the retry to a live successor it substrings', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-old-deleted', 'T-A', started, 'Completed learning session for T-A.');
    // A live successor whose ID contains the deleted topic's exact ID: the fuzzy
    // rung would select it, and an end bound to it would record the successor.
    fs.writeFileSync(
      path.join(vaultDir, 'T-A-basics.md'),
      ['---', 'palee_schema: 1', 'palee_id: T-A-basics', 'title: T-A basics', 'depends_on: []', 'topic_mastery: 0', '---', '', '# T-A basics', ''].join('\n'),
      'utf8'
    );
    await seedMarker('S-live-successor', 'T-A-basics', started);
    // A padded recorded link is the same recorded session: the retry must resolve
    // it before the fuzzy successor, not fall through to T-A-basics.
    await updateHotMemory(vaultDir, ' S-old-deleted ', 'T-A-basics', 'Notes', started);
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, undefined);
      assert.match(capturedLogs.join('\n'), /Session already recorded: S-old-deleted/);
      assert.strictEqual(onlySessionNote().name, 'S-old-deleted.md', 'the successor session is untouched');
      const marker = readActiveSession(vaultDir);
      assert.strictEqual(marker?.session_id, 'S-live-successor', 'the live successor marker survives');
      assert.strictEqual(marker?.topic_id, 'T-A-basics');
    } finally {
      fs.rmSync(path.join(vaultDir, 'T-A-basics.md'), { force: true });
      seedTopic('T-A');
    }
  });

  test('a pending completion is found through its retained checkpoints after last_session moved on', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-moved001.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-moved001\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nRetained revision\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const oldStart = new Date(Date.now() - 120_000).toISOString();
    await seedCompleted(
      'S-moved001',
      'T-A',
      oldStart,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-moved001.md', fingerprint)}`
    );
    // A newer save for another topic moves last_session off the pending note.
    await seedCompleted('S-newer-note', 'T-B', new Date(Date.now() - 30_000).toISOString(), 'Completed learning session for T-B.');
    await seedMarker('S-successor-after-save', 'T-B', new Date(Date.now() - 30_000).toISOString());
    await updateHotMemory(vaultDir, 'S-newer-note', 'T-B', 'Notes', new Date(Date.now() - 30_000).toISOString());

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, undefined);
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-moved001/);
    assert.strictEqual(fs.existsSync(draftPath), true, 'the pending checkpoint stays for Save recovery');
  });

  test('the marker publication refuses an ID that completes after the final check', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-guard-race', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const completedNote = `---\npalee_schema: 1\nsession_id: S-guard-race\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`;
    const originalRead = fs.readFileSync;
    const originalRename = fs.renameSync;
    const publishedIds: string[] = [];
    let noteReads = 0;
    fs.renameSync = ((from: any, to: any) => {
      if (String(to).endsWith('active-session.md')) {
        try {
          const fm = parseFrontmatter(originalRead(from, 'utf8')).frontmatter;
          const id = fm && typeof fm.session_id === 'string' ? fm.session_id : '';
          if (id) publishedIds.push(id);
        } catch {
          // Temp unreadable: the final marker assertion still covers the result.
        }
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('S-guard-race.md')) {
        noteReads += 1;
        // Reads 1-2 are the initial and post-hot reuse checks: still in progress.
        // Read 3 is the guard inside the marker lock: completed now.
        if (noteReads <= 2) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return completedNote;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    try {
      await sessionCommand('start', { topic: 'T-A' });
    } finally {
      fs.readFileSync = originalRead;
      fs.renameSync = originalRename;
    }

    assert.ok(noteReads >= 2, 'fixture setup: the re-check saw the note before publication');
    assert.strictEqual(process.exitCode, undefined);
    assert.ok(!publishedIds.includes('S-guard-race'), 'no marker rename publishes the completed ID');
    const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
    assert.notStrictEqual(
      marker.frontmatter?.session_id,
      'S-guard-race',
      'a completed ID is never republished as the active marker'
    );
    assert.notStrictEqual(marker.frontmatter?.started_at, started, 'the fresh marker starts now');
    const guardHot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.notStrictEqual(guardHot.frontmatter?.started_at, started, 'hot.md tracks the fresh start');
  });

  test('a retained checkpoint identifies the deleted topic before a fuzzy successor', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-retained1.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-retained1\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nRetained revision\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const oldStart = new Date(Date.now() - 120_000).toISOString();
    await seedCompleted(
      'S-retained1',
      'T-A',
      oldStart,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-retained1.md', fingerprint)}`
    );
    fs.writeFileSync(
      path.join(vaultDir, 'T-A-basics.md'),
      ['---', 'palee_schema: 1', 'palee_id: T-A-basics', 'title: T-A basics', 'depends_on: []', 'topic_mastery: 0', '---', '', '# T-A basics', ''].join('\n'),
      'utf8'
    );
    await seedCompleted('S-later-save', 'T-B', new Date(Date.now() - 30_000).toISOString(), 'Completed learning session for T-B.');
    await seedMarker('S-live-owner', 'T-A-basics', oldStart);
    await updateHotMemory(vaultDir, 'S-later-save', 'T-A-basics', 'Notes', oldStart);
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, undefined);
      assert.match(capturedLogs.join('\n'), /Session already recorded: S-retained1/);
      assert.strictEqual(fs.existsSync(draftPath), true, 'the recorded checkpoint stays for Save recovery');
      assert.strictEqual(
        fs.existsSync(path.join(sessionsDir, 'S-live-owner.md')),
        false,
        'the fuzzy successor is not recorded or cleared'
      );
      const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
      assert.strictEqual(marker.frontmatter?.session_id, 'S-live-owner');
      assert.strictEqual(marker.frontmatter?.topic_id, 'T-A-basics');
    } finally {
      fs.rmSync(path.join(vaultDir, 'T-A-basics.md'), { force: true });
      seedTopic('T-A');
    }
  });

  test('a legacy active topic is not erased by an older completion with a leftover checkpoint', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-a1b2c3-live.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-a1b2c3-live\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nConsumed by the older note\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const oldStart = new Date(Date.now() - 120_000).toISOString();
    await seedCompleted(
      'S-older-note',
      'T-A',
      oldStart,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-a1b2c3-live.md', fingerprint)}`
    );
    // Markerless vault: hot.md alone says a T-A session is live.
    await updateHotMemory(vaultDir, 'S-older-note', 'T-A', 'Legacy live notes', oldStart);

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, 2, 'the base refusal is preserved');
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-A', 'the live legacy record survives');
    assert.strictEqual(fs.existsSync(draftPath), true, 'nothing is retired by the refusal');
  });

  test('an older completion is acknowledged while a marker for another topic survives', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-marker-b.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-marker-b\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nRetained by the older note\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const oldStart = new Date(Date.now() - 120_000).toISOString();
    await seedCompleted(
      'S-ack-old',
      'T-A',
      oldStart,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-marker-b.md', fingerprint)}`
    );
    await seedMarker('S-marker-b', 'T-B', oldStart);
    await updateHotMemory(vaultDir, 'S-ack-old', 'T-A', 'Hot still names the old topic', oldStart);
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, undefined);
      assert.match(capturedLogs.join('\n'), /Session already recorded: S-ack-old/);
      assert.strictEqual(fs.existsSync(draftPath), true, 'the checkpoint stays for Save recovery');
      const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
      assert.strictEqual(marker.frontmatter?.session_id, 'S-marker-b');
      assert.strictEqual(marker.frontmatter?.topic_id, 'T-B');
    } finally {
      seedTopic('T-A');
    }
  });

  test('a newer same-topic save does not steal the retry from its pending completion', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-pending.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-pending\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nRetained revision\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const oldStart = new Date(Date.now() - 120_000).toISOString();
    await seedCompleted(
      'S-pending-old',
      'T-A',
      oldStart,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-pending.md', fingerprint)}`
    );
    // A newer, clean completion for the same topic — no retained checkpoint.
    await seedCompleted('S-newer-save', 'T-A', new Date(Date.now() - 30_000).toISOString(), 'Completed learning session for T-A.');
    await seedMarker('S-other-marker', 'T-B', oldStart);
    await updateHotMemory(vaultDir, 'S-newer-save', 'T-B', 'Notes', oldStart);

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, undefined);
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-pending-old/);
    assert.strictEqual(fs.existsSync(draftPath), true, 'the pending checkpoint stays for Save recovery');
  });

  for (const brokenId of ['S-a-broken', 'S-z-broken']) {
    test(`a retained completion outranks a newer Save despite ${brokenId}`, async () => {
      const started = '2026-01-01T00:00:00.000Z';
      const dir = path.join(vaultDir, '.palee', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      const draft = 'DRAFT-S-pending.md';
      const bytes = '---\ntopic_id: T-A\nstatus: draft\nstarted_at: "' + started + '"\n---\nKeep these notes';
      fs.writeFileSync(path.join(dir, draft), bytes);
      await seedCompleted('S-pending', 'T-A', started, formatCheckpointMarker(draft, computeFingerprint(bytes)));
      await seedCompleted('S-newer', 'T-A', '2026-01-02T00:00:00.000Z', 'Saved notes');
      await seedMarker('S-active', 'T-B', started);
      await updateHotMemory(vaultDir, 'S-newer', 'T-B', 'Notes', started);
      fs.writeFileSync(path.join(dir, brokenId + '.md'), '---\nsession_id: [\n---\n');
      const before = sessionsSnapshot();

      await sessionCommand('end', { topic: 'T-A', json: true });

      assert.strictEqual(process.exitCode, undefined);
      const result = JSON.parse(capturedLogs.join(''));
      assert.strictEqual(result.session_id, 'S-pending');
      assert.match(result.warnings.join('\n'), /DRAFT-S-pending\.md/);
      assert.deepStrictEqual(sessionsSnapshot(), before);
      assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-active');
    });
  }

  test('the late repair fails instead of overwriting a concurrent projection', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-late-exp', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const completedNote = `---\npalee_schema: 1\nsession_id: S-late-exp\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`;
    const concurrentHot = `---\npalee_schema: 1\nmemory_id: H-active\nlast_session: null\nactive_topic: T-B\nstarted_at: "${started}"\nupdated_at: 2026-01-01\n---\n# Active\n\nOther projection\n`;
    const originalRead = fs.readFileSync;
    const originalRename = fs.renameSync;
    let noteReads = 0;
    let replacedHot = false;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('S-late-exp.md')) {
        noteReads += 1;
        if (noteReads === 1) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return completedNote;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    fs.renameSync = ((from: any, to: any) => {
      const result = originalRename(from, to);
      if (!replacedHot && String(to).endsWith('hot.md')) {
        // Another start's projection lands before the late repair writes.
        fs.writeFileSync(path.join(vaultDir, '.palee', 'hot.md'), concurrentHot, 'utf8');
        replacedHot = true;
      }
      return result;
    }) as typeof fs.renameSync;
    try {
      await sessionCommand('start', { topic: 'T-A' });
    } finally {
      fs.readFileSync = originalRead;
      fs.renameSync = originalRename;
    }

    assert.strictEqual(process.exitCode, 4, 'the late repair reports the conflict');
    const hotText = fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8');
    assert.strictEqual(hotText, concurrentHot, 'the concurrent projection is unchanged byte for byte');
  });

  test('an unconfirmed note landing at publication forces a new ID without claiming completion', async (t) => {
    const started = new Date().toISOString();
    await seedMarker('S-occupied-late', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const note = path.join(vaultDir, '.palee', 'sessions', 'S-occupied-late.md');
    const rename = fs.renameSync;
    let injected = false;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      rename(from, to);
      if (!injected && to.endsWith('active-session.md')) {
        injected = true;
        fs.writeFileSync(note, 'Existing notes');
      }
    });
    await sessionCommand('start', { topic: 'T-A' });
    assert.ok(injected);
    assert.strictEqual(process.exitCode, undefined);
    const marker = readActiveSession(vaultDir);
    assert.ok(marker && marker.session_id !== 'S-occupied-late');
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.last_session, null);
    assert.strictEqual(fs.readFileSync(note, 'utf8'), 'Existing notes');
  });

  test('a continuation that completes after publication gets its own marker', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-post-publish', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const completedNote = `---\npalee_schema: 1\nsession_id: S-post-publish\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`;
    const originalRead = fs.readFileSync;
    const originalRename = fs.renameSync;
    let noteCompleted = false;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('S-post-publish.md')) {
        if (!noteCompleted) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return completedNote;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    // The end commits its note at the rename instant: after both in-lock guards,
    // before the post-publication freshness check.
    fs.renameSync = ((from: any, to: any) => {
      if (String(to).endsWith('active-session.md')) noteCompleted = true;
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    try {
      await sessionCommand('start', { topic: 'T-A' });
    } finally {
      fs.readFileSync = originalRead;
      fs.renameSync = originalRename;
    }

    assert.strictEqual(process.exitCode, undefined);
    const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
    assert.notStrictEqual(marker.frontmatter?.session_id, 'S-post-publish', 'the spent ID is not left published');
    assert.notStrictEqual(marker.frontmatter?.started_at, started, 'the fresh continuation starts now');
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.last_session, 'S-post-publish', 'the completed note stays linked');
    assert.notStrictEqual(hot.frontmatter?.started_at, started, 'hot.md tracks the fresh start');
  });

  test('the post-publication repair leaves a concurrent start marker alone', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-repair-race', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const completedNote = `---\npalee_schema: 1\nsession_id: S-repair-race\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`;
    const concurrentMarker = `---\npalee_schema: 1\nsession_id: S-concurrent-start\ntopic_id: T-B\nstarted_at: "${new Date().toISOString()}"\n---\n# Active\n`;
    const originalRead = fs.readFileSync;
    const originalRename = fs.renameSync;
    let noteCompleted = false;
    let concurrentWritten = false;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('S-repair-race.md')) {
        if (!noteCompleted) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return completedNote;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    fs.renameSync = ((from: any, to: any) => {
      const result = originalRename(from, to);
      if (!concurrentWritten && String(to).endsWith('active-session.md')) {
        // Another start publishes its marker after this start's own rename.
        noteCompleted = true;
        fs.writeFileSync(path.join(vaultDir, '.palee', 'active-session.md'), concurrentMarker, 'utf8');
        concurrentWritten = true;
      }
      return result;
    }) as typeof fs.renameSync;
    try {
      await sessionCommand('start', { topic: 'T-A' });
    } finally {
      fs.readFileSync = originalRead;
      fs.renameSync = originalRename;
    }

    assert.strictEqual(process.exitCode, 4, 'the losing start reports the conflict instead of success');
    const marker = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'active-session.md'), 'utf8'));
    assert.strictEqual(marker.frontmatter?.session_id, 'S-concurrent-start', 'the concurrent marker wins');
    assert.strictEqual(marker.frontmatter?.topic_id, 'T-B');
  });

  test('a displaced marker completion is handed to last_session before replacement', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-displaced-done', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-B', 'Other active notes', started);
    const completedNote = `---\npalee_schema: 1\nsession_id: S-displaced-done\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`;
    const originalRead = fs.readFileSync;
    let noteReads = 0;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('S-displaced-done.md')) {
        noteReads += 1;
        if (noteReads === 1) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return completedNote;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    try {
      await sessionCommand('start', { topic: 'T-B' });
    } finally {
      fs.readFileSync = originalRead;
    }

    assert.strictEqual(process.exitCode, undefined);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(
      hot.frontmatter?.last_session,
      'S-displaced-done',
      'the displaced completion stays reachable after the marker handoff'
    );
  });

  test('the session loader refuses a linked draft before opening it', (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-outside-loader-'));
    const outsidePath = path.join(outsideDir, 'DRAFT-S-loader.md');
    fs.writeFileSync(
      outsidePath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-loader\ntopic_id: T-outside\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nOUTSIDE-DRAFT-BODY\n',
      'utf8'
    );
    const linkPath = path.join(sessionsDir, 'DRAFT-S-loader.md');
    try {
      fs.symlinkSync(outsidePath, linkPath, 'file');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      fs.rmSync(outsideDir, { recursive: true, force: true });
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip('file symlinks are not available on this platform');
        return;
      }
      throw err;
    }

    try {
      const sessions = loadSessions(vaultDir);
      const linked = sessions.find((session) => session.sessionId === 'DRAFT-S-loader');
      assert.ok(linked, 'the entry is still listed');
      assert.ok(linked.readError, 'the linked draft surfaces as a read error');
      assert.strictEqual(linked.frontmatter, null);
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('a contained completion note returns its recorded checkpoint and fingerprint', () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-recorded.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-recorded\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    fs.writeFileSync(
      path.join(sessionsDir, 'S-recorded-note.md'),
      `---\npalee_schema: 1\nsession_id: S-recorded-note\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T01:00:00.000Z"\nstatus: completed\n---\n# Session\n\n${formatCheckpointMarker('DRAFT-S-recorded.md', fingerprint)}\n`,
      'utf8'
    );

    const recorded = getRecordedDraftCheckpoints(vaultDir, 'S-recorded-note');
    assert.strictEqual(recorded.length, 1);
    const entry = recorded[0];
    assert.ok(entry);
    assert.strictEqual(path.basename(entry.path), 'DRAFT-S-recorded.md');
    assert.strictEqual(entry.fingerprint, fingerprint);
  });

  test('an outside-linked completion note is refused before it is opened', async (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-outside-completion-'));
    const outsidePath = path.join(outsideDir, 'S-linked-note.md');
    fs.writeFileSync(
      outsidePath,
      '---\npalee_schema: 1\nsession_id: S-linked-note\ntopic_id: T-outside\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T01:00:00.000Z"\nstatus: completed\n---\n# Session\n\nOUTSIDE-NOTE\n',
      'utf8'
    );
    const linkPath = path.join(sessionsDir, 'S-linked-note.md');
    try {
      fs.symlinkSync(outsidePath, linkPath, 'file');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      fs.rmSync(outsideDir, { recursive: true, force: true });
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip('file symlinks are not available on this platform');
        return;
      }
      throw err;
    }
    try {
      const spy = t.mock.method(fs, 'readFileSync');
      await sessionCommand('end', { session: 'S-linked-note' });
      assert.strictEqual(process.exitCode, 3);
      assert.ok(!spy.mock.calls.some(call => call.arguments[0] === linkPath || call.arguments[0] === outsidePath));
      assert.throws(
        () => getRecordedDraftCheckpoints(vaultDir, 'S-linked-note'),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'ECONTAINMENT'
      );
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('cleanup deletes a contained checkpoint without reading an outside-linked one', (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const controlPath = path.join(sessionsDir, 'DRAFT-S-cleanup.md');
    const draftContent = '---\npalee_schema: 1\nsession_id: DRAFT-S-x\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n';
    fs.writeFileSync(controlPath, draftContent, 'utf8');
    const controlFingerprint = computeFingerprint(draftContent);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-outside-checkpoint-'));
    const outsidePath = path.join(outsideDir, 'DRAFT-S-linked.md');
    fs.writeFileSync(outsidePath, draftContent, 'utf8');
    const linkedFingerprint = computeFingerprint(draftContent);
    const linkPath = path.join(sessionsDir, 'DRAFT-S-linked.md');
    try {
      fs.symlinkSync(outsidePath, linkPath, 'file');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      fs.rmSync(outsideDir, { recursive: true, force: true });
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip('file symlinks are not available on this platform');
        return;
      }
      throw err;
    }

    const originalRead = fs.readFileSync;
    let linkedReads = 0;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('DRAFT-S-linked.md')) linkedReads += 1;
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    let cleanup: ReturnType<typeof deleteTopicDrafts>;
    try {
      cleanup = deleteTopicDrafts(
        vaultDir,
        'T-A',
        [controlPath, linkPath],
        new Map([
          [controlPath, controlFingerprint],
          [linkPath, linkedFingerprint],
        ])
      );
    } finally {
      fs.readFileSync = originalRead;
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    assert.deepStrictEqual(cleanup.deleted.map((entry) => path.basename(entry)), ['DRAFT-S-cleanup.md']);
    assert.ok(
      cleanup.errors.some(
        (entry) =>
          path.basename(entry.path) === 'DRAFT-S-linked.md' &&
          (entry.error as NodeJS.ErrnoException).code === 'ECONTAINMENT'
      ),
      'the linked checkpoint is refused with containment'
    );
    assert.strictEqual(linkedReads, 0, 'the linked checkpoint is never opened');
  });

  test('an ordinary end reports a containment cleanup failure as recorded with exit 1', async (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-end-owner', 'T-A', started);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-outside-end-'));
    const outsidePath = path.join(outsideDir, 'DRAFT-S-endlink.md');
    const outsideBytes = '---\npalee_schema: 1\nsession_id: DRAFT-S-endlink\ntopic_id: T-A\nstarted_at: "' + started + '"\nstatus: draft\n---\n# Draft\n\nOutside notes\n';
    fs.writeFileSync(outsidePath, outsideBytes, 'utf8');
    const linkPath = path.join(sessionsDir, 'DRAFT-S-endlink.md');
    try {
      fs.symlinkSync(outsidePath, linkPath, 'file');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      fs.rmSync(outsideDir, { recursive: true, force: true });
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip('file symlinks are not available on this platform');
        return;
      }
      throw err;
    }

    try {
      // The checkpoint is discovered during the scan, but cleanup refuses to
      // unlink outside the vault. The note is already committed by then, so the
      // documented outcome is a recorded end plus a partial-failure exit — never
      // the exit-3 containment refusal exact acknowledgement produces.
      await sessionCommand('end', { topic: 'T-A', json: true });

      assert.strictEqual(process.exitCode, 1);
      const result = JSON.parse(capturedLogs.join(''));
      assert.strictEqual(result.status, 'recorded');
      assert.strictEqual(result.draft_cleanup_failures, 1);
      assert.strictEqual(fs.readFileSync(outsidePath, 'utf8'), outsideBytes, 'the linked bytes are untouched');
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('the marker reader checks and opens the same path for a relative root', (t) => {
    let sibling: string;
    try {
      sibling = fs.mkdtempSync(path.join(process.cwd(), '..', 'palee-rel-root-'));
    } catch {
      t.skip('cannot create a sibling directory for the relative-root case');
      return;
    }
    const relVault = path.join('..', path.basename(sibling), 'vault');
    fs.mkdirSync(path.join(sibling, 'vault', '.palee'), { recursive: true });
    fs.writeFileSync(
      path.join(sibling, 'vault', '.palee', 'active-session.md'),
      '---\npalee_schema: 1\nsession_id: S-rel-root\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\n---\n# Active\n',
      'utf8'
    );
    try {
      const session = readActiveSession(relVault);
      assert.strictEqual(session?.session_id, 'S-rel-root', 'the checked path is the opened path');
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  test('a linked session note is not read into hot.md or the index', async (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-outside-note-'));
    const outsidePath = path.join(outsideDir, 'S-20260102T000000-outside.md');
    fs.writeFileSync(
      outsidePath,
      '---\npalee_schema: 1\nsession_id: S-20260102T000000-outside\ntopic_id: T-outside\nstarted_at: "2026-01-02T00:00:00.000Z"\nended_at: "2026-01-02T01:00:00.000Z"\nstatus: completed\n---\n# Session\n\nOUTSIDE-SECRET-BODY\n',
      'utf8'
    );
    const linkPath = path.join(sessionsDir, 'S-20260102T000000-outside.md');
    try {
      fs.symlinkSync(outsidePath, linkPath, 'file');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      fs.rmSync(outsideDir, { recursive: true, force: true });
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip('file symlinks are not available on this platform');
        return;
      }
      throw err;
    }
    const controlPath = path.join(sessionsDir, 'S-20260101T000000-control.md');
    fs.writeFileSync(
      controlPath,
      '---\npalee_schema: 1\nsession_id: S-20260101T000000-control\ntopic_id: T-control\nstarted_at: "2026-01-01T00:00:00.000Z"\nended_at: "2026-01-01T01:00:00.000Z"\nstatus: completed\n---\n# Session\n\nCONTROL-BODY\n',
      'utf8'
    );

    const spy = t.mock.method(fs, 'readFileSync');
    try {
      await rebuildHotAndIndex(vaultDir, {});
      assert.ok(spy.mock.calls.some(call => call.arguments[0] === controlPath));
      assert.ok(!spy.mock.calls.some(call => call.arguments[0] === linkPath));

      const hot = fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8');
      assert.match(hot, /CONTROL-BODY/, 'the contained note supplies the projection');
      assert.ok(!hot.includes('OUTSIDE-SECRET-BODY'), 'the linked note is never opened');
      const index = fs.readFileSync(path.join(vaultDir, '.palee', 'index.md'), 'utf8');
      assert.match(index, /S-20260101T000000-control/);
      assert.ok(!index.includes('S-20260102T000000-outside'), 'the linked note is not indexed');
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(controlPath, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('an ending rebuild preserves a newer markerless projection instead of clearing it', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    // Marker gone (the ending session's end won), but a newer start has written
    // its hot.md projection and not yet its marker.
    await updateHotMemory(vaultDir, null, 'T-B', 'Newer markerless start', started);

    await rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-A', endingSessionId: 'S-ended' });

    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-B', 'the newer markerless projection survives');
    assert.strictEqual(hot.frontmatter?.started_at, started);
  });

  test('a recorded retry with an unsaved newer checkpoint is refused, not consumed', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const started = new Date(Date.now() - 120_000).toISOString();
    const draftStarted = new Date(Date.parse(started) + 1_000).toISOString();
    await seedCompleted('S-old-saved', 'T-A', started, 'Completed learning session for T-A.');
    const draftPath = path.join(sessionsDir, 'DRAFT-S-d4e5f6.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-d4e5f6\ntopic_id: T-A\nstarted_at: "' + draftStarted + '"\nstatus: draft\n---\n# Draft\n\nUnsaved notes\n',
      'utf8'
    );
    await updateHotMemory(vaultDir, 'S-old-saved', 'T-B', 'Notes', started);
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));
    const before = fs.readdirSync(sessionsDir).filter((f) => f.startsWith('S-') && f.endsWith('.md'));

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, 2, 'the unsaved checkpoint refuses the retry');
      assert.strictEqual(fs.existsSync(draftPath), true, 'the checkpoint is never consumed');
      const after = fs.readdirSync(sessionsDir).filter((f) => f.startsWith('S-') && f.endsWith('.md'));
      assert.deepStrictEqual(after.sort(), before.sort(), 'no note is written');
    } finally {
      seedTopic('T-A');
    }
  });

  test('an exact live path outranks a historical completion with a path-shaped ID', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    fs.mkdirSync(path.join(vaultDir, 'w'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultDir, 'w', 'one.md'),
      ['---', 'palee_schema: 1', 'palee_id: T-path', 'title: Path topic', 'depends_on: []', 'topic_mastery: 0', '---', '', '# Path topic', ''].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(vaultDir, 'neighbor.md'), '---\npalee_schema: 1\npalee_id: prefix-W/ONE.MD\ntitle: Neighbor\n---\nBody');
    await seedCompleted('S-path-shaped', 'w/one.md', started, 'Completed learning session for a path-shaped topic.');
    await sessionCommand('start', { topic: 'w/one.md' });
    assert.strictEqual(readActiveSession(vaultDir)?.topic_id, 'T-path');
    await sessionCommand('draft', { topic: 'w/one.md' });
    assert.strictEqual(loadSessions(vaultDir).find(n => n.isDraft)?.frontmatter?.topic_id, 'T-path');
    capturedLogs.length = 0;
    await seedMarker('S-live-path', 'T-path', started);
    await updateHotMemory(vaultDir, 'S-path-shaped', 'T-path', 'Notes', started);

    await sessionCommand('end', { topic: 'w/one.md' });

    assert.strictEqual(process.exitCode, undefined);
    assert.match(capturedLogs.join('\n'), /Session recorded: S-/);
    assert.doesNotMatch(capturedLogs.join('\n'), /already recorded/);
    assert.match(capturedLogs.join('\n'), /Session recorded: S-live-path/);
    const liveNote = parseFrontmatter(
      fs.readFileSync(path.join(vaultDir, '.palee', 'sessions', 'S-live-path.md'), 'utf8')
    );
    assert.strictEqual(liveNote.frontmatter?.topic_id, 'T-path', 'the live path topic is ended');
    const historical = parseFrontmatter(
      fs.readFileSync(path.join(vaultDir, '.palee', 'sessions', 'S-path-shaped.md'), 'utf8')
    );
    assert.strictEqual(historical.frontmatter?.topic_id, 'w/one.md', 'the historical note is untouched');
  });

  test('a markerless legacy topic with history refuses ambiguous draft retirement', async (t) => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const started = new Date(Date.now() - 120_000).toISOString();
    const draftStarted = new Date(Date.parse(started) + 1_000).toISOString();
    await seedCompleted('S-old-legacy', 'T-A', started, 'Completed learning session for T-A.');
    fs.writeFileSync(
      path.join(sessionsDir, 'DRAFT-S-a1b2c3.md'),
      '---\npalee_schema: 1\nsession_id: DRAFT-S-a1b2c3\ntopic_id: T-A\nstarted_at: "' + draftStarted + '"\nstatus: draft\n---\n# Draft\n\nNotes\n',
      'utf8'
    );
    await updateHotMemory(vaultDir, 'S-old-legacy', 'T-A', 'Notes', started);

    const errors = t.mock.method(console, 'error', () => {});
    await sessionCommand('end', { topic: 'T-A' });
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /no matching live session marker/);

    assert.strictEqual(process.exitCode, 2);
    assert.match(fs.readFileSync(path.join(sessionsDir, 'DRAFT-S-a1b2c3.md'), 'utf8'), /Notes/);
    assert.strictEqual(onlySessionNote().name, 'S-old-legacy.md');
  });

  test('a topic-only ending rebuild leaves a marker that names another topic alone', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-other-owner', 'T-B', started);
    await updateHotMemory(vaultDir, null, 'T-B', 'Notes', started);

    await rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-A' });

    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-B', 'a legacy topic-only clear must not blank another topic');
  });

  test('an exact live title is not shadowed by another topic\'s recorded ID', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(
      path.join(vaultDir, 'T-live-title.md'),
      ['---', 'palee_schema: 1', 'palee_id: T-live-title', 'title: Git', 'depends_on: []', 'topic_mastery: 0', '---', '', '# Git', ''].join('\n'),
      'utf8'
    );
    // A completed note whose topic ID happens to equal the live topic's title.
    await seedCompleted('S-ghost-title', 'Git', started, 'Completed learning session for Git.');
    await seedMarker('S-live-title-owner', 'T-live-title', started);
    await updateHotMemory(vaultDir, 'S-ghost-title', 'T-live-title', 'Notes', started);

    try {
      await sessionCommand('end', { topic: 'Git' });
      assert.strictEqual(process.exitCode, undefined);
      const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
      const confirmed = fs.readdirSync(sessionsDir).filter((name) => name.startsWith('S-') && name.endsWith('.md'));
      const liveNote = confirmed
        .map((name) => parseFrontmatter(fs.readFileSync(path.join(sessionsDir, name), 'utf8')))
        .find((parsed) => parsed.frontmatter?.session_id === 'S-live-title-owner');
      assert.ok(liveNote, 'the exact live title ends the live session');
      assert.strictEqual(liveNote.frontmatter?.topic_id, 'T-live-title');
    } finally {
      fs.rmSync(path.join(vaultDir, 'T-live-title.md'), { force: true });
    }
  });

  test('a start that loses the reuse race still links the completed note as last_session', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-late-complete', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const completedNote = `---\npalee_schema: 1\nsession_id: S-late-complete\ntopic_id: T-A\nstatus: completed\nstarted_at: "${started}"\nended_at: "${started}"\nduration_minutes: 0\n---\n# Completed\n`;
    const originalRead = fs.readFileSync;
    let noteReads = 0;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('S-late-complete.md')) {
        noteReads += 1;
        // Read 1 is the initial reuse check (in progress). Read 2 is the
        // post-hot.md re-check: the end has committed by now, and the guard
        // inside the marker lock sees the same completed note.
        if (noteReads === 1) {
          const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return completedNote;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    try {
      await sessionCommand('start', { topic: 'T-A' });
    } finally {
      fs.readFileSync = originalRead;
    }

    assert.strictEqual(process.exitCode, undefined);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(
      hot.frontmatter?.last_session,
      'S-late-complete',
      'the completed note stays linked for the old end retry'
    );
  });

  test('acknowledging a completed topic preserves an unrelated legacy active topic', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-legacy-ack', 'T-B', started, 'Completed learning session for T-B.');
    // Markerless vault: hot.md is the only record of the in-progress T-A session.
    await updateHotMemory(vaultDir, 'S-legacy-ack', 'T-A', 'Legacy active notes', started);

    await sessionCommand('end', { topic: 'T-B' });

    assert.strictEqual(process.exitCode, undefined);
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-legacy-ack/);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-A', 'the unrelated legacy session stays active');
    assert.strictEqual(hot.frontmatter?.started_at, started);
  });

  test('draft uses marker time without opening unavailable hot memory', async (t) => {
    const started = new Date(Date.now() - 120000).toISOString();
    await seedMarker('S-owner', 'T-A', started);
    const read = fs.readFileSync;
    const spy = t.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
      if (String(file).endsWith('hot.md')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return read(file, encoding);
    });
    await sessionCommand('draft');
    assert.strictEqual(loadSessions(vaultDir).find(note => note.isDraft)?.frontmatter?.started_at, started);
    assert.ok(!spy.mock.calls.some(call => String(call.arguments[0]).endsWith('hot.md')));
  });

  test('exact acknowledgement survives a newer Save and keeps a same-topic replacement', async () => {
    const started = new Date().toISOString();
    const id = 'S-20260101T000000-12345678';
    await seedCompleted(id, 'T-A', started, 'Original');
    await seedCompleted('S-save', 'T-A', started, 'Saved text');
    await seedMarker('S-replacement', 'T-A', started);
    await updateHotMemory(vaultDir, 'S-save', 'T-A', '', started);
    await sessionCommand('end', { session: id, json: true });
    const result = JSON.parse(capturedLogs.join(''));
    assert.strictEqual(result.status, 'already_recorded');
    assert.strictEqual(result.session_id, id);
    assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-replacement');
    assert.strictEqual(loadSessions(vaultDir).length, 2);
  });

  test('a live marker overrides legacy preservation from an earlier snapshot', async () => {
    const started = new Date().toISOString();
    await seedMarker('S-owner', 'T-B', started);
    await updateHotMemory(vaultDir, null, 'T-C', '', '2026-01-01T00:00:00.000Z');
    await rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-old', endingSessionId: 'S-old', preserveActiveTopicId: 'T-A' });
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-B');
    assert.strictEqual(hot.frontmatter?.started_at, started);
  });

  test('a moved markerless active topic conflicts instead of restoring the captured one', async () => {
    await updateHotMemory(vaultDir, null, 'T-C', '', '2026-01-01T00:00:00.000Z');
    const before = fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8');
    await assert.rejects(
      rebuildHotAndIndex(vaultDir, { endingTopicId: 'T-old', endingSessionId: 'S-old', preserveActiveTopicId: 'T-A' }),
      /OCC conflict: hot\.md names a different markerless active topic/
    );
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'),
      before,
      'the newer legacy topic is neither replaced nor cleared'
    );
  });

  test('a displaced exact live topic cannot consume a newer checkpoint', async () => {
    const started = new Date().toISOString();
    await seedCompleted('S-old', 'T-A', started, 'Original');
    await seedMarker('S-owner', 'T-B', started);
    await updateHotMemory(vaultDir, 'S-old', 'T-B', '', started);
    await sessionCommand('draft', { topic: 'T-A' });
    const before = loadSessions(vaultDir);
    assert.ok(before.some(note => note.isDraft));
    await sessionCommand('end', { topic: 'T-A' });
    assert.strictEqual(process.exitCode, 2);
    assert.deepStrictEqual(loadSessions(vaultDir), before);
  });

  for (const blocked of ['completion', 'checkpoint']) {
    test('unreadable hot memory and ' + blocked + ' cannot redirect end to a fuzzy topic', async (t) => {
      const started = new Date().toISOString();
      seedTopic('X-unique-next');
      await sessionCommand('draft', { topic: 'X-unique-next' });
      const dir = path.join(vaultDir, '.palee', 'sessions');
      const checkpoint = path.join(dir, 'DRAFT-S-retained.md');
      const bytes = '---\npalee_schema: 1\ntopic_id: X-unique\nstatus: draft\n---\nKeep me\n';
      fs.writeFileSync(checkpoint, bytes);
      const note = await seedCompleted('S-old', 'X-unique', started,
        formatCheckpointMarker(path.basename(checkpoint), computeFingerprint(bytes)));
      const snapshot = () => fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
      const before = snapshot();
      const read = fs.readFileSync;
      const spy = t.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
        if (String(file).endsWith('hot.md') || file === (blocked === 'completion' ? note : checkpoint)) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return read(file, encoding);
      });
      await sessionCommand('end', { topic: 'X-unique' });
      spy.mock.restore();
      assert.strictEqual(process.exitCode, 5);
      assert.deepStrictEqual(snapshot(), before);
      assert.strictEqual(readActiveSession(vaultDir), null);
    });
  }

  test('an end cannot enter between the start projection and marker publication', async (t) => {
    const started = new Date().toISOString();
    await seedMarker('S-prior', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', '', started);
    const rename = fs.renameSync;
    let overlap: Promise<void> | undefined;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      rename(from, to);
      if (String(to).endsWith('hot.md') && !overlap) overlap = sessionCommand('end', { topic: 'T-A' });
    });
    await sessionCommand('start', { topic: 'T-B' });
    assert.ok(overlap);
    await overlap;
    assert.strictEqual(process.exitCode, 4);
    const marker = readActiveSession(vaultDir);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(marker?.topic_id, 'T-B');
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-B');
    assert.strictEqual(hot.frontmatter?.started_at, marker?.started_at);
  });

  test('invalid exact targets and mixed selectors never complete the active session', async () => {
    const started = new Date().toISOString();
    await seedMarker('S-live', 'T-A', started);
    const note = await seedCompleted('S-invalid', 'T-B', started, 'Original');
    const original = fs.readFileSync(note, 'utf8');
    for (const content of [original.replace('S-invalid', 'S-other'), original.replace('palee_schema: 1', 'palee_schema: 99')]) {
      fs.writeFileSync(note, content);
      await sessionCommand('end', { session: 'S-invalid' });
      assert.strictEqual(process.exitCode, 2);
      process.exitCode = undefined;
    }
    for (const options of [{ session: '../S-invalid' }, { session: 'S-missing' }, { session: 'S-live', topic: 'T-A' }]) {
      await sessionCommand('end', options);
      assert.strictEqual(process.exitCode, 2);
      process.exitCode = undefined;
    }
    assert.strictEqual(onlySessionNote().name, 'S-invalid.md');
    assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-live');
  });

  for (const initial of ['missing', 'corrupt', 'refused']) {
    test('a start detects a concurrent projection while deriving ' + initial + ' hot memory', async (t) => {
      const hot = path.join(vaultDir, '.palee', 'hot.md');
      if (initial === 'corrupt') fs.writeFileSync(hot, '---\ninvalid: [\n---\n');
      const note = await seedCompleted('S-history', 'T-A', new Date().toISOString(), 'History');
      const read = fs.readFileSync;
      let injected = false;
      t.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
        if (file === note && !injected) {
          injected = true;
          fs.writeFileSync(hot, 'concurrent projection');
        }
        return read(file, encoding);
      });
      await sessionCommand('start', initial === 'refused' ? {} : { topic: 'T-B' });
      assert.ok(injected);
      assert.strictEqual(process.exitCode, 4);
      assert.strictEqual(read(hot, 'utf8'), 'concurrent projection');
      assert.strictEqual(readActiveSession(vaultDir), null);
    });
  }

  test('exact retry leaves a same-topic legacy start and its timestamp intact', async () => {
    const started = new Date().toISOString();
    await seedCompleted('S-earlier', 'T-A', '2026-01-01T00:00:00.000Z', 'Earlier');
    await updateHotMemory(vaultDir, 'S-earlier', 'T-A', 'Legacy', started);
    await sessionCommand('end', { session: 'S-earlier' });
    assert.strictEqual(process.exitCode, undefined);
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, 'T-A');
    assert.strictEqual(hot.frontmatter?.started_at, started);
  });

  for (const active of [null, '(none)', 'T-gone']) {
    test('deleted topic respects the current legacy owner ' + active, async (t) => {
      const started = new Date().toISOString();
      await seedCompleted('S-clean', 'T-gone', started, 'History');
      await updateHotMemory(vaultDir, 'S-clean', active, '', started);
      const errors = t.mock.method(console, 'error', () => {});
      await sessionCommand('end', { topic: 'T-gone', json: true });
      if (active === 'T-gone') {
        assert.strictEqual(JSON.parse(capturedLogs.join('')).status, 'recorded');
        assert.strictEqual(loadSessions(vaultDir).length, 2);
      } else {
        assert.strictEqual(process.exitCode, 2);
        assert.match(String(errors.mock.calls[0]?.arguments[0]), /no active session/);
        assert.strictEqual(onlySessionNote().name, 'S-clean.md');
      }
    });
  }

  for (const marker of [false, true]) {
    test('duplicate exact IDs refuse even with completion history and marker=' + marker, async (t) => {
      const started = new Date().toISOString();
      const duplicate = path.join(vaultDir, 'duplicate.md');
      fs.writeFileSync(duplicate, '---\npalee_schema: 1\npalee_id: T-dup\ntitle: First\n---\n');
      const other = path.join(vaultDir, 'other.md');
      fs.writeFileSync(other, '---\npalee_schema: 1\npalee_id: T-dup\ntitle: Second\n---\n');
      t.after(() => fs.unlinkSync(other));
      t.after(() => fs.unlinkSync(duplicate));
      await seedCompleted('S-duplicate', 'T-dup', started, 'History');
      await updateHotMemory(vaultDir, 'S-duplicate', 'T-B', '', started);
      if (marker) await seedMarker('S-current', 'T-dup', started);
      const errors = t.mock.method(console, 'error', () => {});
      await sessionCommand('end', { topic: 'T-dup', json: true });
      assert.strictEqual(process.exitCode, 2);
      assert.match(String(errors.mock.calls[0]?.arguments[0]), /Multiple topics/);
      assert.strictEqual(onlySessionNote().name, 'S-duplicate.md');
    });
  }

  test('exact retry trims its ID and clears a legacy none sentinel', async () => {
    const started = new Date().toISOString();
    await seedCompleted('S-trim', 'T-A', started, 'History');
    await updateHotMemory(vaultDir, 'S-trim', '(None)', '', started);
    await sessionCommand('end', { session: ' S-trim ', json: true });
    assert.strictEqual(JSON.parse(capturedLogs.join('')).session_id, 'S-trim');
    const hot = parseFrontmatter(fs.readFileSync(path.join(vaultDir, '.palee', 'hot.md'), 'utf8'));
    assert.strictEqual(hot.frontmatter?.active_topic, null);
  });

  test('malformed session ID identifies the bad argument', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    await sessionCommand('end', { session: 'bad-id' });
    assert.strictEqual(process.exitCode, 2);
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /invalid session ID/i);
  });

  for (const tie of [false, true]) {
    test('retained history ranks pre-epoch dates and breaks ties by filename, tie=' + tie, async () => {
      const started = '1960-01-01T00:00:00.000Z';
      const dir = path.join(vaultDir, '.palee', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      const bytes = '---\ntopic_id: T-A\nstatus: draft\nstarted_at: "' + started + '"\n---\nNotes';
      fs.writeFileSync(path.join(dir, 'DRAFT-S-kept.md'), bytes);
      const body = formatCheckpointMarker('DRAFT-S-kept.md', computeFingerprint(bytes));
      // Filename order (S-a, then S-b) must not decide the non-tie case: only
      // the newer/valid start does. S-b is invalid there, so a resolver that
      // always keeps the last filename would wrongly record S-b.
      await seedCompleted('S-a', 'T-A', started, body);
      await seedCompleted('S-b', 'T-A', tie ? started : 'invalid', body);
      await sessionCommand('end', { topic: 'T-A', json: true });
      assert.strictEqual(JSON.parse(capturedLogs.join('')).session_id, tie ? 'S-b' : 'S-a');
    });
  }

  test('acknowledgement rejects an escaping checkpoint before probing its existence', async (t) => {
    const started = new Date().toISOString();
    await seedCompleted('S-boundary', 'T-A', started, formatCheckpointMarker('DRAFT-S-link.md', 'a'.repeat(64)));
    const link = path.join(vaultDir, '.palee', 'sessions', 'DRAFT-S-link.md');
    const outside = fs.mkdtempSync(path.join(tempDir, 'outside-'));
    fs.symlinkSync(outside, link, 'junction');
    await seedMarker('S-boundary', 'T-A', started);
    const spy = t.mock.method(fs, 'existsSync');
    await sessionCommand('end', { session: 'S-boundary' });
    assert.strictEqual(process.exitCode, 3);
    assert.ok(!spy.mock.calls.some(call => call.arguments[0] === link));
    assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-boundary');
  });

  test('a dotted completion protects a fresh checkpoint from a fuzzy end', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-notes.v1', 'T-A', started, 'Completed learning session for T-A.');
    const draftPath = path.join(vaultDir, '.palee', 'sessions', 'DRAFT-S-fresh001.md');
    fs.writeFileSync(
      draftPath,
      `---\npalee_schema: 1\nsession_id: DRAFT-S-fresh001\ntopic_id: T-A\nstarted_at: "${new Date().toISOString()}"\nstatus: draft\n---\n# Draft\n\nFresh notes\n`,
      'utf8'
    );
    const before = sessionsSnapshot();

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, 2, 'the dotted note is prior-session evidence');
    assert.deepStrictEqual(sessionsSnapshot(), before, 'the checkpoint and every note keep their bytes');
  });

  for (const id of ['S-.notes', 'S-class notes']) {
    test(`legacy ID ${id} protects drafts and supports exact acknowledgement`, async () => {
      const started = new Date().toISOString();
      await seedCompleted(id, 'T-A', started, 'Previous completion');
      await sessionCommand('draft', { topic: 'T-A' });
      const before = sessionsSnapshot();
      assert.ok(before.some(([name]) => name.startsWith('DRAFT-S-')));

      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, 2);
      assert.deepStrictEqual(sessionsSnapshot(), before);

      process.exitCode = undefined;
      capturedLogs = [];
      await sessionCommand('end', { session: id, json: true });
      assert.strictEqual(process.exitCode, undefined);
      assert.strictEqual(JSON.parse(capturedLogs.join('')).session_id, id);
      assert.deepStrictEqual(sessionsSnapshot(), before);
    });
  }

  test('completion writer refuses identifiers that exact recovery cannot address', async () => {
    for (const id of ['S-', 'S-folder/name', 'S-trailing ', 'S-line\nbreak']) {
      await assert.rejects(seedCompleted(id, 'T-A', new Date().toISOString(), 'Notes'), /invalid session ID/i);
    }
    assert.deepStrictEqual(sessionsSnapshot(), []);
  });

  test('an older completion with trailing ID whitespace still protects unsaved notes', async () => {
    await sessionCommand('draft', { topic: 'T-A' });
    const note = path.join(vaultDir, '.palee', 'sessions', 'S-old .md');
    fs.writeFileSync(note, [
      '---', 'palee_schema: 1', 'session_id: "S-old "', 'topic_id: T-A', 'status: completed',
      'started_at: "2026-01-01T00:00:00Z"', 'ended_at: "2026-01-01T00:00:00Z"', '---', 'History',
    ].join('\n'));
    const before = sessionsSnapshot();
    assert.ok(before.some(([name]) => name.startsWith('DRAFT-S-')));

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, 2);
    assert.deepStrictEqual(sessionsSnapshot(), before);
  });

  test('Save reuses a historical note with trailing ID whitespace and matching text and revision', async () => {
    const dir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const draft = path.join(dir, 'DRAFT-S-retry.md');
    const bytes = '---\ntopic_id: T-A\nstatus: draft\n---\nMy notes\n';
    fs.writeFileSync(draft, bytes);
    const original = [
      '---', 'palee_schema: 1', 'session_id: "S-old "', 'topic_id: T-A', 'status: completed',
      'started_at: "2026-01-01T00:00:00Z"', 'ended_at: "2026-01-01T00:00:00Z"', '---',
      '# Session: S-old ', '', 'My notes', '', formatCheckpointMarker(path.basename(draft), computeFingerprint(bytes)),
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'S-old .md'), original);
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.deepStrictEqual(sessionsSnapshot(), [['S-old .md', original]]);
  });

  test('start replaces an occupied unsupported ID and the new session can end', async () => {
    const started = new Date().toISOString();
    await seedMarker('S-occupied', 'T-A', started);
    const note = await seedCompleted('S-occupied', 'T-A', started, 'Keep this note');
    const original = fs.readFileSync(note, 'utf8').replace('palee_schema: 1', 'palee_schema: 99');
    fs.writeFileSync(note, original);
    await sessionCommand('start', { topic: 'T-A' });
    assert.strictEqual(process.exitCode, undefined);
    const fresh = readActiveSession(vaultDir);
    assert.ok(fresh && fresh.session_id !== 'S-occupied');
    await sessionCommand('end', {});
    assert.strictEqual(process.exitCode, undefined);
    assert.ok(hasCompletedSession(vaultDir, fresh.session_id));
    assert.strictEqual(fs.readFileSync(note, 'utf8'), original);
  });

  for (const linked of [true, false]) {
    test(`unterminated session frontmatter prevents fuzzy end, linked=${linked}`, async (t) => {
      const started = new Date().toISOString();
      const note = await seedCompleted('S-truncated', 'T-gone', started, 'Notes');
      fs.writeFileSync(note, '\uFEFF---\r\npalee_schema: 1\r\nsession_id: S-truncated\r\ntopic_id: T-gone');
      seedTopic('T-gone-next');
      t.after(() => fs.unlinkSync(path.join(vaultDir, 'T-gone-next.md')));
      await seedMarker('S-live', 'T-gone-next', started);
      await updateHotMemory(vaultDir, linked ? 'S-truncated' : null, 'T-gone-next', '', started);
      const before = sessionsSnapshot();
      await sessionCommand('end', { topic: 'T-gone' });
      assert.strictEqual(process.exitCode, 5);
      assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-live');
      assert.deepStrictEqual(sessionsSnapshot(), before);
      assert.throws(() => hasCompletedSession(vaultDir, 'S-truncated'), /frontmatter/);
      assert.throws(() => getRecordedDraftCheckpoints(vaultDir, 'S-truncated'), /frontmatter/);
    });
  }

  test('exact acknowledgement addresses a dotted completion and keeps its checkpoint and marker', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-dotted01.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-dotted01\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nDotted notes\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted(
      'S-notes.v1',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-dotted01.md', fingerprint)}`
    );
    await seedMarker('S-replacement', 'T-A', started);
    const draftBytes = fs.readFileSync(draftPath, 'utf8');

    await sessionCommand('end', { session: 'S-notes.v1', json: true });

    assert.strictEqual(process.exitCode, undefined);
    const result = JSON.parse(capturedLogs.join(''));
    assert.strictEqual(result.status, 'already_recorded');
    assert.strictEqual(result.session_id, 'S-notes.v1');
    assert.ok(
      (result.warnings as string[]).some((warning) => /DRAFT-S-dotted01\.md/.test(warning)),
      'the retained checkpoint is reported'
    );
    assert.strictEqual(fs.readFileSync(draftPath, 'utf8'), draftBytes, 'the checkpoint bytes are untouched');
    const marker = readActiveSession(vaultDir);
    assert.strictEqual(marker?.session_id, 'S-replacement', 'a same-topic replacement marker survives');
    assert.strictEqual(marker?.topic_id, 'T-A');
  });

  test('exact recovery refuses a non-completed or unreadable note without writing', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const openPath = path.join(sessionsDir, 'S-open.md');
    fs.writeFileSync(
      openPath,
      '---\npalee_schema: 1\nsession_id: S-open\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n',
      'utf8'
    );
    const brokenPath = path.join(sessionsDir, 'S-broken.md');
    fs.writeFileSync(brokenPath, '---\npalee_schema: 1\nsession_id: [\n---\n# Broken\n', 'utf8');
    const before = sessionsSnapshot();

    await sessionCommand('end', { session: 'S-open' });
    assert.strictEqual(process.exitCode, 2, 'a parseable non-completion is not a recorded end');
    process.exitCode = undefined;

    await sessionCommand('end', { session: 'S-broken' });
    assert.strictEqual(process.exitCode, 5, 'malformed YAML is a failed read, not an absent note');
    assert.deepStrictEqual(sessionsSnapshot(), before, 'neither refusal writes anything');
  });

  test('invalid YAML in the linked completion blocks a fuzzy end', async (t) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'S-linked-broken.md'), '---\npalee_schema: 1\nsession_id: [\n---\n# Broken\n', 'utf8');
    seedTopic('T-A-next');
    await seedMarker('S-successor', 'T-A-next', started);
    await updateHotMemory(vaultDir, 'S-linked-broken', 'T-A-next', '', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const hotPath = path.join(vaultDir, '.palee', 'hot.md');
    const markerBefore = fs.readFileSync(markerPath, 'utf8');
    const hotBefore = fs.readFileSync(hotPath, 'utf8');
    const before = sessionsSnapshot();
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));
    const errors = t.mock.method(console, 'error', () => {});

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, 5, 'the unreadable link blocks fuzzy selection');
      assert.match(String(errors.mock.calls[0]?.arguments[0]), /Unreadable session note S-linked-broken/);
      assert.deepStrictEqual(sessionsSnapshot(), before);
      assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), markerBefore, 'the live marker is not cleared');
      assert.strictEqual(fs.readFileSync(hotPath, 'utf8'), hotBefore, 'hot memory is not rebuilt');
      assert.ok(!errors.mock.calls.some(call => /already recorded|T-A-next/.test(String(call.arguments[0]))));
    } finally {
      fs.rmSync(path.join(vaultDir, 'T-A-next.md'), { force: true });
      seedTopic('T-A');
    }
  });

  test('invalid YAML in a scan-only completion blocks a fuzzy end', async (t) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'S-scan-broken.md'), '---\npalee_schema: 1\nsession_id: [\n---\n# Broken\n', 'utf8');
    seedTopic('T-A-next');
    await seedMarker('S-successor', 'T-A-next', started);
    await updateHotMemory(vaultDir, null, 'T-A-next', '', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const hotPath = path.join(vaultDir, '.palee', 'hot.md');
    const markerBefore = fs.readFileSync(markerPath, 'utf8');
    const hotBefore = fs.readFileSync(hotPath, 'utf8');
    const before = sessionsSnapshot();
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));
    const errors = t.mock.method(console, 'error', () => {});

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, 5, 'incomplete history blocks fuzzy selection');
      assert.match(String(errors.mock.calls[0]?.arguments[0]), /Unreadable session note S-scan-broken/);
      assert.deepStrictEqual(sessionsSnapshot(), before);
      assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), markerBefore);
      assert.strictEqual(fs.readFileSync(hotPath, 'utf8'), hotBefore);
    } finally {
      fs.rmSync(path.join(vaultDir, 'T-A-next.md'), { force: true });
      seedTopic('T-A');
    }
  });

  test('a parseable non-completion is skipped, so a fuzzy end still proceeds', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, 'S-open.md'),
      '---\npalee_schema: 1\nsession_id: S-open\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n',
      'utf8'
    );
    seedTopic('T-A-next');
    await seedMarker('S-successor-live', 'T-A-next', started);
    await updateHotMemory(vaultDir, null, 'T-A-next', '', started);
    fs.unlinkSync(path.join(vaultDir, 'T-A.md'));

    try {
      await sessionCommand('end', { topic: 'T-A' });
      assert.strictEqual(process.exitCode, undefined, 'a valid non-completion is not evidence of missing history');
      const notes = loadSessions(vaultDir).filter(note => !note.isDraft);
      assert.ok(notes.some(note => note.frontmatter?.session_id === 'S-successor-live'));
      assert.strictEqual(readActiveSession(vaultDir), null);
    } finally {
      fs.rmSync(path.join(vaultDir, 'T-A-next.md'), { force: true });
      seedTopic('T-A');
    }
  });

  test('a valid direct link acknowledges despite an unrelated malformed session', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedCompleted('S-direct-ok', 'T-A', started, 'Completed learning session for T-A.');
    await seedMarker('S-other-live', 'T-B', started);
    await updateHotMemory(vaultDir, 'S-direct-ok', 'T-B', '', started);
    const brokenPath = path.join(vaultDir, '.palee', 'sessions', 'S-unrelated-broken.md');
    fs.writeFileSync(brokenPath, '---\npalee_schema: 1\nsession_id: [\n---\n# Broken\n', 'utf8');
    const brokenBytes = fs.readFileSync(brokenPath, 'utf8');

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, undefined, 'the direct candidate is captured before the fallible scan');
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-direct-ok/);
    assert.strictEqual(fs.readFileSync(brokenPath, 'utf8'), brokenBytes, 'the unrelated note is never rewritten');
    assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-other-live', 'the unrelated live marker survives');
  });

  test('unreadable hot memory with retained evidence refuses at the write boundary', async (t) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const draftPath = path.join(sessionsDir, 'DRAFT-S-hot00001.md');
    fs.writeFileSync(
      draftPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-hot00001\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nRetained notes\n',
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draftPath, 'utf8'));
    await seedCompleted(
      'S-retained-hot',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-hot00001.md', fingerprint)}`
    );
    await seedMarker('S-other-owner', 'T-B', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const markerBefore = fs.readFileSync(markerPath, 'utf8');
    const before = sessionsSnapshot();
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
      if (String(file).endsWith(`${path.sep}hot.md`)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return read(file, encoding);
    });

    await sessionCommand('end', { topic: 'T-A' });

    assert.strictEqual(process.exitCode, 5, 'the rebuild cannot prove a hot.md it cannot read');
    assert.deepStrictEqual(sessionsSnapshot(), before, 'the retained revision and note keep their bytes');
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), markerBefore, 'the unrelated marker survives the refusal');
  });

  for (const markerPresent of [false, true]) {
    test('a start refuses to publish after a session-state takeover, marker=' + markerPresent, async (t) => {
      const started = new Date(Date.now() - 60_000).toISOString();
      if (markerPresent) await seedMarker('S-before-takeover', 'T-A', started);
      const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
      const hotPath = path.join(vaultDir, '.palee', 'hot.md');
      const stateTarget = path.join(vaultDir, '.palee', 'session-state');
      const stateLockPath = new Lock(vaultDir, stateTarget).lockPath;
      const bLock = new Lock(vaultDir, stateTarget);
      const bStarted = new Date().toISOString();
      const bHot = `---\npalee_schema: 1\nmemory_id: H-B\nlast_session: null\nactive_topic: T-B\nstarted_at: "${bStarted}"\nupdated_at: 2026-12-14\n---\n# Active\n\nB notes\n`;
      const bMarker = `---\npalee_schema: 1\nsession_id: S-takeover-b\ntopic_id: T-B\nstarted_at: "${bStarted}"\nupdated_at: 2026-12-14\n---\n# Active Session\n`;
      let takeover = false;
      const originalRename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from: string, to: string) => {
        originalRename(from, to);
        // Pause A after its hot.md rename — the window between its projection
        // and marker publication — and let B take over the session-state claim.
        if (!takeover && String(to).endsWith('hot.md')) {
          takeover = true;
          staleSessionStateRecord(stateLockPath);
          bLock.acquireSync();
          fs.writeFileSync(hotPath, bHot);
          fs.writeFileSync(markerPath, bMarker);
        }
      });

      await sessionCommand('start', { topic: 'T-A' });

      assert.ok(takeover, 'fixture setup: the takeover ran in the publication window');
      assert.strictEqual(process.exitCode, 4, 'a lost state claim is a conflict, never a success');
      try {
        assert.ok(bLock.isHeldSync(), "B's session-state claim is still valid");
        assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), bMarker, "A never overwrites B's marker");
        assert.strictEqual(fs.readFileSync(hotPath, 'utf8'), bHot, "A never rewrites B's projection");
      } finally {
        bLock.release();
      }
      // A's failure left no marker A believes it owns: topic-less recovery must
      // select B, the session that actually holds the state.
      process.exitCode = undefined;
      await sessionCommand('end', {});
      assert.strictEqual(process.exitCode, undefined);
      const notes = loadSessions(vaultDir).filter(note => !note.isDraft);
      assert.ok(
        notes.some(note => note.frontmatter?.session_id === 'S-takeover-b' && note.frontmatter?.topic_id === 'T-B'),
        'recovery ends B, not a phantom A'
      );
    });
  }

  test('a lost session-state claim alone refuses marker publication', async (t) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-claim-holder', 'T-A', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const markerBefore = fs.readFileSync(markerPath, 'utf8');
    const stateTarget = path.join(vaultDir, '.palee', 'session-state');
    const stateLockPath = new Lock(vaultDir, stateTarget).lockPath;
    const bLock = new Lock(vaultDir, stateTarget);
    let takeover = false;
    const originalRename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      originalRename(from, to);
      if (!takeover && String(to).endsWith('hot.md')) {
        takeover = true;
        // The claim moves to B, but B publishes nothing: only ownership is lost.
        staleSessionStateRecord(stateLockPath);
        bLock.acquireSync();
      }
    });

    await sessionCommand('start', { topic: 'T-A' });

    assert.ok(takeover);
    assert.strictEqual(process.exitCode, 4, 'the on-disk ownership check catches a lagging heartbeat');
    try {
      assert.ok(bLock.isHeldSync(), "B's claim is valid while A resumes");
      assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), markerBefore, 'the old marker is not republished');
    } finally {
      bLock.release();
    }
  });

  test('a spent-ID retry preserves a concurrent edit to the same marker ID', async (t) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-spent', 'T-A', started);
    await updateHotMemory(vaultDir, null, 'T-A', 'Notes', started);
    const marker = path.join(vaultDir, '.palee', 'active-session.md');
    const edited = fs.readFileSync(marker, 'utf8') + 'Concurrent edit\n';
    const note = path.join(vaultDir, '.palee', 'sessions', 'S-spent.md');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    const read = fs.readFileSync;
    let probes = 0;
    t.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
      if (file === note && ++probes === 3) {
        // The first marker write has passed OCC and entered its completion guard.
        fs.writeFileSync(note, '---\npalee_schema: 1\nsession_id: S-spent\ntopic_id: T-A\nstatus: completed\n---\n');
      }
      return read(file, encoding);
    });
    const rename = fs.renameSync;
    let hotWrites = 0;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      rename(from, to);
      // The second projection write proves we entered the fresh-ID retry.
      if (to === path.join(vaultDir, '.palee', 'hot.md') && ++hotWrites === 2) fs.writeFileSync(marker, edited);
    });

    await sessionCommand('start', { topic: 'T-A' });

    assert.strictEqual(hotWrites, 2);
    assert.strictEqual(process.exitCode, 4);
    assert.strictEqual(fs.readFileSync(marker, 'utf8'), edited);
  });

  test('marker replacement alone conflicts instead of overwriting the new owner', async (t) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await seedMarker('S-old-owner', 'T-A', started);
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const newStarted = new Date().toISOString();
    const newMarker = `---\npalee_schema: 1\nsession_id: S-new-owner\ntopic_id: T-B\nstarted_at: "${newStarted}"\nupdated_at: 2026-12-14\n---\n# Active Session\n`;
    let replaced = false;
    const originalRename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      originalRename(from, to);
      if (!replaced && String(to).endsWith('hot.md')) {
        replaced = true;
        // A writer that never touched this run's coordination claim still owns
        // the marker: the captured expectation, not a fresh read, must refuse.
        fs.writeFileSync(markerPath, newMarker);
      }
    });

    await sessionCommand('start', { topic: 'T-A' });

    assert.ok(replaced);
    assert.strictEqual(process.exitCode, 4);
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), newMarker, 'the replacement marker survives');
  });

  test('a corrupt-hot repair refuses to delete the new owner after a takeover', async (t) => {
    const markerPath = path.join(vaultDir, '.palee', 'active-session.md');
    const hotPath = path.join(vaultDir, '.palee', 'hot.md');
    fs.mkdirSync(path.dirname(hotPath), { recursive: true });
    fs.writeFileSync(hotPath, '---\nmemory_id: [\n---\n# Corrupt\n', 'utf8');
    const stateTarget = path.join(vaultDir, '.palee', 'session-state');
    const stateLockPath = new Lock(vaultDir, stateTarget).lockPath;
    const bLock = new Lock(vaultDir, stateTarget);
    const bStarted = new Date().toISOString();
    const bHot = `---\npalee_schema: 1\nmemory_id: H-B\nlast_session: null\nactive_topic: T-B\nstarted_at: "${bStarted}"\nupdated_at: 2026-12-14\n---\n# Active\n\nB notes\n`;
    const bMarker = `---\npalee_schema: 1\nsession_id: S-reset-b\ntopic_id: T-B\nstarted_at: "${bStarted}"\nupdated_at: 2026-12-14\n---\n# Active Session\n`;
    let takeover = false;
    // The first probe is start's `hotExisted`; the second is resetHotMemory's
    // pre-unlink check. The takeover lands exactly between decision and delete.
    let hotProbes = 0;
    const originalExists = fs.existsSync;
    t.mock.method(fs, 'existsSync', (file: string) => {
      if (!takeover && String(file) === hotPath) {
        hotProbes += 1;
        if (hotProbes === 2) {
          takeover = true;
          staleSessionStateRecord(stateLockPath);
          bLock.acquireSync();
          fs.writeFileSync(hotPath, bHot);
          fs.writeFileSync(markerPath, bMarker);
        }
      }
      return originalExists(file);
    });

    await sessionCommand('start', { topic: 'T-A' });

    assert.ok(takeover, 'fixture setup: the takeover ran at the reset boundary');
    assert.strictEqual(process.exitCode, 4, 'the reset is refused after its claim is lost');
    try {
      assert.ok(bLock.isHeldSync(), "B's claim is valid while A resumes");
      assert.strictEqual(fs.readFileSync(hotPath, 'utf8'), bHot, "A never deletes B's projection");
      assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), bMarker, "A never overwrites B's marker");
    } finally {
      bLock.release();
    }
  });

  test('a denied checkpoint read still finds a newer retained completion', async () => {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const deniedPath = path.join(sessionsDir, 'DRAFT-S-denied01.md');
    fs.writeFileSync(
      deniedPath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-denied01\ntopic_id: T-A\nstarted_at: "2026-01-01T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nDenied revision\n',
      'utf8'
    );
    const deniedFingerprint = computeFingerprint(fs.readFileSync(deniedPath, 'utf8'));
    const readablePath = path.join(sessionsDir, 'DRAFT-S-readable1.md');
    fs.writeFileSync(
      readablePath,
      '---\npalee_schema: 1\nsession_id: DRAFT-S-readable1\ntopic_id: T-A\nstarted_at: "2026-01-02T00:00:00.000Z"\nstatus: draft\n---\n# Draft\n\nReadable revision\n',
      'utf8'
    );
    const readableFingerprint = computeFingerprint(fs.readFileSync(readablePath, 'utf8'));
    await seedCompleted(
      'S-20260101T000000-aaaaaaaa',
      'T-A',
      '2026-01-01T00:00:00.000Z',
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-denied01.md', deniedFingerprint)}`
    );
    await seedCompleted(
      'S-20260102T000000-bbbbbbbb',
      'T-A',
      '2026-01-02T00:00:00.000Z',
      `Completed learning session for T-A.\nDuration: 1 min.\n${formatCheckpointMarker('DRAFT-S-readable1.md', readableFingerprint)}`
    );
    // A newer save for another topic moves last_session off both completions.
    await seedCompleted('S-20260103T000000-cccccccc', 'T-B', '2026-01-03T00:00:00.000Z', 'Completed learning session for T-B.');
    await seedMarker('S-20260104T000000-dddddddd', 'T-B', '2026-01-04T00:00:00.000Z');
    await updateHotMemory(vaultDir, 'S-20260103T000000-cccccccc', 'T-B', 'Notes', '2026-01-04T00:00:00.000Z');

    const originalRead = fs.readFileSync;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('DRAFT-S-denied01.md')) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    try {
      await sessionCommand('end', { topic: 'T-A' });
    } finally {
      fs.readFileSync = originalRead;
    }

    assert.strictEqual(process.exitCode, undefined, 'the valid completion is acknowledged');
    assert.match(capturedLogs.join('\n'), /Session already recorded: S-20260102T000000-bbbbbbbb/);
    assert.strictEqual(fs.existsSync(readablePath), true, 'the recorded checkpoint stays for Save recovery');
  });

  test('a completed record blocks a substring retry from ending another live topic', async () => {
    fs.rmSync(path.join(vaultDir, 'T-A.md'));
    seedTopic('T-A-next');
    const started = new Date(Date.now() - 60000).toISOString();
    await seedCompleted('S-20260101T000000-aaaaaaaa', 'T-A', started, 'Completed learning session for T-A.');
    await seedCompleted('S-20260105T000000-bbbbbbbb', 'T-B', started, 'Completed learning session for T-B.');
    await updateHotMemory(vaultDir, 'S-20260105T000000-bbbbbbbb', null, '', started);
    await seedMarker('S-live', 'T-A-next', started);
    const before = sessionsSnapshot();
    await sessionCommand('end', { topic: 'T-A' });
    const exit = process.exitCode;
    const after = sessionsSnapshot();
    const marker = readActiveSession(vaultDir)?.session_id;
    seedTopic('T-A');
    fs.rmSync(path.join(vaultDir, 'T-A-next.md'), { force: true });
    assert.strictEqual(exit, 2, 'the deleted topic history blocks the substring match');
    assert.deepStrictEqual(after, before, 'no live topic is ended');
    assert.strictEqual(marker, 'S-live');
  });

  test('a containment refusal on a retained checkpoint leaves the projections untouched', async () => {
    const started = new Date().toISOString();
    await seedCompleted('S-boundary', 'T-A', started, formatCheckpointMarker('DRAFT-S-link.md', 'a'.repeat(64)));
    const link = path.join(vaultDir, '.palee', 'sessions', 'DRAFT-S-link.md');
    const outside = fs.mkdtempSync(path.join(tempDir, 'outside-'));
    fs.symlinkSync(outside, link, 'junction');
    await seedMarker('S-boundary', 'T-A', started);
    await updateHotMemory(vaultDir, 'S-boundary', 'T-A', 'Live notes', started);
    const hotPath = path.join(vaultDir, '.palee', 'hot.md');
    const indexPath = path.join(vaultDir, '.palee', 'index.md');
    const snapshot = (p: string): string | null => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
    const hotBefore = snapshot(hotPath);
    const indexBefore = snapshot(indexPath);
    await sessionCommand('end', { session: 'S-boundary' });
    assert.strictEqual(process.exitCode, 3);
    assert.strictEqual(snapshot(hotPath), hotBefore, 'hot.md is not rewritten before the refusal');
    assert.strictEqual(snapshot(indexPath), indexBefore, 'index.md is not rewritten before the refusal');
    assert.strictEqual(readActiveSession(vaultDir)?.session_id, 'S-boundary');
  });

  test('a topic retry acknowledges the interrupted end rather than a Save of the same revision', async () => {
    const dir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const started = '2026-01-01T00:00:00.000Z';
    const bytes = `---\npalee_schema: 1\nsession_id: DRAFT-S-locked01\ntopic_id: T-A\nstarted_at: "${started}"\nstatus: draft\n---\n# Draft Session: DRAFT-S-locked01\n\nMy notes\n`;
    fs.writeFileSync(path.join(dir, 'DRAFT-S-locked01.md'), bytes, 'utf8');
    const marker = formatCheckpointMarker('DRAFT-S-locked01.md', computeFingerprint(bytes));
    await seedCompleted(
      'S-20260101T000000-aaaaaaaa',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${marker}`
    );
    await seedCompleted(
      'S-20260102T000000-bbbbbbbb',
      'T-A',
      started,
      `# Draft Session: DRAFT-S-locked01\n\nMy notes\n\n${marker}`
    );
    await sessionCommand('end', { topic: 'T-A', json: true });
    const result = JSON.parse(capturedLogs.join('')) as { session_id: string };
    assert.strictEqual(result.session_id, 'S-20260101T000000-aaaaaaaa', 'the interrupted end is acknowledged, not the Save');
  });

  test('a markerless legacy owner still ends even with unretained history', async () => {
    fs.rmSync(path.join(vaultDir, 'T-A.md'));
    const started = new Date(Date.now() - 60000).toISOString();
    await seedCompleted('S-20260101T000000-aaaaaaaa', 'T-A', started, 'Completed learning session for T-A.');
    await seedCompleted('S-20260105T000000-bbbbbbbb', 'T-B', started, 'Completed learning session for T-B.');
    await updateHotMemory(vaultDir, 'S-20260105T000000-bbbbbbbb', 'T-A', 'Live notes', started);
    await sessionCommand('end', { topic: 'T-A' });
    const exit = process.exitCode;
    const completed = loadSessions(vaultDir).filter((note) => !note.isDraft).length;
    seedTopic('T-A');
    assert.strictEqual(exit, undefined, 'the matching markerless legacy owner is ended, not refused');
    assert.strictEqual(completed, 3, 'a fresh completion is recorded for the legacy owner');
  });

  test('a Save is not preferred when an end records the same retained revision beside another', async () => {
    const dir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const started = '2026-01-01T00:00:00.000Z';
    const bytesA = `---\npalee_schema: 1\nsession_id: DRAFT-S-aaaa1111\ntopic_id: T-A\nstarted_at: "${started}"\nstatus: draft\n---\n# Draft Session: DRAFT-S-aaaa1111\n\nFirst notes\n`;
    const bytesB = `---\npalee_schema: 1\nsession_id: DRAFT-S-bbbb2222\ntopic_id: T-A\nstarted_at: "${started}"\nstatus: draft\n---\n# Draft Session: DRAFT-S-bbbb2222\n\nSecond notes\n`;
    fs.writeFileSync(path.join(dir, 'DRAFT-S-aaaa1111.md'), bytesA, 'utf8');
    fs.writeFileSync(path.join(dir, 'DRAFT-S-bbbb2222.md'), bytesB, 'utf8');
    const markerA = formatCheckpointMarker('DRAFT-S-aaaa1111.md', computeFingerprint(bytesA));
    const markerB = formatCheckpointMarker('DRAFT-S-bbbb2222.md', computeFingerprint(bytesB));
    await seedCompleted(
      'S-20260101T000000-aaaaaaaa',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${markerA}\n${markerB}`
    );
    await seedCompleted(
      'S-20260102T000000-bbbbbbbb',
      'T-A',
      started,
      `# Draft Session: DRAFT-S-bbbb2222\n\nSecond notes\n\n${markerB}`
    );
    await sessionCommand('end', { topic: 'T-A', json: true });
    const result = JSON.parse(capturedLogs.join('')) as { session_id: string };
    assert.strictEqual(result.session_id, 'S-20260101T000000-aaaaaaaa', 'the end sharing checkpoint B is acknowledged');
  });

  test('a completion with a long blank run is classified without pathological backtracking', async () => {
    const dir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const started = '2026-01-01T00:00:00.000Z';
    const bytes = `---\npalee_schema: 1\nsession_id: DRAFT-S-blank001\ntopic_id: T-A\nstarted_at: "${started}"\nstatus: draft\n---\n# Draft Session: DRAFT-S-blank001\n\nNotes\n`;
    fs.writeFileSync(path.join(dir, 'DRAFT-S-blank001.md'), bytes, 'utf8');
    const marker = formatCheckpointMarker('DRAFT-S-blank001.md', computeFingerprint(bytes));
    const raw = [
      '---',
      'palee_schema: 1',
      'session_id: S-20260101T000000-cccccccc',
      'topic_id: T-A',
      `started_at: "${started}"`,
      `ended_at: "${started}"`,
      'status: completed',
      '---',
      '# Session: S-20260101T000000-cccccccc',
      ...Array<string>(200).fill(''),
      'Completed learning session for T-A.',
      marker,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'S-20260101T000000-cccccccc.md'), raw, 'utf8');
    await sessionCommand('end', { topic: 'T-A', json: true });
    const result = JSON.parse(capturedLogs.join('')) as { session_id: string };
    assert.strictEqual(result.session_id, 'S-20260101T000000-cccccccc');
  });

  test('a later unreadable checkpoint keeps an earlier proven revision', async () => {
    const dir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const started = '2026-01-01T00:00:00.000Z';
    const bytesA = `---\npalee_schema: 1\nsession_id: DRAFT-S-keep0001\ntopic_id: T-A\nstarted_at: "${started}"\nstatus: draft\n---\n# Draft Session: DRAFT-S-keep0001\n\nFirst notes\n`;
    const bytesB = `---\npalee_schema: 1\nsession_id: DRAFT-S-late0002\ntopic_id: T-A\nstarted_at: "${started}"\nstatus: draft\n---\n# Draft Session: DRAFT-S-late0002\n\nSecond notes\n`;
    fs.writeFileSync(path.join(dir, 'DRAFT-S-keep0001.md'), bytesA, 'utf8');
    fs.writeFileSync(path.join(dir, 'DRAFT-S-late0002.md'), bytesB, 'utf8');
    const markerA = formatCheckpointMarker('DRAFT-S-keep0001.md', computeFingerprint(bytesA));
    const markerB = formatCheckpointMarker('DRAFT-S-late0002.md', computeFingerprint(bytesB));
    await seedCompleted(
      'S-20260101T000000-dddddddd',
      'T-A',
      started,
      `Completed learning session for T-A.\nDuration: 1 min.\n${markerA}\n${markerB}`
    );
    const originalRead = fs.readFileSync;
    fs.readFileSync = ((filePath: any, options?: any) => {
      if (String(filePath).endsWith('DRAFT-S-late0002.md')) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return originalRead(filePath, options);
    }) as typeof fs.readFileSync;
    try {
      await sessionCommand('end', { topic: 'T-A', json: true });
    } finally {
      fs.readFileSync = originalRead;
    }
    const result = JSON.parse(capturedLogs.join('')) as { session_id: string; warnings: string[] };
    assert.strictEqual(process.exitCode, undefined, 'the proven revision still authorizes acknowledgement');
    assert.strictEqual(result.session_id, 'S-20260101T000000-dddddddd');
    assert.ok(result.warnings.join(' ').includes('DRAFT-S-late0002.md'), 'the unread checkpoint is still reported');
  });

});
