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

/**
 * Text with fenced blocks dropped, tracking each block's own delimiter.
 *
 * @remarks
 * A closing fence must use the opener's character, be at least as long, and
 * carry nothing but whitespace after it — otherwise a shorter fence inside a
 * longer block would close the match early and the real closer would open a new
 * block, hiding the prose between them from the checks below.
 *
 * @param text - Markdown source
 * @returns The same text without fenced blocks
 */
function stripFencedBlocks(text: string): string {
  const out: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of text.split('\n')) {
    if (fence === null) {
      const token = /^\s{0,3}(`{3,}|~{3,})[^\n]*$/.exec(line)?.[1];
      if (token !== undefined) {
        fence = { char: token.charAt(0), length: token.length };
        continue;
      }
      out.push(line);
      continue;
    }
    const closer = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
    if (closer !== undefined && closer.charAt(0) === fence.char && closer.length >= fence.length) {
      fence = null;
    }
  }
  return out.join('\n');
}

/**
 * A page's prose with fenced blocks dropped and inline code spans collapsed to
 * `code`.
 *
 * @remarks
 * A link written inside a code span — `[setup](01-a.md)` as an example — is
 * documentation about links, not a citation, so it is not this check's business.
 * Collapsing to a plain word keeps the "citation after inline code" case visible:
 * the closing backtick becomes the placeholder, so the text still has a token
 * immediately before the link.
 *
 * @param text - Markdown source
 * @returns The text a glued-citation check should inspect
 */
function proseOnly(text: string): string {
  return stripFencedBlocks(text).replace(/(`+)[^`]*?\1/g, 'code');
}

/** A token character flush against a link: the fragment includes both. */
const GLUED_LINK = /[A-Za-z0-9)\]`.](\[[^\]\n]+\]\([^)\n]+\))/g;

/**
 * Citations glued to the token before them, outside code.
 *
 * @param text - Markdown source
 * @returns The offending fragments, one per glued citation
 */
function gluedCitations(text: string): string[] {
  return proseOnly(text).match(GLUED_LINK) ?? [];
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
      const matches = gluedCitations(fs.readFileSync(file, 'utf8'));
      if (matches.length > 0) glued.push(`${path.relative(DOCS_ROOT, file)}: ${matches[0]}`);
    }
    assert.deepStrictEqual(glued, [], 'put a space before a citation link');
  });

  test('the glued-citation check tells prose from code examples', () => {
    const glued = gluedCitations('run `palee next`[src/cli/next.ts](next.ts) before planning');
    assert.strictEqual(glued.length, 1, 'a citation flush against inline code is flagged');
    const first = glued[0];
    assert.ok(first, 'the flagged fragment is reported');
    assert.match(first, /\[src\/cli\/next\.ts\]/);
    assert.deepStrictEqual(
      gluedCitations('a markdown link (`[setup](01-a.md)` inside the note) is relative'),
      [],
      'a link written inside a code span is an example, not a citation'
    );
    assert.deepStrictEqual(
      gluedCitations('```md\n[setup](01-a.md)\n```\n'),
      [],
      'a link inside a fenced block is an example, not a citation'
    );
    const nested = [
      '````text',
      '```',
      '````',
      'Token[ref](x)',
      '```text',
      'example',
      '```',
    ].join('\n');
    assert.strictEqual(
      gluedCitations(nested).length,
      1,
      'a shorter fence cannot close a longer block, so the prose between them is still checked'
    );
  });
});
