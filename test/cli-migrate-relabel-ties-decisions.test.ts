import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import { predecessorIntact, type StoredTie } from '../src/cli/migrate';
import {
  freshVault,
  storedNote,
  frontmatterOf,
  readyIds,
  tiedPair,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './migrate-relabel-ties-helpers';

/**
 * Which stored edges are genuine ties: numbering-decided, learner-authored,
 * reversed, renamed into a decided slot, multi-prerequisite, chained, padded
 * ids, and the identity-based predecessor check.
 *
 * @remarks
 * Split from `test/cli-migrate-relabel-ties.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/migrate-relabel-ties-helpers.ts`.
 */

describe('CLI Migrate stored tie labels (PAL-205 #237)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-relabel-ties-decisions-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('an edge the numbering really did decide is left gating', () => {
    // `01-a` → `02-b`: different numbers, so the tree chose this order and the
    // label is correct. Relabelling it would drop a genuine gate, which is the
    // one mistake this pass cannot be allowed to make.
    const { vaultDir, configDir } = freshVault({
      'm/01-a.md': storedNote('T-a', 'Foundations', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Later lesson', ['T-a'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Prerequisite labels:/);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbered');
    assert.ok(!readyIds(configDir).includes('T-b'), 'a decided edge must still gate');
  });

  test('a note with more than one stored prerequisite is not touched', () => {
    // One label covers the whole list, so relabelling a note whose list holds a
    // second edge would make that edge advisory too. `adopt` never writes a
    // multi-entry list under `numbered`, so a vault that has one was edited.
    const { vaultDir, configDir } = freshVault({
      'm/00-x.md': storedNote('T-x', 'Another sibling', [], 'numbered'),
      ...tiedPair,
      'm/01-a.md': storedNote('T-a2', 'A decided predecessor', [], 'numbered'),
    });
    fs.writeFileSync(
      path.join(vaultDir, 'm', '02-b.md'),
      storedNote('T-b', 'Second of the pair', ['T-a', 'T-a2'], 'numbered')
    );
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    // #237 criterion 4: declined, but said out loud. The demotion assertion below is
    // what this test has always protected; the silence around it was the defect.
    assert.match(result.stdout, /1 store more than one prerequisite/, 'a two-edge list is counted as declined');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbered');
  });

  test('a note the learner authored is never re-labelled', () => {
    // An absent label means the learner wrote the list, and that gates by design
    // whatever the filenames look like.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First of the pair', [], 'numbered'),
      'm/02-b.md': ['---', 'palee_id: T-b', 'palee_schema: 1', 'title: Second',
        'depends_on: [T-a]', 'topic_mastery: 0', '---', '', '# Second', ''].join('\n'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Prerequisite labels:/);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, undefined);
  });

  test('an edge running against the enumeration is the learner’s, not a tie', () => {
    // `02-b → 02-a` is what the planner writes for a tied pair. This is the same
    // two equal-rank filenames pointed the other way, so rank equality alone
    // cannot tell the two apart — and nothing in the chain ever produces it. A
    // `numbered` label here was set by somebody on purpose, and demoting it
    // would silently unlock a note the learner meant to keep gated.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First of the pair', ['T-b'], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Second of the pair', [], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /1 point at the sibling the numbering puts after them/,
      'a reversed edge is not a stale tie, and saying so is not demoting it');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-a.md')?.depends_on_source, 'numbered');
    assert.ok(!readyIds(configDir).includes('T-a'), 'and it must still gate');
  });

  test('a predecessor renamed into a numbering-decided slot is left gated', () => {
    // A tie is a claim about a pair, so the pass asks the vault what the pair
    // looks like now instead of trusting anything it printed earlier. Here the
    // sibling moves from `02-a` to `01-a`: the numbering now genuinely orders the
    // two, which is precisely the edge that has to keep gating.
    const { vaultDir, configDir } = freshVault(tiedPair);
    fs.renameSync(path.join(vaultDir, 'm', '02-a.md'), path.join(vaultDir, 'm', '01-a.md'));

    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Prerequisite labels:/,
      '01-a → 02-b is decided by the numbers, so it is not a stale tie');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbered');
    assert.ok(!readyIds(configDir).includes('T-b'), 'and the note stays behind its prerequisite');
  });

  test('a dependent re-pointed at another earlier sibling is relabelled, not skipped', () => {
    // Three same-rank notes chained a → b → c. Every one of those edges is an
    // alphabetical tie, so all qualify together: a pass that carried a remembered
    // predecessor id forward would drop `02-c` the moment its edge named someone
    // other than the note it first looked at, exit 0, and leave it gated.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First sibling', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Second sibling', ['T-a'], 'numbered'),
      'm/02-c.md': storedNote('T-c', 'Third sibling', ['T-b'], 'numbered'),
    });

    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Relabelled 2 of 2 notes/,
      `both ties in a chained run are found in one pass:\n${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, 'tie',
      'a qualifying edge must never be passed over because its predecessor moved');
    assert.deepStrictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on, ['T-b'],
      'and its prerequisite list is untouched');
  });

  test('the predecessor check follows identity, not bytes or inode', () => {
    // What the derivation relied on is that this id still lives at this path.
    // Everything else about the predecessor is beside the point: which of the
    // two notes the numbering puts first depends on their names and directory, so
    // an edit is not drift — and this pass makes exactly that edit as it walks a
    // chained run of ties, which is why checking bytes or inode here made
    // `02-a → 02-b → 02-c` unfinishable (each write invalidated the next check).
    const dir = fs.mkdtempSync(path.join(tempDir, 'predecessor-'));
    const pred = path.join(dir, '02-a.md');
    const tie: StoredTie = {
      filePath: path.join(dir, '02-b.md'),
      predecessorPath: '02-a.md',
      predecessorFilePath: pred,
      noteFingerprint: 'not consulted by this check',
      predecessorId: 'T-a',
    };
    fs.writeFileSync(pred, storedNote('T-a', 'First of the pair', [], 'numbered'));
    assert.ok(predecessorIntact(dir, tie), 'the same id at the same path is the pair it decided on');

    fs.writeFileSync(pred, storedNote('T-a', 'First of the pair, rewritten', [], 'numbered'));
    assert.ok(predecessorIntact(dir, tie), 'an edit is not a rename; the ranking is unchanged');

    fs.writeFileSync(pred, storedNote('T-impostor', 'A different note', [], 'numbered'));
    assert.ok(!predecessorIntact(dir, tie), 'another topic behind that name is a different pair');

    fs.writeFileSync(pred, storedNote('T-a', 'First of the pair', [], 'numbered'));
    assert.ok(predecessorIntact(dir, tie), 'restoring the expected id must make the pair intact again');
    fs.renameSync(pred, path.join(dir, '01-a.md'));
    assert.ok(!predecessorIntact(dir, tie),
      'a renamed predecessor is the drift that flips a tie into a numbering decision');
  });

  test('a note whose ids carry surrounding whitespace is still relabelled', () => {
    // The loader trims `palee_id` and each `depends_on` entry, so ` T-a ` and
    // `T-a` are the same topic to it. A check that parses the frontmatter by hand
    // sees ` T-a ` and concludes the predecessor became some other note — the
    // note that needed no fixing at all is then passed over, and the vault keeps
    // a gate the pass was invoked to relax.
    /** A note as a hand-edited vault stores it: ids and entries wrapped in spaces. */
    const padded = (id: string, title: string, deps: string[]): string => [
      '---', `palee_id: " ${id} "`, 'palee_schema: 1', `title: ${title}`,
      `depends_on: ["${deps.join('", "')}"]`, 'depends_on_source: numbered',
      'topic_mastery: 0', '---', '', `# ${title}`, '',
    ].join('\n');
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': padded('T-a', 'First of the pair', []),
      'm/02-b.md': padded('T-b', 'Second of the pair', [' T-a ']),
    });

    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Relabelled 1 of 1 notes/,
      `a padded id is the same topic, not drift:\n${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie');
    assert.ok(readyIds(configDir).includes('T-b'), 'and the note comes off the gated side');
  });
});
