import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { runCLI } from './harness';
import {
  writeNote,
  readNote,
  treeDigest,
  frontmatterKeys,
  bodyOf,
  OWNED,
  HUMAN_NOTE,
  startUndoSuite,
  stopUndoSuite,
  resetUndoVault,
} from './adopt-undo-helpers';

/**
 * Reversal semantics: the owned-key strip, byte-identical authored content,
 * the dry run, idempotence, the opt-out title, and CRLF/BOM preservation.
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
    const suite = startUndoSuite('palee-adopt-undo-content-');
    tempDir = suite.tempDir;
    vaultDir = suite.vaultDir;
  });

  after(() => {
    stopUndoSuite(tempDir);
  });

  beforeEach(() => {
    resetUndoVault();
  });

  test('--undo strips the owned keys and leaves authored content byte-identical', () => {
    const note = writeNote('recursion.md', HUMAN_NOTE);
    const beforeBytes = readNote(note);

    const adopt = runCLI(['adopt', note, '--yes']);
    assert.strictEqual(adopt.status, 0, adopt.stdout + adopt.stderr);
    const adoptedBytes = readNote(note);
    assert.match(adoptedBytes, /palee_id: T-/, 'adoption did its job');

    const undo = runCLI(['adopt', note, '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    const after = readNote(note);

    // 1. No owned key survives anywhere in the note.
    for (const key of OWNED) {
      assert.doesNotMatch(after, new RegExp(`^${key}:`, 'm'), `--undo left ${key} in the frontmatter`);
    }
    assert.doesNotMatch(after, /palee_id/, 'the id is gone, not renamed');

    // 2. The standalone human comment is byte-identical to what was written before
    //    adoption ever ran.
    const standalone = '# a standalone comment about this file, mine';
    assert.ok(beforeBytes.split('\n').includes(standalone), 'the planted comment exists');
    assert.ok(
      after.split('\n').includes(standalone),
      'the comment survived adoption and un-adoption verbatim'
    );

    // 2b. The aligned trailing comment: `--undo` must not move it. Its column
    //     padding is normalised by the CST re-emit that `adopt` performs on the way
    //     in, so the honest comparison for a removal is against the adopted bytes —
    //     and the text itself is what has to survive either way.
    const trailingText = '# aligned trailing comment, mine';
    assert.ok(after.includes(trailingText), 'the trailing comment text survived');
    const lineOf = (text: string, needle: string): string =>
      text.split('\n').find((l) => l.includes(needle)) ?? '';
    assert.strictEqual(
      lineOf(after, trailingText),
      lineOf(adoptedBytes, trailingText),
      'the removal changed nothing on the line the comment sits on'
    );

    // 3. Every authored key survives, with its value and its ordering.
    const authored = ['author', 'title', 'tags', 'review_by', 'my_block'];
    assert.deepStrictEqual(
      frontmatterKeys(after).filter((k) => authored.includes(k)),
      authored,
      'authored keys keep their order and none is dropped'
    );
    assert.match(after, /my_block: \|\r?\n {2}free text I keep in the frontmatter/);
    assert.match(after, / {2}# not a comment, part of the block scalar/, 'block scalar content is not a comment');

    // 4. The body is byte-for-byte what it was before adoption ever ran.
    assert.strictEqual(bodyOf(after), bodyOf(beforeBytes), 'the body is untouched, byte for byte');
    assert.match(after, /# a heading inside a fence/);

    // 5. The run reports which keys it removed.
    assert.match(undo.stdout, /Keys removed:.*palee_id/, undo.stdout);
  });

  test('--undo --dry-run changes not one byte of the vault and names the keys', () => {
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);

    const beforeDigest = treeDigest(vaultDir);
    const dry = runCLI(['adopt', note, '--undo', '--dry-run']);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);

    assert.strictEqual(treeDigest(vaultDir), beforeDigest, 'a dry run writes nothing, anywhere');
    assert.match(dry.stdout, /Dry-run complete\. No files were modified\./, dry.stdout);
    // The required output: which note, and exactly which keys.
    assert.match(dry.stdout, /recursion\.md \(T-\d{8}-\d{6}-[0-9a-f]{8}\)/, dry.stdout);
    assert.match(dry.stdout, /removes: palee_id, palee_schema, difficulty/, dry.stdout);
    assert.match(dry.stdout, /due_at/, dry.stdout);
    assert.match(readNote(note), /palee_id: T-/, 'the preview was honest about not acting');
  });

  test('--undo is idempotent: the second run reports not adopted at exit 0', () => {
    const note = writeNote('recursion.md', HUMAN_NOTE);
    runCLI(['adopt', note, '--yes']);

    const first = runCLI(['adopt', note, '--undo', '--yes']);
    assert.strictEqual(first.status, 0, first.stdout + first.stderr);
    const afterFirst = readNote(note);
    assert.doesNotMatch(afterFirst, /palee_id/);

    const second = runCLI(['adopt', note, '--undo', '--yes']);
    assert.strictEqual(second.status, 0, `a repeat undo is not an error: ${second.stderr}`);
    assert.match(second.stdout, /recursion\.md is not adopted/, second.stdout);
    assert.match(second.stdout, /nothing to un-adopt/, second.stdout);
    assert.strictEqual(readNote(note), afterFirst, 'and it wrote nothing on the repeat');
  });

  test('a batch undo leaves notes that were never adopted alone', () => {
    writeNote('adopted-a.md', '---\ntitle: A\nauthor: human\n---\n# A\n');
    writeNote('adopted-b.md', '---\ntitle: B\nauthor: human\n---\n# B\n');
    const stranger = writeNote('journal.md', '---\ntitle: Journal\ndifficulty: hard-won\n---\n# Journal\n');
    const strangerBefore = readNote(stranger);

    const adopt = runCLI(['adopt', '--all', '--exclude', 'journal.md', '--yes']);
    assert.strictEqual(adopt.status, 0, adopt.stdout + adopt.stderr);
    assert.match(readNote(stranger), /title: Journal/, 'the excluded note was never adopted');
    assert.doesNotMatch(readNote(stranger), /palee_id/);

    const undo = runCLI(['adopt', '--all', '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    assert.match(undo.stdout, /Ready to Undo: {4}2 notes/, undo.stdout);
    assert.match(undo.stdout, /Not Adopted: {6}1 notes/, undo.stdout);

    assert.doesNotMatch(readNote('adopted-a.md'), /palee_id/);
    assert.doesNotMatch(readNote('adopted-b.md'), /palee_id/);
    // `difficulty` is on the owned list, but only ever for an adopted note: an
    // untracked note's own key is nobody else's to remove.
    assert.strictEqual(readNote(stranger), strangerBefore, 'the untracked note is untouched');
  });

  test('the owned set is exactly what adoption writes, plus the opt-out title', () => {
    // Derived from a real adopt run rather than from the prose: the frontmatter
    // keys adoption added are the set undo must clear. If adopt starts writing a
    // new key, this fails before --undo silently begins leaving it behind.
    writeNote('probe.md', '---\nauthor: human\n---\n# Probe\n');
    const beforeKeys = frontmatterKeys(readNote('probe.md'));

    runCLI(['adopt', 'probe.md', '--difficulty', 'advanced', '--yes']);
    const written = frontmatterKeys(readNote('probe.md')).filter((k) => !beforeKeys.includes(k));
    assert.ok(
      written.length >= 14,
      `adoption should have written a full tracking block, got ${written.join(', ')}`
    );
    assert.ok(
      written.every((k) => OWNED.includes(k) || k === 'title'),
      `every key adoption wrote is owned or the un-owned title, got ${written.join(', ')}`
    );

    const keptTitle = runCLI(['adopt', 'probe.md', '--undo', '--yes']);
    assert.strictEqual(keptTitle.status, 0, keptTitle.stdout + keptTitle.stderr);
    assert.deepStrictEqual(
      frontmatterKeys(readNote('probe.md')),
      [...beforeKeys, 'title'],
      'every owned key is gone and the un-owned title is the only residue'
    );
    assert.match(keptTitle.stdout, /Kept `title`/, keptTitle.stdout);
    assert.match(keptTitle.stdout, /--drop-title/, keptTitle.stdout);

    // Same note, same adoption, the judgement handed to the user instead.
    writeNote('probe.md', '---\nauthor: human\n---\n# Probe\n');
    runCLI(['adopt', 'probe.md', '--difficulty', 'advanced', '--yes']);
    const dropped = runCLI(['adopt', 'probe.md', '--undo', '--drop-title', '--yes']);
    assert.strictEqual(dropped.status, 0, dropped.stdout + dropped.stderr);
    assert.deepStrictEqual(frontmatterKeys(readNote('probe.md')), beforeKeys);
    assert.match(dropped.stdout, /Keys removed: .*title/, dropped.stdout);
  });

  test('--undo keeps frontmatter keys adoption never writes (status, topic, dependencies)', () => {
    // A note adopted earlier, then hand-annotated with keys adoption does not
    // write. Reversal restores only what adoption added, so these survive —
    // the old owned-key list over-reached and deleted them (#299).
    const annotated = [
      '---',
      'author: human',
      'status: in-progress',
      'topic: Algebra',
      'dependencies:',
      '  - hand-written-one',
      '  - hand-written-two',
      '---',
      '# Probe',
      '',
    ].join('\n');
    writeNote('probe.md', annotated);

    const adopt = runCLI(['adopt', 'probe.md', '--yes']);
    assert.strictEqual(adopt.status, 0, adopt.stdout + adopt.stderr);
    assert.match(readNote('probe.md'), /palee_id: T-/, 'adoption ran');

    const undo = runCLI(['adopt', 'probe.md', '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    const after = readNote('probe.md');

    assert.doesNotMatch(after, /^palee_id:/m, 'the owned keys adoption added are gone');
    assert.doesNotMatch(after, /^depends_on:/m, 'the adopted depends_on is gone');
    for (const kept of ['status: in-progress', 'topic: Algebra']) {
      assert.ok(after.includes(kept), `--undo wrongly removed the hand-authored "${kept}"`);
    }
    assert.match(
      after,
      /dependencies:\r?\n {2}- hand-written-one\r?\n {2}- hand-written-two/,
      'the hand-authored legacy dependencies list survived'
    );
    assert.ok(after.includes('author: human'), 'other authored keys survive too');
  });

  test('a chained batch undo removes the edges and the provenance label too', () => {
    fs.mkdirSync(path.join(vaultDir, 'mod'), { recursive: true });
    writeNote('mod/01-one.md', '---\ntitle: One\n---\n# One\n');
    writeNote('mod/02-two.md', '---\ntitle: Two\n---\n# Two\n');

    const chain = runCLI(['adopt', 'mod', '--auto-chain', '--yes']);
    assert.strictEqual(chain.status, 0, chain.stdout + chain.stderr);
    assert.match(readNote('mod/02-two.md'), /depends_on_source: numbered/);

    const undo = runCLI(['adopt', 'mod', '--undo', '--yes']);
    assert.strictEqual(undo.status, 0, undo.stdout + undo.stderr);
    assert.match(undo.stdout, /removes: .*depends_on, .*depends_on_source/, undo.stdout);
    assert.doesNotMatch(readNote('mod/02-two.md'), /depends_on/);
    assert.match(readNote('mod/02-two.md'), /title: Two/, 'the authored title stays');
  });

  test('a note with no frontmatter before adoption comes back byte-identical', () => {
    // The commonest shape in a curriculum vault. Two things have to be true: no
    // orphan `{}` block where the tracking used to be, and the body exactly as it
    // was. `title` is the one key adoption leaves by default, so the byte-identical
    // claim belongs to `--drop-title`, and the default claim is "one key, named".
    const pristine = '# Plain\n\nNothing in the frontmatter, because there was none.\n';
    writeNote('plain.md', pristine);

    runCLI(['adopt', 'plain.md', '--yes']);
    assert.match(readNote('plain.md'), /^---\r?\npalee_id: T-/);

    runCLI(['adopt', 'plain.md', '--undo', '--yes']);
    assert.strictEqual(
      readNote('plain.md'),
      `---\ntitle: Plain\n---\n${pristine}`,
      'the only residue is the minted title, and the block is not an empty `{}`'
    );
    assert.doesNotMatch(readNote('plain.md'), /\{\}/, 'no empty-mapping block was left behind');

    writeNote('plain.md', pristine);
    runCLI(['adopt', 'plain.md', '--yes']);
    runCLI(['adopt', 'plain.md', '--undo', '--drop-title', '--yes']);
    assert.strictEqual(readNote('plain.md'), pristine, 'with --drop-title the file is byte-identical');
  });

  test('--drop-title without --undo is a usage refusal', () => {
    // A qualifier for one mode must not be accepted by the other, where it would
    // be silently inert — the same refusal `--chain-tier` without `--auto-chain` gets.
    const note = writeNote('recursion.md', HUMAN_NOTE);
    const before = treeDigest(vaultDir);

    const run = runCLI(['adopt', note, '--drop-title', '--yes']);
    assert.strictEqual(run.status, 2, run.stdout + run.stderr);
    assert.match(run.stderr, /--drop-title requires --undo/, run.stderr);
    assert.strictEqual(treeDigest(vaultDir), before, 'and the refusal wrote nothing');
  });

  test('a CRLF note keeps CRLF and a BOM note keeps its BOM', () => {
    const crlf = writeNote('crlf.md', '---\r\ntitle: CRLF\r\nauthor: human\r\n---\r\n\r\n# CRLF\r\n');
    runCLI(['adopt', crlf, '--yes']);
    assert.match(readNote(crlf), /palee_id: T-\d{8}-\d{6}-[0-9a-f]{8}\r\n/);

    runCLI(['adopt', crlf, '--undo', '--yes']);
    const undone = readNote(crlf);
    const closingFence = undone.indexOf('\r\n---', 4);
    assert.ok(closingFence > 0, 'the block still closes with a CRLF break');
    const block = undone.slice(0, closingFence);
    const lf = (block.match(/\n/g) ?? []).length;
    const crlfCount = (block.match(/\r\n/g) ?? []).length;
    assert.strictEqual(lf, crlfCount, 'no bare LF slipped into a CRLF block');
    assert.match(undone, /author: human\r\n/);

    const bom = writeNote('bom.md', '\uFEFF---\ntitle: Bom\nauthor: human\n---\n# Bom\n');
    runCLI(['adopt', bom, '--yes']);
    runCLI(['adopt', bom, '--undo', '--yes']);
    const bomBytes = fs.readFileSync(path.join(vaultDir, bom));
    assert.strictEqual(bomBytes[0], 0xef, 'the UTF-8 BOM is still the first byte on disk');
    assert.match(bomBytes.toString('utf8'), /author: human/, 'and the authored key survived');
  });
});
