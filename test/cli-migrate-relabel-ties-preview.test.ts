import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { runCLI } from './harness';
import {
  freshVault,
  storedNote,
  frontmatterOf,
  readyIds,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './migrate-relabel-ties-helpers';

/**
 * Preview breadth and mastered notes: the dry run lists every candidate while
 * the audit keeps its limit, and a relabel never disturbs a mastered note.
 *
 * @remarks
 * Split from `test/cli-migrate-relabel-ties.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/migrate-relabel-ties-helpers.ts`.
 */

describe('CLI Migrate stored tie labels (PAL-205 #237)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-relabel-ties-preview-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('a dry run lists every candidate while the audit keeps its preview limit', () => {
    // The dry run is the preview of exactly what `--relabel-ties` would touch,
    // so truncating it hides notes the user is about to approve. The audit-only
    // report keeps its five-path limit; only the dry run lists everything.
    // Removing the `previewAll` branch truncates the dry run back to five and
    // fails the bullet count below.
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const files: Record<string, string> = {
      'm/02-a.md': storedNote('T-a', 'First of the chain', [], 'numbered'),
    };
    let prev = 'T-a';
    for (const letter of ids.slice(1)) {
      const id = `T-${letter}`;
      files[`m/02-${letter}.md`] = storedNote(id, `Note ${letter}`, [prev], 'numbered');
      prev = id;
    }
    const { vaultDir, configDir } = freshVault(files);

    const audit = runCLI(['migrate'], configDir);
    assert.strictEqual(audit.status, 0, audit.stdout + audit.stderr);
    assert.match(audit.stdout, /Prerequisite labels:\s+6 note/);
    assert.match(audit.stdout, /\.\.\. and 1 more/, 'the audit preview stays truncated');
    assert.strictEqual(audit.stdout.match(/→/g)?.length ?? 0, 5,
      'the audit lists five paths, not six');

    const dry = runCLI(['migrate', '--relabel-ties', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Dry run: would relabel 6 note/);
    assert.doesNotMatch(dry.stdout, /\.\.\. and/, 'a dry run must not truncate its preview');
    for (const letter of ids.slice(1)) {
      assert.match(dry.stdout, new RegExp(`02-${letter}\\.md`),
        `the dry run must name 02-${letter}.md`);
    }
    assert.strictEqual(dry.stdout.match(/→/g)?.length ?? 0, 6,
      'the dry run lists every candidate');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-g.md')?.depends_on_source, 'numbered',
      '--dry-run still writes nothing');
  });

  test('a mastered prerequisite stays mastered and out of the ready list through a relabel', () => {
    // #237's readiness claim is about notes that already crossed the threshold, and
    // every other test here runs at `topic_mastery: 0` — where the gate is what
    // decides, so the mastered path in `getReadyTopics` is never taken. With `02-a`
    // at 0.9 the prerequisite is skipped before `depends_on` is consulted at all, so
    // this is the case that shows a label rewrite cannot disturb a note the learner
    // has finished.
    const mastered = ['---', 'palee_id: T-a', 'palee_schema: 1', 'title: Foundations',
      'difficulty: beginner', 'topic_mastery: 0.9', '---', '', '# Foundations', ''].join('\n');
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': mastered,
      'm/02-b.md': storedNote('T-b', 'Second of the pair', ['T-a'], 'numbered'),
    });
    const before = readyIds(configDir);
    assert.ok(before.includes('T-b'), 'a mastered prerequisite already satisfies the gate');
    assert.ok(!before.includes('T-a'), 'and is itself past the ready list');

    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie',
      'the tie is still demoted, which is the whole point of the pass');
    assert.strictEqual(Number(frontmatterOf(vaultDir, 'm/02-a.md')?.topic_mastery), 0.9,
      'the mastered note is not written at all');

    const after = readyIds(configDir);
    assert.ok(!after.includes('T-a'), 'a mastered note never re-enters the ready list');
    assert.deepStrictEqual(after, before, "and the relabel changes nobody else's readiness");
  });
});
