import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { runCLI } from './harness';
import {
  freshVault,
  idToPath,
  dependsOn,
  adoptedNote,
  plannedEdges,
  dependsOnSource,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Name ties and chain-advice reporting: which edges are advisory because
 * only the filename ordered them, and when the tier advice is earned.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-ties-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('a same-number tie is named in the warning and does not gate', () => {
    // `02-a` before `02-b` looks like a decision the learner made by numbering.
    // Both carry `02`, so the order between them came from filename collation —
    // which is list position wearing a number's clothing, and the report already
    // admits it. The edge is still written, because it ranks the notes and takes
    // part in cycle detection, but it is labelled `tie` so it never locks a
    // learner out of a note nobody ordered on purpose.
    const { vaultDir, configDir } = freshVault({
      'm/02-a.md': '# A\n',
      'm/02-b.md': '# B\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(
      dry.stdout,
      /1 of 2 planned notes are placed after the note before them by their filename alone, so nothing in the numbering ordered them/
    );
    assert.match(dry.stdout, /e\.g\. m\/02-b\.md/);
    assert.ok(
      plannedEdges(dry.stdout).some((e) => e.path === 'm/02-b.md' && e.dependsOn === 'm/02-a.md'),
      'the tie still produces the edge; only the reporting was missing'
    );

    const commit = runCLI(['adopt', '--all', '--auto-chain', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stdout + commit.stderr);
    assert.match(
      commit.stdout,
      /1 edge\(s\) written: 0 numbered, 0 toc, 1 tie \(advisory\)/,
      `the report must separate the tie from the numbering:\n${commit.stdout}`
    );
    assert.strictEqual(dependsOnSource(vaultDir, 'm/02-b.md'), 'tie');

    // The measurable consequence: with `02-a` at zero mastery, `02-b` used to
    // vanish from the ready list. An advisory edge leaves it offered.
    const planned = runCLI(['plan', '--json'], configDir);
    assert.strictEqual(planned.status, 0, planned.stderr);
    const ready = (JSON.parse(planned.stdout) as { ready_to_learn: { path: string }[] })
      .ready_to_learn.map((t) => t.path);
    assert.ok(ready.includes('m/02-a.md'), `both notes must be offered: ${ready.join(', ')}`);
    assert.ok(ready.includes('m/02-b.md'), `both notes must be offered: ${ready.join(', ')}`);
  });

  test('coursework placed by filename is a tie too, and the lesson after it still gates', () => {
    // `assignment` before `quiz` is decided by nothing but their names: both are
    // rank-4 homework, so the numbering stated no order between them. The old
    // predicate reported ties for ranks 1 and 2 only, which left this pair gated
    // and the warning silent — a module's own quiz locked behind its own sheet.
    // The structural edge (`assignment` after the lesson that assigns it) is a
    // rule the planner does state, so it must keep gating: tightening the tie to
    // every rank must not loosen that one.
    const { vaultDir, configDir } = freshVault({
      'm/01-x.md': '# Lesson\n',
      'm/assignment.md': '# Assignment\n',
      'm/quiz.md': '# Quiz\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(
      dry.stdout,
      /1 of 3 planned notes are placed after the note before them by their filename alone/,
      'the homework pair must be named where 02-a/02-b already was'
    );

    const commit = runCLI(['adopt', '--all', '--auto-chain', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stdout + commit.stderr);
    assert.match(
      commit.stdout,
      /2 edge\(s\) written: 1 numbered, 0 toc, 1 tie \(advisory\)/,
      `only the homework pair joins the advisory count:\n${commit.stdout}`
    );
    assert.strictEqual(dependsOnSource(vaultDir, 'm/assignment.md'), 'numbered',
      'the lesson → assignment edge is stated by a rule, not collated');
    assert.strictEqual(dependsOnSource(vaultDir, 'm/quiz.md'), 'tie');

    const planned = runCLI(['plan', '--json'], configDir);
    assert.strictEqual(planned.status, 0, planned.stderr);
    const ready = (JSON.parse(planned.stdout) as { ready_to_learn: { path: string }[] })
      .ready_to_learn.map((t) => t.path);
    assert.ok(ready.includes('m/quiz.md'), `a note nobody ordered must be offered: ${ready.join(', ')}`);
    assert.ok(!ready.includes('m/assignment.md'), `the stated edge must still hold: ${ready.join(', ')}`);
  });

  test('two index files in one directory are placed by name, not by the numbering', () => {
    // The same fall-through at rank 0: `README` before `SUMMARY` is alphabetical.
    // Deleting the widened rank set from `tiedByName` labels this edge `numbered`
    // again and the assertion below fails with `numbered`.
    const { vaultDir, configDir } = freshVault({
      'g/README.md': '# Index\n',
      'g/summary.md': '# Summary\n',
    });
    const commit = runCLI(['adopt', '--all', '--auto-chain', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stdout + commit.stderr);
    assert.strictEqual(dependsOnSource(vaultDir, 'g/summary.md'), 'tie',
      `an index beside an index is a name tie:\n${commit.stdout}`);
  });

  test('notes the enumeration placed are not reported as a name tie', () => {
    // The composition recomposes both alphabetical claims: a README that
    // orders `02-a` before `02-b` has stated that order, so warning about the
    // filenames would contradict the edge list printed beside it.
    const { configDir } = freshVault({
      'README.md': '- [B](m/02-b.md)\n- [A](m/02-a.md)\n',
      'm/02-b.md': '# B\n',
      'm/02-a.md': '# A\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.doesNotMatch(dry.stdout, /share a number or phase/);
  });

  test('a numbered layout with nothing left to chain is not called a missing signal', () => {
    // One note says "I am a numbered curriculum" and has no pair to order, so
    // the honest line is `enabled … 0 edge(s) written`. The `hasNumberedLayout`
    // conjunct is what keeps the refusal from claiming a numbered vault states
    // no order — remove it and every single-note module reports a missing
    // signal.
    const { vaultDir, configDir } = freshVault({ '01-only.md': '# Only\n' });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.doesNotMatch(dry.stdout, /0 edges \(no numbered layout/);
    assert.match(dry.stdout, /Auto-chain:\s+enabled \(strict tier — 0 edge\(s\) written: 0 numbered, 0 toc\)/);
    const commit = runCLI(['adopt', '--all', '--auto-chain', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stderr);
    assert.doesNotMatch(commit.stdout, /0 edges \(no numbered layout/);
    assert.deepStrictEqual(dependsOn(vaultDir, '01-only.md'), []);
  });

  test('the hygiene report counts each skip reason it claims to count', () => {
    // No test anywhere asserted a single `Skipped (…)` line, so the whole
    // per-reason block was unobserved. `countFor` unions two sources — notes the
    // scan dropped on the way to adoption, and notes the planner excluded among
    // paths already adopted — and the second term is reachable only through an
    // already-adopted note, so nothing exercised it. Silencing the plan side
    // under-counts a learner's dropped files, which is the failure this report
    // exists to prevent.
    const { vaultDir, configDir } = freshVault({
      '01-a/01-x.md': '# X\n',
      '01-a/02-y.md': '# Y\n',
      'LICENSE.md': '# MIT\n',
      'README.ko-KR.md': '# Korean copy\n',
      'template.md': '# Starter\n',
      '02-b/template.md': adoptedNote('Starter', 'T-starter'),
    });
    const result = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Already Adopted:\s+1 notes/);
    assert.match(result.stdout, /Skipped \(meta\): 1 notes/);
    assert.match(result.stdout, /Skipped \(translations\): 1 notes/);
    assert.match(result.stdout, /Skipped \(template\): 2 notes/, 'one from the scan, one already adopted');
    assert.match(result.stdout, /Excluded total: 4 notes/);
    assert.match(result.stdout, /Backbone:\s+2 notes \(may gate the chain\)/);

    const ids = idToPath(vaultDir);
    for (const dropped of ['LICENSE.md', 'README.ko-KR.md', 'template.md']) {
      assert.ok(
        ![...ids.values()].includes(dropped),
        `${dropped} is reported as skipped but was adopted anyway`
      );
    }
    assert.strictEqual(ids.size, 3, 'the two lessons plus the pre-adopted starter');
  });

  test('a lone chainable note in the enumeration does not earn the tier advice', () => {
    // One candidate is a chain head, so `--chain-tier full` would write no edge
    // here either; pointing at it instead of the roadmap sends the learner to a
    // second identical refusal.
    const { configDir } = freshVault({
      'README.md': '# Course\n\n- [Only](guide/only.md)\n',
      'guide/only.md': '# Only\n',
    });
    const strict = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(strict.status, 0, strict.stdout + strict.stderr);
    assert.doesNotMatch(strict.stdout, /does not read a README enumeration/);
    assert.match(strict.stdout, /no chainable order signal\) — consider palee roadmap/);

    const full = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(full.status, 0, full.stdout + full.stderr);
    assert.match(full.stdout, /no chainable order signal\) — consider palee roadmap/);
  });

  test('a note the README links twice is still one candidate', () => {
    // The tier advice is keyed to how many notes `full` could order, not to how
    // many links a README happens to hold. Two spellings of one destination —
    // an index that lists a lesson in its overview and again in its exercises —
    // used to reach that test as two candidates, so a bare `--auto-chain` sent
    // the learner to `--chain-tier full`, which deduplicates, finds one chain
    // head and writes nothing: a second refusal in place of the roadmap pointer.
    const { configDir } = freshVault({
      'README.md': '# Course\n\n- [Only](guide/only.md)\n- [Back to Only](./guide/only.md)\n',
      'guide/only.md': '# Only\n',
    });
    const strict = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(strict.status, 0, strict.stdout + strict.stderr);
    assert.doesNotMatch(
      strict.stdout,
      /does not read a README enumeration/,
      'duplicating a link must not earn the tier advice'
    );
    assert.match(strict.stdout, /no chainable order signal\) — consider palee roadmap/);

    const asked = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(asked.status, 0, asked.stdout + asked.stderr);
    assert.match(
      asked.stdout,
      /Auto-chain:\s+0 edges/,
      'the tier the advice names writes nothing on this vault, which is the dead end'
    );
  });
});
