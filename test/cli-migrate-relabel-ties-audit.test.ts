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
 * The audit and its preview: naming a stored tie, demoting it under
 * --relabel-ties, the dry run blast radius, and idempotence.
 *
 * @remarks
 * Split from `test/cli-migrate-relabel-ties.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/migrate-relabel-ties-helpers.ts`.
 */

describe('CLI Migrate stored tie labels (PAL-205 #237)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-relabel-ties-audit-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('the audit names a stored tie and writes nothing without the flag', () => {
    const { vaultDir, configDir } = freshVault(tiedPair);
    const before = fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8');

    const result = runCLI(['migrate'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Prerequisite labels:\s+1 note/, `the tie must be reported:\n${result.stdout}`);
    assert.match(result.stdout, /m[\\/]02-b\.md → m\/02-a\.md/);
    assert.match(result.stdout, /palee migrate --relabel-ties/);
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8'), before,
      'a scan must not touch the note');
  });

  test('--relabel-ties demotes the label and unlocks the note', () => {
    const { vaultDir, configDir } = freshVault(tiedPair);
    const storedBefore = frontmatterOf(vaultDir, 'm/02-b.md');

    // Gated first, so the unlock is a change of state rather than an assumption.
    assert.ok(!readyIds(configDir).includes('T-b'), 'the stored `numbered` edge must gate before');

    const result = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Relabelled 1 of 1 notes/);

    const fm = frontmatterOf(vaultDir, 'm/02-b.md');
    assert.strictEqual(fm?.depends_on_source, 'tie', 'the label must now read `tie`');
    assert.deepStrictEqual(fm?.depends_on, ['T-a'], 'depends_on must be untouched');
    assert.ok(readyIds(configDir).includes('T-b'), 'a tie must not hold the note off the ready list');

    // The pass is label-only: every other key the older build stored must come
    // back unchanged, or this is a rewrite wearing a small name.
    const onlyLabelChanged = Object.entries({ ...(fm as Record<string, unknown>) })
      .filter(([key]) => key !== 'depends_on_source')
      .sort(([a], [b]) => a.localeCompare(b));
    const storedRest = Object.entries({ ...(storedBefore as Record<string, unknown>) })
      .filter(([key]) => key !== 'depends_on_source')
      .sort(([a], [b]) => a.localeCompare(b));
    assert.deepStrictEqual(onlyLabelChanged, storedRest,
      'palee_id, schema, title, difficulty, depends_on and mastery must all survive untouched');
  });

  test('--dry-run reports the blast radius and writes nothing', () => {
    const { vaultDir, configDir } = freshVault(tiedPair);
    const before = fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8');

    const result = runCLI(['migrate', '--relabel-ties', '--dry-run'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Prerequisite labels:\s+1 note/, `the audit must still run:\n${result.stdout}`);
    assert.match(result.stdout, /Dry run: would relabel 1 note/);
    assert.doesNotMatch(result.stdout, /Relabelled /, 'a dry run must not claim to have written');
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'm', '02-b.md'), 'utf8'), before,
      '--dry-run writes nothing, even beside --relabel-ties');
    assert.ok(!readyIds(configDir).includes('T-b'), 'and so the note stays gated');
  });

  test('a second run finds nothing left to relabel', () => {
    const { configDir } = freshVault(tiedPair);
    runCLI(['migrate', '--relabel-ties'], configDir);
    const again = runCLI(['migrate', '--relabel-ties'], configDir);
    assert.strictEqual(again.status, 0, again.stdout + again.stderr);
    assert.doesNotMatch(again.stdout, /Prerequisite labels:/, 'the pass must be idempotent');
  });
});
