/**
 * Round-5 certified-read tests (PAL-678, S1/S2/S3).
 *
 * Properties pinned here, one test each:
 *   S1  the selected-note read is bound to the file the containment assertion certified, not to
 *       the name it certified; the caller's spelling survives; absence stays a sentinel; the
 *       injected-bytes route still applies the type and size gate; an `ino: 0` volume is a
 *       named, tested limitation; and the route touches no cache.
 *   S3  `ensureYamlRuntime` is a module-internal dependency probe, absent from both barrels,
 *       and it runs before `session start --interactive` can offer an irreversible discard.
 *
 * Every test names a behaviour, not an API. The seam is defined by S1 itself: the window
 * between its own `lstatSync` and its `openSync`, so the swap runs *before* the real
 * `openSync` is delegated to — not before `loadSelectedTopic` starts (a swap that early is
 * certified by the lstat and only the handler identity guard would catch it).
 */
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { loadSelectedTopic } from '../src/storage/loader';
import { assessCommand } from '../src/cli/assess';
import { reviewCommand } from '../src/cli/review';
import { FileCache } from '../src/storage/cache';
import { MAX_NOTE_SOURCE_BYTES } from '../src/storage/source-cap';
import { writeDraftCheckpoint } from '../src/storage/memory';
import { CLI_SPAWN_TIMEOUT_MS } from './cli-spawn-env';

/** Reads a file without any of the machinery under test. */
const raw = (p: string): string => fs.readFileSync(p, 'utf8');

/** A topic note with the given id and title. */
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

/**
 * Swaps something in at the seam, before the Nth `openSync` of `target` is delegated.
 *
 * @param target - Path whose open carries the swap
 * @param ordinal - Which open of that path fires the edit (1 = the certified read itself)
 * @param edit - Mutation applied to the filesystem, run before the real open happens
 * @returns `restore` to unpatch, plus counters proving the seam actually fired
 *
 * @remarks
 * Patching `openSync` rather than the metadata-pass close is what makes these tests bind
 * the window S1 binds. Both path spellings are matched because a CLI canonicalises its
 * vault root while the fixture was created under the other one.
 */
function swapAtOpen(target: string, ordinal: number, edit: () => void): {
  restore: () => void; fired: () => boolean; opens: () => number;
} {
  const holder = fs as unknown as Record<string, unknown>;
  const originalOpen = fs.openSync;
  const canonical = fs.existsSync(target) ? fs.realpathSync(target) : target;
  let opens = 0;
  let fired = false;
  holder.openSync = ((filePath: unknown, ...rest: unknown[]): unknown => {
    const p = String(filePath);
    if ((p === target || p === canonical) && !fired && ++opens >= ordinal) {
      fired = true;
      edit();
    }
    return (originalOpen as unknown as (...a: unknown[]) => unknown).apply(fs, [filePath, ...rest]);
  }) as typeof fs.openSync;
  return {
    restore: () => { holder.openSync = originalOpen; },
    fired: () => fired,
    opens: () => opens,
  };
}

/**
 * Counts every `fs.readFileSync` call while `body` runs.
 *
 * @returns The callback result and how many whole-path or descriptor reads were issued
 */
function countReadFileSync<T>(target: string, body: () => T): { result: T; stringPath: number; anyCall: number } {
  const holder = fs as unknown as Record<string, unknown>;
  const original = fs.readFileSync;
  let stringPath = 0;
  let anyCall = 0;
  holder.readFileSync = ((src: unknown, ...rest: unknown[]): unknown => {
    anyCall += 1;
    if (typeof src === 'string' && src === target) stringPath += 1;
    return (original as unknown as (...a: unknown[]) => unknown).apply(fs, [src, ...rest]);
  }) as typeof fs.readFileSync;
  try {
    return { result: body(), stringPath, anyCall };
  } finally {
    holder.readFileSync = original;
  }
}

/** Whether a file symlink can be created inside `dir`; false where the platform forbids it. */
function canCreateFileLink(dir: string): boolean {
  const t = path.join(dir, 'probe-target.md');
  const l = path.join(dir, 'probe-link.md');
  fs.writeFileSync(t, '');
  try {
    fs.symlinkSync(t, l);
    return true;
  } catch {
    return false;
  } finally {
    for (const p of [l, t]) {
      try { fs.unlinkSync(p); } catch { /* never created */ }
    }
  }
}

describe('the certified read is bound to the file, not the name (S1)', () => {
  let vault = '';
  let outside = '';
  let notePath = '';

  beforeEach(() => {
    vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cert-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cert-out-')));
    notePath = path.join(vault, 'topic.md');
    fs.writeFileSync(notePath, note('T-cert', 'Certified'), 'utf8');
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  test('a successful read keeps the caller\'s spelling and takes its bytes from the descriptor', () => {
    // No string-path read of the note may happen at all: the read is bound to the
    // descriptor opened on the certified path. An implementation that re-resolved
    // the path would hit this throw instead of reading the fd.
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.readFileSync;
    holder.readFileSync = ((src: unknown, ...rest: unknown[]): unknown => {
      if (typeof src === 'string' && (src === notePath || src === fs.realpathSync(notePath))) {
        throw new Error('the certified read must not re-resolve the path at read time');
      }
      return (original as unknown as (...a: unknown[]) => unknown).apply(fs, [src, ...rest]);
    }) as typeof fs.readFileSync;
    try {
      const topic = loadSelectedTopic(vault, notePath);
      assert.ok(topic, 'the note loads');
      assert.strictEqual(topic.palee_id, 'T-cert', 'and the bytes came from disk');
      assert.strictEqual(topic.title, 'Certified');
      assert.strictEqual(topic.filePath, notePath, 'the caller\'s spelling is what the topic carries');
    } finally {
      holder.readFileSync = original;
    }
  });

  test('a note reached through a parent link keeps that spelling in filePath (t)', (t) => {
    // The property the S1 comment claims: the `files` entry and the cache key stay
    // the caller's spelling, so `replaceAssessedNode` and `atomicWrite` see what
    // they saw before the binding existed. The link spelling is the only one that
    // can tell "caller's spelling" from "canonical path".
    const dir = path.dirname(vault);
    const link = path.join(dir, `link-${path.basename(vault)}`);
    try {
      fs.symlinkSync(vault, link, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }
    try {
      const linkedNote = path.join(link, 'topic.md');
      const topic = loadSelectedTopic(link, linkedNote);
      assert.ok(topic, 'an aliased vault still loads its note');
      assert.strictEqual(topic.filePath, linkedNote, 'the spelling through the link is preserved');
      assert.notStrictEqual(topic.filePath, notePath, 'and it is not silently canonicalised');
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  test('a regular file substituted in the lstat-to-open window is refused, and nothing is read', () => {
    const other = note('T-other', 'Other');
    const seam = swapAtOpen(notePath, 1, () => {
      // Allocate the replacement while the selected inode still exists, so
      // filesystems that eagerly reuse a just-unlinked inode cannot make this
      // substitution look identical to the certified file.
      const replacementPath = path.join(vault, 'replacement.tmp');
      fs.writeFileSync(replacementPath, other, 'utf8');
      fs.unlinkSync(notePath);
      fs.renameSync(replacementPath, notePath);
    });
    const observed = countReadFileSync(notePath, () => {
      try {
        return { threw: null as unknown, value: loadSelectedTopic(vault, notePath) };
      } catch (e: unknown) {
        return { threw: e as Error, value: undefined };
      }
    });
    try {
      assert.ok(seam.fired(), 'precondition: the certified open must have happened');
      const err = observed.result.threw as NodeJS.ErrnoException;
      assert.ok(
        err,
        `a substitution must throw, got the topic ${String(observed.result.value?.palee_id)}`
      );
      assert.strictEqual(err.code, 'ECONFLICT');
      assert.match(err.message, /could not be read from the certified path after selection/);
      assert.doesNotMatch(err.message, /Security error/, 'a replacement is not a security accusation');
      assert.ok(!/T-other/.test(err.message), 'the replacement identity must not be echoed');
      assert.strictEqual(observed.anyCall, 0, 'no read of any kind happens once the identity check fails');
    } finally {
      seam.restore();
    }
  });

  test('a symlink substituted in the same window is refused before any bytes are read (t)', (t) => {
    if (!canCreateFileLink(vault)) {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }
    const outsideNote = path.join(outside, 'secret.md');
    const sentinel = 'OUTSIDE-CANARY-9137';
    fs.writeFileSync(outsideNote, note('T-secret', `Secret ${sentinel}`), 'utf8');

    const seam = swapAtOpen(notePath, 1, () => {
      fs.unlinkSync(notePath);
      fs.symlinkSync(outsideNote, notePath);
    });
    const observed = countReadFileSync(notePath, () => {
      try {
        return { threw: null as unknown, value: loadSelectedTopic(vault, notePath) };
      } catch (e: unknown) {
        return { threw: e as Error, value: undefined };
      }
    });
    try {
      assert.ok(seam.fired(), 'precondition: the certified open must have happened');
      const err = observed.result.threw as NodeJS.ErrnoException;
      assert.ok(
        err,
        `the planted link must be refused, not followed, got the topic ${String(observed.result.value?.palee_id)}`
      );
      assert.strictEqual(err.code, 'ECONFLICT');
      assert.match(err.message, /could not be read from the certified path after selection/);
      assert.doesNotMatch(err.message, /Security error/);
      const message = `${err.message}`;
      assert.ok(!message.includes(sentinel), 'the outside document must not reach the terminal');
      assert.ok(!message.includes('T-secret'), 'the outside identity must not be echoed either');
      assert.strictEqual(observed.anyCall, 0, 'and nothing was read to find that out');
    } finally {
      seam.restore();
      if (fs.existsSync(notePath) && fs.lstatSync(notePath).isSymbolicLink()) fs.unlinkSync(notePath);
      fs.writeFileSync(notePath, note('T-cert', 'Certified'), 'utf8');
    }
  });

  test('absence at the seam is the undefined sentinel, not a throw (R5-RULING-1)', () => {
    const seam = swapAtOpen(notePath, 1, () => {
      fs.unlinkSync(notePath);
    });
    try {
      let threw: unknown = null;
      let value: unknown = 'unset';
      try {
        value = loadSelectedTopic(vault, notePath);
      } catch (e: unknown) {
        threw = e;
      }
      assert.ok(seam.fired(), 'precondition: the note was removed inside the certified window');
      assert.strictEqual(threw, null, `absence must not throw: ${String((threw as Error)?.message)}`);
      assert.strictEqual(value, undefined, 'absence is exactly the sentinel the handlers route to exit 4');
    } finally {
      seam.restore();
      if (!fs.existsSync(notePath)) fs.writeFileSync(notePath, note('T-cert', 'Certified'), 'utf8');
    }
  });

  test('the injected-snapshot route still applies the type and size gate', () => {
    // `loadTopics` normally declines these from its own stat, but bytes handed in
    // through `contents` never reach that gate — so the certified read has to
    // re-apply it, or a 512 KiB+ document or a directory becomes a parsed topic.
    // Both cases are asserted as "no topic and no crash", because either half of
    // the failure mode is a defect: returning the entry means the gate was bypassed,
    // throwing a non-conflict code means the refusal is mislabelled.
    const classify = (target: string): { id?: string; code?: string; message?: string } => {
      try {
        const r = loadSelectedTopic(vault, target);
        return { id: r === undefined ? 'undefined' : String(r.palee_id) };
      } catch (e: unknown) {
        return { code: String((e as NodeJS.ErrnoException).code), message: String((e as Error).message) };
      }
    };

    const oversized = path.join(vault, 'big.md');
    fs.writeFileSync(
      oversized,
      `---\npalee_schema: 1\npalee_id: T-big\ntitle: Big\n---\n${'x'.repeat(MAX_NOTE_SOURCE_BYTES + 1)}`,
      'utf8'
    );
    const sizeCase = classify(oversized);
    assert.strictEqual(
      sizeCase.code,
      'ECONFLICT',
      `an over-cap note must be refused as a replacement, not returned or mislabelled: ${JSON.stringify(sizeCase)}`
    );
    assert.doesNotMatch(String(sizeCase.message), /Security error/, 'size is not a security finding');

    const dirAtNotePath = path.join(vault, 'adir');
    fs.mkdirSync(dirAtNotePath);
    const dirCase = classify(dirAtNotePath);
    assert.strictEqual(
      dirCase.code,
      'ECONFLICT',
      `a directory at a note path must be refused, not returned or listed: ${JSON.stringify(dirCase)}`
    );
    assert.doesNotMatch(String(dirCase.message), /Security error/);
  });

  test('the certified read refuses a dot segment after a symlinked parent (t)', (t) => {
    const alias = path.join(vault, 'alias');
    const outsideTopic = path.join(outside, 'topic.md');
    fs.writeFileSync(outsideTopic, note('T-outside', 'Outside'), 'utf8');
    try {
      fs.symlinkSync(outside, alias, 'dir');
    } catch {
      t.skip('directory symlink creation is not permitted on this platform');
      return;
    }
    // The OS interprets alias/.. after following the link, while path.resolve
    // would collapse it lexically to vault/topic.md. The reader must refuse the
    // ambiguous spelling rather than return bytes for a different subject.
    const ambiguous = `${alias}${path.sep}..${path.sep}topic.md`;
    assert.notStrictEqual(ambiguous, path.resolve(ambiguous), 'precondition: the spelling is not normalized');
    assert.throws(
      () => loadSelectedTopic(vault, ambiguous),
      (error: NodeJS.ErrnoException) => error.code === 'ECONFLICT'
    );
  });

  test('an append after lstat cannot make the certified read exceed the byte cap', () => {
    const seam = swapAtOpen(notePath, 1, () => {
      const fd = fs.openSync(notePath, 'a');
      try { fs.writeSync(fd, 'x'.repeat(MAX_NOTE_SOURCE_BYTES)); } finally { fs.closeSync(fd); }
    });
    try {
      assert.throws(
        () => loadSelectedTopic(vault, notePath),
        (error: NodeJS.ErrnoException) => error.code === 'ECONFLICT'
      );
      assert.ok(seam.fired(), 'precondition: append happened after lstat and before open');
    } finally {
      seam.restore();
    }
  });

  test('a volume reporting ino 0 skips the identity binding and still reads (documented limitation)', () => {
    // FAT and some network shares report ino 0 for everything, so the comparison
    // discriminates nothing there. This test pins the limitation being *skipped*
    // rather than the read failing: a mismatched dev must not refuse on such a
    // volume. Remove the vacuous case from the condition and this goes RED.
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.lstatSync;
    const real = fs.statSync(notePath);
    holder.lstatSync = ((p: unknown, ...rest: unknown[]): unknown => {
      if (String(p) === notePath || String(p) === fs.realpathSync(notePath)) {
        return { isFile: () => true, size: BigInt(real.size), ino: 0n, dev: 987654n };
      }
      return (original as unknown as (...a: unknown[]) => unknown).apply(fs, [p, ...rest]);
    }) as typeof fs.lstatSync;
    try {
      const topic = loadSelectedTopic(vault, notePath);
      assert.ok(topic, 'an ino-0 volume still reads the note');
      assert.strictEqual(topic.palee_id, 'T-cert');
    } finally {
      holder.lstatSync = original;
    }
  });

  test('the snapshot route consults the topic cache neither for the read nor for a write (R5-RULING-2)', () => {
    const proto = FileCache.prototype as unknown as Record<string, unknown>;
    const originalGet = proto.get as (...a: unknown[]) => unknown;
    const originalSet = proto.set as (...a: unknown[]) => unknown;
    const touched: string[] = [];
    proto.get = function (this: unknown, p: unknown): unknown {
      touched.push(`get:${String(p)}`);
      return originalGet.apply(this, [p]);
    };
    proto.set = function (this: unknown, p: unknown, ...rest: unknown[]): unknown {
      touched.push(`set:${String(p)}`);
      return originalSet.apply(this, [p, ...rest]);
    };
    try {
      const topic = loadSelectedTopic(vault, notePath);
      assert.ok(topic, 'the read still succeeds under the spy');
      const forNote = touched.filter((e) => e.includes(notePath) || e.includes(fs.realpathSync(notePath)));
      assert.deepStrictEqual(forNote, [], `the selected path must not touch the cache: ${forNote.join(', ')}`);
    } finally {
      proto.get = originalGet;
      proto.set = originalSet;
    }
  });
});

describe('the yaml dependency probe is module-internal and pre-empts the irreversible action (S3)', () => {
  let root = '';
  let vault = '';
  let configDir = '';

  beforeEach(() => {
    root = path.join(__dirname, '..');
    vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-probe-vault-')));
    configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-probe-cfg-')));
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ vaultPath: vault }), 'utf8');
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('ensureYamlRuntime is exported by the module and by neither barrel', () => {
    const script = `
      const storage = require(${JSON.stringify(path.join(root, 'src', 'storage', 'index.ts'))});
      const pkg = require(${JSON.stringify(path.join(root, 'src', 'index.ts'))});
      const fm = require(${JSON.stringify(path.join(root, 'src', 'storage', 'frontmatter.ts'))});
      console.log(JSON.stringify({
        inStorageBarrel: 'ensureYamlRuntime' in storage,
        inPackage: 'ensureYamlRuntime' in pkg,
        moduleType: typeof fm.ensureYamlRuntime,
      }));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS, cwd: root,
    });
    assert.strictEqual(run.status, 0, run.stderr);
    const seen = JSON.parse(run.stdout.trim()) as Record<string, unknown>;
    assert.strictEqual(seen.inStorageBarrel, false, 'the storage barrel must not re-export the probe');
    assert.strictEqual(seen.inPackage, false, 'the package surface must not re-export the probe');
    assert.strictEqual(seen.moduleType, 'function', 'the module itself does export it, for the one caller');
  });

  /** Spawns the real CLI with `require('yaml')` poisoned, and returns what the run did. */
  async function startWithBrokenYaml(): Promise<{ status: number | null; out: string; draftExists: boolean; draftBytes: string }> {
    fs.mkdirSync(path.join(vault, '.palee', 'sessions'), { recursive: true });
    const draftPath = await writeDraftCheckpoint(
      vault, 'DRAFT-S-probe1', { topic_id: 'unknown', started_at: new Date().toISOString() }, 'Recall notes'
    );
    const before = raw(draftPath);

    const poison = path.join(configDir, 'poison-yaml.cjs');
    fs.writeFileSync(poison, [
      "const Module = require('module');",
      "const load = Module._load;",
      "Module._load = function (request, parent, isMain) {",
      "  if (request === 'yaml') throw new Error('yaml is not installed');",
      "  return load.apply(this, arguments);",
      '};',
      ''
    ].join('\n'));

    const run = spawnSync(
      process.execPath,
      ['--require', poison, '--import', 'tsx', path.join(root, 'bin', 'palee.ts'), 'session', 'start', '--interactive'],
      {
        encoding: 'utf8',
        timeout: CLI_SPAWN_TIMEOUT_MS,
        cwd: root,
        env: { ...process.env, PALEE_CONFIG_DIR: configDir, PALEE_NO_UPDATE_CHECK: '1' },
        input: 'd\n',
      }
    );
    return {
      status: run.status,
      out: `${run.stdout || ''}${run.stderr || ''}`,
      draftExists: fs.existsSync(draftPath),
      draftBytes: fs.existsSync(draftPath) ? raw(draftPath) : before,
    };
  }

  test('a broken yaml install stops the interactive start before the discard menu, leaving the draft', async () => {
    const seen = await startWithBrokenYaml();
    console.log(`  [probe] status=${seen.status} listedDraft=/unconfirmed draft|Found 1 unconfirmed/.test? ${/Found 1 unconfirmed/.test(seen.out)} menu=${/\[R\]esume/.test(seen.out)} draft=${seen.draftExists}`);
    assert.match(seen.out, /Found 1 unconfirmed draft/, `control must reach just above the probe: ${seen.out.slice(0, 400)}`);
    assert.doesNotMatch(seen.out, /\[R\]esume/, 'the irreversible menu must never be offered');
    assert.doesNotMatch(seen.out, /\[D\]iscard/, 'nor its discard answer consumed');
    assert.strictEqual(seen.status, 5, `a missing declared dependency is the unexpected class: ${seen.out.slice(0, 300)}`);
    assert.ok(seen.draftExists, 'the draft survives the failed command');
  });
});

describe('both handlers refuse the substituted note as a certified-path conflict (S1 at CLI level)', () => {
  let configDir = '';
  let vault = '';
  let prereq = '';
  let sibling = '';
  let prevConfigDir: string | undefined;
  let prevExitCode: typeof process.exitCode;

  beforeEach(() => {
    configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cert-cli-')));
    vault = path.join(configDir, 'vault');
    fs.mkdirSync(vault, { recursive: true });
    prereq = path.join(vault, 'prereq.md');
    sibling = path.join(vault, 'gated.md');
    fs.writeFileSync(prereq, note('T-cert-cli', 'Certified Cli'), 'utf8');
    fs.writeFileSync(sibling, note('T-gated', 'Gated Lesson'), 'utf8');
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ vaultPath: vault }), 'utf8');
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    prevExitCode = process.exitCode;
    process.env.PALEE_CONFIG_DIR = configDir;
    process.exitCode = 0;
  });

  afterEach(() => {
    if (prevConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = prevConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    process.exitCode = prevExitCode;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  /** Captures stdout and stderr while `fn` runs. */
  async function captureOutput(fn: () => Promise<void>): Promise<string> {
    const chunks: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]): void => { chunks.push(a.map(String).join(' ')); };
    console.error = (...a: unknown[]): void => { chunks.push(a.map(String).join(' ')); };
    try {
      await fn();
    } finally {
      console.log = log;
      console.error = err;
    }
    return chunks.join('\n');
  }

  const replacement = note('T-swapped', 'Swapped Elsewhere');

  /**
   * Swaps the selected note for a different regular note at the certified open.
   *
   * @remarks
   * At CLI level the metadata pass opens the note first (`readFrontmatterSlice`),
   * so the binding's window is the **second** open. The swap is unlink-then-write,
   * never an in-place overwrite: overwriting keeps the inode and there would be
   * nothing for the binding to refuse.
   */
  async function runWithSwapAtSecondOpen(run: () => Promise<string>): Promise<{
    output: string; exit: typeof process.exitCode; opens: number; fired: boolean;
  }> {
    const seam = swapAtOpen(prereq, 2, () => {
      const replacementPath = path.join(vault, 'replacement.tmp');
      fs.writeFileSync(replacementPath, replacement, 'utf8');
      fs.unlinkSync(prereq);
      fs.renameSync(replacementPath, prereq);
    });
    try {
      const output = await run();
      return { output, exit: process.exitCode, opens: seam.opens(), fired: seam.fired() };
    } finally {
      seam.restore();
    }
  }

  test('assess refuses with the certified-path message, exits 4, and rewrites nothing', async () => {
    const siblingBefore = raw(sibling);
    const run = await runWithSwapAtSecondOpen(() =>
      captureOutput(() => assessCommand('Certified Cli', { debug: '0.5', dryRun: true }))
    );

    assert.ok(run.fired, `precondition: the seam must fire on the second open, opens=${run.opens}`);
    assert.ok(run.opens >= 2, `precondition: both passes opened the note, opens=${run.opens}`);
    assert.strictEqual(run.exit, 4, run.output);
    assert.match(run.output, /could not be read from the certified path after selection/);
    assert.doesNotMatch(run.output, /Security error/, 'a substitution is not a security accusation');
    assert.doesNotMatch(run.output, /T-swapped/, 'the replacement identity is never echoed');
    assert.doesNotMatch(run.output, /Assessment preview/, 'a refused preview reports nothing');
    // The bytes on disk are exactly what the seam planted: the refused command wrote
    // nothing, neither a pillar nor a timestamp, into the substituted note.
    assert.strictEqual(raw(prereq), replacement, 'the refused command wrote nothing to the note');
    assert.strictEqual(raw(sibling), siblingBefore, 'and no sibling was touched');
  });

  test('review refuses with the certified-path message, exits 4, and records nothing', async () => {
    const siblingBefore = raw(sibling);
    const run = await runWithSwapAtSecondOpen(() =>
      captureOutput(() => reviewCommand('Certified Cli', '5'))
    );

    assert.ok(run.fired, `precondition: the seam must fire on the second open, opens=${run.opens}`);
    assert.strictEqual(run.exit, 4, run.output);
    assert.match(run.output, /could not be read from the certified path after selection/);
    assert.doesNotMatch(run.output, /Security error/);
    assert.doesNotMatch(run.output, /T-swapped/, 'the replacement identity is never echoed');
    assert.doesNotMatch(run.output, /Review recorded/, 'a refused review records nothing');
    assert.strictEqual(raw(prereq), replacement, 'the refused command wrote no schedule fields');
    assert.strictEqual(raw(sibling), siblingBefore, 'and no sibling was touched');
  });
});
