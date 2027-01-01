/**
 * #565 P3-18 / overnight WS1 — contributor guidance must stay discoverable,
 * bounded and mechanically true.
 *
 * AGENTS.md is a router, not a handbook: it must stay under the 10,000-character
 * delivery cap and every path, ADR, invariant, dependency and npm script it
 * names must exist. The old checks pinned the legacy frontmatter block and a
 * literal heading, which let the file grow past the cap while the test stayed green.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const AGENTS_FILE = path.join(root, 'AGENTS.md');
const CONTRIBUTING_FILE = path.join(root, 'CONTRIBUTING.md');
const README_FILE = path.join(root, 'README.md');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  engines: { node: string };
  dependencies: Record<string, string>;
};

const AGENTS_MAX_CHARS = 10_000;
const REPO_DIRS = ['docs', 'planning', 'architecture', 'src', 'bin', 'scripts', 'test', 'examples'];
const ROOT_DOCS = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'AGENTS.md'];

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

/**
 * The cap is on the text an agent receives, and a win32 checkout stores the same
 * bytes with CRLF — 103 characters more on this file. Measure the normalised
 * length so the gate is one number everywhere instead of failing only on Windows.
 */
function deliveredLength(text: string): number {
  return text.replace(/\r\n/g, '\n').length;
}

function npmRunNames(text: string): string[] {
  return [...text.matchAll(/npm run ([^\s`|;&"'()]+)/g)].map((match) => {
    const name = match[1];
    assert.ok(name !== undefined);
    return name;
  });
}

function markdownLinks(text: string): string[] {
  return [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
    .map((match) => match[1])
    .filter((target): target is string => target !== undefined)
    .filter((target) => !/^(?:https?:|mailto:|#)/.test(target));
}

/**
 * Every repo-shaped token the file names, in prose, in backticks or in a fenced
 * block — the command block is what a truncated delivery loses first, so it
 * cannot be the one region the gate skips.
 */
function referencedRepoPaths(text: string): string[] {
  const found = new Set<string>();
  const dirs = REPO_DIRS.join('|');
  for (const match of text.matchAll(new RegExp(`(?<![\\w./-])((?:${dirs})/[\\w./-]+)`, 'g'))) {
    const target = match[1];
    assert.ok(target !== undefined);
    found.add(target.replace(/[),.;:]+$/, ''));
  }
  for (const doc of ROOT_DOCS) {
    if (text.includes(`\`${doc}\``)) found.add(doc);
  }
  return [...found];
}

function repoPathExists(target: string, allowPrefix: boolean): boolean {
  const cleaned = target.replace(/#.*$/, '').replace(/\/$/, '');
  const absolute = path.join(root, cleaned);
  if (fs.existsSync(absolute)) return true;
  if (fs.existsSync(`${absolute}.md`)) return true;
  if (!allowPrefix) return false;
  const dir = path.dirname(absolute);
  const base = path.basename(absolute);
  // Only the `docs/NN` chapter and `docs/NN-N` page shorthands may resolve by
  // prefix; a bare word such as `docs/glossary` may not.
  if (!/^\d{2}(?:-\d{1,2})?$/.test(base)) return false;
  return fs.existsSync(dir) && fs.readdirSync(dir).some((entry) => entry.startsWith(`${base}-`));
}

function referencedIds(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]).filter((id): id is string => id !== undefined);
}

/**
 * Expands every `INV-nn` reference, including the range spellings the file uses
 * (`INV-12…19`, `INV-01…INV-49`), so an interior member cannot disappear from
 * the register while the test still sees only the range endpoints.
 */
function invariantIds(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\bINV-(\d{2,3})(?:\s*(?:…|\.{3,}|-|–|—|to)\s*(?:INV-)?(\d{2,3}))?/g)) {
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    for (let value = start; value <= end; value += 1) {
      ids.add(String(value).padStart(2, '0'));
    }
  }
  return [...ids];
}

/** Every TypeScript source under `src/`, joined once so identifier lookups are cheap. */
function sourceCorpus(dir: string): string {
  let corpus = '';
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) corpus += sourceCorpus(full);
    else if (entry.name.endsWith('.ts')) corpus += read(full);
  }
  return corpus;
}

describe('contributor guidance is discoverable and mechanically true', () => {
  it('keeps AGENTS.md under the delivery cap', () => {
    // Only the root file is checked: it is the one the harness delivers. A
    // scoped AGENTS.md added later must be listed here, not assumed covered.
    const size = deliveredLength(read(AGENTS_FILE));
    assert.ok(
      size <= AGENTS_MAX_CHARS,
      `AGENTS.md is ${size} characters; the delivery cap is ${AGENTS_MAX_CHARS} — ` +
        'cut rules, or move subsystem rules to the owning doc and link it',
    );
  });

  it('keeps AGENTS.md a router, not a handbook', () => {
    const text = read(AGENTS_FILE);
    assert.ok(text.trim().length > 0, 'AGENTS.md is empty');
    assert.match(text, /10,000 characters/, 'AGENTS.md no longer states the cap it is held to');
    // A router has to point at real pages: count numbered page shorthands only,
    // so deleting the docs map cannot be satisfied by `docs/` and `docs/adr/`.
    // The floor is 12 because the repo map alone already supplies 10.
    const routed = new Set(referencedRepoPaths(text).filter((target) => /^docs\/\d{2}-\d/.test(target)));
    assert.ok(
      routed.size >= 12,
      `AGENTS.md routes to only ${routed.size} docs pages; a router has to point somewhere`,
    );
    assert.ok(!fs.readdirSync(root).includes('agent.md'), 'the old agent.md filename still exists');
  });

  it('keeps every repo path named by AGENTS.md resolvable', () => {
    const text = read(AGENTS_FILE);
    const missingLinks = markdownLinks(text).filter((target) => !repoPathExists(target, false));
    const missingShorthand = referencedRepoPaths(text).filter((target) => !repoPathExists(target, true));
    const missing = [...new Set([...missingLinks, ...missingShorthand])];
    assert.deepStrictEqual(missing, [], `AGENTS.md names missing paths: ${missing.join(', ')}`);
  });

  it('does not let prefix matching hide a broken reference', () => {
    // `docs/03-2` and `docs/09` are valid shorthands for `docs/03-2-*.md` and
    // `docs/09-*.md`; `docs/99` names no chapter, and `test/docs` is not a page.
    assert.strictEqual(repoPathExists('docs/03-2', true), true);
    assert.strictEqual(repoPathExists('docs/09', true), true);
    assert.strictEqual(repoPathExists('docs/99', true), false);
    assert.strictEqual(repoPathExists('test/docs', false), false);
  });

  it('keeps every referenced ADR on disk', () => {
    const ids = referencedIds(read(AGENTS_FILE), /\bADR-(\d{4})\b/g);
    const adrFiles = fs.readdirSync(path.join(root, 'docs/adr'));
    const missing = [...new Set(ids)].filter((id) => !adrFiles.some((file) => file.startsWith(`${id}-`)));
    assert.deepStrictEqual(missing, [], `AGENTS.md cites missing ADRs: ${missing.join(', ')}`);
  });

  it('keeps every referenced invariant in the register', () => {
    const text = read(AGENTS_FILE);
    // Catch every spelling the expander would silently skip: an en dash instead
    // of a hyphen, no hyphen at all, or a single-digit id. Ordinary prose such
    // as "the INV register" must not trip these.
    assert.doesNotMatch(
      text,
      /\bINV[^\w-]?\s?\d/,
      'AGENTS.md spells an invariant id in a form the gate cannot expand (en dash or no hyphen)',
    );
    assert.doesNotMatch(text, /\bINV-\d(?!\d)/, 'AGENTS.md uses a one-digit invariant id');
    const register = read(path.join(root, 'planning/invariants.md'));
    const missing = invariantIds(text).filter((id) => !register.includes(`**INV-${id}**`));
    assert.deepStrictEqual(missing, [], `AGENTS.md cites invariants missing from the register: ${missing.join(', ')}`);
  });

  it('keeps the stated production dependencies equal to package.json', () => {
    // One-directional checks go stale in the dangerous direction: a dependency
    // removed from package.json would still be advertised here as required.
    // Read the whole list item, not its first physical line — a wrapped bullet
    // must not read as an empty dependency list.
    const source = read(AGENTS_FILE);
    const start = source.indexOf('Production deps are');
    assert.ok(start >= 0, 'AGENTS.md no longer states the production dependencies');
    const item = source.slice(start);
    const end = item.search(/\n\s*\d+\.|\n\n/);
    const claim = end === -1 ? item : item.slice(0, end);
    const named = [...claim.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1])
      .filter((name): name is string => name !== undefined)
      .sort();
    assert.deepStrictEqual(
      named,
      Object.keys(pkg.dependencies ?? {}).sort(),
      'the production dependencies in AGENTS.md do not match package.json',
    );
  });

  it('keeps every code identifier it names still present in src/ or bin/', () => {
    // Existence of a path does not prove the symbol inside it still exists, so a
    // rename would leave AGENTS.md confidently naming something gone. Only
    // SCREAMING_SNAKE and camelCase tokens are checked: words, CLI command names
    // and shouty acronyms are prose, not symbols. `bin/` is included because
    // registration symbols (`lazyHandler`, `actionDeclaresJson`) live there.
    const tokens = [...new Set([...read(AGENTS_FILE).matchAll(/`([^`\s]+)`/g)]
      .map((match) => match[1])
      .filter((token): token is string => token !== undefined)
      .map((token) => token.replace(/\(.*$/, '')))];
    const identifiers = tokens.filter(
      (token) => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token) || /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(token),
    );
    const corpus = sourceCorpus(path.join(root, 'src')) + sourceCorpus(path.join(root, 'bin'));
    // Word boundaries matter: a plain substring test would keep `MASTERY_THRESHOLD`
    // green after it was renamed to `DEFAULT_MASTERY_THRESHOLD`.
    const missing = identifiers.filter((identifier) => !new RegExp(`\\b${identifier}\\b`).test(corpus));
    assert.deepStrictEqual(missing, [], `AGENTS.md names identifiers absent from src/ and bin/: ${missing.join(', ')}`);
  });

  it('keeps the contributor workflow in CONTRIBUTING.md', () => {
    assert.ok(fs.existsSync(CONTRIBUTING_FILE), 'CONTRIBUTING.md is missing');
    const text = read(CONTRIBUTING_FILE);
    assert.match(text, /^# Contributing/m);
    assert.match(text, /## Clone to green/);
    assert.match(text, /npm ci/);
    assert.match(text, /npm run check/);
    assert.match(text, /npm test/);
    assert.ok(text.includes(pkg.engines.node), `CONTRIBUTING.md no longer states ${pkg.engines.node}`);
  });

  it('links to the canonical guidance without duplicating the full workflow', () => {
    const readme = read(README_FILE);
    assert.match(readme, /\[CONTRIBUTING\.md\]\(https:\/\/github\.com\/Kuldeep2822k\/PALEE\/blob\/main\/CONTRIBUTING\.md\)/);
    assert.match(readme, /\[AGENTS\.md\]\(https:\/\/github\.com\/Kuldeep2822k\/PALEE\/blob\/main\/AGENTS\.md\)/);
    assert.doesNotMatch(readme, /git clone https:\/\/github\.com\/Kuldeep2822k\/cli\.git/);
  });

  it('keeps every documented npm script defined by package.json', () => {
    const named = [...npmRunNames(read(CONTRIBUTING_FILE)), ...npmRunNames(read(AGENTS_FILE))];
    assert.ok(named.length >= 3, `the docs name too few scripts (${named.length})`);
    const missing = [...new Set(named)].filter((name) => !Object.hasOwn(pkg.scripts, name));
    assert.deepStrictEqual(missing, [], `missing package.json scripts: ${missing.join(', ')}`);
  });
});
