import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { runCLI } from './harness';
import {
  freshVault,
  idToPath,
  dependsOn,
  dependsOnSource,
  tocFiles,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Tier composition (strict vs full), README/TOC enumeration, numbering
 * dominance, and the honest refusals printed when a scope states no order.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-tiers-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('full tier chains an unnumbered layout and labels edges toc', () => {
    const { vaultDir, configDir } = freshVault(tocFiles);
    const result = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    // The refusal is keyed on edges written, so a plan with TOC edges in it must
    // not reach that branch — otherwise dropping that one condition from
    // `chainRefused` would keep the whole suite green while the CLI told the
    // learner to go and write a roadmap for a chain it had just built.
    assert.doesNotMatch(result.stdout, /0 edges \(no numbered layout/);
    assert.match(result.stdout, /Auto-chain:\s+enabled \(full tier — 2 edge\(s\) written: 0 numbered, 2 toc\)/);
    const ids = idToPath(vaultDir);
    const pathOf = (id: string): string => {
      const p = ids.get(id);
      assert.ok(p, `unknown id ${id}`);
      return p;
    };
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/intro.md'), []);
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/core.md').map(pathOf), ['guide/intro.md']);
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/wrapup.md').map(pathOf), ['guide/core.md']);
    assert.strictEqual(dependsOnSource(vaultDir, 'guide/core.md'), 'toc');
    assert.strictEqual(dependsOnSource(vaultDir, 'guide/wrapup.md'), 'toc');
    assert.strictEqual(dependsOnSource(vaultDir, 'guide/intro.md'), undefined, 'chain head carries no source label');
    assert.strictEqual(dependsOnSource(vaultDir, 'README.md'), undefined);
  });

  test('the report counts the notes the chain gave no predecessor', () => {
    // Four notes adopted, two edges written: `README.md` and `guide/intro.md` both
    // open a chain, so nothing gates them. "2 edge(s) written" on its own let a
    // reader infer "2 notes chained" — the inference this block was rewritten to
    // stop — and on the commit screen the heads are named nowhere at all, because
    // the write plan prints only under `--dry-run`. Removing the `unchainedNotes`
    // count fails this test and nothing else.
    const { configDir } = freshVault(tocFiles);
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Auto-chain:\s+enabled \(full tier — 2 edge\(s\)/, 'the edge count is the pair to this');
    assert.match(dry.stdout, /Unchained:\s+2 note\(s\) the chain gave no predecessor/,
      `both heads must be counted, not just listed:\n${dry.stdout}`);

    // Two unnumbered directories open two chains, so two notes are ungated.
    const pair = freshVault({
      'alpha/01-a.md': '# A\n',
      'alpha/02-b.md': '# B\n',
      'beta/01-c.md': '# C\n',
      'beta/02-d.md': '# D\n',
    });
    const both = runCLI(['adopt', '--all', '--auto-chain', '-y'], pair.configDir);
    assert.strictEqual(both.status, 0, both.stderr);
    assert.match(both.stdout, /Unchained:\s+2 note\(s\)/,
      `one head per chain, on the commit screen too:\n${both.stdout}`);
  });

  test('an enumeration-chained vault still offers every note to palee plan', () => {
    // The blast radius of a false edge: `intro → core → wrapup` is the README's
    // order, not a prerequisite claim, and nothing in v0.5.x raises
    // `topic_mastery`, so gating on it left the head of the chain as the only
    // note the learner could ever be shown.
    const { vaultDir, configDir } = freshVault(tocFiles);
    const adopted = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(adopted.status, 0, adopted.stderr);
    assert.strictEqual(dependsOnSource(vaultDir, 'guide/wrapup.md'), 'toc', 'the edges really are enumeration-made');
    // All three chained notes are leaves, and the TOC tier still walks its spine
    // through them — which is what made `Leaves: … (attached, never gate)` a
    // false claim before the edges they author became advisory. Pinned here
    // because the line is only true as long as nothing a leaf precedes is gated.
    assert.match(adopted.stdout, /Leaves:\s+3 notes \(attached, never gate\)/);

    const ids = idToPath(vaultDir);
    const plan = runCLI(['plan', '--json'], configDir);
    assert.strictEqual(plan.status, 0, plan.stdout + plan.stderr);
    const ready: string[] = JSON.parse(plan.stdout).ready_to_learn.map((t: { id: string }) => t.id);

    for (const rel of ['guide/intro.md', 'guide/core.md', 'guide/wrapup.md']) {
      const id = [...ids.entries()].find(([, p]) => p === rel)?.[0];
      assert.ok(id, `${rel} adopted`);
      assert.ok(ready.includes(id), `${rel} is hidden from the plan by an edge the README invented`);
    }
  });

  test('C-defect-1: singleton README enumeration keeps the justified edge, no false refusal', () => {
    // The ciu repro shape: root README enumerating exactly one adoptable
    // note at the vault root. Full tier must still write README -> note,
    // labeled numbered, and must NOT print the no-TOC-links refusal.
    const files: Record<string, string> = {
      'README.md': '# Course\n\n- [Resources](programming-language-resources.md)\n',
      'programming-language-resources.md': '# Resources\n',
    };
    const { vaultDir, configDir } = freshVault(files);
    const result = runCLI(['adopt', '--all', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    const ids = idToPath(vaultDir);
    const readmeId = [...ids.entries()].find(([, p]) => p === 'README.md')?.[0];
    assert.ok(readmeId, 'README adopted');
    assert.deepStrictEqual(dependsOn(vaultDir, 'programming-language-resources.md'), [readmeId]);
    assert.strictEqual(dependsOnSource(vaultDir, 'programming-language-resources.md'), 'numbered');
    // Positive rather than a matched absence: this run writes exactly one
    // numbered edge, so any report other than `enabled … 1 numbered` is a lie,
    // whichever refusal wording the CLI reached for.
    assert.match(result.stdout, /enabled \(strict tier — 1 edge\(s\) written: 1 numbered, 0 toc\)/);
  });

  test('strict tier never consumes TOC edges', () => {
    const { vaultDir, configDir } = freshVault(tocFiles);
    const result = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'strict', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    // Under strict the guide notes are unnumbered-dir leaves; since the
    // PAL-205-B rework an unjustified alphabetical cross-dir transition may
    // not gate, so each opens its own chain. The point stands: no note ever
    // follows the README's intro → core → wrapup order, and nothing carries
    // a `toc` label.
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/core.md'), []);
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/intro.md'), []);
    assert.deepStrictEqual(dependsOn(vaultDir, 'guide/wrapup.md'), []);
    assert.notStrictEqual(dependsOnSource(vaultDir, 'guide/core.md'), 'toc', 'no toc labels under strict');
  });

  test('numbering dominance (C2): README order cannot flip numbered edges', () => {
    const files: Record<string, string> = {
      'README.md': [
        '- [second](02-b.md)',
        '- [first](01-a.md)',
      ].join('\n'),
      '01-a.md': '# A\n',
      '02-b.md': '# B\n',
    };
    const { vaultDir, configDir } = freshVault(files);
    const result = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    const ids = idToPath(vaultDir);
    // Numbering says 01-a → 02-b even though the README enumerates backwards.
    assert.deepStrictEqual(dependsOn(vaultDir, '02-b.md').map((id) => ids.get(id)), ['01-a.md']);
    assert.strictEqual(dependsOnSource(vaultDir, '02-b.md'), 'numbered');
  });

  test('honest refusal: zero order signals prints the roadmap pointer and exits 0', () => {
    const files: Record<string, string> = {
      'notes/loose-a.md': '# A\n',
      'notes/loose-b.md': '# B\n',
    };
    const { vaultDir, configDir } = freshVault(files);
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.match(
      dry.stdout,
      /0 edges \(no numbered layout, no chainable order signal\) — consider palee roadmap/
    );
    const commit = runCLI(['adopt', '--all', '--auto-chain', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stderr);
    assert.deepStrictEqual(dependsOn(vaultDir, 'notes/loose-b.md'), []);
  });

  test('tier advice is withheld when full would refuse too', () => {
    // The advice was keyed on the enumeration having links, so a README whose only
    // link is a note no tier will chain told the learner to `try --chain-tier full`
    // — and full refuses there for exactly the same reason, while the roadmap
    // pointer that does apply was suppressed.
    const unchainable = runCLI(
      ['adopt', '--all', '--auto-chain', '--dry-run'],
      freshVault({
        'README.md': '# Course\n\n- [Appendix](solution/appendix.md)\n',
        'solution/appendix.md': '# Appendix\n',
      }).configDir
    );
    assert.strictEqual(unchainable.status, 0, unchainable.stdout + unchainable.stderr);
    assert.doesNotMatch(
      unchainable.stdout,
      /does not read a README enumeration/,
      'switching tiers cannot help when no tier can chain what the README lists'
    );
    assert.match(unchainable.stdout, /no chainable order signal\) — consider palee roadmap/);

    // The advice a chainable enumeration does earn.
    const chainable = runCLI(
      ['adopt', '--all', '--auto-chain', '--dry-run'],
      freshVault(tocFiles).configDir
    );
    assert.strictEqual(chainable.status, 0, chainable.stdout + chainable.stderr);
    assert.match(chainable.stdout, /does not read a README enumeration\) — try --chain-tier full/);
  });

  test('an unchainable README link is a refusal, not a silent zero-edge success', () => {
    // The README does enumerate something, and the tier still chains nothing:
    // a phase-subtree note is a leaf the TOC tier will not order. Reporting
    // `enabled … 0 edge(s) written` told the learner chaining had worked and
    // withheld the roadmap pointer that this vault actually needs.
    const { vaultDir, configDir } = freshVault({
      'README.md': '# Course\n\n- [Appendix](solution/appendix.md)\n',
      'solution/appendix.md': '# Appendix\n',
    });
    const dry = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(
      dry.stdout,
      /0 edges \(no numbered layout, no chainable order signal\) — consider palee roadmap/,
      'a plan that writes nothing must not claim chaining is enabled'
    );
    assert.doesNotMatch(dry.stdout, /Auto-chain:\s+enabled/);
    const commit = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(commit.status, 0, commit.stderr);
    assert.deepStrictEqual(dependsOn(vaultDir, 'solution/appendix.md'), []);
  });
});
