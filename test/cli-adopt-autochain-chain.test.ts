import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import { parseFrontmatter } from '../src/storage/frontmatter';
import {
  freshVault,
  idToPath,
  dependsOn,
  adoptedNote,
  plannedEdges,
  chainFiles,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Chain planning, bridging and cycle refusal: the dry-run plan, the exact
 * dependency chain it writes, already-adopted predecessors, and fail-closed
 * cycle diagnostics.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-chain-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('--dry-run prints the edge plan, writes nothing, exits 0', () => {
    const { vaultDir, configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /01-foundations\/02-b\.md depends on MODULES\/01-foundations\/01-a\.md/);
    assert.match(result.stdout, /02-linux\/01-c\.md depends on MODULES\/01-foundations\/02-b\.md/);
    assert.match(result.stdout, /01-a\.md \(chain head\)/);
    assert.match(result.stdout, /Dry-run complete\. No files were modified\./);
    for (const rel of Object.keys(chainFiles)) {
      const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(vaultDir, rel), 'utf8'));
      assert.strictEqual(frontmatter?.palee_id, undefined, `${rel} must not be modified`);
    }
  });

  test('wires the exact depends_on chain within and across modules', () => {
    const { vaultDir, configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /Auto-chained: 3 dependency edges wired across 4 notes\./);

    const ids = idToPath(vaultDir);
    const pathOf = (id: string): string => {
      const p = ids.get(id);
      assert.ok(p, `unknown id ${id}`);
      return p;
    };

    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-foundations/01-a.md'), []);
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/01-foundations/02-b.md').map(pathOf),
      ['MODULES/01-foundations/01-a.md']
    );
    // Cross-module bridge: module 02 entry depends on module 01 exit
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/02-linux/01-c.md').map(pathOf),
      ['MODULES/01-foundations/02-b.md']
    );
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/02-linux/lab-01.md').map(pathOf),
      ['MODULES/02-linux/01-c.md']
    );
  });

  test('already-adopted notes keep their hand-written depends_on', () => {
    const { vaultDir, configDir } = freshVault(chainFiles);
    // Pre-adopt one note in single-file mode with an explicit dep
    const single = runCLI(
      ['adopt', 'MODULES/01-foundations/01-a.md', '--depends-on', 'T-manual'],
      configDir
    );
    assert.strictEqual(single.status, 0, single.stderr);

    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-foundations/01-a.md'), ['T-manual']);

    // Plan 006 variant A: the chain no longer restarts at the batch boundary —
    // b bridges onto a's existing on-disk id rather than becoming a head.
    const ids = idToPath(vaultDir);
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/01-foundations/02-b.md').map((id) => ids.get(id)),
      ['MODULES/01-foundations/01-a.md']
    );
  });

  test('pre-existing vault cycle blocks the commit with exit 3 and zero writes', () => {
    const { vaultDir, configDir } = freshVault({
      'old/a.md': '# A\n',
      'old/b.md': '# B\n',
      'new/01-x.md': '# X\n',
      'new/02-y.md': '# Y\n',
    });
    const adopted = runCLI(['adopt', 'old', '-y'], configDir);
    assert.strictEqual(adopted.status, 0, adopted.stderr);

    // Hand-wire a cycle between the two adopted notes
    const ids = idToPath(vaultDir);
    const idA = [...ids.entries()].find(([, p]) => p === 'old/a.md')?.[0];
    const idB = [...ids.entries()].find(([, p]) => p === 'old/b.md')?.[0];
    assert.ok(idA && idB);
    for (const [rel, dep] of [['old/a.md', idB], ['old/b.md', idA]] as const) {
      const abs = path.join(vaultDir, rel);
      const content = fs.readFileSync(abs, 'utf8');
      fs.writeFileSync(abs, content.replace('depends_on: []', `depends_on: [${dep}]`));
    }

    const result = runCLI(['adopt', 'new', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 3, result.stdout);
    assert.match(result.stderr, /auto-chain dependency graph contains cycles/);
    for (const rel of ['new/01-x.md', 'new/02-y.md']) {
      const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(vaultDir, rel), 'utf8'));
      assert.strictEqual(frontmatter?.palee_id, undefined, `${rel} must not be adopted`);
    }
  });

  test('--depends-on conflicts with --auto-chain (exit 2)', () => {
    const { configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '--depends-on', 'T-x', '-y'], configDir);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /conflicts with --depends-on/);
  });

  test('--auto-chain rejects single-file mode (exit 2)', () => {
    const { configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', 'MODULES/01-foundations/01-a.md', '--auto-chain'], configDir);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /batch-only/);
  });

  // The excluded note used to be named `template.md`, which Tier-0 hygiene also
  // drops — so the fixture could not tell which of the two mechanisms bridged it
  // over, and read like a test of the template rule while exercising `--exclude`.
  // A name hygiene leaves alone makes the exclusion the only possible cause.
  test('excluded notes are bridged over in the chain', () => {
    const { vaultDir, configDir } = freshVault({
      ...chainFiles,
      'MODULES/01-foundations/appendix-notes.md': '# Notes\n',
    });
    const result = runCLI(
      ['adopt', 'MODULES', '--auto-chain', '--exclude', '*appendix-notes*', '-y'],
      configDir
    );
    assert.strictEqual(result.status, 0, result.stderr);
    const ids = idToPath(vaultDir);
    // `ids` is keyed by palee_id with paths as values, so `ids.has(path)` could
    // never be true and asserted nothing. Check the values, and the note itself:
    // an adopted note carries a `palee_id`.
    assert.ok(
      ![...ids.values()].includes('MODULES/01-foundations/appendix-notes.md'),
      '--exclude was ignored and the note was adopted'
    );
    assert.ok(
      !parseFrontmatter(
        fs.readFileSync(path.join(vaultDir, 'MODULES/01-foundations/appendix-notes.md'), 'utf8')
      ).frontmatter?.palee_id,
      'the excluded note was adopted anyway'
    );
    // Proof it was `--exclude` and not hygiene: hygiene would have counted the
    // note as skipped, and reports a skip it acted on.
    assert.match(result.stdout, /Skipped \(meta\): 0 notes/);
    assert.match(result.stdout, /Skipped \(template\): 0 notes/);
    // 02-b still chains to 01-a; the excluded template is skipped, not a gap
    const bDeps = dependsOn(vaultDir, 'MODULES/01-foundations/02-b.md');
    assert.strictEqual(bDeps.length, 1);
    const [firstDep] = bDeps;
    assert.ok(firstDep !== undefined);
    assert.strictEqual(ids.get(firstDep), 'MODULES/01-foundations/01-a.md');
  });

  // Regression (#73, plan 006 variant A, INV-46): an already-adopted note inside
  // the scanned scope must become the chain predecessor of the first new note
  // that follows it, instead of the chain restarting at every batch. The
  // adopted note itself is used but never rewritten.
  test('already-adopted notes in scope are bridged over and never rewritten', () => {
    const sysFixture = [
      '---',
      'palee_id: T-EXISTING-1',
      'palee_schema: 1',
      'title: Systems',
      'depends_on: []',
      '---',
      '',
      '# Systems',
      '',
    ].join('\n');

    const { vaultDir, configDir } = freshVault({
      'MODULES/01-foundations/01-sys.md': sysFixture,
      'MODULES/01-foundations/02-lab.md': '# Lab\n',
      'MODULES/02-linux/01-kern.md': '# Kernel\n',
    });

    // A3: the dry-run is how a user checks the bridge before committing, so it
    // must preview the edge onto the already-adopted note, not just the edges
    // between notes being written.
    const dry = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /01-sys/);
    assert.match(
      dry.stdout,
      /01-foundations\/02-lab\.md depends on MODULES\/01-foundations\/01-sys\.md/
    );
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, 'MODULES/01-foundations/02-lab.md'), 'utf8'),
      '# Lab\n',
      'dry-run must not adopt 02-lab.md'
    );

    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);

    // The bridge: the first new note depends on the already-adopted note's
    // existing id — not on a freshly minted one.
    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-foundations/02-lab.md'), ['T-EXISTING-1']);

    // And the chain continues from there across the module boundary.
    const ids = idToPath(vaultDir);
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/02-linux/01-kern.md').map((id) => ids.get(id)),
      ['MODULES/01-foundations/02-lab.md']
    );

    // Only the two unadopted notes are written, so the edge count stays honest.
    assert.match(result.stdout, /Successfully adopted 2 notes/);
    assert.match(result.stdout, /Auto-chained: 2 dependency edges wired across 2 notes\./);

    // "Never rewritten", asserted at byte level: the pre-adopted note is
    // bit-for-bit the fixture, with its hand-written id intact.
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, 'MODULES/01-foundations/01-sys.md'), 'utf8'),
      sysFixture
    );
    assert.strictEqual(ids.get('T-EXISTING-1'), 'MODULES/01-foundations/01-sys.md');
    assert.strictEqual(ids.size, 3);
  });

  // What this actually guards: `planAutoChain` is fed the *whole vault* merged
  // with the batch, so a cycle that already exists on disk between two adopted
  // notes is visible to the check and must fail adoption closed — exit 3, zero
  // writes. The cycle here (T-SYS <-> T-LAB) is pre-existing fixture data; the
  // test passes whether or not plan 006's new -> existing bridge is emitted, so
  // it is not bridge coverage. The bridge itself is covered by the test at line
  // 214 ('already-adopted notes in scope are bridged over and never rewritten').
  //
  // A cycle created *by* a bridge edge is unconstructible, so there is no test
  // to write for it: the new note's id is minted at plan time from
  // `crypto.randomBytes`, so no pre-existing on-disk `depends_on` can name it,
  // and `buildEdgeMap` drops edges to unknown ids. Do not spend time trying.
  test('a pre-existing vault cycle blocks adoption with exit 3 and zero writes', () => {
    const cycleFiles: Record<string, string> = {
      'MODULES/01-foundations/01-sys.md': [
        '---',
        'palee_id: T-SYS',
        'palee_schema: 1',
        'title: Systems',
        'depends_on: [T-LAB]',
        '---',
        '',
        '# Systems',
        '',
      ].join('\n'),
      'MODULES/01-foundations/02-lab.md': [
        '---',
        'palee_id: T-LAB',
        'palee_schema: 1',
        'title: Lab',
        'depends_on: [T-SYS]',
        '---',
        '',
        '# Lab',
        '',
      ].join('\n'),
      'MODULES/02-linux/01-kern.md': '# Kernel\n',
      'MODULES/02-linux/02-drivers.md': '# Drivers\n',
    };

    const { vaultDir, configDir } = freshVault(cycleFiles);

    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 3, `expected exit 3, got ${result.status}: ${result.stdout}`);
    assert.match(result.stderr, /auto-chain dependency graph contains cycles/);
    // The cycle is attributed to the two adopted notes it actually runs through.
    assert.match(result.stderr, /T-SYS/);
    assert.match(result.stderr, /T-LAB/);
    assert.doesNotMatch(result.stdout, /Successfully adopted/);

    // Zero writes: every note in scope is still byte-for-byte the fixture.
    for (const [rel, text] of Object.entries(cycleFiles)) {
      assert.strictEqual(
        fs.readFileSync(path.join(vaultDir, rel), 'utf8'),
        text,
        `${rel} must not be modified`
      );
    }
  });

  // #73 review item 1: the dry-run preview used to print
  // `chainPlan.predecessorOf`, which spans every note in the scanned scope —
  // including already-adopted ones the commit never rewrites. On a mixed vault
  // it listed 7 edges that would never be applied, indistinguishable from the 2
  // real ones. The preview is now the write plan, with bridged notes broken out.
  test('dry-run previews exactly the edges it will write, and matches the commit', () => {
    const adopted: Record<string, string> = {
      'MODULES/01-foundations/01-a.md': adoptedNote('A', 'T-ADP-1'),
      'MODULES/01-foundations/02-b.md': adoptedNote('B', 'T-ADP-2'),
      'MODULES/01-foundations/03-c.md': adoptedNote('C', 'T-ADP-3'),
      'MODULES/01-foundations/04-d.md': adoptedNote('D', 'T-ADP-4'),
      'MODULES/01-foundations/05-e.md': adoptedNote('E', 'T-ADP-5'),
      'MODULES/02-linux/01-f.md': adoptedNote('F', 'T-ADP-6'),
      'MODULES/02-linux/02-g.md': adoptedNote('G', 'T-ADP-7'),
    };
    const newRel = ['MODULES/02-linux/03-h.md', 'MODULES/03-labs/01-i.md'];
    const { vaultDir, configDir } = freshVault({
      ...adopted,
      'MODULES/02-linux/03-h.md': '# H\n',
      'MODULES/03-labs/01-i.md': '# I\n',
    });

    const dry = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stderr);

    const edges = plannedEdges(dry.stdout);
    assert.strictEqual(
      edges.length,
      2,
      `7 already-adopted notes must not appear as edges; got ${JSON.stringify(edges)}`
    );
    assert.deepStrictEqual(edges.map((e) => e.path), newRel);
    // The bridge onto the adopted tail, then the chain continuing past it.
    const [firstEdge, secondEdge] = edges;
    assert.ok(firstEdge !== undefined && secondEdge !== undefined);
    assert.strictEqual(firstEdge.dependsOn, 'MODULES/02-linux/02-g.md');
    assert.strictEqual(secondEdge.dependsOn, 'MODULES/02-linux/03-h.md');

    // Adopted notes are still disclosed — as bridged predecessors, not as writes.
    assert.match(dry.stdout, /Bridged over/);
    const bridged = dry.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith('  = '))
      .map((line) => line.slice(4));
    assert.deepStrictEqual(bridged.sort(), Object.keys(adopted).sort());

    // A dry run stays a dry run.
    for (const rel of newRel) {
      assert.strictEqual(
        fs.readFileSync(path.join(vaultDir, rel), 'utf8'),
        rel.endsWith('h.md') ? '# H\n' : '# I\n',
        `${rel} must not be modified by --dry-run`
      );
    }

    // The preview is the plan: commit and compare what actually landed.
    const committed = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(committed.status, 0, committed.stderr);
    const ids = idToPath(vaultDir);
    const written = [...ids.entries()]
      .filter(([, rel]) => !Object.keys(adopted).includes(rel))
      .map(([, rel]) => {
        const deps = dependsOn(vaultDir, rel);
        assert.strictEqual(deps.length, 1, `${rel} must have exactly one committed dependency`);
        return {
          path: rel,
          dependsOn: ids.get(deps[0] as string) ?? null,
        };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    assert.deepStrictEqual(written, [...edges].sort((a, b) => a.path.localeCompare(b.path)));
  });

  // #73 review item 2: the fail-closed cycle report is the only thing a user
  // sees, and opaque `T-...` ids are undiagnosable in a 300-note vault.
  test('cycle diagnostics name vault-relative paths and point at palee validate', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-foundations/01-sys.md': [
        '---',
        'palee_id: T-SYS',
        'palee_schema: 1',
        'title: Systems',
        'depends_on: [T-LAB]',
        '---',
        '',
        '# Systems',
        '',
      ].join('\n'),
      'MODULES/01-foundations/02-lab.md': [
        '---',
        'palee_id: T-LAB',
        'palee_schema: 1',
        'title: Lab',
        'depends_on: [T-SYS]',
        '---',
        '',
        '# Lab',
        '',
      ].join('\n'),
      'MODULES/02-linux/01-kern.md': '# Kernel\n',
    });

    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(result.status, 3, `expected exit 3, got ${result.status}: ${result.stdout}`);
    // Paths, with the id kept alongside for cross-referencing validate output.
    assert.match(result.stderr, /MODULES\/01-foundations\/01-sys\.md \(T-SYS\)/);
    assert.match(result.stderr, /MODULES\/01-foundations\/02-lab\.md \(T-LAB\)/);
    assert.match(result.stderr, /palee validate/);
    // The loop is authored data, not something the flag invented.
    assert.match(result.stderr, /pre-existing vault dependencies, not chain-synthesized/);
    assert.doesNotMatch(result.stdout, /Successfully adopted/);
    assert.strictEqual(
      parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MODULES/02-linux/01-kern.md'), 'utf8'))
        .frontmatter?.palee_id,
      undefined,
      'zero writes on a cycle'
    );
  });

  // #73 review item 5 + PAL-205-B7. The warning used to say the predecessor
  // "is out of scope", which sent users to the wrong debug path — the
  // predecessor IS in scope, it simply has no `palee_id` that `loadTopics`
  // could resolve (here: a numeric frontmatter id, which the batch scan accepts
  // and the loader rejects).
  //
  // B7 supersedes the diagnostic itself: an unsatisfiable predecessor is now
  // caught at classification time and reported as a counted Tier-0 skip, so it
  // can never silently block whatever chains after it. The assertions item 5
  // existed to protect (accurate wording, exit 0, dependent still adopts with an
  // empty depends_on) are all kept.
  test('unresolvable chain predecessor is a counted Tier-0 skip, not a silent block', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-foundations/01-broken.md': [
        '---',
        'palee_id: 12345',
        'palee_schema: 1',
        'title: Broken',
        'depends_on: []',
        '---',
        '',
        '# Broken',
        '',
      ].join('\n'),
      'MODULES/01-foundations/02-next.md': '# Next\n',
    });

    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '--verbose', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Invalid palee_id: 1 notes \(not adopted, not chained\)/);
    assert.match(
      result.stdout,
      /palee_id is not a usable string \(B7\):[\s\S]*MODULES\/01-foundations\/01-broken\.md/
    );
    assert.doesNotMatch(result.stdout, /is out of scope/);
    // The dependent note still adopts, with an empty depends_on as promised.
    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-foundations/02-next.md'), []);
    // The unsatisfiable note is left exactly as found: never rewritten.
    assert.strictEqual(
      parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MODULES/01-foundations/01-broken.md'), 'utf8'))
        .frontmatter?.palee_id,
      12345,
      'an invalid palee_id is reported, not repaired in place'
    );
  });
});
