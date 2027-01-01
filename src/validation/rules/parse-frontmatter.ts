/**
 * parse-frontmatter rule (#26)
 *
 * @remarks
 * Reports malformed YAML frontmatter as a warning per file and never aborts
 * a vault scan — one bad note is a finding, not a dead validation. The rule
 * consumes the per-file parse outcomes collected by `scanNotes`.
 */

import type { ValidationRule } from '../types';
import { compareCodeUnits } from '../order';
import { recoveryCandidateReadLimit } from '../../storage/note-snapshot';
import { MAX_NOTE_SOURCE_BYTES } from '../../storage/source-cap';

/** Reports every note whose frontmatter could not be parsed. */
export const parseFrontmatterRule: ValidationRule = {
  id: 'parse-frontmatter',
  description: 'Malformed YAML frontmatter becomes a warning; scanning continues',
  severity: 'warning',
  fixable: 'manual',
  run(context) {
    return context.notes
      .filter((note) => note.parseError !== undefined)
      .map((note) => ({
        ruleId: 'parse-frontmatter',
        severity: 'warning' as const,
        message: `Malformed frontmatter in ${note.relativePath}: ${note.parseError}`,
        file: note.relativePath,
        details: { parserMessage: note.parseError },
      }))
      .sort((a, b) => compareCodeUnits(a.file ?? '', b.file ?? ''));
  },
};

/**
 * Reports files that could not be read during collection.
 *
 * @remarks Distinct from parse failures: a read failure means validation
 * ran on an incomplete snapshot — the note might be perfectly healthy but
 * locked or deleted mid-scan. Warning-only, never gates the exit code.
 * Covers every layer of the snapshot: walked notes, session notes
 * (`.palee/sessions/`), and memory-subsystem components (the sessions
 * directory itself, `index.md`, `hot.md`) — a partial snapshot is
 * reported wherever it was discovered, never silently passed over.
 */
export const readFailureRule: ValidationRule = {
  id: 'read-failure',
  description: 'Reports files that could not be read during collection',
  severity: 'warning',
  fixable: false,
  run(context) {
    const noteFailures = context.notes
      .filter((note) => note.readError !== undefined)
      .map((note) => ({
        ruleId: 'read-failure',
        severity: 'warning' as const,
        message: `Could not read ${note.relativePath}: ${note.readError} (validation ran on an incomplete snapshot)`,
        file: note.relativePath,
        details: { readError: note.readError },
      }));
    const sessionFailures = context.sessions
      .filter((session) => session.readError !== undefined)
      .map((session) => ({
        ruleId: 'read-failure',
        severity: 'warning' as const,
        message: `Could not read ${session.path}: ${session.readError} (validation ran on an incomplete snapshot)`,
        file: session.path,
        details: { readError: session.readError },
      }));
    const componentFailures = context.memoryReadErrors.map((error) => ({
      ruleId: 'read-failure',
      severity: 'warning' as const,
      message: `Could not read ${error.path}: ${error.readError} (validation ran on an incomplete snapshot)`,
      file: error.path,
      details: { readError: error.readError },
    }));
    // #655 — draft recovery scans completed session notes to decide whether a
    // checkpoint was already consumed. A candidate that cannot be read (or
    // parsed) makes that decision unprovable, but the finding is per affected
    // draft, not per (draft, candidate) pair: a hostile vault can plant D
    // drafts and M broken candidates by filename alone, and a cross product
    // would allocate D×M warning objects before printing.
    const unreadableCandidates = context.sessions.filter(
      (session) =>
        !session.isDraft && (session.readError !== undefined || session.parseError !== undefined)
    );
    // The loader ceiling (MAX_SESSION_NOTE_BYTES) must accept Save output, but
    // draft recovery may refuse a much smaller candidate for a small draft
    // (recoveryCandidateReadLimit). Expose both refusals in the same per-draft
    // warning without re-reading files or retaining parsed frontmatter.
    const readableCandidates = context.sessions
      .filter(
        (session) =>
          !session.isDraft &&
          session.readError === undefined &&
          session.parseError === undefined &&
          typeof session.sourceBytes === 'number'
      )
      .sort((a, b) => (a.sourceBytes ?? 0) - (b.sourceBytes ?? 0));
    const loaderReason = (candidate: (typeof unreadableCandidates)[number]): string =>
      candidate.readError !== undefined
        ? candidate.readError
        : `frontmatter parse error: ${String(candidate.parseError)}`;
    const draftRecoveryFailures: Array<{
      ruleId: 'read-failure';
      severity: 'warning';
      message: string;
      file: string;
      details: Record<string, unknown>;
    }> = [];
    for (const draft of context.sessions) {
      if (!draft.isDraft) continue;
      // `session end` calls getConsumedDraftPathsState without a
      // maxCandidateBytes override, so its consumption scan refuses candidates
      // past MAX_NOTE_SOURCE_BYTES (512 KiB). Recovery Save may read more for a
      // larger draft, but such a candidate still makes session end's legacy
      // evidence uncertain; warn at the smaller of the two limits so validation
      // matches what consumption actually does.
      const draftLimit = Math.min(
        recoveryCandidateReadLimit(draft.sourceBytes ?? 0),
        MAX_NOTE_SOURCE_BYTES
      );
      let low = 0;
      let high = readableCandidates.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if ((readableCandidates[mid]?.sourceBytes ?? 0) <= draftLimit) low = mid + 1;
        else high = mid;
      }
      const oversizedCount = readableCandidates.length - low;
      const total = unreadableCandidates.length + oversizedCount;
      if (total === 0) continue;
      const named: string[] = [];
      for (const candidate of unreadableCandidates.slice(0, Math.max(0, 3 - named.length))) {
        named.push(`${candidate.path}: ${loaderReason(candidate)}`);
      }
      for (let index = low; index < readableCandidates.length && named.length < 3; index++) {
        const candidate = readableCandidates[index];
        if (candidate === undefined) continue;
        named.push(
          `${candidate.path}: ${candidate.sourceBytes} bytes exceed the draft recovery candidate read limit (${draftLimit} bytes)`
        );
      }
      const singleCandidate =
        total === 1
          ? unreadableCandidates.length === 1
            ? unreadableCandidates[0]
            : readableCandidates[low]
          : undefined;
      const candidateSummary =
        total === 1 && singleCandidate !== undefined
          ? unreadableCandidates.length === 1
            ? `candidate session ${singleCandidate.path} could not be read (${loaderReason(singleCandidate)})`
            : `candidate session ${singleCandidate.path} could not be read (exceeds the draft recovery candidate read limit of ${draftLimit} bytes)`
          : `${total} candidate session notes could not be read (${named.join('; ')}${total > 3 ? `; and ${total - 3} more` : ''})`;
      const firstCandidate = unreadableCandidates[0] ?? readableCandidates[low];
      draftRecoveryFailures.push({
        ruleId: 'read-failure',
        severity: 'warning',
        message: `Draft checkpoint ${draft.path}: ${candidateSummary}; recovery cannot prove whether this draft was already consumed`,
        file: draft.path,
        details: {
          draft: draft.path,
          candidate_count: total,
          ...(firstCandidate !== undefined ? { first_candidate: firstCandidate.path } : {}),
          ...(unreadableCandidates[0] !== undefined
            ? { first_reason: loaderReason(unreadableCandidates[0]) }
            : {}),
        },
      });
    }
    return [...noteFailures, ...sessionFailures, ...componentFailures, ...draftRecoveryFailures].sort((a, b) =>
      compareCodeUnits(a.file ?? '', b.file ?? '')
    );
  },
};
