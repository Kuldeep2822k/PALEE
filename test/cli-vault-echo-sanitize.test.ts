import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';

/**
 * The vault echo names the config file and the vault a mutating command acts
 * on. Both strings come from configuration, and `PALEE_CONFIG_DIR` is
 * caller-controlled, so a control character in either must not reach the
 * terminal as an action (#548 A15/A43).
 *
 * The config directory itself carries the ESC byte: POSIX allows it in a
 * filename, Windows does not, so the test is skipped there rather than
 * pretending the vector exists.
 */
describe('CLI vault echo is display-sanitised (#548 A15/A43)', () => {
  const ROOT = path.resolve(__dirname, '..');
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-vault-echo-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function runCLI(
    args: string[],
    configDir: string,
    env: Record<string, string> = {}
  ): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [...PALEE_ARGV, ...args], {
      cwd: ROOT,
      env: { ...process.env, PALEE_CONFIG_DIR: configDir, ...env },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  test('an ESC in the config path is escaped in the echoed lines', (t) => {
    if (process.platform === 'win32') {
      t.skip('Win32 filenames cannot carry a control character, so the vector does not exist here');
      return;
    }

    const vaultDir = fs.mkdtempSync(path.join(tempDir, 'vault-'));
    fs.writeFileSync(path.join(vaultDir, 'alpha.md'), '---\npalee_id: T-alpha\npalee_schema: 1\n---\n');
    const configDir = path.join(tempDir, 'cfg-\u001b[31m');
    fs.mkdirSync(configDir, { recursive: true });

    const setVault = runCLI(['config', 'set-vault', vaultDir], configDir);
    assert.strictEqual(setVault.status, 0, `set-vault failed: ${setVault.stderr}`);

    // `adopt --undo` echoes the target before it checks the requested path;
    // a missing target is enough to reach the echo without writing anything.
    const result = runCLI(['adopt', '--undo', 'does-not-exist.md'], configDir);
    assert.match(result.stdout, /• Vault:/);
    assert.match(result.stdout, /• Config:/);
    assert.ok(!result.stdout.includes('\u001b'), `ESC survived the echo: ${JSON.stringify(result.stdout)}`);
  });

  test('two paths that differ only by an ESC do not render identically', (t) => {
    if (process.platform === 'win32') {
      t.skip('Win32 filenames cannot carry a control character, so the vector does not exist here');
      return;
    }

    const vaultDir = fs.mkdtempSync(path.join(tempDir, 'vault-'));
    fs.writeFileSync(path.join(vaultDir, 'alpha.md'), '---\npalee_id: T-alpha\npalee_schema: 1\n---\n');
    // Deleting the ESC for display made these two directories print as one name, so a
    // batch operator could approve a vault the notice only appears to name.
    const withEsc = path.join(tempDir, 'cfg-\u001b[31m');
    const withoutEsc = path.join(tempDir, 'cfg-[31m');
    for (const dir of [withEsc, withoutEsc]) {
      fs.mkdirSync(dir, { recursive: true });
      const seeded = runCLI(['config', 'set-vault', vaultDir], dir);
      assert.strictEqual(seeded.status, 0, `set-vault failed: ${seeded.stderr}`);
    }

    const configLine = (text: string): string | undefined =>
      text.split(/\r?\n/).find((line) => line.includes('• Config:'));
    const escLine = configLine(runCLI(['adopt', '--undo', 'does-not-exist.md'], withEsc).stdout);
    const plainLine = configLine(runCLI(['adopt', '--undo', 'does-not-exist.md'], withoutEsc).stdout);
    assert.ok(escLine !== undefined && plainLine !== undefined, 'both runs must echo the config path');
    assert.notStrictEqual(escLine, plainLine, 'two distinct paths must not print as one');
    assert.ok(!escLine.includes('\u001b'), `ESC survived the echo: ${JSON.stringify(escLine)}`);
  });

  test('a refusal naming a control-charged vault path escapes it instead of printing it raw', (t) => {
    if (process.platform === 'win32') {
      t.skip('Win32 filenames cannot carry a control character, so the vector does not exist here');
      return;
    }

    const configDir = path.join(tempDir, 'cfg-refusal-');
    fs.mkdirSync(configDir, { recursive: true });
    const missing = path.join(tempDir, 'gone-\u001b[31m');
    // Written directly: `config set-vault` would reject a path that does not exist.
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ vaultPath: missing }), 'utf8');

    // `adopt --undo` is a human-only command, so PALEE_JSON must not turn its refusal
    // into JSON above prose results — but the prose it does print must not carry the
    // configured path verbatim either.
    const result = runCLI(['adopt', '--undo'], configDir, { PALEE_JSON: '1' });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /Error: Vault path not found:/);
    assert.ok(!result.stderr.includes('\u001b'), `ESC reached stderr raw: ${JSON.stringify(result.stderr)}`);
    assert.match(result.stderr, /U\+001B/, 'the refusal must still name the path it refused');
  });
});
