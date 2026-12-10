import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import {
  writeNote,
  readNote,
  startUndoSuite,
  stopUndoSuite,
  resetUndoVault,
} from './adopt-undo-helpers';

/**
 * Scope and unreadable notes: directory/include/exclude/tag selection, an
 * unparseable frontmatter, notes at both sides of the read cap, and an unusable
 * palee_id.
 *
 * @remarks
 * Split from `test/cli-adopt-undo.test.ts` so the file can run in its own test worker.
 * The describe title and every test name are unchanged, so CI output stays
 * greppable; fixtures live in `test/adopt-undo-helpers.ts`.
 */

describe('palee adopt --undo reverses adoption without touching authored content', () => {
  let tempDir: string;
  let vaultDir: string;

  before(() => {
    const suite = startUndoSuite('palee-adopt-undo-scope-');
    tempDir = suite.tempDir;
    vaultDir = suite.vaultDir;
  });

  after(() => {
    stopUndoSuite(tempDir);
  });

  beforeEach(() => {
    resetUndoVault();
  });

  test('scope selection is adoption\'s: directory, --include, --exclude, --tag', () => {
    fs.mkdirSync(path.join(vaultDir, 'sub'), { recursive: true });
    writeNote('in-scope.md', '---\ntitle: In\n---\n# In\n');
    writeNote('sub/nested.md', '---\ntitle: Nested\n---\n# Nested\n');

    runCLI(['adopt', '--all', '--yes']);
    assert.match(readNote('in-scope.md'), /palee_id/);
    assert.match(readNote('sub/nested.md'), /palee_id/);

    // A directory scope reaches only what is under it.
    const scoped = runCLI(['adopt', 'sub', '--undo', '--yes']);
    assert.strictEqual(scoped.status, 0, scoped.stdout + scoped.stderr);
    assert.doesNotMatch(readNote('sub/nested.md'), /palee_id/);
    assert.match(readNote('sub/nested.md'), /title: Nested/);
    assert.match(readNote('in-scope.md'), /palee_id/, 'the note outside the directory is untouched');

    // `--exclude` refuses its own target, `--include` selects it.
    runCLI(['adopt', '--all', '--undo', '--yes', '--exclude', 'in-scope.md']);
    assert.match(readNote('in-scope.md'), /palee_id/, 'excluded from its own undo');

    runCLI(['adopt', '--all', '--undo', '--yes', '--include', 'in-scope.md']);
    assert.doesNotMatch(readNote('in-scope.md'), /palee_id/, 'included means selected');

    // `--tag` gates on the note's own tags, which undo must not remove first.
    // Block style, because a flow sequence is re-spaced by the CST re-emit that
    // `adopt` itself already performs (`tags: [a]` → `tags: [ a ]`): undo inherits
    // the storage layer's serialisation, and this assertion is about survival.
    const tagged = writeNote('tagged.md', '---\ntitle: Tagged\ntags:\n  - cs/grade-a\n---\n# Tagged\n');
    runCLI(['adopt', tagged, '--yes']);
    const tagRun = runCLI(['adopt', '--all', '--undo', '--yes', '--tag', 'cs/grade-a']);
    assert.strictEqual(tagRun.status, 0, tagRun.stdout + tagRun.stderr);
    assert.doesNotMatch(readNote(tagged), /palee_id/);
    assert.match(readNote(tagged), /tags:\r?\n {2}- cs\/grade-a/, 'the tag that selected it survives');
    assert.doesNotMatch(
      readNote(tagged),
      /^tags: \[ cs\/grade-a \]$/,
      'the list was not reflowed out of shape by the removal'
    );
  });

  test('a note whose frontmatter will not parse is named and skipped, not rewritten', () => {
    const broken = writeNote('broken.md', '---\npalee_id: T-mine\ndepends_on: [unclosed\n---\n# Broken\n');
    const before = readNote(broken);
    const healthy = writeNote('healthy.md', '---\ntitle: Healthy\n---\n# Healthy\n');
    runCLI(['adopt', healthy, '--yes']);

    const undo = runCLI(['adopt', '--all', '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, `one unreadable note must not fail the run: ${undo.stderr}`);
    assert.match(undo.stdout + undo.stderr, /broken\.md/);
    assert.match(undo.stdout + undo.stderr, /frontmatter will not parse/);
    assert.strictEqual(readNote(broken), before, 'its bytes, including its own id, are untouched');
    assert.doesNotMatch(readNote(healthy), /palee_id/, 'the readable note was still reversed');
  });

  // #565 P1-10: un-adopting a note over the read cap would rewrite a file the rest of the
  // CLI can never load again. The boundary is asserted from both sides.
  test('a note over the read cap is named under its own heading and left untouched', () => {
    const oversized = writeNote(
      'oversized.md',
      `---\npalee_id: T-huge\ntitle: Huge\n---\n# Huge\n\n${'x'.repeat(513 * 1024)}\n`
    );
    const before = readNote(oversized);

    const undo = runCLI(['adopt', '--all', '--undo', '--yes', '--verbose']);
    const output = undo.stdout + undo.stderr;
    assert.strictEqual(undo.status, 0, `one oversized note must not fail the run: ${output}`);
    assert.match(output, /Oversized:\s+1 notes/, 'counted under its own heading');
    assert.match(output, /oversized\.md/, 'and named');
    assert.doesNotMatch(output, /frontmatter will not parse/, 'an oversized note is not a malformed one');
    assert.strictEqual(readNote(oversized), before, 'its bytes are untouched');
  });

  test('a note over the read cap named on its own is refused with exit 2 and no write', () => {
    const oversized = writeNote(
      'oversized-single.md',
      `---\npalee_id: T-solo\ntitle: Solo\n---\n# Solo\n\n${'x'.repeat(513 * 1024)}\n`
    );
    const before = readNote(oversized);

    const undo = runCLI(['adopt', oversized, '--undo', '--yes']);
    assert.strictEqual(undo.status, 2, `a single oversized note is invalid usage: ${undo.stdout}${undo.stderr}`);
    assert.match(undo.stdout + undo.stderr, /Oversized source: \d+ bytes exceeds/);
    assert.strictEqual(readNote(oversized), before, 'nothing was written');
  });

  test('a note just under the read cap is still reversed', () => {
    const underCap = writeNote('under-cap.md', `---\ntitle: Under Cap\n---\n# Under Cap\n\n${'x'.repeat(510 * 1024)}\n`);
    const adopt = runCLI(['adopt', underCap, '--yes']);
    assert.strictEqual(adopt.status, 0, adopt.stdout + adopt.stderr);
    assert.match(readNote(underCap), /palee_id/, 'the note was adopted, so undo has work to do');

    const undo = runCLI(['adopt', underCap, '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    assert.doesNotMatch(readNote(underCap), /palee_id/, 'a note under the ceiling is still reversed');
  });

  test('a non-string palee_id is left alone rather than guessed at', () => {
    // `loadTopics` requires a non-empty string, so `palee_id: 12345` names no topic
    // anywhere in the CLI. Undo mirrors adoption's B7 rule: name it, count it, and
    // do not rewrite frontmatter whose authorship cannot be established.
    const note = writeNote('numeric.md', '---\npalee_id: 12345\ntitle: Numeric\n---\n# Numeric\n');
    const before = readNote(note);

    const undo = runCLI(['adopt', '--all', '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    assert.match(undo.stdout, /Unusable palee_id: {2}1 notes/, undo.stdout);
    assert.strictEqual(readNote(note), before);
  });

  test('an unclosed frontmatter opener is reported as unreadable, not as unadopted', () => {
    const note = writeNote('half.md', '---\npalee_id: T-mine\ntitle: Half\n\n# Half\n');
    const before = readNote(note);

    const batch = runCLI(['adopt', '--all', '--undo', '--yes']);
    assert.strictEqual(batch.status, 0, batch.stdout + batch.stderr);
    assert.match(batch.stdout, /never closes/, batch.stdout);
    assert.strictEqual(readNote(note), before);

    const single = runCLI(['adopt', note, '--undo', '--yes']);
    assert.strictEqual(single.status, 0, single.stdout + single.stderr);
    assert.match(single.stdout, /never closes it/, single.stdout);
    assert.strictEqual(readNote(note), before);
  });

  test('a comment sitting on a PALEE key is disclosed, not silently dropped', () => {
    // The one authored byte class a CST key removal cannot keep: the yaml library
    // attaches a comment to the node it precedes, so deleting the node deletes the
    // annotation. Hiding that would make the dry-run dishonest.
    const note = writeNote('annotated.md', '---\nauthor: human\n---\n# Annotated\n');
    runCLI(['adopt', note, '--yes']);
    const adopted = readNote(note);
    const annotated = adopted.replace(/^palee_id:/m, '# why this note is tracked\npalee_id:');
    assert.notStrictEqual(annotated, adopted, 'the owned key was found to annotate');
    fs.writeFileSync(path.join(vaultDir, note), annotated, 'utf8');

    const dry = runCLI(['adopt', note, '--undo', '--dry-run']);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Warning: removes the comment/, dry.stdout);
    assert.match(dry.stdout, /why this note is tracked/, dry.stdout);
    assert.match(readNote(note), /palee_id/, 'and a dry run still writes nothing');

    const committed = runCLI(['adopt', note, '--undo', '--yes']);
    assert.strictEqual(committed.status, 0, committed.stdout + committed.stderr);
    assert.match(
      committed.stdout,
      /why this note is tracked/,
      'the run repeats the warning, not only the preview'
    );
    assert.match(readNote(note), /author: human/, 'the authored key beside it is untouched');
  });
});
