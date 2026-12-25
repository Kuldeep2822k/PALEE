#!/usr/bin/env node
/**
 * Enforce per-directory coverage floors.
 *
 * The global c8 threshold is an average: a strong `src/validation` can hide a
 * weak `src/storage`, which is exactly where a missed branch means a wrong exit
 * code or a lost write. These floors sit below the current measured values; they
 * are a ratchet against regression, not a target to raise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reportPath = path.join(root, 'coverage', 'coverage-summary.json');
const floorsPath = path.join(root, 'coverage-floors.json');

if (!fs.existsSync(reportPath)) {
  console.error('coverage: no coverage/coverage-summary.json; run `npm run test:coverage` first');
  process.exit(1);
}

const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const floors = JSON.parse(fs.readFileSync(floorsPath, 'utf8'));
const metrics = ['lines', 'branches', 'functions', 'statements'];

const totals = Object.fromEntries(
  Object.keys(floors).map((dir) => [
    dir,
    {
      ...Object.fromEntries(metrics.map((metric) => [metric, { covered: 0, total: 0 }])),
      matched: 0,
    },
  ])
);

for (const [file, data] of Object.entries(report)) {
  if (file === 'total') continue;
  const rel = path.relative(root, file).replaceAll('\\', '/');
  const dir = Object.keys(floors).find((candidate) => rel.startsWith(`${candidate}/`));
  if (!dir) continue;
  totals[dir].matched += 1;
  for (const metric of metrics) {
    totals[dir][metric].covered += data[metric].covered;
    totals[dir][metric].total += data[metric].total;
  }
}

const failures = [];
const rows = [];
for (const [dir, floor] of Object.entries(floors)) {
  const row = { directory: dir };
  if (totals[dir].matched === 0) {
    failures.push(`${dir}: no matching coverage entries`);
    continue;
  }
  for (const metric of metrics) {
    const { covered, total } = totals[dir][metric];
    const pct = total === 0 ? 100 : (covered / total) * 100;
    row[metric] = `${pct.toFixed(2)}% (${covered}/${total})`;
    if (pct + 1e-9 < floor[metric]) {
      failures.push(`${dir}: ${metric} ${pct.toFixed(2)}% < ${floor[metric]}%`);
    }
  }
  rows.push(row);
}

console.table(rows);
if (failures.length > 0) {
  console.error('\ncoverage floors failed:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('coverage floors passed');
