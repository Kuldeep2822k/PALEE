import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

/**
 * One launcher, enforced.
 *
 * @remarks
 * WS5-011 collapsed 23 per-suite `runCLI` copies onto `test/harness/run-cli.ts`.
 * One remains below: `cli-vault-echo` launches with `PALEE_CONFIG_DIR` removed
 * and a caller-built env, which its own `(env, args)` signature reads more
 * clearly than the harness options object. This guard fails in both directions:
 * a new copy anywhere under `test/` is rejected, and an allowlisted file that no
 * longer defines one is flagged so the list cannot become a lie. Shrinking the
 * list is always allowed — deleting the entry is the point.
 */

const REPO_ROOT = path.resolve(__dirname, '..');
const TEST_ROOT = path.join(REPO_ROOT, 'test');
const HARNESS_DIR = path.join(TEST_ROOT, 'harness');
const HARNESS_LAUNCHER = path.join(HARNESS_DIR, 'run-cli.ts');

/**
 * `cli-vault-echo` launches with `PALEE_CONFIG_DIR` removed and a caller-built
 * env, which its own `(env, args)` signature reads more clearly than the harness
 * options object. Migrate it and delete its entry; never add one.
 */
const KNOWN_LOCAL_RUN_CLI = new Set(['test/cli-vault-echo.test.ts']);

/** Matches a top-level `function runCLI(...)` or `const runCLI = ...` declaration. */
const RUN_CLI_DECLARATION = /^\s*(?:export\s+)?(?:async\s+)?(?:function|const)\s+runCLI\b/m;

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(abs));
    else if (entry.name.endsWith('.ts')) files.push(abs);
  }
  return files;
}

function repoRelative(abs: string): string {
  return path.relative(REPO_ROOT, abs).split(path.sep).join('/');
}

/** Every test file (outside `test/harness/`) that declares its own `runCLI`. */
function localRunCliCopies(): string[] {
  return walk(TEST_ROOT)
    .filter((abs) => !abs.startsWith(HARNESS_DIR + path.sep))
    .filter((abs) => RUN_CLI_DECLARATION.test(fs.readFileSync(abs, 'utf8')))
    .map(repoRelative)
    .sort();
}

describe('one shared CLI launcher (WS5-011)', () => {
  test('the harness owns exactly one runCLI export', () => {
    assert.ok(fs.existsSync(HARNESS_LAUNCHER), 'test/harness/run-cli.ts must exist');
    const source = fs.readFileSync(HARNESS_LAUNCHER, 'utf8');
    const declarations = source.split('\n').filter((line) => RUN_CLI_DECLARATION.test(line) && !line.trimStart().startsWith('*'));
    assert.strictEqual(declarations.length, 1, `expected one runCLI in ${repoRelative(HARNESS_LAUNCHER)}, found ${declarations.length}`);
    assert.match(source, /export function runCLI\(/, 'the launcher must be exported');
  });

  test('no test file outside test/harness/ declares a new runCLI', () => {
    const found = localRunCliCopies();
    const unexpected = found.filter((file) => !KNOWN_LOCAL_RUN_CLI.has(file));
    assert.deepStrictEqual(
      unexpected,
      [],
      `new local runCLI cop${unexpected.length === 1 ? 'y' : 'ies'}: ${unexpected.join(', ')}. ` +
        "Import { runCLI } from './harness' (test/harness/run-cli.ts) instead; " +
        'pass a config dir or extra env as its second argument.'
    );
  });

  test('every allowlisted copy still exists, so the baseline only shrinks', () => {
    const found = new Set(localRunCliCopies());
    const stale = [...KNOWN_LOCAL_RUN_CLI].filter((file) => !found.has(file)).sort();
    assert.deepStrictEqual(
      stale,
      [],
      `allowlisted but no longer declaring runCLI: ${stale.join(', ')}. ` +
        'The migration landed — delete each entry from KNOWN_LOCAL_RUN_CLI.'
    );
  });
});
