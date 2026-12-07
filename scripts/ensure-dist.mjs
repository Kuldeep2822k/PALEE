#!/usr/bin/env node
/**
 * Build `dist/` only when its inputs changed.
 *
 * Every npm `pretest*` hook used to run `npm run build`, so `npm test` followed
 * by `npm run test:fast` rebuilt TypeScript twice even when nothing changed.
 * The stamp is a content hash, not mtime: git checkout, CI caches and Windows
 * timestamp granularity all make mtime unreliable.
 */
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distEntry = path.join(root, 'dist', 'bin', 'palee.js');
const stampPath = path.join(root, 'node_modules', '.cache', 'palee-dist-stamp');
const inputs = [
  'src',
  'bin',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'scripts/ensure-dist.mjs',
];

function walk(target, files = [], extensions = null) {
  if (!fs.existsSync(target)) return files;
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walk(path.join(target, entry.name), files, extensions);
    }
    return files;
  }
  if (extensions === null || extensions.some((ext) => target.endsWith(ext))) {
    files.push(target);
  }
  return files;
}

function hashFiles(files) {
  const hash = createHash('sha256');
  for (const file of [...files].sort()) {
    hash.update(path.relative(root, file).replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function currentHash() {
  return hashFiles(
    inputs.flatMap((entry) => walk(path.join(root, entry), [], ['.ts', '.json', '.mjs']))
  );
}

function currentDistHash() {
  return hashFiles(walk(path.join(root, 'dist')));
}

function readStamp() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

function writeStamp(inputHash, distHash) {
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(stampPath, `${JSON.stringify({ input: inputHash, dist: distHash })}\n`, 'utf8');
}

const hash = currentHash();
const stamp = readStamp();
if (
  fs.existsSync(distEntry) &&
  stamp?.input === hash &&
  stamp?.dist === currentDistHash()
) {
  process.exit(0);
}

console.log('ensure-dist: inputs changed, building dist/...');
execSync('npm run build', { cwd: root, stdio: 'inherit', shell: true });
writeStamp(hash, currentDistHash());
