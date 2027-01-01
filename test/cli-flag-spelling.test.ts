import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'commander';
import { collectFlagSurface, normalizeCliArgs } from '../src/cli/flag-spelling';
import { createTempVault, runCLI } from './harness';

/**
 * ADR-0047: flag spellings are lenient. Long flags accept one dash (`-json`),
 * single-letter flags accept either case (`-V` for `-v`, `-H` for `-h`), and
 * values after a flag or `--` are never rewritten. The pure normaliser is pinned
 * directly, then the real CLI is spawned to prove Commander sees the rewritten
 * tokens for root flags, subcommand flags and nested action flags.
 */

const ROOT = path.resolve(__dirname, '..');
const PACKAGE_VERSION = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  version: string;
}).version;

function demoSurface() {
  const program = new Command();
  program.name('demo').version('1.2.3', '-v, --version');
  program.option('--json', 'json');
  program.addOption(new Option('--from-env <var>', 'env').hideHelp());
  program
    .command('adopt')
    .option('-y, --yes', 'yes')
    .option('--dry-run', 'dry run')
    .option('--include <patterns>', 'include')
    .option('-o, --output <file>', 'output');
  program.command('session').option('-i, --interactive', 'interactive');
  const config = program.command('config');
  config.command('set-vault').option('--keep-key', 'keep');
  return collectFlagSurface(program);
}

describe('flag spelling normalisation', () => {
  test('collectFlagSurface() reads declared, hidden, help and nested flags', () => {
    const surface = demoSurface();

    for (const flag of ['--version', '--help', '--json', '--from-env', '--dry-run', '--keep-key']) {
      assert.ok(surface.longFlags.has(flag), `long flag ${flag} must be collected`);
    }
    for (const flag of ['-v', '-h', '-y', '-i']) {
      assert.ok(surface.shortFlags.has(flag), `short flag ${flag} must be collected`);
    }
    for (const flag of ['--from-env', '--include', '--output']) {
      assert.ok(surface.valueLongFlags.has(flag), `value flag ${flag} must require a value`);
    }
    assert.ok(surface.valueShortFlags.has('-o'), 'a short value flag must be part of the surface');
    assert.ok(!surface.valueLongFlags.has('--json'), 'boolean flags do not consume the next token');
    assert.ok(!surface.valueLongFlags.has('--dry-run'), 'boolean flags do not consume the next token');
  });

  test('normalizeCliArgs() rewrites declared spellings only', () => {
    const surface = demoSurface();
    const cases: Array<[string[], string[]]> = [
      // Version and help: lowercase is advertised, uppercase stays accepted.
      [['-v'], ['-v']],
      [['-V'], ['-v']],
      [['-version'], ['--version']],
      [['-h'], ['-h']],
      [['-H'], ['-h']],
      [['-help'], ['--help']],
      // Single-dash long flags, at root and on subcommands.
      [['-json'], ['--json']],
      [['adopt', '-dry-run'], ['adopt', '--dry-run']],
      [['adopt', '-include=*.md'], ['adopt', '--include=*.md']],
      // Case-insensitive single-letter flags.
      [['-Y'], ['-y']],
      [['-I'], ['-i']],
      // The token after a required-value option is a value, even when it looks
      // like a declared flag.
      [['adopt', '--include', '-json'], ['adopt', '--include', '-json']],
      [['adopt', '-include', '-json'], ['adopt', '--include', '-json']],
      [['adopt', '-include', '-help'], ['adopt', '--include', '-help']],
      // Short value flags: exact, case-reversed and one-dash-long spellings
      // all consume the following token as a value.
      [['adopt', '-o', '-json'], ['adopt', '-o', '-json']],
      [['adopt', '-O', '-json'], ['adopt', '-o', '-json']],
      [['adopt', '-output', '-json'], ['adopt', '--output', '-json']],
      // Everything after `--` is an operand.
      [['--', '-json', '-V', '-help'], ['--', '-json', '-V', '-help']],
      [['-json', '--', '-help'], ['--json', '--', '-help']],
      // Short groups, unknown flags, negative numbers and a bare dash stay put.
      [['-yi'], ['-yi']],
      [['-Vh'], ['-vh']],
      [['-YI'], ['-yi']],
      [['adopt', '-yO', '-json'], ['adopt', '-yo', '-json']],
      [['-bogus'], ['-bogus']],
      [['-abc'], ['-abc']],
      [['-z'], ['-z']],
      [['-Z'], ['-Z']],
      [['-5'], ['-5']],
      [['-'], ['-']],
      [['-=x'], ['-=x']],
    ];

    for (const [input, expected] of cases) {
      const snapshot = [...input];
      assert.deepStrictEqual(normalizeCliArgs(input, surface), expected, `argv: ${input.join(' ')}`);
      assert.deepStrictEqual(input, snapshot, 'normalizeCliArgs must not mutate its input');
    }
  });

  test('normalizeCliArgs() prefers an exact short flag and matches an uppercase declaration', () => {
    const uppercase = new Command();
    uppercase.name('upper').version('1.2.3', '-V, --version');
    const surface = collectFlagSurface(uppercase);

    assert.deepStrictEqual(normalizeCliArgs(['-V'], surface), ['-V'], 'the exact spelling wins');
    assert.deepStrictEqual(normalizeCliArgs(['-v'], surface), ['-V'], 'lowercase maps to the declared short flag');
  });
});

describe('lenient flag spellings on the CLI', () => {
  test('version prints for -v, -V, -Vh, -version and --version', () => {
    const vault = createTempVault({ prefix: 'palee-flag-spelling-version-' });
    try {
      for (const args of [['-v'], ['-V'], ['-Vh'], ['-version'], ['--version']]) {
        const result = runCLI(args, { configDir: vault.configDir });
        assert.strictEqual(result.status, 0, `${args.join(' ')}: ${result.spawnError}${result.stderr}`);
        assert.strictEqual(result.stdout.trim(), PACKAGE_VERSION, `${args.join(' ')} must print the version`);
        assert.strictEqual(result.stderr, '', `${args.join(' ')} must not write stderr`);
      }
    } finally {
      vault.cleanup();
    }
  });

  test('help prints for -h, -H, -help and --help, and advertises -v', () => {
    const vault = createTempVault({ prefix: 'palee-flag-spelling-help-' });
    try {
      for (const args of [['-h'], ['-H'], ['-help'], ['--help']]) {
        const result = runCLI(args, { configDir: vault.configDir });
        assert.strictEqual(result.status, 0, `${args.join(' ')}: ${result.spawnError}${result.stderr}`);
        assert.match(result.stdout, /^Usage: palee \[options\] \[command\]/m, `${args.join(' ')} shows usage`);
        assert.match(result.stdout, /^\s+-v, --version\s+output the version number$/m, 'help lists -v, --version');
        assert.match(result.stdout, /^Flags:/m, 'help documents the lenient flag spellings');
      }
    } finally {
      vault.cleanup();
    }
  });

  test('subcommand and nested-action help accept one-dash long flags', () => {
    const vault = createTempVault({ prefix: 'palee-flag-spelling-subhelp-' });
    try {
      const adopt = runCLI(['adopt', '-help'], { configDir: vault.configDir });
      assert.strictEqual(adopt.status, 0, `${adopt.spawnError}${adopt.stderr}`);
      assert.match(adopt.stdout, /^Usage: palee adopt \[options\] \[path\]/m);
      assert.match(adopt.stdout, /--dry-run/);

      const nested = runCLI(['config', 'set-api-key', '-help'], { configDir: vault.configDir });
      assert.strictEqual(nested.status, 0, `${nested.spawnError}${nested.stderr}`);
      assert.match(nested.stdout, /^Usage: palee config set-api-key \[options\]/m);
      assert.match(nested.stdout, /--from-env/);
    } finally {
      vault.cleanup();
    }
  });

  test('-json selects the same JSON output as --json', () => {
    const vault = createTempVault({ prefix: 'palee-flag-spelling-json-' });
    try {
      const single = runCLI(['dashboard', '-json'], { configDir: vault.configDir });
      assert.strictEqual(single.status, 0, `${single.spawnError}${single.stderr}`);
      const parsed = JSON.parse(single.stdout) as { total_topics: number };
      assert.strictEqual(parsed.total_topics, 0);

      const double = runCLI(['dashboard', '--json'], { configDir: vault.configDir });
      assert.strictEqual(double.status, 0, `${double.spawnError}${double.stderr}`);
      assert.strictEqual(single.stdout, double.stdout, '-json and --json must produce the same document');
    } finally {
      vault.cleanup();
    }
  });

  test('a single-dash value flag binds its value', () => {
    const vault = createTempVault({
      prefix: 'palee-flag-spelling-value-',
      files: { 'single.md': '# Single Note\n\nBody text.\n' },
    });
    try {
      const result = runCLI(['adopt', 'single.md', '-difficulty', 'advanced'], {
        configDir: vault.configDir,
      });
      assert.strictEqual(result.status, 0, `${result.spawnError}${result.stderr}`);
      assert.match(result.stdout, /Difficulty: advanced/);
      assert.match(vault.read('single.md'), /^difficulty: advanced$/m);
    } finally {
      vault.cleanup();
    }
  });

  test('-Y confirms a batch adoption like --yes', () => {
    const vault = createTempVault({
      prefix: 'palee-flag-spelling-yes-',
      files: {
        'notes/one.md': '# Note One\n\nBody one.\n',
        'notes/two.md': '# Note Two\n\nBody two.\n',
      },
    });
    try {
      const refused = runCLI(['adopt', 'notes'], { configDir: vault.configDir });
      assert.strictEqual(refused.status, 2, `${refused.spawnError}${refused.stderr}`);
      assert.match(refused.stderr, /Non-interactive environment/);

      const accepted = runCLI(['adopt', 'notes', '-Y'], { configDir: vault.configDir });
      assert.strictEqual(accepted.status, 0, `${accepted.spawnError}${accepted.stderr}`);
      assert.match(accepted.stdout, /Successfully adopted 2 notes/);
    } finally {
      vault.cleanup();
    }
  });
});
