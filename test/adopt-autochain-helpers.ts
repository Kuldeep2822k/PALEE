import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { parseFrontmatter } from '../src/storage/frontmatter';

/**
 * Fixtures shared by the split `cli-adopt-autochain-*` suites.
 *
 * @remarks
 * Each suite owns one temp root (created in its `before`, removed in its
 * `after`) and points {@link freshVault} at it through {@link setFixtureRoot}.
 * Keeping the root module-local is what lets every test body stay exactly as it
 * was written in the single-file suite, where `freshVault` closed over the
 * describe's `tempDir`.
 *
 * Relies on `node:test`'s default process isolation — one test file per worker —
 * so the module-level root is never shared between concurrently running suites.
 */

let fixtureRoot = '';

/** Creates the temp root a suite's vaults live under. */
export function createFixtureRoot(prefix = 'palee-adopt-autochain-'): string {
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

/**
 * Creates a fresh vault with the given relPath -> content files and points
 * config at it.
 *
 * @remarks
 * The isolated config directory holds the `config.json` fixture directly; the
 * pointer is setup, not behaviour under test, so it is written rather than
 * spawned through `config set-vault`.
 */
export function freshVault(files: Record<string, string>): { vaultDir: string; configDir: string } {
  const vaultDir = fs.mkdtempSync(path.join(fixtureRoot, 'vault-'));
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

/** Maps palee_id -> vault-relative path for every adopted note under dir. */
export function idToPath(vaultDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.name.endsWith('.md')) {
        const { frontmatter } = parseFrontmatter(fs.readFileSync(abs, 'utf8'));
        if (frontmatter?.palee_id) {
          map.set(String(frontmatter.palee_id), path.relative(vaultDir, abs).split(path.sep).join('/'));
        }
      }
    }
  };
  walk(vaultDir);
  return map;
}

/** Reads the `depends_on` id array from a note's YAML frontmatter. */
export function dependsOn(vaultDir: string, rel: string): string[] {
  const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(vaultDir, rel), 'utf8'));
  const deps = frontmatter?.depends_on;
  return Array.isArray(deps) ? deps.map(String) : [];
}

/** YAML frontmatter of an already-adopted note with a fixed id and no deps. */
export function adoptedNote(title: string, id: string): string {
  return ['---', `palee_id: ${id}`, 'palee_schema: 1', `title: ${title}`, 'depends_on: []', '---', '', `# ${title}`, ''].join('\n');
}

/**
 * Parses a dry-run's `Planned dependency chain` section into the write plan
 * it promises: one entry per note the commit will touch.
 */
export function plannedEdges(stdout: string): { path: string; dependsOn: string | null }[] {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith('Planned dependency chain'));
  assert.ok(start >= 0, `dry-run must print a Planned dependency chain section:\n${stdout}`);
  const edges: { path: string; dependsOn: string | null }[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') {
      break;
    }
    const dep = /^ {2}• (\S+) depends on (\S+)$/.exec(line);
    if (dep) {
      const depPath = dep[1];
      const depOn = dep[2];
      assert.ok(depPath !== undefined && depOn !== undefined);
      edges.push({ path: depPath, dependsOn: depOn });
      continue;
    }
    const head = /^ {2}• (\S+) \(chain head\)$/.exec(line);
    if (head) {
      const headPath = head[1];
      assert.ok(headPath !== undefined);
      edges.push({ path: headPath, dependsOn: null });
      continue;
    }
    break;
  }
  return edges;
}

export const chainFiles: Record<string, string> = {
  'MODULES/01-foundations/01-a.md': '# A\n',
  'MODULES/01-foundations/02-b.md': '# B\n',
  'MODULES/02-linux/01-c.md': '# C\n',
  'MODULES/02-linux/lab-01.md': '# Lab\n',
};

// #545 review: the two cases above prove a 380-word README is adopted and a
// navigation page is skipped, but not where the line sits — the threshold could be
// 2000 and both would stay green, and a README of exactly 200 words was never
// exercised. `countWords` splits the trimmed body on whitespace and the heading
// costs two of those tokens, so the prose below carries the rest.
export const proseWithHeading = (proseWords: number): string =>
  `# Course\n\n${Array.from({ length: proseWords }, (_, i) => `w${i}`).join(' ')}\n`;

/** Reads the `depends_on_source` label written for a note (C5). */
export function dependsOnSource(vaultDir: string, rel: string): string | undefined {
  const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(vaultDir, rel), 'utf8'));
  const v = frontmatter?.depends_on_source;
  return typeof v === 'string' ? v : undefined;
}

/** An unnumbered curriculum: order lives only in the README enumeration. */
export const tocFiles: Record<string, string> = {
  'README.md': [
    '# Course',
    '1. [Intro](guide/intro.md)',
    '2. [Core](guide/core.md)',
    '3. [Wrap-up](guide/wrapup.md)',
    '',
  ].join('\n'),
  'guide/intro.md': '# Intro\n',
  'guide/core.md': '# Core\n',
  'guide/wrapup.md': '# Wrap\n',
};
