/**
 * Memory-Resident File Cache with Unsettled Horizon
 *
 * @remarks
 * Caches parsed frontmatter and AST structures in memory while guarding against stale reads:
 * - **Unsettled Horizon (2,000 ms)**: If a file was modified within the last 2 seconds, re-computes its SHA-256 fingerprint on read to detect in-flight disk edits.
 * - **Outside Unsettled Horizon**: Validates `mtime` and `size` for fast O(1) cache hits.
 * - **Bounded Verification Reads**: A fingerprint check reads no more than the size the entry already compared, so a file that grows mid-check is never pulled into memory whole.
 * - **Automatic Invalidation**: Purges cache entries on size mismatch or missing file states.
 */

import fs from 'fs';
import { computeFingerprint } from './frontmatter';
import { CacheEntry } from '../types/storage';

/**
 * Window in milliseconds (2,000 ms) after a file's last modification during
 * which {@link FileCache.get} re-reads the file and re-verifies its SHA-256
 * fingerprint instead of trusting the cached `mtime`/`size`, so in-flight disk
 * edits landing within the same filesystem-timestamp granularity are not served
 * from a stale cache entry.
 */
const UNSETTLED_HORIZON = 2000;

/**
 * Default maximum number of entries retained in a {@link FileCache} before
 * least-recently-used eviction kicks in.
 *
 * @remarks
 * Bounds memory growth when scanning large vaults. When the cache exceeds this
 * cap, the least recently read or written entry — tracked by the map's own
 * insertion order — is evicted first.
 */
const MAX_CACHE_ENTRIES = 2000;

/**
 * The two stat values a {@link FileCache} entry needs to validate itself.
 *
 * @remarks
 * A caller that has just stat'ed the file passes this in so the cache does not
 * stat it a second time (WS6-002); `fs.Stats` satisfies it structurally.
 */
interface FileStatSnapshot {
  /** Modification time (epoch ms) of the bytes that were read */
  readonly mtimeMs: number;
  /** File size in bytes at that moment */
  readonly size: number;
}

/**
 * Reads a file's text through a descriptor bounded by a size the caller has
 * already compared against a cache entry.
 *
 * @param filePath - Absolute path to the file
 * @param expectedSize - The size the caller's stat described
 * @returns The file's text, or `null` when the file cannot be opened, is no
 *   longer exactly `expectedSize` bytes, or does not yield that many bytes
 *
 * @remarks
 * A verification read must never follow the file past the size the entry
 * vouched for: a document can grow between the caller's stat and this open, and
 * a whole-file read would then pull an arbitrarily large file into memory —
 * including for a negative (non-topic) marker, whose payload is a constant and
 * whose entry promises nothing about the document's current size. The
 * descriptor's own size is compared before the buffer is allocated, and a short
 * read is declined rather than hashed, so an unreadable revision costs an
 * eviction instead of a verdict.
 */
function readBoundedBySize(filePath: string, expectedSize: number): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    if (fs.fstatSync(fd).size !== expectedSize) return null;
    const buffer = Buffer.alloc(expectedSize);
    if (fs.readSync(fd, buffer, 0, expectedSize, 0) !== expectedSize) return null;
    return buffer.toString('utf8');
  } catch {
    // Vanished, unreadable, or replaced mid-read — the caller evicts.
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
 * Generic in-memory file cache keyed by filesystem path.
 *
 * @typeParam T - Type of cached payload (e.g. parsed topic AST, YAML document, or frontmatter dictionary)
 *
 * @remarks
 * Maintains an in-memory map of file paths to their parsed contents, stats (`mtime`, `size`), and SHA-256 content fingerprints.
 * Implements deterministic cache invalidation with zero environment-dependent leaks (`NODE_ENV` independent):
 * - Checks file existence and size via `fs.statSync`.
 * - If modified within the `UNSETTLED_HORIZON` (2,000 ms), reads content and validates SHA-256 fingerprint against disk.
 * - If modified outside the unsettled horizon, verifies `mtime` matches cached timestamp before returning cached data.
 * - Automatically evicts deleted, truncated, or concurrently modified files.
 *
 * @example
 * ```typescript
 * const cache = new FileCache<LoadedTopic>();
 * cache.set('/path/to/note.md', topicData, fingerprint);
 * const cached = cache.get('/path/to/note.md');
 * ```
 */
class FileCache<T = unknown> {
  private cache: Map<string, CacheEntry<T>>;
  private readonly maxEntries: number;

  /**
   * Initializes a new empty FileCache.
   *
   * @param maxEntries - Maximum number of entries to retain before
   *   least-recently-used (LRU) eviction. Defaults to {@link MAX_CACHE_ENTRIES}.
   *
   * @remarks
   * Creates an internal `Map` instance to hold path-to-entry associations.
   *
   * @example
   * ```typescript
   * const cache = new FileCache<Topic>();
   * ```
   */
  constructor(maxEntries: number = MAX_CACHE_ENTRIES) {
    this.cache = new Map();
    this.maxEntries = maxEntries > 0 ? maxEntries : MAX_CACHE_ENTRIES;
  }

  /**
   * Retrieves a cached entry for the given file path if the file has not been modified on disk.
   *
   * @param filePath - Absolute path to cached file
   * @returns Cached data object if valid, or `null` on cache miss / invalidation
   *
   * @remarks
   * Evaluates cache freshness deterministically:
   * 1. If entry not in map, returns `null`.
   * 2. Checks `fs.statSync(filePath)`. If size does not match, entry is deleted and returns `null`.
   * 3. If the entry still owes its first check or is within 2,000ms unsettled horizon, re-reads the file bounded by the entry's size, re-stats it after the read, and recomputes its SHA-256 hash. If both the stat and the hash still match, refreshes the entry's recency and returns data; otherwise evicts entry and returns `null`.
   * 4. If outside unsettled horizon and `mtime` matches, refreshes the entry's recency and returns data; a whole-second `mtime`, which cannot distinguish a same-second edit, is re-verified by fingerprint first.
   * 5. If `mtime` differs, recomputes hash to confirm content equivalence before updating timestamp or evicting.
   * 6. On any filesystem error (e.g. `ENOENT` / deletion), evicts entry and returns `null`.
   *
   * @example
   * ```typescript
   * const data = cache.get('/vault/topic.md');
   * if (data !== null) {
   *   console.log('Cache hit:', data);
   * }
   * ```
   */
  get(filePath: string): T | null {
    const entry = this.cache.get(filePath);
    if (!entry) return null;

    try {
      const stats = fs.statSync(filePath);
      const mtime = stats.mtimeMs;
      const size = stats.size;

      // A path that is no longer a regular file — a pipe or device substituted
      // for the note — has no content to hash and could block the read, so the
      // entry is dropped instead of verified.
      if (!stats.isFile()) {
        this.cache.delete(filePath);
        return null;
      }

      // Size mismatch - cache invalid
      if (entry.size !== size) {
        this.cache.delete(filePath);
        return null;
      }

      // Within unsettled horizon — or a measured snapshot still awaiting its
      // first fingerprint check — recompute fingerprint.
      const now = Date.now();
      if (entry.verifyOnce === true || (now - mtime) < UNSETTLED_HORIZON) {
        if (!this.verify(filePath, entry, stats)) return null;

        // Fingerprint matches - update cache
        entry.mtime = mtime;
        entry.lastVerified = now;
        entry.verifyOnce = false;
        this.touch(filePath, entry);
        return entry.data;
      }

      // Outside unsettled horizon and mtime matches - cache hit
      if (entry.mtime === mtime) {
        // Same-second edits on filesystems with whole-second mtime resolution
        // produce an identical mtime, so mtime equality alone cannot be trusted
        // here. When the mtime carries no sub-second precision, fall back to a
        // fingerprint check before trusting the cached entry (#367).
        if (mtime % 1000 === 0 && !this.verify(filePath, entry, stats)) return null;

        entry.lastVerified = now;
        this.touch(filePath, entry);
        return entry.data;
      }

      // mtime changed outside unsettled horizon - verify fingerprint
      if (!this.verify(filePath, entry, stats)) return null;

      // Fingerprint matches - update mtime
      entry.mtime = mtime;
      entry.lastVerified = now;
      this.touch(filePath, entry);
      return entry.data;

    } catch {
      // File no longer exists or read error
      this.cache.delete(filePath);
      return null;
    }
  }

  /**
   * Stores a data object and its content fingerprint in the cache.
   *
   * @param filePath - Absolute path to cached file
   * @param data - Parsed data payload to store
   * @param fingerprint - Current SHA-256 content hash of the file
   * @param measured - Stat snapshot the caller already has for these bytes.
   *   When supplied, no `fs.statSync` is issued: the loader has just stat'ed the
   *   file for the read-cap guard and read it, so a second stat only repeats the
   *   syscall a one-shot process can never amortise (WS6-002). A stale snapshot
   *   cannot serve stale data — a later `get` compares this size and mtime
   *   against the disk and evicts or re-verifies on any mismatch.
   * @returns Void
   *
   * @remarks
   * Captures current `mtime` and `size` via `fs.statSync`, or uses `measured`
   * when the caller has them. If the file does not exist or stat fails, the
   * entry is not stored.
   *
   * @example
   * ```typescript
   * const hash = computeFingerprint(content);
   * cache.set('/vault/note.md', parsedAst, hash);
   * ```
   */
  set(filePath: string, data: T, fingerprint?: string, measured?: FileStatSnapshot): void {
    try {
      const stats = measured ?? fs.statSync(filePath);
      const fp = fingerprint ?? computeFingerprint(fs.readFileSync(filePath, 'utf8'));
      // Re-insert (rather than overwrite in place) so the map's insertion
      // order stays the recency order {@link evictIfNeeded} reads: `Map.set`
      // keeps an existing key's original slot, which would make a rewritten
      // entry look older than its neighbours.
      this.cache.delete(filePath);
      this.cache.set(filePath, {
        mtime: stats.mtimeMs,
        size: stats.size,
        fingerprint: fp,
        data,
        lastVerified: Date.now(),
        // An entry written from a caller's snapshot carries a stat taken before
        // these bytes were read, so it owes one verification before it may serve
        // a verdict; an entry that stat'ed for itself needs none. There is no way
        // to opt out: the two production writers both pass `measured`, and a
        // caller that suppressed the verification would be asking the cache to
        // trust a snapshot it has not checked — which is the property the entry
        // exists to provide.
        verifyOnce: measured !== undefined,
      });
      this.evictIfNeeded();
    } catch {
      // File doesn't exist - don't cache
    }
  }

  /**
   * Re-reads a cached file and reports whether its bytes still describe the
   * revision the entry was verified against.
   *
   * @param filePath - Absolute path to the cached file
   * @param entry - Entry whose fingerprint the bytes must reproduce
   * @param snapshot - The stat {@link get} compared before this read
   * @returns `true` when the file still carries that stat and hashes to the
   *   entry's fingerprint; `false` after evicting the entry otherwise
   *
   * @remarks
   * The read is bounded by `entry.size` ({@link readBoundedBySize}), the only
   * size this cache has compared, so a document that grew after the lookup stat
   * is declined instead of loaded whole. The stat is then taken again, because
   * a fingerprint match proves only which bytes were hashed: a writer that
   * swaps the file between the lookup stat and the read can leave a matching
   * hash beside the restored revision's `mtime`/`size`, and a later
   * metadata-only hit would then serve a verdict about bytes the cache never
   * hashed for that stat. Requiring the post-read stat to still equal the
   * compared one keeps the entry's stat and its bytes one revision; anything
   * else evicts, since a verification cannot lift `verifyOnce` for a revision
   * it cannot pin down.
   */
  private verify(filePath: string, entry: CacheEntry<T>, snapshot: FileStatSnapshot): boolean {
    const content = readBoundedBySize(filePath, entry.size);
    if (content !== null) {
      const after = fs.statSync(filePath);
      if (after.mtimeMs === snapshot.mtimeMs
        && after.size === snapshot.size
        && computeFingerprint(content) === entry.fingerprint) {
        return true;
      }
    }
    this.cache.delete(filePath);
    return false;
  }

  /**
   * Marks an entry as the most recently used.
   *
   * @param filePath - Path of the entry being served
   * @param entry - The entry the caller is about to return
   * @returns Void
   *
   * @remarks
   * `Map` preserves insertion order, so deleting and re-inserting the key moves
   * it to the tail — the recency order {@link evictIfNeeded} relies on. This is
   * O(1); the previous implementation scanned every entry for the smallest
   * `lastVerified` on each insert beyond the cap, which cost 40 ms at 3,000
   * notes and 361 ms at 10,000 (WS6-002).
   */
  private touch(filePath: string, entry: CacheEntry<T>): void {
    this.cache.delete(filePath);
    this.cache.set(filePath, entry);
  }

  /**
   * Evicts the least-recently-used entry while the cache exceeds its cap.
   *
   * @returns Void
   *
   * @remarks
   * Enforces the LRU bound established by the constructor's `maxEntries`.
   * Recency is the map's own insertion order, refreshed by {@link touch} on
   * every hit and by re-insertion in {@link set}, so eviction is O(1) per call
   * instead of a full scan of the map.
   */
  private evictIfNeeded(): void {
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  /**
   * Manually evicts a specific file entry from the cache.
   *
   * @param filePath - Path to invalidate
   * @returns Void
   *
   * @remarks
   * Removes the corresponding entry from the internal map immediately.
   *
   * @example
   * ```typescript
   * cache.invalidate('/vault/note.md');
   * ```
   */
  invalidate(filePath: string): void {
    this.cache.delete(filePath);
  }

  /**
   * Clears all entries from the cache.
   *
   * @returns Void
   *
   * @remarks
   * Clears the entire internal cache map, resetting memory footprint to zero.
   *
   * @example
   * ```typescript
   * cache.clear();
   * ```
   */
  clear(): void {
    this.cache.clear();
  }
}

export { FileCache, UNSETTLED_HORIZON, MAX_CACHE_ENTRIES };
export type { FileStatSnapshot };
