/**
 * Topic Loader
 *
 * @remarks
 * Centralized boundary for scanning, parsing, normalizing, and loading PALEE topics from an Obsidian vault.
 * Guarantees uniform fallback values, score clamping, type coercion, and dependency parsing across all CLI commands.
 */

import fs from 'fs';
import path from 'path';
import { walkVault, relativeVaultPath, stemOfNote } from './vault-walker';
import { computeFingerprint, parseFrontmatter } from './frontmatter';
import { FileCache } from './cache';
import { MAX_NOTE_SOURCE_BYTES, isReadableNoteSource } from './source-cap';
import { normalizeDependencies } from './dependencies';
import { assertContainedInVault, isContainmentError, resolveVaultRoot } from './containment';
// P3-13 (#565): the "is this a topic" judgment is the engine's shared predicate —
// the same one the adopt scans and `adopt --undo` apply — so this loader's copy
// can never silently drift from them again.
import { isValidPaleeId } from '../engine/tier0-hygiene';
import { normalizeScoreOr } from '../scoring';
import { normalizeDifficulty, normalizeAssessedAt } from '../types/topic';
import { TopicNode, normalizeDependsOnSource } from '../types/dependency';
import { NodeError } from '../types/errors';

/** Module-level topic file cache */
const topicCache = new FileCache<LoadedTopic>();

/**
 * Returns the module-level topic cache instance.
 *
 * @returns FileCache instance holding parsed topic notes
 * @remarks
 * Reserved shared-cache seam for future layers (Phase-2 AI read tools, MCP escape hatch, validation framework #25 / #129).
 * In-process tests and consumers needing cache isolation should inject their own `FileCache<LoadedTopic>` via
 * `loadTopics(vaultPath, { cache })` instead of relying on this shared instance.
 */
export function getTopicCache(): FileCache<LoadedTopic> {
  return topicCache;
}

/**
 * Cached verdict for a file that is not a PALEE topic note.
 *
 * @remarks
 * `FileCache.get` returns `T | null` where `null` already means "not cached",
 * so a negative verdict needs its own value shape — a marker object the loader
 * recognizes — rather than a falsy payload (Issue #331).
 */
export interface NonTopicNote {
  /** Discriminant: this path was parsed and carries no usable `palee_id` */
  readonly palee_non_topic: true;
}

/** Single shared marker payload: the path is the state, the value never varies. */
const NON_TOPIC: NonTopicNote = { palee_non_topic: true };

/**
 * Cap on negatively cached non-topic verdicts (Issue #331).
 *
 * @remarks
 * Non-topic markers live in their own {@link FileCache} rather than sharing the
 * topic cache, because topic lookups must keep their hit rate: in a vault of
 * several thousand ordinary notes, markers written into the topic cache would
 * push every real topic past `MAX_CACHE_ENTRIES` on each scan and turn the fix
 * into a re-parse of the topics it was meant to protect. Separating the caches
 * bounds the markers on their own cap and leaves topic eviction exactly as it
 * was. Markers hold no content — path, `mtime`, `size` and a fingerprint each —
 * so the cap costs well under a megabyte of resident state.
 */
export const MAX_NON_TOPIC_CACHE_ENTRIES = 2000;

/** Module-level negative cache: paths known not to be topic notes */
const nonTopicCache = new FileCache<NonTopicNote>(MAX_NON_TOPIC_CACHE_ENTRIES);

/**
 * Returns the module-level negative ("not a topic") cache.
 *
 * @returns FileCache instance holding non-topic verdicts
 * @remarks
 * Companion of {@link getTopicCache} for Issue #331: it exists so a caller or a
 * test can inspect and clear the negative half of the loader's state. Entries
 * are fingerprint/mtime-validated exactly like topic entries, so an edited file
 * that gains a `palee_id` is loaded on the next pass without any clearing.
 * Unlike the topic cache, it is never injected per call: a snapshot-injected
 * load (`{ contents }`) reads bytes the disk does not have, so it neither reads
 * nor writes either cache.
 */
export function getNonTopicCache(): FileCache<NonTopicNote> {
  return nonTopicCache;
}

/**
 * The normalized view of a PALEE topic note that does not depend on its body.
 *
 * @remarks
 * Everything {@link LoadedTopic} carries except `content` (P3-06): the
 * metadata-only load path ({@link loadTopicMetadata}) returns this shape for
 * the read-only commands, which never read `.content`, so their scan costs one
 * bounded read of the frontmatter head per note instead of a full-body read
 * plus a SHA-256 pass. Field normalization is identical to the full load —
 * both paths build through {@link buildTopicMetadata}.
 */
export interface TopicMetadata extends TopicNode {
  /** Canonical topic ID (`palee_id`) */
  id: string;
  /** Topic title */
  title: string;
  /** Relative POSIX path from the vault root */
  path: string;
  /** Absolute filesystem path to the Markdown note */
  filePath: string;
  /** Parsed YAML frontmatter dictionary */
  frontmatter: Record<string, unknown>;
}

/**
 * Fully materialized in-memory representation of a PALEE topic note loaded from disk.
 */
export interface LoadedTopic extends TopicMetadata {
  /** Full raw Markdown text content */
  content: string;
}

/**
 * Options for {@link loadTopics}.
 */
export interface LoadTopicsOptions {
  /** Pre-scanned array of absolute file paths (avoids duplicate vault walks) */
  files?: string[];
  /**
   * Caller-supplied file contents keyed by absolute path (snapshot injection).
   *
   * @remarks Single-read collection seam (#25): when bytes are provided for
   * a path, they are used verbatim — no filesystem read and no cache
   * read/write — so the loader observes the same snapshot the caller saw.
   * Unlisted paths fall back to the normal read + cache path.
   */
  contents?: Map<string, string>;
  /**
   * Pre-parsed frontmatter keyed by absolute path (P3-07 parse sharing).
   *
   * @remarks
   * Single-read collection seam: when the caller has already parsed the
   * snapshot bytes it injects via `contents`, the loader reuses that verdict
   * for injected paths instead of YAML-parsing the same bytes a second time.
   * Entries are consulted only for paths whose bytes were snapshot-injected
   * — disk-read bytes always parse fresh, because a shared verdict may
   * predate the read. A path absent from the map parses exactly as before,
   * so a caller can withhold any verdict it does not vouch for
   * (collect-vault omits every note carrying a parse diagnostic).
   */
  parsedFrontmatter?: Map<string, Record<string, unknown> | null>;
  /** Cache to read from and populate; defaults to the shared `getTopicCache()` instance */
  cache?: FileCache<LoadedTopic>;
}

/**
 * Parses and clamps a score value to `[0.0, 1.0]` with 4 decimal places.
 *
 * @remarks
 * Delegates the arithmetic to the shared `normalizeScoreOr` (WS4-008), so the
 * loader and the mastery engine cannot round or clamp differently. If `val`
 * cannot be parsed into a finite number, the provided `fallback` value is
 * returned unchanged without clamping.
 *
 * @param val - Score input
 * @param fallback - Default fallback if invalid (default: 0.0)
 * @returns Clamped numeric score or raw fallback
 *
 * @example
 * ```typescript
 * parseScore(0.85432); // 0.8543
 * parseScore('0.5');   // 0.5
 * parseScore(null, 0); // 0
 * ```
 */
function parseScore(val: unknown, fallback: number = 0.0): number {
  // The clamp and the 4-dp rounding live once, in the leaf scoring module
  // (WS4-008). This wrapper only owns the loader's stricter fallback rule:
  // unreadable input yields the caller's default unchanged.
  return normalizeScoreOr(val, fallback);
}

/**
 * Coerces and floors an input value into an integer.
 *
 * @remarks
 * If `val` cannot be parsed into a finite integer, the provided `fallback` value is returned
 * unchanged without integer flooring.
 *
 * @param val - Numeric input
 * @param fallback - Default fallback value (default: 0)
 * @returns Integer value or raw fallback
 *
 * @example
 * ```typescript
 * parseInteger(4.8);   // 4
 * parseInteger('10');  // 10
 * parseInteger(null);  // 0
 * ```
 */
function parseInteger(val: unknown, fallback: number = 0): number {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.floor(val);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return Math.floor(parsed);
    }
  }
  return fallback;
}

/**
 * Coerces an input value into an integer, or `null` when it is not a finite number.
 *
 * @remarks
 * Mirrors {@link parseInteger}'s coercion (finite check, string parsing, flooring)
 * but preserves the optional SM-2 "no value yet" state as `null` instead of a numeric
 * fallback. Quoted YAML numbers (`last_quality: "4"`) therefore parse the same way the
 * sibling integer fields (`interval_days`, `repetition`, `lapses`) already accept them.
 *
 * @param val - Numeric input
 * @returns Integer value, or `null` if the value cannot be parsed into a finite integer
 *
 * @example
 * ```typescript
 * parseOptionalInteger(4.8);   // 4
 * parseOptionalInteger('4');   // 4
 * parseOptionalInteger('bad'); // null
 * parseOptionalInteger(null);  // null
 * ```
 */
function parseOptionalInteger(val: unknown): number | null {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    return Math.floor(val);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return Math.floor(parsed);
    }
  }
  return null;
}

/**
 * Parses a floating-point number with fallback.
 *
 * @param val - Numeric input
 * @param fallback - Default fallback value (default: 0)
 * @returns Floating point number
 *
 * @remarks
 * Verifies numeric finiteness and parses stringified numbers.
 *
 * @example
 * ```typescript
 * parseNumber('2.5', 2.5); // 2.5
 * parseNumber(null, 2.5);  // 2.5
 * ```
 */
function parseNumber(val: unknown, fallback: number = 0): number {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return fallback;
}


/**
 * Extracts the identity fields both load paths derive from a parsed frontmatter.
 *
 * @param frontmatter - Parsed YAML frontmatter, or `null` when the note has none
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param filePath - Absolute path to the Markdown note
 * @returns The narrowed frontmatter plus the trimmed `palee_id`, vault-relative
 *   POSIX path, and resolved title — or `null` when the note carries no usable
 *   `palee_id`
 *
 * @remarks
 * Shared verbatim by {@link loadTopics} and {@link loadTopicMetadata} so the
 * "is this a topic note" predicate and the title fallback cannot drift between
 * a full load and a metadata-only load. The narrowed `frontmatter` travels with
 * the identity so callers never re-narrow the nullable parse result.
 */
function resolveTopicIdentity(
  frontmatter: Record<string, unknown> | null,
  vaultPath: string,
  filePath: string
): { frontmatter: Record<string, unknown>; paleeId: string; relPath: string; title: string } | null {
  if (!frontmatter) return null;
  const rawId = frontmatter.palee_id;
  // P3-13 (#565): one predicate judges "is this a topic" everywhere. A note
  // whose palee_id is absent, blank, or not a string is not a topic; the
  // decline stays silent here by design — a non-topic verdict is cached like
  // any other — and is reported, with the one repair path, by palee validate
  // (valid-topic-id-format) and by the adopt scans' counted B7 skip.
  if (!isValidPaleeId(rawId)) return null;
  return {
    frontmatter,
    paleeId: rawId.trim(),
    relPath: relativeVaultPath(vaultPath, filePath),
    title: typeof frontmatter.title === 'string' && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : stemOfNote(path.basename(filePath)),
  };
}

/**
 * Normalizes a topic note's frontmatter into the shared {@link TopicMetadata} shape.
 *
 * @param identity - Identity fields from {@link resolveTopicIdentity}
 * @param filePath - Absolute filesystem path to the Markdown note
 * @returns The normalized metadata both load paths return
 *
 * @remarks
 * Single source of the normalization rules — fallbacks, score clamping, type
 * coercion, dependency parsing, SM-2 defaults — so a metadata-only load
 * observes exactly the field values the full load would for the same note.
 */
function buildTopicMetadata(
  identity: { frontmatter: Record<string, unknown>; paleeId: string; relPath: string; title: string },
  filePath: string
): TopicMetadata {
  const { frontmatter } = identity;
  const dependsOn = normalizeDependencies(frontmatter.depends_on, frontmatter.dependencies);
  const dependsOnSource = normalizeDependsOnSource(frontmatter.depends_on_source);

  return {
    palee_id: identity.paleeId,
    id: identity.paleeId,
    title: identity.title,
    path: identity.relPath,
    filePath,
    frontmatter,
    difficulty: normalizeDifficulty(frontmatter.difficulty),
    depends_on: dependsOn,
    // `TopicNode.depends_on_source` does not admit an explicit `undefined`
    // under `exactOptionalPropertyTypes`, so the key is omitted (not
    // undefined-valued) when the note declares no source. No consumer
    // distinguishes an absent key from an undefined one.
    ...(dependsOnSource === undefined ? {} : { depends_on_source: dependsOnSource }),
    topic_mastery: parseScore(frontmatter.topic_mastery, 0.0),
    status: typeof frontmatter.status === 'string' ? frontmatter.status.trim().toLowerCase() : 'not_started',
    conceptual: parseScore(frontmatter.conceptual, 0.0),
    practical: parseScore(frontmatter.practical, 0.0),
    debug: parseScore(frontmatter.debug, 0.0),
    feynman: parseScore(frontmatter.feynman, 0.0),
    ease_factor: parseNumber(frontmatter.ease_factor, 2.5),
    interval_days: parseInteger(frontmatter.interval_days, 1),
    repetition: parseInteger(frontmatter.repetition, 0),
    lapses: parseInteger(frontmatter.lapses, 0),
    last_quality: parseOptionalInteger(frontmatter.last_quality),
    assessed_at: normalizeAssessedAt(frontmatter.assessed_at),
    last_reviewed_at: frontmatter.last_reviewed_at ? String(frontmatter.last_reviewed_at) : null,
    due_at: frontmatter.due_at ? String(frontmatter.due_at) : null,
  };
}

/**
 * Byte size of one window in the metadata read (P3-06).
 *
 * @remarks
 * {@link readFrontmatterSlice} stops at the first complete frontmatter block,
 * so a note with a normal frontmatter head costs a single windowed read no
 * matter how large its body is; a note whose frontmatter is longer simply
 * costs one window per 8 KiB of frontmatter.
 */
const METADATA_READ_WINDOW_BYTES = 8192;

/**
 * Raw bytes carried between windows so a closing fence split across a window
 * boundary is still found (P3-06).
 *
 * @remarks
 * The longest closing-fence spelling is `\r\n---` (five bytes), so at most
 * four of its bytes can sit in the previous window; eight gives margin while
 * staying far below one window.
 */
const FENCE_CARRY_BYTES = 8;

/**
 * Bytes needed before the opening-fence verdict can be decided.
 *
 * @remarks
 * A UTF-8 BOM (3 bytes) plus the longest anchored pair this function must recognise
 * — `---\r\n---\r\n` (9 bytes) — fits in 16, with margin for a populated block's
 * opening fence. Below this the read continues: a positive short read is not EOF, and
 * deciding on a partial first window would read `--` as "no frontmatter" and drop the
 * note.
 */
const HEAD_DECISION_BYTES = 16;

/** UTF-8 byte values of the ASCII characters the fence probes match. */
const BYTE_CR = 0x0d;
const BYTE_LF = 0x0a;
const BYTE_DASH = 0x2d;

/**
 * Whether `bytes` starts with the UTF-8 encoding of a leading BOM (U+FEFF).
 *
 * @param bytes - Raw file bytes from offset 0
 * @returns `true` when the first three bytes are `EF BB BF`
 * @remarks
 * Mirrors `parseFrontmatter`'s single leading-BOM strip at the byte level:
 * decoding `EF BB BF` yields U+FEFF, and a partial prefix decodes to U+FFFD
 * instead, which the anchored `^---` check rejects exactly as before.
 */
function hasUtf8Bom(bytes: Buffer): boolean {
  return bytes.length >= 3 &&
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

/**
 * Matches `parseFrontmatter`'s anchored opening fence in raw UTF-8 bytes.
 *
 * @param bytes - Raw bytes from the start of the note (BOM included)
 * @param offset - Byte offset where the content starts, past any BOM
 * @returns The offset just past the opening fence's line break, or `null`
 * @remarks
 * The byte pattern is `---` followed by LF or CRLF — the same anchored
 * `^---\r?\n` match `parseFrontmatter` applies to decoded text. Every byte in
 * the pattern is ASCII, and UTF-8 never encodes a multi-byte character using
 * ASCII bytes, so scanning raw bytes can neither invent nor miss a fence.
 */
function matchOpeningFence(bytes: Buffer, offset: number): number | null {
  if (offset + 3 > bytes.length) return null;
  if (bytes[offset] !== BYTE_DASH || bytes[offset + 1] !== BYTE_DASH || bytes[offset + 2] !== BYTE_DASH) {
    return null;
  }
  const lineBreak = offset + 3;
  if (lineBreak < bytes.length && bytes[lineBreak] === BYTE_LF) return lineBreak + 1;
  if (lineBreak + 1 < bytes.length &&
      bytes[lineBreak] === BYTE_CR && bytes[lineBreak + 1] === BYTE_LF) {
    return lineBreak + 2;
  }
  return null;
}

/**
 * Whether the empty frontmatter shape `parseFrontmatter` matches starts here.
 *
 * @param bytes - Buffered raw bytes
 * @param afterOpener - Offset just past the opening fence's line break
 * @returns `true` when a closing `---` starts immediately after the opener
 * @remarks
 * This mirrors `^---\r?\n---(?:\r?\n)?` after the opener has matched: the
 * optional trailing line break is irrelevant to the verdict, because the
 * empty shape returns no frontmatter whether the block is followed by a
 * newline or body text.
 */
function startsEmptyFenceBlock(bytes: Buffer, afterOpener: number): boolean {
  return afterOpener + 2 < bytes.length &&
    bytes[afterOpener] === BYTE_DASH &&
    bytes[afterOpener + 1] === BYTE_DASH &&
    bytes[afterOpener + 2] === BYTE_DASH;
}

/**
 * Finds the end of the first closing frontmatter fence at or after `from`.
 *
 * @param bytes - Buffered raw bytes
 * @param from - First offset the probe may match at
 * @returns The offset just past the closing fence's `---`, or `null`
 * @remarks
 * Matches `parseFrontmatter`'s first `\r?\n---` in decoded text, at the byte
 * level: either CRLF followed by three dashes or LF followed by three dashes,
 * whichever starts first. Trailing characters after the three dashes (such as
 * `--- ` or `----`) are body text in `parseFrontmatter`, so they are not part
 * of the fence and are excluded by the returned offset. ASCII bytes cannot
 * occur inside a UTF-8 multi-byte sequence, so this probe agrees with the
 * decoded-string regex even when the note carries non-ASCII text.
 */
function findClosingFenceEnd(bytes: Buffer, from: number): number | null {
  for (let i = from; i < bytes.length; i++) {
    if (bytes[i] === BYTE_CR && i + 4 < bytes.length &&
        bytes[i + 1] === BYTE_LF &&
        bytes[i + 2] === BYTE_DASH && bytes[i + 3] === BYTE_DASH && bytes[i + 4] === BYTE_DASH) {
      return i + 5;
    }
    if (bytes[i] === BYTE_LF && i + 3 < bytes.length &&
        bytes[i + 1] === BYTE_DASH && bytes[i + 2] === BYTE_DASH && bytes[i + 3] === BYTE_DASH) {
      return i + 4;
    }
  }
  return null;
}

/**
 * Joins only the first `byteLength` buffered bytes.
 *
 * @param chunks - Read chunks in file order
 * @param byteLength - Number of leading bytes to keep
 * @returns A buffer holding exactly those bytes
 * @remarks
 * Decoding this truncated buffer — rather than the full read windows — is
 * what keeps the body tail out of the returned string (issue #709): V8
 * sliced strings produced from a parsed frontmatter value can retain their
 * backing string, so a slice that includes trailing body bytes would pin the
 * whole read window in memory for the topic's lifetime.
 */
function bytesUpTo(chunks: Buffer[], byteLength: number): Buffer {
  const kept: Buffer[] = [];
  let remaining = byteLength;
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, remaining);
    kept.push(take === chunk.length ? chunk : chunk.subarray(0, take));
    remaining -= take;
  }
  return Buffer.concat(kept);
}

/**
 * Reads only the head of a note up to the end of its frontmatter block.
 *
 * @param filePath - Absolute path to the Markdown note
 * @param maxBytes - Read cap in bytes. The effective bound is the smaller of this and
 *   the opened descriptor's size: the file may have been replaced or appended between
 *   the caller's stat and this open, so the cap is applied to what is actually open.
 * @returns The text through the closing fence (or the bytes read when no block
 *   completes), or `null` when the note cannot be opened or read
 *
 * @remarks
 * P3-06: the metadata-only load path must not pay for note bodies, so this
 * accumulates bounded windows until {@link parseFrontmatter}'s two fence shapes
 * are complete in the text read so far — the empty `---`/`---` block, or a
 * populated block closed by a `---` line — and stops there. The stop shapes
 * mirror `parseFrontmatter`'s anchored fence matches exactly (BOM stripped
 * first, `\r?\n` breaks, the first `\n---` wins), so the bytes this returns
 * always let `parseFrontmatter` reach the same `frontmatter` verdict a full
 * read would: a completed block stays completed in every longer prefix, and a
 * file with no closing fence is read to `maxBytes` (EOF for an under-cap
 * note), which parses exactly like the full read.
 *
 * The scan is incremental and works on raw bytes: the anchored head and
 * empty-block shapes live inside the first window and are decided once, while
 * the closing fence is probed per window against {@link FENCE_CARRY_BYTES}
 * raw carry bytes, so a fence split across a window boundary is still found
 * and every byte is copied and inspected a bounded number of times — a
 * fence-less note costs one pass over its head instead of one re-scan of the
 * whole prefix per window. For a note whose block completes, the fence is
 * located in bytes and the slice is decoded only through the closing fence:
 * the rest of the final read window is body text the metadata path never
 * parses, and leaving it out of the string means parsed values cannot retain
 * it (issue #709). A note with no complete block decodes the bytes it read as
 * before, but yields no topic metadata to retain them through. A multi-byte
 * character cut at a probe edge never contains ASCII fence bytes, so a probe
 * can neither invent nor miss a fence — while the final parse runs over the
 * joined prefix with the block intact.
 */
function readFrontmatterSlice(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    // Bound from the opened descriptor, not the caller's earlier stat: the file may
    // have been replaced or appended in between, and the cap belongs to the size of
    // what is actually open.
    const openedSize = fs.fstatSync(fd).size;
    const limit = Math.max(0, Math.min(maxBytes, openedSize));
    const chunks: Buffer[] = [];
    let total = 0;
    let headDecided = false;
    let carry: Buffer = Buffer.alloc(0);
    let fenceEnd: number | null = null;
    while (total < limit) {
      const windowBytes = Math.min(METADATA_READ_WINDOW_BYTES, limit - total);
      const buf = Buffer.alloc(windowBytes);
      const bytesRead = fs.readSync(fd, buf, 0, windowBytes, total);
      if (bytesRead <= 0) break; // EOF — a positive short read is not the end
      const chunk = buf.subarray(0, bytesRead);
      const chunkStart = total;
      chunks.push(chunk);
      total += bytesRead;
      if (!headDecided) {
        // Decide the anchored shapes once enough bytes are buffered, or when the
        // file/cap ends first: a short read must not be read as a truncated fence.
        if (total < HEAD_DECISION_BYTES && total < limit) continue;
        const soFar = Buffer.concat(chunks);
        const contentStart = hasUtf8Bom(soFar) ? 3 : 0;
        const afterOpener = matchOpeningFence(soFar, contentStart);
        if (afterOpener === null) break; // no frontmatter at byte 0
        if (startsEmptyFenceBlock(soFar, afterOpener)) {
          fenceEnd = afterOpener + 3; // empty fence block complete
          break;
        }
        headDecided = true;
        const headFenceEnd = findClosingFenceEnd(soFar, afterOpener);
        if (headFenceEnd !== null) {
          fenceEnd = headFenceEnd; // populated block complete inside the head
          break;
        }
        carry = soFar.length > FENCE_CARRY_BYTES
          ? Buffer.from(soFar.subarray(soFar.length - FENCE_CARRY_BYTES))
          : soFar;
        continue;
      }
      // Populated-block probe: search the new bytes plus the raw carry, so a
      // fence split across a window boundary is still found while each byte
      // is copied and inspected O(1) times.
      const region = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      const regionFenceEnd = findClosingFenceEnd(region, 0);
      if (regionFenceEnd !== null) {
        fenceEnd = chunkStart - carry.length + regionFenceEnd; // populated block complete
        break;
      }
      carry = region.length > FENCE_CARRY_BYTES
        ? Buffer.from(region.subarray(region.length - FENCE_CARRY_BYTES))
        : region;
    }
    return bytesUpTo(chunks, fenceEnd ?? total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing an already-vanished handle — nothing to recover.
      }
    }
  }
}

/**
 * Scans the vault and parses all Markdown files containing a valid `palee_id`.
 *
 * @remarks
 * Normalizes all frontmatter fields, sets default SM-2 values if omitted,
 * and extracts prerequisite dependencies from `depends_on` or `dependencies` arrays.
 *
 * Two bounds keep a repeated load cheap:
 * - Non-topic verdicts are negatively cached by path in
 *   {@link getNonTopicCache}, fingerprint-validated like every other entry, so
 *   an ordinary note costs one `stat` rather than a read plus a YAML parse on
 *   each scan (#331).
 * - A file larger than `MAX_NOTE_SOURCE_BYTES` is declined stat-first and never
 *   read (#332); `scanNotes` reports the same decline as a per-file diagnostic.
 *
 * Overloads:
 * - `loadTopics(vaultPath, files?)` — legacy positional form; uses the shared topic cache.
 * - `loadTopics(vaultPath, options?)` — options form; pass `{ cache }` to inject a dedicated
 *   `FileCache<LoadedTopic>` (isolated tests, per-consumer caching) and/or `{ files }`.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param files - Optional pre-scanned array of absolute file paths (avoids duplicate vault walks)
 * @param options - Optional loader options (`files`, `contents`,
 *   `parsedFrontmatter`, `cache`)
 * @returns Array of parsed and normalized {@link LoadedTopic} instances
 *
 * @example
 * ```typescript
 * const topics = loadTopics('/path/to/vault');
 * console.log(`Loaded ${topics.length} topics`);
 *
 * // Isolated cache injection:
 * const topics2 = loadTopics('/path/to/vault', { cache: new FileCache() });
 * ```
 */
export function loadTopics(vaultPath: string, files?: string[]): LoadedTopic[];
export function loadTopics(vaultPath: string, options?: LoadTopicsOptions): LoadedTopic[];
export function loadTopics(
  vaultPath: string,
  arg?: string[] | LoadTopicsOptions
): LoadedTopic[] {
  // Runtime `null` (JS callers) must keep the legacy fallback: the old
  // `files ?? walkVault` tolerated it, so null is not treated as options.
  const isOptions = arg !== undefined && arg !== null && !Array.isArray(arg);
  const files = isOptions ? (arg as LoadTopicsOptions).files : (arg as string[] | undefined);
  const contents = isOptions ? (arg as LoadTopicsOptions).contents : undefined;
  const parsedFrontmatter = isOptions
    ? (arg as LoadTopicsOptions).parsedFrontmatter
    : undefined;
  const cache = isOptions
    ? ((arg as LoadTopicsOptions).cache ?? topicCache)
    : topicCache;

  const scanFiles = files ?? walkVault(vaultPath);
  const topics: LoadedTopic[] = [];

  for (const filePath of scanFiles) {
    // Snapshot injection (#25): caller-provided bytes are used verbatim —
    // no read, no cache read, no cache write — so loader and scanner
    // observe the same content even under concurrent edits. Injected
    // content must never enter the cache: it is snapshot truth, not
    // on-disk truth, and a cached injected value would poison later
    // non-snapshot loads against the file's real bytes.
    const injected = contents?.get(filePath);
    let content: string;
    let fromSnapshot = false;
    // The stat the read-cap guard needs is the one the cache entry needs too
    // (WS6-002): one stat per note, not two. Only the disk-read branch has it —
    // snapshot bytes are never cached, so they never need it.
    let measuredStat: { mtimeMs: number; size: number } | undefined;
    if (injected !== undefined) {
      content = injected;
      fromSnapshot = true;
    } else {
      const cached = cache.get(filePath);
      if (cached) {
        topics.push(cached);
        continue;
      }

      // Negative cache (#331): a path already known not to be a topic note.
      // Once a marker has been verified, a hit costs one `stat`, not a read plus
      // a YAML parse, so scan cost tracks the topic count instead of the total
      // vault size. The first hit after the marker is written re-hashes it: the
      // stat it carries was taken before the bytes it fingerprints were read.
      if (nonTopicCache.get(filePath)) {
        continue;
      }

      try {
        // Stat first (#332): a document over the shared read cap is never
        // loaded — an exported log or generated index in the vault is not a
        // note, and reading it whole on every scan made scan cost unbounded.
        // The scan path reports the same decline as a per-file diagnostic;
        // here the file simply is not a topic, exactly as an unreadable one is
        // not, so the skip is silent by design. The same stat gates the type:
        // a pipe or device left at this pathname must not be opened at all,
        // because a read of one can block instead of failing.
        const stats = fs.statSync(filePath);
        if (!isReadableNoteSource(stats)) {
          continue;
        }
        measuredStat = stats;
        content = fs.readFileSync(filePath, 'utf8');
      } catch {
        continue; // Transient error or file deleted/locked by concurrent writer - skip gracefully
      }
    }
    // P3-07: on the snapshot path, a caller-supplied parse of these exact
    // bytes replaces the re-parse. Only injected bytes consult the map —
    // disk-read bytes must parse fresh (a shared verdict may predate the
    // read) — and an absent entry parses as before, so a caller can
    // withhold any verdict it does not vouch for (collect-vault omits
    // every note carrying a parse diagnostic).
    const sharedFrontmatter = fromSnapshot
      ? parsedFrontmatter?.get(filePath)
      : undefined;
    const frontmatter =
      sharedFrontmatter !== undefined
        ? sharedFrontmatter
        : parseFrontmatter(content).frontmatter;

    const identity = resolveTopicIdentity(frontmatter, vaultPath, filePath);
    if (identity === null) {
      // Record the verdict for the next scan. Snapshot bytes are excluded for
      // the same reason topics are: they are not what the disk holds. The
      // measured stat is the pre-read one, so the entry must be verified once
      // before metadata alone can serve it — the same rule the topic entry
      // below gets by default.
      if (!fromSnapshot) {
        nonTopicCache.set(filePath, NON_TOPIC, computeFingerprint(content), measuredStat);
      }
      continue;
    }

    const topic: LoadedTopic = {
      ...buildTopicMetadata(identity, filePath),
      content,
    };

    // Snapshot-injected content never enters the cache — only bytes read
    // from disk in THIS call are cache-worthy (see fromSnapshot above) —
    // and P3-07: it is never fingerprinted either, because the hash only
    // feeds the cache entry the snapshot branch skips.
    if (!fromSnapshot) {
      cache.set(filePath, topic, computeFingerprint(content), measuredStat);
    }
    topics.push(topic);
  }

  return topics;
}

/**
 * Options for {@link loadTopicMetadata}.
 */
export interface LoadTopicMetadataOptions {
  /** Pre-scanned array of absolute file paths (avoids duplicate vault walks) */
  files?: string[];
}

/**
 * Scans the vault and loads every topic note's metadata — everything
 * {@link loadTopics} normalizes, minus the body.
 *
 * @remarks
 * P3-06: `next`, `plan`, `dashboard` and `progress` never read a topic's
 * `.content`, yet the full load paid for every body twice — one
 * `readFileSync` of the whole note and one SHA-256 fingerprint over it. This
 * path reads only the frontmatter head ({@link readFrontmatterSlice}) and
 * hashes nothing, so a scan's IO is bounded by the frontmatter size rather
 * than the note size, while every field is normalized by the same helpers
 * ({@link resolveTopicIdentity}, {@link buildTopicMetadata}) — the returned
 * {@link TopicMetadata} values match {@link loadTopics}' field-for-field.
 *
 * Declines mirror the full load exactly: a note over `MAX_NOTE_SOURCE_BYTES`
 * is skipped stat-first and never opened (ADR-0018's documented decline), an
 * unreadable or vanished note is skipped silently, and a note without a
 * usable `palee_id` is not a topic.
 *
 * Deliberately uncached: a metadata entry would have to be fingerprinted on
 * its frontmatter slice, and `FileCache`'s freshness check validates by
 * re-reading the WHOLE file and re-hashing the full body — the exact IO this
 * path exists to avoid, on every hit inside the unsettled horizon. A bounded
 * slice read is already cheap enough that a cache buys nothing measurable,
 * and keeping the shared topic and non-topic caches exclusive to the full
 * load keeps their full-content fingerprints meaningful. Repeated in-process
 * metadata scans therefore re-read the head; correctness never depends on it.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param options - Optional loader options (`files`)
 * @returns Array of parsed and normalized {@link TopicMetadata} instances
 *
 * @example
 * ```typescript
 * const topics = loadTopicMetadata('/path/to/vault');
 * console.log(`Loaded ${topics.length} topic summaries`);
 * ```
 */
export function loadTopicMetadata(
  vaultPath: string,
  options?: LoadTopicMetadataOptions
): TopicMetadata[] {
  const namedFiles = options?.files;
  const scanFiles = namedFiles ?? walkVault(vaultPath);
  const topics: TopicMetadata[] = [];

  for (const filePath of scanFiles) {
    let stats: fs.Stats;
    try {
      stats = fs.statSync(filePath);
    } catch {
      continue; // Transient error or file deleted/locked by concurrent writer - skip gracefully
    }
    // Stat first (ADR-0018): the same read-cap decline as the full load — the
    // file is never opened, so an oversized document costs no IO. The stat also
    // gates the type, so a pipe left at a note's pathname is never opened.
    if (!isReadableNoteSource(stats)) {
      continue;
    }
    const slice = readFrontmatterSlice(filePath, MAX_NOTE_SOURCE_BYTES);
    if (slice === null) continue;
    const { frontmatter } = parseFrontmatter(slice);
    const identity = resolveTopicIdentity(frontmatter, vaultPath, filePath);
    if (identity === null) continue;
    const metadata = buildTopicMetadata(identity, filePath);
    topics.push(metadata);
  }

  return topics;
}

/**
 * The path of `target` below `root`, or `null` when it is not inside it.
 *
 * @param root - Absolute root to measure against
 * @param target - Absolute path to measure
 * @returns The relative path (`.` for the root itself), or `null` when outside
 * @remarks
 * `path.relative` answers `../…` for an unrelated path and an absolute path when
 * the drives differ on Windows; both mean "not below this root". The comparison
 * is case-insensitive on Windows because `path.relative` already is.
 */
function relativeBelow(root: string, target: string): string | null {
  const relative = path.relative(root, target);
  if (relative === '') return '.';
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

/**
 * Errnos that mean "the filesystem could not answer just now" rather than "this
 * path cannot be resolved". Only these keep the retryable `ECONFLICT` class in
 * {@link loadSelectedTopic}; every other resolution failure is vault-integrity.
 *
 * @remarks
 * Deliberately one entry. `ENOENT` and `ENOTDIR` — the other spellings a moment
 * would produce — are swallowed by `canonicalExistingPrefix`
 * (`src/storage/containment.ts`), which walks up the chain instead of rethrowing
 * them, so they cannot reach this classification; `EISDIR` is not something
 * `fs.realpathSync` reports. Listing an errno no filesystem state can select would
 * be a dead branch, the defect ADR-0040 removes elsewhere in this function.
 */
const TRANSIENT_RESOLUTION_ERRNOS: ReadonlySet<string> = new Set(['EPERM']);

/**
 * Reads the single note a command resolved from its metadata pass, refusing a
 * path that resolves outside the vault.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param filePath - Absolute path the caller resolved for that note
 * @returns The loaded topic, or `undefined` when the note is absent, unreadable,
 *   or not a topic note
 * @throws {NodeError} With code `ECONTAINMENT` when the path resolves outside the
 *   vault or cannot be resolved at all; with `ECONFLICT` when a momentary filesystem
 *   collision prevented the resolution, or when the certified path no longer names
 *   the file that was selected (a redirect or replacement after selection)
 *
 * @remarks
 * `loadTopics(vaultPath, { files: [...] })` opens exactly the paths it is handed
 * and never walks, so the walker's symlink exclusion does not reach that read: a
 * note swapped for a link after metadata resolution would be read from wherever
 * the link points, outside the vault included, and `assess --dry-run` would
 * print that file's stored assessment values. The full scans stay unguarded on
 * purpose — `walkVault` already excludes escaping links, and a `realpathSync`
 * per note is the cost the metadata path exists to remove — so the guard is
 * bound here, to the one read a command actually performs.
 *
 * The read is bound to the certified *file*, not to its name. After the
 * containment assertion the canonical path is `lstat`ed, opened, and the opened
 * descriptor's `dev`/`ino` compared against that stat, and the bytes are taken
 * from the descriptor rather than re-resolved from the path. A substitution of the
 * certified path between the assertion and the read is therefore refused as
 * `ECONFLICT` instead of followed. `O_NOFOLLOW` is not used and could not be:
 * win32 has no such flag (`fs.constants.O_NOFOLLOW` is undefined), and it is the
 * `realpathSync` canonicalisation above that closes the link case.
 *
 * Two windows remain, and this function claims no more than it closes.
 * (1) A path replaced between the containment assertion and the `lstat` is still
 * followed — that gap predates this function and is the one `atomicWrite`
 * documents for the write side. (2) A *content* replacement at the certified path
 * that keeps the victim's `palee_id` and title is indistinguishable from a
 * legitimate concurrent edit; it is the accepted newer-revision case, and the
 * under-lock OCC check in `atomicWrite` remains the control that protects the
 * note. Where a volume reports `ino` as `0` (FAT, some network shares) the
 * identity comparison discriminates nothing, so the binding is skipped there and
 * only the certified path is guaranteed — a named limitation of ADR-0040, not a
 * claim that the binding held.
 *
 * That refusal holds while canonicalisation succeeds. `assertContainedInVault`
 * falls back to the lexical path when `fs.realpathSync` reports `ENOENT`/`ENOTDIR`
 * for a component that is really there, and this function has no way to tell that
 * degradation from a genuinely missing leaf; a link planted behind such a
 * degradation is followed. The gap is in the containment layer and predates this
 * read; the follow-up that would close it is identified and pending, not yet filed —
 * opening it with a named owner is an owner action tracked as PAL-678 R10. ADR-0040
 * records it as a residual rather than as something this docstring can promise away.
 *
 * The destination check compares the note's relative path below the vault root
 * with its relative path after resolution: a vault root reached through a link
 * keeps its relative path, a redirected directory beneath the root does not, and
 * a redirected leaf does not either. Both forms refuse a note that now points
 * somewhere else, before any read, because `atomicWrite` would resolve the same
 * path and record against the replacement; the identity checks below the read are
 * what refuse a replacement that is a different topic.
 *
 * A vault addressed through a *pre-existing* alias whose spelling differs from the
 * canonical one is refused by that comparison, and the refusal is retried rather
 * than followed. ADR-0040 records this as a named limitation, with the reason the
 * previously recorded destination was removed instead of kept.
 */
export function loadSelectedTopic(
  vaultPath: string,
  filePath: string
): LoadedTopic | undefined {
  if (path.resolve(filePath) !== filePath) {
    const ambiguous = new Error(`${filePath} is not a normalized absolute path`) as NodeError;
    ambiguous.code = 'ECONFLICT';
    throw ambiguous;
  }
  let contained: string;
  try {
    contained = assertContainedInVault(vaultPath, filePath);
  } catch (error: unknown) {
    // A containment refusal is the security answer and keeps its code.
    if (isContainmentError(error)) throw error;
    // What is left is the filesystem declining to say where the leaf points right
    // now, and the two possible answers used to get the same one. ADR-0024
    // separates 4 from 3 by whether a retry can change the outcome — 4 is "re-read
    // and re-run", 3 is a vault-integrity condition "no retry makes safe" — so the
    // class follows the errno: a momentary collision (`EPERM`, another writer's
    // rename in progress) is retried, while a symlink cycle, a denied ancestry and
    // a name the path layer cannot express will answer identically on the second
    // attempt, and stamping them retryable told a script to loop forever. An
    // unrecognised errno goes with those: this function cannot promise a retry
    // would clear a code it has never seen, and refusing is the safe direction.
    //
    // The message names the OS cause and carries no `Security error:` prefix.
    // `isContainmentError` recognises the class from the `code` alone, so the
    // routing needs no prefix — and prefixing a cycle that never left the vault
    // would print a security accusation about an ordinary filesystem state, and
    // leave a caller unable to tell a resolution failure from a planted escape.
    //
    // NAMED DEBT (TF-F9): on Windows a genuine traversal denial is reported as
    // `EPERM`, the same errno a momentary rename produces, so this errno-keyed
    // split cannot reclassify it — a real Windows permission failure stays exit 4.
    // ADR-0040 records it as a residual rather than claiming the class is closed.
    const unresolved = new Error(
      `Could not resolve ${filePath} on disk: ${(error as Error).message}`
    ) as NodeError;
    unresolved.code = TRANSIENT_RESOLUTION_ERRNOS.has(String((error as NodeJS.ErrnoException).code))
      ? 'ECONFLICT'
      : 'ECONTAINMENT';
    throw unresolved;
  }
  const moved = (): Error => {
    const error = new Error(`${filePath} resolves to ${contained} since the metadata pass`) as NodeError;
    error.code = 'ECONFLICT';
    return error;
  };
  // A replacement at the certified path is a redirect after selection, which is the
  // `ECONFLICT` class — retryable, and never a security accusation. No cause is
  // asserted beyond the OS errno text, because the observable fact is only that the
  // file behind this name is not the one that was selected.
  const replaced = (): NodeError => {
    const error = new Error(`${filePath} could not be read from the certified path after selection`) as NodeError;
    error.code = 'ECONFLICT';
    return error;
  };
  // The relative path the caller named must survive resolution unchanged. A
  // vault root reached through a link (`/vault-link` → `/real-vault`) keeps the
  // same relative path, so an aliased vault still loads. A directory *beneath*
  // the vault root that was redirected (`/vault/a` → `/vault/.archive`) changes
  // it, and so does a redirected leaf. The named side is read against whichever
  // spelling is a prefix: `walkVault` yields canonical paths while a command's
  // `vaultPath` can keep the config's spelling.
  const canonicalVault = resolveVaultRoot(vaultPath);
  const namedAbs = path.resolve(filePath);
  const namedRelative = relativeBelow(path.resolve(vaultPath), namedAbs)
    ?? relativeBelow(canonicalVault, namedAbs);
  const resolvedRelative = relativeBelow(canonicalVault, contained);
  if (namedRelative === null || resolvedRelative === null || namedRelative !== resolvedRelative) {
    throw moved();
  }
  // Bind the read to the inode the containment assertion certified, so no path
  // resolution happens at read time. Every failure in this block is the same fact —
  // the name no longer holds the selected file — so all of them classify as
  // `ECONFLICT` through `replaced()`. A synthetic `ECONFLICT` can only originate
  // from `replaced()` itself: no Node errno spells that code, so a real filesystem
  // failure is never mistaken for a refusal this function already made.
  // Absence is the documented sentinel, not a refusal. A certified path that no
  // longer exists yields no bytes to bind to, so it keeps returning `undefined` —
  // the contract this function's `@returns` states and the route the callers'
  // "could not be re-read after selection" refusal is built on. Only a path that
  // still exists but is no longer the selected file is a replacement.
  const isAbsence = (error: unknown): boolean => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  };
  let snapshot: string;
  try {
    // `lstatSync`, not `statSync`: an entry swapped for a symlink must not be
    // resolved into the check that is supposed to reject it.
    const certified = fs.lstatSync(contained, { bigint: true });
    // The reading gate the snapshot route below bypasses. `loadTopics` normally
    // declines a non-regular file and an over-cap document from its own stat, but
    // bytes handed in as `contents` never reach that gate, so it has to be applied
    // here: a symlink, socket, device, directory or oversized entry at the
    // certified path is a replacement, and is refused rather than opened.
    if (!isReadableNoteSource(certified)) {
      throw replaced();
    }
    const fd = fs.openSync(contained, 'r');
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      // The binding itself: the descriptor's identity against the one just lstat'ed.
      //
      // DOCUMENTED VACUOUS CASE — not a silent assumption. FAT and some network
      // volumes report `ino === 0` as a placeholder rather than an identity, and
      // every file on them reports the same 0, so the comparison would either refuse
      // everything or nothing. Such a volume skips the identity check and still
      // reads from the descriptor at the certified path; the lstat-to-open window is
      // simply unbound there. ADR-0040 names this limitation.
      const vacuousInode = certified.ino === 0n || opened.ino === 0n;
      if (!vacuousInode && (opened.dev !== certified.dev || opened.ino !== certified.ino)) {
        throw replaced();
      }
      // Bound bytes actually consumed, not just the earlier lstat size: the same
      // inode can grow after that check. Read one byte past the cap to distinguish
      // an exactly-at-cap note from an append that crossed it.
      const chunks: Buffer[] = [];
      let total = 0;
      while (total <= MAX_NOTE_SOURCE_BYTES) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_NOTE_SOURCE_BYTES + 1 - total));
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, total);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        total += bytesRead;
      }
      if (total > MAX_NOTE_SOURCE_BYTES) throw replaced();
      snapshot = Buffer.concat(chunks, total).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error: unknown) {
    if ((error as NodeError).code === 'ECONFLICT') throw error;
    if (isAbsence(error)) return undefined;
    throw replaced();
  }
  // The key and the `files` entry stay the caller's spelling, so
  // `TopicMetadata.filePath` — and with it `replaceAssessedNode` and `atomicWrite` —
  // observe exactly what they did before this binding existed.
  const [topic] = loadTopics(vaultPath, {
    files: [filePath],
    contents: new Map([[filePath, snapshot]]),
  });
  return topic;
}
