import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { normalizeDependencies } from '../src/storage/dependencies';
import {
  loadTopics,
  loadTopicMetadata,
  loadSelectedTopic,
  getTopicCache,
  getNonTopicCache,
  MAX_NON_TOPIC_CACHE_ENTRIES,
} from '../src/storage/loader';
import { FileCache } from '../src/storage/cache';
import { MAX_NOTE_SOURCE_BYTES } from '../src/storage/source-cap';
import * as frontmatterModule from '../src/storage/frontmatter';
import { exitCodeFor } from '../src/cli/exit-codes';
import type { LoadedTopic } from '../src/storage/loader';
import type { TopicNode } from '../src/types/dependency';

/**
 * Counts the reads of the listed paths while `body` runs — whole-file reads and
 * descriptor-based ones alike.
 *
 * @remarks
 * The loader reaches the filesystem through the shared `fs` module object, so
 * replacing the methods for the duration of the callback observes its IO without
 * changing it, and the `finally` restore keeps a failing assertion from leaking
 * the patch. Both read shapes are counted because a cache verification is not
 * necessarily a `readFileSync`: `FileCache` verifies through a descriptor
 * bounded by the entry's size, and a counter that saw only whole-file reads
 * would report those verifications as no read at all. This is what makes a
 * caching fix directly measurable: a repeated load that serves a verdict from a
 * cached entry performs no read, while an uncached verdict — or the one
 * verification a fresh entry owes — costs exactly one per pass.
 *
 * @param targets - Absolute paths whose reads are counted
 * @param body - Code under observation
 * @returns The callback result plus per-path read counts
 */
function countReads<T>(targets: string[], body: () => T): { result: T; reads: Map<string, number> } {
  const originalRead = fs.readFileSync;
  const callOriginalRead = originalRead as unknown as (...args: unknown[]) => unknown;
  const originalOpen = fs.openSync;
  const callOriginalOpen = originalOpen as unknown as (...args: unknown[]) => unknown;
  const holder = fs as unknown as {
    readFileSync: typeof fs.readFileSync;
    openSync: typeof fs.openSync;
  };
  const reads = new Map<string, number>(targets.map((t) => [t, 0]));
  const count = (key: unknown): void => {
    if (typeof key === 'string' && reads.has(key)) {
      reads.set(key, (reads.get(key) ?? 0) + 1);
    }
  };
  holder.readFileSync = ((...args: unknown[]): unknown => {
    count(args[0]);
    return callOriginalRead.apply(fs, args);
  }) as typeof fs.readFileSync;
  holder.openSync = ((...args: unknown[]): unknown => {
    count(args[0]);
    return callOriginalOpen.apply(fs, args);
  }) as typeof fs.openSync;
  try {
    return { result: body(), reads };
  } finally {
    holder.readFileSync = originalRead;
    holder.openSync = originalOpen;
  }
}

/**
 * Pins each file's `mtime` a fixed interval in the past at a millisecond value
 * that is not a whole second.
 *
 * @remarks
 * Outside the unsettled horizon, and off the whole-second fallback (#367), a
 * validated cache hit is served from `stat` alone. Without this the readers
 * re-read a just-written file by design, so a read count would measure the
 * horizon rather than the cache.
 *
 * @param files - Absolute paths to settle
 */
function settleOutsideHorizon(files: string[]): void {
  const pinned = Math.floor((Date.now() - 10000) / 1000) * 1000 + 250;
  for (const filePath of files) {
    fs.utimesSync(filePath, new Date(pinned), new Date(pinned));
  }
  // Fail with the real cause if the filesystem rounds `mtime` to whole seconds:
  // there the #367 fingerprint fallback re-reads on every hit and a read count
  // would no longer be a cache measurement.
  if (files.length > 0) {
    const [firstFile] = files;
    assert.ok(firstFile !== undefined);
    assert.notStrictEqual(
      fs.statSync(firstFile).mtimeMs % 1000,
      0,
      'the temp filesystem must record sub-second mtimes for this measurement'
    );
  }
}

/**
 * FileCache subclass that records get()/set() calls without altering behavior.
 * Used to prove loadTopics({ cache }) actually reads and populates the
 * injected cache rather than silently falling back to the shared instance.
 */
class TrackingCache extends FileCache<LoadedTopic> {
  getCalls: string[] = [];
  setCalls: string[] = [];

  /**
   * Records the read attempt and delegates to the parent cache.
   *
   * @param filePath - Absolute path to cached file
   * @returns Cached topic if still valid, or null on miss/invalidation
   */
  override get(filePath: string): LoadedTopic | null {
    this.getCalls.push(filePath);
    return super.get(filePath);
  }

  /**
   * Records the write attempt and delegates to the parent cache.
   *
   * @param filePath - Absolute path to cached file
   * @param data - Parsed topic payload to store
   * @param fingerprint - Content SHA-256 hash of the file
   */
  override set(filePath: string, data: LoadedTopic, fingerprint?: string): void {
    this.setCalls.push(filePath);
    super.set(filePath, data, fingerprint);
  }
}

describe('Storage Topic Loader', () => {
  let tmpVault: string;

  beforeEach(() => {
    tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  test('loadTopics returns empty array when no PALEE topics exist', () => {
    fs.writeFileSync(path.join(tmpVault, 'regular.md'), '# Regular note without palee_id', 'utf8');
    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 0);
  });

  test('loadTopics coerces a quoted numeric last_quality and nulls a genuinely invalid one (Issue #375)', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'quoted-quality.md'),
      `---
palee_schema: 1
palee_id: T-quoted-quality
title: Quoted Quality Topic
last_quality: "4"
---
# Quoted Quality
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpVault, 'invalid-quality.md'),
      `---
palee_schema: 1
palee_id: T-invalid-quality
title: Invalid Quality Topic
last_quality: "not-a-number"
---
# Invalid Quality
`,
      'utf8'
    );

    const byId = new Map(loadTopics(tmpVault).map((t) => [t.palee_id, t]));

    // Quoted numeric string is coerced the same way sibling SM-2 integer fields are
    assert.strictEqual(byId.get('T-quoted-quality')!.last_quality, 4);
    // A genuinely non-numeric value still falls back to null (no SM-2 history yet)
    assert.strictEqual(byId.get('T-invalid-quality')!.last_quality, null);
  });

  test('loadTopics parses frontmatter, normalizes fields, and builds LoadedTopic objects', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'topic1.md'),
      `---
palee_schema: 1
palee_id: T-topic-1
title: Introduction to TypeScript
difficulty: beginner
depends_on: []
topic_mastery: 0.8
conceptual: 0.8
practical: 0.8
debug: 0.8
feynman: 0.8
ease_factor: 2.6
interval_days: 6
repetition: 2
lapses: 0
last_quality: 4
last_reviewed_at: 2026-08-15
due_at: 2026-08-21
---
# TypeScript Intro
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpVault, 'topic2.md'),
      `---
palee_schema: 1
palee_id: T-topic-2
difficulty: advanced
dependencies:
  - T-topic-1
topic_mastery: 0.2
status: learning
---
# Advanced Generics
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 2);

    const t1 = topics.find((t) => t.palee_id === 'T-topic-1');
    assert.ok(t1);
    assert.strictEqual(t1.title, 'Introduction to TypeScript');
    assert.strictEqual(t1.difficulty, 'beginner');
    assert.strictEqual(t1.topic_mastery, 0.8);
    assert.strictEqual(t1.ease_factor, 2.6);
    assert.strictEqual(t1.repetition, 2);
    assert.strictEqual(t1.last_quality, 4);
    assert.strictEqual(t1.due_at, '2026-08-21');
    assert.deepStrictEqual(t1.depends_on, []);

    const t2 = topics.find((t) => t.palee_id === 'T-topic-2');
    assert.ok(t2);
    assert.strictEqual(t2.title, 'topic2'); // Filename fallback when frontmatter title omitted
    assert.strictEqual(t2.difficulty, 'advanced');
    assert.strictEqual(t2.status, 'learning');
    assert.deepStrictEqual(t2.depends_on, ['T-topic-1']); // Normalized from dependencies alias
  });

  test('loadTopics parses string scores and clamps out-of-range values', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'topic-scores.md'),
      `---
palee_schema: 1
palee_id: T-topic-scores
title: String Scores Topic
difficulty: 2
depends_on: []
topic_mastery: "1.5"
conceptual: "0.85"
practical: -0.2
debug: "invalid"
feynman: 0.999999
---
# Scores
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 1);
    const [t] = topics;
    assert.ok(t !== undefined);
    assert.strictEqual(t.topic_mastery, 1.0); // Clamped from 1.5
    assert.strictEqual(t.conceptual, 0.85); // Parsed from "0.85"
    assert.strictEqual(t.practical, 0.0); // Clamped from -0.2
    assert.strictEqual(t.debug, 0.0); // Fallback from "invalid"
    assert.strictEqual(t.feynman, 1.0); // Rounded from 0.999999
    assert.strictEqual(t.difficulty, 'intermediate'); // Coerced from numeric 2
  });

  test('loadTopics falls back to canonical defaults when review counters are NaN or non-finite', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'topic-nan.md'),
      `---
palee_schema: 1
palee_id: T-topic-nan
title: NaN Counters Topic
repetition: .nan
lapses: .nan
ease_factor: .nan
interval_days: .nan
last_quality: .nan
---
# NaN Topic
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 1);
    const [t] = topics;
    assert.ok(t !== undefined);
    assert.strictEqual(t.repetition, 0);
    assert.strictEqual(t.lapses, 0);
    assert.strictEqual(t.ease_factor, 2.5);
    assert.strictEqual(t.interval_days, 1);
    assert.strictEqual(t.last_quality, null);
  });

  test('loadTopics falls back to canonical defaults when review counters are blank or whitespace-only strings (Issue #543)', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'topic-blank.md'),
      `---
palee_schema: 1
palee_id: T-topic-blank
title: Blank Counters Topic
repetition: ""
lapses: ""
ease_factor: ""
interval_days: ""
last_quality: ""
---
# Blank Topic
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpVault, 'topic-whitespace.md'),
      `---
palee_schema: 1
palee_id: T-topic-whitespace
title: Whitespace Counters Topic
repetition: "  "
lapses: "  "
ease_factor: "  "
interval_days: "  "
last_quality: "  "
---
# Whitespace Topic
`,
      'utf8'
    );

    const byId = new Map(loadTopics(tmpVault).map((t) => [t.palee_id, t]));

    for (const id of ['T-topic-blank', 'T-topic-whitespace']) {
      const t = byId.get(id);
      assert.ok(t !== undefined);
      // A blank string is an unwritten value, not a reviewed zero: the
      // documented defaults apply, and last_quality stays never-reviewed.
      assert.strictEqual(t.repetition, 0);
      assert.strictEqual(t.lapses, 0);
      assert.strictEqual(t.ease_factor, 2.5);
      assert.strictEqual(t.interval_days, 1);
      assert.strictEqual(t.last_quality, null);
    }
  });

  test('loadTopics accepts pre-scanned files array to avoid redundant directory walks', () => {
    const file1 = path.join(tmpVault, 'prescan1.md');
    fs.writeFileSync(
      file1,
      `---
palee_schema: 1
palee_id: T-prescan-1
title: Prescan 1
---
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault, [file1]);
    assert.strictEqual(topics.length, 1);
    const [topic0] = topics;
    assert.ok(topic0 !== undefined);
    assert.strictEqual(topic0.palee_id, 'T-prescan-1');
  });

  test('loadTopics unions and dedupes depends_on and dependencies when both keys are present (Issue #126)', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'dual-deps.md'),
      `---
palee_schema: 1
palee_id: T-dual-deps
title: Dual Dependencies Topic
depends_on:
  - T-dep-1
  - T-dep-2
dependencies:
  - T-dep-2
  - T-dep-3
---
# Dual Deps Topic
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 1);
    const [t] = topics;
    assert.ok(t !== undefined);
    assert.deepStrictEqual(t.depends_on, ['T-dep-1', 'T-dep-2', 'T-dep-3']);
  });

  test('loadTopics supports comma-separated string dependencies and unions aliases', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'comma-deps.md'),
      `---
palee_schema: 1
palee_id: T-comma-deps
title: Comma Dependencies Topic
depends_on: "T-dep-a, T-dep-b"
dependencies: "T-dep-b, T-dep-c"
---
# Comma Deps Topic
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 1);
    const [t] = topics;
    assert.ok(t !== undefined);
    assert.deepStrictEqual(t.depends_on, ['T-dep-a', 'T-dep-b', 'T-dep-c']);
  });

  test('loadTopics drops null/empty list entries from YAML without coercing to "null"', () => {
    fs.writeFileSync(
      path.join(tmpVault, 'null-entry.md'),
      `---
palee_schema: 1
palee_id: T-null-entry
title: Null Entry Topic
depends_on:
  -
  - T-valid-dep
dependencies:
  -
---
# Null Entry Topic
`,
      'utf8'
    );

    const topics = loadTopics(tmpVault);
    assert.strictEqual(topics.length, 1);
    const [t] = topics;
    assert.ok(t !== undefined);
    assert.deepStrictEqual(t.depends_on, ['T-valid-dep']);
  });

  test('loadTopics carries depends_on_source so TOC-sourced edges are recognized as advisory', () => {
    const write = (name: string, label: string): void => {
      fs.writeFileSync(
        path.join(tmpVault, name),
        `---
palee_schema: 1
palee_id: T-${name}
title: Labeled Topic
depends_on:
  - T-prereq
depends_on_source: ${label}
---
# Labeled
`,
        'utf8'
      );
    };
    fs.rmSync(tmpVault, { recursive: true, force: true });
    fs.mkdirSync(tmpVault, { recursive: true });

    write('toc.md', 'toc');
    write('numbered.md', 'numbered');
    write('declared.md', 'declared');
    write('tie.md', 'tie');
    write('junk.md', '"toc-ish"');
    write('missing.md', 'null');

    const byName = new Map(loadTopics(tmpVault).map((t) => [t.palee_id, t]));
    assert.strictEqual(byName.get('T-toc.md')!.depends_on_source, 'toc');
    assert.strictEqual(byName.get('T-numbered.md')!.depends_on_source, 'numbered');
    assert.strictEqual(byName.get('T-declared.md')!.depends_on_source, 'declared');
    assert.strictEqual(byName.get('T-tie.md')!.depends_on_source, 'tie');
    assert.strictEqual(byName.get('T-junk.md')!.depends_on_source, undefined, 'an unknown label must not be trusted');
    assert.strictEqual(byName.get('T-missing.md')!.depends_on_source, undefined);
  });

  test('a mistyped label keeps the note gating, because an unknown source is not advisory', () => {
    // Fail-closed direction: the whole point of the label is that it relaxes a
    // gate. A typo (`ToC`, `toc ` aside from the accepted spellings) must fall
    // back to the pre-existing behaviour rather than silently unlocking.
    fs.rmSync(tmpVault, { recursive: true, force: true });
    fs.mkdirSync(tmpVault, { recursive: true });
    fs.writeFileSync(
      path.join(tmpVault, 'typo.md'),
      `---
palee_schema: 1
palee_id: T-typo
title: Typo
depends_on:
  - T-prereq
depends_on_source: adds_on_source
topic_mastery: 0
---
# Typo
`,
      'utf8'
    );
    const [topic] = loadTopics(tmpVault);
    assert.ok(topic !== undefined);
    const { areDependenciesSatisfied } = require('../src/engine/dependency');
    const prereq = { palee_id: 'T-prereq', depends_on: [], topic_mastery: 0 };
    const graph = new Map<string, TopicNode>([
      [topic.palee_id, topic],
      [prereq.palee_id, prereq],
    ]);
    assert.strictEqual(
      areDependenciesSatisfied(topic, graph),
      false,
      'an unrecognized label must not demote a real prerequisite to advisory'
    );
  });
});

describe('normalizeDependencies (Issue #126)', () => {
  const testCases: Array<{
    name: string;
    dependsOn: unknown;
    dependencies: unknown;
    expected: string[];
  }> = [
    {
      name: 'unions arrays in canonical-first order',
      dependsOn: ['T-1', 'T-2'],
      dependencies: ['T-2', 'T-3'],
      expected: ['T-1', 'T-2', 'T-3'],
    },
    {
      name: 'supports comma-separated and array values',
      dependsOn: 'T-1, T-2',
      dependencies: ['T-2', 'T-3'],
      expected: ['T-1', 'T-2', 'T-3'],
    },
    {
      name: 'preserves wikilinks',
      dependsOn: ['[[T-math]]'],
      dependencies: '[[T-math]], [[T-geometry]]',
      expected: ['[[T-math]]', '[[T-geometry]]'],
    },
    {
      name: 'trims whitespace and drops empty values',
      dependsOn: ['  T-1  ', ' ', null],
      dependencies: ' , T-2, ',
      expected: ['T-1', 'T-2'],
    },
    {
      name: 'ignores unsupported values',
      dependsOn: { invalid: true },
      dependencies: 42,
      expected: [],
    },
  ];

  for (const { name, dependsOn, dependencies, expected } of testCases) {
    test(name, () => {
      assert.deepStrictEqual(normalizeDependencies(dependsOn, dependencies), expected);
    });
  }
});

describe('loadTopics cache injection (Issue #129)', () => {
  let tmpVault: string;

  beforeEach(() => {
    // Canonicalize the temp path the way walkVault does (realpathSync):
    // on macOS os.tmpdir() is /var/..., a symlink to /private/var/...,
    // so walked file paths never string-match the raw mkdtemp result.
    tmpVault = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-cache-'))
    );
  });

  afterEach(() => {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  /**
   * Writes a minimal PALEE topic note into the temp vault.
   *
   * @param id - palee_id to embed in the note frontmatter
   * @param status - Learning status value for the note (default: learning)
   * @returns Absolute path of the written note
   */
  function writeTopicNote(id: string, status = 'learning'): string {
    const filePath = path.join(tmpVault, `topic-${id}.md`);
    fs.writeFileSync(
      filePath,
      `---\npalee_id: ${id}\ntitle: Topic ${id}\nstatus: ${status}\ndepends_on: []\n---\n\n# Topic ${id}\n`,
      'utf8'
    );
    return filePath;
  }

  test('first load with { cache } invokes the injected cache get() and set() per valid topic', () => {
    const f1 = writeTopicNote('T-inj-1');
    const f2 = writeTopicNote('T-inj-2');
    // A non-topic file is consulted in the injected cache (the loader cannot
    // know before parsing) but its verdict is NOT stored there: non-topic
    // markers live in their own bounded cache so they can never evict a real
    // topic past the topic cache cap (#331). Re-pinned from the two-file form
    // that preceded #331, where get() and set() counts were trivially equal.
    const plain = path.join(tmpVault, 'ordinary-note.md');
    fs.writeFileSync(plain, '# Just a note\n\nNo frontmatter anywhere.\n', 'utf8');
    const injected = new TrackingCache();

    const topics = loadTopics(tmpVault, { cache: injected });

    assert.strictEqual(topics.length, 2);
    assert.ok(injected.getCalls.includes(f1) && injected.getCalls.includes(f2));
    assert.ok(injected.setCalls.includes(f1) && injected.setCalls.includes(f2));
    // get() precedes set() for each file: misses then writes
    assert.strictEqual(injected.getCalls.length, 3);
    assert.strictEqual(injected.setCalls.length, 2);
    assert.ok(!injected.setCalls.includes(plain), 'a non-topic verdict stays out of the topic cache');
  });

  test('second unchanged load returns identical cached objects; get() grows, set() does not', () => {
    const f1 = writeTopicNote('T-inj-stable');
    const injected = new TrackingCache();

    const first = loadTopics(tmpVault, { cache: injected });
    const getsAfterFirst = injected.getCalls.length;
    const setsAfterFirst = injected.setCalls.length;
    assert.strictEqual(setsAfterFirst, 1);

    const second = loadTopics(tmpVault, { cache: injected });

    assert.strictEqual(second.length, 1);
    // Object identity preserved from the injected cache
    const [second0] = second;
    assert.ok(second0 !== undefined);
    const [first0] = first;
    assert.ok(first0 !== undefined);
    assert.strictEqual(second0, first0);
    assert.strictEqual(second0.palee_id, 'T-inj-stable');
    // Cache consulted again (get) but never rewritten (no new set)
    assert.strictEqual(injected.getCalls.length, getsAfterFirst + 1);
    assert.strictEqual(injected.setCalls.length, setsAfterFirst);
    assert.ok(injected.getCalls.includes(f1));
  });

  test('mutating a note invalidates the injected cache and returns updated content', () => {
    writeTopicNote('T-inj-mut', 'learning');
    const injected = new TrackingCache();

    const before = loadTopics(tmpVault, { cache: injected });
    const [before0] = before;
    assert.ok(before0 !== undefined);
    assert.strictEqual(before0.status, 'learning');
    const setsAfterFirst = injected.setCalls.length;

    // Rewrite the note with different content (and settle mtime granularity)
    const filePath = path.join(tmpVault, 'topic-T-inj-mut.md');
    const newMtime = new Date(Date.now() + 1500);
    fs.writeFileSync(
      filePath,
      '---\npalee_id: T-inj-mut\ntitle: Topic T-inj-mut\nstatus: mastered\ndepends_on: []\n---\n\n# Updated\n',
      'utf8'
    );
    fs.utimesSync(filePath, newMtime, newMtime);

    const after = loadTopics(tmpVault, { cache: injected });

    assert.strictEqual(after.length, 1);
    const [after0] = after;
    assert.ok(after0 !== undefined);
    assert.strictEqual(after0.status, 'mastered');
    // Invalidation forced a fresh set() with the updated topic
    assert.ok(injected.setCalls.length > setsAfterFirst);
  });

  test('a fresh injected cache starts empty and keeps counters independent of the shared cache', () => {
    writeTopicNote('T-inj-fresh');
    const sharedBefore = getTopicCache();
    // Warm the shared cache via the default form
    loadTopics(tmpVault);

    const injected = new TrackingCache();
    assert.strictEqual(injected.getCalls.length, 0);
    assert.strictEqual(injected.setCalls.length, 0);

    const viaInjected = loadTopics(tmpVault, { cache: injected });

    assert.strictEqual(viaInjected.length, 1);
    const [viaInjected0] = viaInjected;
    assert.ok(viaInjected0 !== undefined);
    assert.strictEqual(viaInjected0.palee_id, 'T-inj-fresh');
    // The injected cache populated itself even though the shared cache was already warm
    assert.strictEqual(injected.setCalls.length, 1);
    // And the shared cache is untouched by the injected run
    assert.notStrictEqual(sharedBefore, injected);
  });

  test('legacy files-array form still works and uses the shared cache', () => {
    const f1 = writeTopicNote('T-inj-legacy');
    const topics = loadTopics(tmpVault, [f1]);
    assert.strictEqual(topics.length, 1);
    const [topic0] = topics;
    assert.ok(topic0 !== undefined);
    assert.strictEqual(topic0.palee_id, 'T-inj-legacy');
  });

  test('default no-arg form still resolves via getTopicCache()', () => {
    writeTopicNote('T-inj-default');
    const shared = getTopicCache();
    shared.clear();

    const topics = loadTopics(tmpVault);

    assert.strictEqual(topics.length, 1);
    const [topic0] = topics;
    assert.ok(topic0 !== undefined);
    assert.strictEqual(topic0.palee_id, 'T-inj-default');
    // Prove the shared cache served this load: a second call returns
    // the same object identity as what the shared cache holds.
    const again = loadTopics(tmpVault);
    const [again0] = again;
    assert.ok(again0 !== undefined);
    assert.strictEqual(again0, topic0);
  });

  test('runtime null second argument keeps the legacy vault-walk fallback (JS callers)', () => {
    // `loadTopics(v, null)` predated the options overload via `files ?? walkVault`;
    // it must keep walking the vault rather than dereferencing null.files.
    writeTopicNote('T-inj-null');
    const topics = loadTopics(tmpVault, null as unknown as string[]);
    assert.strictEqual(topics.length, 1);
    const [topic0] = topics;
    assert.ok(topic0 !== undefined);
    assert.strictEqual(topic0.palee_id, 'T-inj-null');
  });
});

describe('a note whose extension is not lowercase', () => {
  let vault: string;

  /**
   * Creates a vault holding `Setup.MD`, adopted and titled by nothing but its
   * filename.
   */
  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-case-'));
    fs.writeFileSync(
      path.join(vault, 'Setup.MD'),
      '---\npalee_id: T-setup-1\npalee_schema: 1\ndepends_on: []\n---\n# Setup\n'
    );
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  // `walkVault` matched the extension case-sensitively, so this note was in no
  // scan at all while `[[setup]]` still resolved it as a link target — and the
  // loader's title fallback stripped `.md` case-sensitively too, so a note that
  // did arrive came back titled "Setup.MD".
  test('is loaded, and titled from its name without the extension', () => {
    const topics = loadTopics(vault);
    assert.strictEqual(topics.length, 1, 'the walker and the loader fold the same way');
    const [topic0] = topics;
    assert.ok(topic0 !== undefined);
    assert.strictEqual(topic0.palee_id, 'T-setup-1');
    assert.strictEqual(topic0.title, 'Setup');
  });
});

// Issue #331: `cache.set` used to run only for files that yielded a `palee_id`,
// so every non-topic file fell through `continue` with no negative entry and a
// long-lived process re-read and re-parsed the whole vault on each load — scan
// cost tracked total vault size instead of topic count.
describe('loadTopics negative caching of non-topic notes (Issue #331)', () => {
  let tmpVault: string;

  beforeEach(() => {
    tmpVault = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-negative-'))
    );
  });

  afterEach(() => {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  /**
   * Writes an ordinary vault note: a real note, no `palee_id` anywhere.
   *
   * @param name - File name inside the temp vault
   * @param content - Note text (default: a note with a non-PALEE frontmatter block)
   * @returns Absolute path of the written note
   */
  function writePlainNote(name: string, content = '---\ntags: [reading]\ntitle: Book notes\n---\n# Book\n'): string {
    const filePath = path.join(tmpVault, name);
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  /**
   * Writes a minimal PALEE topic note.
   *
   * @param id - palee_id to embed
   * @returns Absolute path of the written note
   */
  function writeTopic(id: string): string {
    const filePath = path.join(tmpVault, `topic-${id}.md`);
    fs.writeFileSync(filePath, `---\npalee_id: ${id}\ntitle: ${id}\n---\n\n# ${id}\n`, 'utf8');
    return filePath;
  }

  test('a repeated load does not re-read a non-topic file', () => {
    const topic = writeTopic('T-331-topic');
    const withFrontmatter = writePlainNote('book-notes.md');
    const withoutFrontmatter = writePlainNote('journal.md', '# Journal\n\nProse, no fences.\n');
    settleOutsideHorizon([topic, withFrontmatter, withoutFrontmatter]);

    const injected = new TrackingCache();
    const first = countReads([topic, withFrontmatter, withoutFrontmatter], () =>
      loadTopics(tmpVault, { cache: injected })
    );
    assert.strictEqual(first.result.length, 1);
    assert.strictEqual(first.reads.get(topic), 1, 'the topic is read once to be parsed');
    assert.strictEqual(first.reads.get(withFrontmatter), 1, 'the verdict needs the bytes once');
    assert.strictEqual(first.reads.get(withoutFrontmatter), 1);

    // The marker was written from a pre-read stat, so the first hit verifies it
    // against the bytes on disk before metadata alone is trusted.
    const second = countReads([topic, withFrontmatter, withoutFrontmatter], () =>
      loadTopics(tmpVault, { cache: injected })
    );
    assert.strictEqual(second.result.length, 1, 'the negative verdict is not mistaken for a topic');
    const [secondResult0] = second.result;
    assert.ok(secondResult0 !== undefined);
    const [firstResult0] = first.result;
    assert.ok(firstResult0 !== undefined);
    assert.strictEqual(secondResult0, firstResult0, 'topics keep their cached identity');
    assert.strictEqual(second.reads.get(topic), 0);
    assert.strictEqual(second.reads.get(withFrontmatter), 1, 'the marker is verified once');

    // The fix: a verified non-topic note costs a `stat`, not a read plus a YAML parse.
    const third = countReads([topic, withFrontmatter, withoutFrontmatter], () =>
      loadTopics(tmpVault, { cache: injected })
    );
    assert.strictEqual(third.result.length, 1);
    assert.strictEqual(third.reads.get(withFrontmatter), 0, 'the verified marker serves the verdict');
    assert.strictEqual(third.reads.get(withoutFrontmatter), 0);
  });

  test('a marker is held by the negative cache and never by the topic cache', () => {
    const topic = writeTopic('T-331-split');
    const plain = writePlainNote('plain.md');
    const injected = new TrackingCache();

    loadTopics(tmpVault, { cache: injected });

    assert.deepStrictEqual(injected.setCalls, [topic], 'only the topic enters the topic cache');
    const markers = getNonTopicCache();
    assert.deepStrictEqual(markers.get(plain), { palee_non_topic: true });
    assert.strictEqual(markers.get(topic), null, 'a real topic is never negatively cached');
  });

  test('an edited non-topic file that gains a palee_id is loaded on the next pass', () => {
    const promoted = writePlainNote('promoted.md');
    const injected = new TrackingCache();

    assert.strictEqual(loadTopics(tmpVault, { cache: injected }).length, 0);
    assert.deepStrictEqual(getNonTopicCache().get(promoted), { palee_non_topic: true });

    fs.writeFileSync(promoted, '---\npalee_id: T-promoted\n---\n# Now a topic\n', 'utf8');

    const after = loadTopics(tmpVault, { cache: injected });
    assert.strictEqual(after.length, 1, 'the stale marker cannot hide a promoted note');
    const [after0] = after;
    assert.ok(after0 !== undefined);
    assert.strictEqual(after0.palee_id, 'T-promoted');
    assert.strictEqual(getNonTopicCache().get(promoted), null, 'the invalidated marker is evicted');
  });

  test('a marker is fingerprint-validated, not trusted from the path alone', () => {
    // Same byte length, different bytes: `mtime` and `size` both still match
    // what the entry recorded, so only the re-hashed fingerprint can catch it.
    // The file stays inside the unsettled horizon, which is what forces the
    // re-hash on read.
    const original = '---\ntags: [aaaa]\n---\n# A\n';
    const edited = '---\ntags: [bbbb]\n---\n# A\n';
    assert.strictEqual(
      Buffer.byteLength(edited),
      Buffer.byteLength(original),
      'the rewrite is same-size, so a size-only check would pass it'
    );
    const swapped = writePlainNote('swap.md', original);
    loadTopics(tmpVault, { cache: new TrackingCache() });
    assert.deepStrictEqual(getNonTopicCache().get(swapped), { palee_non_topic: true });

    fs.writeFileSync(swapped, edited, 'utf8');
    assert.strictEqual(fs.statSync(swapped).size, Buffer.byteLength(original));
    assert.strictEqual(
      getNonTopicCache().get(swapped),
      null,
      'the changed fingerprint must invalidate the marker'
    );
  });

  test('a marker built from a pre-read stat cannot hide a restored topic', () => {
    // The interleaving the marker has to survive: the loader stats topic A,
    // reads equal-length non-topic B (another writer's temporary revision), and
    // records B's verdict against A's stat. B's bytes are not what A's metadata
    // describes, so the marker must not be served from that stat alone.
    const topicBytes = '---\npalee_id: T-331-restored\n---\n# Topic A\n';
    const plainHead = '---\ntags: [swap]\n---\n';
    const swappedBytes =
      plainHead + 'x'.repeat(Buffer.byteLength(topicBytes) - Buffer.byteLength(plainHead));
    assert.strictEqual(
      Buffer.byteLength(swappedBytes),
      Buffer.byteLength(topicBytes),
      'the swap must keep the size identical'
    );
    assert.ok(!swappedBytes.includes('palee_id'), 'the temporary revision is not a topic note');

    const file = writePlainNote('restored.md', topicBytes);
    settleOutsideHorizon([file]);

    const original = fs.readFileSync;
    const holder = fs as unknown as { readFileSync: typeof fs.readFileSync };
    holder.readFileSync = ((filePath: unknown, ...rest: unknown[]): unknown => {
      if (filePath === file) return swappedBytes;
      return (original as unknown as (...args: unknown[]) => unknown).apply(fs, [filePath, ...rest]);
    }) as typeof fs.readFileSync;
    let duringSwap: LoadedTopic[];
    try {
      duringSwap = loadTopics(tmpVault, { files: [file], cache: new TrackingCache() });
    } finally {
      holder.readFileSync = original;
    }
    assert.strictEqual(duringSwap.length, 0, 'the bytes read were not a topic');

    // The disk held A throughout; only the read was swapped. The marker's first
    // use re-hashes it, so it cannot stand in for a note it never described.
    const after = loadTopics(tmpVault, { files: [file], cache: new TrackingCache() });
    assert.strictEqual(after.length, 1, 'the restored topic is loaded, not skipped');
    const [after0] = after;
    assert.ok(after0 !== undefined);
    assert.strictEqual(after0.palee_id, 'T-331-restored');
    assert.strictEqual(getNonTopicCache().get(file), null, 'the stale marker was evicted');
  });

  test('a negatively cached file that disappears is retried rather than trusted', () => {
    const gone = writePlainNote('gone.md');
    loadTopics(tmpVault, { cache: new TrackingCache() });
    assert.deepStrictEqual(getNonTopicCache().get(gone), { palee_non_topic: true });
    fs.unlinkSync(gone);

    const topics = loadTopics(tmpVault, { files: [gone], cache: new TrackingCache() });

    assert.strictEqual(topics.length, 0);
    assert.strictEqual(
      getNonTopicCache().get(gone),
      null,
      'a marker for a file that no longer stats is dropped, never carried forward'
    );
  });

  test('snapshot-injected bytes never populate the negative cache', () => {
    // Same rule the topic cache already enforces: injected content is snapshot
    // truth, not on-disk truth, and a marker written from it would hide the
    // file's real verdict from every later load.
    const note = writeTopic('T-331-disk');
    const snapshot = new Map<string, string>([[note, '# Only a snapshot\n']]);

    const injected = countReads([note], () => loadTopics(tmpVault, { contents: snapshot }));
    assert.strictEqual(injected.result.length, 0, 'the snapshot bytes are not a topic');
    assert.strictEqual(injected.reads.get(note), 0, 'injected bytes are used verbatim');
    assert.strictEqual(getNonTopicCache().get(note), null, 'no marker survived the snapshot load');

    const after = loadTopics(tmpVault, { cache: new TrackingCache() });
    assert.strictEqual(after.length, 1, 'the disk verdict is still read fresh');
    const [after0] = after;
    assert.ok(after0 !== undefined);
    assert.strictEqual(after0.palee_id, 'T-331-disk');
  });

  test('the negative cache cap is a bounded positive constant', () => {
    assert.ok(
      Number.isInteger(MAX_NON_TOPIC_CACHE_ENTRIES) && MAX_NON_TOPIC_CACHE_ENTRIES > 0,
      'markers are bounded on their own cap, so they cannot evict topics'
    );
  });
});

// Issue #332: the note readers did unbounded `readFileSync` plus a whole-buffer
// parse, unlike the TOC reader which declines an oversized document stat-first
// (src/storage/toc.ts, issue #263). The ceiling itself is pinned in
// test/storage-source-cap.test.ts.
describe('loadTopics input-size guard (Issue #332)', () => {
  let tmpVault: string;

  beforeEach(() => {
    tmpVault = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-size-'))
    );
  });

  afterEach(() => {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  test('a document above the cap is skipped without ever being read', () => {
    const topic = path.join(tmpVault, 'topic-ok.md');
    fs.writeFileSync(topic, '---\npalee_id: T-332-ok\n---\n# Ok\n', 'utf8');
    // Past the cap even though its frontmatter opens with a valid `palee_id`:
    // bytes that cannot be loaded cannot be trusted as a topic either.
    const dump = path.join(tmpVault, 'dump.md');
    fs.writeFileSync(
      dump,
      `---\npalee_id: T-332-dump\n---\n${'x'.repeat(MAX_NOTE_SOURCE_BYTES)}`,
      'utf8'
    );

    const paths = [topic, dump];
    const first = countReads(paths, () =>
      loadTopics(tmpVault, { cache: new TrackingCache() })
    );

    assert.strictEqual(first.reads.get(dump), 0, 'the guard stats before reading');
    assert.strictEqual(first.result.length, 1, 'the healthy topic still loads');
    const [firstResult0] = first.result;
    assert.ok(firstResult0 !== undefined);
    assert.strictEqual(firstResult0.palee_id, 'T-332-ok');
    assert.strictEqual(
      getNonTopicCache().get(dump),
      null,
      'a declined read is not recorded as a verified non-topic note'
    );

    // Shrink it back under the cap and the same path loads — the skip left no
    // cached verdict behind.
    fs.writeFileSync(dump, '---\npalee_id: T-332-shrunk\n---\n# Small now\n', 'utf8');
    const second = countReads(paths, () => loadTopics(tmpVault, { cache: new TrackingCache() }));
    assert.strictEqual(second.reads.get(dump), 1);
    assert.deepStrictEqual(
      second.result.map((t) => t.palee_id).sort(),
      ['T-332-ok', 'T-332-shrunk']
    );
  });

  test('a topic note over the cap is dropped silently — the accepted limit (#427)', () => {
    // Issue #427: the drop is deliberate but invisible at this boundary, and the
    // silence is what this case pins. The file carries a valid `palee_id`, so a
    // user could reasonably have intended it as a topic, and it is simply absent
    // from the result with nothing said. `scanNotes` is the surface that reports
    // it (`readError`), which `palee validate` turns into a `read-failure`
    // warning — so if a future change starts warning from `loadTopics` too, this
    // assertion must move deliberately rather than silently become false.
    const dump = path.join(tmpVault, 'oversized-topic.md');
    fs.writeFileSync(
      dump,
      `---\npalee_id: T-427-silent\n---\n${'x'.repeat(MAX_NOTE_SOURCE_BYTES)}`,
      'utf8'
    );

    const captured: string[] = [];
    const realWarn = console.warn;
    const realError = console.error;
    console.warn = (...args: unknown[]): void => {
      captured.push(args.map(String).join(' '));
    };
    console.error = (...args: unknown[]): void => {
      captured.push(args.map(String).join(' '));
    };
    let topics: LoadedTopic[];
    try {
      topics = loadTopics(tmpVault, { cache: new TrackingCache() });
    } finally {
      console.warn = realWarn;
      console.error = realError;
    }

    assert.deepStrictEqual(
      topics.map((t) => t.palee_id),
      [],
      'an oversized topic note is not loaded, however valid its frontmatter looks'
    );
    assert.deepStrictEqual(
      captured,
      [],
      'and the loader says nothing about it — the accepted silence, not an oversight'
    );
  });

  test('a topic note exactly at the cap still loads', () => {
    const edge = path.join(tmpVault, 'edge-topic.md');
    const frontmatter = '---\npalee_id: T-332-edge\n---\n';
    fs.writeFileSync(
      edge,
      `${frontmatter}${'x'.repeat(MAX_NOTE_SOURCE_BYTES - Buffer.byteLength(frontmatter))}`,
      'utf8'
    );
    assert.strictEqual(fs.statSync(edge).size, MAX_NOTE_SOURCE_BYTES, 'exactly the ceiling');

    const topics = loadTopics(tmpVault, { cache: new TrackingCache() });

    assert.strictEqual(topics.length, 1, 'the ceiling is inclusive');
    const [topic0] = topics;
    assert.ok(topic0 !== undefined);
    assert.strictEqual(topic0.palee_id, 'T-332-edge');
  });
});




// P3-07: collect-vault hands loadTopics both the snapshot bytes and the
// scan's own frontmatter parse of those bytes. The loader must reuse the
// shared verdict on the snapshot path — one YAML parse per note, not two —
// and must not fingerprint injected content at all, since the hash only
// ever fed the cache entry the snapshot branch skips. Reference identity is
// the measurement: `parseFrontmatter` builds a fresh object per call, so a
// topic whose `frontmatter` IS the shared object was not re-parsed.
describe('loadTopics snapshot parse sharing (P3-07)', () => {
  let tmpVault: string;

  beforeEach(() => {
    tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-p307-'));
  });

  afterEach(() => {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  test('snapshot bytes reuse the caller-supplied parse instead of re-parsing', () => {
    // No disk fixture: on the snapshot path the loader skips stat+read and
    // never walks (files is supplied), so only the injected bytes matter.
    const note = path.join(tmpVault, 'shared.md');
    const bytes = '---\npalee_schema: 1\npalee_id: T-shared\n---\n# Shared\n';
    const scanned = frontmatterModule.parseFrontmatter(bytes).frontmatter;
    assert.ok(scanned, 'precondition: the note parses to a frontmatter object');
    const shared = new Map<string, Record<string, unknown> | null>([[note, scanned]]);

    const topics = loadTopics(tmpVault, {
      files: [note],
      contents: new Map([[note, bytes]]),
      parsedFrontmatter: shared,
    });

    assert.strictEqual(topics.length, 1);
    const [topic] = topics;
    assert.ok(topic !== undefined);
    assert.strictEqual(topic.palee_id, 'T-shared');
    // strictEqual on identity: a re-parse builds a deep-equal but distinct
    // object, so only the shared verdict passes this.
    assert.strictEqual(topic.frontmatter, scanned);
  });

  test('a snapshot path absent from the shared map still parses and loads', () => {
    // collect-vault withholds parse-diagnostic notes; the loader must parse
    // those bytes itself rather than treat the missing verdict as final.
    const note = path.join(tmpVault, 'withheld.md');
    const bytes = '---\npalee_id: T-withheld\n---\n# Withheld\n';

    const topics = loadTopics(tmpVault, {
      files: [note],
      contents: new Map([[note, bytes]]),
      parsedFrontmatter: new Map<string, Record<string, unknown> | null>(),
    });

    assert.strictEqual(topics.length, 1);
    const [topic] = topics;
    assert.ok(topic !== undefined);
    assert.strictEqual(topic.palee_id, 'T-withheld');
  });

  test('a shared null verdict is honored on the snapshot path', () => {
    // The verdict must bind to bytes that are topic-worthy on their own: on
    // unparseable bytes a 0-topic result passes whether the loader honors
    // the map, ignores it, or re-parses — all three end in no topic. The
    // control below proves these bytes resolve a topic without a verdict,
    // so only the honored null verdict can explain the empty result.
    const note = path.join(tmpVault, 'null-verdict.md');
    const bytes = '---\npalee_id: T-null-verdict\n---\n# Null verdict\n';

    // Control: the same injected bytes with NO shared verdict parse and
    // load normally.
    const unshared = loadTopics(tmpVault, {
      files: [note],
      contents: new Map([[note, bytes]]),
    });
    assert.strictEqual(unshared.length, 1, 'control: the bytes alone resolve a topic');
    assert.strictEqual(unshared[0]?.palee_id, 'T-null-verdict');

    // The same bytes plus a shared null verdict: the loader must honor the
    // verdict (skip the note) rather than fall through to a fresh parse,
    // which would resolve the very topic the control just loaded.
    const topics = loadTopics(tmpVault, {
      files: [note],
      contents: new Map([[note, bytes]]),
      parsedFrontmatter: new Map<string, Record<string, unknown> | null>([[note, null]]),
    });

    assert.strictEqual(topics.length, 0);
  });

  test('shared frontmatter is never trusted for bytes read from disk', () => {
    // The map's verdict may predate the read: only snapshot-injected bytes
    // are allowed to skip the parse. A disk path must parse fresh even when
    // the caller offers an entry.
    const note = path.join(tmpVault, 'disk.md');
    const bytes = '---\npalee_id: T-disk\n---\n# Disk\n';
    fs.writeFileSync(note, bytes, 'utf8');
    const scanned = frontmatterModule.parseFrontmatter(bytes).frontmatter;
    assert.ok(scanned);

    const topics = loadTopics(tmpVault, {
      files: [note],
      parsedFrontmatter: new Map<string, Record<string, unknown> | null>([[note, scanned]]),
      cache: new FileCache<LoadedTopic>(),
    });

    assert.strictEqual(topics.length, 1);
    const [topic] = topics;
    assert.ok(topic !== undefined);
    assert.strictEqual(topic.palee_id, 'T-disk');
    assert.notStrictEqual(topic.frontmatter, scanned, 'disk bytes parse fresh');
  });

  test('injected snapshot content is never fingerprinted', () => {
    const note = path.join(tmpVault, 'hashed.md');
    const bytes = '---\npalee_id: T-hashed\n---\n# Hashed\n';
    fs.writeFileSync(note, bytes, 'utf8');

    // Observation seam, same shape as countReads above: `computeFingerprint`
    // reaches the shared crypto module object at call time, so wrapping
    // `createHash` for the duration of the body counts the loader's SHA-256
    // computations, and the `finally` restore keeps a failing assertion from
    // leaking the patch into later tests.
    const original = crypto.createHash;
    let hashes = 0;
    const holder = crypto as unknown as { createHash: typeof original };
    holder.createHash = ((algorithm: string) => {
      if (algorithm === 'sha256') hashes++;
      return original(algorithm);
    }) as typeof original;
    try {
      // Control: the same note loaded from DISK still costs one hash — the
      // fingerprint of the cache entry the disk path writes. If this fails,
      // the spy is not wired into the loader and the assertion below is void.
      loadTopics(tmpVault, { files: [note], cache: new FileCache<LoadedTopic>() });
      assert.strictEqual(
        hashes,
        1,
        'control: the disk-path load fingerprints the note for its cache entry'
      );

      hashes = 0;
      const topics = loadTopics(tmpVault, {
        files: [note],
        contents: new Map([[note, bytes]]),
      });

      assert.strictEqual(topics.length, 1);
      assert.strictEqual(
        hashes,
        0,
        'snapshot-injected content is never hashed: the fingerprint only fed the cache entry the snapshot branch skips'
      );
    } finally {
      holder.createHash = original;
    }
  });
});

/** Marks a call that returned instead of throwing, so no row passes on `undefined`. */
const NO_THROW = '(no throw)';

/**
 * Runs `body` and reports how the shipped contract would answer it.
 *
 * @param body - The call under observation
 * @returns The thrown error's `code` (or {@link NO_THROW}) and the exit number
 *   `exitCodeFor()` produces for it
 *
 * @remarks
 * Both are read because the contract has two links: the `code` the loader stamps
 * and the `exitCodeFor` mapping that turns it into an exit number (ADR-0024). A
 * test asserting only the code would survive the mapping moving, and one
 * asserting only the exit would survive the code being renamed.
 */
function classify(body: () => unknown): { code: string; exit: number | undefined; message: string } {
  try {
    body();
    return { code: NO_THROW, exit: undefined, message: '' };
  } catch (e: unknown) {
    const err = e as { code?: string; message?: string };
    return {
      code: String(err.code ?? '(none)'),
      exit: exitCodeFor(e) as number,
      message: typeof err.message === 'string' ? err.message : '(no message)',
    };
  }
}

/**
 * Makes `fs.realpathSync` answer `errno` for any path containing `match`, and
 * resolve normally for every other path.
 *
 * @param match - Substring of the path whose resolution should fail
 * @param errno - The `code` to report, as the platform would name it
 * @param body - Code under observation
 * @returns Whatever `body` returned
 *
 * @remarks
 * Injection at the real primitive rather than at `loadSelectedTopic`, so what is
 * exercised is the production catch and `containment.ts`'s fail-closed rethrow.
 * Not every errno is producible on every platform — a symlink cycle is (asserted
 * below, unmonkeypatched), while a name too long and a POSIX-spelling denial are
 * not — which is why those rows say they are injected in their names. The
 * `finally` restore keeps a failing assertion from leaking the patch into the
 * next test.
 */
function withRealpathErrno<T>(match: string, errno: string, body: () => T): T {
  const holder = fs as unknown as { realpathSync: typeof fs.realpathSync };
  const original = fs.realpathSync;
  holder.realpathSync = ((p: unknown, ...rest: unknown[]): unknown => {
    if (String(p).includes(match)) {
      const err = new Error(`${errno}: operation could not be completed`) as NodeJS.ErrnoException;
      err.code = errno;
      throw err;
    }
    return (original as unknown as (...a: unknown[]) => unknown).apply(fs, [p, ...rest]);
  }) as unknown as typeof fs.realpathSync;
  try {
    return body();
  } finally {
    holder.realpathSync = original;
  }
}

// A command resolves a note in a metadata pass and reads it in a second.
// `loadTopics` with an explicit file list never walks, so the walker's symlink
// exclusion does not protect that read: the guard has to be bound to it.
describe('loadSelectedTopic checks vault containment at the read', () => {
  let vault: string;
  let outside: string;

  beforeEach(() => {
    vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-selected-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-selected-outside-')));
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  test('an ordinary note loads through the guard', () => {
    const notePath = path.join(vault, 'topic.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-selected\n---\n# Selected\n', 'utf8');

    assert.strictEqual(loadSelectedTopic(vault, notePath)?.palee_id, 'T-selected');
  });

  test('an absent or non-topic note reads as undefined', () => {
    const plain = path.join(vault, 'plain.md');
    fs.writeFileSync(plain, '# No frontmatter\n', 'utf8');

    assert.strictEqual(loadSelectedTopic(vault, path.join(vault, 'missing.md')), undefined);
    assert.strictEqual(loadSelectedTopic(vault, plain), undefined);
  });

  test('a path the filesystem cannot resolve is a retryable conflict, not a crash', () => {
    const notePath = path.join(vault, 'topic.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-selected\n---\n# Selected\n', 'utf8');

    // Another writer's rename can make `realpathSync` fail for an instant. The
    // command must report the retryable outcome instead of exiting 5 on an
    // exception nobody can act on.
    const holder = fs as unknown as { realpathSync: typeof fs.realpathSync };
    const original = fs.realpathSync;
    holder.realpathSync = ((..._args: unknown[]): unknown => {
      const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    }) as unknown as typeof fs.realpathSync;
    try {
      assert.throws(
        () => loadSelectedTopic(vault, notePath),
        (e: unknown) =>
          (e as NodeJS.ErrnoException).code === 'ECONFLICT' &&
          /Could not resolve/.test((e as Error).message),
        'a resolution failure must surface as ECONFLICT with its cause'
      );
    } finally {
      holder.realpathSync = original;
    }
  });

  // ADR-0024 draws the line between 4 and 3 by whether a retry can change the
  // answer: 4 is "re-read and re-run", 3 is a vault-integrity condition no retry
  // makes safe. Stamping every non-containment errno as `ECONFLICT` therefore
  // told a script to retry forever on a symlink cycle, a name the path layer
  // cannot express, and a denied ancestry — none of which resolves itself. These
  // rows pin the classes, one per errno, with the real-filesystem case first.
  test('a real symlink cycle beneath the vault is refused as unretryable, not as a conflict', (t) => {
    // `vault/loopA` → `vault/loopB` → `vault/loopA`. Nothing is injected: the
    // filesystem itself answers the resolution, so this row cannot be satisfied
    // by a stub that happens to report the errno the assertion expects.
    const a = path.join(vault, 'loopA');
    const b = path.join(vault, 'loopB');
    try {
      fs.symlinkSync(b, a, 'dir');
      fs.symlinkSync(a, b, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }
    const cycled = path.join(a, 'topic.md');

    // The raw errno first: if the platform ever stops answering ELOOP, the class
    // assertion below would be judging a different state, so it must fail here.
    const raw = classify(() => fs.realpathSync(cycled));
    assert.strictEqual(raw.code, 'ELOOP', `the cycle must really answer ELOOP, saw ${raw.code}`);

    const seen = classify(() => loadSelectedTopic(vault, cycled));
    t.diagnostic(`real ELOOP -> code=${seen.code} exit=${seen.exit}`);
    assert.strictEqual(seen.code, 'ECONTAINMENT', 'a permanent cycle is a vault-integrity condition, not a collision');
    assert.strictEqual(seen.exit, 3, 'exit 4 would tell a script to re-read and re-run a condition that never clears');
    // The class is carried by the code alone. Prefixing the sentence with
    // `Security error: refusing to write outside the vault:` would accuse a loop
    // that never left the vault of being an escape, and would leave a caller
    // unable to tell the two apart from the text the user actually sees.
    assert.doesNotMatch(seen.message, /Security error/u);
    // The cause has to survive the re-classification, or exit 3 loses its
    // diagnostic value: the classifier says "do not retry", only the message says why.
    assert.match(seen.message, /Could not resolve/u, 'the OS cause must still travel in the message');
    assert.match(seen.message, /ELOOP/u, 'the message must name which resolution failed');
  });

  test('EACCES injected at the resolution is unretryable (POSIX spelling of a denial)', (t) => {
    // Injected, and named as such: on Windows a real traversal denial arrives as
    // `EPERM`, not `EACCES`, so this errno cannot be produced natively here.
    const denied = path.join(vault, 'denied', 'topic.md');
    const seen = withRealpathErrno('denied', 'EACCES', () => classify(() => loadSelectedTopic(vault, denied)));
    t.diagnostic(`injected EACCES -> code=${seen.code} exit=${seen.exit}`);
    assert.strictEqual(seen.code, 'ECONTAINMENT', 'an ancestry nobody can vouch for is not fixed by retrying');
    assert.strictEqual(seen.exit, 3);
    assert.doesNotMatch(seen.message, /Security error/u, 'a denial is not an accusation of an escape');
  });

  test('ENAMETOOLONG injected at the resolution is unretryable', (t) => {
    // Injected: a 300-character component makes `mkdirSync` answer `EINVAL` on
    // this platform, and `realpathSync` of a long absent path answers `ENOENT`,
    // which the walk-up swallows — so no filesystem state here yields this errno.
    const toolong = path.join(vault, 'toolong', 'topic.md');
    const seen = withRealpathErrno('toolong', 'ENAMETOOLONG', () => classify(() => loadSelectedTopic(vault, toolong)));
    t.diagnostic(`injected ENAMETOOLONG -> code=${seen.code} exit=${seen.exit}`);
    assert.strictEqual(seen.code, 'ECONTAINMENT', 'a name the path layer cannot express is not a collision');
    assert.strictEqual(seen.exit, 3);
  });

  test('an errno this layer has never seen is not assumed retryable', (t) => {
    // The blanket catch this replaced defaulted every unknown code to the
    // retryable class. The default now runs the other way: an unrecognised errno
    // is one this function cannot promise a retry will clear.
    const odd = path.join(vault, 'odd', 'topic.md');
    const seen = withRealpathErrno('odd', 'EMAXSIZE', () => classify(() => loadSelectedTopic(vault, odd)));
    t.diagnostic(`injected EMAXSIZE -> code=${seen.code} exit=${seen.exit}`);
    assert.strictEqual(seen.code, 'ECONTAINMENT');
    assert.strictEqual(seen.exit, 3);
  });

  test('EPERM from a momentary collision stays the retryable class', (t) => {
    // The bucket the split exists to preserve: another writer's rename can leave
    // the leaf unresolvable for an instant, and re-reading is the right advice.
    //
    // NAMED DEBT (TF-F9): Windows reports a genuine traversal denial as this same
    // `EPERM` — measured by two members, not assumed — so an errno-keyed split
    // cannot reclassify a real Windows permission failure, which stays exit 4.
    // ADR-0040 records the residual.
    const raced = path.join(vault, 'raced', 'topic.md');
    const seen = withRealpathErrno('raced', 'EPERM', () => classify(() => loadSelectedTopic(vault, raced)));
    t.diagnostic(`injected EPERM -> code=${seen.code} exit=${seen.exit}`);
    assert.strictEqual(seen.code, 'ECONFLICT', 'the transient class must survive the split');
    assert.strictEqual(seen.exit, 4);
  });

  test('an ENOENT or ENOTDIR decline never reaches the classification', (t) => {
    // Why the transient set lists only `EPERM`. `canonicalExistingPrefix` treats
    // these two as "this component is simply missing" and walks up the chain, so
    // they are swallowed inside `containment.ts` before the catch here can see
    // them — measured on win32, where a path through a *file* component reports
    // `ENOENT` rather than `ENOTDIR`. Listing them as transient would be a branch
    // no filesystem state can select. If a change ever lets them through, this row
    // goes RED instead of quietly making the set unjustified.
    const blocker = path.join(vault, 'blocker.md');
    fs.writeFileSync(blocker, '---\npalee_id: T-block\n---\n# Block\n', 'utf8');
    const throughFile = classify(() => loadSelectedTopic(vault, path.join(blocker, 'topic.md')));
    t.diagnostic(`ENOENT-behind-a-file -> code=${throughFile.code}`);
    assert.strictEqual(throughFile.code, NO_THROW, 'a leaf below a non-directory is the sentinel, not a throw');

    const absent = classify(() => loadSelectedTopic(vault, path.join(vault, 'gone', 'topic.md')));
    assert.strictEqual(absent.code, NO_THROW, 'a missing directory is the sentinel, not a throw');
  });

  test('a missing leaf is the undefined return, not a throw', () => {
    // Control on the other side of the catch: `canonicalExistingPrefix` treats
    // `ENOENT` as "this component is simply missing" and walks up, so an absent
    // note reaches the caller as the sentinel, never as a resolution failure.
    const seen = classify(() => loadSelectedTopic(vault, path.join(vault, 'gone.md')));
    assert.strictEqual(seen.code, NO_THROW, 'an absent leaf must not be raised as an error class');
    assert.strictEqual(loadSelectedTopic(vault, path.join(vault, 'gone.md')), undefined);
  });

  test('a vault addressed through a parent link still loads its note', (t) => {
    // `/vault-link` → `/vault`: both spellings name the same leaf, so the read is
    // not a moved destination and must not be refused.
    const notePath = path.join(vault, 'topic.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-linked\n---\n# Linked\n', 'utf8');
    const link = path.join(path.dirname(vault), `link-${path.basename(vault)}`);
    try {
      fs.symlinkSync(vault, link, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }
    try {
      assert.strictEqual(
        loadSelectedTopic(link, path.join(link, 'topic.md'))?.palee_id,
        'T-linked',
        'a parent alias is not a redirected leaf'
      );
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  // These two rows are the cost of removing the recorded destination, and they
  // are pinned on purpose rather than deleted: ADR-0040 names the alias refusal as
  // an accepted limitation, and a limitation nobody can re-run is a limitation
  // nobody can revisit. Both states answer the same way, which is the limitation —
  // the surviving comparison sees a spelling, not a history, so a stable alias and
  // a destination that actually moved are indistinguishable to it.
  test('an in-vault alias spelling is refused, and the refusal is not retryable by re-running', (t) => {
    // `vault/alias` → `vault/real`, unchanged. Before the seam was removed a caller
    // that passed the destination its metadata pass recorded loaded here at exit 0;
    // now the relative paths differ (`alias/topic.md` against `real/topic.md`) and
    // the note is refused. The read is still never followed outside the vault —
    // `assertContainedInVault` ran first and passed — so this is a false refusal,
    // not an escape, and it is the one stable-state outcome this change moves.
    const real = path.join(vault, 'real');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'topic.md'), '---\npalee_id: T-alias\n---\n# Alias\n', 'utf8');
    const alias = path.join(vault, 'alias');
    try {
      fs.symlinkSync(real, alias, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }
    const aliasNote = path.join(alias, 'topic.md');

    const [selected] = loadTopicMetadata(vault, { files: [aliasNote] });
    assert.ok(selected !== undefined, 'the metadata pass still resolves an aliased note');

    const seen = classify(() => loadSelectedTopic(vault, aliasNote));
    t.diagnostic(`stable alias spelling -> code=${seen.code} exit=${seen.exit}`);
    assert.strictEqual(seen.code, 'ECONFLICT', 'an aliased destination is refused rather than followed');
    assert.strictEqual(seen.exit, 4);
    assert.match(seen.message, /resolves to/u, 'the refusal names both spellings it compared');
    assert.doesNotMatch(seen.message, /Security error/u, 'an in-vault alias is not an escape accusation');
  });

  test('a redirect after selection is refused by the surviving comparison', (t) => {
    // The state the deleted seam existed for, still refused — through the relative
    // path alone now, which is why it cannot tell this apart from the row above.
    const real = path.join(vault, 'real-two');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'topic.md'), '---\npalee_id: T-alias-two\n---\n# Alias\n', 'utf8');
    const alias = path.join(vault, 'alias-two');
    try {
      fs.symlinkSync(real, alias, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }
    const aliasNote = path.join(alias, 'topic.md');
    const [selected] = loadTopicMetadata(vault, { files: [aliasNote] });
    assert.ok(selected !== undefined);

    // The alias now points somewhere else, so the destination moved after selection.
    const elsewhere = path.join(vault, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'topic.md'), '---\npalee_id: T-alias-two\n---\n# Alias\n', 'utf8');
    fs.unlinkSync(alias);
    fs.symlinkSync(elsewhere, alias, 'dir');

    const seen = classify(() => loadSelectedTopic(vault, aliasNote));
    assert.strictEqual(seen.code, 'ECONFLICT', 'a redirect after selection is still refused');
    assert.strictEqual(seen.exit, 4);
  });

  test('a note under a redirected directory is refused', (t) => {
    // `/vault/a` → `/vault/.archive`: both operands resolve to the same leaf, so
    // only the relative-path comparison can tell that the destination moved.
    const noteDir = path.join(vault, 'a');
    fs.mkdirSync(noteDir, { recursive: true });
    const notePath = path.join(noteDir, 'topic.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-moved\n---\n# Moved\n', 'utf8');

    const archive = path.join(vault, '.archive');
    fs.mkdirSync(archive, { recursive: true });
    fs.writeFileSync(path.join(archive, 'topic.md'), '---\npalee_id: T-moved\n---\n# Moved\n', 'utf8');

    fs.renameSync(noteDir, path.join(vault, 'a-real'));
    try {
      fs.symlinkSync(archive, noteDir, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }

    assert.throws(
      () => loadSelectedTopic(vault, notePath),
      (e: unknown) => (e as { code?: string }).code === 'ECONFLICT' && /resolves to/.test((e as Error).message),
      'a redirected ancestor beneath the vault root is a moved destination'
    );
  });

  test('a note under an untouched directory still loads', () => {
    // Control: the same layout without the redirect, so the case above cannot
    // pass because every nested note is refused.
    const noteDir = path.join(vault, 'b');
    fs.mkdirSync(noteDir, { recursive: true });
    const notePath = path.join(noteDir, 'topic.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-kept\n---\n# Kept\n', 'utf8');

    assert.strictEqual(loadSelectedTopic(vault, notePath)?.palee_id, 'T-kept');
  });

  test('a note swapped for a link outside the vault is refused, not read', (t) => {
    const notePath = path.join(vault, 'topic.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-selected\n---\n# Selected\n', 'utf8');
    const outsideNote = path.join(outside, 'secret.md');
    fs.writeFileSync(outsideNote, '---\npalee_id: T-secret\n---\n# OUTSIDE-CANARY\n', 'utf8');

    fs.unlinkSync(notePath);
    try {
      fs.symlinkSync(outsideNote, notePath);
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    // The unguarded read this replaces followed the link and returned the
    // outside note's bytes, which is the leak the guard exists to close.
    assert.throws(
      () => loadSelectedTopic(vault, notePath),
      (e: unknown) => (e as { code?: string }).code === 'ECONTAINMENT'
    );
  });
});

/**
 * Reports `target` as the type `isFile` names for the duration of `body`.
 *
 * @param target - Absolute path whose stat is spoofed
 * @param isFile - What `stats.isFile()` should answer for that path
 * @param body - Code under observation
 * @returns Whatever `body` returned
 * @remarks
 * A real named pipe cannot be created portably, and one that is really opened
 * blocks instead of failing — which is the defect, not a test. Spoofing the stat
 * lets the loader's own gate be driven with the size a pipe reports while the
 * counters prove whether it went on to open the path.
 */
function withStatType<T>(target: string, isFile: boolean, body: () => T): T {
  const holder = fs as unknown as { statSync: typeof fs.statSync };
  const original = fs.statSync;
  holder.statSync = ((filePath: unknown, ...rest: unknown[]): unknown => {
    const stats = (original as unknown as (...a: unknown[]) => unknown).apply(fs, [filePath, ...rest]) as fs.Stats;
    if (filePath === target) {
      return { mtimeMs: stats.mtimeMs, size: stats.size, isFile: () => isFile } as unknown as fs.Stats;
    }
    return stats;
  }) as typeof fs.statSync;
  try {
    return body();
  } finally {
    holder.statSync = original;
  }
}

describe('the loaders decline a non-regular note source before opening it', () => {
  let vault: string;
  let notePath: string;

  beforeEach(() => {
    vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-loader-type-')));
    notePath = path.join(vault, 'pipe.md');
    fs.writeFileSync(notePath, '---\npalee_id: T-pipe\ntitle: Pipe\n---\n# Pipe\n', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test('loadTopics never opens a path that is not a regular file', () => {
    const counted = countReads([notePath], () =>
      withStatType(notePath, false, () => loadTopics(vault, { files: [notePath], cache: new TrackingCache() }))
    );

    assert.deepStrictEqual(counted.result, [], 'a pipe is not a topic note');
    assert.strictEqual(counted.reads.get(notePath), 0, 'the path is never opened or read');
  });

  test('loadTopics loads the same note when the stat calls it a regular file', () => {
    // The control: it proves the spoofed stat reaches the loader, so the case
    // above cannot pass by reading a path the loader never considered.
    const counted = countReads([notePath], () =>
      withStatType(notePath, true, () => loadTopics(vault, { files: [notePath], cache: new TrackingCache() }))
    );

    assert.strictEqual(counted.result.length, 1, 'the note loads under the same mock');
    assert.strictEqual(counted.result[0]?.palee_id, 'T-pipe');
    assert.ok((counted.reads.get(notePath) ?? 0) > 0, 'and it was read to get there');
  });

  test('loadTopicMetadata never opens a path that is not a regular file', () => {
    const counted = countReads([notePath], () =>
      withStatType(notePath, false, () => loadTopicMetadata(vault, { files: [notePath] }))
    );

    assert.deepStrictEqual(counted.result, [], 'a pipe is not a topic note');
    assert.strictEqual(counted.reads.get(notePath), 0, 'the path is never opened');
  });

  test('loadTopicMetadata reads the same note when the stat calls it a regular file', () => {
    const counted = countReads([notePath], () =>
      withStatType(notePath, true, () => loadTopicMetadata(vault, { files: [notePath] }))
    );

    assert.strictEqual(counted.result.length, 1, 'the metadata load reaches the file under the same mock');
    assert.strictEqual(counted.result[0]?.palee_id, 'T-pipe');
    assert.ok((counted.reads.get(notePath) ?? 0) > 0, 'and it was opened to get there');
  });
});
