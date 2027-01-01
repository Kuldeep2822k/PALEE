/**
 * PALEE shared types — storage I/O contracts.
 *
 * @remarks
 * Lock payloads, cache entries, frontmatter parse results, vault-walk options,
 * and scanner output. Add new storage boundary types here.
 */

// ─── Lock ────────────────────────────────────────────────────────────

/**
 * Mutex lock file payload stored within `.palee/locks/<hash>.lockdir/<lock_id>.json`.
 *
 * @remarks
 * Used for cross-process synchronization and race-condition prevention across POSIX and Windows.
 */
export interface LockData {
  /** Unique lock acquisition identifier (`L-YYYYMMDDTHHMMSS-XXXX`) */
  lock_id: string;
  /** Absolute target file path being protected */
  target: string;
  /** OS Process ID holding the lock */
  pid: number;
  /** Host machine hostname */
  hostname: string;
  /** ISO 8601 acquisition timestamp */
  created_at: string;
}

// ─── Cache ───────────────────────────────────────────────────────────

/**
 * Internal cache entry for parsed file representations.
 *
 * @typeParam T - Type of cached payload data
 */
export interface CacheEntry<T = unknown> {
  /** Modification time (epoch ms) */
  mtime: number;
  /** File size in bytes */
  size: number;
  /** SHA-256 content digest */
  fingerprint: string;
  /** Cached parsed data payload */
  data: T;
  /** Timestamp (epoch ms) when cache validity was last verified */
  lastVerified: number;
  /** A caller-supplied stat was used; verify the fingerprint once on first get. */
  verifyOnce?: boolean;
}

// ─── Frontmatter & Vault Scan ────────────────────────────────────────

/**
 * Result of parsing YAML frontmatter from a Markdown document.
 */
export interface FrontmatterResult {
  /** Parsed YAML key-value dictionary, or null if no frontmatter / malformed */
  frontmatter: Record<string, unknown> | null;
  /** Markdown document body with frontmatter stripped */
  body: string;
  /** Raw YAML string content between `---` delimiters, or null */
  raw: string | null;
  /** Error message if parsing failed */
  error?: string;
}

/** Options for traversing the vault filesystem */
export interface WalkOptions {
  /** Whether to traverse symbolic links (default: false) */
  followSymlinks?: boolean;
  /** Optional custom directory names to exclude from traversal */
  excludeDirs?: string[];
}

/**
 * Per-file frontmatter parse outcome used by the validation framework (#25).
 *
 * @remarks
 * One entry per scanned Markdown file. A file with malformed YAML keeps
 * `frontmatter: null` plus the parser message, so a bad note can be reported
 * as a validation warning instead of aborting the whole vault scan.
 */
export interface ScannedNote {
  /** Absolute path of the scanned Markdown file */
  absolutePath: string;
  /** Relative POSIX path from the vault root */
  relativePath: string;
  /**
   * Parsed frontmatter dictionary, or `null` when absent or malformed.
   *
   * @remarks Caveat: YAML that parses to a non-object (a scalar, list, or
   * comment-only block) still populates this field — callers must treat it
   * as `unknown`, not assume a plain object shape.
   */
  frontmatter: Record<string, unknown> | null;
  /** Parser error message when the YAML could not be parsed */
  parseError?: string;
  /**
   * Read error message when the file could not be read at all
   * (deleted mid-scan, locked by a concurrent writer).
   *
   * @remarks The note is retained so rules can warn that validation ran on
   * an incomplete snapshot; `frontmatter` is `null` and `content` absent.
   */
  readError?: string;
  /**
   * Raw file content, populated only when the caller passes
   * `includeContent: true` to {@link scanNotes} and the read succeeded.
   *
   * @remarks Lets collectors build a single-read snapshot: parse outcomes
   * and derived topic loading can share one set of bytes per file.
   */
  content?: string;
}
