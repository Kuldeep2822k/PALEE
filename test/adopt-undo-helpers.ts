import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert';

/**
 * Fixtures shared by the split `cli-adopt-undo-*` suites.
 *
 * @remarks
 * Each suite calls {@link startUndoSuite} in its `before` and
 * {@link stopUndoSuite} in its `after`; the module-level `vaultDir` lets the
 * note helpers keep the signatures they had when they closed over the
 * single-file describe's `vaultDir`.
 *
 * Relies on `node:test`'s default process isolation — one test file per worker —
 * so the module-level vault is never shared between concurrently running suites.
 */

let vaultDir = '';

/** Creates a vault + config pair and points the note helpers at it. */
export function startUndoSuite(prefix = 'palee-adopt-undo-'): { tempDir: string; vaultDir: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = path.join(tempDir, 'vault');
  fs.mkdirSync(dir, { recursive: true });
  process.env.PALEE_CONFIG_DIR = tempDir;
  fs.writeFileSync(
    path.join(tempDir, 'config.json'),
    JSON.stringify({ vaultPath: dir }, null, 2),
    'utf8'
  );
  vaultDir = dir;
  return { tempDir, vaultDir: dir };
}

/** Deletes the suite's config and vault, and restores the parent env. */
export function stopUndoSuite(tempDir: string): void {
  delete process.env.PALEE_CONFIG_DIR;
  fs.rmSync(tempDir, { recursive: true, force: true });
  vaultDir = '';
}

/** Empties the vault between tests, as the single-file suite's beforeEach did. */
export function resetUndoVault(): void {
  if (!vaultDir) throw new Error('resetUndoVault: startUndoSuite has not run');
  for (const entry of fs.readdirSync(vaultDir)) {
    fs.rmSync(path.join(vaultDir, entry), { recursive: true, force: true });
  }
}

/** Writes one note into the vault root and returns its vault-relative path. */
export function writeNote(name: string, content: string): string {
  fs.writeFileSync(path.join(vaultDir, name), content, 'utf8');
  return name;
}

/** Reads a note back out of this suite's vault by name. */
export function readNote(name: string): string {
  return fs.readFileSync(path.join(vaultDir, name), 'utf8');
}

/** SHA-256 of a file's bytes, so "unchanged" means unchanged, not "equivalent". */
export function fileDigest(absPath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

/** Digest over every byte of a tree, paths included. */
export function treeDigest(dir: string): string {
  const entries: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(child);
      } else {
        entries.push(`${path.relative(dir, child).replace(/\\/g, '/')}=${fileDigest(child)}`);
      }
    }
  };
  walk(dir);
  return crypto.createHash('sha256').update(entries.sort().join('\n')).digest('hex');
}

/** The frontmatter keys of a note, in the order they sit on disk. */
export function frontmatterKeys(content: string): string[] {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!block) return [];
  const body = block[1];
  assert.ok(body !== undefined);
  return body
    .split(/\r?\n/)
    .filter((line) => /^[A-Za-z_][\w-]*:/.test(line))
    .map((line) => line.slice(0, line.indexOf(':')));
}

/** Body text, everything after the closing fence. */
export function bodyOf(text: string): string {
  const m = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

/**
 * The keys PALEE owns, as `--undo` documents them.
 *
 * @remarks
 * Held here as a literal so a change to the strip set has to be deliberate, and
 * paired with `the owned set is exactly what adoption writes`, which derives the
 * written set from a real adoption's frontmatter diff rather than from this list.
 */
export const OWNED = [
  'palee_id',
  'palee_schema',
  'difficulty',
  'depends_on',
  'topic_mastery',
  'assessed_at',
  'conceptual',
  'practical',
  'debug',
  'feynman',
  'ease_factor',
  'interval_days',
  'repetition',
  'lapses',
  'last_quality',
  'last_reviewed_at',
  'due_at',
  'depends_on_source',
];

export const HUMAN_NOTE = [
  '---',
  '# a standalone comment about this file, mine',
  'author: Ada Lovelace          # aligned trailing comment, mine',
  'title: Recursion',
  'tags:',
  '  - cs/recursion',
  '  - lecture',
  'review_by: 2026-11-01',
  'my_block: |',
  '  free text I keep in the frontmatter',
  '  # not a comment, part of the block scalar',
  '---',
  '',
  '# Recursion',
  '',
  'Body prose that happens to contain fence-like lines:',
  '',
  '```',
  '# a heading inside a fence',
  '---',
  '```',
  '',
  '- [ ] read chapter 4',
  '',
].join('\n');
