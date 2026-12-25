import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import { parseFrontmatter } from '../src/storage/frontmatter';
import {
  freshVault,
  chainFiles,
  tocFiles,
  createFixtureRoot,
  setFixtureRoot,
  removeFixtureRoot,
} from './adopt-autochain-helpers';

/**
 * Flag parsing and the C5 read contract: --chain-tier without
 * --auto-chain, a path that looks like a tier name, and old-reader parses of
 * depends_on_source.
 *
 * @remarks
 * Split from `test/cli-adopt-autochain.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-autochain-helpers.ts`.
 */

describe('CLI Adopt --auto-chain Integration (Issue #73, INV-46)', () => {
  let tempDir: string;

  before(() => {
    tempDir = createFixtureRoot('palee-adopt-autochain-flags-');
    setFixtureRoot(tempDir);
  });

  after(() => {
    setFixtureRoot('');
    removeFixtureRoot(tempDir);
  });

  test('unknown and removed --auto-chain tiers are usage errors (exit 2)', () => {
    const { configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', 'MODULES', '--auto-chain', '--chain-tier', 'banana', '--dry-run'], configDir);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /expects one of: strict, full/);

    const removedTier = runCLI(
      ['adopt', 'MODULES', '--auto-chain', '--chain-tier', 'toc', '--dry-run'],
      configDir
    );
    assert.strictEqual(removedTier.status, 2);
    assert.match(removedTier.stderr, /expects one of: strict, full/);
  });

  test('bare --auto-chain chains the numbered tree and leaves the TOC alone', () => {
    // The default is `strict`, not `full`: enumeration order from a listing
    // document was 76% non-prerequisites in the measured corpora, and a false
    // edge hides a note from `palee plan`. The numbered tree is measured at
    // 0.00% false, so it is what chaining alone now buys you; the README
    // enumeration has to be asked for.
    const { configDir } = freshVault(tocFiles);
    const bare = runCLI(['adopt', '--all', '--auto-chain', '--dry-run'], configDir);
    assert.strictEqual(bare.status, 0, bare.stderr);
    assert.doesNotMatch(bare.stdout, /Auto-chain:.*full tier/, 'a bare --auto-chain is not the full tier');
    assert.match(
      bare.stdout,
      /0 edges \(no numbered layout; --chain-tier strict does not read a README enumeration\) — try --chain-tier full/,
      'strict must name itself as the reason, not send the learner to palee roadmap'
    );
    assert.match(bare.stdout, /Planned dependency chain \(0 edges to write\)/);

    const asked = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '--dry-run'], configDir);
    assert.strictEqual(asked.status, 0, asked.stderr);
    assert.match(asked.stdout, /Auto-chain:.*full tier — 2 edge\(s\) written: 0 numbered, 2 toc/);
  });

  // The tier is a separate option precisely because an optional-value flag
  // takes the next token: with `--auto-chain [tier]`, the path in
  // `--auto-chain MODULES` was read as a tier and the run exited 2 having
  // adopted nothing — a form this command has always accepted.
  test('--auto-chain does not consume the adoption path that follows it', () => {
    const { vaultDir, configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', '--auto-chain', 'MODULES', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(
      parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MODULES/01-foundations/01-a.md'), 'utf8'))
        .frontmatter?.palee_id,
      'the scanned directory was adopted, not swallowed as a tier'
    );
    assert.match(result.stdout, /Auto-chain:.*strict tier/);
  });

  test('a directory named after a tier is still treated as the path', () => {
    const { vaultDir, configDir } = freshVault({
      'toc/01-a.md': '# A\n',
      'toc/02-b.md': '# B\n',
    });
    const result = runCLI(['adopt', '--auto-chain', 'toc', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(
      parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'toc/01-a.md'), 'utf8')).frontmatter
        ?.palee_id,
      'the directory called `toc` was adopted'
    );
  });

  test('--chain-tier without --auto-chain is a usage error (exit 2)', () => {
    const { configDir } = freshVault(chainFiles);
    const result = runCLI(['adopt', 'MODULES', '--chain-tier', 'strict', '--dry-run'], configDir);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /--chain-tier requires --auto-chain/);
  });

  test('C5 round trip: an old-reader parse of a depends_on_source file still loads the topic', () => {
    const { vaultDir, configDir } = freshVault(tocFiles);
    const result = runCLI(['adopt', '--all', '--auto-chain', '--chain-tier', 'full', '-y'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);
    // The old-reader contract: parseFrontmatter (unchanged since before C5)
    // must surface the palee fields and simply carry the unknown key.
    const raw = fs.readFileSync(path.join(vaultDir, 'guide/core.md'), 'utf8');
    const { frontmatter } = parseFrontmatter(raw);
    assert.ok(typeof frontmatter?.palee_id === 'string' && frontmatter.palee_id.length > 0);
    assert.ok(Array.isArray(frontmatter?.depends_on));
    assert.strictEqual(frontmatter?.depends_on_source, 'toc');
    // And a downstream command must still read the vault without tripping.
    const validate = runCLI(['validate'], configDir);
    assert.strictEqual(validate.status, 0, validate.stdout + validate.stderr);
  });
});
