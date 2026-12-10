import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { runCLI, withConsoleCaptureAsync } from './harness';
import { parseFrontmatter } from '../src/storage/frontmatter';

/**
 * Fixtures shared by the split `cli-migrate-relabel-ties-*` suites.
 *
 * @remarks
 * Each suite owns one temp root (created in its `before`, removed in its
 * `after`) and points {@link freshVault} at it through {@link setFixtureRoot},
 * so the test bodies keep the `freshVault(files)` call shape of the
 * single-file suite.
 *
 * Relies on `node:test`'s default process isolation — one test file per worker —
 * so the module-level root is never shared between concurrently running suites.
 */

let fixtureRoot = '';

/** Creates the temp root a suite's vaults live under. */
export function createFixtureRoot(prefix = 'palee-relabel-ties-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Points {@link freshVault} at this suite's temp root. */
export function setFixtureRoot(dir: string): void {
  fixtureRoot = dir;
}

/** Removes a suite's temp root and forgets it. */
export function removeFixtureRoot(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  if (fixtureRoot === dir) fixtureRoot = '';
}

/** Collects console.log/console.error lines, exactly as the original helper did. */
export function withCapturedOutput(run: () => Promise<void>): Promise<string> {
  return withConsoleCaptureAsync(async (capture) => {
    await run();
    return capture.text();
  });
}

/**
 * Writes hand-made pre-#234 frontmatter into a temp vault and points a temp
 * config at it, so the tests exercise stored state `adopt` would never write.
 *
 * @param files - Vault-relative paths to note contents
 * @returns The vault and config directories for the CLI to run against
 *
 * @remarks
 * The vault is returned canonicalized (`realpathSync`): the loader walks
 * from a resolved root, so on a machine whose temp dir passes through a
 * symlink (macOS `/var` → `/private/var`) the walked note paths would
 * otherwise never `===` a path joined onto the unresolved temp dir — and
 * the `fs`-patching tests below compare exactly that. The config directory
 * holds the `config.json` fixture directly: pointing the CLI at the vault is
 * setup, not behaviour under test, so it costs no child process.
 */
export function freshVault(files: Record<string, string>): { vaultDir: string; configDir: string } {
  const vaultDir = fs.realpathSync(fs.mkdtempSync(path.join(fixtureRoot, 'vault-')));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(vaultDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const configDir = fs.mkdtempSync(path.join(fixtureRoot, 'cfg-'));
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ vaultPath: vaultDir }, null, 2),
    'utf8'
  );
  return { vaultDir, configDir };
}

/** An adopted note as an older build wrote it: an explicit id, deps and label. */
export function storedNote(id: string, title: string, deps: string[], source: string): string {
  return [
    '---',
    `palee_id: ${id}`,
    'palee_schema: 1',
    `title: ${title}`,
    `difficulty: beginner`,
    `depends_on: [${deps.join(', ')}]`,
    `depends_on_source: ${source}`,
    'topic_mastery: 0',
    '---',
    '',
    `# ${title}`,
    '',
  ].join('\n');
}

/**
 * Reads one note's frontmatter back through the same parser the vault uses.
 *
 * @param vaultDir - The temp vault root
 * @param rel - Vault-relative note path
 * @returns The parsed frontmatter, or null when the note has none
 */
export function frontmatterOf(vaultDir: string, rel: string): Record<string, unknown> | null {
  return parseFrontmatter(fs.readFileSync(path.join(vaultDir, rel), 'utf8')).frontmatter;
}

/**
 * Returns the ids `palee plan` currently considers ready to learn.
 *
 * @param configDir - The temp config pointing at the vault under test
 * @returns Ids on the ready list, so gating is asserted as state, not assumed
 */
export function readyIds(configDir: string): string[] {
  const result = runCLI(['plan', '--json'], configDir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const payload = JSON.parse(result.stdout) as { ready_to_learn: { id: string }[] };
  return payload.ready_to_learn.map((t) => t.id);
}

/** `02-a` and `02-b` carry the same number, so only the alphabet ordered them. */
export const tiedPair = {
  'm/02-a.md': storedNote('T-a', 'First of the pair', [], 'numbered'),
  'm/02-b.md': storedNote('T-b', 'Second of the pair', ['T-a'], 'numbered'),
};
