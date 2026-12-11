import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCLI } from './harness';

test('config preserves its default view and accepts --json on either side of an action', (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'palee-config-subcommands-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const options = { configDir, env: { PALEE_JSON: '0', PALEE_NO_UPDATE_CHECK: '1' } };

  const set = runCLI(['config', '--json', 'set-model', 'example-model'], options);
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(JSON.parse(set.stdout), { status: 'set', model: 'example-model' });

  for (const args of [['--json'], ['show', '--json']]) {
    const show = runCLI(['config', ...args], options);
    assert.equal(show.status, 0, show.stderr);
    assert.deepEqual(JSON.parse(show.stdout), {
      vault_path: null,
      ai_provider: null,
      base_url: null,
      model: 'example-model',
      api_key_set: false,
    });
  }
});

test('config preserves its JSON usage errors and treats tokens after -- as values', (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'palee-config-subcommands-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const options = { configDir, env: { PALEE_JSON: '0', PALEE_NO_UPDATE_CHECK: '1' } };

  const missing = runCLI(['config', 'set-vault', '--json'], options);
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stderr).error, 'vault path required');

  const unknown = runCLI(['config', 'not-an-action', '--json'], options);
  assert.equal(unknown.status, 2);
  const diagnostic = JSON.parse(unknown.stderr);
  assert.equal(diagnostic.error, "unknown action 'not-an-action'");
  assert.ok(diagnostic.valid_actions.includes('set-vault'));

  const literal = runCLI(['config', 'set-model', '--', '--json'], options);
  assert.equal(literal.status, 0, literal.stderr);
  assert.match(literal.stdout, /^Model set to: --json\s*$/);
});

test('config help lists the subcommands and each action shows its own inputs', () => {
  const group = runCLI(['config', '--help']);
  assert.equal(group.status, 0, group.stderr);
  const actions = [
    'show', 'set-vault', 'set-provider', 'set-base-url',
    'set-api-key', 'unset-api-key', 'test-connection', 'set-model',
  ];
  for (const action of actions) {
    assert.match(group.stdout, new RegExp(`^  ${action} `, 'm'));
  }

  const vault = runCLI(['config', 'set-vault', '--help']);
  assert.equal(vault.status, 0, vault.stderr);
  assert.match(vault.stdout, /^Usage: palee config set-vault \[options\] <path>$/m);
  assert.match(vault.stdout, /--json/);
  assert.doesNotMatch(vault.stdout, /--from-env|--keep-key/);

  const key = runCLI(['config', 'set-api-key', '--help']);
  assert.equal(key.status, 0, key.stderr);
  assert.match(key.stdout, /--from-env <var>/);
  assert.doesNotMatch(key.stdout, /--keep-key/);

  const endpoint = runCLI(['config', 'set-base-url', '--help']);
  assert.equal(endpoint.status, 0, endpoint.stderr);
  assert.match(endpoint.stdout, /--keep-key/);
  assert.doesNotMatch(endpoint.stdout, /--from-env/);
});
