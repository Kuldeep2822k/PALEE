import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import {
  freshVault,
  frontmatterOf,
  readyIds,
  tiedPair,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './migrate-relabel-ties-helpers';

/**
 * The #266 unlabeled v0.5.x population behind --include-unlabeled-ties,
 * kept as its own nested describe so the test paths stay identical.
 *
 * @remarks
 * Split from `test/cli-migrate-relabel-ties.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/migrate-relabel-ties-helpers.ts`.
 */

describe('CLI Migrate stored tie labels (PAL-205 #237)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-relabel-ties-unlabeled-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  /**
   * #266: the population `--help` promised but never reached.
   *
   * A note adopted by the shipped 0.5.2 auto-chain carries an edge and **no**
   * `depends_on_source` key at all, because that label did not exist yet, and an
   * absent label gates by design. `findStoredTies` asked only for the exact
   * `numbered` string, so `--relabel-ties` exited 0 in silence over exactly the
   * vaults it advertises. These run the unlabeled route behind its opt-in flag;
   * the shape of the frontmatter is what that build wrote (see the `v0.5.2`
   * auto-chain commit, whose `palee adopt --auto-chain` emits this field set).
   */
  describe('#266 the unlabeled v0.5.x population (--include-unlabeled-ties)', () => {
    /** The same note as {@link storedNote} with no label key — the 0.5.2 shape. */
    function unlabeledNote(id: string, title: string, deps: string[]): string {
      return [
        '---',
        `palee_id: ${id}`,
        'palee_schema: 1',
        `title: ${title}`,
        'difficulty: beginner',
        `depends_on: [${deps.join(', ')}]`,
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

    /** A tied pair as the 0.5.2 auto-chain left it: an edge, no label. */
    const unlabeledTiedPair = {
      'm/02-a.md': unlabeledNote('T-a', 'First of the pair', []),
      'm/02-b.md': unlabeledNote('T-b', 'Second of the pair', ['T-a']),
    };

    test('an unlabeled tie keeps gating without the opt-in', () => {
      // The default must not change: opening this route silently on upgrade would
      // rewrite user frontmatter nobody asked to touch, which is the defect class
      // this release already carries (#257/#258/#259).
      const { vaultDir, configDir } = freshVault(unlabeledTiedPair);
      const before = fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8');

      const result = runCLI(['migrate', '--relabel-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/,
        `the opt-in is the only route to an unlabeled note:\n${result.stdout}`);
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8'), before,
        'and the default pass writes nothing at all');
      assert.ok(!readyIds(configDir).includes('T-b'), 'so the note stays blocked');
    });

    test('--include-unlabeled-ties demotes the v0.5.x tie and unlocks the note', () => {
      const { vaultDir, configDir } = freshVault(unlabeledTiedPair);
      const storedBefore = frontmatterOf(vaultDir, 'm/02-b.md');
      assert.ok(!readyIds(configDir).includes('T-b'), 'the unlabeled edge must gate before');

      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Relabelled 1 of 1 notes/,
        `the route the --help promised must actually reach the note:\n${result.stdout}`);

      const fm = frontmatterOf(vaultDir, 'm/02-b.md');
      assert.strictEqual(fm?.depends_on_source, 'tie', 'the note gains the advisory label');
      assert.deepStrictEqual(fm?.depends_on, ['T-a'], 'depends_on is never changed');
      assert.ok(readyIds(configDir).includes('T-b'), 'and the note comes off the gated side');

      // Label-only: every key the 0.5.2 build wrote must come back unchanged.
      const onlyLabelAdded = Object.entries({ ...(fm as Record<string, unknown>) })
        .filter(([key]) => key !== 'depends_on_source')
        .sort(([a], [b]) => a.localeCompare(b));
      const storedRest = Object.entries({ ...(storedBefore as Record<string, unknown>) })
        .filter(([key]) => key !== 'depends_on_source')
        .sort(([a], [b]) => a.localeCompare(b));
      assert.deepStrictEqual(onlyLabelAdded, storedRest,
        'palee_id, schema, title, difficulty, depends_on, mastery and the SRS fields survive untouched');
    });

    test('the audit reports unlabeled candidates only when they are asked for', () => {
      const { vaultDir, configDir } = freshVault(unlabeledTiedPair);
      const before = fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8');

      const result = runCLI(['migrate', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Prerequisite labels:\s+1 note/,
        `the preview must name the unlabeled note:\n${result.stdout}`);
      assert.match(result.stdout, /m[\\/]02-b\.md → m\/02-a\.md/);
      assert.match(result.stdout, /no `depends_on_source` key/,
        `and must say which population it is describing:\n${result.stdout}`);
      assert.match(result.stdout, /palee migrate --relabel-ties --include-unlabeled-ties/,
        `and the tip must name both flags:\n${result.stdout}`);
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8'), before,
        'a preview run without --relabel-ties writes nothing');
    });

    test('a dry run previews every unlabeled candidate before anything is written', () => {
      // This path rewrites notes the CLI did not label, so the preview has to be
      // the whole blast radius — the same rule #239 established for `numbered`.
      const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
      const files: Record<string, string> = {
        'm/02-a.md': unlabeledNote('T-a', 'First of the chain', []),
      };
      let prev = 'T-a';
      for (const letter of ids.slice(1)) {
        const id = `T-${letter}`;
        files[`m/02-${letter}.md`] = unlabeledNote(id, `Note ${letter}`, [prev]);
        prev = id;
      }
      const { vaultDir, configDir } = freshVault(files);

      const dry = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties', '--dry-run'], configDir);
      assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
      assert.match(dry.stdout, /Dry run: would relabel 6 note/);
      assert.doesNotMatch(dry.stdout, /\.\.\. and/, 'a dry run must not truncate its preview');
      assert.doesNotMatch(dry.stdout, /Relabelled /, 'a dry run must not claim to have written');
      for (const letter of ids.slice(1)) {
        assert.match(dry.stdout, new RegExp(`02-${letter}\\.md`), `the dry run must name 02-${letter}.md`);
      }
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-g.md')?.depends_on_source, undefined,
        '--dry-run still writes nothing');
      assert.ok(!readyIds(configDir).includes('T-g'), 'and the note stays gated');
    });

    test('the stored `numbered` population still demotes beside the opt-in', () => {
      // Opting into the unlabeled route must not narrow the route that already
      // worked: one run, both populations, each judged by the same planner rule.
      const { vaultDir, configDir } = freshVault({
        ...tiedPair,
        'n/02-p.md': unlabeledNote('T-p', 'First of the unlabelled pair', []),
        'n/02-q.md': unlabeledNote('T-q', 'Second of the unlabelled pair', ['T-p']),
      });

      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Relabelled 2 of 2 notes/,
        `both populations are demoted in one pass:\n${result.stdout}`);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie');
      assert.strictEqual(frontmatterOf(vaultDir, 'n/02-q.md')?.depends_on_source, 'tie');
    });

    test('an unlabeled forward edge is refused', () => {
      // Nothing in the chain produces `02-a → 02-b`: the enumeration puts `02-a`
      // first, so this edge runs against it and only a person typed it.
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-a', 'First of the pair', ['T-b']),
        'm/02-b.md': unlabeledNote('T-b', 'Second of the pair', []),
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/,
        `a reversed edge is not the chain's:\n${result.stdout}`);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-a.md')?.depends_on_source, undefined,
        'and the note keeps no label');
      assert.ok(!readyIds(configDir).includes('T-a'), 'so it keeps gating');
    });

    test('an unlabeled edge into another directory is refused', () => {
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-ma', 'Note in the first directory', []),
        'n/02-b.md': unlabeledNote('T-nb', 'Note in the second directory', ['T-ma']),
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/);
      assert.strictEqual(frontmatterOf(vaultDir, 'n/02-b.md')?.depends_on_source, undefined);
      assert.ok(!readyIds(configDir).includes('T-nb'), 'and the cross-directory gate holds');
    });

    test('an unlabeled note with two prerequisites is refused', () => {
      // One label covers the whole list, and the chain wrote one edge per note, so
      // a second entry is a person's doing and demoting it would make their real
      // prerequisite advisory.
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-a', 'First sibling', []),
        'm/02-c.md': unlabeledNote('T-c', 'Third sibling', ['T-a', 'T-gone']),
        'm/02-d.md': unlabeledNote('T-d', 'Fourth sibling', ['T-c']),
      });
      fs.writeFileSync(path.join(vaultDir, 'm', '02-b.md'), unlabeledNote('T-b', 'Second sibling', ['T-a']));
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, undefined,
        'the two-edge list is not this pass to relabel');
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie',
        'while the neighbour edge still qualifies');
    });

    test('an unlabeled edge that steps over a surviving sibling is refused', () => {
      // #251's rule is the pass's own: the chain links neighbours, so `02-c → 02-a`
      // with `02-b` on disk was never written by the planner — whoever typed it
      // meant a two-deep gate.
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-a', 'First sibling', []),
        'm/02-b.md': unlabeledNote('T-b', 'Second sibling', ['T-a']),
        'm/02-c.md': unlabeledNote('T-c', 'Third sibling, skipping one', ['T-a']),
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie');
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, undefined,
        'the skipping edge is left exactly as the vault stored it');
      const ready = readyIds(configDir);
      assert.ok(ready.includes('T-b'), 'the demoted neighbour is offered');
      assert.ok(!ready.includes('T-c'), 'while the skipping note stays gated');
    });

    test('an unlabeled note carrying the legacy dependencies alias is refused', () => {
      // `normalizeDependencies` unions `dependencies` into `depends_on` at
      // src/storage/loader.ts:246, so a loaded one-entry list does not prove the
      // note states one edge: the alias is a person's or a pre-auto-chain build's
      // spelling, and the chain never wrote it. Indistinguishable means refused.
      const aliasBoth = ['---', 'palee_id: T-b', 'palee_schema: 1', 'title: Second',
        'difficulty: beginner', 'depends_on: [T-a]', 'dependencies: [T-a]', 'topic_mastery: 0',
        '---', '', '# Second', ''].join('\n');
      const aliasOnly = ['---', 'palee_id: T-d', 'palee_schema: 1', 'title: Fourth',
        'difficulty: beginner', 'depends_on: []', 'dependencies: [T-c]', 'topic_mastery: 0',
        '---', '', '# Fourth', ''].join('\n');
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-a', 'First of the pair', []),
        'm/02-b.md': aliasBoth,
        'm/02-c.md': unlabeledNote('T-c', 'Third of the pair', []),
        'm/02-d.md': aliasOnly,
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/,
        `a legacy alias makes the edge unattributable:
${result.stdout}`);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, undefined);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-d.md')?.depends_on_source, undefined);
      const ready = readyIds(configDir);
      assert.ok(!ready.includes('T-b') && !ready.includes('T-d'), 'and both stay gated');
    });

    test('an unlabeled note whose label is present but unrecognized is refused', () => {
      // `normalizeDependsOnSource` fails closed: an unrecognized value loads as
      // `undefined`, the same value a key that was never written loads as. Only
      // the raw frontmatter tells them apart, and a typo is not an absent label.
      const typo = ['---', 'palee_id: T-b', 'palee_schema: 1', 'title: Second',
        'difficulty: beginner', 'depends_on: [T-a]', 'depends_on_source: numbering',
        'topic_mastery: 0', '---', '', '# Second', ''].join('\n');
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-a', 'First of the pair', []),
        'm/02-b.md': typo,
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbering',
        'a typo is left exactly as written, never overwritten with `tie`');
      assert.ok(!readyIds(configDir).includes('T-b'), 'and it keeps gating');
    });

    test('an unlabeled note the planner never chained is refused', () => {
      // Tier-0 hygiene removes `index`/`license` from the plan entirely, so an
      // edge between two of them cannot be one the chain wrote, however the
      // filenames rank. This is the shipped `classifyNoteForLegacyTie`
      // predicate, not a restatement of it.
      const plain = (id: string, file: string, deps: string[]): string => [
        '---', `palee_id: ${id}`, 'palee_schema: 1', `title: ${file}`, 'difficulty: beginner',
        `depends_on: [${deps.join(', ')}]`, 'topic_mastery: 0', '---', '', `# ${file}`, '',
      ].join('\n');
      const { vaultDir, configDir } = freshVault({
        'm/index.md': plain('T-i', 'index', []),
        'm/license.md': plain('T-l', 'license', ['T-i']),
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/,
        `an excluded note is not a chain member:
${result.stdout}`);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/license.md')?.depends_on_source, undefined);
      assert.ok(!readyIds(configDir).includes('T-l'), 'and its gate stands');
    });

    test('a Docsify navigation endpoint stays eligible for the legacy tie migration (#703)', () => {
      // #703 added `_navbar`/`_sidebar` to the batch repo-meta blocklist, but
      // the unlabeled 0.5.x planner chained them as ordinary notes. This edge
      // is exactly the tie the pass exists to demote: if the migration read the
      // new blocklist, it would leave `overview` gated on the nav file forever.
      const { vaultDir, configDir } = freshVault({
        'm/overview.md': unlabeledNote('T-o', 'Overview', ['T-s']),
        'm/_sidebar.md': unlabeledNote('T-s', 'Sidebar', []),
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Relabelled 1 of 1 notes/,
        `the historical tie must still be demotable:\n${result.stdout}`);
      const fm = frontmatterOf(vaultDir, 'm/overview.md');
      assert.strictEqual(fm?.depends_on_source, 'tie');
      assert.deepStrictEqual(fm?.depends_on, ['T-s'], 'depends_on is never changed');
      assert.ok(readyIds(configDir).includes('T-o'), 'and the lesson comes off the gated side');
    });

    test('an unlabeled note with an unresolvable prerequisite is left to validate', () => {
      // With no id to rank against there is no pair to judge, and the unresolved
      // report is worded for the `numbered` population, which this note is not.
      const { vaultDir, configDir } = freshVault({
        'm/02-a.md': unlabeledNote('T-a', 'Depends on a deleted note', ['T-gone']),
      });
      const result = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /Prerequisite labels:/);
      assert.doesNotMatch(result.stdout, /depend on an id/,
        `the \`numbered\` wording must not claim this note:\n${result.stdout}`);
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-a.md')?.depends_on_source, undefined);
    });

    test('the unlabeled route is idempotent', () => {
      const { vaultDir, configDir } = freshVault(unlabeledTiedPair);
      runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      const again = runCLI(['migrate', '--relabel-ties', '--include-unlabeled-ties'], configDir);
      assert.strictEqual(again.status, 0, again.stdout + again.stderr);
      assert.doesNotMatch(again.stdout, /Prerequisite labels:/, 'a demoted note is never a candidate twice');
      assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie',
        'and the label is not rewritten again');
    });
  });
});
