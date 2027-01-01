/**
 * PALEE Hot Memory, Session Index and Active-Session Marker
 *
 * @remarks
 * The working-state half of the memory subsystem — everything that lives at
 * the top of `.palee/` rather than inside `.palee/sessions/`:
 *
 * - **Working Memory**: `.palee/hot.md` (capped at 250 words of recent active
 *   context), read tolerantly and rebuilt by {@link rebuildHotAndIndex}.
 * - **Session Index**: `.palee/index.md` listing chronological study sessions.
 * - **Active-Session Marker**: `.palee/active-session.md`, the canonical
 *   in-progress session state — owned here because {@link rebuildHotAndIndex}
 *   is the reader that reconciles it with the derived views, and owning it
 *   here keeps `sessions.ts` (the canonical-note writer) free of any
 *   hot/index import.
 *
 * Extracted from `src/storage/memory.ts` by the P3-14 phase split (#565);
 * `memory.ts` re-exports this module's surface unchanged. The canonical
 * session notes and the draft checkpoints live in `./sessions` and
 * `./drafts`; the shared `.palee` tree guards live in `./palee-dirs`.
 */

import fs from 'fs';
import path from 'path';
import { parseFrontmatter, updateFrontmatter, computeFingerprint } from './frontmatter';
import { atomicWrite, isConflictError } from './atomic-write';
import { assertContainedInVault } from './containment';
import { Lock } from './lock';
import { getPaleeDir, getSessionsDir } from './palee-dirs';
import { SUPPORTED_SCHEMA_VERSION } from '../engine/topic-id';
import { formatLocalDateOnly } from '../calendar-day';
import { SessionRecord } from '../types/session';
import { HotMemoryData, ActiveSessionData } from '../types/memory';
import { NodeError } from '../types/errors';

/**
 * Maximum number of words retained in the active working memory (`hot.md`) summary body.
 *
 * @remarks Reserved for valid-hot-memory validation rule (#43) enforcing word count against the 250-word cap.
 */
export const MAX_HOT_WORDS = 250;
/** Hard UTF-8 byte ceiling for the derived `hot.md` body, independent of word count. */
export const MAX_HOT_BYTES = 8 * 1024;

/** Extracts the session ID stem from a session filename or path. */
const sessionStem = (p: string): string => path.basename(p, '.md');

/**
 * Read outcome for `.palee/hot.md`, distinguishing why frontmatter is unavailable.
 *
 * @remarks
 * - `ok`: parsed frontmatter carries the supported schema version (`palee_schema: 1`).
 * - `schema-invalid`: parsed frontmatter lacks `palee_schema` or carries an unsupported
 *   version (tolerant fields still exposed).
 * - `no-frontmatter`: no parsable frontmatter block (absent or empty fences).
 * - `corrupt`: frontmatter delimiters present but YAML failed to parse.
 * - `missing`: file does not exist (`ENOENT`).
 */
export type HotMemoryReadState =
  | 'ok'
  | 'missing'
  | 'no-frontmatter'
  | 'corrupt'
  | 'schema-invalid';

/**
 * Tolerant read result for `.palee/hot.md`.
 *
 * @remarks
 * Fields are best-effort partial views for legacy/foreign files; callers apply
 * their own session policy. Unknown keys are ignored, never rejected.
 */
export interface HotMemoryRead {
  state: HotMemoryReadState;
  frontmatter: Partial<HotMemoryData> | null;
  body: string;
  /** OCC expectation formed from the same bytes this read parsed */
  expectation?: HotMemoryWriteExpectation;
}

/**
 * Reads and classifies `.palee/hot.md` without applying any session policy.
 *
 * @param vaultPath - Vault root path
 * @returns Tolerant read result with classification state, partial frontmatter, and body
 * @remarks
 * `ENOENT` maps to `missing`; other filesystem errors are thrown so existing
 * callers keep deciding whether to swallow them. Parser errors map to `corrupt`.
 * Does not rebuild files, mutate state, or print output.
 * @example
 * ```typescript
 * const read = readHotMemory('/vault');
 * if (read.state === 'ok') console.log(read.frontmatter?.active_topic);
 * ```
 */
export function readHotMemory(vaultPath: string): HotMemoryRead {
  // Direct path join: a read must never create the .palee directory (no getPaleeDir here)
  const hotPath = path.join(vaultPath, '.palee', 'hot.md');
  let content: string;
  try {
    content = fs.readFileSync(hotPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing', frontmatter: null, body: '', expectation: { fingerprint: null, expectExists: false } };
    }
    throw err;
  }

  const expectation = { fingerprint: computeFingerprint(content), expectExists: true };
  const { frontmatter, body, error } = parseFrontmatter(content);
  if (error) {
    return { state: 'corrupt', frontmatter: null, body, expectation };
  }
  if (!frontmatter) {
    return { state: 'no-frontmatter', frontmatter: null, body, expectation };
  }
  if (frontmatter.palee_schema !== SUPPORTED_SCHEMA_VERSION) {
    return { state: 'schema-invalid', frontmatter: frontmatter as Partial<HotMemoryData>, body, expectation };
  }
  return { state: 'ok', frontmatter: frontmatter as Partial<HotMemoryData>, body, expectation };
}

/**
 * Resolves the active topic from a hot-memory read.
 *
 * @param read - Result of {@link readHotMemory}
 * @returns Trimmed active topic ID, or null when absent, blank, `(none)`, or unparsable
 * @example
 * ```typescript
 * const topic = resolveActiveTopic(readHotMemory('/vault'));
 * ```
 */
export function resolveActiveTopic(read: HotMemoryRead): string | null {
  const fm = read.frontmatter;
  if (fm && typeof fm.active_topic === 'string') {
    const active = fm.active_topic.trim();
    if (active.length > 0 && active.toLowerCase() !== '(none)') {
      return active;
    }
  }
  return null;
}

/**
 * Truncates text to a maximum word count, appending an ellipsis if trimmed.
 *
 * @param text - Input string to truncate
 * @param maxWords - Upper bound on word count (e.g. 250)
 * @returns Truncated string with trailing `...` if truncated
 * @remarks Splits text on whitespace and joins up to maxWords words.
 * Reserved for valid-hot-memory validation rule (#43) enforcing word count against the 250-word cap.
 * @example
 * ```typescript
 * const truncated = truncateWords('One two three four', 2); // "One two..."
 * ```
 */
export function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  const wordLimited = words.length <= maxWords ? text.trim() : words.slice(0, maxWords).join(' ') + '...';
  if (Buffer.byteLength(wordLimited, 'utf8') <= MAX_HOT_BYTES) return wordLimited;
  // Word count alone does not bound bytes: one pasted token can be megabytes.
  const budget = MAX_HOT_BYTES - 3; // reserve room for the ellipsis
  let bytes = 0;
  let end = 0;
  for (const ch of wordLimited) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > budget) break;
    bytes += size;
    end += ch.length;
  }
  return wordLimited.slice(0, end) + '...';
}

/**
 * Counts whitespace-delimited words in a string.
 *
 * @param text - Input text
 * @returns Number of words
 * @remarks Returns 0 for empty or whitespace-only input strings.
 * Reserved for valid-hot-memory validation rule (#43) enforcing word count against the 250-word cap.
 * @example
 * ```typescript
 * const count = countWords('Study notes for machine learning'); // 5
 * ```
 */
export function countWords(text: string): number {
  if (!text.trim()) return 0;
  return text.trim().split(/\s+/).length;
}

/**
 * Formats a Date object into a local-time date string (`YYYY-MM-DD`).
 *
 * @param date - Date to format
 * @returns Date string formatted as `YYYY-MM-DD` in local timezone
 * @remarks
 * The implementation is `formatLocalDateOnly` from the shared calendar-day
 * leaf module (WS4-012). This name stays exported for the storage barrel and
 * existing deep importers; it is an alias, not a second formatter.
 * @example
 * ```typescript
 * const formatted = formatDateOnly(new Date('2026-08-30T10:00:00Z')); // "2026-08-30" (in UTC+0)
 * ```
 */
export const formatDateOnly = formatLocalDateOnly;

/**
 * A `hot.md` snapshot captured before a write decision, so the ownership check
 * and the write it authorizes share one version of the file.
 *
 * @remarks
 * `updateHotMemory` normally reads the target itself to form the OCC expectation.
 * A caller that must decide *what* to write from another fact (the marker's
 * owner) has to capture this first: otherwise a concurrent writer can land
 * between the decision and the fingerprint read, and the OCC check then validates
 * the write against the writer's version instead of the version the decision saw.
 */
export interface HotMemoryWriteExpectation {
  /** Fingerprint of the `hot.md` the decision was made against, or `null` when absent */
  fingerprint: string | null;
  /** Whether that snapshot found `hot.md` on disk */
  expectExists: boolean;
}

/**
 * Captures the `hot.md` OCC expectation before a write decision.
 *
 * @param vaultPath - Vault root path
 * @returns The fingerprint and existence state a paired `updateHotMemory` must use
 */
export function captureHotMemoryExpectation(vaultPath: string): HotMemoryWriteExpectation {
  const hotPath = path.join(getPaleeDir(vaultPath), 'hot.md');
  try {
    return { fingerprint: computeFingerprint(fs.readFileSync(hotPath, 'utf8')), expectExists: true };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { fingerprint: null, expectExists: false };
    }
    throw err;
  }
}

/**
 * Writes or updates the active working memory file (`.palee/hot.md`).
 *
 * @remarks
 * Summary body is capped at 250 words and frontmatter tracks `last_session`, `active_topic`, `started_at`, and `updated_at`.
 *
 * @param vaultPath - Vault root path
 * @param lastSessionId - ID of latest completed session or null
 * @param activeTopicId - ID of currently active topic or null
 * @param summaryBody - Notes text to distill into hot memory
 * @param startedAt - ISO timestamp when the active topic session started or null
 * @param expectation - A snapshot captured before the write decision; omitted reads
 *   the target now, which is correct only when no prior decision depends on it
 * @param onCommitted - Receives the expectation for the exact bytes this write committed
 * @param beforeCommit - Re-tested inside the target lock before and immediately
 *   before the rename; a coordination-lock owner uses it to refuse a write after
 *   a stale takeover, which the hot file's own fingerprint cannot express
 * @returns Absolute path to `hot.md`
 * @example
 * ```typescript
 * const hotPath = await updateHotMemory('/vault', 'S-1', 'topic-1', 'Active study notes', '2026-08-30T10:00:00Z');
 * ```
 */
export async function updateHotMemory(
  vaultPath: string,
  lastSessionId: string | null,
  activeTopicId: string | null,
  summaryBody: string,
  startedAt: string | null = null,
  expectation?: HotMemoryWriteExpectation,
  onCommitted?: (expectation: HotMemoryWriteExpectation) => void,
  beforeCommit?: () => void
): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const hotPath = path.join(paleeDir, 'hot.md');

  const truncatedBody = truncateWords(summaryBody, MAX_HOT_WORDS);

  const hotData: HotMemoryData = {
    palee_schema: SUPPORTED_SCHEMA_VERSION,
    memory_id: 'H-active',
    last_session: lastSessionId,
    active_topic: activeTopicId,
    started_at: startedAt,
    updated_at: formatDateOnly(new Date()),
  };

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: hotData.palee_schema,
    memory_id: hotData.memory_id,
    last_session: hotData.last_session,
    active_topic: hotData.active_topic,
    started_at: hotData.started_at,
    updated_at: hotData.updated_at,
  };

  const content = updateFrontmatter(truncatedBody, frontmatterObj);
  let expectedFingerprint: string | null = null;
  // Absence is an expectation the write carries, not a null fingerprint — a null
  // fingerprint disabled `atomicWrite`'s OCC block entirely, so two concurrent
  // `session start` invocations each expecting no `hot.md` let the loser silently
  // overwrite the winner's just-created file (#327).
  let expectExists = true;
  if (expectation !== undefined) {
    // A caller that decided what to write from an earlier read owns that
    // snapshot: any write between the decision and here must make this OCC check
    // fail, not validate the write against the newer bytes.
    expectedFingerprint = expectation.fingerprint;
    expectExists = expectation.expectExists;
  } else {
    try {
      expectedFingerprint = computeFingerprint(fs.readFileSync(hotPath, 'utf8'));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        expectExists = false;
      } else {
        throw err;
      }
    }
  }

  await atomicWrite(
    vaultPath,
    hotPath,
    content,
    expectedFingerprint,
    beforeCommit === undefined ? { expectExists } : { expectExists, beforeCommit }
  );
  // The exact bytes this write committed, regardless of any later writer: a
  // caller repairing this projection must bind its next write to this version,
  // not to whatever a re-read happens to see.
  onCommitted?.({ fingerprint: computeFingerprint(content), expectExists: true });
  return hotPath;
}

/**
 * The marker bytes a publication decision was made against.
 *
 * @remarks
 * A `session start` decides whether to continue, replace or mint from the marker
 * it read under the session-state lock. Passing this expectation to
 * {@link writeActiveSession} binds the publication to that exact version: a
 * takeover that publishes another marker in between conflicts instead of being
 * overwritten, even though the writer re-reading the marker now would see a
 * fingerprint it could satisfy. `expectExists: false` is the create-only claim
 * for a marker that was absent when the decision was made.
 */
export interface ActiveSessionWriteExpectation {
  /** Fingerprint of the marker the decision read, or `null` when it was absent */
  fingerprint: string | null;
  /** Whether that read found `active-session.md` on disk */
  expectExists: boolean;
}

/** One marker read plus the write expectation formed from the same bytes. */
export interface ActiveSessionSnapshot {
  /** Parsed marker, or `null` when absent/schema-incompatible */
  session: ActiveSessionData | null;
  /** OCC expectation for a write authorized by this snapshot */
  expectation: ActiveSessionWriteExpectation;
}

/** Extracts the accepted marker fields from already-read bytes. */
function activeSessionFromContent(content: string): ActiveSessionData | null {
  const { frontmatter } = parseFrontmatter(content);
  if (!frontmatter || frontmatter.palee_schema !== SUPPORTED_SCHEMA_VERSION) return null;
  if (
    typeof frontmatter.session_id !== 'string' ||
    typeof frontmatter.topic_id !== 'string' ||
    typeof frontmatter.started_at !== 'string'
  ) return null;
  return {
    palee_schema: SUPPORTED_SCHEMA_VERSION,
    session_id: frontmatter.session_id,
    topic_id: frontmatter.topic_id,
    started_at: frontmatter.started_at,
    updated_at: typeof frontmatter.updated_at === 'string' ? frontmatter.updated_at : '',
  };
}

/** Reads the canonical in-progress session marker, or null when no session is active. */
export function readActiveSession(vaultPath: string): ActiveSessionData | null {
  const statePath = path.resolve(vaultPath, '.palee', 'active-session.md');
  try {
    // Guard the read itself: a linked marker would otherwise be opened and its
    // topic/start time could steer a checkpoint written inside the vault.
    assertContainedInVault(vaultPath, statePath);
    return activeSessionFromContent(fs.readFileSync(statePath, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Reads the marker and captures its write expectation from the same bytes.
 *
 * @param vaultPath - Vault root path
 * @returns The parsed marker (or `null`) and the expectation a paired
 *   {@link writeActiveSession} must carry
 * @remarks
 * `readActiveSession` + a later fingerprint read is two snapshots: a takeover can
 * land between them, and the write then validates against the usurper's bytes.
 * This form is the ownership decision and its permission in one read.
 */
export function captureActiveSessionState(vaultPath: string): ActiveSessionSnapshot {
  const statePath = path.resolve(vaultPath, '.palee', 'active-session.md');
  let content: string;
  try {
    assertContainedInVault(vaultPath, statePath);
    content = fs.readFileSync(statePath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { session: null, expectation: { fingerprint: null, expectExists: false } };
    }
    throw err;
  }
  return {
    session: activeSessionFromContent(content),
    expectation: { fingerprint: computeFingerprint(content), expectExists: true },
  };
}

/** Options for {@link writeActiveSession}. */
export interface WriteActiveSessionOptions {
  /**
   * The marker snapshot the publication decision was made against. Omitted keeps
   * the historical read-now behaviour for callers with no prior decision.
   */
  expectation?: ActiveSessionWriteExpectation;
  /**
   * Re-tested inside the marker lock before the rename. `session start` uses it to
   * refuse republishing an ID whose note completed while the marker write waited,
   * and to refuse a write once its session-state lock was taken over.
   */
  beforeCommit?: () => void;
  /**
   * Receives the expectation for the exact bytes this call committed. A later
   * repair of this attempt's own marker binds to this version rather than to a
   * fresh read that another writer may already own.
   */
  onCommitted?: (expectation: ActiveSessionWriteExpectation) => void;
}

/** Writes the canonical in-progress session marker used for active-session recovery. */
export async function writeActiveSession(
  vaultPath: string,
  session: Pick<ActiveSessionData, 'session_id' | 'topic_id' | 'started_at'>,
  options: WriteActiveSessionOptions = {}
): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const statePath = path.join(paleeDir, 'active-session.md');
  const content = updateFrontmatter('# Active Session\n', {
    palee_schema: SUPPORTED_SCHEMA_VERSION,
    session_id: session.session_id,
    topic_id: session.topic_id,
    started_at: session.started_at,
    updated_at: formatDateOnly(new Date()),
  });
  let expectedFingerprint: string | null = null;
  let expectExists = true;
  if (options.expectation !== undefined) {
    expectedFingerprint = options.expectation.fingerprint;
    expectExists = options.expectation.expectExists;
  } else {
    try {
      expectedFingerprint = computeFingerprint(fs.readFileSync(statePath, 'utf8'));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') expectExists = false;
      else throw err;
    }
  }
  await atomicWrite(
    vaultPath,
    statePath,
    content,
    expectedFingerprint,
    options.beforeCommit === undefined ? { expectExists } : { expectExists, beforeCommit: options.beforeCommit }
  );
  options.onCommitted?.({ fingerprint: computeFingerprint(content), expectExists: true });
  return statePath;
}

/**
 * Removes the canonical in-progress marker after the session is recorded.
 *
 * @param vaultPath - Vault root path
 * @param expectedSessionId - Session ID the caller read and intends to clear
 * @returns `cleared` when this call removed the marker; `absent` when it was
 *   already gone; `locked` when a live writer holds the marker's target lock;
 *   `different` when the marker now names another session or cannot be read
 * @remarks
 * The unlink runs under the marker's target lock — the same one
 * `writeActiveSession`'s `atomicWrite` takes. A lock held by a live writer is
 * not an error here: the clear is skipped and a later `session end` re-clears
 * through the already-recorded path.
 *
 * Ownership is verified *after* the lock is taken. Reading the marker before
 * the lock is not enough: a concurrent `session start` can install a new
 * marker between that read and this unlink, and the lock only serializes the
 * file operations — it does not prove the session the caller read is still the
 * one on disk. Passing the expected ID therefore turns the clear into a
 * compare-and-delete. A marker owned by another session is left untouched and
 * reported as `different`, never deleted.
 */
export async function clearActiveSession(
  vaultPath: string,
  expectedSessionId?: string
): Promise<'cleared' | 'absent' | 'locked' | 'different'> {
  // `getPaleeDir`, not a bare `path.join` (#544): with `.palee` planted as a
  // junction the unguarded `unlinkSync` deleted the marker outside the vault.
  // The containment assertion runs before the `mkdirSync` and before the `Lock`
  // is constructed, so a planted link is refused without creating anything.
  const paleeDir = getPaleeDir(vaultPath);
  const statePath = path.join(paleeDir, 'active-session.md');

  // The marker is an `atomicWrite` target, so the unlink takes the same target
  // lock (#544): lockless it raced a concurrent `session start` mid-rename —
  // resurrecting the marker after `end` reported success, or surfacing
  // EPERM/EBUSY on Windows. Contentions yield like `resetHotMemory`: a live
  // writer is re-creating the marker, which is exactly when clearing it would
  // be wrong.
  const lock = new Lock(vaultPath, statePath);
  let lockAcquired = false;
  try {
    try {
      await lock.acquire();
      lockAcquired = true;
    } catch (err: unknown) {
      if (!isConflictError(err)) throw err;
      if ((err as { repairNeeded?: boolean }).repairNeeded === true) {
        // The lock tree, not a writer, is the problem: an invalid directory, an
        // unremovable entry, or residue that will not clear. There is no holder
        // to yield to, so reporting "another process is writing" would be false
        // and would hide a lock directory that needs repair — propagate it with
        // its own diagnostic instead of a deferred clear.
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Lock repair needed: ${detail}`, { cause: err });
      }
      return 'locked';
    }
    // Re-read under the lock. When the caller names the session it read, the
    // marker must still be that session: `readActiveSession` returning null is
    // ambiguous (gone, or present with frontmatter this build does not accept),
    // so an existing-but-unreadable marker is never unlinked on behalf of an
    // owner it cannot prove. A caller with no expected ID (the historical
    // contract) clears whatever the target path holds, including a corrupt
    // marker that recovery needs gone.
    const current = expectedSessionId === undefined ? null : readActiveSession(vaultPath);
    if (current === null && expectedSessionId !== undefined) {
      return fs.existsSync(statePath) ? 'different' : 'absent';
    }
    if (current !== null && expectedSessionId !== undefined && current.session_id !== expectedSessionId) {
      return 'different';
    }
    try {
      fs.unlinkSync(statePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
      throw err;
    }
    return 'cleared';
  } finally {
    if (lockAcquired) {
      lock.release();
    }
  }
}

/**
 * Safely resets or deletes the active working memory file (`.palee/hot.md`).
 *
 * @param vaultPath - Vault root path
 * @param beforeDelete - Re-tested inside the target lock immediately before the
 *   unlink; a coordination-lock owner uses it to refuse the reset after a takeover
 * @returns Absolute path to `hot.md`
 * @remarks Deletes `hot.md` if it exists, ignoring missing file errors. The unlink
 * is taken under the same target lock every other `hot.md` mutation goes through,
 * so it cannot pull the file out from under a concurrent `atomicWrite` mid-rename.
 * A lock held by another live process is not an error here: the reset is skipped
 * and the caller's rebuild writes the replacement through that lock.
 * @example
 * ```typescript
 * await resetHotMemory('/vault');
 * ```
 */
export async function resetHotMemory(
  vaultPath: string,
  beforeDelete?: () => void
): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const hotPath = path.join(paleeDir, 'hot.md');

  // Contention must not escape as `ECONFLICT`: this is the recovery step for a
  // corrupt `hot.md`, and INV-45 requires that path to rebuild rather than fail.
  // A live lock means some other process is maintaining the file right now, which
  // is the healthy case, so the reset yields and `rebuildHotAndIndex` — the only
  // caller's next statement — overwrites it under the same lock. Letting the error
  // through would turn a recoverable vault into exit 4.
  const lock = new Lock(vaultPath, hotPath);
  let lockAcquired = false;
  try {
    try {
      await lock.acquire();
      lockAcquired = true;
    } catch (e: unknown) {
      if (isConflictError(e)) return hotPath;
      throw e;
    }

    if (fs.existsSync(hotPath)) {
      // This reset is part of a larger decision (session start's corrupt-memory
      // repair). The caller's claim can be taken over while it waits for this
      // lock, so re-test ownership before removing bytes it no longer owns.
      beforeDelete?.();
      try {
        fs.unlinkSync(hotPath);
      } catch (e: unknown) {
        const err = e as NodeError;
        if (err.code !== 'ENOENT') throw err;
      }
    }
  } finally {
    if (lockAcquired) {
      lock.release();
    }
  }

  return hotPath;
}

/**
 * The draft gate both derived views apply: a session file that carries a
 * `session_id` which is not a `DRAFT-*` placeholder and is not `status: draft`.
 *
 * @remarks
 * Extracted so `regenerateIndex` and `rebuildHotAndIndex` cannot drift apart on
 * what history is (ADR-0019). A note failing this is not a candidate at all, so
 * it is never counted as skipped either: an in-progress draft is not a session
 * the learner lost.
 */
function isSessionCandidate(
  frontmatter: Record<string, unknown> | null
): frontmatter is Record<string, unknown> {
  return (
    frontmatter !== null &&
    Boolean(frontmatter.session_id) &&
    !String(frontmatter.session_id).startsWith('DRAFT-') &&
    frontmatter.status !== 'draft'
  );
}

/**
 * The eligibility predicate both derived views apply to a confirmed session:
 * {@link isSessionCandidate} plus the strict `palee_schema` gate.
 *
 * @remarks
 * `hot.md` and `index.md` are two views of one rebuild pass, so a session the
 * index refuses to list must not be the `last_session` hot memory points at
 * (#542). The schema check mirrors `readHotMemory` (#361): an unknown or missing
 * `palee_schema` is never coerced to 1.
 */
export function isConfirmedSession(
  frontmatter: Record<string, unknown> | null
): frontmatter is Record<string, unknown> {
  return isSessionCandidate(frontmatter) && frontmatter.palee_schema === SUPPORTED_SCHEMA_VERSION;
}

/**
 * One read of the sessions directory, shared by both derived views.
 *
 * @remarks
 * `hot.md` needs the newest confirmed session and `index.md` needs every
 * confirmed session's row, and each used to walk `S-*.md` on its own — stat,
 * read and YAML-parse every file twice per rebuild (#565 P2-09). Sessions grow
 * without bound, so `session end`, draft save/discard and `validate --fix` all
 * paid O(2N). A single pass also makes the two files one snapshot of the
 * directory: the index cannot list a session the hot memory never saw.
 */
interface SessionScan {
  /** Confirmed sessions in ascending filename order. */
  sessions: (SessionRecord & { fileStem: string })[];
  /** Confirmed sessions skipped because they were unreadable or unsupported. */
  skippedCount: number;
  /** The newest confirmed session, as `hot.md` selects it, or `null`. */
  newest: { file: string; frontmatter: Record<string, unknown>; body: string } | null;
}

/**
 * Reads every `S-*.md` once and returns what both derived views need.
 *
 * @param sessionsDir - The vault's `.palee/sessions` directory
 * @returns Confirmed-session rows, the skip count, and the newest session
 *
 * @remarks
 * Ascending filename order, as `loadSessions` uses, so two sessions that share
 * a `started_at` resolve to the same one on every OS instead of to whatever
 * order `readdir` returned. The newest-session comparison stays `>=`: an
 * unparseable `started_at` ranks at -Infinity, so under `>` a vault whose
 * sessions all carry unreadable dates would select nothing and erase hot memory
 * (BUG-005). Skip counting matches what `index.md` has always reported: a
 * parse error, an unsupported schema and an unreadable file are each one skip,
 * while a draft is not a candidate and is never counted. Both views apply the
 * same confirmed-session predicate here, schema gate included, so a session the
 * index skips is never `hot.md`'s `last_session` (#542).
 */
function scanSessions(vaultPath: string): SessionScan {
  const sessionsDir = getSessionsDir(vaultPath);
  const sessions: (SessionRecord & { fileStem: string })[] = [];
  let skippedCount = 0;
  let newest: SessionScan['newest'] = null;
  // Lowest possible rank, so a parseable timestamp of any era (including
  // pre-1970) outranks an unparseable one instead of being filtered out.
  let newestTime = -Infinity;

  if (!fs.existsSync(sessionsDir)) return { sessions, skippedCount, newest };

  const files = fs.readdirSync(sessionsDir).sort();
  for (const file of files) {
    if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
    const filePath = path.resolve(sessionsDir, file);
    try {
      // Guard the read: a linked entry would otherwise be parsed and its body
      // copied into hot.md by the rebuild.
      assertContainedInVault(vaultPath, filePath);
      const stat = fs.statSync(filePath);
      if (stat.size === 0) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      const { frontmatter, body, error } = parseFrontmatter(content);
      // Corrupt frontmatter on a non-empty S- file: a session we cannot read.
      // Count it rather than dropping it silently (#362).
      if (error) {
        skippedCount++;
        continue;
      }
      // An in-progress draft is not a session the learner lost (#361, #362).
      if (!isSessionCandidate(frontmatter)) continue;
      // Strict schema gate mirroring readHotMemory (#361): do not coerce an
      // unknown/missing palee_schema to 1. Skip and count instead.
      if (!isConfirmedSession(frontmatter)) {
        skippedCount++;
        continue;
      }
      sessions.push({
        palee_schema: frontmatter.palee_schema as number,
        session_id: frontmatter.session_id as string,
        topic_id: (frontmatter.topic_id as string) || 'unknown',
        started_at: (frontmatter.started_at as string) || '',
        ended_at: (frontmatter.ended_at as string) || '',
        status: 'completed',
        // The wikilink ref must be the filename stem, not
        // frontmatter.session_id: the session loader derives IDs from the
        // filename (the only reliable signal when the two disagree), and
        // valid-session-index checks refs against that ID space (#359).
        fileStem: sessionStem(file),
      });
      const parsedTime = new Date((frontmatter.started_at as string) || 0).getTime();
      const time = Number.isNaN(parsedTime) ? Number.NEGATIVE_INFINITY : parsedTime;
      if (time >= newestTime) {
        newestTime = time;
        newest = { file: filePath, frontmatter, body };
      }
    } catch {
      // Unreadable session file (IO error). Count it so the total does not
      // silently undercount, but never delete or mutate session files during a
      // rebuild (#362).
      skippedCount++;
    }
  }

  return { sessions, skippedCount, newest };
}

/**
 * Rebuilds `.palee/index.md` listing all confirmed study sessions in reverse chronological order.
 *
 * @param vaultPath - Vault root path
 * @param scanned - The rebuild's shared session scan, when the caller has one
 * @param beforeCommit - Recheck the rebuild's coordination claim under the index lock
 * @returns Absolute path to `index.md`
 * @remarks Reads all confirmed session files and aggregates them into a markdown index with frontmatter.
 * @example
 * ```typescript
 * const indexPath = await regenerateIndex('/vault');
 * ```
 */
export async function regenerateIndex(vaultPath: string, scanned?: SessionScan, beforeCommit?: () => void): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const indexPath = path.join(paleeDir, 'index.md');
  const { sessions, skippedCount } = scanned ?? scanSessions(vaultPath);

  // Sort a copy newest first with NaN protection: `scanned` is shared with the
  // hot-memory view, and the scan's own contract is ascending filename order.
  const sortedSessions = [...sessions].sort((a, b) => {
    const timeA = a.started_at ? new Date(a.started_at).getTime() : 0;
    const timeB = b.started_at ? new Date(b.started_at).getTime() : 0;
    const safeA = Number.isNaN(timeA) ? 0 : timeA;
    const safeB = Number.isNaN(timeB) ? 0 : timeB;
    return safeB - safeA;
  });

  let indexBody = '# PALEE Session Index\n\n';
  if (sortedSessions.length === 0) {
    indexBody += 'No confirmed sessions recorded.\n';
  } else {
    indexBody += `Total Sessions: ${sortedSessions.length}\n\n`;
    for (const s of sortedSessions) {
      const dateStr = s.started_at ? s.started_at.split('T')[0] : 'Unknown date';
      indexBody += `- [[${s.fileStem}]] - Topic: ${s.topic_id} (${dateStr})\n`;
    }
  }
  if (skippedCount > 0) {
    indexBody += `\nSkipped (unreadable or unsupported schema): ${skippedCount}\n`;
  }

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: SUPPORTED_SCHEMA_VERSION,
    type: 'session_index',
    updated_at: formatDateOnly(new Date()),
  };

  const content = updateFrontmatter(indexBody, frontmatterObj);
  let expectedFingerprint: string | null = null;
  // Same modelling as `updateHotMemory`: a missing `index.md` is an expectation of
  // absence, so a concurrent rebuild that created it in the meantime conflicts
  // instead of being overwritten (#327).
  let expectExists = true;
  try {
    expectedFingerprint = computeFingerprint(fs.readFileSync(indexPath, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      expectExists = false;
    } else {
      throw err;
    }
  }

  await atomicWrite(vaultPath, indexPath, content, expectedFingerprint, {
    expectExists,
    ...(beforeCommit ? { beforeCommit } : {}),
  });
  return indexPath;
}

/**
 * The values `hot.md` is derived from, as one snapshot of the session scan and
 * the active-session marker.
 *
 * @remarks
 * Split from {@link rebuildHotAndIndex} so a caller that needs the derived state
 * *and* intends to write `hot.md` with its own final fields — `session start`
 * supplying a brand-new active topic — can do it in one write instead of
 * letting the rebuild write a first version and overwriting it. The fields are
 * the exact values the rebuild used to compute inline; nothing about their
 * derivation changed.
 */
export interface DerivedHotState {
  /** Filename stem of the newest eligible session, or `null` when there is none */
  lastSessionId: string | null;
  /** `active_topic` the marker names, or `null` */
  activeTopicId: string | null;
  /** Normalized `started_at` from the marker, or `null` */
  startedAt: string | null;
  /** Summary body for hot.md: the newest session's body, else the empty-state sentence */
  body: string;
}

/**
 * Options for {@link rebuildHotAndIndex}.
 *
 * @remarks
 * Both overrides exist so a caller whose event *is* the change — `session end`
 * clearing the active topic it just recorded — can have the rebuild write the
 * post-event `hot.md` in the same pass that writes `index.md`. Without them the
 * caller had to rebuild (one hot write) and then `updateHotMemory` the same file
 * again milliseconds later under a second lock (WS7-004).
 */
export interface RebuildHotAndIndexOptions {
  /**
   * The topic whose active-session marker this caller is about to clear. The
   * rebuild still reads the marker — its `started_at` belongs in `hot.md` — but
   * records `active_topic: null` instead of the topic it names, so the cleared
   * marker and the cleared working memory are written as one state.
   */
  endingTopicId?: string;
  /**
   * The session instance the caller is ending. When supplied, the projection is
   * cleared only while the marker still names this session, so an older end that
   * lost a race to a newer same-topic start cannot blank that successor's active
   * topic in `hot.md`. Omitted keeps the topic-only behaviour for callers that
   * have no instance (a repair path, not a session end).
   */
  endingSessionId?: string;
  /**
   * `last_session` to record instead of the newest scanned session's stem: the
   * session this `session end` has just written. The scan is still the source of
   * the body and the index rows, so the two views keep one snapshot.
   */
  lastSessionId?: string;
  /**
   * Markerless-vault active state the caller observed before the rebuild: the
   * rebuild derives `active_topic` from the absent marker, so a legacy session
   * that lives only in `hot.md` would otherwise be erased by an unrelated
   * acknowledgement. The value is honoured only while the rebuild's own read of
   * `hot.md` still names it; when another writer moved the markerless topic in
   * between, the rebuild conflicts instead of resurrecting the captured one.
   */
  preserveActiveTopicId?: string;
  /**
   * When restoring a preserved markerless active topic, keep the topic for
   * unqualified resolution but reset `started_at` to null. Used by automatic
   * draft cleanup after the legacy session itself was saved: the next session
   * on that topic must begin at the current time rather than re-counting the
   * already-saved interval.
   */
  resetPreservedActiveStart?: boolean;
}

/**
 * Derives the hot-memory fields from one session scan plus the active marker.
 *
 * @param vaultPath - Vault root path (for the marker read only)
 * @param scanned - A rebuild's shared session scan
 * @returns The values {@link updateHotMemory} needs for the derived `hot.md`
 * @remarks The body/started_at rules are the rebuild's own (BUG-005, #329), kept
 * in one place so a caller reading the state and a caller writing it cannot
 * disagree about which session hot memory describes.
 */
function deriveHotFromScan(vaultPath: string, scanned: SessionScan): DerivedHotState {
  const newestSession = scanned.newest;
  const activeSession = readActiveSession(vaultPath);
  if (newestSession) {
    // Derive the id from the filename stem, not frontmatter.session_id: hot.md
    // is validated against the same filename-derived ID space as the index
    // (valid-hot-memory checks fm.last_session there), so a disagreeing
    // session_id would leave a dangling reference (#359).
    const lastSessionId = sessionStem(newestSession.file);
    // #329: `hot.md` is derived from this note, so its `started_at` has to agree with
    // the note it came from. Normalize through `Date` so the session/hot full ISO
    // form (ms + `Z`) is what lands in `hot.md` — never the `YYYY-MM-DD` shape the
    // review/due fields use — and keep an absent or unparseable start as `null`
    // rather than the string "null" (BUG-005: such a note is still selected, so it
    // must still yield a usable working memory).
    const rawStarted = activeSession?.started_at;
    let newestStartMs = Number.NaN;
    if (typeof rawStarted === 'string') {
      newestStartMs = Date.parse(rawStarted.trim());
    }
    return {
      lastSessionId,
      activeTopicId: activeSession?.topic_id || null,
      startedAt: Number.isNaN(newestStartMs) ? null : new Date(newestStartMs).toISOString(),
      body: newestSession.body,
    };
  }
  return {
    lastSessionId: null,
    activeTopicId: activeSession?.topic_id || null,
    startedAt: activeSession?.started_at || null,
    body: activeSession ? 'Active learning session in progress.' : 'No learning history recorded yet.',
  };
}

/**
 * Reads what {@link rebuildHotAndIndex} would write, without writing it.
 *
 * @param vaultPath - Vault root path
 * @returns The derived `hot.md` fields for the vault as it is now
 * @remarks For a caller that must write `hot.md` with its own final active-topic
 * fields — `session start` on a fresh or corrupt working memory — so the rebuild
 * does not write one version only to have it rewritten. `index.md` is not
 * regenerated by such a caller: no canonical session changed, and the index is a
 * rebuildable projection whose absence is a legal state.
 * @example
 * ```typescript
 * const state = deriveHotState('/vault');
 * await updateHotMemory('/vault', state.lastSessionId, 'T-1', state.body, new Date().toISOString());
 * ```
 */
export function deriveHotState(vaultPath: string): DerivedHotState {
  return deriveHotFromScan(vaultPath, scanSessions(vaultPath));
}

/**
 * Re-scans all session files on disk and rebuilds both `hot.md` and `index.md`.
 *
 * @param vaultPath - Vault root path
 * @param options - Post-event overrides (see {@link RebuildHotAndIndexOptions})
 * @returns Promise resolving when rebuilding completes
 * @remarks Finds the newest completed session file and generates active hot memory and session index.
 * @example
 * ```typescript
 * await rebuildHotAndIndex('/vault');
 * ```
 */
export async function rebuildHotAndIndex(
  vaultPath: string,
  options: RebuildHotAndIndexOptions = {}
): Promise<void> {
  const lock = await acquireSessionState(vaultPath);
  try {
    await rebuildUnderSessionLock(vaultPath, lock, options);
  } finally {
    lock.release();
  }
}

/** Acquire before individual target locks and release before any prompt. */
export async function acquireSessionState(vaultPath: string): Promise<Lock> {
  const lock = new Lock(vaultPath, path.resolve(vaultPath, '.palee', 'session-state'));
  await lock.acquire();
  return lock;
}

/** Check the original on-disk claim even when the heartbeat has not run since takeover. */
export function sessionStateGuard(lock: Lock): () => void {
  return () => {
    if (!lock.isHeldSync()) {
      throw Object.assign(new Error('OCC conflict: session-state lock was taken over'), { code: 'ECONFLICT' });
    }
  };
}

/** For callers already coordinating an end or Save. */
export async function rebuildUnderSessionLock(
  vaultPath: string,
  lock: Lock,
  options: RebuildHotAndIndexOptions = {}
): Promise<void> {
  // One scan feeds both views (#565 P2-09): its rows go to `index.md` below and
  // its newest confirmed session becomes `hot.md`. Both files describe the same
  // snapshot, so they cannot disagree about which sessions exist.
  // Capture the projection before the scan, not after it: `last_session`, the
  // body and the index rows all come from this scan, so a `hot.md` written while
  // it runs would otherwise be validated as the version those stale fields were
  // chosen against. The write below carries this fingerprint; any intervening
  // update conflicts.
  const beforeCommit = sessionStateGuard(lock);
  const legacy = options.preserveActiveTopicId === undefined ? undefined : readHotMemory(vaultPath);
  const hotExpectation = legacy?.expectation ?? captureHotMemoryExpectation(vaultPath);
  const preserveActiveTopicId = legacy ? resolveActiveTopic(legacy) : null;
  const legacyStart = legacy?.frontmatter?.started_at;
  const preserveStartedAt = typeof legacyStart === 'string' ? legacyStart.trim() : null;

  const scanned = scanSessions(vaultPath);
  const derived = deriveHotFromScan(vaultPath, scanned);

  // The caller's event is the authority on these two fields; everything else
  // (body, `started_at`) still comes from the one snapshot above, so hot.md and
  // index.md keep describing the same set of sessions.
  if (options.endingTopicId !== undefined) {
    const markerNow = readActiveSession(vaultPath);
    if (options.endingSessionId === undefined) {
      // Legacy topic-only call: clear only when the live marker names the topic
      // being ended. A marker naming another topic is a newer owner and keeps its
      // projection, the same rule the instance-scoped call applies.
      if (markerNow === null || markerNow.topic_id === options.endingTopicId) {
        derived.activeTopicId = null;
      } else {
        derived.activeTopicId = markerNow.topic_id || null;
      }
    } else if (markerNow === null) {
      // The ending session's marker is gone. If hot.md names a different topic,
      // a newer start paused between its two writes: preserve that projection
      // instead of clearing a live session. The paired write carries the
      // snapshot captured before this read, so a concurrent change still
      // conflicts rather than being silently overwritten.
      let active = '';
      let started: string | null = null;
      try {
        const hotNow = readHotMemory(vaultPath);
        const fm = hotNow.frontmatter;
        active = resolveActiveTopic(hotNow) ?? '';
        started = fm && typeof fm.started_at === 'string' ? fm.started_at : null;
      } catch {
        // Unreadable projection: fall through to the clear.
      }
      if (active.length > 0 && active !== options.endingTopicId) {
        derived.activeTopicId = active;
        derived.startedAt = started;
      } else {
        derived.activeTopicId = null;
      }
    } else if (markerNow.session_id === options.endingSessionId) {
      derived.activeTopicId = null;
    } else {
      // A newer session owns the marker. Preserve *its* projection, not the one
      // the earlier scan derived: blanking it would hide a live session from
      // every hot.md reader, and writing the stale topic would be just as wrong.
      derived.activeTopicId = markerNow.topic_id || null;
      const markerStartMs = Date.parse(markerNow.started_at.trim());
      if (!Number.isNaN(markerStartMs)) {
        derived.startedAt = new Date(markerStartMs).toISOString();
      }
    }
  }
  if (options.lastSessionId !== undefined) {
    derived.lastSessionId = options.lastSessionId;
  }
  if (preserveActiveTopicId && readActiveSession(vaultPath) === null) {
    if (options.preserveActiveTopicId !== undefined && preserveActiveTopicId !== options.preserveActiveTopicId) {
      // Another markerless writer moved the active topic after the caller
      // captured it. Restoring the captured topic would resurrect a superseded
      // session, and silently keeping the newer one would discard the caller's
      // decision; surface the conflict so a retry re-captures the current state.
      throw Object.assign(
        new Error('OCC conflict: hot.md names a different markerless active topic than the one captured'),
        { code: 'ECONFLICT' }
      );
    }
    // Bound to the snapshot checked above: the write below carries its
    // fingerprint, so an end that removed this legacy topic meanwhile conflicts
    // instead of being undone by the restoration.
    derived.activeTopicId = preserveActiveTopicId;
    derived.startedAt = options.resetPreservedActiveStart === true ? null : preserveStartedAt;
  }

  await updateHotMemory(
    vaultPath,
    derived.lastSessionId,
    derived.activeTopicId,
    derived.body,
    derived.startedAt,
    hotExpectation,
    undefined,
    beforeCommit
  );

  await regenerateIndex(vaultPath, scanned, beforeCommit);
}
