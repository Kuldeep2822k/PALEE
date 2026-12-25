import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import { parseFrontmatter } from '../src/storage/frontmatter';
import {
  freshVault,
  dependsOn,
  adoptedNote,
  plannedEdges,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Scan reporting beyond the chain itself: --exclude and alphabetical-order
 * warnings, locale copies, TOC-ordered notes, and an enumeration too large to
 * open.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-reporting-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  // An already-adopted note is planner input, so the scan's filters have to
  // gate it as well. Running the filters only on the notes to be written let
  // `--exclude` drop a note that the next lesson then depended on — persisting
  // an edge to the exact file the user asked to leave alone.
  test('--exclude keeps an already-adopted note out of the chain plan', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-foundations/01-draft.md': adoptedNote('Draft', 'T-draft-1'),
      'MODULES/01-foundations/02-next.md': '# Next\n',
    });

    const dry = runCLI(
      ['adopt', 'MODULES', '--auto-chain', '--exclude', '*draft*', '--dry-run'],
      configDir
    );
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.deepStrictEqual(
      plannedEdges(dry.stdout),
      [{ path: 'MODULES/01-foundations/02-next.md', dependsOn: null }],
      'the excluded adopted note must be stepped over, not used as a predecessor'
    );

    const commit = runCLI(
      ['adopt', 'MODULES', '--auto-chain', '--exclude', '*draft*', '-y'],
      configDir
    );
    assert.strictEqual(commit.status, 0, commit.stdout + commit.stderr);
    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-foundations/02-next.md'), []);
  });

  test('the alphabetical-order warning counts the notes it describes', () => {
    // A fully numbered curriculum that happens to carry a module README: the
    // README has no number in its name, but its position is fixed by rule, so
    // nothing here was ordered by alphabetical accident. The old message called
    // this "0 of 3 planned notes are not numbered lessons".
    const numbered = freshVault({
      'MODULES/01-foundations/README.md': '# Overview\n',
      'MODULES/01-foundations/01-a.md': '# A\n',
      'MODULES/01-foundations/02-b.md': '# B\n',
    });
    const clean = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run'], numbered.configDir);
    assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
    assert.doesNotMatch(clean.stdout, /alphabetical order/);

    // Ad-hoc unnumbered siblings really do order by name, and the warning has to
    // name them — that is the stop sign telling the learner to use `--exclude`.
    const adhoc = freshVault({
      'MODULES/01-foundations/01-a.md': '# A\n',
      'MODULES/01-foundations/for-teachers.md': '# For Teachers\n',
      'MODULES/01-foundations/how-to-run.md': '# How To Run\n',
    });
    const warn = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run'], adhoc.configDir);
    assert.strictEqual(warn.status, 0, warn.stdout + warn.stderr);
    assert.match(
      warn.stdout,
      /Warning: 2 of 3 planned notes have no number or phase in their name and chain in alphabetical order\./
    );
    assert.match(warn.stdout, /e\.g\. MODULES\/01-foundations\/for-teachers\.md/);
    assert.ok(
      !/e\.g\. MODULES\/01-foundations\/01-a\.md/.test(warn.stdout),
      'a numbered lesson must not be offered as an example of an unnumbered one'
    );
  });

  // INV-46: a locale-suffixed repo-meta name is a translation copy, so it
  // leaves the plan entirely rather than being adopted as a leaf.
  test('a locale-suffixed repo-meta copy is reported and never adopted', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/README.md': '# Overview\n',
      'MODULES/README.ko-KR.md': '# 개요\n',
      'MODULES/01-a.md': '# A\n',
    });
    const run = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Skipped \(translations\): 1 notes/);
    const { frontmatter } = parseFrontmatter(
      fs.readFileSync(path.join(vaultDir, 'MODULES', 'README.ko-KR.md'), 'utf8')
    );
    assert.ok(!frontmatter?.palee_id, 'a translation copy must not gain PALEE frontmatter');
    assert.ok(
      parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MODULES', 'README.md'), 'utf8'))
        .frontmatter?.palee_id,
      'the English README is still adopted'
    );
  });

  // The README says zeta, alpha, middle — not alphabetical order. Before the
  // composition fix the same screen warned that they "chain in alphabetical
  // order" and hinted at `--exclude`, contradicting the edge list it printed
  // three lines later.
  test('TOC-ordered notes are never reported as alphabetical', () => {
    const { vaultDir, configDir } = freshVault({
      'README.md': '- [Zeta](guide/zeta.md)\n- [Alpha](guide/alpha.md)\n- [Middle](guide/middle.md)\n',
      'guide/zeta.md': '# Z\n',
      'guide/alpha.md': '# A\n',
      'guide/middle.md': '# M\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.doesNotMatch(dry.stdout, /alphabetical order/);
    assert.doesNotMatch(dry.stdout, /⚠ Warning/);
    assert.match(dry.stdout, /Auto-chain:.*0 numbered, 2 toc\)/);
    assert.deepStrictEqual(
      plannedEdges(dry.stdout),
      [
        { path: 'README.md', dependsOn: null },
        { path: 'guide/zeta.md', dependsOn: null },
        { path: 'guide/alpha.md', dependsOn: 'guide/zeta.md' },
        { path: 'guide/middle.md', dependsOn: 'guide/alpha.md' },
      ],
      'the chain follows the README, not the filenames'
    );

    const commit = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stdout + commit.stderr);
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/alpha.md').length, 1);
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/zeta.md'), [], 'the enumerated head has no dep');
  });

  // Issue #263: the enumeration now declines a document too large to be
  // somebody's lesson list rather than spending minutes parsing it. A decline
  // the learner cannot see reads as "this vault holds no enumeration signal",
  // so it is reported on the same terms as every other counted skip.
  test('a README too large to enumerate is reported instead of silently ignored', () => {
    const { configDir } = freshVault({
      'README.md': `- [Next](guide/next.md)\n- [Intro](guide/intro.md)\n${'x'.repeat(512 * 1024)}`,
      'guide/intro.md': '# I\n',
      'guide/next.md': '# N\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /too large to enumerate/);
    assert.match(dry.stdout, /e\.g\. README\.md/);
    // The listing order the file states is `next` before `intro`, the reverse of
    // its collation: an edge between them could only have been read from the
    // document, and the declined document was never opened.
    assert.deepStrictEqual(
      plannedEdges(dry.stdout).filter((e) => e.dependsOn !== null),
      [],
      'no edge is authored out of a document the tier never read'
    );
  });

  test('a genuinely unnumbered sibling still warns alongside a TOC chain', () => {
    const { configDir } = freshVault({
      'README.md': '- [Zeta](guide/zeta.md)\n- [Alpha](guide/alpha.md)\n',
      'guide/zeta.md': '# Z\n',
      'guide/alpha.md': '# A\n',
      'notes/loose.md': '# L\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Warning: 1 of 4 planned notes have no number or phase/);
    assert.match(dry.stdout, /e\.g\. notes\/loose\.md/);
    assert.ok(
      !/e\.g\. guide\//.test(dry.stdout),
      'the two enumerated notes must not be offered as alphabetical examples'
    );
  });
});
