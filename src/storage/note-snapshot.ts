/**
 * Contained Note Snapshots
 *
 * @remarks
 * One bounded, non-following reader shared by draft recovery, the session-start
 * leftover gate and the session loader. Each caller used to spell its own
 * `readFileSync` with a different mix of containment, type and size checks;
 * keeping the policy in one place means a link, FIFO, oversized file or entry
 * swapped between `lstat` and `open` is refused the same way everywhere.
 */

import fs from 'fs';
import { assertContainedInVault } from './containment';
import { MAX_NOTE_SOURCE_BYTES } from './source-cap';

/** A note read through a verified descriptor. */
export interface NoteSnapshot {
  /** UTF-8 text read from the descriptor, bounded by the caller's cap */
  content: string;
  /** Modification time reported by the same verified `fstat` */
  mtimeMs: number;
  /** On-disk byte size reported by the verified `fstat` */
  size: number;
}

/** Detailed outcome so loaders can keep a useful read-error message. */
export type NoteSnapshotResult =
  | { ok: true; snapshot: NoteSnapshot }
  | { ok: false; reason: string };

/**
 * Largest draft the explicit Save recovery path will read, in bytes — 8 MiB.
 *
 * @remarks
 * `writeDraftCheckpoint` never capped `bodyContent`, so draft checkpoints larger
 * than the normal note ceiling can already exist. Automatic recovery (the
 * session-start gate) still refuses them at the normal cap, but an explicit
 * interactive Save must be able to rescue their notes; this generous recovery
 * ceiling keeps that path bounded while preserving compatibility.
 */
export const MAX_RECOVERY_SOURCE_BYTES = 8 * 1024 * 1024;

/**
 * Extra bytes recovery allows on completion notes it wrote itself, so a
 * near-cap draft whose saved note grows past the normal read cap by a
 * frontmatter/envelope/marker is still recognized on retry.
 */
export const RECOVERY_ENVELOPE_SLACK_BYTES = 8 * 1024;

/**
 * Bounded ceiling used by the session loader / validation for a session note:
 * the largest completed note an explicit Save can write (an oversized draft at
 * the recovery cap plus its envelope/marker slack).
 */
export const MAX_SESSION_NOTE_BYTES =
  MAX_RECOVERY_SOURCE_BYTES + RECOVERY_ENVELOPE_SLACK_BYTES;

/**
 * Small cap for the YAML frontmatter fence of session notes. Large Save output
 * only enlarges the body; bounding the fence separately keeps the 8 MiB loader
 * ceiling from letting a hostile note retain a multi-megabyte parsed mapping.
 */
export const MAX_SESSION_FRONTMATTER_BYTES = 16 * 1024;

/**
 * Recovery's candidate-read ceiling for a draft of the given on-disk byte size:
 * the normal note cap, or the draft plus room for the frontmatter/envelope/
 * marker a Save adds, whichever is larger. Shared by the recovery scans, the
 * session-start gate and validation's per-draft recovery warning.
 */
export function recoveryCandidateReadLimit(draftBytes: number): number {
  return Math.max(MAX_NOTE_SOURCE_BYTES, draftBytes + RECOVERY_ENVELOPE_SLACK_BYTES);
}

/**
 * Returns true when a note's opening `---` frontmatter fence either closes after
 * `maxBytes` bytes or does not close within them. Checks only the prefix up to
 * the cap so an oversized fence is refused before YAML parsing.
 */
export function sessionFrontmatterExceedsCap(
  content: string,
  maxBytes: number = MAX_SESSION_FRONTMATTER_BYTES
): boolean {
  // parseFrontmatter strips one leading BOM before anchoring its fence regex;
  // mirror that normalization so BOM-prefixed headers cannot bypass the cap.
  const normalized = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const opener = /^---\r?\n/.exec(normalized);
  if (!opener) return false;
  let bytes = Buffer.byteLength(opener[0], 'utf8');
  if (bytes > maxBytes) return true;
  let pos = opener[0].length;
  while (pos <= normalized.length) {
    const newline = normalized.indexOf('\n', pos);
    const end = newline === -1 ? normalized.length : newline;
    const rawLine = normalized.slice(pos, end);
    // parseFrontmatter closes at the first `\n---` prefix, so a closing fence
    // with trailing whitespace/text (`--- `, `----`, `---x`) still ends the
    // header; those trailing characters are body bytes, not frontmatter. Count
    // only the three fence bytes on that line (and never count a CR/LF there).
    if (rawLine.startsWith('---')) return bytes + 3 > maxBytes;
    // Count raw line bytes including CR plus the LF separator: CRLF is two
    // bytes, not one. Body bytes after the closing fence never contribute.
    bytes += Buffer.byteLength(rawLine, 'utf8') + (newline === -1 ? 0 : 1);
    if (bytes > maxBytes) return true;
    if (newline === -1) break;
    pos = newline + 1;
  }
  // An unterminated fence under the byte cap is left for parseSessionNote to
  // classify as malformed frontmatter; only the cap refusal happens here.
  return false;
}

/**
 * Reads one note through a contained, non-following regular-file descriptor.
 *
 * @param vaultPath - Vault root path
 * @param notePath - Absolute path to the candidate note
 * @param maxBytes - Maximum on-disk size the caller is willing to load
 * @returns The verified snapshot or the reason it is unusable
 *
 * @remarks
 * Checks containment, `lstat` regular non-symlink type and size, opens with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies `fstat` is the same regular
 * file (`dev`/`ino`) under the cap, and reads at most `maxBytes + 1` bytes.
 * `O_NONBLOCK` is what keeps a FIFO from blocking `open(2)` until a writer
 * connects; `O_NOFOLLOW` is 0 on win32, so the `lstat` type gate is the
 * cross-platform guard. Cancellation/read errors return `{ ok: false }` rather
 * than throwing so a bad candidate costs only its own evidence.
 */
export function readNoteSnapshotResult(
  vaultPath: string,
  notePath: string,
  maxBytes: number = MAX_NOTE_SOURCE_BYTES
): NoteSnapshotResult {
  try {
    assertContainedInVault(vaultPath, notePath);
    const before = fs.lstatSync(notePath);
    if (before.isSymbolicLink() || !before.isFile()) {
      return { ok: false, reason: 'is not a regular file' };
    }
    if (before.size > maxBytes) {
      return {
        ok: false,
        reason: `Oversized source: ${before.size} bytes exceeds the ${maxBytes} byte note read cap; the file was not read`,
      };
    }
    const openFlags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(notePath, openFlags);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { ok: false, reason: 'is not a regular file' };
      if (stat.size > maxBytes) {
        return {
          ok: false,
          reason: `Oversized source: ${stat.size} bytes exceeds the ${maxBytes} byte note read cap; the file was not read`,
        };
      }
      if (stat.dev !== before.dev || stat.ino !== before.ino) {
        return { ok: false, reason: 'changed while being inspected' };
      }
      // Allocate from the verified descriptor size, not the ceiling: a small
      // note should not allocate a multi-megabyte recovery buffer, while the
      // extra byte still detects growth past fstat/the cap.
      const buffer = Buffer.allocUnsafe(Math.min(maxBytes, stat.size) + 1);
      let total = 0;
      while (total < buffer.length) {
        const read = fs.readSync(fd, buffer, total, buffer.length - total, null);
        if (read === 0) break;
        total += read;
      }
      if (total > maxBytes) {
        return {
          ok: false,
          reason: `Oversized source: more than ${maxBytes} bytes read; the file was not loaded`,
        };
      }
      if (total === buffer.length && stat.size < maxBytes) {
        // The file grew beyond the size its verified descriptor reported.
        return { ok: false, reason: 'changed while being inspected' };
      }
      return {
        ok: true,
        snapshot: {
          content: buffer.toString('utf8', 0, total),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        },
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Convenience wrapper returning only the snapshot, or `null` when unusable.
 */
export function readNoteSnapshot(
  vaultPath: string,
  notePath: string,
  maxBytes: number = MAX_NOTE_SOURCE_BYTES
): NoteSnapshot | null {
  const result = readNoteSnapshotResult(vaultPath, notePath, maxBytes);
  return result.ok ? result.snapshot : null;
}
