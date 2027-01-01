import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';
import {
  freshVault,
  dependsOn,
  dependsOnSource,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Over-cap severing: a note skipped after the plan named it must not leave a
 * dangling edge behind, and the dry-run plan must not promise an edge the
 * write severs.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-overcap-sever-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  // #565 P1-10 review: under `--auto-chain` a note receives its id and joins the
  // chain before its composed content is checked, so a note in the ~265-byte band
  // below the read cap is dropped *after* its successor was planned to depend on
  // it. The successor was then written with a `depends_on` naming an id no file
  // carries — a success report over a topic that had just left `palee plan`.
  //
  // Both streams are needed here: the skip and the severed edges are reported on
  // stderr while the run still exits 0, so the two are concatenated below.
  test('an over-cap predecessor is severed from the note that chained onto it', () => {
    // 524240 bytes of body: under the 524288 ceiling, inside the band the managed
    // keys need, so the source is adoptable and only the result is not.
    const overCapBody = `# Two\n\n${'x'.repeat(524240)}`;
    assert.ok(Buffer.byteLength(overCapBody, 'utf8') < 524288, 'the fixture must start under the cap');
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-first.md': '# One\n\nfirst\n',
      'MODULES/02-big.md': overCapBody,
      'MODULES/03-third.md': '# Three\n\nthird\n',
    });

    const result = spawnSync(process.execPath, [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '-y'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PALEE_CONFIG_DIR: configDir },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    const output = (result.stdout ?? '') + (result.stderr ?? '');
    assert.strictEqual(result.status, 0, `a skipped note must not fail the batch: ${output}`);

    // The over-cap note is left exactly as it was: no id, no managed keys.
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, 'MODULES/02-big.md'), 'utf8'),
      overCapBody,
      'the over-cap result was never written'
    );
    assert.match(output, /would have crossed the 524288 byte read cap/, 'the skip is named as before');

    // The successor is written without the id it can never resolve.
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/03-third.md'),
      [],
      'a planned edge naming a skipped note must be severed before the write'
    );
    assert.strictEqual(
      dependsOnSource(vaultDir, 'MODULES/03-third.md'),
      undefined,
      'an emptied list carries no provenance label'
    );
    assert.match(
      output,
      /planned dependency edge\(s\) named a skipped note and were removed/,
      `the severed edge must be disclosed: ${output}`
    );
    assert.match(
      output,
      /Auto-chained: 0 dependency edges wired across 2 notes\./,
      `the edge tally must count what was written, not what was planned: ${output}`
    );
  });

  // The boundary of the severing: a skipped note nothing points at still costs
  // only its own adoption, exactly as it did before the fix.
  test('an over-cap tail is skipped without severing anything', () => {
    const overCapBody = `# Two\n\n${'x'.repeat(524240)}`;
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-first.md': '# One\n\nfirst\n',
      'MODULES/02-big.md': overCapBody,
    });

    const result = spawnSync(process.execPath, [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '-y'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PALEE_CONFIG_DIR: configDir },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    const output = (result.stdout ?? '') + (result.stderr ?? '');
    assert.strictEqual(result.status, 0, output);
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'MODULES/02-big.md'), 'utf8'), overCapBody);
    assert.deepStrictEqual(dependsOn(vaultDir, 'MODULES/01-first.md'), [], 'the head keeps no edge');
    assert.doesNotMatch(
      output,
      /named a skipped note/,
      'nothing depended on the skipped note, so nothing was severed'
    );
  });

  // The other half of the same defect: the plan is printed and confirmed before the
  // write, so a result-cap verdict taken only at write time approves edges that never
  // land. The verdict is now projected from the scanned bytes before the plan prints.
  test('the dry-run plan drops an over-cap predecessor before it is confirmed', () => {
    const overCapBody = `# Two\n\n${'x'.repeat(524240)}`;
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-first.md': '# One\n\nfirst\n',
      'MODULES/02-big.md': overCapBody,
      'MODULES/03-third.md': '# Three\n\nthird\n',
    });

    const dry = spawnSync(
      process.execPath,
      [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '--dry-run'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, PALEE_CONFIG_DIR: configDir },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: CLI_SPAWN_TIMEOUT_MS,
      }
    );
    const dryOut = (dry.stdout ?? '') + (dry.stderr ?? '');
    assert.strictEqual(dry.status, 0, dryOut);
    assert.match(
      dryOut,
      /Skipped 1 note\(s\) that would have crossed the 524288 byte read cap/,
      `the skip must be disclosed before the plan is approved: ${dryOut}`
    );
    assert.doesNotMatch(
      dryOut,
      /03-third\.md depends on 02-big\.md/,
      `the approved plan must not promise an edge the write severs: ${dryOut}`
    );
    assert.match(dryOut, /03-third\.md \(chain head\)/, 'the successor is previewed as a head');
    assert.match(
      dryOut,
      /Planned dependency chain \(0 edges to write\)/,
      `and the plan says so: ${dryOut}`
    );
    assert.match(
      dryOut,
      /Auto-chain:\s+enabled \(strict tier .* 0 edge\(s\) written: 0 numbered, 0 toc\)/,
      `the pre-gate count must be the written count, not the planned one: ${dryOut}`
    );
    // A dry run writes nothing, and the commit that follows agrees with the plan.
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, 'MODULES/02-big.md'), 'utf8'),
      overCapBody,
      'the dry run wrote nothing'
    );

    const commit = spawnSync(
      process.execPath,
      [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '-y'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, PALEE_CONFIG_DIR: configDir },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: CLI_SPAWN_TIMEOUT_MS,
      }
    );
    assert.strictEqual(commit.status, 0, (commit.stdout ?? '') + (commit.stderr ?? ''));
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/03-third.md'),
      [],
      'the committed graph is the one the dry run printed'
    );
  });

  // A severed list is still a planned list. A prose declaration outranks the note's
  // own frontmatter `depends_on` (#258's precedence), so once the declared target is
  // projected out the plan for that note is empty — and a composer that treats empty
  // as "no plan" would write back a gate the approved plan had just removed.
  test('an emptied chain does not resurrect the note frontmatter depends_on', () => {
    const overCapBody = `# Two\n\n${'x'.repeat(524240)}`;
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-first.md': '# One\n\nfirst\n',
      'MODULES/02-big.md': overCapBody,
      'MODULES/03-third.md': [
        '---',
        'depends_on: [T-hand-authored]',
        '---',
        '',
        '# Three',
        '',
        '## Prerequisites',
        '',
        '- [[MODULES/02-big]]',
        '',
        'third',
      ].join('\n'),
    });

    const result = spawnSync(
      process.execPath,
      [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '-y'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, PALEE_CONFIG_DIR: configDir },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: CLI_SPAWN_TIMEOUT_MS,
      }
    );
    const output = (result.stdout ?? '') + (result.stderr ?? '');
    assert.strictEqual(result.status, 0, output);
    assert.match(output, /03-third\.md" → "MODULES\/02-big\.md/, 'the severed edge is disclosed');
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/03-third.md'),
      [],
      'the severed list stays empty; the frontmatter gate is not a fallback'
    );
    assert.strictEqual(
      dependsOnSource(vaultDir, 'MODULES/03-third.md'),
      undefined,
      'an emptied list carries no provenance label'
    );
  });

  // #655 — the preview pruned by display path while the write pruned by id. A
  // hand-authored dependency naming an id that resolves to no note is stored as
  // that id; when the string happens to equal a dropped note's path, the preview
  // dropped the edge while the written file kept it.
  test('a dangling id that reads like a dropped note path survives preview and write (#655)', () => {
    const overCapBody = `# Two\n\n${'x'.repeat(524240)}`;
    const { vaultDir, configDir } = freshVault({
      'MODULES/01-first.md': '# One\n\nfirst\n',
      'MODULES/02-big.md': overCapBody,
      'MODULES/03-third.md': [
        '---',
        'depends_on: [MODULES/02-big.md]',
        '---',
        '',
        '# Three',
        '',
        'third',
        '',
      ].join('\n'),
    });

    const dry = spawnSync(
      process.execPath,
      [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '--dry-run'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, PALEE_CONFIG_DIR: configDir },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: CLI_SPAWN_TIMEOUT_MS,
      }
    );
    const dryOut = (dry.stdout ?? '') + (dry.stderr ?? '');
    assert.strictEqual(dry.status, 0, dryOut);
    assert.match(
      dryOut,
      /03-third\.md depends on MODULES\/02-big\.md/,
      `the preview must keep the edge the write stores:\n${dryOut}`
    );

    const run = spawnSync(
      process.execPath,
      [...PALEE_ARGV, 'adopt', 'MODULES', '--auto-chain', '-y'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, PALEE_CONFIG_DIR: configDir },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: CLI_SPAWN_TIMEOUT_MS,
      }
    );
    assert.strictEqual(run.status, 0, (run.stdout ?? '') + (run.stderr ?? ''));
    assert.deepStrictEqual(
      dependsOn(vaultDir, 'MODULES/03-third.md'),
      ['MODULES/02-big.md'],
      'the written dependency is the dangling id the preview printed'
    );
  });
});
