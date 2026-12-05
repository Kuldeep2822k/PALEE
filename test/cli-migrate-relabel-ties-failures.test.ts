import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from '../src/storage/frontmatter';
import migrateCommand from '../src/cli/migrate';
import {
  freshVault,
  frontmatterOf,
  tiedPair,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
  withCapturedOutput,
} from './migrate-relabel-ties-helpers';

/**
 * Write-path failures and races: a note deleted before its write, an ENOENT
 * while it still exists, a locked note, a note that vanishes before the schema
 * pass, a permission error, and a note that moves between scan and write.
 *
 * @remarks
 * Split from `test/cli-migrate-relabel-ties.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/migrate-relabel-ties-helpers.ts`.
 */

describe('CLI Migrate stored tie labels (PAL-205 #237)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-relabel-ties-failures-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('a note deleted before its write is reported as gone, not as a failed write', async () => {
    // ENOENT here was counted as a write error, so the command closed with
    // "1 relabel write(s) failed. The notes remain gated." under exit `5` — a
    // direction to repair a note that no longer exists, about a vault in which
    // nothing is gated any more. The saved exit code makes the run look like a
    // crash rather than a note that moved on.
    const { vaultDir, configDir } = freshVault(tiedPair);
    const notePath = path.join(vaultDir, 'm', '02-b.md');
    const originalRead = fs.readFileSync;
    const savedConfigDir = process.env.PALEE_CONFIG_DIR;
    const savedExitCode = process.exitCode;
    let noteReads = 0;
    try {
      process.env.PALEE_CONFIG_DIR = configDir;
      (fs as unknown as { readFileSync: unknown }).readFileSync = ((
        target: fs.PathLike | number,
        options?: unknown
      ) => {
        // Read #1 is the scan's, read #2 is the write loop's re-read: removing the
        // note between them is exactly the race the pass has to survive, and the
        // file really is gone by the time the pass asks.
        if (target === notePath && ++noteReads === 2) {
          fs.rmSync(notePath, { force: true });
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${notePath}'`), {
            code: 'ENOENT',
          });
        }
        return Reflect.apply(originalRead, fs, [target, options]);
      }) as typeof fs.readFileSync;

      const output = await withCapturedOutput(async () => {
        await migrateCommand({ relabelTies: true });
      });

      assert.match(output, /02-b\.md: the note no longer exists/, 'the note is named, not lumped in');
      assert.match(output, /\(1 no longer exist: nothing to relabel\)/, 'and the summary counts it apart');
      assert.match(output, /Relabelled 0 of 1 notes/, 'the pass still reports what it did');
      assert.notStrictEqual(process.exitCode, 5, 'a note that is gone is not a crashed migration');
      assert.notStrictEqual(process.exitCode, 4, 'and it is not a conflict to re-run either');
    } finally {
      (fs as unknown as { readFileSync: unknown }).readFileSync = originalRead;
      process.exitCode = savedExitCode;
      if (savedConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
      else process.env.PALEE_CONFIG_DIR = savedConfigDir;
    }
    assert.match(
      fs.readFileSync(path.join(vaultDir, 'm', '02-a.md'), 'utf8'),
      /depends_on_source: numbered/,
      'the surviving note is left alone: only the vanished one was a candidate'
    );
  });

  test('an ENOENT from the write is still a write error when the note exists', async () => {
    // The vanished classification keys on the note being gone, not on the error
    // code: a parent directory removed under `atomicWrite`, or a temp-file race in
    // its rename, raises ENOENT while the note sits there untouched — and a note
    // that exists still has its relabel to do. Calling that "nothing to relabel"
    // and exiting 0 tells the learner their vault is settled when it is not.
    const { vaultDir, configDir } = freshVault(tiedPair);
    const notePath = path.join(vaultDir, 'm', '02-b.md');
    const originalRename = fs.renameSync;
    const savedConfigDir = process.env.PALEE_CONFIG_DIR;
    const savedExitCode = process.exitCode;
    try {
      process.env.PALEE_CONFIG_DIR = configDir;
      (fs as unknown as { renameSync: unknown }).renameSync = ((from: string, to: string) => {
        if (to === notePath) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}'`), {
            code: 'ENOENT',
          });
        }
        return originalRename(from, to);
      }) as typeof fs.renameSync;

      const output = await withCapturedOutput(async () => {
        await migrateCommand({ relabelTies: true });
      });

      assert.match(output, /\(1 write error\(s\)\)/, 'the note that still exists is a failed write');
      assert.doesNotMatch(output, /no longer exist/, 'and it is not reported as gone');
      assert.strictEqual(process.exitCode, 5, 'a real write failure still fails the run');
    } finally {
      (fs as unknown as { renameSync: unknown }).renameSync = originalRename;
      process.exitCode = savedExitCode;
      if (savedConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
      else process.env.PALEE_CONFIG_DIR = savedConfigDir;
    }
  });

  test('a locked note is counted in the summary, not only on stderr', async () => {
    // The conflict set `hadConflict` and nothing else, so stdout read "Relabelled
    // 1 of 2 notes" with no hint that a note had been refused, and the reason
    // lived only on stderr — where a caller diffing the summary would never look.
    const { vaultDir, configDir } = freshVault(tiedPair);
    const notePath = path.join(vaultDir, 'm', '02-b.md');
    const originalRename = fs.renameSync;
    const savedConfigDir = process.env.PALEE_CONFIG_DIR;
    const savedExitCode = process.exitCode;
    try {
      process.env.PALEE_CONFIG_DIR = configDir;
      (fs as unknown as { renameSync: unknown }).renameSync = ((from: string, to: string) => {
        if (to === notePath) {
          throw Object.assign(new Error('Lock conflict: held by another process'), {
            code: 'ECONFLICT',
          });
        }
        return originalRename(from, to);
      }) as typeof fs.renameSync;

      const output = await withCapturedOutput(async () => {
        await migrateCommand({ relabelTies: true });
      });

      assert.match(output, /\(1 locked: re-run to retry\)/, 'the summary has to say a note was refused');
      assert.match(output, /OCC conflict or active lock detected/, 'and point at the retry');
      assert.strictEqual(process.exitCode, 4, 'the conflict exit code is unchanged');
      assert.strictEqual(
        parseFrontmatter(fs.readFileSync(notePath, 'utf8')).frontmatter?.depends_on_source,
        'numbered',
        'the refused note keeps its label'
      );
    } finally {
      (fs as unknown as { renameSync: unknown }).renameSync = originalRename;
      process.exitCode = savedExitCode;
      if (savedConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
      else process.env.PALEE_CONFIG_DIR = savedConfigDir;
    }
  });

  test('a note that vanishes mid-relabel is not then migrated by the schema pass', async () => {
    // Both passes read the one pre-relabel scan, so a note the relabel pass proved
    // gone is still in it. Under `--fix` the schema pass then reads that path, and
    // a note that is simply missing was reported as a migration failure with exit
    // `5` — a repair instruction for a file the vault already lost.
    const schemalessPair = {
      'm/02-a.md': ['---', 'palee_id: T-a', 'title: A', 'depends_on: []', 'topic_mastery: 0', '---', '', '# A', ''].join('\n'),
      'm/02-b.md': ['---', 'palee_id: T-b', 'title: B', 'depends_on: [T-a]', 'depends_on_source: numbered', 'topic_mastery: 0', '---', '', '# B', ''].join('\n'),
    };
    const { vaultDir, configDir } = freshVault(schemalessPair);
    const notePath = path.join(vaultDir, 'm', '02-b.md');
    const originalRead = fs.readFileSync;
    const savedConfigDir = process.env.PALEE_CONFIG_DIR;
    const savedExitCode = process.exitCode;
    let noteReads = 0;
    try {
      process.env.PALEE_CONFIG_DIR = configDir;
      (fs as unknown as { readFileSync: unknown }).readFileSync = ((
        target: fs.PathLike | number,
        options?: unknown
      ) => {
        if (target === notePath && ++noteReads === 2) {
          fs.rmSync(notePath, { force: true });
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${notePath}'`), {
            code: 'ENOENT',
          });
        }
        return Reflect.apply(originalRead, fs, [target, options]);
      }) as typeof fs.readFileSync;

      const output = await withCapturedOutput(async () => {
        await migrateCommand({ relabelTies: true, fix: true });
      });

      assert.match(output, /02-b\.md: the note no longer exists/, 'the relabel pass names it once');
      assert.doesNotMatch(output, /Failed to migrate .*02-b\.md/, 'the schema pass never reaches for it');
      assert.match(output, /Migrating 1 schema-less notes/, 'only the surviving note is migrated');
      assert.notStrictEqual(process.exitCode, 5, 'a deleted note is not a failed migration');
    } finally {
      (fs as unknown as { readFileSync: unknown }).readFileSync = originalRead;
      process.exitCode = savedExitCode;
      if (savedConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
      else process.env.PALEE_CONFIG_DIR = savedConfigDir;
    }
    assert.match(fs.readFileSync(path.join(vaultDir, 'm', '02-a.md'), 'utf8'), /palee_schema: 1/);
  });

  test('a write error fails the command instead of reporting success', async () => {
    // A permission or disk failure has to be visible to a caller: exiting 0 with
    // the note still gated is how an incomplete migration reads as a done one.
    const { vaultDir, configDir } = freshVault(tiedPair);
    const notePath = path.join(vaultDir, 'm', '02-b.md');
    const originalRename = fs.renameSync;
    const savedConfigDir = process.env.PALEE_CONFIG_DIR;
    const savedExitCode = process.exitCode;
    try {
      process.env.PALEE_CONFIG_DIR = configDir;
      (fs as unknown as { renameSync: unknown }).renameSync = ((
        from: string,
        to: string
      ) => {
        if (to === notePath) {
          const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return originalRename(from, to);
      }) as typeof fs.renameSync;

      const output = await withCapturedOutput(async () => {
        await migrateCommand({ relabelTies: true });
      });
      assert.match(output, /Failed to relabel .*02-b\.md: EACCES: permission denied/,
        'the refused note and the OS error behind it are both named');
      assert.match(output, /\(1 write error\(s\)\)/, 'and the summary counts it as a write error');
      assert.match(output, /1 relabel write\(s\) failed\. The notes remain gated\./,
        'and the caller is told the gate is still in place');
      assert.strictEqual(process.exitCode, 5, 'a non-conflict write failure must not exit 0');
    } finally {
      (fs as unknown as { renameSync: unknown }).renameSync = originalRename;
      process.exitCode = savedExitCode;
      if (savedConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
      else process.env.PALEE_CONFIG_DIR = savedConfigDir;
    }
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbered',
      'the failed note stays exactly as it was');
  });

  test('a note that moves between the scan and its write is refused and reported', async () => {
    // The pass decides from one scan and writes from it, so the bytes on disk at the
    // moment of promotion are a second opinion. This is the seam no CLI run can reach:
    // the loader reads the note once (`src/storage/loader.ts:229`), the write loop
    // re-reads it (`reportStoredTies`), and `atomicWrite` reads it a third time for its
    // own OCC check — so the second read is the gap between the decision and the write.
    // Tamper that read and the note must not be relabelled from bytes nothing judged.
    //
    // Removing the fingerprint re-check makes this fail two ways: the loop proceeds,
    // `atomicWrite`'s OCC check still matches (the disk is pristine), and the tampered
    // label lands on the note while the command exits 0.
    const { vaultDir, configDir } = freshVault(tiedPair);
    const notePath = path.join(vaultDir, 'm', '02-b.md');
    const originalRead = fs.readFileSync;
    const savedConfigDir = process.env.PALEE_CONFIG_DIR;
    const savedExitCode = process.exitCode;
    let noteReads = 0;
    let tampered = false;
    try {
      process.env.PALEE_CONFIG_DIR = configDir;
      (fs as unknown as { readFileSync: unknown }).readFileSync = ((
        target: fs.PathLike | number,
        options?: unknown
      ) => {
        const out = Reflect.apply(originalRead, fs, [target, options]) as string | Buffer;
        if (target === notePath && typeof out === 'string') {
          noteReads++;
          if (noteReads === 2 && out.includes('depends_on_source: numbered')) {
            tampered = true;
            return out.replace('depends_on_source: numbered', 'depends_on_source: tie');
          }
        }
        return out;
      }) as typeof fs.readFileSync;

      const output = await withCapturedOutput(async () => {
        await migrateCommand({ relabelTies: true });
      });
      assert.strictEqual(tampered, true, 'the write loop must have re-read the note');
      assert.match(output, /Skipped .*02-b\.md: .*02-a\.md or the note itself changed while the pass was running/,
        'the refusal names both the note and the predecessor that moved');
      assert.match(output, /\(1 skipped: changed while writing\)/, 'and the summary counts it as skipped');
      assert.strictEqual(process.exitCode, 4, 'drift under the pass is a conflict, not a success');
    } finally {
      (fs as unknown as { readFileSync: unknown }).readFileSync = originalRead;
      process.exitCode = savedExitCode;
      if (savedConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
      else process.env.PALEE_CONFIG_DIR = savedConfigDir;
    }
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbered',
      'the note keeps the label the vault stored, not one derived from bytes nothing read');
  });
});
