import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { runCLI } from './harness';
import {
  freshVault,
  idToPath,
  dependsOn,
  proseWithHeading,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Tier-0 hygiene on both the --auto-chain and plain batch scans: repo-meta
 * noise, translation copies, README classification, and the filter reporting
 * that accounts for every dropped note.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-hygiene-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  // PAL-205-B1..B6: Tier-0 hygiene must keep repo noise, translation copies and
  // phase subtrees out of the written graph, and say so on the dry-run screen.
  test('Tier-0 hygiene excludes noise from the plan and reports per-rule counts', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/LICENSE.md': '# License\n',
      'MODULES/translations/01-setup.es.md': '# Copia\n',
      'MODULES/01-foundations/01-setup.md': '# Setup\n',
      'MODULES/01-foundations/02-first-app.md': '# First app\n',
      'MODULES/01-foundations/for-teachers.md': '# Teachers\n',
      'MODULES/01-foundations/solutions/01-solution.md': '# Solution\n',
    });

    const dry = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run', '--verbose'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Tier-0 hygiene:/);
    assert.match(dry.stdout, /Backbone:\s+\d+ notes \(may gate the chain\)/);
    assert.match(dry.stdout, /Leaves:\s+\d+ notes \(attached, never gate\)/);
    assert.match(dry.stdout, /Phase subtrees: 1 notes collapsed to leaves/);
    assert.match(
      dry.stdout,
      /Skipped by Tier-0 hygiene \(translation\):[\s\S]*translations\/01-setup\.es\.md/
    );

    const run = runCLI(['adopt', 'MODULES', '--auto-chain', '-y'], configDir);
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);

    // path -> id, derived from the canonical id -> path map.
    const idOf = (rel: string): string => {
      for (const [id, p] of idToPath(vaultDir)) {
        if (p === rel) return id;
      }
      return `missing:${rel}`;
    };
    const adoptedPaths = new Set(idToPath(vaultDir).values());

    assert.ok(adoptedPaths.has('MODULES/01-foundations/01-setup.md'));
    assert.ok(adoptedPaths.has('MODULES/01-foundations/02-first-app.md'));
    assert.ok(adoptedPaths.has('MODULES/01-foundations/for-teachers.md'), 'a leaf is still adopted');
    assert.ok(adoptedPaths.has('MODULES/01-foundations/solutions/01-solution.md'));

    // The gating spine is lesson -> lesson only.
    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-foundations/01-setup.md'), []);
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/01-foundations/02-first-app.md'),
      [idOf('MODULES/01-foundations/01-setup.md')]
    );

    // Nothing may gate the chain off a leaf or a phase subtree.
    const gating = new Set<string>();
    for (const rel of adoptedPaths) {
      for (const dep of dependsOn(vaultDir, rel)) gating.add(dep);
    }
    assert.ok(!gating.has(idOf('MODULES/01-foundations/for-teachers.md')));
    assert.ok(!gating.has(idOf('MODULES/01-foundations/solutions/01-solution.md')));
  });

  // Coverage must never be thrown away silently: when hygiene filters remove
  // everything, the screen still has to account for every scanned file.
  test('hygiene accounts for every note even when nothing survives to chain', () => {
    const { configDir } = freshVault({
      'MODULES/LICENSE.md': '# License\n',
      'MODULES/translations/README.es.md': '# Copia\n',
    });

    const dry = runCLI(['adopt', 'MODULES', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Ready to Adopt:\s+0 notes/);
    assert.match(dry.stdout, /Tier-0 hygiene:/);
    assert.match(dry.stdout, /Skipped \(meta\): 1 notes/);
    assert.match(dry.stdout, /Skipped \(translations\): 1 notes/);
    assert.match(dry.stdout, /Excluded total: 2 notes/);
    assert.match(dry.stdout, /Nothing left to chain/);
  });

  // ── PAL-205-C: full tier TOC composition, --chain-tier strict|full, depends_on_source ──

  // #298 - the same Tier-0 pass scopes a plain batch adoption. Before this,
  // `adopt --all` adopted translation copies and templates as first-class
  // topics while the identical scan with --auto-chain skipped them, so a
  // wiring flag silently changed which notes entered the vault.
  test('Tier-0 hygiene scopes a plain batch adoption, not only --auto-chain (#298)', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-foundations/01-setup.md': '# Setup\n',
      'MODULES/02-advanced/02-next.md': '# Next\n',
      'MODULES/translations/01-setup.es.md': '# Copia\n',
      'MODULES/template.md': '# Starter\n',
      'MODULES/LICENSE.md': '# MIT\n',
    });

    const dry = runCLI(['adopt', 'MODULES', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Ready to Adopt:\s+2 notes/);
    assert.match(dry.stdout, /Skipped \(meta\): 1 notes/);
    assert.match(dry.stdout, /Skipped \(translations\): 1 notes/);
    assert.match(dry.stdout, /Skipped \(template\): 1 notes/);
    assert.match(dry.stdout, /Excluded total: 3 notes/);
    assert.match(dry.stdout, /Not adopted\. To keep one anyway, adopt it directly/);

    // An explicit include narrows the scan; it does not re-admit a note that
    // Tier-0 excludes. Single-file adoption remains the override.
    const included = runCLI(
      ['adopt', 'MODULES', '--include', '**/*.md', '--dry-run'],
      configDir
    );
    assert.strictEqual(included.status, 0, included.stdout + included.stderr);
    assert.match(included.stdout, /Ready to Adopt:\s+2 notes/);
    assert.match(included.stdout, /Excluded total: 3 notes/);

    const run = runCLI(['adopt', 'MODULES', '-y'], configDir);
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.deepStrictEqual(
      [...idToPath(vaultDir).values()].sort(),
      ['MODULES/01-foundations/01-setup.md', 'MODULES/02-advanced/02-next.md'],
      'only the two lessons are adopted'
    );

    const single = runCLI(['adopt', 'MODULES/translations/01-setup.es.md'], configDir);
    assert.strictEqual(single.status, 0, single.stdout + single.stderr);
    assert.ok(
      [...idToPath(vaultDir).values()].includes('MODULES/translations/01-setup.es.md'),
      'single-file adoption is still the deliberate override'
    );
  });

  // #703 — Docsify navigation files (_navbar.md, _sidebar.md) are repo
  // scaffolding; both batch modes must skip them as meta, while the
  // unnumbered for-teachers.md sibling stays an eligible leaf.
  test('Docsify navigation files are excluded from both batch adoption modes (#703)', () => {
    const { vaultDir, configDir } = freshVault({
      '01-foundations/01-setup.md': '# Setup\n\nStudy how the runtime works.\n',
      '01-foundations/for-teachers.md': '# For Teachers\n\nInstructor-only classroom notes.\n',
      '_navbar.md': '* [Home](/)\n',
      '_sidebar.md': '* [Setup](01-foundations/01-setup.md)\n',
      'CONTRIBUTING.md': '# Contributing\n\nHow to submit changes.\n',
    });

    const plain = runCLI(['adopt', '--all', '--dry-run', '--verbose'], configDir);
    assert.strictEqual(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /Ready to Adopt:\s+2 notes/);
    assert.match(plain.stdout, /Skipped \(meta\): 3 notes/);
    for (const nav of ['_navbar.md', '_sidebar.md']) {
      assert.match(plain.stdout, new RegExp(`! ${nav}`), `${nav} must be reported under repo-meta`);
      assert.ok(!plain.stdout.includes(`+ ${nav}`), `${nav} must not be staged`);
    }

    const chained = runCLI(['adopt', '--all', '--dry-run', '--verbose', '--auto-chain'], configDir);
    assert.strictEqual(chained.status, 0, chained.stdout + chained.stderr);
    assert.match(chained.stdout, /Ready to Adopt:\s+2 notes/);
    assert.match(chained.stdout, /Skipped \(meta\): 3 notes/);
    assert.match(chained.stdout, /Backbone:\s+1 notes/);
    assert.match(chained.stdout, /Leaves:\s+1 notes/, 'for-teachers.md stays a leaf');
    for (const nav of ['_navbar.md', '_sidebar.md']) {
      assert.match(chained.stdout, new RegExp(`! ${nav}`), `${nav} must be reported under repo-meta`);
      assert.ok(!chained.stdout.includes(`+ ${nav}`), `${nav} must not be staged`);
    }

    const applied = runCLI(['adopt', '--all', '-y'], configDir);
    assert.strictEqual(applied.status, 0, applied.stdout + applied.stderr);
    assert.deepStrictEqual(
      [...idToPath(vaultDir).values()].sort(),
      ['01-foundations/01-setup.md', '01-foundations/for-teachers.md'],
      'only the lesson and its unnumbered sibling are adopted'
    );
  });

  test('a plain batch skips README while --auto-chain keeps it as backbone', () => {
    const { configDir } = freshVault({
      'README.md': '# Course\n',
      'guide/01-a.md': '# A\n',
    });

    const plain = runCLI(['adopt', '--all', '--dry-run'], configDir);
    assert.strictEqual(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /Ready to Adopt:\s+1 notes/);
    assert.match(plain.stdout, /Skipped \(meta\): 1 notes/, 'the plain scan keeps #442 behavior');

    const chained = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(chained.status, 0, chained.stdout + chained.stderr);
    assert.match(chained.stdout, /Ready to Adopt:\s+2 notes/, 'README stays a chain backbone');
    // Adoption alone cannot tell backbone from leaf: both reach `Ready to
    // Adopt`. The planner's own count is what pins the classification.
    assert.match(
      chained.stdout,
      /Backbone:\s+2 notes \(may gate the chain\)/,
      'README is classified backbone, not just adopted'
    );
  });

  test('a plain batch adopts a README whose body is the lesson (#545)', () => {
    // A lesson-body repo: the prose lives in README.md, as in
    // microsoft/Web-Dev-For-Beginners, where each module is ~3800 words.
    const lessonBody = Array.from({ length: 380 }, () => 'Lesson prose about the topic at hand.').join('\n\n');
    const { vaultDir, configDir } = freshVault({
      '2-js-basics/1-data-types/README.md': `# Data Types\n\n${lessonBody}\n`,
      '2-js-basics/1-data-types/02-homework.md': '# Homework\n',
    });

    const plain = runCLI(['adopt', '--all', '--dry-run'], configDir);
    assert.strictEqual(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(
      plain.stdout,
      /Ready to Adopt:\s+2 notes/,
      'a lesson-sized README is curriculum, not repo meta'
    );
    assert.doesNotMatch(plain.stdout, /Skipped \(meta\)/, 'the README is no longer skipped by hygiene');

    const applied = runCLI(['adopt', '--all', '-y'], configDir);
    assert.strictEqual(applied.status, 0, applied.stdout + applied.stderr);
    assert.ok(
      [...idToPath(vaultDir).values()].includes('2-js-basics/1-data-types/README.md'),
      'the lesson README is written as a topic, not just previewed'
    );
  });

  // The threshold is measured on the Markdown body. Frontmatter is metadata, so a
  // heavily-tagged navigation page must not clear it on its own words.
  test('frontmatter words do not make a navigation README lesson-sized (#545)', () => {
    const metadataWords = Array.from({ length: 220 }, () => 'metadata').join(' ');
    const { configDir } = freshVault({
      'README.md': `---\ntitle: Course Index\ndescription: ${metadataWords}\n---\n# Course\n\n- [Lesson 1](guide/01.md)\n`,
      'guide/01.md': '# Lesson One\n',
    });

    const dry = runCLI(['adopt', '--all', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Ready to Adopt:\s+1 notes/, 'the navigation README stays out of the batch');
    assert.match(dry.stdout, /Skipped \(meta\): 1 notes/);
  });

  test('a README one body word below the lesson threshold stays repo-meta (#545 review)', () => {
    // 199 body tokens: below `README_LESSON_MIN_WORDS`, so the name-only skip stands.
    const { configDir } = freshVault({
      'README.md': proseWithHeading(197),
      'guide/01.md': '# Lesson One\n',
    });

    const dry = runCLI(['adopt', '--all', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Skipped \(meta\): 1 notes/, '199 body words does not clear the threshold');
    assert.match(dry.stdout, /Ready to Adopt:\s+1 notes/);
  });

  test('a README at exactly the lesson threshold is adopted (#545 review)', () => {
    // 200 body tokens: the documented rule is "at or above", so this is the first
    // prose length the plain batch must take, and it must take it for real.
    const { vaultDir, configDir } = freshVault({
      'README.md': proseWithHeading(198),
      'guide/01.md': '# Lesson One\n',
    });

    const dry = runCLI(['adopt', '--all', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Ready to Adopt:\s+2 notes/, 'exactly 200 body words clears the threshold');
    assert.doesNotMatch(dry.stdout, /Skipped \(meta\)/, 'and the README is not counted as repo-meta');

    const run = runCLI(['adopt', '--all', '-y'], configDir);
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.ok(
      [...idToPath(vaultDir).values()].includes('README.md'),
      'the threshold README is written as a topic, not only previewed'
    );
  });

  // #298 moved the hygiene report onto the plain batch too, so a note the learner
  // dropped with `--tag` must still be accounted for by the filter that dropped
  // it. The witness here is a note Tier-0 would adopt: a template as the witness
  // would keep the assertion green even if `--tag` stopped filtering.
  test('a --tag mismatch is attributed to the tag filter, not to Tier-0 hygiene', () => {
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-alpha.md': '---\ntags:\n  - type/concept\n---\n# Alpha\n',
      'MODULES/02-beta.md': '---\ntags:\n  - type/reference\n---\n# Beta\n',
    });

    const dry = runCLI(['adopt', 'MODULES', '--tag', 'type/concept', '--dry-run'], configDir);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Ready to Adopt:\s+1 notes/);
    assert.match(dry.stdout, /Excluded \(Tag\):\s+1 notes/);
    assert.doesNotMatch(dry.stdout, /Tier-0 hygiene:/, 'nothing in this scope is a hygiene skip');

    const run = runCLI(['adopt', 'MODULES', '--tag', 'type/concept', '-y'], configDir);
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.deepStrictEqual(
      [...idToPath(vaultDir).values()].sort(),
      ['MODULES/01-alpha.md'],
      'the untagged note stays out because --tag dropped it'
    );
  });

  // `--include` narrows the scan and never re-admits what the classifier excludes.
  // Naming `**/*.md` matches every file, so it pins only the second half; naming a
  // subset, and naming the excluded path itself, pins both halves at once.
  test('--include narrows the scan yet cannot re-admit a hygiene exclusion', () => {
    const { configDir } = freshVault({
      'MODULES/01-a.md': '# A\n',
      'MODULES/02-b.md': '# B\n',
      'MODULES/translations/01-a.es.md': '# Copia\n',
    });

    const dry = runCLI(
      ['adopt', 'MODULES', '--include', 'MODULES/translations/*.md', '--dry-run'],
      configDir
    );
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Total Scanned:\s+3 files/, 'the scan still saw every note');
    assert.match(dry.stdout, /Excluded \(Pattern\):\s+2 notes/, 'the include narrowed the set');
    assert.match(dry.stdout, /Skipped \(translations\): 1 notes/);
    assert.match(
      dry.stdout,
      /Ready to Adopt:\s+0 notes/,
      'naming an excluded path deliberately does not adopt it'
    );
  });
});
