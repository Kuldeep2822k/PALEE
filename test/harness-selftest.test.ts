import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import { buildNote, captureConsole, createTempVault, runCLI, withConsoleCapture, withFsSpy, withFsSpyAsync } from './harness';
import { parseFrontmatter } from '../src/storage/frontmatter';
import type { ConsoleCapture } from './harness';

/**
 * Proves the shared harness itself works and cleans up.
 *
 * @remarks
 * A harness that silently stops capturing, or leaves an `fs` patch installed
 * after a throw, would make every migrated suite look green for the wrong
 * reason. These are the helpers' own assertions.
 */
describe('shared test harness (WS5-011)', () => {
  test('runCLI spawns the real CLI and reports both streams', () => {
    const vault = createTempVault({ prefix: 'palee-harness-selftest-' });
    try {
      const version = runCLI(['--version'], vault.configDir);
      assert.strictEqual(version.status, 0, version.spawnError + version.stderr);
      assert.match(version.stdout, /^\d+\.\d+\.\d+/);
      assert.strictEqual(version.spawnError, '');

      const unknown = runCLI(['definitely-not-a-command'], vault.configDir);
      assert.strictEqual(unknown.status, 2, 'commander rejects an unknown command with the usage exit code');
      assert.match(unknown.stderr, /unknown command/);
    } finally {
      vault.cleanup();
    }
  });

  test('createTempVault points config.json at its vault and refuses escapes', () => {
    const vault = createTempVault({
      prefix: 'palee-harness-vault-',
      files: { 'notes/a.md': '# A\n' },
    });
    try {
      const config = JSON.parse(fs.readFileSync(`${vault.configDir}/config.json`, 'utf8')) as { vaultPath: string };
      assert.strictEqual(config.vaultPath, vault.vaultDir);
      assert.strictEqual(vault.read('notes/a.md'), '# A\n');
      assert.ok(vault.exists('notes/a.md'));
      assert.throws(() => vault.resolve('../outside.md'), /escapes the vault/);
      assert.strictEqual(vault.write('..notes.md', '# dotted\n'), vault.resolve('..notes.md'));
      assert.strictEqual(vault.read('..notes.md'), '# dotted\n');
    } finally {
      vault.cleanup();
    }
    assert.strictEqual(fs.existsSync(vault.root), false, 'cleanup removes the temp root');
  });

  test('a failed seed removes the temporary root it had already created', () => {
    const prefix = `palee-harness-fail-${Date.now()}-`;
    assert.throws(
      () => createTempVault({ prefix, files: { 'ok.md': '# ok\n', '../outside.md': '# no\n' } }),
      /escapes the vault/
    );
    const leftovers = fs
      .readdirSync(fs.realpathSync(os.tmpdir()))
      .filter((name) => name.startsWith(prefix));
    assert.deepStrictEqual(leftovers, [], 'a failed initialization must remove its temp root');
  });

  test('withFsSpy restores the original member when the body throws', () => {
    const original = fs.readFileSync;
    let patched = false;
    assert.throws(
      () =>
        withFsSpy(
          {
            readFileSync: () => {
              patched = true;
              throw new Error('spy: read refused');
            },
          },
          () => fs.readFileSync(__filename, 'utf8')
        ),
      /read refused/
    );
    assert.ok(patched, 'the patch must actually have been installed');
    assert.strictEqual(fs.readFileSync, original, 'the original must be back');
    assert.match(fs.readFileSync(__filename, 'utf8'), /shared test harness/);
  });

  test('withFsSpyAsync restores after a rejected body', async () => {
    const original = fs.readFileSync;
    await assert.rejects(
      withFsSpyAsync({ readFileSync: () => { throw new Error('spy: async read refused'); } }, async () => {
        fs.readFileSync(__filename, 'utf8');
      }),
      /async read refused/
    );
    assert.strictEqual(fs.readFileSync, original);
  });

  test('console capture keeps both streams and restores on throw', () => {
    const originalLog = console.log;
    const originalError = console.error;
    const capture = captureConsole();
    try {
      console.log('out line');
      console.error('err line');
    } finally {
      capture.restore();
    }
    assert.deepStrictEqual(capture.log, ['out line']);
    assert.deepStrictEqual(capture.error, ['err line']);
    assert.strictEqual(capture.text(), 'out line\nerr line');
    assert.strictEqual(console.log, originalLog);
    assert.strictEqual(console.error, originalError);
  });

  test('restore is idempotent and cannot clobber a later capture', () => {
    const first = captureConsole();
    first.restore();
    const second = captureConsole();
    try {
      first.restore();
      console.log('second capture');
    } finally {
      second.restore();
    }
    assert.deepStrictEqual(second.log, ['second capture'], 'a stale restore must not uninstall a later capture');
  });

  test('a throwing body still restores the console', () => {
    const originalLog = console.log;
    let seen: ConsoleCapture | undefined;
    assert.throws(
      () =>
        // The throwing body must not leak the patch.
        withConsoleCapture((capture) => {
          seen = capture;
          console.log('partial output');
          throw new Error('body blew up');
        }),
      /body blew up/
    );
    assert.deepStrictEqual(seen?.log, ['partial output']);
    assert.strictEqual(console.log, originalLog, 'a throwing body must not leak the patch');
  });

  test('buildNote emits the flat managed shape the loader reads', () => {
    const note = buildNote({ id: 'T-alpha', title: 'Alpha', deps: ['T-zero'], mastery: 0.4 });
    const parsed = parseFrontmatter(note);
    assert.strictEqual(parsed.frontmatter?.palee_id, 'T-alpha');
    assert.strictEqual(parsed.frontmatter?.title, 'Alpha');
    assert.deepStrictEqual(parsed.frontmatter?.depends_on, ['T-zero']);
    assert.strictEqual(parsed.frontmatter?.topic_mastery, 0.4);
    assert.match(parsed.body, /# Alpha/);
  });

  test('buildNote keeps a value YAML would retype as the string it was given', () => {
    const parsed = parseFrontmatter(buildNote({ id: 'T-null', title: 'null', deps: ['123'] }));
    assert.strictEqual(parsed.frontmatter?.title, 'null');
    assert.deepStrictEqual(parsed.frontmatter?.depends_on, ['123']);
  });

  test('buildNote keeps a multi-line value indented, so the note still parses', () => {
    const parsed = parseFrontmatter(
      buildNote({ id: 'T-multi', title: 'first\nsecond', deps: ['a\nb'] })
    );
    assert.strictEqual(parsed.frontmatter?.title, 'first\nsecond');
    assert.deepStrictEqual(parsed.frontmatter?.depends_on, ['a\nb']);
  });
});
