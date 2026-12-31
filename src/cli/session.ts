import { acquireSessionState, captureActiveSessionState, captureHotMemoryExpectation, rebuildUnderSessionLock, isConfirmedSession, sessionStateGuard } from '../storage/hot-index';
import { isValidSessionId, parseSessionNote, sessionNoteState } from '../storage/sessions';
import { getRecordedDraftCheckpoints } from '../storage/drafts';
import type { Lock } from '../storage/lock';
import readline from 'readline';
import { loadConfig } from './config';
import { isJsonOutput, emitError } from './onboarding';
import { assertContainedInVault } from '../storage/containment';
import { errorEnvelope } from './json-contract';
import { resolveVaultTarget, vaultTargetFields } from './vault-echo';
import type { VaultTarget } from './vault-echo';
import {  sanitizeForDisplay, sanitizeMultilineForDisplay , stringifyMachineOutput } from './display-safety';
import { ExitCode, exitCodeFor } from './exit-codes';
/**
 * Session Command Handler
 * Manages learning sessions and session memory
 */

import { MAX_NOTE_SOURCE_BYTES } from '../storage/source-cap';
import fs from 'fs';
import path from 'path';
import {
  isContainmentError,
  loadTopicMetadata,
  getDrafts,
  getTopicDrafts,
  deleteTopicDrafts,
  resetHotMemory,
  updateHotMemory,
  readHotMemory,
  deriveHotState,
  resolveActiveTopic,
  computeFingerprint,
  writeSessionNote,
  writeDraftCheckpoint,
  generateSessionId,
  generateDraftId,
  recoverDraft,
  readActiveSession,
  writeActiveSession,
  clearActiveSession,
  getConsumedDraftPaths,
  hasCompletedSession,
  formatCheckpointMarker,
  parseFrontmatter,
} from '../storage';
import type { DerivedHotState, TopicMetadata } from '../storage';
// Imported from the module, not the barrel: this is the dependency probe, and
// routing it through `../storage` would add it to the package's re-export surface
// for a caller that has no use for it (ADR-0040).
import { ensureYamlRuntime } from '../storage/frontmatter';
import { normalizeTopicOption, resolveTopicQuery, normalizeTopicPath } from './topic-query';
import { DraftRecoveryAction, SessionOptions } from '../types';

/**
 * The outcome of deciding which topic a session action belongs to.
 *
 * @remarks
 * `not-found` and `ambiguous` are separate kinds because the learner needs a
 * different remedy for each: a typo is retyped, while a substring that several
 * topics share has to be narrowed to one of the listed candidates.
 */
export type SessionTopicOutcome =
  | { kind: 'topic'; topicId: string }
  | { kind: 'none' }
  | { kind: 'not-found'; query: string }
  | { kind: 'ambiguous'; query: string; candidates: TopicMetadata[] };

/** The two outcomes that are a refused `--topic` argument rather than a decision. */
type SessionTopicFailure = Extract<SessionTopicOutcome, { kind: 'not-found' | 'ambiguous' }>;

/**
 * Narrows a {@link SessionTopicOutcome} to the two kinds that must stop the action.
 *
 * @param outcome - The resolution to classify
 * @returns `true` when the argument named no topic or several of them
 */
function isSessionTopicFailure(outcome: SessionTopicOutcome): outcome is SessionTopicFailure {
  return outcome.kind === 'not-found' || outcome.kind === 'ambiguous';
}

/**
 * Resolves the active topic identifier for a study session, against the vault.
 *
 * @param vaultPath - Absolute path to Obsidian vault root
 * @param explicitTopic - Optional topic query passed explicitly via `--topic`
 * @returns The full resolution: a topic ID, or the reason the argument could not
 * be turned into one
 * @remarks
 * Session actions use {@link resolveTopicQuery} for ID and title matching.
 * An exact vault path precedes substring candidates. End can also recognize
 * the ID of a deleted topic from history before selecting a fuzzy candidate.
 *
 * When `--topic` is omitted, the canonical `active-session.md` marker decides and
 * `hot.md` is the fallback for vaults that predate it. The marker's topic is *not*
 * re-resolved: `active-session.md` is canonical, and refusing to end a session
 * because the note was deleted or renamed since the session started would destroy
 * real work. That value is only reachable through a value the learner was allowed
 * to store, which is exactly what the explicit path above now guarantees.
 * @example
 * ```typescript
 * const outcome = resolveSessionTopicResolution('/vault', 'topic-linear-algebra');
 * if (outcome.kind === 'topic') console.log(outcome.topicId);
 * ```
 */
function resolveSessionTopicResolution(
  vaultPath: string,
  explicitTopic?: string,
  options: { tolerateActiveTopic?: boolean; allowRecordedSessionRetry?: boolean } = {}
): SessionTopicOutcome {
  const trimmed = typeof explicitTopic === 'string' ? explicitTopic.trim() : '';
  if (trimmed.length > 0) {
    if (trimmed.toLowerCase() === '(none)') return { kind: 'none' };
    // WS6-006: a session records the topic's canonical id, so the query only
    // needs note identity — the metadata-only scan yields the identical
    // id/title/path values without reading or hashing a single body.
    const topics = loadTopicMetadata(vaultPath);
    const resolution = resolveTopicQuery(topics, trimmed);
    // An explicit ID must remain unambiguous even when it names the marker.
    const candidates = resolution.kind === 'ambiguous' ? resolution.candidates
      : resolution.kind === 'single' ? [resolution.topic] : [];
    const exact = candidates.some(t => t.palee_id === trimmed || t.title.toLowerCase() === trimmed.toLowerCase());
    if (!exact) {
      // Session actions must agree on the path printed by next/plan, even when
      // another ID happens to contain that path.
      const paths = topics.filter(t => normalizeTopicPath(t.path) === normalizeTopicPath(trimmed));
      if (paths.length > 1) return { kind: 'ambiguous', query: trimmed, candidates: paths };
      if (paths[0]) return { kind: 'topic', topicId: paths[0].palee_id };
      if (options.allowRecordedSessionRetry) {
        if (readActiveSession(vaultPath)?.topic_id === trimmed) return { kind: 'topic', topicId: trimmed };
        if (hasRecordedTopic(vaultPath, trimmed)) return { kind: 'topic', topicId: trimmed };
      }
    }
    if (resolution.kind === 'none') {
      // #313: an explicit `--topic` that names the in-flight session's stored
      // `active_topic` is tolerated for end/draft even when the note was
      // deleted or renamed since the session started. Refusing would discard
      // recorded work for the exact reason the omit path trusts `hot.md`
      // verbatim — and the match is only against a value the learner was
      // already allowed to store, so it cannot resurrect a phantom `start`.
      if (options.tolerateActiveTopic) {
        try {
          // The marker is the canonical in-progress state; hot.md is its derived
          // view and can already name a topic a partial `start` only began to
          // publish. A renamed/deleted note therefore still matches the marker.
          const markerTopic = readActiveSession(vaultPath)?.topic_id.trim();
          if (markerTopic && markerTopic === trimmed) return { kind: 'topic', topicId: markerTopic };
        } catch {
          // fall through to hot.md
        }
        try {
          const active = resolveActiveTopic(readHotMemory(vaultPath));
          if (active && active === trimmed) return { kind: 'topic', topicId: active };
        } catch {
          // fall through to not-found
        }
      }
      return { kind: 'not-found', query: trimmed };
    }
    if (
      !exact &&
      options.allowRecordedSessionRetry &&
      findPendingCompletion(vaultPath, trimmed, { anyCompletion: true })
    ) {
      // A completed record that can no longer authorize acknowledgement still
      // proves this topic has history: a substring of its id must never resolve
      // to a different live topic. An exact live match or a matching markerless
      // legacy owner (handled above) still resolves.
      return { kind: 'not-found', query: trimmed };
    }
    if (resolution.kind === 'ambiguous') {
      return { kind: 'ambiguous', query: trimmed, candidates: resolution.candidates };
    }
    return { kind: 'topic', topicId: resolution.topic.palee_id };
  }

  // No flag: the active-session marker is the canonical in-progress state, so it
  // decides before the derived hot.md view. A start interrupted between its two
  // writes leaves hot.md naming the new topic while the marker still names the
  // session that is actually in progress; binding an unqualified draft/end to
  // hot.md there would attach a checkpoint to the wrong topic or end the wrong
  // session. hot.md remains the fallback for vaults that predate the marker.
  try {
    const markerTopic = readActiveSession(vaultPath)?.topic_id.trim();
    if (markerTopic) return { kind: 'topic', topicId: markerTopic };
  } catch {
    // fall through to hot.md
  }
  try {
    const active = resolveActiveTopic(readHotMemory(vaultPath));
    return active ? { kind: 'topic', topicId: active } : { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
}

/**
 * Resolves the active topic identifier for a study session.
 *
 * @param vaultPath - Absolute path to Obsidian vault root
 * @param explicitTopic - Optional topic query passed explicitly via `--topic`
 * @returns The resolved topic ID, or `null` if none
 * @remarks Convenience wrapper over {@link resolveSessionTopicResolution} for
 * callers that only need the ID; use that function when the reason a `null` came
 * back has to be reported (a phantom `--topic` and a missing `active_topic` are
 * both `null` here but exit with different messages).
 * @example
 * ```typescript
 * const topic = resolveSessionTopic('/vault', 'topic-linear-algebra');
 * ```
 */
export function resolveSessionTopic(vaultPath: string, explicitTopic?: string): string | null {
  const outcome = resolveSessionTopicResolution(vaultPath, explicitTopic);
  return outcome.kind === 'topic' ? outcome.topicId : null;
}

/**
 * Reports a `--topic` argument that could not be resolved to one topic.
 *
 * @param outcome - The failed {@link SessionTopicOutcome}
 * @param jsonMode - Whether to emit the machine-readable form
 * @returns `true`; the caller returns after calling this
 * @remarks
 * Sets {@link ExitCode.Usage} (2) — a wrong or ambiguous argument is usage, not a
 * crash, and the same class `review`/`assess` already exit 2 for. Wording matches
 * `review` so the identical string produces the identical complaint whichever
 * command the learner typed it into; in JSON mode the same sentence travels in the
 * `error` field, as `progress --json` does.
 * @example
 * ```typescript
 * if (isSessionTopicFailure(outcome)) {
 *   reportUnresolvedSessionTopic(outcome, false);
 *   return;
 * }
 * ```
 */
function reportUnresolvedSessionTopic(outcome: SessionTopicFailure, jsonMode: boolean): true {
  if (outcome.kind === 'ambiguous') {
    const matches = outcome.candidates.map((c) => c.palee_id);
    if (jsonMode) {
      console.error(stringifyMachineOutput(errorEnvelope(`Multiple topics match: ${outcome.query}`, { matches })));
    } else {
      console.error(`Error: Multiple topics match "${outcome.query}":`);
      for (const candidate of outcome.candidates) {
        console.error(`  - ${sanitizeForDisplay(candidate.palee_id)}: ${sanitizeForDisplay(candidate.title)}`);
      }
      console.error('Please provide a more specific query.');
    }
    process.exitCode = ExitCode.Usage;
    return true;
  }

  if (jsonMode) {
    console.error(stringifyMachineOutput(errorEnvelope(`No topic found matching "${outcome.query}"`)));
  } else {
    console.error(`Error: No topic found matching "${outcome.query}"`);
  }
  process.exitCode = ExitCode.Usage;
  return true;
}

/**
 * Reports a `session end` that found no active session to record.
 *
 * @param jsonMode - Whether to emit the machine-readable form
 * @remarks
 * #442 (bug 2 / UX): an `end` with no active session must refuse rather than mint a
 * phantom `S-*` note, and the complaint must name the real condition. A wrong or
 * unresolvable `--topic` is still a Usage error (2) — the same class
 * {@link reportUnresolvedSessionTopic} exits for — but "no active session" is a
 * different remedy (start one) than "no such topic" (fix the argument).
 */
function reportNoActiveSession(jsonMode: boolean): void {
  if (jsonMode) {
    console.error(stringifyMachineOutput(errorEnvelope('no active session')));
  } else {
    console.error('Error: no active session. Run "palee session start" before "palee session end".');
  }
  process.exitCode = ExitCode.Usage;
}

/** Start can allocate a fresh ID when it cannot prove that the marker's path is free. */
function markerSessionState(vaultPath: string, sessionId: string): ReturnType<typeof sessionNoteState> {
  try {
    return sessionNoteState(vaultPath, sessionId);
  } catch {
    return 'occupied';
  }
}

/**
 * Reports draft cleanup failures and retained checkpoints in the current mode.
 *
 * @param errors - Unlink/read/parse failures from `deleteTopicDrafts`
 * @param retained - Checkpoints deliberately kept on disk, with the reason
 * @param warn - Collects or prints a warning for the current output mode
 * @remarks
 * One line per draft, naming the real cause: a learner told "locked" must not go
 * hunting for a process that does not exist, and a summary count alone never
 * says which checkpoint is still there. Both the filename and the diagnostic can
 * come from the vault, so both are sanitised before they reach a terminal.
 */
function reportDraftCleanup(
  errors: ReadonlyArray<{ path: string; error: Error }>,
  retained: ReadonlyArray<{ path: string; reason: 'locked' | 'fingerprint_mismatch' | 'not_a_draft' | 'unverified' }>,
  warn: (text: string) => void
): void {
  if (errors.length > 0) {
    warn(`⚠ Warning: Failed to clean up ${errors.length} draft(s) — manual cleanup may be needed.`);
    for (const entry of errors) {
      const failedName = sanitizeForDisplay(path.basename(entry.path));
      const diagnostic = sanitizeMultilineForDisplay(entry.error.message);
      warn(`⚠ Draft ${failedName} could not be cleaned up: ${diagnostic}`);
    }
  }
  for (const entry of retained) {
    const name = sanitizeForDisplay(path.basename(entry.path));
    if (entry.reason === 'locked') {
      warn(`⚠ Draft ${name} is locked by another process and was left in place. Run "palee session start -i" to Save or Discard it.`);
    } else if (entry.reason === 'fingerprint_mismatch') {
      warn(`⚠ Draft ${name} changed after this session recorded it and was left in place.`);
    } else if (entry.reason === 'unverified') {
      warn(`⚠ Draft ${name} could not be verified against this session's scan and was left in place.`);
    } else {
      warn(`⚠ Draft ${name} is no longer a checkpoint of this topic and was left in place.`);
    }
  }
}

/**
 * Acknowledges a session whose completion note is already on disk.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param topicId - Topic the completed note belongs to
 * @param sessionId - The completed session's canonical ID
 * @param jsonMode - Whether to emit the machine-readable document
 * @param warn - Collects or prints a warning for the current output mode
 * @param warnings - The run's warning list, surfaced in the JSON document
 * @param target - Resolved vault target, for the JSON payload's vault fields
 * @remarks
 * This is the one path a retried `session end` takes once its note exists: the
 * working memory is rebuilt with the ended topic cleared, and the marker is
 * removed only if it still names this session. The checkpoints the note names
 * are reported but never unlinked — the note records their markers, not their
 * notes, so they stay for `session start --interactive` to Save or Discard.
 */
async function acknowledgeRecordedSession(
  vaultPath: string,
  stateLock: Lock,
  topicId: string,
  sessionId: string,
  jsonMode: boolean,
  warn: (text: string) => void,
  warnings: string[],
  target: VaultTarget,
  exactRetry = false
): Promise<void> {
  // A markerless vault keeps its active topic only in hot.md. Acknowledging an
  // unrelated completed topic must not erase it: the rebuild derives
  // active_topic from the absent marker, so capture the legacy state first and
  // restore it once the acknowledgement is done.
  let legacyActiveTopic: string | null = null;
  try {
    if (readActiveSession(vaultPath) === null) {
      const active = resolveActiveTopic(readHotMemory(vaultPath));
      if (active && (exactRetry || active !== topicId)) {
        legacyActiveTopic = active;
      }
    }
  } catch {
    // Nothing provable to preserve.
  }

  // Acknowledging a recorded end must not retire the checkpoints its note
  // names. The note records each checkpoint's marker, not its notes, so an
  // unchanged checkpoint may be the only copy of the learner's text; the old
  // acknowledgment left it in place for Save recovery. Enumerate and contain
  // them before the rebuild below: a containment refusal must leave the
  // projections and the marker untouched rather than fail after the write.
  const leftInPlace: string[] = [];
  let recordedReadError: Error | null = null;
  try {
    const recorded = getRecordedDraftCheckpoints(vaultPath, sessionId);
    for (const entry of recorded) {
      // The note can name a checkpoint that was already removed (a completed
      // Save); only still-existing checkpoints are reported.
      assertContainedInVault(vaultPath, entry.path);
      if (!fs.existsSync(entry.path)) continue;
      leftInPlace.push(sanitizeForDisplay(path.basename(entry.path)));
    }
  } catch (err: unknown) {
    if (isContainmentError(err)) throw err;
    recordedReadError = asError(err);
  }

  // One rebuild writes the post-end state, bound to this session instance: a
  // newer same-topic start may already own the marker, and its projection must
  // survive an older end that lost that race. `last_session` is re-derived from
  // the scan (the completed note is the newest session).
  await rebuildUnderSessionLock(vaultPath, stateLock, {
    endingTopicId: topicId,
    endingSessionId: sessionId,
    ...(legacyActiveTopic !== null ? { preserveActiveTopicId: legacyActiveTopic } : {}),
  });

  // Report the checkpoints left for Save recovery; a read failure is the same
  // partial-import signal the normal end raises.
  const consumedDraftNames: string[] = [];
  if (recordedReadError !== null) {
    process.exitCode = ExitCode.PartialImport;
    warn(
      `⚠ Warning: the completed session's note could not be read to list its checkpoints ` +
        `(${sanitizeMultilineForDisplay(recordedReadError.message)}).`
    );
  }
  for (const name of leftInPlace) {
    warn(
      `⚠ Draft ${name} was left in place: the completion note records only its checkpoint marker, not its notes.`
    );
  }

  {
    const clearResult = await clearActiveSession(vaultPath, sessionId);
    if (clearResult === 'locked') {
      warn(
        '⚠ Warning: the active-session marker is locked by another process and was left in place; a later "session end" will clear it.'
      );
    }
  }

  const sessionPath = path.join(vaultPath, '.palee', 'sessions', `${sessionId}.md`);
  if (jsonMode) {
    console.log(stringifyMachineOutput({
      status: 'already_recorded',
      session_id: sessionId,
      topic_id: topicId,
      session_path: path.relative(vaultPath, sessionPath),
      consumed_drafts: consumedDraftNames,
      warnings,
      ...vaultTargetFields(target),
      message: `Session already recorded: ${sessionId}`,
    }));
    return;
  }

  console.log(`✓ Session already recorded: ${sessionId}`);
  console.log(`  Path: ${path.relative(vaultPath, sessionPath)}`);
  for (const name of consumedDraftNames) {
    console.log(`✓ Consumed draft ${sanitizeForDisplay(name)}`);
  }
  console.log('✓ Working memory (hot.md) and index (index.md) updated.');
}

/**
 * Finds the completed note behind a hot.md's `last_session` when that view no
 * longer describes a live session for `topicId`.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param topicId - Topic the caller is trying to end
 * @returns The completed session ID, or `null` when hot.md does not link one
 * @remarks
 * After an interrupted `session end` retired its marker, or after a later
 * `session start` replaced it, `hot.md` can still name the completed session as
 * `last_session` while `active_topic` names something else. That is a durable
 * note whose end was never acknowledged, not a live session, so the caller can
 * report it instead of minting a second note. A hot.md whose `active_topic` is
 * null is not evidence of anything: that is the state a finished end leaves, and
 * a repeated end there must still refuse.
 */
function findRecordedSessionBehindHot(vaultPath: string, topicId: string): string | null {
  const hot = readHotMemory(vaultPath);
  const fm = hot.frontmatter;
  if (!fm) return null;
  const activeTopic = resolveActiveTopic(hot);
  // The link only means "displaced" while hot.md points at another topic; a
  // cleared active_topic is the normal post-end state and must not turn every
  // repeated end into a success.
  if (!activeTopic || activeTopic === topicId) return null;
  // A whitespace-padded value is the same recorded ID: trim before the identity
  // lookup so a padded link cannot send the caller into the fuzzy topic rung.
  const lastSessionId = typeof fm.last_session === 'string' ? fm.last_session.trim() : '';
  if (!lastSessionId) return null;
  // A missing, unreadable or malformed note is not "no completed session" unless
  // the file is actually absent. `completedSessionTopic` keeps those outcomes
  // distinct: ENOENT returns null, every other read failure throws.
  return completedSessionTopic(vaultPath, lastSessionId) === topicId ? lastSessionId : null;
}

/** Returns `.palee/sessions`, refusing a linked directory before enumeration. */
function containedSessionsDir(vaultPath: string): string {
  const sessionsDir = path.join(vaultPath, '.palee', 'sessions');
  assertContainedInVault(vaultPath, sessionsDir);
  return sessionsDir;
}

/** Returns hot.md's active topic, trimmed, or `''` when it names none. */
function hotActiveTopic(vaultPath: string): string {
  try {
    const frontmatter = readHotMemory(vaultPath).frontmatter;
    return frontmatter && typeof frontmatter.active_topic === 'string'
      ? frontmatter.active_topic.trim()
      : '';
  } catch {
    return '';
  }
}

/**
 * Returns every draft checkpoint a completed note records whose on-disk revision
 * still matches the recorded fingerprint.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param sessionId - Completed session ID whose note lists the markers
 * @param topicId - Topic the checkpoint must still name
 * @returns The retained checkpoint filenames, in the note's marker order
 * @remarks
 * The revision is the identity: a checkpoint refreshed since the note names a
 * newer session's work, and a same-path rewrite must not resurrect the old link.
 * A checkpoint left in place because a live writer held its lock is unchanged,
 * so it still matches.
 */
function retainedCheckpointNames(vaultPath: string, sessionId: string, topicId: string): string[] {
  const recorded = getRecordedDraftCheckpoints(vaultPath, sessionId);
  const names: string[] = [];
  for (const entry of recorded) {
    try {
      const name = path.basename(entry.path);
      if (!name.startsWith('DRAFT-S-') || !name.endsWith('.md')) continue;
      assertContainedInVault(vaultPath, entry.path);
      const content = fs.readFileSync(entry.path, 'utf8');
      const { frontmatter } = parseFrontmatter(content);
      // A completed note is not a checkpoint, whatever its filename says.
      if (frontmatter?.status === 'completed') continue;
      if (frontmatter?.topic_id === topicId && computeFingerprint(content) === entry.fingerprint) {
        names.push(name);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      // Containment refusals always stop recovery. Another read error on a
      // later checkpoint keeps the revisions already proven earlier in the
      // note, mirroring the old short-circuit at the first retained match.
      if (!isContainmentError(error) && names.length > 0) break;
      throw error;
    }
  }
  return names;
}

/**
 * Distinguishes a draft Save from a `session end` completion record.
 *
 * @param body - The note body after its frontmatter
 * @param retainedNames - Filenames of the retained checkpoints the note records
 * @returns `true` when the note is `recoverDraft`'s Save of one of those drafts
 * @remarks `recoverDraft` writes the draft's own body - whose first line is the
 * generated `# Draft Session: <id>` heading - under the `# Session:` envelope,
 * while `session end` writes a `Completed learning session` summary. When both
 * notes record a shared retained revision, a topic retry acknowledges the end.
 */
function isDraftSaveNote(body: string, retainedNames: readonly string[]): boolean {
  // Scan line by line rather than with a nested quantifier: a run of blank
  // lines after a non-matching heading must stay linear in the input size.
  const lines = body.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && (lines[index] ?? '').trim() === '') index += 1;
  const sessionLine = lines[index];
  if (sessionLine === undefined || !sessionLine.trimStart().startsWith('# Session:')) return false;
  index += 1;
  while (index < lines.length && (lines[index] ?? '').trim() === '') index += 1;
  const heading = lines[index];
  const headingPrefix = '# Draft Session: ';
  if (heading === undefined) return false;
  const trimmedHeading = heading.trimStart();
  if (!trimmedHeading.startsWith(headingPrefix)) return false;
  const stem = trimmedHeading.slice(headingPrefix.length).trim();
  return stem.length > 0 && !/\s/.test(stem) && retainedNames.includes(`${stem}.md`);
}

/**
 * Returns the topic of a completed session note, or `null` when the ID is not one.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param sessionId - Canonical session ID to read
 * @returns The note's `topic_id` when it is a completed session
 */
function completedSessionTopic(vaultPath: string, sessionId: string): string | null {
  if (!isValidSessionId(sessionId)) return null;
  try {
    const notePath = path.join(vaultPath, '.palee', 'sessions', `${sessionId}.md`);
    assertContainedInVault(vaultPath, notePath);
    const { frontmatter, error } = parseSessionNote(fs.readFileSync(notePath, 'utf8'));
    // Invalid YAML is a failed read, never evidence that the note is something
    // other than a completion. Callers need to see the uncertainty so they can
    // preserve drafts and refuse a fuzzy action instead of writing.
    if (error !== undefined) {
      throw new Error(`Unreadable session note ${sessionId}: malformed frontmatter`);
    }
    return isConfirmedSession(frontmatter) && frontmatter.session_id === sessionId &&
      frontmatter.status === 'completed' && typeof frontmatter.topic_id === 'string'
      ? frontmatter.topic_id : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Normalizes a caught value without assuming it is an `Error`. */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// History can identify the requested topic without authorizing acknowledgement.
// The end handler checks displacement and live legacy ownership separately.
function hasRecordedTopic(vaultPath: string, query: string): boolean {
  // The direct link is checked first and on its own: a confirmed match establishes
  // identity without a full scan, so a later unreadable note cannot turn a proven
  // retry into a fuzzy match. Only the link's failure is retained for later.
  let failure: Error | undefined;
  try {
    const raw = readHotMemory(vaultPath).frontmatter?.last_session;
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id && completedSessionTopic(vaultPath, id) === query) return true;
  } catch (error) {
    failure = asError(error);
  }
  // Independent retained evidence can establish identity even when the direct
  // read failed. Incomplete history without a match blocks fuzzy selection.
  try {
    if (findPendingCompletion(vaultPath, query)) return true;
  } catch (error) {
    failure ??= asError(error);
  }
  if (failure) throw failure;
  return false;
}

/** A retained revision outranks a newer Save that moved last_session. */
function findPendingCompletion(
  vaultPath: string,
  topicId: string,
  options: { anyCompletion?: boolean; directId?: string | null } = {}
): string | null {
  const dir = containedSessionsDir(vaultPath);
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return options.directId ?? null;
    throw error;
  }
  let best: { id: string; started: number; isSave: boolean; retained: string[] } | null = null;
  let readFailure: Error | undefined;
  for (const file of files.sort()) {
    if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
    // A matching completion protects drafts even if its historical filename
    // cannot be passed back through --session (for example, a trailing space).
    const id = file.slice(0, -'.md'.length);
    if (!options.anyCompletion && !isValidSessionId(id)) continue;
    const note = path.join(dir, file);
    assertContainedInVault(vaultPath, note);
    // A broken note can sort on either side of a retained completion. Finish
    // ranking readable history before falling back to the direct link.
    let content: string;
    try {
      content = fs.readFileSync(note, 'utf8');
    } catch (error) {
      readFailure ??= new Error(
        `Unreadable session note ${sanitizeForDisplay(id)}: ${sanitizeForDisplay(asError(error).message)}`
      );
      continue;
    }
    const { frontmatter: fm, error, body } = parseSessionNote(content);
    if (error !== undefined) {
      readFailure ??= new Error(`Unreadable session note ${sanitizeForDisplay(id)}: malformed frontmatter`);
      continue;
    }
    if (!isConfirmedSession(fm) || fm.session_id !== id || fm.status !== 'completed' || fm.topic_id !== topicId) continue;
    if (options.anyCompletion) return id;
    let retained: string[];
    try {
      retained = retainedCheckpointNames(vaultPath, id, topicId);
    } catch (error) {
      // A denied checkpoint read on one completion must not hide a valid
      // retained match in another; containment refusals stay fail-closed.
      if (isContainmentError(error)) throw error;
      readFailure ??= asError(error);
      continue;
    }
    const parsed = Date.parse(String(fm.started_at));
    const started = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    if (retained.length === 0) continue;
    const isSave = isDraftSaveNote(body, retained);
    if (best === null) {
      best = { id, started, isSave, retained };
    } else {
      const previous: { id: string; started: number; isSave: boolean; retained: string[] } = best;
      let sharesRetained = false;
      for (const previousName of previous.retained) {
        if (retained.includes(previousName)) { sharesRetained = true; break; }
      }
      if (sharesRetained && isSave !== previous.isSave) {
        // Two completions share a retained revision: one is the original
        // interrupted end, the other a Save that could not retire its draft.
        // Acknowledge the end record; the Save wins only when no end exists.
        if (!isSave) best = { id, started, isSave, retained };
      } else if (started >= previous.started) {
        best = { id, started, isSave, retained };
      }
    }
  }
  if (best) return best.id;
  if (options.directId) return options.directId;
  if (readFailure) throw readFailure;
  return null;
}

/**
 * Retires the consumed checkpoint leftovers a completed `session end` could not
 * clean up — its target lock was held, or the draft changed during the pass.
 *
 * @param vaultPath - Absolute path to the vault root
 * @param draftPaths - Scanned draft checkpoint paths, in `getDrafts` order
 * @returns The paths still unresolved after the attempt, in input order
 *
 * @remarks
 * #655 — a non-interactive `session start` used to refuse on every leftover
 * draft, including one a completed session already recorded under its exact
 * revision, trapping the learner behind a decision they had already made with
 * no menu in reach. Evidence is **strict**: only a versioned marker naming the
 * draft's current fingerprint counts, never a legacy path-only marker, which
 * cannot say which revision it consumed
 * (`getConsumedDraftPaths(..., { strictRevision: true })`).
 *
 * #655 review — a marker proves the checkpoint was recorded, not that its notes
 * were copied: `session end` writes only a summary plus markers, so unlinking
 * here used to destroy the only copy of the notes. Retirement therefore goes
 * through `recoverDraft(..., 'save')`, which reuses a marked session only when
 * that note actually carries the draft notes and otherwise writes a new
 * session carrying them, then removes the draft under the target's own lock and
 * fingerprint. If the save or the unlink cannot complete, the draft stays
 * unresolved and still blocks the start — the same refusal as before, with
 * nothing deleted on a guess. Interactive starts do not call this gate: their
 * menu must still offer Save/Discard/Resume for a session-end checkpoint.
 */
function readDraftSnapshotForGate(vaultPath: string, draftPath: string): string | null {
  try {
    assertContainedInVault(vaultPath, draftPath);
    // lstat before open plus O_NOFOLLOW|O_NONBLOCK plus identity check: a FIFO,
    // link or device swapped in after the scan must neither block open() nor be
    // followed, and O_NONBLOCK is the only thing that keeps a FIFO open from
    // hanging until a writer connects (O_NOFOLLOW is 0 on win32).
    const before = fs.lstatSync(draftPath);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    const openFlags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(draftPath, openFlags);
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.size > MAX_NOTE_SOURCE_BYTES ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino
      ) {
        return null;
      }
      const buffer = Buffer.allocUnsafe(MAX_NOTE_SOURCE_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const read = fs.readSync(fd, buffer, total, buffer.length - total, null);
        if (read === 0) break;
        total += read;
      }
      if (total > MAX_NOTE_SOURCE_BYTES) return null;
      return buffer.toString('utf8', 0, total);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Includes a containment refusal (a link resolving outside the vault): the
    // gate reads nothing and leaves the draft unresolved for the refusal below.
    return null;
  }
}

async function retireConsumedDraftLeftovers(vaultPath: string, draftPaths: string[]): Promise<string[]> {
  if (draftPaths.length === 0) return draftPaths;
  const records: Array<{ path: string; fingerprint: string }> = [];
  for (const draftPath of draftPaths) {
    // An unreadable, linked, special or oversized draft has no provable
    // revision; it stays unresolved so the refusal below names it.
    const content = readDraftSnapshotForGate(vaultPath, draftPath);
    if (content === null) continue;
    records.push({ path: draftPath, fingerprint: computeFingerprint(content) });
  }
  if (records.length === 0) return draftPaths;
  const consumed = getConsumedDraftPaths(vaultPath, records, { strictRevision: true });
  if (consumed.size === 0) return draftPaths;
  const remaining = new Set(draftPaths);
  for (const record of records) {
    if (!consumed.has(record.path)) continue;
    // Save first: recoverDraft reuses a marked session only when it carries the
    // draft notes, otherwise writes one that does, and only then unlinks the
    // draft under its own lock and fingerprint. A failure leaves the draft in
    // place for the refusal below.
    try {
      if (await recoverDraft(vaultPath, record.path, 'save', undefined, record.fingerprint)) {
        remaining.delete(record.path);
      }
    } catch {
      // The draft is still the only copy of its notes; keep it unresolved.
    }
  }
  return draftPaths.filter((p) => remaining.has(p));
}

/**
 * CLI command handler for managing learning session lifecycle and working memory.
 *
 * @param action - Session action: `'start'`, `'end'`, `'draft'`, or `'list'`
 * @param options - Session command options (topic, interactive, json)
 * @returns Promise resolving when session action completes
 * @remarks Sets `process.exitCode = 2` on validation/argument error, `4` on OCC conflict, or `5` on runtime error.
 * Under `--json` each action answers exactly one document on stdout — `started`,
 * `drafts_pending`, `drafted`, `recorded`, `already_recorded`, or the `list` shape —
 * and refusals carry `{error}` on stderr. Per-line notices (`✓ Consumed draft …`)
 * travel inside the document instead of above it, so a caller never parses a stdout
 * that starts with prose. With `--interactive` the recovery banner and menu are
 * conversation, so they go to stderr and stdout still carries the one document.
 * @example
 * ```typescript
 * await sessionCommand('start', { topic: 'topic-1', interactive: false });
 * ```
 */
async function sessionCommand(action: string, options: SessionOptions = {}): Promise<void> {
  let stateLock: Lock | undefined;
  try {
    const config = loadConfig();
    const jsonMode = isJsonOutput(options);
    // A heads-up is not a response. In human mode these still print on stderr
    // exactly as before; in machine mode they travel inside the document, so a
    // caller that merged the two streams still parses one JSON value.
    const warnings: string[] = [];
    const warn = (text: string): void => {
      if (jsonMode) warnings.push(text);
      else console.warn(text);
    };
    // `list` only reads, so it gets no echo. A write names its vault: as a line in
    // human mode, as payload fields in JSON mode, where a bare line above the
    // object would break the callers that parse stdout (#311).
    const target = resolveVaultTarget(config, { json: jsonMode, echo: action !== 'list' });
    if (!target) return;
    const vaultPath = target.vaultPath;

    const sessionIdArg = options.session?.trim();
    if (sessionIdArg !== undefined) {
      if (action !== 'end' || options.topic !== undefined || options.interactive) {
        emitError('Use session end --session <id> without --topic or --interactive.', options);
        process.exitCode = ExitCode.Usage;
        return;
      }
      if (!isValidSessionId(sessionIdArg)) {
        emitError('Invalid session ID. Use the S- identifier without the .md extension.', options);
        process.exitCode = ExitCode.Usage;
        return;
      }
    }

    if (action === 'start') {
      // #302: an explicit `--topic` is resolved against the vault before anything
      // is written — including draft recovery, which may save a leftover or
      // unlink it — so a refused start (phantom or ambiguous topic) mutates
      // nothing. Without the flag there is nothing to validate yet: the
      // hot-memory fallback stays below, so the `hot.md` read order that
      // `test/session-hot-reads.test.ts` characterizes is untouched.
      const explicitTopic = normalizeTopicOption(options.topic);
      const explicitOutcome =
        explicitTopic === undefined ? null : resolveSessionTopicResolution(vaultPath, explicitTopic);
      if (explicitOutcome && isSessionTopicFailure(explicitOutcome)) {
        reportUnresolvedSessionTopic(explicitOutcome, jsonMode);
        return;
      }

      let drafts = getDrafts(vaultPath);
      if (!options.interactive && drafts.length > 0) {
        // #655 — a completed `session end` can leave a checkpoint it already
        // recorded for its exact revision behind (a held lock, a refresh during
        // the pass). A non-interactive start has no menu to resolve it, so
        // retire those before deciding the pending-draft refusal: the learner's
        // decision was made, and the gate retries the removal under the target's
        // own lock and fingerprint. Interactive starts keep the menu below
        // (ADR-0038's Save path must still offer to store the notes), and any
        // leftover the gate cannot retire — locked, changed, legacy-only
        // evidence — still refuses non-interactively.
        drafts = await retireConsumedDraftLeftovers(vaultPath, drafts);
      }

      if (drafts.length > 0) {
        if (jsonMode && !options.interactive) {
          console.log(stringifyMachineOutput({
            status: 'drafts_pending',
            draft_count: drafts.length,
            drafts: drafts.map((d) => path.basename(d)),
            ...vaultTargetFields(target),
            message: 'Unconfirmed draft checkpoints detected. Run with --interactive to resolve.',
          }));
          process.exitCode = ExitCode.Usage;
          return;
        }

        // The menu is a conversation, not a response: under --json it belongs on
        // stderr so stdout still carries exactly one document when the run ends.
        const note = jsonMode ? console.error : console.log;
        note(`Found ${drafts.length} unconfirmed draft session(s):`);
        for (const draftPath of drafts) {
          note(`  • ${path.basename(draftPath)}`);
        }

        if (!options.interactive) {
          console.log();
          console.log('Unconfirmed draft checkpoint detected.');
          console.log('Run "palee session start --interactive" to resolve.');
          process.exitCode = ExitCode.Usage;
          return;
        }

        // The dependency check runs here, after the non-interactive return and
        // before anything the user cannot undo. The menu below offers `d`, which
        // resolves a draft by unlinking it — a path that parses nothing — so with a
        // broken `yaml` install the draft could be destroyed by a command that then
        // failed at its own confirmation step. Probing first means the command stops
        // with the draft still on disk; the throw reaches this handler's catch and
        // exits 5, which is the class a missing declared dependency already produced
        // before the parser was made lazy (WS6-004). It is deliberately not called
        // when there is no draft: `yaml` is the largest module here, and a plain
        // `session start` must not pay for it (WS6-004).
        ensureYamlRuntime();

        const rl = readline.createInterface({
          input: process.stdin,
          output: jsonMode ? process.stderr : process.stdout,
        });
        // readline stops calling question callbacks once stdin closes, so a
        // prompt outstanding at that moment would never settle and the run
        // would end silently with exit code 0 and the drafts unresolved.
        let inputExhausted = false;
        rl.once('close', () => {
          inputExhausted = true;
        });
        /**
         * Prompts the user with a question string via readline and returns the trimmed response.
         *
         * @param q - Prompt query string
         * @returns Promise resolving to user input text, or `null` when stdin closed before an answer
         * @remarks Wraps readline question in a promise.
         * @example
         * ```typescript
         * const ans = await question('Proceed? ');
         * ```
         */
        function question(q: string): Promise<string | null> {
          return new Promise<string | null>((resolve) => {
            if (inputExhausted) {
              resolve(null);
              return;
            }
            const onClosed = (): void => resolve(null);
            rl.once('close', onClosed);
            rl.question(q, (answer) => {
              rl.off('close', onClosed);
              resolve(answer);
            });
          });
        }

        const unresolvedDrafts: string[] = [];
        /** Per-draft outcomes for the machine summary: why it was kept and which
         * session a Save resolved to (#655). */
        const unresolvedOutcomes: Array<{
          draft: string;
          reason: 'locked' | 'fingerprint_mismatch' | 'stdin_closed';
          session_id: string | null;
        }> = [];
        let lockSkipped = false;
        let fingerprintSkipped = false;
        let stdinInterrupted = false;
        try {
          for (const draftPath of drafts) {
            const draftName = path.basename(draftPath);
            if (inputExhausted) {
              unresolvedDrafts.push(draftName);
              unresolvedOutcomes.push({ draft: draftName, reason: 'stdin_closed', session_id: null });
              stdinInterrupted = true;
              continue;
            }
            note(`\nDraft: ${draftName}`);
            let recoveryAction: DraftRecoveryAction | null = null;
            while (!recoveryAction) {
              const answer = await question('[R]esume  [S]ave as session  [D]iscard  [I]gnore: ');
              if (answer === null) break;
              const trimmed = answer.trim().toLowerCase();
              if (trimmed === 'r') recoveryAction = 'resume';
              else if (trimmed === 's') recoveryAction = 'save';
              else if (trimmed === 'd') recoveryAction = 'discard';
              else if (trimmed === 'i') recoveryAction = 'ignore';
            }
            if (!recoveryAction) {
              unresolvedDrafts.push(draftName);
              unresolvedOutcomes.push({ draft: draftName, reason: 'stdin_closed', session_id: null });
              stdinInterrupted = true;
              continue;
            }
            let skipReason: 'locked' | 'fingerprint_mismatch' | null = null;
            let skipSessionId: string | null = null;
            const resolved = await recoverDraft(vaultPath, draftPath, recoveryAction, (reason, sessionId) => {
              skipReason = reason;
              skipSessionId = sessionId ?? null;
            });
            if (!resolved) {
              // A discard or save whose unlink was skipped (either because the
              // target lock is held by a live writer or because the draft changed
              // after `save` read its snapshot) leaves the draft in place: it
              // stays unresolved for this run, because starting a session on top
              // of it would contradict the choice just made.
              unresolvedDrafts.push(draftName);
              unresolvedOutcomes.push({
                draft: draftName,
                reason: skipReason ?? 'locked',
                session_id: skipSessionId,
              });
              if (skipReason === 'fingerprint_mismatch') {
                fingerprintSkipped = true;
              } else if (skipReason === 'locked') {
                lockSkipped = true;
              }
            }
          }
        } finally {
          // Close the prompt even when a recovery action throws — an unclosed
          // readline interface holds stdin and leaves the terminal waiting.
          rl.close();
        }

        if (unresolvedDrafts.length > 0) {
          // An unanswered menu is the condition the non-interactive path above
          // already refuses with exit 2: the checkpoints are neither resolved
          // nor discarded, so no session may start on top of them. A discard
          // or save skipped by a held target lock or a concurrent draft update
          // lands here for the same reason — the draft was kept on disk, not resolved.
          const reasons: string[] = [];
          if (lockSkipped) reasons.push('a locked draft was left for its holder');
          if (fingerprintSkipped) reasons.push('a draft changed during save and was kept on disk');
          if (stdinInterrupted) reasons.push('stdin closed');
          const why = `Draft recovery was not completed${reasons.length > 0 ? ` (${reasons.join('; ')})` : ''}.`;
          if (jsonMode) {
            console.error(stringifyMachineOutput(errorEnvelope(why, {
              unresolved_drafts: unresolvedDrafts,
              draft_outcomes: unresolvedOutcomes,
              remedy: 'Run "palee session start --interactive" at a terminal to resolve them.',
            })));
          } else {
            console.error(why);
            console.error('Unresolved draft checkpoint(s):');
            for (const name of unresolvedDrafts) {
              console.error(`  • ${name}`);
            }
            console.error('Run "palee session start --interactive" at a terminal to resolve them.');
          }
          process.exitCode = ExitCode.Usage;
          return;
        }
      }

      stateLock = await acquireSessionState(vaultPath);
      const assertSessionStateHeld = sessionStateGuard(stateLock);
      // Check / rebuild hot memory.
      //
      // WS7-004: `rebuildHotAndIndex` followed by `updateHotMemory` wrote
      // `hot.md` twice — once with the derived state, once with the active topic
      // this start supplies — under two separate locks. What the rebuild
      // contributes is its *derived fields* (last_session, the distilled body,
      // the marker's started_at), not a file; so a fresh or corrupt working
      // memory derives them here and the one write below carries the final
      // active topic. `index.md` is deliberately not regenerated: no canonical
      // session changed, and it is a rebuildable projection whose absence is a
      // legal state (ADR-0008).
      const hotPath = path.join(vaultPath, '.palee', 'hot.md');
      const hotExisted = fs.existsSync(hotPath);
      const hotRead = readHotMemory(vaultPath);
      let initialHotExpectation = hotRead.expectation ?? captureHotMemoryExpectation(vaultPath);
      let derived: DerivedHotState | null = null;

      if (hotRead.state === 'missing') {
        // Present a moment ago and gone now is the pre-refactor exit-5 race, not
        // a fresh vault: the existence probe is the caller's evidence, and a
        // start must not silently create working memory that vanished under it.
        if (hotExisted) {
          throw new Error('.palee/hot.md disappeared during session start');
        }
        if (!jsonMode) console.log('Building working memory (hot.md)...');
        derived = deriveHotState(vaultPath);
      } else if (hotRead.state === 'corrupt' || hotRead.state === 'schema-invalid') {
        warn('Corrupt hot memory detected. Rebuilding...');
        await resetHotMemory(vaultPath, assertSessionStateHeld);
        initialHotExpectation = captureHotMemoryExpectation(vaultPath);
        derived = deriveHotState(vaultPath);
      }

      let { frontmatter, body } = hotRead;
      if (derived) {
        // The file on disk is being replaced by the single write below; these are
        // exactly the fields the rebuild would have derived into it, so the
        // resolution, the already-active warning and the started_at preservation
        // below all read the same values they used to read from the rebuilt file.
        frontmatter = {
          palee_schema: 1,
          last_session: derived.lastSessionId,
          active_topic: derived.activeTopicId,
          started_at: derived.startedAt,
        };
        body = derived.body;
      }

      const existingActive = frontmatter && typeof frontmatter.active_topic === 'string'
        ? frontmatter.active_topic.trim()
        : '';
      const existingStarted = frontmatter && typeof frontmatter.started_at === 'string'
        ? frontmatter.started_at.trim()
        : '';

      // The derived state stands in for the file the rebuild used to write: with
      // no `--topic`, the marker's topic inside it is what the re-read of the
      // rebuilt hot.md would have resolved (#302 fallback).
      const derivedTopic = derived === null
        ? null
        : resolveActiveTopic({ state: 'ok', frontmatter: { palee_schema: 1, active_topic: derived.activeTopicId }, body: '', expectation: initialHotExpectation });

      const resolvedTopic = explicitOutcome
        ? explicitOutcome.kind === 'topic'
          ? explicitOutcome.topicId
          : null
        : derivedTopic ?? resolveSessionTopic(vaultPath, explicitTopic);

      // #546: with no --topic and no active topic in hot.md there is nothing to open
      // a session for. The old flow fell through to the success banner and exit 0
      // while the write gate below skipped everything, so the follow-up `end` found
      // no session. Refuse instead — a start that writes nothing is not a start.
      if (!resolvedTopic) {
        // A corrupt working memory is still repaired (INV-45) even though this
        // start is refused: leaving malformed bytes in place would fail every
        // later command, and the derivation above is the rebuild. One write —
        // the same one the started path below would have made, minus an active
        // topic. A missing hot.md is initialized here even though the start is
        // refused (#546): the next command must not inherit a vault with no
        // working memory.
        if (derived !== null) {
          await updateHotMemory(
            vaultPath,
            derived.lastSessionId,
            derived.activeTopicId,
            derived.body,
            derived.startedAt,
            initialHotExpectation,
            undefined,
            assertSessionStateHeld
          );
        }
        emitError('No topic to start. Specify --topic <topic-id>.', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // #442 (UX): a second `session start` silently re-adopted the active session
      // context — both runs printed "Session Started" and exited 0, so an in-progress
      // session was easy to clobber. Warn, and name which: the same topic is continued,
      // a different one replaces the active topic. The start still proceeds and the exit
      // code is unchanged — this is a heads-up, not a refusal.
      //
      // The canonical marker decides what is actually active. hot.md may already name
      // the topic of a start that was interrupted after its write but before the
      // marker's, so reading the warning off hot.md there would announce "continues
      // it" for a retry that is about to replace a different, still-active session.
      // One byte snapshot for both facts: what is active now, and the version a
      // marker publication is allowed to replace. A later read would let a
      // takeover between decision and write supply its own fingerprint as
      // permission, which is the lost update #17 describes.
      const markerSnapshot = captureActiveSessionState(vaultPath);
      const activeSession = markerSnapshot.session;
      const markerExpectation = markerSnapshot.expectation;
      const canonicalActive = activeSession && typeof activeSession.topic_id === 'string'
        ? activeSession.topic_id.trim()
        : '';
      const canonicalStarted = activeSession && typeof activeSession.started_at === 'string'
        ? activeSession.started_at.trim()
        : '';
      const replaceTopic = canonicalActive.length > 0 ? canonicalActive : existingActive;
      const replaceStarted = canonicalActive.length > 0 ? canonicalStarted : existingStarted;
      if (
        replaceTopic.length > 0 && replaceTopic.toLowerCase() !== '(none)' && replaceStarted.length > 0
      ) {
        const sameTopic = resolvedTopic === replaceTopic;
        warn(
          `⚠ Warning: a session is already active for ${sanitizeForDisplay(replaceTopic)} ` +
            `(started ${sanitizeForDisplay(replaceStarted)}). ` +
            (sameTopic
              ? 'Starting again continues it.'
              : `Starting "${sanitizeForDisplay(resolvedTopic)}" will replace that active topic; run "palee session end" first to keep the two separate.`)
        );
      }

      const nowIso = new Date().toISOString();
      const nowTime = new Date(nowIso).getTime();
      if (resolvedTopic) {
        let startedAtToPersist = nowIso;
        const activeTopic = frontmatter && typeof frontmatter.active_topic === 'string' ? frontmatter.active_topic.trim() : '';
        const rawStarted = frontmatter && typeof frontmatter.started_at === 'string' ? frontmatter.started_at.trim() : '';
        const parsedStart = rawStarted && !Number.isNaN(new Date(rawStarted).getTime()) ? new Date(rawStarted).getTime() : 0;

        // Reuse is decided once, from the canonical marker: an unreadable note at
        // the marker's ID proves nothing and is treated as spent, exactly as the
        // write below must treat it.
        const markerState = activeSession
          ? markerSessionState(vaultPath, activeSession.session_id)
          : 'missing';
        const markerContinuation = Boolean(
          activeSession && activeSession.topic_id === resolvedTopic && markerState === 'missing'
        );

        // The start instant belongs to the session being continued. When the
        // marker owns the continued ID, its own `started_at` is the only valid
        // source — hot.md may still name the topic of a switch that was
        // interrupted before the marker was replaced (or vice versa), so reading
        // the time from hot.md there would shorten the session's duration.
        if (markerContinuation && activeSession) {
          const markerStartMs = Date.parse(activeSession.started_at.trim());
          if (!Number.isNaN(markerStartMs) && markerStartMs <= nowTime + 60000) {
            startedAtToPersist = new Date(Math.min(markerStartMs, nowTime)).toISOString();
          }
        } else if (activeTopic === resolvedTopic && parsedStart > 0 && parsedStart <= nowTime + 60000) {
          startedAtToPersist = new Date(Math.min(parsedStart, nowTime)).toISOString();
        }

        // A marker whose session note is completed but was never acknowledged is
        // the only link a retried `session end` has to that note. Replacing the
        // marker must not break the link, so its session ID is carried into
        // hot.md's `last_session` — the field the retry reads to find the durable
        // completion. A marker that is still in progress keeps the scan's value.
        let lastSessionToPersist = (frontmatter?.last_session as string) || null;
        if (activeSession && markerState === 'completed') {
          lastSessionToPersist = activeSession.session_id;
        }

        let publishedHotExpectation: ReturnType<typeof captureHotMemoryExpectation> | undefined;
        await updateHotMemory(
          vaultPath,
          lastSessionToPersist,
          resolvedTopic,
          body || '',
          startedAtToPersist,
          initialHotExpectation,
          (committed) => { publishedHotExpectation = committed; },
          assertSessionStateHeld
        );
        let refreshed = readHotMemory(vaultPath);
        if (refreshed.state === 'missing') {
          // hot.md existed for the write above; missing immediately after means an
          // external removal in that window. The pre-refactor code hit this via an
          // unguarded readFileSync (exit 5) — preserve that outcome.
          throw new Error('.palee/hot.md disappeared after session start write');
        }
        // `publishedHotExpectation` is the exact projection this start's write
        // committed; repair writes are bound to it, never to a later re-read.
        // Re-check reuse after publishing hot.md: an overlapping end can commit
        // the marker's note while this start waits on the hot.md lock. Reuse was
        // decided before that write, so publishing a now-completed ID would make
        // the next end acknowledge the old note instead of recording the session
        // this start just announced.
        let sessionIdToPersist = generateSessionId();
        let lateCompleted = false;
        if (activeSession) {
          try {
            const markerNow = readActiveSession(vaultPath);
            if (markerNow?.session_id === activeSession.session_id) {
              const stateNow = markerSessionState(vaultPath, activeSession.session_id);
              if (markerContinuation && stateNow === 'missing') sessionIdToPersist = activeSession.session_id;
              else if (stateNow === 'completed') lateCompleted = true;
            }
          } catch {
            // Unreadable marker/note at the final check: mint a fresh ID rather
            // than publish one this start cannot prove is unspent.
            if (markerContinuation) sessionIdToPersist = generateSessionId();
          }
        }
        if (lateCompleted && activeSession) {
          // The end committed while this start waited on the hot.md lock. Even a
          // displaced marker (hot.md was already on another topic) must hand its
          // completed note over as last_session: the old end's retry has no other
          // link when it retained no checkpoints. The continuation ID is fresh,
          // so it starts now rather than inheriting the spent session's clock.
          startedAtToPersist = new Date().toISOString();
          // Bound to this start's own write: a concurrent start's projection
          // must conflict rather than be overwritten by the late repair.
          await updateHotMemory(
            vaultPath,
            activeSession.session_id,
            resolvedTopic,
            refreshed.body || '',
            startedAtToPersist,
            publishedHotExpectation,
            undefined,
            assertSessionStateHeld
          );
          refreshed = readHotMemory(vaultPath);
        }
        const markerPayload = () => ({
          topic_id: resolvedTopic,
          started_at: startedAtToPersist,
        });
        // Only the completion guard can authorize a fresh-ID retry. The storage
        // layer also reports ECONFLICT for changes to the marker or its lock.
        const spentConflict = Object.assign(
          new Error('OCC conflict: session completed while its marker was being published'),
          { code: 'ECONFLICT' }
        );
        const assertMarkerStill = (expected: string): void => {
          const markerNow = readActiveSession(vaultPath);
          if (markerNow?.session_id !== expected) {
            const err = new Error(
              'OCC conflict: marker replaced by another start'
            ) as NodeJS.ErrnoException & { code: string };
            err.code = 'ECONFLICT';
            throw err;
          }
        };
        // The exact marker bytes this start committed, when it commits: a later
        // repair of its own marker may replace only that version, never one a
        // fresh read found after a takeover.
        let committedMarkerExpectation: { fingerprint: string | null; expectExists: boolean } | undefined;
        try {
          await writeActiveSession(
            vaultPath,
            { session_id: sessionIdToPersist, ...markerPayload() },
            {
              expectation: markerExpectation,
              beforeCommit: () => {
                assertSessionStateHeld();
                const state = markerSessionState(vaultPath, sessionIdToPersist);
                if (state === 'completed') throw spentConflict;
                if (state === 'occupied') {
                  throw Object.assign(new Error('OCC conflict: session note path is occupied'), { code: 'ECONFLICT' });
                }
              },
              onCommitted: (committed) => { committedMarkerExpectation = committed; },
            }
          );
        } catch (err: unknown) {
          if (err !== spentConflict || sessionIdToPersist !== activeSession?.session_id) throw err;
          assertSessionStateHeld();
          // A failed publication committed no bytes. Its original expectation
          // still applies, even if a concurrent edit kept the same session ID.
          const current = captureActiveSessionState(vaultPath);
          if (current.expectation.fingerprint !== markerExpectation.fingerprint) throw err;
          // The ID completed between the final note check and the marker lock:
          // publishing it would recreate a completed session's marker, so mint a
          // fresh one and publish that instead. Re-point last_session at the note
          // first: this path bypassed the lateCompleted repair, and a retry with
          // no retained checkpoints needs the link. The fresh ID starts now.
          startedAtToPersist = new Date().toISOString();
          await updateHotMemory(
            vaultPath,
            sessionIdToPersist,
            resolvedTopic,
            refreshed.body || '',
            startedAtToPersist,
            publishedHotExpectation,
            undefined,
            assertSessionStateHeld
          );
          refreshed = readHotMemory(vaultPath);
          const spentAttemptId = sessionIdToPersist;
          sessionIdToPersist = generateSessionId();
          await writeActiveSession(
            vaultPath,
            { session_id: sessionIdToPersist, ...markerPayload() },
            {
              expectation: markerExpectation,
              beforeCommit: () => {
                assertSessionStateHeld();
                assertMarkerStill(spentAttemptId);
              },
            }
          );
        }
        // The in-lock guard and this rename are not atomic with `end`'s note
        // write (a separate lock): the note can commit in between. Publishing a
        // freshness check after the rename gives the continuation its own ID
        // instead of leaving the marker on a spent session.
        if (sessionIdToPersist === activeSession?.session_id) {
          const publishedState = markerSessionState(vaultPath, sessionIdToPersist);
          if (publishedState !== 'missing') {
            const spentId = sessionIdToPersist;
            const markerNow = captureActiveSessionState(vaultPath).session;
            if (markerNow?.session_id !== spentId) {
              // A concurrent start already owns the marker; this start did not
              // take effect. Fail instead of reporting a live continuation.
              const conflict = new Error(
                'OCC conflict: session start marker was replaced'
              ) as NodeJS.ErrnoException & { code: string };
              conflict.code = 'ECONFLICT';
              throw conflict;
            }
            if (committedMarkerExpectation === undefined) {
              // This run cannot name the marker version it committed, so it has
              // no permission to replace what is on disk now.
              const conflict = new Error(
                'OCC conflict: cannot prove ownership of the published marker'
              ) as NodeJS.ErrnoException & { code: string };
              conflict.code = 'ECONFLICT';
              throw conflict;
            }
            startedAtToPersist = new Date().toISOString();
            // Bound to the projection this start wrote before the end could
            // clear it. A conflict means the session is over: do not repair.
            await updateHotMemory(
              vaultPath,
              publishedState === 'completed' ? spentId : lastSessionToPersist,
              resolvedTopic,
              refreshed.body || '',
              startedAtToPersist,
              publishedHotExpectation,
              undefined,
              assertSessionStateHeld
            );
            refreshed = readHotMemory(vaultPath);
            const freshId = generateSessionId();
            // Bound to this start's own committed marker, never to a fresh read:
            // a replacement that landed after publication makes the repair
            // conflict instead of overwriting the new owner.
            await writeActiveSession(
              vaultPath,
              { session_id: freshId, ...markerPayload() },
              {
                expectation: committedMarkerExpectation,
                beforeCommit: () => {
                  assertSessionStateHeld();
                  assertMarkerStill(spentId);
                },
              }
            );
            sessionIdToPersist = freshId;
          }
        }
        frontmatter = refreshed.frontmatter;
        body = refreshed.body;
      }

      if (jsonMode) {
        // The same facts the banner prints, as one document: a caller that asked
        // for JSON gets the started state, not a paragraph.
        console.log(stringifyMachineOutput({
          status: 'started',
          active_topic: frontmatter?.active_topic ?? null,
          last_session: frontmatter?.last_session ?? null,
          updated_at: frontmatter?.updated_at ?? null,
          ai_provider_configured: Boolean(config.aiProvider),
          working_memory: body.trim(),
          warnings,
          ...vaultTargetFields(target),
        }));
        return;
      }

      console.log('=== PALEE Session Started ===\n');
      if (!config.aiProvider) {
        console.log('No AI provider configured.\n');
      }
      if (frontmatter) {
        console.log(`Active Topic: ${sanitizeForDisplay(String(frontmatter.active_topic || '(none)'))}`);
        console.log(`Last Session: ${sanitizeForDisplay(String(frontmatter.last_session || '(none)'))}`);
        console.log(`Last Updated: ${sanitizeForDisplay(String(frontmatter.updated_at || '(none)'))}`);
        console.log();
      }

      console.log('Working Memory (hot.md):');
      console.log('─────────────────────────────────────────────────────────────');
      console.log(sanitizeMultilineForDisplay(body.trim()));
      console.log('─────────────────────────────────────────────────────────────');
      return;
    }

    if (action === 'draft') {
      const topicOutcome = resolveSessionTopicResolution(
        vaultPath,
        normalizeTopicOption(options.topic),
        { tolerateActiveTopic: true }
      );
      if (isSessionTopicFailure(topicOutcome)) {
        reportUnresolvedSessionTopic(topicOutcome, jsonMode);
        return;
      }
      const topicId = topicOutcome.kind === 'topic' ? topicOutcome.topicId : null;
      if (!topicId) {
        emitError('Topic required. Specify --topic <topic-id> or start a session on an active topic.', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      let draftStart = new Date().toISOString();
      try {
        // The start instant comes from the state that owns the topic. The
        // canonical marker wins when it names this session; hot.md is the
        // fallback for a vault with no marker, and is ignored when it names a
        // different topic (a start that only published its hot.md write).
        const marker = readActiveSession(vaultPath);
        const now = Date.now();
        const usable = (value: unknown): value is string =>
          typeof value === 'string' && Date.parse(value) <= now && Date.parse(value) >= now - 86400000;
        if (marker?.topic_id === topicId && usable(marker.started_at)) {
          draftStart = marker.started_at.trim();
        } else {
          const fm = readHotMemory(vaultPath).frontmatter;
          if (fm?.active_topic === topicId && usable(fm.started_at)) draftStart = fm.started_at.trim();
        }
      } catch {
        // ignore read error
      }

      const draftId = generateDraftId();
      const draftPath = await writeDraftCheckpoint(
        vaultPath,
        draftId,
        {
          topic_id: topicId,
          started_at: draftStart,
        },
        `Draft learning notes for ${topicId}.`
      );

      const draftRelPath = path.relative(vaultPath, draftPath);
      if (jsonMode) {
        console.log(stringifyMachineOutput({
          status: 'drafted',
          draft_id: draftId,
          topic_id: topicId,
          started_at: draftStart,
          draft_path: draftRelPath,
          ...vaultTargetFields(target),
        }));
        return;
      }

      console.log(`✓ Draft checkpoint created: ${draftId}`);
      console.log(`  Path: ${draftRelPath}`);
      return;
    }

    if (action === 'end') {
      // Reject an escaping sessions directory before creating any locks.
      containedSessionsDir(vaultPath);
      stateLock = await acquireSessionState(vaultPath);
      if (sessionIdArg !== undefined) {
        const topic = completedSessionTopic(vaultPath, sessionIdArg);
        if (!topic) {
          emitError('No matching completed session. Check the ID with "palee session list".', options);
          process.exitCode = ExitCode.Usage;
          return;
        }
        await acknowledgeRecordedSession(vaultPath, stateLock, topic, sessionIdArg, jsonMode, warn, warnings, target, true);
        return;
      }
      // A failed index rebuild can leave `hot.md` with its active topic already
      // cleared while the active-session marker survives. Recover the topic from
      // that marker so the retried end reaches `already_recorded` instead of
      // reporting "no active session".
      const activeSession = readActiveSession(vaultPath);
      // The marker's topic is trusted state: a retry after an index failure must
      // not require the note to still exist (`already_recorded` can clear it).
      // An explicit `--topic` matching that marker is the same trusted retry;
      // every other explicit query still goes through lookup validation.
      const explicitTopic = normalizeTopicOption(options.topic);
      const topicOutcome: SessionTopicOutcome = explicitTopic
        ? resolveSessionTopicResolution(vaultPath, explicitTopic, { tolerateActiveTopic: true, allowRecordedSessionRetry: true })
        : activeSession?.topic_id
          ? { kind: 'topic', topicId: activeSession.topic_id }
          : resolveSessionTopicResolution(vaultPath, undefined, { tolerateActiveTopic: true, allowRecordedSessionRetry: true });
      if (isSessionTopicFailure(topicOutcome)) {
        reportUnresolvedSessionTopic(topicOutcome, jsonMode);
        return;
      }
      const topicId = topicOutcome.kind === 'topic' ? topicOutcome.topicId : null;
      if (!topicId) {
        // #442 (bug 2 / UX): no --topic and no active topic in hot memory means there
        // is no session in progress. The old "Topic required" wording pushed the
        // learner to add --topic to a phantom end; name the real condition instead.
        reportNoActiveSession(jsonMode);
        return;
      }

      const nowIso = new Date().toISOString();
      const nowTime = new Date(nowIso).getTime();
      if (activeSession?.topic_id === topicId && hasCompletedSession(vaultPath, activeSession.session_id)) {
        // The note is already on disk; this run only has to acknowledge it. The
        // shared path reports the checkpoints the note names and leaves them in
        // place for Save recovery instead of deleting the only copy of notes.
        await acknowledgeRecordedSession(
          vaultPath,
          stateLock,
          topicId,
          activeSession.session_id,
          jsonMode,
          warn,
          warnings,
          target
        );
        return;
      }

      // 3-tier timestamp recovery algorithm
      // Tier 1: Check draft checkpoints for earliest started_at
      const topicDrafts = getTopicDrafts(vaultPath, topicId);
      const consumedDrafts = getConsumedDraftPaths(vaultPath, topicDrafts);
      const matchingDrafts = topicDrafts.filter((d) => {
        if (consumedDrafts.has(d.path) || !d.started_at) return false;
        const t = new Date(d.started_at).getTime();
        return !Number.isNaN(t) && t <= nowTime + 60000;
      });
      // A draft recorded as consumed by a completed session normally means that
      // session already ended — ending again would re-record it, so refuse
      // (#442 bug 2). But a draft whose cleanup was skipped because its target
      // lock was held (#565 P3-02) stays on disk past its own marker and can be
      // resolved interactively into a genuinely new session; while the
      // active-session marker names this topic, that new session is real and
      // must be allowed to end — consuming the draft into its own note.
      const unconsumedDrafts = topicDrafts.filter((draft) => !consumedDrafts.has(draft.path));

      // A retry resolved from recorded history must not turn an unsaved newer
      // checkpoint into a draft-only end: that would record the marker and
      // delete the only copy of the notes. The learner must Save or Discard it.
      if (unconsumedDrafts.length > 0 && activeSession?.topic_id !== topicId &&
        findPendingCompletion(vaultPath, topicId, { anyCompletion: true })) {
        emitError(
          'This topic has prior sessions and an unsaved checkpoint, but no matching live session marker. Run "palee session start --interactive" to Save or Discard it, or acknowledge the original note with "palee session end --session <id>".',
          options
        );
        process.exitCode = ExitCode.Usage;
        return;
      }

      // A completed end that was interrupted before its marker was cleared can
      // lose that marker to a later `session start` on another topic. hot.md
      // still links the durable note as `last_session`; report that record so a
      // retry naming the old topic acknowledges its completion instead of
      // refusing with "no active session". Consumed checkpoints do not block
      // this: the acknowledgement reports them and leaves them on disk. A newer
      // *unconsumed* checkpoint is evidence of a different, draft-only session.
      if (unconsumedDrafts.length === 0 && activeSession?.topic_id !== topicId) {
        // A markerless hot.md naming this topic is a live legacy owner, not a
        // displaced completion: neither the link nor the scan may acknowledge it.
        const markerlessLegacyOwnsTopic =
          activeSession === null && hotActiveTopic(vaultPath) === topicId;
        // Compute the eligible direct candidate before the fallible scan. The link
        // alone authorizes acknowledgement only while a different topic is active;
        // when a newer Save for this topic moved the link, the scan's retained
        // revision still outranks it. Capturing the direct result first keeps an
        // unrelated unreadable note from discarding a valid direct acknowledgement.
        if (!markerlessLegacyOwnsTopic) {
          let directId: string | null = null;
          let directFailure: Error | undefined;
          try {
            directId = findRecordedSessionBehindHot(vaultPath, topicId);
          } catch (error) {
            if (isContainmentError(error)) throw error;
            directFailure = asError(error);
          }
          const recordedId = findPendingCompletion(vaultPath, topicId, { directId });
          if (recordedId) {
            await acknowledgeRecordedSession(vaultPath, stateLock, topicId, recordedId, jsonMode, warn, warnings, target);
            return;
          }
          if (directFailure) throw directFailure;
        }
      }

      // A consumed checkpoint alone is evidence of an already-ended session, but
      // a newer unconsumed checkpoint is evidence of a new draft-only session.
      if (consumedDrafts.size > 0 && unconsumedDrafts.length === 0 && activeSession?.topic_id !== topicId) {
        reportNoActiveSession(jsonMode);
        return;
      }
      let startedAt: string | null = null;
      if (matchingDrafts.length > 0) {
        matchingDrafts.sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime());
        // Stale draft tolerance: clamp to no earlier than 24h before now (matches draft-write path)
        const minStart = nowTime - 24 * 60 * 60 * 1000;
        const earliestDraft = matchingDrafts[0];
        if (earliestDraft === undefined) {
          // Unreachable: the `matchingDrafts.length > 0` check above
          // guarantees an element.
          throw new Error('Internal error: expected at least one matching draft.');
        }
        const draftStart = Math.max(new Date(earliestDraft.started_at).getTime(), minStart);
        startedAt = new Date(Math.min(draftStart, nowTime)).toISOString();
      }

      // Tier 2: Check active hot memory. Also establishes active-session evidence: a
      // session is active on `topicId` when hot.md names it as the active topic, even
      // if its `started_at` is unreadable (future, wrong-typed, or corrupt) — that case
      // falls back to an instantaneous start below rather than being refused.
      let hotActiveSameTopic = false;
      if (!startedAt) {
        try {
          const hot = readHotMemory(vaultPath);
          const fm = hot.frontmatter;
          const activeTopic = fm && typeof fm.active_topic === 'string' ? fm.active_topic.trim() : '';
          const legacyHotActive = !activeSession && activeTopic.length > 0 && activeTopic === topicId;
          hotActiveSameTopic = activeSession?.topic_id === topicId || legacyHotActive;
          const rawStarted = activeSession?.topic_id === topicId
            ? activeSession.started_at
            : legacyHotActive && fm && typeof fm.started_at === 'string' ? fm.started_at.trim() : '';
          const parsedStart = rawStarted && !Number.isNaN(new Date(rawStarted).getTime()) ? new Date(rawStarted).getTime() : 0;
          if (hotActiveSameTopic && parsedStart > 0 && parsedStart <= nowTime + 60000) {
            // Stale hot-memory tolerance: clamp to no earlier than 24h before now (matches Tier-1 draft clamp)
            const minStart = nowTime - 24 * 60 * 60 * 1000;
            startedAt = new Date(Math.max(Math.min(parsedStart, nowTime), minStart)).toISOString();
          }
        } catch {
          // ignore parse error
        }
      }

      // #442 (bug 2): an `end` with no active session must refuse rather than mint a
      // phantom `S-*` note (started_at == ended_at) on every repeated call. Active
      // session evidence is a topic draft (Tier 1 — its presence alone counts) or hot.md
      // naming this topic active (Tier 2). When neither holds there is no session in
      // progress, so refuse. When active but no usable start was found, fall back to an
      // instantaneous start. The active signal is cleared after a successful end (below)
      // so a second `end` fails this check too.
      const endedAt = nowIso;
      if (!startedAt || Number.isNaN(new Date(startedAt).getTime())) {
        if (topicDrafts.length === 0 && !hotActiveSameTopic) {
          reportNoActiveSession(jsonMode);
          return;
        }
        // An active session is genuinely ending but carried no usable `started_at`
        // (draft timestamp corrupt/future, or hot timestamp unreadable): instantaneous.
        startedAt = endedAt;
      }

      // Calculate actual elapsed duration
      const startMs = new Date(startedAt).getTime();
      const endMs = new Date(endedAt).getTime();
      const durationMs = endMs >= startMs ? endMs - startMs : 0;
      const durationMinutes = Number.isFinite(durationMs) ? Math.round(durationMs / 60000) : 0;

      const sessionId = activeSession?.topic_id === topicId
        ? activeSession.session_id
        : generateSessionId();

      const consumedDraftMarkers = topicDrafts
        .map((draft) => formatCheckpointMarker(path.basename(draft.path), draft.fingerprint))
        .join('\n');
      let sessionPath: string;
      try {
        sessionPath = await writeSessionNote(vaultPath, {
          session_id: sessionId,
          topic_id: topicId,
          started_at: startedAt,
          ended_at: endedAt,
          duration_minutes: durationMinutes,
        }, `Completed learning session for ${topicId}.\nDuration: ${durationMinutes} min.${consumedDraftMarkers ? `\n${consumedDraftMarkers}` : ''}`);
      } catch (err: unknown) {
        // Session notes are write-once. Two ends can both pass the early
        // completion check; the loser's create-only write then conflicts. If the
        // winner's note is a completed session at this ID, acknowledge it
        // instead of replacing it — the fingerprint check protected a snapshot,
        // not the completion.
        let alreadyCompleted = false;
        if ((err as { code?: string }).code === 'ECONFLICT') {
          try {
            alreadyCompleted = hasCompletedSession(vaultPath, sessionId);
          } catch {
            alreadyCompleted = false;
          }
        }
        if (!alreadyCompleted) throw err;
        await acknowledgeRecordedSession(vaultPath, stateLock, topicId, sessionId, jsonMode, warn, warnings, target);
        return;
      }

      // Clean up exactly the drafts this session consumed: the checkpoints recorded
      // in the note above are the same set `topicDrafts` held at scan time, so the
      // explicit list keeps cleanup session-scoped (#565 P3-02) — a same-topic draft
      // created after that scan (a concurrent `session draft`) was never consumed by
      // this session and must survive for the session that holds it. Re-scanning the
      // directory at delete time would destroy it.
      const cleanupResult = deleteTopicDrafts(
        vaultPath,
        topicId,
        topicDrafts.map((draft) => draft.path),
        new Map(topicDrafts.map((draft) => [draft.path, draft.fingerprint]))
      );

      // #442 (bug 3): deleting draft checkpoints silently looked like data loss. Report
      // each consumed draft so the draft -> session transition is explicit. In machine
      // mode the list travels inside the session document instead — a line per draft
      // above it would leave a caller parsing a truncated JSON body.
      const consumedDraftNames = cleanupResult.deleted.map((p) => path.basename(p));
      if (!jsonMode) {
        for (const name of consumedDraftNames) {
          console.log(`✓ Consumed draft ${name}`);
        }
      }

      reportDraftCleanup(cleanupResult.errors, cleanupResult.retained, warn);
      if (cleanupResult.errors.length > 0) {
        process.exitCode = ExitCode.PartialImport;
      }

      // A retirement blocked by a live lock (or an unlink error) must stay
      // reachable after this run reports success: keep the marker until the
      // checkpoints are gone, so the next `session end` resolves this session and
      // runs the acknowledgement path again. A changed or foreign checkpoint is
      // not pending work — it belongs to a newer session and the marker may go.
      const retirementPending =
        cleanupResult.errors.length > 0 ||
        cleanupResult.retained.some((entry) => entry.reason === 'locked');

      // Regenerate derived views. One rebuild writes the post-end state in one
      // pass (WS7-004): `endingTopicId` clears the active topic this end just
      // recorded, `endingSessionId` keeps that clear scoped to this very session
      // (a newer same-topic start owns the projection now), and `lastSessionId`
      // pins the note written above as `last_session` — so `hot.md` is written
      // once, beside `index.md`, instead of a second `updateHotMemory` rewriting
      // it under a second lock. A failed rebuild leaves the marker intact so a
      // retry finds the same session ID and reports `already_recorded` rather
      // than minting a duplicate.
      await rebuildUnderSessionLock(vaultPath, stateLock, {
        endingTopicId: topicId,
        endingSessionId: sessionId,
        lastSessionId: sessionId,
      });
      if (activeSession?.topic_id === topicId) {
        if (retirementPending) {
          warn(
            '⚠ Warning: a draft checkpoint could not be cleaned up; the session was recorded and the marker stays. A later "session end" acknowledges the note and clears the marker but keeps the checkpoint — run "palee session start --interactive" to Save or Discard it.'
          );
        } else {
          // Compare-and-delete: a concurrent `session start` may have installed a
          // replacement marker after this end read the old one. The lock serializes
          // the unlink but does not prove ownership, so pass the ID this end
          // recorded — a marker owned by a newer session is left untouched.
          const clearResult = await clearActiveSession(vaultPath, activeSession.session_id);
          if (clearResult === 'locked') {
            // Deferred cleanup: the session is recorded and hot.md is already
            // cleared, so a later `session end` reaches `already_recorded` through
            // the surviving marker and retries this clear.
            warn(
              '⚠ Warning: the active-session marker is locked by another process and was left in place; a later "session end" will clear it.'
            );
          }
        }
      }

      if (jsonMode) {
        console.log(stringifyMachineOutput({
          status: 'recorded',
          session_id: sessionId,
          topic_id: topicId,
          started_at: startedAt,
          ended_at: endedAt,
          duration_minutes: durationMinutes,
          session_path: path.relative(vaultPath, sessionPath),
          consumed_drafts: consumedDraftNames,
          draft_cleanup_failures: cleanupResult.errors.length,
          warnings,
          ...vaultTargetFields(target),
        }));
        return;
      }

      console.log(`✓ Session recorded: ${sessionId}`);
      console.log(`  Path: ${path.relative(vaultPath, sessionPath)}`);
      console.log('✓ Working memory (hot.md) and index (index.md) updated.');
      return;
    }

    if (action === 'list') {
      const sessionsDir = containedSessionsDir(vaultPath);
      if (!fs.existsSync(sessionsDir)) {
        if (jsonMode) {
          console.log(stringifyMachineOutput({
            confirmed: [],
            drafts: [],
            total_confirmed: 0,
            total_drafts: 0,
          }));
          return;
        }
        console.log('No session records found.');
        return;
      }

      const files = fs.readdirSync(sessionsDir);
      const confirmed = files.filter(f => f.startsWith('S-') && f.endsWith('.md')).sort().reverse();
      const drafts = files.filter(f => f.startsWith('DRAFT-S-') && f.endsWith('.md')).sort().reverse();

      if (jsonMode) {
        console.log(stringifyMachineOutput({
          confirmed,
          drafts,
          total_confirmed: confirmed.length,
          total_drafts: drafts.length,
        }));
        return;
      }

      console.log('=== PALEE Sessions ===\n');
      console.log(`Confirmed Sessions: ${confirmed.length}`);
      for (const file of confirmed.slice(0, 10)) {
        console.log(`  • ${file}`);
      }
      if (confirmed.length > 10) {
        console.log(`  ... and ${confirmed.length - 10} more`);
      }

      if (drafts.length > 0) {
        console.log(`\nActive Drafts: ${drafts.length}`);
        for (const file of drafts) {
          console.log(`  • ${file}`);
        }
      }

      return;
    }

    const validActions = ['start', 'end', 'draft', 'list'];
    if (jsonMode) {
      console.error(stringifyMachineOutput(errorEnvelope(`Unknown session action: '${action}'`, { valid_actions: validActions })));
    } else {
      console.error(`Error: Unknown session action: '${action}'`);
      console.error(`Valid actions: ${validActions.join(', ')}`);
    }
    process.exitCode = ExitCode.Usage;
    return;

  } catch (e: unknown) {
    emitError(e, options);
    process.exitCode = exitCodeFor(e);
    return;
  } finally {
    stateLock?.release();
  }
}

export { sessionCommand };
export default sessionCommand;
