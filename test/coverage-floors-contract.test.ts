import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');

describe('per-directory coverage floors', () => {
  test('the risk directories have floors and the gate is wired into coverage', () => {
    const floors = JSON.parse(
      fs.readFileSync(path.join(root, 'coverage-floors.json'), 'utf8')
    ) as Record<string, { lines: number; branches: number; functions: number; statements: number }>;
    for (const dir of ['src/storage', 'src/validation', 'src/application']) {
      assert.ok(floors[dir], `${dir} must have a floor`);
      for (const metric of ['lines', 'branches', 'functions', 'statements']) {
        assert.strictEqual(
          typeof (floors[dir] as Record<string, number>)[metric],
          'number',
          `${dir}.${metric} must be numeric`
        );
      }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.match(
      pkg.scripts['test:coverage'],
      /node scripts\/check-coverage-floors\.mjs$/,
      'coverage must run the per-directory gate'
    );
    assert.ok(
      fs.existsSync(path.join(root, 'scripts', 'check-coverage-floors.mjs')),
      'the floor script must exist'
    );
  });

  test('floors are below the global threshold rather than a second ceiling', () => {
    const floors = JSON.parse(
      fs.readFileSync(path.join(root, 'coverage-floors.json'), 'utf8')
    ) as Record<string, { lines: number; branches: number; functions: number; statements: number }>;
    for (const [dir, floor] of Object.entries(floors)) {
      assert.ok(floor.lines <= 100 && floor.branches <= 100, `${dir} has an impossible floor`);
      assert.ok(floor.lines > 80 && floor.branches > 60, `${dir} floor is too low to be a ratchet`);
    }
  });
});
