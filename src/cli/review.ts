import { loadConfig } from './config';
import { resolveVaultTarget } from './vault-echo';
import { ExitCode, exitCodeFor } from './exit-codes';
import { normalizeTopicOption, resolveTopicQuery } from './topic-query';
import { programName } from './program-name';
import { sanitizeForDisplay } from './display-safety';
import {
  loadTopicMetadata,
  loadSelectedTopic,
  updateFrontmatter,
  computeFingerprint,
  atomicWrite,
} from '../storage';
import { formatLocalDateOnly } from '../engine/sm2';
import { buildReviewUpdate } from '../application/record-review';
import { ReviewOptions } from '../types/cli';
import { NodeError } from '../types/errors';

/**
 * CLI command handler for recording a spaced repetition (SM-2) review for a topic.
 *
 * @param topicQuery - The palee_id or title substring matching the target topic.
 * @param qualityStr - The SM-2 recall quality rating as a string ('0' through '5').
 * @param options - CLI flags; `force` records an early review without the #301 warning.
 * @returns Promise resolving when the review state is updated and saved.
 * @remarks Sets process.exitCode = 2 on invalid quality, missing vault, or missing/ambiguous topic,
 * process.exitCode = 4 on OCC lock conflicts, and process.exitCode = 5 on unexpected exceptions.
 * A review recorded before the note's stored `due_at` is still recorded and exits 0, but prints
 * an early-review warning unless `--force` is given.
 *
 * @example
 * ```typescript
 * await reviewCommand('topic-calculus', '5');
 * ```
 */
async function reviewCommand(topicQuery: string, qualityStr: string, options: ReviewOptions = {}): Promise<void> {
  try {
    // `review ""` names nothing, and passing it on would match every topic by
    // substring (#548 A20). Refuse before the vault is even resolved.
    const query = normalizeTopicOption(topicQuery);
    if (query === undefined) {
      console.error('Error: No topic specified');
      process.exitCode = ExitCode.Usage;
      return;
    }
    if (!/^[0-5]$/.test(qualityStr)) {
      console.error('Error: Quality must be an integer from 0 to 5');
      process.exitCode = ExitCode.Usage;
      return;
    }
    const quality = parseInt(qualityStr, 10);

    const config = loadConfig();
    // A review rewrites the note it rates, so it names the vault it wrote into (#311).
    // `json: false` keeps PALEE_JSON from switching this human-only command's
    // vault refusal to JSON above prose results.
    const target = resolveVaultTarget(config, { json: false });
    if (!target) return;
    const vaultPath = target.vaultPath;
    // WS6-006: resolving a query needs only each note's identity — id, title,
    // path — and the metadata-only scan produces exactly those values without
    // reading a body or hashing one. The single note this command rewrites is
    // read in full below, so vault-wide body reads are not part of a review.
    const metadata = loadTopicMetadata(vaultPath);
    const resolution = resolveTopicQuery(metadata, query, topicQuery);

    if (resolution.kind === 'none') {
      console.error(`Error: No topic found matching "${query}"`);
      process.exitCode = ExitCode.Usage;
      return;
    }

    if (resolution.kind === 'ambiguous') {
      console.error(`Error: Multiple topics match "${query}":`);
      for (const c of resolution.candidates) {
        console.error(`  - ${sanitizeForDisplay(c.palee_id)}: ${sanitizeForDisplay(c.title)}`);
      }
      console.error('Please provide a more specific query.');
      process.exitCode = ExitCode.Usage;
      return;
    }

    // The resolved note is the only body this command needs.
    // `loadSelectedTopic` opens exactly that path — no vault walk — after
    // asserting it still resolves inside the vault: a note swapped for a link to
    // an outside file would otherwise be read, and rewritten, through that link.
    //
    // `undefined` is the loader declining, and it declines for several reasons at
    // once: the note vanished, it was replaced by something that is not a readable
    // note, it grew past `MAX_NOTE_SOURCE_BYTES`, or its frontmatter no longer
    // carries a usable `palee_id`. This boundary cannot tell those apart, so the
    // message states only what is known — the note did not read back — and leaves
    // the cause to `palee validate`. `atomicWrite` reports any later change as an
    // OCC conflict under the lock.
    const topic = loadSelectedTopic(vaultPath, resolution.topic.filePath);
    if (topic === undefined) {
      const unreadableErr = new Error(
        `OCC conflict: Topic note ${sanitizeForDisplay(resolution.topic.filePath)} could not be re-read after selection`
      ) as NodeError;
      unreadableErr.code = 'ECONFLICT';
      throw unreadableErr;
    }
    const { filePath } = topic;
    // The metadata pass resolved topic A; this body read must still be A. If the
    // path was replaced by topic B in between, both fingerprints below describe B
    // and the write would silently move B's schedule. The old full-snapshot path
    // caught this because resolution and the fingerprint came from one read.
    //
    // A refusal may name only what this boundary SELECTED, never what the
    // replacement CONTAINS. The observed file is untrusted and may sit outside the
    // vault — the identity checks are precisely what catch that case — so printing
    // `topic.palee_id` or `topic.title` would turn the error path into the
    // exfiltration sink the guard exists to close: an outsider's frontmatter
    // reaching the terminal, on a run that wrote nothing.
    if (topic.palee_id !== resolution.topic.palee_id) {
      const identityErr = new Error(
        `OCC conflict: Topic note ${sanitizeForDisplay(resolution.topic.filePath)} changed its palee_id after resolution (resolved as ${sanitizeForDisplay(resolution.topic.palee_id)})`
      ) as NodeError;
      identityErr.code = 'ECONFLICT';
      throw identityErr;
    }
    if (topic.title !== resolution.topic.title) {
      const titleErr = new Error(
        `OCC conflict: Topic note ${sanitizeForDisplay(resolution.topic.filePath)} changed its title after resolution (resolved as "${sanitizeForDisplay(resolution.topic.title)}")`
      ) as NodeError;
      titleErr.code = 'ECONFLICT';
      throw titleErr;
    }
    // Accepted reconciliation for the two passes: the identity checks above
    // refuse a different note, while a same-id, same-title edit that landed
    // between resolution and this read is recorded against the revision read
    // here — the update is computed from `topic.frontmatter`, never from the
    // metadata snapshot. The write stays OCC-checked under the target lock, so
    // an edit after this load is a conflict rather than a silent overwrite.
    // One read, not four (WS7-002). The loader has just read and parsed this
    // note — its bytes are `topic.content` and its parse is `topic.frontmatter`
    // — so the pre-lock re-read that used to sit here only duplicated work it
    // could not improve on: the authoritative freshness check is `atomicWrite`'s
    // OCC read under the target lock, which re-reads the destination and
    // compares it against this fingerprint. A note that changed after the load
    // still conflicts; it now does so one lock later instead of twice.
    const baseContent = topic.content;
    const baseFingerprint = computeFingerprint(baseContent);

    const reviewedAt = new Date();
    const { updates, newState, dueDate, early, currentDueAt } = buildReviewUpdate(topic.frontmatter, quality, reviewedAt);

    const updatedContent = updateFrontmatter(baseContent, updates);

    await atomicWrite(vaultPath, filePath, updatedContent, baseFingerprint);

    console.log(`✓ Review recorded for ${sanitizeForDisplay(topic.title)}`);
    console.log(`  Quality: ${quality}`);
    console.log(`  New ease factor: ${newState.ease_factor}`);
    console.log(`  Next interval: ${newState.interval_days} day(s)`);
    console.log(`  Due: ${formatLocalDateOnly(dueDate)}`);
    console.log(`  Repetitions: ${newState.repetition}`);

    if (quality < 3) {
      console.log('  ⚠ Review failed - interval reset to 1 day');
    }

    // #301: the review is recorded either way (exit stays 0), but compounding
    // the interval on a note that was not due is schedule damage the learner
    // should see named. `--force` silences the notice, not the record.
    if (early && !options.force) {
      console.log(`  ⚠ Reviewed early - this note was not due until ${currentDueAt}; counting it now compounds the interval off-schedule`);
      console.log('  Pass --force to record early reviews without this warning.');
    }

  } catch (e: unknown) {
    const err = e as Error;
    // The containment refusal names the note, and a vault filename is attacker-
    // controllable text: sanitize at the sink so a name carrying ESC cannot
    // drive the terminal. The hint below reads the raw message — its regex is
    // about SM-2 state, not about display.
    console.error(`Error: ${sanitizeForDisplay(err.message)}`);
    // Corrupted on-disk SM-2 state is user-recoverable: point at the
    // repair path instead of leaving exit 5 as a dead end (BUG-003).
    if (/^Invalid (ease_factor|interval_days|repetition|lapses): (?!computed non-finite value)/.test(err.message)) {
      console.error(`Hint: this note's SM-2 review state is invalid. Run "${programName()} validate --fix" to repair it.`);
    }
    process.exitCode = exitCodeFor(e);
  }
}

export { reviewCommand };
export default reviewCommand;
