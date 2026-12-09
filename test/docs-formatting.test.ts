import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const DOCS_ROOT = path.resolve(__dirname, '..', 'docs');

function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.vitepress') continue;
      out.push(...markdownFiles(full));
    } else if (entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

describe('documentation source formatting', () => {
  test('no generator-emitted Sources paragraphs', () => {
    const bad = markdownFiles(DOCS_ROOT).filter((file) =>
      /^Sources:/m.test(fs.readFileSync(file, 'utf8'))
    );
    assert.deepStrictEqual(bad, [], 'remove literal Sources: paragraphs; cite inline or in a details block');
  });

  test('inline links are not glued to the preceding token', () => {
    const glued: string[] = [];
    for (const file of markdownFiles(DOCS_ROOT)) {
      const text = fs.readFileSync(file, 'utf8');
      const matches = text.match(/[A-Za-z0-9)\]`.]\[[^\]\n]+\]\([^)\n]+\)/g);
      if (matches) glued.push(`${path.relative(DOCS_ROOT, file)}: ${matches[0]}`);
    }
    assert.deepStrictEqual(glued, [], 'put a space before a citation link');
  });
});
