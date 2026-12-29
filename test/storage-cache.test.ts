import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { FileCache, UNSETTLED_HORIZON, MAX_CACHE_ENTRIES } from '../src/storage/cache';
import { computeFingerprint } from '../src/storage/frontmatter';
import { MAX_NOTE_SOURCE_BYTES } from '../src/storage/source-cap';

describe('File Cache', () => {
  let testDir: string;
  let testFile: string;
  let cache: FileCache;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cache-test-'));
    testFile = path.join(testDir, 'test.md');
    cache = new FileCache();
  });

  after(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  test('unsettled horizon is 2 seconds', () => {
    assert.strictEqual(UNSETTLED_HORIZON, 2000);
  });

  test('cache miss returns null', () => {
    const result = cache.get('/nonexistent/file.md');
    assert.strictEqual(result, null);
  });

  test('cache hit returns data', () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    cache.set(testFile, { title: 'Test' }, fingerprint);
    const cached = cache.get(testFile);

    assert.deepStrictEqual(cached, { title: 'Test' });
  });

  test('cache invalidates on size mismatch', () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    cache.set(testFile, { title: 'Test' }, fingerprint);

    // Modify file
    fs.writeFileSync(testFile, '# Test\n\nMore content', 'utf8');

    const cached = cache.get(testFile);
    assert.strictEqual(cached, null, 'Cache should invalidate on size change');
  });

  test('cache recomputes fingerprint within unsettled horizon', () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    cache.set(testFile, { title: 'Test' }, fingerprint);

    // File is fresh - within 2 seconds
    // Modify content but keep same size
    const newContent = '# Best';
    assert.strictEqual(newContent.length, content.length);
    fs.writeFileSync(testFile, newContent, 'utf8');

    const cached = cache.get(testFile);
    assert.strictEqual(cached, null, 'Cache should invalidate when fingerprint changes within unsettled horizon');
  });

  test('cache hit outside unsettled horizon with mtime match', async () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    // Set file mtime to 3 seconds ago (outside unsettled horizon)
    const oldTime = (Date.now() - 3000) / 1000;
    fs.utimesSync(testFile, oldTime, oldTime);

    cache.set(testFile, { title: 'Test' }, fingerprint);

    const cached = cache.get(testFile);
    assert.deepStrictEqual(cached, { title: 'Test' }, 'Cache should hit outside unsettled horizon');
  });

  test('invalidate removes entry', () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    cache.set(testFile, { title: 'Test' }, fingerprint);
    cache.invalidate(testFile);

    const cached = cache.get(testFile);
    assert.strictEqual(cached, null);
  });

  test('clear removes all entries', () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    cache.set(testFile, { title: 'Test' }, fingerprint);
    cache.clear();

    const cached = cache.get(testFile);
    assert.strictEqual(cached, null);
  });

  test('cache handles file deletion gracefully', () => {
    const content = '# Test';
    fs.writeFileSync(testFile, content, 'utf8');
    const fingerprint = computeFingerprint(content);

    cache.set(testFile, { title: 'Test' }, fingerprint);
    fs.unlinkSync(testFile);

    const cached = cache.get(testFile);
    assert.strictEqual(cached, null, 'Cache should return null for deleted files');
  });

  test('fingerprint fallback catches same-second edit outside horizon (#367)', () => {
    const original = '# Test';
    fs.writeFileSync(testFile, original, 'utf8');

    // Pin a whole-second mtime well outside the unsettled horizon. On a
    // whole-second mtime the sub-second component is absent, so mtime equality
    // alone cannot distinguish a same-second edit.
    const pinnedSec = Math.floor((Date.now() - 10000) / 1000);
    fs.utimesSync(testFile, pinnedSec, pinnedSec);

    cache.set(testFile, { title: 'Original' }, computeFingerprint(original));

    // Edit the file in place, same byte length, then force the identical
    // whole-second mtime back so the mtime check would report a false hit.
    const edited = '# Best';
    assert.strictEqual(edited.length, original.length);
    fs.writeFileSync(testFile, edited, 'utf8');
    fs.utimesSync(testFile, pinnedSec, pinnedSec);

    const cached = cache.get(testFile);
    assert.strictEqual(
      cached,
      null,
      'Fingerprint fallback should detect the changed content the mtime check misses',
    );
  });

  test('a same-size edit that moves the mtime outside the horizon is caught by the fingerprint (#565)', () => {
    // The branch the other cases miss: mtime differs *and* the file is past the
    // unsettled horizon, so mtime equality cannot decide it and only the re-hash
    // can. Without this, deleting the fingerprint comparison keeps the suite green
    // while `plan`/`next` serve stale state for the rest of the process.
    const original = '# Test';
    const pinned = (Date.now() - 10000) / 1000;
    fs.writeFileSync(testFile, original, 'utf8');
    fs.utimesSync(testFile, pinned, pinned);
    cache.set(testFile, { title: 'Original' }, computeFingerprint(original));

    const edited = '# Best';
    assert.strictEqual(edited.length, original.length, 'precondition: same byte length');
    fs.writeFileSync(testFile, edited, 'utf8');
    const later = pinned + 3;
    fs.utimesSync(testFile, later, later);

    assert.strictEqual(cache.get(testFile), null, 'the re-hash must evict a same-size edit');
  });

  test('a same-size rewrite with identical bytes and a moved mtime stays a hit (#565)', () => {
    // Mirror of the case above: an mtime move alone is not an edit, so the
    // fingerprint match must keep the entry instead of evicting on suspicion.
    const content = '# Test';
    const pinned = (Date.now() - 10000) / 1000;
    fs.writeFileSync(testFile, content, 'utf8');
    fs.utimesSync(testFile, pinned, pinned);
    cache.set(testFile, { title: 'Same' }, computeFingerprint(content));

    const later = pinned + 5;
    fs.utimesSync(testFile, later, later);

    assert.deepStrictEqual(
      cache.get(testFile),
      { title: 'Same' },
      'a matching fingerprint must survive an mtime move'
    );
  });

  test('cache evicts past the cap, oldest lastVerified first (#368)', () => {
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cache-cap-'));
    try {
      const cap = 3;
      const bounded = new FileCache<{ id: number }>(cap);
      const files: string[] = [];

      // Fill the cache exactly to its cap. Each set() stamps lastVerified, so
      // files[0] is the least-recently-verified entry.
      for (let i = 0; i < cap; i++) {
        const f = path.join(capDir, `note-${i}.md`);
        const body = `# Note ${i}`;
        fs.writeFileSync(f, body, 'utf8');
        bounded.set(f, { id: i }, computeFingerprint(body));
        files.push(f);
      }

      // All cap entries are present.
      for (let i = 0; i < cap; i++) {
        const cachedFile = files[i];
        assert.ok(cachedFile !== undefined);
        assert.deepStrictEqual(bounded.get(cachedFile), { id: i });
      }

      // get() above refreshed lastVerified for files[0..cap-1] in order, so
      // files[0] is once again the oldest. Insert one more over the cap.
      const overflow = path.join(capDir, 'note-overflow.md');
      const overflowBody = '# Overflow';
      fs.writeFileSync(overflow, overflowBody, 'utf8');
      bounded.set(overflow, { id: 999 }, computeFingerprint(overflowBody));

      // The oldest-lastVerified entry (files[0]) must have been evicted.
      const [oldestFile, secondFile] = files;
      assert.ok(oldestFile !== undefined && secondFile !== undefined);
      const newestFile = files[cap - 1];
      assert.ok(newestFile !== undefined);
      assert.strictEqual(
        bounded.get(oldestFile),
        null,
        'Oldest-lastVerified entry should be evicted once the cap is exceeded',
      );
      // Newer entries and the overflow entry survive.
      assert.deepStrictEqual(bounded.get(secondFile), { id: 1 });
      assert.deepStrictEqual(bounded.get(newestFile), { id: cap - 1 });
      assert.deepStrictEqual(bounded.get(overflow), { id: 999 });
    } finally {
      fs.rmSync(capDir, { recursive: true, force: true });
    }
  });

  test('default cache cap is a bounded positive constant (#368)', () => {
    assert.ok(Number.isInteger(MAX_CACHE_ENTRIES) && MAX_CACHE_ENTRIES > 0);
  });

  /**
   * A file whose mtime is old enough and fine enough to be a metadata-only hit.
   *
   * @param file - File to stamp
   * @remarks
   * Older than `UNSETTLED_HORIZON` so the horizon cannot force a re-read, and
   * carrying a fractional millisecond so the #367 whole-second fallback cannot
   * either. A recency assertion over such an entry measures `touch` alone.
   */
  const settleMtime = (file: string): void => {
    const pinned = Math.floor((Date.now() - 10_000) / 1000) * 1000 + 250;
    fs.utimesSync(file, new Date(pinned), new Date(pinned));
  };

  test('a read refreshes recency, so the entry it did not touch is evicted first', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cache-recency-read-'));
    try {
      const [a, b, c] = ['a.md', 'b.md', 'c.md'].map((name) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, `# ${name}`, 'utf8');
        settleMtime(file);
        return file;
      });
      assert.ok(a !== undefined && b !== undefined && c !== undefined);
      const bounded = new FileCache<{ id: string }>(2);
      bounded.set(a, { id: 'A' }, computeFingerprint('# a.md'));
      bounded.set(b, { id: 'B' }, computeFingerprint('# b.md'));

      // Reading A must move it to the tail. Deleted, this leaves the map in
      // insertion order and B — the entry the cap should keep — is evicted.
      assert.deepStrictEqual(bounded.get(a), { id: 'A' });
      bounded.set(c, { id: 'C' }, computeFingerprint('# c.md'));

      assert.deepStrictEqual(bounded.get(a), { id: 'A' }, 'the read entry survives the eviction');
      assert.strictEqual(bounded.get(b), null, 'the untouched entry is the least recently used');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a rewrite refreshes recency, so the entry it did not touch is evicted first', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cache-recency-set-'));
    try {
      const a = path.join(dir, 'a.md');
      const b = path.join(dir, 'b.md');
      const c = path.join(dir, 'c.md');
      for (const file of [a, b, c]) {
        fs.writeFileSync(file, `# ${path.basename(file)}`, 'utf8');
        settleMtime(file);
      }
      const bounded = new FileCache<{ id: string }>(2);
      bounded.set(a, { id: 'A' }, computeFingerprint('# a.md'));
      bounded.set(b, { id: 'B' }, computeFingerprint('# b.md'));

      // Re-storing A must move it to the tail. `Map.set` keeps an existing
      // key's original slot, so without the delete/re-insert in `set` A stays
      // the oldest entry and is evicted below instead of B.
      fs.writeFileSync(a, '# a2.md', 'utf8');
      settleMtime(a);
      bounded.set(a, { id: 'A2' }, computeFingerprint('# a2.md'));
      bounded.set(c, { id: 'C' }, computeFingerprint('# c.md'));

      assert.deepStrictEqual(bounded.get(a), { id: 'A2' }, 'the rewritten entry survives');
      assert.strictEqual(bounded.get(b), null, 'the entry never written again is evicted');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Counts content reads a verification performs, whichever entry they serve.
   *
   * @param body - Code under observation
   * @returns The callback result, and how many descriptor reads ran
   * @remarks
   * `FileCache` verifies through `readSync` on a descriptor bounded by the
   * entry's size, so a whole-file counter would report every verification as no
   * read at all and let a `verifyOnce` regression pass.
   */
  function countContentReads<T>(body: () => T): { result: T; reads: number } {
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.readSync;
    let reads = 0;
    holder.readSync = ((...args: unknown[]): unknown => {
      reads += 1;
      return (original as unknown as (...a: unknown[]) => unknown).apply(fs, args);
    }) as typeof fs.readSync;
    try {
      return { result: body(), reads };
    } finally {
      holder.readSync = original;
    }
  }

  /**
   * Records how many bytes each descriptor read asks for while `body` runs.
   *
   * @param body - Code under observation
   * @returns The callback result and the requested length of every `readSync`
   *
   * @remarks
   * The property a verification read must hold is a *bound*, not an API choice:
   * it may never follow the file past the size the entry vouched for. Counting
   * calls to a particular function cannot express that — an unbounded read that
   * still goes through `readSync` asks for the whole document and trips no
   * counter (ADR-0026 review, TF-F1). Each requested length is the allocation
   * the read is prepared to fill, so this measures the bound itself.
   */
  function measureReadBytes<T>(body: () => T): { result: T; requests: number[] } {
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.readSync;
    const requests: number[] = [];
    holder.readSync = ((fd: number, buffer: Uint8Array, offset: number, length: number, ...rest: unknown[]): unknown => {
      requests.push(length);
      return (original as unknown as (...a: unknown[]) => unknown).apply(fs, [fd, buffer, offset, length, ...rest]);
    }) as typeof fs.readSync;
    try {
      return { result: body(), requests };
    } finally {
      holder.readSync = original;
    }
  }

  /**
   * A stat snapshot as the loader hands it over: taken for the read-cap guard,
   * before the bytes are read (WS6-002).
   *
   * @remarks
   * The mtime is old enough to be outside `UNSETTLED_HORIZON` and carries a
   * fractional second, so nothing but `verifyOnce` can force the fingerprint
   * comparison this pair of tests is about: a whole-second mtime would trip the
   * #367 fallback instead, and a fresh one would trip the horizon.
   */
  const measuredSnapshot = (file: string): { mtimeMs: number; size: number; pin: number } => {
    const pinned = Math.floor((Date.now() - 60_000) / 1000) + 0.123;
    fs.utimesSync(file, pinned, pinned);
    const stats = fs.statSync(file);
    return { mtimeMs: stats.mtimeMs, size: stats.size, pin: pinned };
  };

  test('a measured snapshot still serves the entry after one fingerprint check', () => {
    const file = path.join(testDir, 'measured-hit.md');
    const content = '# Measured hit\nbody\n';
    fs.writeFileSync(file, content, 'utf8');
    const measured = measuredSnapshot(file);

    const measuredCache = new FileCache();
    measuredCache.set(file, { topic: 'A' }, computeFingerprint(content), measured);

    const first = countContentReads(() => measuredCache.get(file));
    assert.deepStrictEqual(
      first.result,
      { topic: 'A' },
      'the caller-supplied stat must replace the stat, not disable the cache'
    );
    assert.strictEqual(first.reads, 1, 'the first lookup owes the entry one fingerprint check');

    // The check is once per entry: the second read takes the metadata-only path.
    // Deleting the `verifyOnce` clear would re-open and re-hash the note here,
    // which is the read whose absence this asserts.
    const second = countContentReads(() => measuredCache.get(file));
    assert.deepStrictEqual(second.result, { topic: 'A' });
    assert.strictEqual(second.reads, 0, 'the verified entry must not be read again');
  });

  test('a path that is no longer a regular file is evicted without a read', () => {
    const file = path.join(testDir, 'became-a-pipe.md');
    const content = '# note\n';
    fs.writeFileSync(file, content, 'utf8');
    const measuredCache = new FileCache();
    measuredCache.set(file, { topic: 'X' }, computeFingerprint(content));

    const holder = fs as unknown as Record<string, unknown>;
    const realStat = fs.statSync;
    const realRead = fs.readSync;
    let reads = 0;
    holder.statSync = ((...args: unknown[]): unknown => {
      const stats = (realStat as unknown as (...a: unknown[]) => unknown).apply(fs, args) as fs.Stats;
      // The path now stats as a pipe with the size the entry recorded: only the
      // type check stands between the cache and a read that would block.
      return { mtimeMs: stats.mtimeMs, size: stats.size, isFile: () => false } as unknown as fs.Stats;
    }) as typeof fs.statSync;
    holder.readSync = ((...args: unknown[]): unknown => {
      reads += 1;
      return (realRead as unknown as (...a: unknown[]) => unknown).apply(fs, args);
    }) as typeof fs.readSync;
    try {
      assert.strictEqual(measuredCache.get(file), null, 'a non-regular path is never served');
      assert.strictEqual(reads, 0, 'nothing was read from it');
    } finally {
      holder.statSync = realStat;
      holder.readSync = realRead;
    }
  });

  test('a measured snapshot cannot serve a file another writer swapped and restored', () => {
    const file = path.join(testDir, 'measured-race.md');
    const originalBytes = '# Topic A\nbody\n';
    const swappedBytes = '# Topic B\nbody\n';
    assert.strictEqual(swappedBytes.length, originalBytes.length, 'the swap must keep the size identical');

    fs.writeFileSync(file, originalBytes, 'utf8');
    const measured = measuredSnapshot(file);

    // What the loader stores when another process swaps A for equal-length B
    // between its stat and its read: B's fingerprint, A's metadata.
    const measuredCache = new FileCache();
    measuredCache.set(file, { topic: 'B' }, computeFingerprint(swappedBytes), measured);

    // The other process now restores A, mtime and size included. The *same* pin the
    // snapshot was taken at is reused: deriving a fresh one from the clock could land
    // in a later second, and the resulting mtime mismatch would send `get` down the
    // fingerprint path on its own — letting a verifyOnce regression pass.
    fs.writeFileSync(file, originalBytes, 'utf8');
    fs.utimesSync(file, measured.pin, measured.pin);
    const restored = fs.statSync(file);
    assert.strictEqual(restored.mtimeMs, measured.mtimeMs, 'the fixture must restore the measured mtime exactly');
    assert.strictEqual(restored.size, measured.size);

    assert.strictEqual(
      measuredCache.get(file),
      null,
      'the first read of a measured entry must fingerprint-check instead of trusting mtime and size'
    );
  });

  test('a file that grows between the lookup stat and the verification read is evicted, not read whole', () => {
    const file = path.join(testDir, 'growth-race.md');
    const content = '# Topic A\nbody\n';
    fs.writeFileSync(file, content, 'utf8');
    const measured = measuredSnapshot(file);

    const raceCache = new FileCache();
    raceCache.set(file, { topic: 'A' }, computeFingerprint(content), measured);

    // The growth lands in the window nothing bounds: the lookup stat still
    // describes the small revision the entry was built from, so the read that
    // follows it would pull the whole document into memory. The entry's own size
    // is the only size this cache has vouched for, so that is the read's bound.
    const originalStatSync = fs.statSync;
    const originalReadFileSync = fs.readFileSync;
    let grew = false;
    let wholeReads = 0;
    fs.statSync = ((...args: unknown[]): fs.Stats => {
      const stats = (originalStatSync as (...a: unknown[]) => fs.Stats)(...args);
      if (!grew && String(args[0]) === file) {
        grew = true;
        fs.appendFileSync(file, 'x'.repeat(MAX_NOTE_SOURCE_BYTES), 'utf8');
      }
      return stats;
    }) as typeof fs.statSync;
    fs.readFileSync = ((...args: unknown[]): unknown => {
      if (String(args[0]) === file) wholeReads += 1;
      return (originalReadFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readFileSync;

    let cached: unknown;
    const observed = (() => {
      try {
        return measureReadBytes(() => {
          cached = raceCache.get(file);
        });
      } finally {
        fs.statSync = originalStatSync;
        fs.readFileSync = originalReadFileSync;
      }
    })();
    const requests = observed.requests;

    const pulled = requests.reduce((total, n) => total + n, 0);
    assert.ok(grew, 'precondition: the writer grew the file after the lookup stat');
    assert.strictEqual(cached, null, 'a document past the entry size must not be served');
    assert.strictEqual(wholeReads, 0, 'the verification read must not fall back to a whole-file read');
    // The bound itself. `wholeReads` only sees an API change of shape; a mutant
    // that keeps the descriptor read and drops the bound leaves it at zero and
    // the suite green (TF-F1 / GATE-F4, mutants B2 and E10c). These two
    // assertions are what make "not read whole" a claim that can fail: the
    // largest single request, and everything the lookup pulled in total.
    assert.ok(
      requests.every((n) => n <= measured.size),
      `the verification read requested ${Math.max(...requests, 0)} bytes against an entry `
        + `vouching for ${measured.size} — the bound is gone`
    );
    assert.ok(
      pulled <= measured.size,
      `the get pulled ${pulled} bytes; the entry vouches for ${measured.size}`
    );
  });

  test('the byte instrument sees the read it is meant to bound', () => {
    // Control for the assertion above, and the reason it is not vacuous: a bound
    // checked with `every` over an empty list would pass for the wrong reason if
    // the instrument never observed a read at all. A healthy entry owes exactly
    // one verification read, asking for exactly the size the entry recorded — so
    // a zero-length observation below cannot be a blind counter, and the decline
    // the growth case reports is a real decline.
    const file = path.join(testDir, 'bounded-instrument.md');
    const content = '# Instrumented\nbody\n';
    fs.writeFileSync(file, content, 'utf8');
    const measured = measuredSnapshot(file);

    const bounded = new FileCache();
    bounded.set(file, { topic: 'I' }, computeFingerprint(content), measured);

    const { result, requests } = measureReadBytes(() => bounded.get(file));
    assert.deepStrictEqual(result, { topic: 'I' }, 'the entry serves, so a read happened');
    assert.strictEqual(
      requests.length,
      1,
      `one verification read is due for a measured entry; observed [${requests.join(',')}]`
    );
    assert.strictEqual(requests[0], measured.size, 'and it asks for exactly the vouched size');
  });

  test('a swap between the lookup stat and the verification read cannot leave a verified entry', () => {
    const file = path.join(testDir, 'verify-race.md');
    const originalBytes = '# Topic A\nbody\n';
    const swappedBytes = '# Topic B\nbody\n';
    assert.strictEqual(swappedBytes.length, originalBytes.length, 'the swap must keep the size identical');

    fs.writeFileSync(file, originalBytes, 'utf8');
    const measured = measuredSnapshot(file);

    // What the loader stores when another process swapped A for equal-length B
    // between its stat and its read: B's fingerprint, A's metadata, one check due.
    const raceCache = new FileCache();
    raceCache.set(file, { topic: 'B' }, computeFingerprint(swappedBytes), measured);

    // The temporary revision is swapped back in between the lookup stat and the
    // verification read, so the lookup stat describes A while the hash is taken
    // over B. Its mtime moved; its size held, so only the re-stat can tell.
    const originalStatSync = fs.statSync;
    let swapped = false;
    fs.statSync = ((...args: unknown[]): fs.Stats => {
      const stats = (originalStatSync as (...a: unknown[]) => fs.Stats)(...args);
      if (!swapped && String(args[0]) === file) {
        swapped = true;
        fs.writeFileSync(file, swappedBytes, 'utf8');
        fs.utimesSync(file, measured.pin + 7, measured.pin + 7);
      }
      return stats;
    }) as typeof fs.statSync;

    try {
      // This call's verdict is the race's to give: it may decline or serve. What
      // it must not do is clear `verifyOnce` on a hash it cannot tie to the stat
      // it compared before the read.
      raceCache.get(file);
    } finally {
      fs.statSync = originalStatSync;
    }

    assert.ok(swapped, 'precondition: the swap landed between the lookup stat and the read');

    // The writer restores A, byte-identical and at the same pin, so every value
    // the next get can see equals the entry's own stat. Only the verification
    // outcome decides whether it serves metadata alone.
    fs.writeFileSync(file, originalBytes, 'utf8');
    fs.utimesSync(file, measured.pin, measured.pin);

    assert.strictEqual(
      raceCache.get(file),
      null,
      'a verification that hashed a different revision must evict instead of clearing verifyOnce',
    );
  });
});
