import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runCLI } from './harness';
import { readBoundNote } from '../src/cli/roadmap';

/**
 * `palee roadmap --from` reads a topic path that already exists as a note, and
 * it is routinely pointed at cloned study repositories. Until the write path
 * checked the final component, a repository that shipped `linked.md` as a
 * symlink to a file outside the vault had that file read as the note's existing
 * content and then replaced: outside content absorbed into the vault, link
 * destroyed.
 */
describe('roadmap import refuses a symlinked note path', () => {
  const NL = String.fromCharCode(10);
  let tempDir: string;
  let vaultDir: string;
  let outsideDir: string;
  let origConfigDir: string | undefined;

  before(() => {
    origConfigDir = process.env.PALEE_CONFIG_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-symlink-vault-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-symlink-outside-'));
    vaultDir = path.join(tempDir, 'vault');
    fs.mkdirSync(vaultDir);
    process.env.PALEE_CONFIG_DIR = tempDir;
    fs.writeFileSync(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ vaultPath: vaultDir }, null, 2),
      'utf8'
    );
  });

  after(() => {
    if (origConfigDir !== undefined) {
      process.env.PALEE_CONFIG_DIR = origConfigDir;
    } else {
      delete process.env.PALEE_CONFIG_DIR;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  /** Writes a roadmap YAML importing `path` as a single topic. */
  function roadmapWith(pathValue: string): string {
    const file = path.join(tempDir, `roadmap-${Math.random().toString(36).slice(2)}.yaml`);
    fs.writeFileSync(
      file,
      ['topics:', '  - id: T-link', '    title: Linked', `    path: ${pathValue}`, ''].join(NL)
    );
    return file;
  }

  test('a symlinked target is not imported, and the outside file survives', (t) => {
    const canary = ['---', 'title: Outside', '---', '', '# OUTSIDE-CANARY-DO-NOT-TOUCH', ''].join(NL);
    const outsideFile = path.join(outsideDir, 'canary.md');
    fs.writeFileSync(outsideFile, canary);

    const linkPath = path.join(vaultDir, 'linked.md');
    try {
      fs.symlinkSync(outsideFile, linkPath);
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    const result = runCLI(['roadmap', '--from', roadmapWith('linked.md'), '--yes']);

    // Pre-fix this reported `Created: 1` and rewrote the outside file into the
    // vault, so the import had to fail for the guard to be observable.
    assert.notStrictEqual(result.status, 0, 'a symlinked note path must not import successfully');
    assert.match(result.stdout + result.stderr, /not a regular file/, 'the skip must be reported');
    assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), canary, 'the outside file must not be rewritten');
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), 'the symlink itself must not be replaced');
  });

  // A dangling link is the harder case: `existsSync` follows it and reports
  // false, so an existence test built on that call never runs the guard and the
  // atomic write silently renames over the directory entry, replacing the link.
  test('a dangling symlinked target is not imported and survives as a link', (t) => {
    const linkPath = path.join(vaultDir, 'dangling.md');
    try {
      fs.symlinkSync(path.join(outsideDir, 'never-created.md'), linkPath);
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    const result = runCLI(['roadmap', '--from', roadmapWith('dangling.md'), '--yes']);

    assert.notStrictEqual(result.status, 0, 'a dangling symlink must not import successfully');
    assert.match(result.stdout + result.stderr, /not a regular file/, 'the skip must be reported');
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), 'the dangling link must not be replaced');
  });

  // An ordinary existing note must still be updated, not skipped: the guard is
  // about symlinks and escapes, not about refusing the normal path.
  test('an existing regular note is updated rather than skipped', () => {
    const notePath = path.join(vaultDir, 'known.md');
    const body = ['---', 'title: Known', '---', '', 'Original learner text.', ''].join(NL);
    fs.writeFileSync(notePath, body);

    const result = runCLI(['roadmap', '--from', roadmapWith('known.md'), '--yes']);

    assert.strictEqual(result.status, 0, `stdout: ${result.stdout} stderr: ${result.stderr}`);
    assert.doesNotMatch(result.stdout + result.stderr, /not a regular file/, 'the guard must not fire');
    const written = fs.readFileSync(notePath, 'utf8');
    assert.ok(written.includes('Original learner text.'), 'the body must be preserved');
    assert.match(written, /palee_id:/, 'the note must actually be adopted');
  });

  test('a new note inside the vault is still created', () => {
    const result = runCLI(['roadmap', '--from', roadmapWith('plain.md'), '--yes']);
    assert.strictEqual(result.status, 0, `stdout: ${result.stdout} stderr: ${result.stderr}`);
    assert.ok(fs.existsSync(path.join(vaultDir, 'plain.md')), 'the ordinary path must still import');
  });
});

/**
 * The guards above are `lstat`-and-resolve, and neither binds anything: they
 * report what stood at the path at one instant. These pin the read to the file
 * that instant described — the part of the window that closes portably, since
 * `fs.constants.O_NOFOLLOW` is undefined on win32 and a no-follow open is not
 * available to do it another way.
 */
describe('the bound read refuses a path that changed after validation', () => {
  const NL = String.fromCharCode(10);
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-bound-read-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('the file that was validated reads whole', () => {
    const note = path.join(tempDir, 'steady.md');
    const body = ['# Steady', '', 'learner text', ''].join(NL);
    fs.writeFileSync(note, body);
    assert.strictEqual(readBoundNote(note, fs.lstatSync(note)), body);
  });

  test('a symlink planted after validation is refused by name', (t) => {
    const note = path.join(tempDir, 'swap.md');
    const outside = path.join(tempDir, 'outside-secret.md');
    fs.writeFileSync(note, '# the note that was validated\n');
    fs.writeFileSync(outside, '# OUTSIDE-CONTENT-DO-NOT-IMPORT\n');
    const validated = fs.lstatSync(note);

    try {
      fs.unlinkSync(note);
      fs.symlinkSync(outside, note);
    } catch {
      t.skip('file symlink creation is not permitted on this platform');
      return;
    }

    assert.throws(
      () => readBoundNote(note, validated),
      /swap\.md changed between validation and read/,
      'the swap must be reported as a refusal, not read through'
    );
  });

  // #655 — `opened.size` is a snapshot: a note that grows after the fstat was
  // read whole by `readFileSync(fd, 'utf8')`, so the cap bounded nothing. The
  // read must stop one byte past the ceiling and refuse before decoding.
  test('a note that grows past the cap after fstat is refused, not read whole (#655)', () => {
    const note = path.join(tempDir, 'grew.md');
    const cap = 512 * 1024;
    fs.writeFileSync(note, Buffer.alloc(cap + 64, 'a'));
    const validated = fs.lstatSync(note);
    const originalFstat = fs.fstatSync;
    (fs as any).fstatSync = (...args: unknown[]) => {
      const real = (originalFstat as (...a: unknown[]) => fs.Stats).apply(fs, args);
      return Object.assign(Object.create(Object.getPrototypeOf(real)) as fs.Stats, real, { size: 64 });
    };
    try {
      assert.throws(
        () => readBoundNote(note, validated),
        /Oversized source|read cap/,
        'the read must refuse instead of loading a file past the cap'
      );
    } finally {
      (fs as any).fstatSync = originalFstat;
    }
  });

  test('the exact note cap stays valid and one byte more is refused (#655)', () => {
    const exact = path.join(tempDir, 'exact.md');
    const capped = path.join(tempDir, 'capped.md');
    const cap = 512 * 1024;
    fs.writeFileSync(exact, Buffer.alloc(cap, 'a'));
    fs.writeFileSync(capped, Buffer.alloc(cap + 1, 'a'));

    const exactContent = readBoundNote(exact, fs.lstatSync(exact));
    assert.strictEqual(exactContent.length, cap, 'a note of exactly the cap is accepted');
    assert.throws(
      () => readBoundNote(capped, fs.lstatSync(capped)),
      /Oversized source|read cap/,
      'one byte past the cap is refused'
    );
  });
});
