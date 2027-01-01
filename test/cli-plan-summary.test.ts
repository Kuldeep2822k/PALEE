import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { planCommand } from '../src/cli/plan';
import type { PlanOptions } from '../src/types';
import { buildNote, createTempVault, runCLI, withConsoleCaptureAsync, type TempVault } from './harness';

/**
 * Issue #710: `palee plan --json --summary` is an explicit opt-in view of the
 * existing plan document. It must reuse the same scan/graph/gate work and the
 * exact same seven counts and totals as the full document, omit the detail
 * arrays instead of returning fake empty ones, and leave the unflagged full
 * JSON, `PALEE_JSON` and human output alone. `--summary` without JSON mode is a
 * usage error (exit 2).
 */
const SUMMARY_KEYS = [
  'active_topic_count',
  'archived_topic_count',
  'counts',
  'quarantined_cycles_truncated',
  'total_topics',
];
const COUNT_KEYS = ['blocked', 'due', 'learning', 'mastered', 'new', 'quarantined', 'ready'];
const DETAIL_KEYS = ['reviews_due', 'ready_to_learn', 'quarantined_cycles', 'blocked'];

describe('plan --json --summary (#710)', () => {
  let vault: TempVault;
  let prevConfigDir: string | undefined;
  let prevPaleeJson: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    prevPaleeJson = process.env.PALEE_JSON;
    delete process.env.PALEE_JSON;
    vault = createTempVault({ prefix: 'palee-plan-summary-', realpath: true });
    process.env.PALEE_CONFIG_DIR = vault.configDir;
    process.exitCode = 0;
  });

  afterEach(() => {
    vault.cleanup();
    process.exitCode = 0;
    if (prevConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = prevConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    if (prevPaleeJson !== undefined) process.env.PALEE_JSON = prevPaleeJson;
    else delete process.env.PALEE_JSON;
  });

  async function runPlan(options: PlanOptions): Promise<{ stdout: string; stderr: string; exitCode: typeof process.exitCode }> {
    process.exitCode = 0;
    return withConsoleCaptureAsync(async (capture) => {
      await planCommand(options);
      return {
        stdout: capture.log.join('\n'),
        stderr: capture.error.join('\n'),
        exitCode: process.exitCode,
      };
    });
  }

  function parseJson(raw: string): Record<string, any> {
    assert.ok(raw, 'expected a JSON document on stdout');
    return JSON.parse(raw) as Record<string, any>;
  }

  function assertSummaryProjection(summary: Record<string, any>, full: Record<string, any>): void {
    assert.deepStrictEqual(
      summary,
      {
        total_topics: full.total_topics,
        active_topic_count: full.active_topic_count,
        archived_topic_count: full.archived_topic_count,
        quarantined_cycles_truncated: full.quarantined_cycles_truncated,
        counts: full.counts,
      },
      'summary must equal the full document projected to totals, counts and the truncation flag'
    );
    assert.deepStrictEqual(Object.keys(summary).sort(), SUMMARY_KEYS, 'summary top-level keys are closed');
    assert.deepStrictEqual(Object.keys(summary.counts).sort(), COUNT_KEYS, 'summary carries the same seven counts');
    for (const detail of DETAIL_KEYS) {
      assert.ok(!(detail in summary), `summary must omit the ${detail} detail field entirely`);
    }
  }

  function seedMixedVault(): void {
    vault.writeFiles({
      'mastered.md': buildNote({
        id: 'T-mastered',
        title: 'Mastered Topic',
        difficulty: 'beginner',
        mastery: 0.9,
        extra: ['status: learning', 'due_at: 2020-01-01'],
      }),
      'ready-due.md': buildNote({
        id: 'T-ready-due',
        title: 'Due And Ready',
        difficulty: 'intermediate',
        mastery: 0.2,
        extra: ['status: learning', 'due_at: 2020-01-01'],
      }),
      'never-ready.md': buildNote({
        id: 'T-never-ready',
        title: 'Never Reviewed',
        difficulty: 'beginner',
        mastery: 0,
      }),
      'unmet.md': buildNote({
        id: 'T-unmet',
        title: 'Unmet Prerequisite',
        difficulty: 'beginner',
        mastery: 0.1,
        extra: ['status: learning'],
      }),
      'blocked.md': buildNote({
        id: 'T-blocked',
        title: 'Blocked Topic',
        difficulty: 'advanced',
        mastery: 0.1,
        deps: ['T-unmet'],
        extra: ['status: learning', 'due_at: 2020-01-01'],
      }),
      'missing.md': buildNote({
        id: 'T-missing',
        title: 'Missing Prerequisite Child',
        difficulty: 'advanced',
        mastery: 0.1,
        deps: ['T-not-in-vault'],
        extra: ['status: learning'],
      }),
      'arch-mastered.md': buildNote({
        id: 'T-arch-mastered',
        title: 'Archived Mastered Prerequisite',
        difficulty: 'beginner',
        mastery: 0.9,
        extra: ['status: archived', 'due_at: 2020-01-01'],
      }),
      'child-arch.md': buildNote({
        id: 'T-child-arch',
        title: 'Child Of Archived Prerequisite',
        difficulty: 'intermediate',
        mastery: 0.1,
        deps: ['T-arch-mastered'],
        extra: ['status: learning'],
      }),
      'cycle-a.md': buildNote({
        id: 'T-cycle-a',
        title: 'Cycle A',
        difficulty: 'beginner',
        mastery: 0,
        deps: ['T-cycle-b'],
        extra: ['status: learning'],
      }),
      'cycle-b.md': buildNote({
        id: 'T-cycle-b',
        title: 'Cycle B',
        difficulty: 'beginner',
        mastery: 0,
        deps: ['T-cycle-a'],
        extra: ['status: learning'],
      }),
    });
  }

  test('summary matches the full plan on mixed active/archived, due, ready, blocked, missing and cyclic fixtures', async () => {
    seedMixedVault();
    const full = parseJson((await runPlan({ json: true })).stdout);
    const summary = parseJson((await runPlan({ json: true, summary: true })).stdout);

    assertSummaryProjection(summary, full);

    // The fixture reaches every case the acceptance criteria name; assert the
    // full plan actually exercised them so a parity pass cannot be vacuous.
    const dueIds = (full.reviews_due as { id: string }[]).map((row) => row.id);
    const readyIds = (full.ready_to_learn as { id: string }[]).map((row) => row.id);
    assert.ok(dueIds.includes('T-ready-due') && readyIds.includes('T-ready-due'), 'due/ready overlap');
    assert.ok(dueIds.includes('T-never-ready') && readyIds.includes('T-never-ready'), 'never-reviewed topic is due and ready');
    assert.ok((full.blocked as { id: string }[]).some((row) => row.id === 'T-blocked'), 'unmet prerequisite blocks');
    assert.ok((full.blocked as { id: string }[]).some((row) => row.id === 'T-missing'), 'missing prerequisite blocks');
    assert.strictEqual(full.counts.blocked, full.blocked.length);
    assert.ok(readyIds.includes('T-child-arch'), 'a mastered archived prerequisite still satisfies its dependent');
    assert.ok(!readyIds.includes('T-arch-mastered'), 'archived topic never appears ready');
    assert.strictEqual(full.total_topics, 10);
    assert.strictEqual(full.active_topic_count, 9);
    assert.strictEqual(full.archived_topic_count, 1);
    assert.strictEqual(full.quarantined_cycles.length, 1);
    assert.strictEqual(full.quarantined_cycles_truncated, false);
    assert.strictEqual(full.counts.quarantined, 2);

    // Default full JSON keeps every detail array and field.
    for (const detail of DETAIL_KEYS) {
      assert.ok(Array.isArray(full[detail]), `unflagged plan --json must keep ${detail}[]`);
    }
  });

  test('summary on an empty vault has the same summary key set as a populated vault', async () => {
    const full = parseJson((await runPlan({ json: true })).stdout);
    const summary = parseJson((await runPlan({ json: true, summary: true })).stdout);

    assertSummaryProjection(summary, full);
    assert.deepStrictEqual(summary, {
      total_topics: 0,
      active_topic_count: 0,
      archived_topic_count: 0,
      quarantined_cycles_truncated: false,
      counts: { due: 0, ready: 0, blocked: 0, quarantined: 0, mastered: 0, learning: 0, new: 0 },
    });
    assert.deepStrictEqual(Object.keys(summary).sort(), SUMMARY_KEYS);
    assert.ok(Array.isArray(full.reviews_due), 'empty unflagged JSON keeps its detail arrays');
  });

  test('summary preserves cycle-truncation semantics on a dense cyclic graph', async () => {
    for (let i = 0; i < 8; i++) {
      const deps = Array.from({ length: 8 }, (_, j) => `T-dense-${j}`).filter((id) => id !== `T-dense-${i}`);
      vault.write(`dense-${i}.md`, buildNote({
        id: `T-dense-${i}`,
        title: `Dense ${i}`,
        difficulty: 'beginner',
        mastery: 0,
        deps,
        extra: ['status: learning'],
      }));
    }

    const full = parseJson((await runPlan({ json: true })).stdout);
    const summary = parseJson((await runPlan({ json: true, summary: true })).stdout);

    assert.strictEqual(full.quarantined_cycles_truncated, true, 'precondition: dense graph crosses the cycle cap');
    assert.strictEqual((full.quarantined_cycles as unknown[]).length, 1000);
    assertSummaryProjection(summary, full);
    assert.strictEqual(summary.quarantined_cycles_truncated, true);
    assert.strictEqual(summary.counts.quarantined, 8);
    assert.ok(!('quarantined_cycles' in summary));
  });

  test('--summary without JSON mode is a usage error and writes nothing to stdout', async () => {
    seedMixedVault();
    const result = await runPlan({ summary: true });
    assert.strictEqual(result.exitCode, 2);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /--summary requires --json or PALEE_JSON=1/);
  });

  test('--json --summary keeps the JSON error envelope and exit 2 on a bad vault', async () => {
    fs.writeFileSync(
      path.join(vault.configDir, 'config.json'),
      JSON.stringify({ vaultPath: path.join(vault.vaultDir, 'missing-vault') }),
      'utf8'
    );
    const result = await runPlan({ json: true, summary: true });
    assert.strictEqual(result.exitCode, 2);
    assert.strictEqual(result.stdout, '');
    const error = parseJson(result.stderr);
    assert.strictEqual(error.status, 'error');
    assert.match(String(error.error), /Vault path not found/);
  });

  test('CLI flag, PALEE_JSON and default full output behave as documented', () => {
    vault.write('one.md', buildNote({
      id: 'T-one',
      title: 'One',
      difficulty: 'beginner',
      mastery: 0,
      extra: ['status: learning'],
    }));
    const env = { PALEE_NO_UPDATE_CHECK: '1' };

    const full = runCLI(['plan', '--json'], { configDir: vault.configDir, env });
    assert.strictEqual(full.status, 0, full.stderr || full.spawnError);
    const fullDoc = parseJson(full.stdout);
    assert.ok(Array.isArray(fullDoc.reviews_due), 'unflagged --json keeps the full document');
    assert.ok(Array.isArray(fullDoc.ready_to_learn));

    const summary = runCLI(['plan', '--json', '--summary'], { configDir: vault.configDir, env });
    assert.strictEqual(summary.status, 0, summary.stderr || summary.spawnError);
    const summaryDoc = parseJson(summary.stdout);
    assertSummaryProjection(summaryDoc, fullDoc);

    const envFull = runCLI(['plan'], { configDir: vault.configDir, env: { ...env, PALEE_JSON: '1' } });
    assert.strictEqual(envFull.status, 0, envFull.stderr || envFull.spawnError);
    assert.deepStrictEqual(parseJson(envFull.stdout), fullDoc, 'PALEE_JSON=1 alone keeps the full schema');

    const envSummary = runCLI(['plan', '--summary'], { configDir: vault.configDir, env: { ...env, PALEE_JSON: '1' } });
    assert.strictEqual(envSummary.status, 0, envSummary.stderr || envSummary.spawnError);
    assertSummaryProjection(parseJson(envSummary.stdout), fullDoc);

    const noJson = runCLI(['plan', '--summary'], { configDir: vault.configDir, env });
    assert.strictEqual(noJson.status, 2);
    assert.strictEqual(noJson.stdout, '');
    assert.match(noJson.stderr, /--summary requires --json or PALEE_JSON=1/);

    const zeroEnv = runCLI(['plan', '--summary'], {
      configDir: vault.configDir,
      env: { ...env, PALEE_JSON: '0' },
    });
    assert.strictEqual(zeroEnv.status, 2);
    assert.strictEqual(zeroEnv.stdout, '');
    assert.match(zeroEnv.stderr, /--summary requires --json or PALEE_JSON=1/);
  });

  test('CLI help lists --summary and --json --summary emits the JSON error envelope for a bad vault', () => {
    const env = { PALEE_NO_UPDATE_CHECK: '1' };
    const help = runCLI(['plan', '--help'], { configDir: vault.configDir, env });
    assert.strictEqual(help.status, 0, help.stderr || help.spawnError);
    assert.match(help.stdout, /--summary/);

    fs.writeFileSync(
      path.join(vault.configDir, 'config.json'),
      JSON.stringify({ vaultPath: path.join(vault.vaultDir, 'missing-vault') }),
      'utf8'
    );
    const result = runCLI(['plan', '--json', '--summary'], { configDir: vault.configDir, env });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    const error = parseJson(result.stderr);
    assert.strictEqual(error.status, 'error');
    assert.match(String(error.error), /Vault path not found/);
  });
});
