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
 * Refused and counted candidates: cross-directory pairs, unresolvable
 * predecessors, edges that skip a sibling, declined populations, and the
 * counts the report prints for each.
 *
 * @remarks
 * Split from `test/cli-migrate-relabel-ties.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/migrate-relabel-ties-helpers.ts`.
 */

describe('CLI Migrate stored tie labels (PAL-205 #237)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-relabel-ties-candidates-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('a same-rank name in another directory is not this pass to relabel', () => {
    // Two notes whose filenames tie are only a tie inside one directory: the order
    // between `m/` and `n/` is decided by the directories or not at all, so a
    // cross-directory edge labelled `numbered` is not a claim the chain made.
    // Deleting the dirname test in findStoredTies relabels this note and demotes an
    // edge nobody can account for, which is the harm the guard exists to prevent.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-ma', 'Note in the first directory', [], 'numbered'),
      'n/02-b.md': storedNote('T-nb', 'Note in the second directory', ['T-ma'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Prerequisite labels:/,
      `a cross-directory pair is not a stored tie:
${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'n/02-b.md')?.depends_on_source, 'numbered',
      'the label is left exactly as the vault stored it');
  });

  test('a note whose predecessor no longer resolves is counted, not guessed at', () => {
    // With the id gone there is no pair left to rank, so this pass cannot tell a
    // stored tie from a numbering-decided edge. It says the note is there, hands it
    // to the report that names the missing id, and leaves the label alone.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First of the pair', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Second of the pair', ['T-a'], 'numbered'),
      'm/03-c.md': storedNote('T-c', 'Depends on a deleted note', ['T-gone'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /1 note\(s\) labelled `numbered` depend on an id/,
      `the unresolvable edge must be counted:
${result.stdout}`);
    assert.match(result.stdout, /palee validate` reports those edges/,
      `and name the report that owns it:
${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/03-c.md')?.depends_on_source, 'numbered',
      'an edge to a missing note is not this pass to demote');
    // The genuine tie in the same vault is still judged on its own merits.
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie');
  });

  test('an edge that skips a sibling still on disk is not this pass to demote', () => {
    // The chain links neighbours: three same-rank notes get `02-b → 02-a` and
    // `02-c → 02-b`, never `02-c → 02-a`. So an edge that steps over `02-b` while
    // `02-b` sits in the directory was not written by the chain, and demoting it
    // unlocks a note the learner meant to hold behind two prerequisites. Deleting
    // the `survivingSiblingBetween` call in findStoredTies relabels `02-c` here and
    // puts it on the ready list, which is the harm the guard exists to prevent.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First sibling', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Second sibling', ['T-a'], 'numbered'),
      'm/02-c.md': storedNote('T-c', 'Third sibling, skipping one', ['T-a'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie',
      `the neighbour edge still qualifies:
${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, 'numbered',
      'the skipping edge is left exactly as stored');
    const ready = readyIds(configDir);
    assert.ok(ready.includes('T-b'), 'and the demoted note is offered');
    assert.ok(!ready.includes('T-c'), 'while the skipping note stays gated');
  });

  test('a declined candidate is counted in the report, not passed over', () => {
    // #237's "left alone and counted", the half the `unresolved` bucket did not
    // cover. Both notes here resolve and both pairs are tied by name, so the pass
    // looks like it should act — and it acts on neither. Before this it printed no
    // line at all and exited 0, which a learner reads as a vault with no stale
    // labels, while `palee plan` keeps gating both notes.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Points at the sibling after it', ['T-c'], 'numbered'),
      'm/02-c.md': storedNote('T-c', 'Steps over a surviving sibling', ['T-a'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Prerequisite labels:\s{2}2 note\(s\) labelled `numbered` hold an edge the/,
      `both refusals must be reported:\n${result.stdout}`);
    assert.match(result.stdout, /1 point at the sibling the numbering puts after them/, result.stdout);
    assert.match(result.stdout, /1 step over a same-rank sibling still in the directory/, result.stdout);
    assert.match(result.stdout, /palee plan` still gates them/, result.stdout);
    assert.ok(!/store more than one prerequisite/.test(result.stdout),
      'a cause with no note in this vault gets no line');
    for (const rel of ['m/02-b.md', 'm/02-c.md']) {
      assert.strictEqual(frontmatterOf(vaultDir, rel)?.depends_on_source, 'numbered',
        `${rel} keeps the label the vault stored`);
    }
    const ready = readyIds(configDir);
    assert.ok(!ready.includes('T-b') && !ready.includes('T-c'), 'and both stay gated');
  });

  test('the audit reports declined candidates without the relabel flag', () => {
    // The report is the point, not the write: a learner running a plain
    // `palee migrate` to check their vault should hear about a label the plan
    // contradicts before they ever learn `--relabel-ties` exists.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Two prerequisites', ['T-a', 'T-x'], 'numbered'),
      'm/02-x.md': storedNote('T-x', 'The other prerequisite', [], 'numbered'),
    });
    const result = runCLI(['migrate'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /1 store more than one prerequisite/, result.stdout);
    assert.doesNotMatch(result.stdout, /Relabelled /, 'the audit writes nothing');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'numbered');
  });

  test('a demotion and a decline in one vault are counted separately', () => {
    // Two populations, two numbers: the note whose edge the chain really wrote is
    // relabelled, the one whose edge contradicts its own label is reported and left.
    // Folding them into one count would make the summary lie about the write.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First sibling', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Neighbour edge the chain wrote', ['T-a'], 'numbered'),
      'm/02-c.md': storedNote('T-c', 'Skips over 02-b', ['T-a'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Relabelled 1 of 1 notes/, result.stdout);
    assert.match(result.stdout, /Prerequisite labels:\s{2}1 note\(s\) labelled `numbered`/, result.stdout);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, 'numbered');
  });

  test('the nearest surviving sibling is demoted when the middle note is gone', () => {
    // The same `02-c → 02-a` edge with `02-b` absent is exactly what the chain
    // wrote before the learner deleted the middle note, so the rule is about what
    // sits between them now, not about adjacency in the original numbering. An
    // immediate-predecessor test instead of this one would strand the note gated
    // forever — the false negative this pass was built to remove.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First sibling', [], 'numbered'),
      'm/02-c.md': storedNote('T-c', 'Third sibling, alone after a deletion', ['T-a'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Relabelled 1 of 1 notes/,
      `a non-adjacent edge with nothing between is the chain's own:
${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, 'tie');
    assert.ok(readyIds(configDir).includes('T-c'), 'and the note is unlocked');
  });

  test('a skipping edge does not strand the neighbours chained behind it', () => {
    // One refusal per note, on that note's own merits: `02-b` and `02-d` name their
    // nearest survivor and qualify, `02-c` steps over `02-b` and does not. A guard
    // that bailed out of the whole directory, or keyed the check on the note rather
    // than the edge, would leave `02-d` gated behind an edge the chain did write.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': storedNote('T-a', 'First sibling', [], 'numbered'),
      'm/02-b.md': storedNote('T-b', 'Second sibling', ['T-a'], 'numbered'),
      'm/02-c.md': storedNote('T-c', 'Third sibling, skipping one', ['T-a'], 'numbered'),
      'm/02-d.md': storedNote('T-d', 'Fourth sibling', ['T-c'], 'numbered'),
    });
    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Relabelled 2 of 2 notes/,
      `both neighbour edges are written in one pass:
${result.stdout}`);
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-b.md')?.depends_on_source, 'tie');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-c.md')?.depends_on_source, 'numbered');
    assert.strictEqual(frontmatterOf(vaultDir, 'm/02-d.md')?.depends_on_source, 'tie',
      'a skipped candidate does not stop the pass where it stands');
  });
});
