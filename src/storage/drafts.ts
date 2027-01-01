/**
 * PALEE Draft Checkpoints and Crash Recovery
 *
 * @remarks
 * The draft half of the memory subsystem — the in-progress checkpoint files
 * (`.palee/sessions/DRAFT-S-*.md`) and the recovery pass that resolves them
 * into completed sessions or discards them. Extracted from
 * `src/storage/memory.ts` by the P3-14 phase split (#565); `memory.ts`
 * re-exports this module's surface unchanged.
 *
 * Canonical session notes are written by `./sessions`; the derived views and
 * the active-session marker by `./hot-index`; the shared `.palee` tree guards
 * by `./palee-dirs`.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { parseFrontmatter, updateFrontmatter, computeFingerprint } from './frontmatter';
import { atomicWrite, isConflictError } from './atomic-write';
import type { Lock } from './lock';
import { assertContainedInVault } from './containment';
import { getSessionsDir } from './palee-dirs';
import { MAX_NOTE_SOURCE_BYTES } from './source-cap';
import {
  MAX_RECOVERY_SOURCE_BYTES,
  MAX_SESSION_FRONTMATTER_BYTES,
  readNoteSnapshot,
  recoveryCandidateReadLimit,
  sessionFrontmatterExceedsCap,
} from './note-snapshot';
import { generateSessionId, isValidSessionId, parseSessionNote, writeSessionNote, deleteSessionNote } from './sessions';
import {
  isConfirmedSession,
  acquireSessionState,
  rebuildUnderSessionLock,
  readActiveSession,
  readHotMemory,
  resolveActiveTopic,
} from './hot-index';
import { DraftRecoveryAction } from '../types/session';

/**
 * Generates a unique checkpoint identifier for in-progress draft sessions.
 *
 * @returns Draft ID string formatted as `DRAFT-S-XXXXXXXX`
 * @remarks Uses 4 bytes of cryptographic random hex entropy.
 * @example
 * ```typescript
 * const draftId = generateDraftId(); // "DRAFT-S-1a2b3c4d"
 * ```
 */
export function generateDraftId(): string {
  const random = crypto.randomBytes(4).toString('hex');
  return `DRAFT-S-${random}`;
}

/** Maximum retry attempts when writeDraftCheckpoint encounters an OCC conflict (#358). */
const MAX_CHECKPOINT_ATTEMPTS = 3;
const CHECKPOINT_RETRY_BASE_MS = 50;
const CHECKPOINT_RETRY_JITTER = 0.25;
const CHECKPOINT_RETRY_MAX_MS = 300;

/**
 * Writes an intermediate draft checkpoint for an in-progress study session (`.palee/sessions/DRAFT-S-*.md`).
 *
 * @param vaultPath - Vault root path
 * @param draftId - Draft ID (`DRAFT-S-*`)
 * @param sessionData - Session metadata
 * @param bodyContent - Draft notes content
 * @returns Absolute path to the written draft checkpoint file
 * @remarks Draft checkpoints persist temporary learning state to prevent data loss on unexpected exits.
 * @example
 * ```typescript
 * const draftFile = await writeDraftCheckpoint('/vault', 'DRAFT-S-1a2b', { topic_id: 't-1', started_at: '2026-08-30T10:00:00Z' }, 'Draft body');
 * ```
 */
/**
 * Writes an intermediate draft checkpoint for an in-progress study session (`.palee/sessions/DRAFT-S-*.md`).
 *
 * @param vaultPath - Vault root path
 * @param draftId - Draft ID (`DRAFT-S-*`)
 * @param sessionData - Session metadata
 * @param bodyContent - Draft notes content
 * @returns Absolute path to the written draft checkpoint file
 * @remarks Draft checkpoints persist temporary learning state to prevent data loss on unexpected exits.
 * @example
 * ```typescript
 * const draftFile = await writeDraftCheckpoint('/vault', 'DRAFT-S-1a2b', { topic_id: 't-1', started_at: '2026-08-30T10:00:00Z' }, 'Draft body');
 * ```
 */
export async function writeDraftCheckpoint(
  vaultPath: string,
  draftId: string,
  sessionData: { topic_id: string; started_at: string },
  bodyContent: string
): Promise<string> {
  const sessionsDir = getSessionsDir(vaultPath);
  const filePath = path.join(sessionsDir, `${draftId}.md`);

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: 1,
    session_id: draftId,
    topic_id: sessionData.topic_id,
    started_at: sessionData.started_at,
    ended_at: null,
    status: 'draft',
  };

  const content = updateFrontmatter(`# Draft Session: ${draftId}\n\n${bodyContent.trim()}`, frontmatterObj);

  // A checkpoint's whole purpose is crash recovery, so an OCC conflict must not
  // lose the write: re-read the fingerprint and rewrite instead of propagating
  // ECONFLICT (#358). Bounded retries — a writer that never stops winning means
  // live contention, and spinning forever is worse than surfacing the failure.
  // Note: the retry winner deliberately wins and overwrites with this writer's
  // pre-rendered snapshot (same-session duplicate crash recovery), not a merge.
  let lastConflict: unknown = null;
  for (let attempt = 1; attempt <= MAX_CHECKPOINT_ATTEMPTS; attempt++) {
    let expectedFingerprint: string | null = null;
    // A draft checkpoint is written twice for the same id (first checkpoint, then
    // refresh), so absence is only the first case; stating it keeps the OCC guard on
    // in both (#327).
    let expectExists = true;
    try {
      expectedFingerprint = computeFingerprint(fs.readFileSync(filePath, 'utf8'));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        expectExists = false;
      } else {
        throw err;
      }
    }

    try {
      await atomicWrite(vaultPath, filePath, content, expectedFingerprint, { expectExists });
      return filePath;
    } catch (err: unknown) {
      if (!isConflictError(err)) {
        throw err;
      }
      lastConflict = err;
      // Back off with jitter before re-contending, so a busy winning writer is not
      // met head-to-head on every re-read/re-write (the atomic-write retry idiom).
      // Never sleep after the final attempt — that path just throws the conflict.
      if (attempt < MAX_CHECKPOINT_ATTEMPTS) {
        const baseDelay = CHECKPOINT_RETRY_BASE_MS * attempt;
        const jittered = baseDelay + (Math.random() * 2 - 1) * baseDelay * CHECKPOINT_RETRY_JITTER;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.max(0, Math.min(jittered, CHECKPOINT_RETRY_MAX_MS)));
        });
      }
    }
  }
  throw lastConflict;
}

/**
 * Discovers all active draft checkpoint files in `.palee/sessions/`.
 *
 * @param vaultPath - Vault root path
 * @returns Array of absolute file paths to active draft notes
 * @remarks Scans the sessions directory for files prefixed with `DRAFT-S-`.
 * @example
 * ```typescript
 * const drafts = getDrafts('/vault');
 * ```
 */
export function getDrafts(vaultPath: string): string[] {
  const sessionsDir = getSessionsDir(vaultPath);
  if (!fs.existsSync(sessionsDir)) return [];

  const files = fs.readdirSync(sessionsDir).sort();
  return files
    .filter(f => f.startsWith('DRAFT-S-') && f.endsWith('.md'))
    .map(f => path.join(sessionsDir, f));
}

/**
 * Handles resolution of an unfinished session draft.
 *
 * @param vaultPath - Vault root path
 * @param draftPath - Path to draft checkpoint note
 * @param action - Action to take: `'save'`, `'discard'`, `'resume'`, or `'ignore'`
 * @param onSkip - Optional callback invoked with the skip reason when unlink is skipped
 * @returns Promise resolving to `true` when the draft reached the state the
 *   action asked for — unlinked (`discard`, `save`), or deliberately kept
 *   (`resume`, `ignore`) — and `false` when a requested unlink was skipped
 *   because the target's lock is held by a live writer or the draft changed
 *   before `save` could retire it, leaving the draft in place
 * @remarks If saving, validates draft start recency (clamping timestamps in the future or older than 24h).
 * @example
 * ```typescript
 * await recoverDraft('/vault', '/vault/.palee/sessions/DRAFT-S-1a2b.md', 'save');
 * ```
 */
export async function recoverDraft(
  vaultPath: string,
  draftPath: string,
  action: DraftRecoveryAction,
  onSkip?: (reason: 'locked' | 'fingerprint_mismatch', sessionId?: string) => void,
  expectedFingerprint?: string,
  options?: { automaticCleanup?: boolean }
): Promise<boolean> {
  const lock = action === 'save' ? await acquireSessionState(vaultPath) : undefined;
  try {
    return await applyRecovery(vaultPath, draftPath, action, lock, onSkip, expectedFingerprint, options);
  } finally {
    lock?.release();
  }
}

async function applyRecovery(
  vaultPath: string,
  draftPath: string,
  action: DraftRecoveryAction,
  lock: Lock | undefined,
  onSkip?: (reason: 'locked' | 'fingerprint_mismatch', sessionId?: string) => void,
  expectedFingerprint?: string,
  options?: { automaticCleanup?: boolean }
): Promise<boolean> {
  if (!fs.existsSync(draftPath)) return true; // Already gone — the requested end state holds.

  if (action === 'discard') {
    // A `false` here means the target lock is held: the draft stays for its
    // holder, and the caller must treat the choice as not yet applied.
    return deleteSessionNote(vaultPath, draftPath, undefined, onSkip);
  }

  if (action === 'ignore') {
    return true; // Deliberate keep — the draft is resolved by choice.
  }

  if (action === 'save') {
    if (!lock) throw new Error('Saving a draft requires the session-state lock');
    // Existing checkpoints predate the note source cap (`writeDraftCheckpoint`
    // never limited bodyContent), so an explicit Save gets the larger bounded
    // recovery ceiling; the automatic session-start gate still uses the normal
    // cap and leaves oversized drafts for this interactive path.
    const draftSnapshot = readNoteSnapshot(vaultPath, draftPath, MAX_RECOVERY_SOURCE_BYTES);
    if (draftSnapshot === null) {
      throw new Error(`Could not read draft checkpoint ${path.basename(draftPath)}`);
    }
    const content = draftSnapshot.content;
    const draftBytes = Buffer.byteLength(content, 'utf8');
    if (sessionFrontmatterExceedsCap(content)) {
      throw new Error(
        `Draft checkpoint ${path.basename(draftPath)} frontmatter exceeds the ${MAX_SESSION_FRONTMATTER_BYTES} byte session frontmatter cap`
      );
    }
    // A legacy vault stores its active session only in `hot.md` (no
    // active-session marker). The rebuild below derives active state from the
    // marker, so capture the markerless owner under this lock and hand it to
    // the rebuild's preservation option, mirroring session end's acknowledgement
    // path; otherwise an automatic Save during `session start` would clear the
    // topic before start resolves it.
    let legacyActiveTopic: string | null = null;
    let legacyActiveStartedAt: string | null = null;
    try {
      if (readActiveSession(vaultPath) === null) {
        const hot = readHotMemory(vaultPath);
        const active = resolveActiveTopic(hot);
        if (active !== null && active.length > 0) {
          legacyActiveTopic = active;
          const rawHotStart = hot.frontmatter?.started_at;
          legacyActiveStartedAt = typeof rawHotStart === 'string' ? rawHotStart.trim() : null;
        }
      }
    } catch {
      // Nothing provable to preserve.
    }
    // Completed notes this Save writes add frontmatter, envelope and marker on
    // top of the draft body, so a near-cap draft can cross the normal read cap;
    // recognise the evidence this Save produced instead of writing a duplicate.
    const candidateReadLimit = recoveryCandidateReadLimit(draftBytes);
    const { frontmatter, body } = parseFrontmatter(content);
    const newSessionId = generateSessionId();

    const rawTopicId = frontmatter?.topic_id;
    const topicId =
      typeof rawTopicId === 'string' && rawTopicId.length > 0 ? rawTopicId : 'unknown';
    const rawStarted = frontmatter && typeof frontmatter.started_at === 'string' ? frontmatter.started_at.trim() : '';
    // Preserve a markerless active topic for automatic cleanup (the start gate
    // needs it to resolve an unqualified start) or for an interactive Save of a
    // checkpoint that belongs to a *different* active session. When an
    // interactive Save completes the very session hot.md still names (same
    // topic and start instant), let the rebuild clear that legacy projection so
    // a new start on the topic begins at the current time instead of re-counting
    // the already-saved interval.
    const sameStartInstant = (left: string, right: string | null): boolean => {
      if (right === null || left.trim().length === 0 || right.trim().length === 0) return false;
      const leftMs = Date.parse(left);
      const rightMs = Date.parse(right);
      if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return leftMs === rightMs;
      return left.trim() === right.trim();
    };
    const belongsToLegacyActive =
      legacyActiveTopic !== null &&
      sameStartInstant(rawStarted, legacyActiveStartedAt) &&
      topicId.trim() === legacyActiveTopic;
    const preservedLegacyTopic =
      legacyActiveTopic !== null && (options?.automaticCleanup === true || !belongsToLegacyActive)
        ? legacyActiveTopic
        : null;
    // Automatic cleanup saves a leftover the consuming session already ended,
    // so its recovery copy must record no new study time. Interactive Save keeps
    // the real elapsed duration.
    const resetPreservedActiveStart =
      options?.automaticCleanup === true && belongsToLegacyActive;
    const nowIso = new Date().toISOString();
    const nowTime = new Date(nowIso).getTime();
    const draftStart = rawStarted && !Number.isNaN(new Date(rawStarted).getTime()) ? new Date(rawStarted).getTime() : nowTime;
    let parsedStart = draftStart;

    // Clock skew tolerance mirrors src/cli/session.ts: a start timestamp within
    // 60s of now (future or past) is accepted as-is; more than 60s in the
    // future clamps to now, and stale drafts (older than 24h) clamp to
    // now - 24h per the documented recovery rule.
    if (parsedStart > nowTime + 60000) {
      parsedStart = nowTime;
    } else if (nowTime - parsedStart > 24 * 60 * 60 * 1000) {
      parsedStart = nowTime - 24 * 60 * 60 * 1000;
    }

    // A start this run derived from "now" — clamped, or the fallback for a draft
    // with no usable `started_at` — is not stable across runs, so the legacy identity
    // match below must not require it to repeat exactly.
    const startDerivedFromNow =
      parsedStart !== draftStart || !rawStarted || Number.isNaN(new Date(rawStarted).getTime());
    const startedAt = new Date(parsedStart).toISOString();
    const endedAt = options?.automaticCleanup === true ? startedAt : nowIso;
    const durationMs = Math.max(0, new Date(endedAt).getTime() - parsedStart);
    const durationMinutes = Number.isFinite(durationMs) ? Math.round(durationMs / 60000) : 0;

    // #328 idempotence. Saving is not one transaction: a pass can die after the
    // session note reaches the vault but before the draft is retired, leaving both
    // files, and the next run then has to tell "already saved" from "not yet saved".
    // The session frontmatter carries no provenance key back to the draft, and adding
    // one would change the pinned session format (and every fingerprint of it), so
    // `save` appends a `Draft checkpoint: <file> [fingerprint: <sha256>]` marker to
    // the session note body (the same marker format `session end` writes). On retry,
    // the marker line naming this exact fingerprint proves that neither notes nor
    // metadata (`started_at`, `topic_id`) changed since the saved snapshot — even
    // when a stale draft's clamped `started_at` shifts between runs, or when a
    // refreshed draft falls inside the ±60s window. Likewise, if a prior `session end`
    // already recorded that exact checkpoint before a lock prevented cleanup, Save
    // reuses that completed note and retires the leftover draft instead of writing a
    // duplicate session. Legacy completed notes without a versioned marker fall back
    // to matching the `# Draft Session: <id>` heading and exact body.
    const draftFileName = path.basename(draftPath);
    const draftFingerprint = computeFingerprint(content);
    if (expectedFingerprint !== undefined && draftFingerprint !== expectedFingerprint) {
      // #655 review — the caller proved consumption of a snapshot with this
      // exact fingerprint; the draft changed before Save read it, so it must
      // survive for a decision about the new revision instead of being saved and
      // unlinked on stale evidence.
      onSkip?.('fingerprint_mismatch');
      return false;
    }
    const draftHeading = `# Draft Session: ${path.basename(draftPath, '.md')}`;
    const draftBody = body.trim();
    const snapshotMarker = formatCheckpointMarker(draftFileName, draftFingerprint);
    const savedNoteBody = draftBody ? `${draftBody}\n\n${snapshotMarker}` : snapshotMarker;
    // `writeSessionNote` prepends a single `# Session: <session_id>` line to
    // `savedNoteBody`. Peel off only that generated outer envelope so user-authored
    // `# Session:` or `# Draft Session:` headings inside the draft remain part
    // of the comparison and a heading-only refresh is never treated as saved.
    const stripSessionEnvelope = (sessionId: string, candidateBody: string): string | null => {
      const prefix = `# Session: ${sessionId}`;
      if (!candidateBody.startsWith(prefix)) return null;
      const afterPrefix = candidateBody.slice(prefix.length);
      if (afterPrefix !== '' && !afterPrefix.startsWith('\n') && !afterPrefix.startsWith('\r\n')) {
        return null;
      }
      return afterPrefix.replace(/^(?:\r?\n)+/, '').trim();
    };
    // ±60s is the same clock-skew tolerance the clamp above uses. The window spans the
    // draft's own start, this pass's resolution, and the draft's last checkpoint,
    // because a stale or future-dated draft clamps to the *then*-current instant: any
    // earlier pass resolved somewhere inside that span, never outside it.
    const draftMtimeMs = draftSnapshot.mtimeMs;
    const acceptedStartLow = Math.min(
      draftStart,
      parsedStart,
      ...(Number.isNaN(draftMtimeMs) ? [] : [draftMtimeMs])
    ) - 60000;
    const acceptedStartHigh = Math.max(draftStart, parsedStart) + 60000;
    let alreadySavedSessionId: string | null = null;
    const sessionsDir = getSessionsDir(vaultPath);
    // Versioned evidence outranks any legacy match, across every confirmed note. If a
    // note records another revision of this draft, a markerless note cannot prove the
    // current revision was saved, however well its body matches — so the legacy
    // fallbacks are disabled entirely. Computed once, before the candidate scan, so
    // filename order cannot decide the outcome.
    let legacyReuseVetoed = false;
    if (fs.existsSync(sessionsDir)) {
      for (const file of fs.readdirSync(sessionsDir).sort()) {
        if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
        try {
          // Guard the read: a linked, special or oversized entry is unusable
          // evidence, not a candidate that can veto or prove consumption.
          const otherPath = path.join(sessionsDir, file);
          const otherSnapshot = readNoteSnapshot(vaultPath, otherPath, candidateReadLimit);
          if (otherSnapshot === null || sessionFrontmatterExceedsCap(otherSnapshot.content)) {
            legacyReuseVetoed = true;
            break;
          }
          const other = parseSessionNote(otherSnapshot.content);
          const otherFm = other.frontmatter;
          if (other.error !== undefined) {
            // #655 — a malformed candidate cannot veto a specific revision, but
            // it also cannot prove the legacy body match is the saved revision.
            legacyReuseVetoed = true;
            break;
          }
          if (!isConfirmedSession(otherFm) || otherFm.status !== 'completed') continue;
          if (String(otherFm.topic_id ?? 'unknown') !== topicId) continue;
          const recordsOtherRevision = other.body
            .split(/\r?\n/)
            .map((line) => line.trim())
            .some((line) => isVersionedCheckpointMarker(line, draftFileName) && line !== snapshotMarker);
          if (recordsOtherRevision) {
            legacyReuseVetoed = true;
            break;
          }
        } catch {
          // #655 — an unreadable note may record another revision of this draft,
          // or name a topic that cannot even be checked. Treating it as "cannot
          // veto" let a legacy body match retire the draft against an incomplete
          // session set; veto the legacy fallback instead. Exact versioned
          // evidence is unaffected.
          legacyReuseVetoed = true;
          break;
        }
      }
    }
    if (fs.existsSync(sessionsDir)) {
      // Ascending filename order, as every other scan in this module uses.
      for (const file of fs.readdirSync(sessionsDir).sort()) {
        // Historical Save evidence can predate the CLI's ID rules.
        if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
        const candidatePath = path.join(sessionsDir, file);
        try {
          // A valid filename is not enough: the entry must be a contained,
          // non-following regular file within the source cap before its bytes
          // count as completion evidence.
          const candidateSnapshot = readNoteSnapshot(vaultPath, candidatePath, candidateReadLimit);
          if (candidateSnapshot === null) {
            legacyReuseVetoed = true;
            continue;
          }
          const candidateContent = candidateSnapshot.content;
          if (candidateContent.length === 0) continue;
          if (sessionFrontmatterExceedsCap(candidateContent)) {
            legacyReuseVetoed = true;
            continue;
          }
          const candidateMtimeMs = candidateSnapshot.mtimeMs;
          const candidate = parseSessionNote(candidateContent);
          const fm = candidate.frontmatter;
          if (candidate.error !== undefined) {
            // #655 / ADR-0046 — a malformed candidate cannot be checked for a
            // saved revision, so it vetoes the legacy fallback like an
            // unreadable one; exact versioned evidence is unaffected.
            legacyReuseVetoed = true;
            continue;
          }
          if (!isConfirmedSession(fm) || typeof fm.session_id !== 'string') continue;
          if (fm.status !== 'completed') continue;
          if (String(fm.topic_id ?? 'unknown') !== topicId) continue;
          // Marker lines are matched on the raw body, so a note the learner edited
          // (a line added above the generated heading, the heading itself removed)
          // still reports which revision it consumed. The generated envelope matters
          // only to the legacy body comparisons below.
          const rawLines = candidate.body.split(/\r?\n/);
          const trimmedLines = rawLines.map((line) => line.trim());
          const versionedMarkerIndexes: number[] = [];
          for (const [index, line] of trimmedLines.entries()) {
            if (isVersionedCheckpointMarker(line, draftFileName)) {
              versionedMarkerIndexes.push(index);
            }
          }
          if (versionedMarkerIndexes.length > 0) {
            const exactIndex = versionedMarkerIndexes.find((index) => trimmedLines[index] === snapshotMarker);
            if (exactIndex === undefined) {
              // A completed session recording another revision of this draft cannot
              // satisfy the refreshed checkpoint on disk, and no weaker signal is
              // consulted — a versioned marker is authoritative.
              continue;
            }
            // A marker names a revision; it does not prove the notes are here.
            // `session end` records consumption markers for checkpoints whose bodies
            // it never copies, so reusing such a note on an explicit Save would
            // delete the draft's notes without storing them anywhere (#565 review).
            // Reuse only when this note actually carries the notes it claims.
            // Line endings belong to the writer, not the learner: normalize both
            // sides, then accept either the exact notes or the notes appearing as the
            // tail of what precedes the marker. `save` writes the notes verbatim, but
            // a learner may have added a preamble above them while editing the saved
            // note; the exact marker already proves the revision, and this check only
            // asks whether the notes are here. A summary that merely precedes the
            // marker still fails, because it does not end with the notes.
            const normalizeEndings = (text: string): string => text.replace(/\r\n?/g, '\n');
            const linesBeforeMarker = rawLines.slice(0, exactIndex);
            const linesAfterMarker = rawLines.slice(exactIndex + 1);
            // `writeSessionNote` prepends exactly one `# Session: <id>` line, so strip
            // that one line and only that one — by position. Filtering every matching
            // line would also remove an identical heading the learner copied into the
            // notes, which then reads as a mismatch and duplicates the session. Blank
            // lines above the envelope are tolerated; it is still the first content line.
            const firstContentIndex = linesBeforeMarker.findIndex((line) => line.trim() !== '');
            const hasEnvelope =
              firstContentIndex !== -1 &&
              linesBeforeMarker[firstContentIndex]?.trim() === `# Session: ${fm.session_id.trimEnd()}`;
            const noteLines = hasEnvelope ? linesBeforeMarker.slice(firstContentIndex + 1) : linesBeforeMarker;
            // The notes may sit above or below the marker once a learner has edited the
            // note, so look for them anywhere outside it — line-aligned, with CRLF/CR
            // normalized. A note carrying only the marker (the `session end` shape) has
            // no notes and still does not qualify.
            const noteText = normalizeEndings([...noteLines, ...linesAfterMarker].join('\n').trim());
            const savedNotes = normalizeEndings(draftBody);
            const carriesNotes =
              savedNotes === '' ? noteText === '' : `\n${noteText}\n`.includes(`\n${savedNotes}\n`);
            if (carriesNotes) {
              alreadySavedSessionId = fm.session_id;
              break;
            }
            continue;
          }
          const envelopeBody = stripSessionEnvelope(fm.session_id, candidate.body);
          if (envelopeBody === null) continue;
          const rawCandidateStart = typeof fm.started_at === 'string' ? fm.started_at.trim() : '';
          const candidateStartMs = rawCandidateStart ? new Date(rawCandidateStart).getTime() : Number.NaN;
          if (Number.isNaN(candidateStartMs)) continue;
          if (candidateStartMs < acceptedStartLow || candidateStartMs > acceptedStartHigh) continue;
          // Legacy notes carry no revision marker, so identity has to be proven from
          // what they do record. Two independent signals are available: the start
          // instant, when this run can state it (an exact match proves a genuine
          // retry), and the note's write order relative to the draft's — the note
          // must not predate the draft's last write. A derived start (a clamp, or an
          // unusable `started_at`) cannot supply the first, so the second is required
          // there: a metadata-only refresh makes the draft newer than the note, and
          // retiring it would keep the old start time. With no usable mtime there is
          // no proof at all, so the retry writes a new session rather than retiring
          // anything. Compared as instants, so another legal ISO spelling of the same
          // instant still matches.
          if (!startDerivedFromNow && candidateStartMs !== parsedStart) continue;
          // Strictly later, not "at least as new": equal timestamps cannot separate a
          // genuine retry from a metadata refresh written in the same tick, so the
          // revision is unproven and the retry writes a new session instead of
          // retiring one. Coarse filesystems can therefore cost a duplicate here; a
          // retired draft cannot be recovered.
          if (startDerivedFromNow && !(candidateMtimeMs > draftMtimeMs)) continue;
          if (!legacyReuseVetoed && candidate.body.includes(draftHeading) && envelopeBody === draftBody) {
            alreadySavedSessionId = fm.session_id;
            break;
          }
          // Empty notes carry no identifying signal: an empty `draftBody` would
          // match any no-notes completed session of this topic in the window,
          // so with drafts scanned in filename order (not creation order) an
          // older draft could be read as "already saved" by a newer draft's
          // session and silently dropped (#329). Require non-empty notes here;
          // a no-notes retry is still caught by the draft-id heading match above,
          // and the only cost is a possible duplicate for a hand-edited,
          // headingless, note-less draft — never a lost session.
          if (
            !legacyReuseVetoed &&
            draftBody !== '' &&
            !Number.isNaN(draftMtimeMs) &&
            envelopeBody === draftBody &&
            candidateMtimeMs >= draftMtimeMs
          ) {
            alreadySavedSessionId = fm.session_id;
            break;
          }
        } catch {
          // #655 / ADR-0046 — a note that became unreadable between the veto
          // pre-scan and this scan must veto legacy reuse, not be treated as
          // absent (mirrors the pre-scan's unreadable-candidate handling).
          legacyReuseVetoed = true;
        }
      }
    }

    if (alreadySavedSessionId === null) {
      await writeSessionNote(vaultPath, {
        session_id: newSessionId,
        topic_id: topicId,
        started_at: startedAt,
        ended_at: endedAt,
        duration_minutes: durationMinutes,
      }, savedNoteBody);
    }

    // #328 ordering. `rebuildHotAndIndex` regenerates `.palee/hot.md` and
    // `.palee/index.md` from the session files, so a throw there costs nothing
    // permanent — the next rebuild reconciles it. Retiring the draft first is what
    // made the failure unrecoverable: it destroyed the only marker that recovery was
    // still pending while leaving the derived views unwritten. The draft is therefore
    // retired last, once the canonical note exists and the views agree with it; if
    // the unlink itself fails the draft survives and the pass above recognises the
    // session it already produced instead of minting a second one.
    await rebuildUnderSessionLock(
      vaultPath,
      lock,
      preservedLegacyTopic !== null
        ? {
            preserveActiveTopicId: preservedLegacyTopic,
            ...(resetPreservedActiveStart ? { resetPreservedActiveStart: true } : {}),
          }
        : undefined
    );
    // #655 — a Save that wrote or reused a session but whose unlink was skipped
    // still knows which session the draft resolved to. Hand it to the caller's
    // skip callback so the machine summary can name it; a discard has none.
    const resolvedSessionId = alreadySavedSessionId ?? newSessionId;
    return deleteSessionNote(vaultPath, draftPath, draftFingerprint, (reason) => {
      onSkip?.(reason, resolvedSessionId);
    });
  }

  if (action === 'resume') {
    // Keep draft for resumption — resolved by choice.
    return true;
  }

  // Unreachable: `DraftRecoveryAction` is a closed union and every member returned
  // above. A new member is a compile error here rather than a silent unresolved
  // draft, which is a stronger guarantee than a fallback statement could give.
  const unhandledAction: never = action;
  throw new Error(`Unhandled draft recovery action: ${String(unhandledAction)}`);
}

/**
 * Retrieves all active draft checkpoints matching a specific topic ID.
 *
 * @param vaultPath - Vault root path
 * @param topicId - Topic ID
 * @returns Array of matching draft records with path, started_at timestamp, body, and full-note fingerprint
 * @remarks Filters all existing draft checkpoints by `topic_id`.
 * @example
 * ```typescript
 * const topicDrafts = getTopicDrafts('/vault', 'topic-123');
 * ```
 */
export function getTopicDrafts(vaultPath: string, topicId: string): Array<{ path: string; started_at: string; body: string; fingerprint: string }> {
  const drafts = getDrafts(vaultPath);
  const matches: Array<{ path: string; started_at: string; body: string; fingerprint: string }> = [];
  for (const draftPath of drafts) {
    try {
      const content = fs.readFileSync(draftPath, 'utf8');
      const { frontmatter, body } = parseFrontmatter(content);
      if (frontmatter && frontmatter.topic_id === topicId) {
        matches.push({
          path: draftPath,
          started_at: (frontmatter.started_at as string) || '',
          body,
          fingerprint: computeFingerprint(content),
        });
      }
    } catch {
      // ignore read errors
    }
  }
  return matches;
}

/**
 * Prefix every consumed-checkpoint marker line starts with.
 *
 * @remarks
 * One writer and two readers share this format — `session end` and `save` record it,
 * `recoverDraft`'s retry match and {@link getConsumedDraftPaths} parse it — so the
 * shape lives in one place instead of being spelled at each site.
 */
const CHECKPOINT_MARKER_PREFIX = 'Draft checkpoint: ';

/**
 * Formats the marker line a completed session note records for the draft revision it consumed.
 *
 * @param draftFileName - Basename of the draft checkpoint file
 * @param fingerprint - Full-note fingerprint of the revision that was consumed
 * @returns The marker line, without a trailing newline
 */
export function formatCheckpointMarker(draftFileName: string, fingerprint: string): string {
  return `${CHECKPOINT_MARKER_PREFIX}${draftFileName} [fingerprint: ${fingerprint}]`;
}

/** Prefix that begins a versioned marker line for one draft file. */
export function checkpointMarkerPrefix(draftFileName: string): string {
  return `${CHECKPOINT_MARKER_PREFIX}${draftFileName} [fingerprint: `;
}

/**
 * Reads the draft checkpoints a completed session note records as consumed.
 *
 * @param vaultPath - Vault root path
 * @param sessionId - Canonical session ID whose note should be read
 * @returns The checkpoint paths and the exact revisions the note recorded
 * @remarks
 * The inverse of what `session end` / `save` write: every versioned
 * `Draft checkpoint: <filename> [fingerprint: <sha256>]` line in the note body,
 * as a path inside `.palee/sessions/` plus that recorded fingerprint. A legacy
 * path-only marker is not returned — it carries no revision, so a caller cannot
 * verify that the file on disk is still the one the note consumed. Names with a
 * path separator are skipped: a marker names a basename, and a hand-edited note
 * must not be able to point an unlink outside the sessions directory.
 */
export function getRecordedDraftCheckpoints(
  vaultPath: string,
  sessionId: string
): Array<{ path: string; fingerprint: string }> {
  if (!isValidSessionId(sessionId)) return [];
  const sessionsDir = getSessionsDir(vaultPath);
  const notePath = path.resolve(sessionsDir, `${sessionId}.md`);
  // Guard the read: a direct caller must not parse a linked note outside the
  // vault and receive checkpoint metadata from it.
  assertContainedInVault(vaultPath, notePath);
  const { frontmatter, body, error } = parseSessionNote(fs.readFileSync(notePath, 'utf8'));
  // A malformed note has no trustworthy checkpoint list. Returning an empty list
  // would report "the note names no checkpoints" for a note this build could not
  // read; the caller's partial-import path is the honest outcome.
  if (error !== undefined) {
    throw new Error(`Unreadable session note ${sessionId}: malformed frontmatter`);
  }
  if (!isConfirmedSession(frontmatter) || frontmatter.status !== 'completed') return [];
  const recorded: Array<{ path: string; fingerprint: string }> = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(CHECKPOINT_MARKER_PREFIX) || !line.endsWith(']')) continue;
    const rest = line.slice(CHECKPOINT_MARKER_PREFIX.length);
    const match = /^(.+?) \[fingerprint: ([a-f0-9]{64})\]$/.exec(rest);
    const name = match?.[1];
    const fingerprint = match?.[2];
    if (!name || !fingerprint) continue;
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue;
    recorded.push({ path: path.join(sessionsDir, name), fingerprint });
  }
  return recorded;
}

/** A legacy path-only marker line for one draft file, with no revision attached. */
export function checkpointMarkerLine(draftFileName: string): string {
  return `${CHECKPOINT_MARKER_PREFIX}${draftFileName}`;
}

/**
 * Whether a trimmed body line is a versioned marker for the supplied draft file.
 *
 * @param line - One trimmed line of a session note body
 * @param draftFileName - Basename of the draft checkpoint the marker should name
 * @returns `true` when the line is the marker prefix followed by lowercase hex and `]`
 */
export function isVersionedCheckpointMarker(line: string, draftFileName: string): boolean {
  const prefix = checkpointMarkerPrefix(draftFileName);
  if (!line.startsWith(prefix) || !line.endsWith(']')) return false;
  // A full lowercase SHA-256, nothing shorter: `isHexFingerprint('a')` once accepted a
  // one-character "digest", which let a hand-edited marker pass as revision evidence.
  return /^[a-f0-9]{64}$/.test(line.slice(prefix.length, -1));
}

/**
 * Returns which supplied draft checkpoints a completed session already records as consumed.
 *
 * @param vaultPath - Vault root path
 * @param drafts - Scanned draft records carrying the fingerprint of the note as read,
 *   or, for callers that hold only paths, the paths themselves
 * @returns The subset of the supplied drafts that a completed session records as consumed
 * @remarks
 * Consumed checkpoints are recorded in the session note body as
 * `Draft checkpoint: <filename> [fingerprint: <sha256>]`. A record is consumed when a
 * completed note carries that exact versioned line, so a checkpoint refreshed at the
 * same path with new content counts as unconsumed. Completed notes written before the
 * versioned form carry only `Draft checkpoint: <filename>`, and that path-only marker
 * still counts as consumed only when no confirmed note records a versioned line for
 * the filename at all: it cannot prove which revision was saved, so versioned evidence
 * anywhere in the vault outranks it, and re-saving is the more expensive mistake.
 *
 * Only a confirmed session — supported `palee_schema`, a non-draft `session_id` — can
 * prove consumption, matching the eligibility rule recovery and the derived views
 * apply. A note this build does not claim as canonical session history is not
 * evidence that a draft was saved (#565 review).
 *
 * A caller that supplies paths alone has no revision to compare, so any marker for
 * that filename counts as consumed; that is the contract this helper shipped with,
 * and it stays available because the helper is part of the exported storage surface.
 *
 * @param options - `strictRevision` drops the legacy fallback entirely: only an
 * exact versioned match counts, applied by the session-start leftover gate so a
 * path-only marker never authorizes deleting a draft (#655).
 */
/** Consumption outcome for draft checkpoints: confirmed vs. legacy-evidence-uncertain. */
export interface DraftConsumptionState {
  /** Drafts whose consumption is proven by a versioned marker (or fully-checked legacy match) */
  consumed: Set<string>;
  /**
   * Fingerprinted drafts with only a readable legacy path-only marker while
   * some candidate note could not be checked. They must not be treated as fresh
   * checkpoints (start time/retirement) nor as confirmed consumed.
   */
  uncertain: Set<string>;
}

export function getConsumedDraftPathsState(vaultPath: string, draftPaths: readonly string[], options?: { strictRevision?: boolean; maxCandidateBytes?: number }): DraftConsumptionState;
export function getConsumedDraftPathsState(vaultPath: string, drafts: readonly { path: string; fingerprint: string }[], options?: { strictRevision?: boolean; maxCandidateBytes?: number }): DraftConsumptionState;
export function getConsumedDraftPathsState(
  vaultPath: string,
  drafts: readonly string[] | readonly { path: string; fingerprint: string }[],
  options?: { strictRevision?: boolean; maxCandidateBytes?: number }
): DraftConsumptionState {
  const records = (drafts as readonly (string | { path: string; fingerprint: string })[]).map(
    (draft): { path: string; fingerprint: string | null } =>
      typeof draft === 'string' ? { path: draft, fingerprint: null } : draft
  );
  const draftMarkers = new Map(records.map((draft) => [path.basename(draft.path), draft]));
  const consumed = new Set<string>();
  const uncertain = new Set<string>();
  if (draftMarkers.size === 0) return { consumed, uncertain };
  const sessionsDir = getSessionsDir(vaultPath);
  if (!fs.existsSync(sessionsDir)) return { consumed, uncertain };
  // Versioned evidence is weighed across every confirmed note before a legacy
  // path-only marker is trusted. An older note may carry the path-only line while a
  // newer one records a different revision of the same file; deciding note-by-note
  // would let the older marker win purely by being read first.
  const exactRevision = new Set<string>();
  const anyVersioned = new Set<string>();
  const legacyMarkerSeen = new Set<string>();
  const pathOnlySeen = new Set<string>();
  let incompleteCandidateEvidence = false;
  for (const file of fs.readdirSync(sessionsDir).sort()) {
    if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
    try {
      const snapshot = readNoteSnapshot(
        vaultPath,
        path.join(sessionsDir, file),
        options?.maxCandidateBytes ?? MAX_NOTE_SOURCE_BYTES
      );
      if (snapshot === null || sessionFrontmatterExceedsCap(snapshot.content)) {
        incompleteCandidateEvidence = true;
        continue;
      }
      const parsedCandidate = parseSessionNote(snapshot.content);
      if (parsedCandidate.error !== undefined) {
        incompleteCandidateEvidence = true;
        continue;
      }
      const { frontmatter, body } = parsedCandidate;
      if (!isConfirmedSession(frontmatter) || frontmatter.status !== 'completed') continue;
      const bodyLines = body.split(/\r?\n/).map((line) => line.trim());
      for (const [name, draft] of draftMarkers) {
        const marker = checkpointMarkerLine(name);
        if (draft.fingerprint === null) {
          // A path-only caller has no revision to match: any marker naming this file
          // counts, which is the behaviour this helper shipped with.
          if (body.includes(marker)) pathOnlySeen.add(draft.path);
          continue;
        }
        if (bodyLines.includes(formatCheckpointMarker(name, draft.fingerprint))) exactRevision.add(draft.path);
        if (bodyLines.some((line) => isVersionedCheckpointMarker(line, name))) anyVersioned.add(draft.path);
        if (bodyLines.includes(marker)) legacyMarkerSeen.add(draft.path);
      }
    } catch {
      // An unreadable completed note cannot prove that this draft was consumed,
      // and it also cannot prove the legacy fallback is safe to use.
      incompleteCandidateEvidence = true;
    }
  }
  // #655 — the strict revision mode exists for the session-start leftover
  // gate: only a versioned marker naming this draft's exact current fingerprint
  // proves consumption there. A legacy path-only marker cannot say which
  // revision was consumed, so it must never authorize deleting a draft.
  // For fingerprinted drafts, an unreadable or unparseable candidate also
  // disables the legacy fallback: one skipped note could have recorded another
  // revision, and padding it past the read cap must not make an older legacy
  // marker look authoritative again. Exact versioned matches and the separate
  // path-only caller contract are unaffected.
  const strictRevision = options?.strictRevision === true;
  for (const draft of records) {
    if (draft.fingerprint === null) {
      if (!strictRevision && pathOnlySeen.has(draft.path)) consumed.add(draft.path);
      continue;
    }
    if (exactRevision.has(draft.path)) {
      consumed.add(draft.path);
      continue;
    }
    if (
      !strictRevision &&
      legacyMarkerSeen.has(draft.path) &&
      !anyVersioned.has(draft.path)
    ) {
      if (incompleteCandidateEvidence) {
        // Legacy marker seen, but a skipped candidate could have recorded another
        // revision. Keep it out of `consumed`, but surface it as uncertain so
        // session end neither uses its old start nor retires it as new.
        uncertain.add(draft.path);
      } else {
        consumed.add(draft.path);
      }
    }
  }
  return { consumed, uncertain };
}

/** Convenience wrapper returning only the confirmed-consumed set. */
export function getConsumedDraftPaths(vaultPath: string, draftPaths: readonly string[], options?: { strictRevision?: boolean; maxCandidateBytes?: number }): Set<string>;
export function getConsumedDraftPaths(vaultPath: string, drafts: readonly { path: string; fingerprint: string }[], options?: { strictRevision?: boolean; maxCandidateBytes?: number }): Set<string>;
export function getConsumedDraftPaths(
  vaultPath: string,
  drafts: readonly string[] | readonly { path: string; fingerprint: string }[],
  options?: { strictRevision?: boolean; maxCandidateBytes?: number }
): Set<string> {
  return getConsumedDraftPathsState(vaultPath, drafts as readonly string[], options).consumed;
}

/**
 * Deletes draft checkpoints matching a specific topic ID.
 *
 * @param vaultPath - Vault root path
 * @param topicId - Topic ID
 * @param draftPaths - Optional allow-list of the exact draft paths to delete — the
 *   checkpoints the caller's session recorded as consumed
 * @param expectedFingerprints - Optional scanned fingerprints keyed by draft path
 * @returns `deleted` paths, `errors` for failures, and `retained` entries naming the
 *   drafts left on disk and why: `locked` (a live writer holds the target),
 *   `fingerprint_mismatch` (the note changed after the caller scanned it), or
 *   `not_a_draft` (the listed path no longer names a checkpoint of `topicId`)
 * @remarks
 * When `draftPaths` is supplied, only those files are deleted (#565 P3-02): a
 * same-topic draft that appeared after the caller's scan — a concurrent
 * `session draft` on the topic — was never consumed by the caller's session and
 * must survive for the session that holds it. Without the list the historical
 * behavior stands: every same-topic draft present now is deleted. Each listed
 * path is still verified to be a draft of `topicId` before the unlink — a completed
 * session note named by the caller is retained, never unlinked.
 *
 * A draft whose target lock is held by a live writer is left in place
 * (`deleteSessionNote` yields) and reported in `retained`, never counted as deleted
 * or as an error. With `expectedFingerprints`, the full-note fingerprint is checked
 * under that lock; changed drafts and paths without a supplied fingerprint are
 * retained. A listed draft that is already gone is counted as deleted — the goal
 * state holds — while other read errors (EACCES), parse errors, and unlink errors
 * are captured in the returned `errors` array rather than swallowed silently.
 * @example
 * ```typescript
 * const { deleted, errors } = deleteTopicDrafts('/vault', 'topic-123');
 * if (errors.length > 0) { console.warn('Cleanup warnings:', errors); }
 * ```
 */
export function deleteTopicDrafts(
  vaultPath: string,
  topicId: string,
  draftPaths?: readonly string[],
  expectedFingerprints?: ReadonlyMap<string, string>
): {
  deleted: string[];
  errors: Array<{ path: string; error: Error }>;
  retained: Array<{ path: string; reason: 'locked' | 'fingerprint_mismatch' | 'not_a_draft' | 'unverified' }>;
} {
  const scopedPaths = draftPaths ? [...new Set(draftPaths)].sort() : null;
  const drafts = scopedPaths ?? getDrafts(vaultPath);
  const deleted: string[] = [];
  const errors: Array<{ path: string; error: Error }> = [];
  const retained: Array<{ path: string; reason: 'locked' | 'fingerprint_mismatch' | 'not_a_draft' | 'unverified' }> = [];

  for (const draftPath of drafts) {
    const expectedFingerprint = expectedFingerprints?.get(draftPath);
    if (expectedFingerprints && expectedFingerprint === undefined) {
      // A listed path with no scanned fingerprint cannot be verified, so it is not
      // deleted — and it is reported, so "cleanup left it" never looks like "cleanup
      // succeeded" to the caller.
      retained.push({ path: draftPath, reason: 'unverified' });
      continue;
    }
    let content: string;
    try {
      // The completion note certifies only itself; a checkpoint it names can
      // have become an external link since. Refuse the read before opening it.
      assertContainedInVault(vaultPath, draftPath);
      content = fs.readFileSync(draftPath, 'utf8');
    } catch (err: unknown) {
      // A listed draft that is already gone is the goal state, not a failure: a
      // concurrent run — or the session that owned it — removed it between the
      // caller's scan and this cleanup. `deleteSessionNote` already reports an
      // absent target as deleted; this applies the same rule one step earlier.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        deleted.push(draftPath);
      } else {
        errors.push({ path: draftPath, error: err as Error });
      }
      continue;
    }
    try {
      const parsedDraft = parseFrontmatter(content);
      const { frontmatter } = parsedDraft;
      if (parsedDraft.error !== undefined) {
        // A checkpoint that became unparseable between the scan and this cleanup is a
        // cleanup failure, not a retention: the documented outcome is the partial-
        // failure channel ("manual cleanup may be needed"), not a notice that calls a
        // damaged file "no longer a checkpoint".
        errors.push({ path: draftPath, error: new Error(parsedDraft.error) });
        continue;
      }
      // A listed path must still be a checkpoint of this topic. The historical
      // re-scan got that guard from `getDrafts`' `DRAFT-S-*.md` filter, which an
      // allow-list bypasses; without it a caller could name a completed session
      // note and have it unlinked. A draft written without a `status` key stays
      // eligible — the filename is what identifies a checkpoint there — but a note
      // that says it is completed never is.
      const isDraftFile = path.basename(draftPath).startsWith('DRAFT-S-') && draftPath.endsWith('.md');
      if (!frontmatter || frontmatter.topic_id !== topicId || !isDraftFile || frontmatter.status === 'completed') {
        retained.push({ path: draftPath, reason: 'not_a_draft' });
        continue;
      }
      let skipReason: 'locked' | 'fingerprint_mismatch' | null = null;
      const removed = deleteSessionNote(vaultPath, draftPath, expectedFingerprint, (reason) => {
        skipReason = reason;
      });
      if (removed) {
        deleted.push(draftPath);
      } else {
        retained.push({ path: draftPath, reason: skipReason ?? 'locked' });
      }
    } catch (err: unknown) {
      errors.push({ path: draftPath, error: err as Error });
    }
  }

  return { deleted, errors, retained };
}

