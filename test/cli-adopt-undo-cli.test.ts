import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCLI } from './harness';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';
import {
  writeNote,
  readNote,
  treeDigest,
  HUMAN_NOTE,
  startUndoSuite,
  stopUndoSuite,
  resetUndoVault,
} from './adopt-undo-helpers';

/**
 * Command-surface refusals: flag combinations that describe a write, the
 * confirmation prompt (declined, answered, EOF), and vault path validation.
 *
 * @remarks
 * Split from `test/cli-adopt-undo.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-undo-helpers.ts`.
 */

describe('palee adopt --undo reverses adoption without touching authored content', () => {
  let tempDir: string;
  let vaultDir: string;

  before(() => {
    const suite = startUndoSuite('palee-adopt-undo-cli-');
    tempDir = suite.tempDir;
    vaultDir = suite.vaultDir;
  });

  after(() => {
    stopUndoSuite(tempDir);
  });

  beforeEach(() => {
    resetUndoVault();
  });

  test('flag combinations that describe a write are refused at exit 2, writing nothing', () => {
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);
    const before = treeDigest(vaultDir);

    const refusals: string[][] = [
      ['adopt', note, '--undo', '--auto-chain', '--yes'],
      ['adopt', note, '--undo', '--chain-tier', 'full', '--yes'],
      ['adopt', note, '--undo', '--depends-on', 'T-x', '--yes'],
      ['adopt', note, '--undo', '--difficulty', 'advanced', '--yes'],
      ['adopt', '--undo'],
      ['adopt', '--undo', '--yes'],
      ['adopt', 'missing-note.md', '--undo', '--yes'],
    ];
    for (const args of refusals) {
      const run = runCLI(args);
      assert.strictEqual(run.status, 2, `${args.join(' ')} must be a usage refusal: ${run.stdout}`);
      assert.match(run.stderr, /Error:/, run.stderr);
    }
    assert.match(
      runCLI(['adopt', note, '--undo', '--auto-chain', '--yes']).stderr,
      /cannot be combined with --undo/
    );
    assert.strictEqual(treeDigest(vaultDir), before, 'a refusal changes no byte');
  });

  test('a batch undo without confirmation is refused in a non-interactive run', () => {
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);
    const before = readNote(note);

    const unconfirmed = runCLI(['adopt', '--all', '--undo']);
    assert.strictEqual(unconfirmed.status, 2, unconfirmed.stdout + unconfirmed.stderr);
    assert.match(
      unconfirmed.stderr,
      /Non-interactive environment\. Use -y or --yes/,
      unconfirmed.stderr
    );
    assert.strictEqual(readNote(note), before, 'a refused confirmation writes nothing');
  });

  test('answering the confirmation prompt with no writes nothing', async () => {
    // The prompt is the batch gate `adopt` already has, and a piped stdin is not a
    // TTY, so the refusal above is what a CI run sees. To exercise the branch that
    // actually asks, `process.stdin` is replaced with a readable that answers `n`.
    // The newline shape is the only observable of the `answered` guard (#565 review):
    // the callback's own `rl.close()` emits 'close', and a handler that did not check
    // `answered` would write its newline between the prompt and the decline. stdout is
    // a pipe here, so readline echoes no answer and nothing else closes that line.
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);
    const before = readNote(note);

    const { Readable } = await import('node:stream');
    const answered = Object.assign(Readable.from(['n\n']), { isTTY: true });
    const realStdin = process.stdin;
    // Captured at the stream rather than through `console.log`, because readline
    // writes the question straight to `process.stdout` and a console stub would
    // miss the one line this test exists to prove.
    const realWrite = process.stdout.write.bind(process.stdout);
    let printed = '';
    const prevIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process, 'stdin', { value: answered, configurable: true, writable: true });
    // `node --test` on Node 22 tunnels its own V8-serialized test report through
    // the child's stdout as Buffer chunks. Capture the CLI's string writes only and
    // pass the runner's frames through, so they cannot split the prompt line.
    process.stdout.write = ((chunk: Uint8Array | string, ...rest: unknown[]): boolean => {
      if (typeof chunk !== 'string') {
        return (realWrite as unknown as (...args: unknown[]) => boolean)(chunk, ...rest);
      }
      printed += chunk;
      return true;
    }) as typeof process.stdout.write;
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const { default: adoptEntry } = await import('../src/cli/adopt');
      await adoptEntry(undefined, { undo: true, all: true });
    } finally {
      process.stdout.write = realWrite as typeof process.stdout.write;
      Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true, writable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: prevIsTTY, configurable: true });
    }
    const exitCode = process.exitCode;
    process.exitCode = previousExitCode;

    assert.match(printed, /Proceed with un-adoption\? \(y\/N\): /, printed);
    assert.match(printed, /Aborted\./, printed);
    assert.match(
      printed,
      /Proceed with un-adoption\? \(y\/N\): Aborted\./,
      'the decline follows the prompt directly; the close after an answered prompt inserts no newline'
    );
    assert.doesNotMatch(
      printed,
      /Proceed with un-adoption\? \(y\/N\): \n/,
      'no newline lands between the prompt and the decline — unguarded, the close handler writes one'
    );
    assert.strictEqual(exitCode, undefined, 'declining is a clean exit 0, not an error');
    assert.strictEqual(readNote(note), before, 'and the note keeps every key it had');
  });

  test('EOF at the confirmation prompt declines instead of never settling', { timeout: 15000 }, async () => {
    // Ctrl+D is the answer readline never delivers: it closes the interface and
    // leaves the question callback uncalled, so the pending promise emptied the
    // event loop and the run exited 0 having written nothing — an aborted
    // un-adoption that looked exactly like a completed one (#565).
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);
    const before = readNote(note);

    const { Readable } = await import('node:stream');
    const exhausted = Object.assign(Readable.from([]), { isTTY: true });
    const realStdin = process.stdin;
    const realWrite = process.stdout.write.bind(process.stdout);
    let printed = '';
    const prevIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process, 'stdin', { value: exhausted, configurable: true, writable: true });
    // `node --test` on Node 22 tunnels its own V8-serialized test report through
    // the child's stdout as Buffer chunks. Capture the CLI's string writes only and
    // pass the runner's frames through, so they cannot split the prompt line.
    process.stdout.write = ((chunk: Uint8Array | string, ...rest: unknown[]): boolean => {
      if (typeof chunk !== 'string') {
        return (realWrite as unknown as (...args: unknown[]) => boolean)(chunk, ...rest);
      }
      printed += chunk;
      return true;
    }) as typeof process.stdout.write;
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const { default: adoptEntry } = await import('../src/cli/adopt');
      await adoptEntry(undefined, { undo: true, all: true });
    } finally {
      process.stdout.write = realWrite as typeof process.stdout.write;
      Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true, writable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: prevIsTTY, configurable: true });
    }
    const exitCode = process.exitCode;
    process.exitCode = previousExitCode;

    assert.match(printed, /Proceed with un-adoption\? \(y\/N\): /, printed);
    assert.match(printed, /Aborted\./, 'EOF is a decline, the same answer an empty line gives');
    assert.match(
      printed,
      /Proceed with un-adoption\? \(y\/N\): \n/,
      'EOF leaves a clean line after the prompt'
    );
    assert.strictEqual(exitCode, undefined, 'an aborted prompt is a clean exit 0, not an error');
    assert.strictEqual(readNote(note), before, 'and no tracked key is removed');
  });

  test('a missing vault stops the reversal at exit 2', () => {
    const orphanConfig = path.join(tempDir, 'no-vault');
    fs.mkdirSync(orphanConfig, { recursive: true });
    fs.writeFileSync(path.join(orphanConfig, 'config.json'), JSON.stringify({}), 'utf8');

    const result = spawnSync(process.execPath, [...PALEE_ARGV, 'adopt', '--all', '--undo', '--yes'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PALEE_CONFIG_DIR: orphanConfig },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /Vault path not configured/, result.stderr);
  });

  test('a path outside the vault is refused and its note keeps its keys', () => {
    const outside = path.join(tempDir, 'outside.md');
    fs.writeFileSync(outside, '---\npalee_id: T-outside-1\n---\n# Outside\n', 'utf8');
    const before = fs.readFileSync(outside, 'utf8');

    const asFile = runCLI(['adopt', '../outside.md', '--undo', '--yes']);
    assert.strictEqual(asFile.status, 2, asFile.stdout + asFile.stderr);
    assert.match(asFile.stderr, /escapes vault/, asFile.stderr);
    assert.strictEqual(fs.readFileSync(outside, 'utf8'), before);
  });
});
