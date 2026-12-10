import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runCLI } from './harness';
import { Lock } from '../src/storage/lock';

/**
 * The lock-conflict family, isolated from the parallel suite on purpose.
 *
 * @remarks
 * C3-H1 (issue #522) recorded this family failing intermittently under
 * full-suite load and never in isolation: each case holds a real lock and
 * spawns the real CLI, so it competes with every other test file the runner
 * schedules beside it. This file therefore ends in `.slowtest.ts`, which the
 * default `*.test.ts` glob does not match, and runs from its own CI job with a
 * per-test budget above the CLI spawn budget and no retries. A retry here
 * would turn an intermittent lock defect into a green build.
 *
 * Run locally with `npm run test:lock-conflicts`.
 */

/** Generous per-test budget: above the 120 s CLI spawn budget, below the job timeout. */
const TEST_TIMEOUT_MS = 180_000;

describe('CLI lock conflicts (isolated from the parallel suite)', () => {
  let tempDir: string;
  let vaultDir: string;
  let origConfigDir: string | undefined;

  before(() => {
    origConfigDir = process.env.PALEE_CONFIG_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-lock-conflicts-'));
    vaultDir = path.join(tempDir, 'vault');
    fs.mkdirSync(vaultDir);
    process.env.PALEE_CONFIG_DIR = tempDir;
    fs.writeFileSync(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ vaultPath: vaultDir }, null, 2),
      'utf8'
    );
  });

  after(() => {
    if (origConfigDir !== undefined) {
      process.env.PALEE_CONFIG_DIR = origConfigDir;
    } else {
      delete process.env.PALEE_CONFIG_DIR;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('review command exits with code 4 on concurrent lock conflict', { timeout: TEST_TIMEOUT_MS }, async () => {
    const lockNotePath = path.join(vaultDir, 'lock-conflict-review.md');
    try {
      fs.writeFileSync(
        lockNotePath,
        `---\npalee_id: T-lock-review\npalee_schema: 1\ntitle: Lock Conflict Review\ndifficulty: beginner\ndepends_on: []\ntopic_mastery: 0.5\n---\n# Lock Conflict Review\n`,
        'utf8'
      );

      const lock = new Lock(vaultDir, lockNotePath);
      await lock.acquire();

      try {
        const result = runCLI(['review', 'T-lock-review', '4']);
        assert.strictEqual(result.status, 4, `Expected exit code 4 on lock conflict, got ${result.status}. Stderr: ${result.stderr}`);
        assert.match(result.stderr, /Lock conflict|conflict/i);
      } finally {
        lock.release();
      }
    } finally {
      if (fs.existsSync(lockNotePath)) {
        fs.unlinkSync(lockNotePath);
      }
    }
  });

  test('adopt command exits with code 4 on concurrent lock conflict', { timeout: TEST_TIMEOUT_MS }, async () => {
    const lockAdoptPath = path.join(vaultDir, 'lock-conflict-adopt.md');
    try {
      fs.writeFileSync(
        lockAdoptPath,
        `# Unadopted Note\nThis note is undergoing concurrent modification.\n`,
        'utf8'
      );

      const lock = new Lock(vaultDir, lockAdoptPath);
      await lock.acquire();

      try {
        const result = runCLI(['adopt', lockAdoptPath, '--yes']);
        assert.strictEqual(result.status, 4, `Expected exit code 4 on lock conflict, got ${result.status}. Stderr: ${result.stderr}`);
        assert.match(result.stderr, /Lock conflict|conflict/i);
      } finally {
        lock.release();
      }
    } finally {
      if (fs.existsSync(lockAdoptPath)) {
        fs.unlinkSync(lockAdoptPath);
      }
    }
  });

  test('roadmap command exits with code 4 on concurrent lock conflict', { timeout: TEST_TIMEOUT_MS }, async () => {
    const roadmapFile = path.join(tempDir, 'conflict-roadmap.yaml');
    const targetNote = path.join(vaultDir, 'roadmap-conflict-target.md');
    try {
      fs.writeFileSync(
        roadmapFile,
        `topics:\n  - id: T-roadmap-lock\n    title: Roadmap Lock Test\n    path: roadmap-conflict-target.md\n    difficulty: beginner\n`,
        'utf8'
      );

      const lock = new Lock(vaultDir, targetNote);
      await lock.acquire();

      try {
        const result = runCLI(['roadmap', '--from', roadmapFile, '--yes']);
        assert.strictEqual(result.status, 4, `Expected exit code 4 on roadmap lock conflict, got ${result.status}. Stderr: ${result.stderr}`);
        assert.match(result.stderr, /Lock conflict|conflict/i);
      } finally {
        lock.release();
      }
    } finally {
      if (fs.existsSync(roadmapFile)) fs.unlinkSync(roadmapFile);
      if (fs.existsSync(targetNote)) fs.unlinkSync(targetNote);
    }
  });
});
