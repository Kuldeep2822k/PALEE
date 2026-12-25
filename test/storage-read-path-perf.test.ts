import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import { CLI_SPAWN_TIMEOUT_MS } from './cli-spawn-env';
import { loadTopics } from '../src/storage/loader';
import type { LoadedTopic } from '../src/storage/loader';
import { FileCache } from '../src/storage/cache';
import { reviewCommand } from '../src/cli/review';

/**
 * Pins the PR5 read-path slice: one stat per note in a full load, the cache
 * never re-stat'ing a file whose stat the loader already took (WS6-002), and
 * single-topic commands reading only the note they resolved (WS6-006).
 *
 * The `yaml` laziness (WS6-004) cannot be observed in-process — this suite
 * itself imports the parser — so it is pinned by a child process below.
 */

/** Canonical vault root in a fresh temp dir (walkVault realpaths its root). */
function makeVault(files: Record<string, string>): string {
  const vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-pr5-')));
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(vault, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, 'utf8');
  }
  return vault;
}

function note(id: string, title = id): string {
  return [
    '---',
    'palee_schema: 1',
    `palee_id: ${id}`,
    `title: ${title}`,
    'depends_on: []',
    'topic_mastery: 0',
    'ease_factor: 2.5',
    'interval_days: 1',
    'repetition: 0',
    'lapses: 0',
    '---',
    '',
    `# ${title}`,
    '',
  ].join('\n');
}

/** Counts `fs.statSync` calls made for paths under the vault while `body` runs. */
function countVaultStats(vaultPath: string, body: () => void): number {
  const holder = fs as unknown as Record<string, unknown>;
  const original = fs.statSync;
  let stats = 0;
  holder.statSync = ((target: unknown, ...rest: unknown[]): unknown => {
    if (typeof target === 'string' && target.startsWith(vaultPath + path.sep)) {
      stats += 1;
    }
    return (original as unknown as (...args: unknown[]) => unknown).call(fs, target, ...rest);
  }) as typeof fs.statSync;
  try {
    body();
  } finally {
    holder.statSync = original;
  }
  return stats;
}

/**
 * Runs `edit` once the metadata-only pass has finished reading `target`.
 *
 * @remarks
 * The single-topic commands resolve a note with `loadTopicMetadata` and read
 * its body in a second pass. `readFrontmatterSlice` is the metadata pass's only
 * reader and it opens and closes the note exactly once, so its `closeSync` is
 * the seam between the passes: editing there reproduces a local actor changing
 * the note after resolution without either pass being mocked. Returns the
 * restore function; call it in a `finally`.
 */
function editAfterMetadataRead(target: string, edit: () => void): () => void {
  const holder = fs as unknown as Record<string, unknown>;
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const noteFds = new Set<number>();
  let edited = false;
  holder.openSync = ((filePath: unknown, ...rest: unknown[]): unknown => {
    const fd = (originalOpen as unknown as (...args: unknown[]) => unknown).apply(fs, [filePath, ...rest]);
    if (filePath === target) noteFds.add(fd as number);
    return fd;
  }) as typeof fs.openSync;
  holder.closeSync = ((fd: number): void => {
    (originalClose as unknown as (descriptor: number) => void).call(fs, fd);
    if (noteFds.delete(fd) && !edited) {
      edited = true;
      edit();
    }
  }) as typeof fs.closeSync;
  return () => {
    holder.openSync = originalOpen;
    holder.closeSync = originalClose;
  };
}

/** Whether a file symlink can be created inside `dir`; false where the platform forbids it. */
function canCreateFileLink(dir: string): boolean {
  const target = path.join(dir, 'probe-target.md');
  const link = path.join(dir, 'probe-link.md');
  fs.writeFileSync(target, '');
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    for (const probe of [link, target]) {
      try {
        fs.unlinkSync(probe);
      } catch {
        // Already gone or never created — nothing to clean up.
      }
    }
  }
}

describe('full load stats each note once (WS6-002)', () => {
  let vault: string;

  beforeEach(() => {
    vault = makeVault({
      'a.md': note('T-a'),
      'b.md': note('T-b'),
      'plain.md': '# No frontmatter\n',
    });
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test('loadTopics issues one statSync per file, not one for the guard plus one for the cache', () => {
    // The regression this pins: `loadTopics` stat'ed for the read-cap guard and
    // `FileCache.set` stat'ed the same path again microseconds later, on a file
    // the process was about to exit out of. Three files, three stats — four or
    // six means the second stat is back. `walkVault` cannot inflate the count:
    // it uses `lstatSync`, which this probe does not touch.
    let topics = 0;
    const stats = countVaultStats(vault, () => {
      topics = loadTopics(vault, { cache: new FileCache<LoadedTopic>() }).length;
    });
    assert.strictEqual(topics, 2, 'both topic notes must load');
    assert.strictEqual(stats, 3, `expected one stat per file (3), measured ${stats}`);
  });

  test('a pre-measured set() does not stat the file again, and still serves a hit', () => {
    const file = path.join(vault, 'a.md');
    const cache = new FileCache<{ id: string }>();
    const holder = fs as unknown as Record<string, unknown>;
    const originalStat = fs.statSync;
    let stats = 0;
    holder.statSync = ((...args: unknown[]): unknown => {
      stats += 1;
      return (originalStat as unknown as (...a: unknown[]) => unknown).apply(fs, args);
    }) as typeof fs.statSync;
    try {
      const measured = fs.statSync(file);
      const before = stats;
      cache.set(file, { id: 'T-a' }, undefined, { mtimeMs: measured.mtimeMs, size: measured.size });
      assert.strictEqual(stats, before, 'the caller-supplied snapshot must replace the stat');
      // `get` still validates against the disk, so the entry is usable.
      const pinned = Math.floor((Date.now() - 10000) / 1000);
      fs.utimesSync(file, pinned, pinned);
      assert.deepStrictEqual(cache.get(file), { id: 'T-a' });
    } finally {
      holder.statSync = originalStat;
    }
  });
});

describe('yaml loads lazily (WS6-004)', () => {
  test('importing the storage barrel loads no yaml; the first parse does', () => {
    // TypeScript source, not `dist/`: this file is selected by `test:unit`, which
    // carries no build hook and has to pass on a clean checkout. `--import tsx`
    // is the same loader the parent process runs under, so the child resolves the
    // barrel and its `.ts` imports exactly as the suite does.
    const storage = path.resolve('src', 'storage', 'index.ts');
    const script = `
      const yamlModules = () => Object.keys(require.cache)
        .filter((p) => p.replace(/\\\\/g, '/').includes('/node_modules/yaml/')).length;
      const storage = require(${JSON.stringify(storage)});
      const before = yamlModules();
      const parsed = storage.parseFrontmatter('---\\npalee_id: T-lazy\\ntitle: Lazy\\n---\\nbody');
      console.log(JSON.stringify({
        before,
        after: yamlModules(),
        title: parsed.frontmatter && parsed.frontmatter.title,
      }));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS });
    assert.strictEqual(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout.trim()) as { before: number; after: number; title: string };
    assert.strictEqual(result.before, 0, `the storage barrel must not import yaml (${result.before} modules)`);
    assert.ok(result.after > 0, 'the first parse must load yaml');
    assert.strictEqual(result.title, 'Lazy', 'the lazily loaded parser must still parse');
  });

  test('a yaml load failure reaches the caller instead of reading as a note error', () => {
    // A package installed without its declared `yaml` dependency cannot parse
    // frontmatter. Caught inside `parseFrontmatter`'s try, that failure came back
    // as a per-file `{ error }` the loaders discard, so every note read as a
    // non-topic and a command reported an empty vault instead of a broken
    // installation. It must throw.
    const storage = path.resolve('src', 'storage', 'frontmatter.ts');
    const script = `
      const Module = require('module');
      const load = Module._load;
      Module._load = function (request, parent, isMain) {
        if (request === 'yaml') throw new Error('yaml is not installed');
        return load.apply(this, arguments);
      };
      const { parseFrontmatter } = require(${JSON.stringify(storage)});
      try {
        parseFrontmatter('---\\npalee_id: T-broken\\n---\\nbody');
        console.log('absorbed');
      } catch (e) {
        console.log('threw: ' + e.message);
      }
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.match(run.stdout, /threw: yaml is not installed/, run.stdout);
  });
});

describe('single-topic commands read only the resolved note (WS6-006)', () => {
  let tmpDir: string;
  let vault: string;
  let prevConfigDir: string | undefined;
  let prevExitCode: typeof process.exitCode;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-pr5-cli-')));
    vault = path.join(tmpDir, 'vault');
    fs.mkdirSync(vault, { recursive: true });
    for (const name of ['a.md', 'b.md', 'c.md']) {
      fs.writeFileSync(path.join(vault, name), note(`T-${name[0]}`, `Topic ${name[0]}`), 'utf8');
    }
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ vaultPath: vault }), 'utf8');
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    prevExitCode = process.exitCode;
    process.env.PALEE_CONFIG_DIR = tmpDir;
    process.exitCode = 0;
  });

  afterEach(() => {
    if (prevConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = prevConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    process.exitCode = prevExitCode;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('review reads one body — the resolved note’s', async () => {
    const target = path.join(vault, 'b.md');
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.readFileSync;
    const read: string[] = [];
    holder.readFileSync = ((filePath: unknown, ...rest: unknown[]): unknown => {
      if (typeof filePath === 'string' && filePath.startsWith(vault + path.sep)) {
        read.push(path.basename(filePath));
        if (filePath !== target) throw new Error(`unexpected body read on ${filePath}`);
      }
      return (original as unknown as (...args: unknown[]) => unknown).apply(fs, [filePath, ...rest]);
    }) as typeof fs.readFileSync;
    const log = console.log;
    const err = console.error;
    const lines: string[] = [];
    console.log = (...a: unknown[]): void => {
      lines.push(a.map(String).join(' '));
    };
    console.error = (...a: unknown[]): void => {
      lines.push(a.map(String).join(' '));
    };
    try {
      await reviewCommand('T-b', '5');
    } finally {
      holder.readFileSync = original;
      console.log = log;
      console.error = err;
    }
    assert.strictEqual(process.exitCode ?? 0, 0, lines.join('\n'));
    assert.match(lines.join('\n'), /Review recorded for Topic b/, 'the resolved topic must be written');
    assert.ok(read.length > 0 && read.every((name) => name === 'b.md'), `only b.md may be read; got ${read.join(',')}`);
  });

  test('review refuses a note swapped for a link outside the vault after resolution', async (t) => {
    if (!canCreateFileLink(tmpDir)) {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-pr5-outside-')));
    try {
      const target = path.join(vault, 'b.md');
      const outsideFile = path.join(outsideDir, 'secret.md');
      // A different id and title: without the read guard this body read follows
      // the link and the identity checks reject it as an OCC conflict (exit 4)
      // only after the outside file has been opened. The refusal tested here is
      // the containment one, which happens before any byte is read.
      const outsideBytes = note('T-outside', 'Outside Topic');
      fs.writeFileSync(outsideFile, outsideBytes, 'utf8');

      const restore = editAfterMetadataRead(target, () => {
        fs.unlinkSync(target);
        fs.symlinkSync(outsideFile, target);
      });
      const log = console.log;
      const err = console.error;
      const lines: string[] = [];
      console.log = (...a: unknown[]): void => {
        lines.push(a.map(String).join(' '));
      };
      console.error = (...a: unknown[]): void => {
        lines.push(a.map(String).join(' '));
      };
      try {
        await reviewCommand('T-b', '5');
      } finally {
        restore();
        console.log = log;
        console.error = err;
      }

      assert.strictEqual(process.exitCode, 3, lines.join('\n'));
      assert.match(lines.join('\n'), /Security error: refusing to write outside the vault/);
      assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), outsideBytes, 'the outside file is never rewritten');
      assert.ok(fs.lstatSync(target).isSymbolicLink(), 'the planted link is left intact');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  /** Runs `review` with both streams captured and returns them joined. */
  async function reviewRefusal(topicQuery: string): Promise<string> {
    const log = console.log;
    const err = console.error;
    const lines: string[] = [];
    console.log = (...a: unknown[]): void => {
      lines.push(a.map(String).join(' '));
    };
    console.error = (...a: unknown[]): void => {
      lines.push(a.map(String).join(' '));
    };
    try {
      await reviewCommand(topicQuery, '5');
    } finally {
      console.log = log;
      console.error = err;
    }
    return lines.join('\n');
  }

  test('review refuses a note replaced with a different topic id after resolution', async () => {
    const target = path.join(vault, 'b.md');
    const replacement = note('T-other', 'Topic B');
    const restore = editAfterMetadataRead(target, () => {
      fs.writeFileSync(target, replacement, 'utf8');
    });
    let output: string;
    try {
      output = await reviewRefusal('T-b');
    } finally {
      restore();
    }

    assert.strictEqual(process.exitCode, 4, output);
    // The refusal states what was selected, never what the replacement contains:
    // the observed note is untrusted and may sit outside the vault.
    assert.match(output, /changed its palee_id after resolution \(resolved as T-b\)/);
    assert.doesNotMatch(output, /T-other/, 'the replacement id must not reach the terminal');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), replacement, 'the replacement is not rewritten');
  });

  test('review refuses a note that changed its title after resolution', async () => {
    const target = path.join(vault, 'b.md');
    const replacement = note('T-b', 'Renamed Topic');
    const restore = editAfterMetadataRead(target, () => {
      fs.writeFileSync(target, replacement, 'utf8');
    });
    let output: string;
    try {
      output = await reviewRefusal('T-b');
    } finally {
      restore();
    }

    assert.strictEqual(process.exitCode, 4, output);
    assert.match(output, /changed its title after resolution \(resolved as "Topic b"\)/);
    assert.doesNotMatch(output, /Renamed Topic/, 'the replacement title must not reach the terminal');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), replacement, 'the replacement is not rewritten');
  });

  test('review refuses a selected note redirected to another in-vault note', async (t) => {
    if (!canCreateFileLink(tmpDir)) {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }
    const target = path.join(vault, 'b.md');
    // The walk reads `.md` files only, so the redirect target is a note the
    // metadata pass never saw — but it carries the same id and title, leaving
    // the identity checks nothing to reject.
    const decoy = path.join(vault, 'decoy.txt');
    const decoyBytes = note('T-b', 'Topic b');
    fs.writeFileSync(decoy, decoyBytes, 'utf8');

    const restore = editAfterMetadataRead(target, () => {
      fs.unlinkSync(target);
      fs.symlinkSync(decoy, target);
    });
    let output: string;
    try {
      output = await reviewRefusal('T-b');
    } finally {
      restore();
    }

    assert.strictEqual(process.exitCode, 4, output);
    assert.match(output, /resolves to .* since the metadata pass/);
    assert.strictEqual(fs.readFileSync(decoy, 'utf8'), decoyBytes, 'the redirect target is never rewritten');
    assert.ok(fs.lstatSync(target).isSymbolicLink(), 'the planted link is left intact');
  });

  test('a containment refusal carrying a terminal escape is printed sanitized', async () => {
    const target = path.join(vault, 'b.md');
    // The refusal names the path it resolved. Injecting that resolution puts a
    // terminal escape in the message without needing a filename Windows forbids,
    // and the refusal itself is the real one the guard produces.
    const canonicalTarget = fs.realpathSync(target);
    const escaped = path.join(tmpDir, 'outside', '\u001b[2Jb.md');
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.realpathSync;
    const patched = ((filePath: unknown, ...rest: unknown[]): unknown => {
      if (filePath === target || filePath === canonicalTarget) return escaped;
      return (original as unknown as (...args: unknown[]) => unknown).apply(fs, [filePath, ...rest]);
    }) as unknown as typeof fs.realpathSync;
    patched.native = original.native;
    holder.realpathSync = patched;
    let output: string;
    try {
      output = await reviewRefusal('T-b');
    } finally {
      holder.realpathSync = original;
    }

    assert.strictEqual(process.exitCode, 3, output);
    assert.match(output, /refusing to write outside the vault/);
    assert.ok(!output.includes('\u001b'), 'a terminal escape must never reach the output');
  });

  // A note removed between the metadata pass and the body read returns `undefined`
  // from `loadSelectedTopic`, and `review` must refuse as a conflict rather than
  // destructure it — the write side of the same two-pass window the identity guards
  // cover. Removal without relinking is what reaches this branch.
  test('review refuses a selected note removed after resolution at exit 4 and writes nothing', async () => {
    const target = path.join(vault, 'b.md');
    const sibling = path.join(vault, 'c.md');
    const siblingBefore = fs.readFileSync(sibling, 'utf8');

    // `loader.ts:505-513` swallows a throw out of the seam's `closeSync` silently:
    // the mutation landing is a precondition to prove, not an assumption to make.
    let seamFired = false;
    const restore = editAfterMetadataRead(target, () => {
      fs.unlinkSync(target);
      seamFired = true;
    });
    let output: string;
    try {
      output = await reviewRefusal('T-b');
    } finally {
      restore();
    }

    assert.ok(seamFired, 'precondition: the metadata pass must have opened and closed the note');
    assert.ok(!fs.existsSync(target), 'precondition: the note really was removed between the passes');

    assert.strictEqual(process.exitCode, 4, output);
    assert.match(output, /b\.md/, 'the refusal must name the note it could not read');
    // R6 landed: the cause clause states only what the boundary knows, because
    // `undefined` collapses removal, a non-note replacement, over-cap growth and
    // a stripped `palee_id` into one sentinel.
    assert.match(
      output,
      /could not be re-read after selection/,
      `unrecognised refusal wording: ${output.split('\n').filter((l) => /Error/.test(l)).join(' / ')}`
    );
    assert.doesNotMatch(output, /Security error/, 'this is not the containment branch');
    assert.doesNotMatch(output, /since the metadata pass/, 'this is not the destination-moved branch');
    assert.doesNotMatch(output, /Review recorded/, 'a refused review records nothing');
    assert.ok(!fs.existsSync(path.join(vault, 'b.md')), 'no note was recreated by the refused write');
    assert.strictEqual(fs.readFileSync(sibling, 'utf8'), siblingBefore, 'the sibling note is untouched');
  });
});
