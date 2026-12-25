import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { reviewCommand } from '../src/cli/review';
import { assessCommand } from '../src/cli/assess';
import { progressCommand } from '../src/cli/progress';
import { sessionCommand } from '../src/cli/session';
import { loadTopics, parseFrontmatter } from '../src/storage';
import { resolveTopicQuery } from '../src/cli/topic-query';

/**
 * #313 — `next`, `plan` and `adopt` display a topic's vault path, so the learner has
 * been handed an identifier the same tool then refused. `resolveTopicQuery` now
 * accepts that exact path, but only after the ID/title lookup found nothing.
 */
async function runInTempVault(
  files: Record<string, string>,
  fn: (vaultPath: string) => Promise<void>
): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-topic-path-'));
  const vaultPath = path.join(tempDir, 'vault');
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(vaultPath, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  fs.writeFileSync(path.join(tempDir, 'config.json'), JSON.stringify({ vaultPath }, null, 2));

  const origConfigDir = process.env.PALEE_CONFIG_DIR;
  const origExitCode = process.exitCode;
  process.env.PALEE_CONFIG_DIR = tempDir;
  try {
    await fn(vaultPath);
  } finally {
    if (origConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = origConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    process.exitCode = origExitCode;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** A note with valid SM-2 state, so a review never trips the corrupt-state guard. */
function note(title: string, id: string): string {
  return [
    '---',
    'palee_schema: 1',
    `palee_id: ${id}`,
    `title: ${title}`,
    'depends_on: []',
    'topic_mastery: 0',
    'ease_factor: 2.5',
    'interval_days: 1',
    'repetition: 0',
    'lapses: 0',
    '---',
    '',
    `# ${title}`,
    '',
  ].join('\n');
}

/** Captures stdout/stderr while `fn` runs. */
async function captureOutput(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]): void => {
    chunks.push(a.map(String).join(' '));
  };
  console.error = (...a: unknown[]): void => {
    chunks.push(a.map(String).join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
  return chunks.join('\n');
}

describe('topic path resolution (#313)', () => {
  test('review accepts the exact vault path next prints for the same topic', async () => {
    await runInTempVault({ 'w/one.md': note('Alpha Basics', 'T-alpha') }, async (vaultPath) => {
      const before = loadTopics(vaultPath);
      // The string `next`/`plan` show is `LoadedTopic.path`, so that is the string
      // fed back here — nothing else in this test names the topic.
      const [firstTopic] = before;
      assert.ok(firstTopic);
      const displayed = firstTopic.path;
      assert.strictEqual(displayed, 'w/one.md');

      const output = await captureOutput(() => reviewCommand(displayed, '5'));
      assert.match(output, /Review recorded for Alpha Basics/, output);
      assert.strictEqual(process.exitCode ?? 0, 0, output);

      const { frontmatter } = parseFrontmatter(
        fs.readFileSync(path.join(vaultPath, 'w', 'one.md'), 'utf8')
      );
      assert.strictEqual(frontmatter?.repetition, 1, 'the note at that path was the one written');
    });
  });

  test('assess, progress and session all accept the same displayed path', async () => {
    await runInTempVault(
      { 'deep/nested/topic.md': note('Nested Topic', 'T-nested'), 'other.md': note('Other', 'T-other') },
      async (vaultPath) => {
        const displayed = 'deep/nested/topic.md';

        const assessOut = await captureOutput(() => assessCommand(displayed, { conceptual: '0.8' }));
        assert.match(assessOut, /Assessment recorded for Nested Topic \(T-nested\)/, assessOut);
        assert.strictEqual(process.exitCode ?? 0, 0, assessOut);

        process.exitCode = undefined;
        const progressOut = await captureOutput(() => progressCommand({ topic: displayed }));
        assert.match(progressOut, /Progress for: Nested Topic/, progressOut);
        assert.strictEqual(process.exitCode ?? 0, 0, progressOut);

        process.exitCode = undefined;
        const sessionOut = await captureOutput(() => sessionCommand('draft', { topic: displayed }));
        assert.match(sessionOut, /Draft checkpoint created/, sessionOut);
        assert.strictEqual(process.exitCode ?? 0, 0, sessionOut);
        const drafts = fs.readdirSync(path.join(vaultPath, '.palee', 'sessions'));
        const draft = drafts.find((f) => f.startsWith('DRAFT-S-'));
        assert.ok(draft, 'the path query must produce a checkpoint');
        const { frontmatter } = parseFrontmatter(
          fs.readFileSync(path.join(vaultPath, '.palee', 'sessions', draft!), 'utf8')
        );
        assert.strictEqual(
          frontmatter?.topic_id,
          'T-nested',
          'the session records the resolved palee_id, never the path'
        );
      }
    );
  });

  test('a path-shaped query resolves the note at that path, not a title containing it', async () => {
    // `notes/keep.md` is the vault path of the second note, and the first note's title also
    // contains that text. A pasted path names the note at that path: letting a title answer
    // for it is how a stale paste writes to the wrong note (the #548 A13 report).
    const files = {
      'a.md': note('Everything about notes/keep.md', 'T-keeper'),
      'notes/keep.md': note('Kept Separate', 'T-kept'),
    };
    await runInTempVault(files, async (vaultPath) => {
      const loaded = loadTopics(vaultPath);
      const resolution = resolveTopicQuery(loaded, 'notes/keep.md');
      assert.strictEqual(resolution.kind === 'single' ? resolution.topic.palee_id : resolution.kind, 'T-kept');

      const keeperBefore = fs.readFileSync(path.join(vaultPath, 'a.md'), 'utf8');
      const keptBefore = fs.readFileSync(path.join(vaultPath, 'notes', 'keep.md'), 'utf8');
      const output = await captureOutput(() => reviewCommand('notes/keep.md', '5'));
      assert.match(output, /Review recorded for Kept Separate/, output);
      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.strictEqual(fs.readFileSync(path.join(vaultPath, 'a.md'), 'utf8'), keeperBefore);
      assert.notStrictEqual(fs.readFileSync(path.join(vaultPath, 'notes', 'keep.md'), 'utf8'), keptBefore);
    });
  });

  test('the path branch is exact, so a bare basename or a substring stays refused', async () => {
    await runInTempVault({ 'w/one.md': note('Alpha Basics', 'T-alpha') }, async () => {
      // Accepting `one.md` (or `w/one`) would turn every loose fragment into a
      // candidate hunt; the displayed string is the whole path, so that is what
      // resolves.
      for (const query of ['one.md', 'w/one', 'notes/w/one.md']) {
        const output = await captureOutput(() => reviewCommand(query, '5'));
        assert.match(output, /No topic found matching/, `${query}: ${output}`);
        assert.strictEqual(process.exitCode, 2, `${query}: ${output}`);
      }
    });
  });

  test('a path no note lives at is still refused at exit 2', async () => {
    await runInTempVault({ 'w/one.md': note('Alpha Basics', 'T-alpha') }, async () => {
      const output = await captureOutput(() => reviewCommand('w/two.md', '5'));
      assert.match(output, /No topic found matching "w\/two\.md"/, output);
      assert.strictEqual(process.exitCode, 2, output);
    });
  });

  test('path case folding follows the platform, not the query spelling', async () => {
    await runInTempVault({ 'w/one.md': note('Alpha Basics', 'T-alpha') }, async (vaultPath) => {
      // The resolver's own contract first: the displayed path resolves on any platform.
      assert.strictEqual(resolveTopicQuery(loadTopics(vaultPath), 'w/one.md').kind, 'single');

      const wrongCase = await captureOutput(() => reviewCommand('W/One.md', '5'));
      if (process.platform === 'win32') {
        // The filesystem itself ignores case here, so the CLI must too — the same
        // folding `adopt`'s wikilink resolution applies (INV-48).
        assert.match(wrongCase, /Review recorded for Alpha Basics/, wrongCase);
        assert.strictEqual(process.exitCode ?? 0, 0, wrongCase);
      } else {
        assert.match(wrongCase, /No topic found matching/, wrongCase);
        assert.strictEqual(process.exitCode, 2, wrongCase);
      }
    });
  });

  test('a backslash query resolves the POSIX displayed path on every platform', async () => {
    // `relativeVaultPath` rewrites `\` to `/` when it builds `LoadedTopic.path`, so a
    // stored path never contains a backslash on any OS. Folding the query the same way
    // is therefore symmetric, not a Windows-only concession: a learner copying
    // `w\one.md` out of `session` output (which prints native separators) gets the note
    // `next` called `w/one.md`.
    await runInTempVault({ 'w/one.md': note('Alpha Basics', 'T-alpha') }, async () => {
      const output = await captureOutput(() => reviewCommand('w\\one.md', '5'));
      assert.match(output, /Review recorded for Alpha Basics/, output);
      assert.strictEqual(process.exitCode ?? 0, 0, output);
    });
  });

  test('a padded query that already matched keeps its note instead of switching to a trimmed id', async () => {
    // ` T-math ` matched one note by title before #548 A20 trimmed anything. Trimming
    // makes the same input the exact id of a different note, and an assessment or a
    // review silently recorded there is the retarget this ordering prevents.
    await runInTempVault(
      { 'a.md': note('Intro T-math basics', 'T-intro'), 'b.md': note('Math', 'T-math') },
      async (vaultPath) => {
        const loaded = loadTopics(vaultPath);
        const typed = resolveTopicQuery(loaded, 'T-math', ' T-math ');
        assert.strictEqual(
          typed.kind === 'single' ? typed.topic.palee_id : typed.kind,
          'T-intro',
          'the typed spelling is the title match, so it must win over the trimmed exact id'
        );

        // The fallback still does its job: a spelling that matches nothing at all
        // resolves through the trimmed form, which is what A20 exists for.
        const padded = resolveTopicQuery(loaded, 'T-math', '  T-math  ');
        assert.strictEqual(
          padded.kind === 'single' ? padded.topic.palee_id : padded.kind,
          'T-math'
        );
      }
    );
  });

  test('a leading dot and separator cannot redirect a stale path to a title', async () => {
    await runInTempVault({ 'other.md': note('Alpha', 'T-other') }, async (vaultPath) => {
      const loaded = loadTopics(vaultPath);
      for (const query of ['./alpha', '.\\alpha']) {
        const topics = loaded.map(topic => ({ ...topic, title: query + ' reference' }));
        assert.strictEqual(resolveTopicQuery(topics, query).kind, 'none');
        const exact = topics.map(topic => ({ ...topic, palee_id: query }));
        assert.strictEqual(resolveTopicQuery(exact, query).kind, 'single');
      }
    });
  });

  test('a path-shaped exact id still resolves, and a path collision is refused', async () => {
    // A `palee_id` may end in `.md`, and the CLI prints it, so it has to resolve. When that
    // spelling also names another note's vault path, neither reading may win silently.
    await runInTempVault({ 'a.md': note('Alpha', 'T-keep.md') }, async (vaultPath) => {
      const loaded = loadTopics(vaultPath);
      assert.strictEqual(loaded[0]?.palee_id, 'T-keep.md', 'the fixture id must load as such');
      const byId = resolveTopicQuery(loaded, 'T-keep.md');
      assert.strictEqual(resolveTopicQuery(loaded, 'T-keep.md', ' T-keep.md ').kind, 'single');
      assert.strictEqual(
        byId.kind === 'single' ? byId.topic.palee_id : byId.kind,
        'T-keep.md',
        'an exact id that spells a path still names its topic'
      );

      // Now the same spelling is also a real vault path, held by a different note.
      fs.writeFileSync(path.join(vaultPath, 'T-keep.md'), note('Collide', 'T-other'));
      const collided = resolveTopicQuery(loadTopics(vaultPath), 'T-keep.md');
      assert.strictEqual(collided.kind, 'ambiguous', 'an id/path collision must be reported, not guessed');
      // Padding must not bypass that refusal: the padded form reaches the same verdict.
      assert.strictEqual(
        resolveTopicQuery(loadTopics(vaultPath), 'T-keep.md', ' T-keep.md ').kind,
        'ambiguous',
        'a padded collision must be reported too'
      );
    });
  });

  test('two notes that normalise to one path stay in the ambiguity result', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Win32 filenames cannot carry a backslash, so the two spellings collapse to one file');
      return;
    }
    // `notes\alpha.md` and `notes/alpha.md` are two physical notes whose paths normalise to
    // the same string. The ambiguity must list both — an empty candidate list would report
    // "ambiguous" with nothing to disambiguate between.
    await runInTempVault(
      { 'notes/alpha.md': note('Forward Alpha', 'T-forward'), 'notes\\alpha.md': note('Backslash Alpha', 'T-back') },
      async (vaultPath) => {
        const resolution = resolveTopicQuery(loadTopics(vaultPath), 'notes/alpha.md');
        assert.strictEqual(resolution.kind, 'ambiguous');
        assert.strictEqual(
          resolution.kind === 'ambiguous' ? resolution.candidates.length : 0,
          2,
          'both notes must survive in the candidate list'
        );
      }
    );
  });

  test('a stale padded path is refused, not retargeted onto a note whose title carries it', async () => {
    // The learner pastes the path a previous run printed and that note has since moved. Each
    // note below carries the queried text in its *title*, so a resolution would write to it;
    // a path-shaped query is resolved only as a path and stays refused instead.
    await runInTempVault(
      {
        'b.md': note('notes/alpha.md reference', 'T-nested'),
        'c.md': note('notes/alpha notes', 'T-partial'),
        'd.md': note('note.md reference', 'T-other'),
      },
      async (vaultPath) => {
        const loaded = loadTopics(vaultPath);
        for (const [query, raw, why] of [
          ['notes/alpha.md', ' notes/alpha.md', 'a nested path that no longer exists'],
          ['notes/alpha', ' notes/alpha', 'a separator-bearing path with no suffix'],
          ['note.md', ' note.md', 'a bare note filename that no longer exists'],
        ] as const) {
          assert.strictEqual(
            resolveTopicQuery(loaded, query, raw).kind,
            'none',
            `the fallback must not resolve ${why}`
          );
        }

        const before = fs.readFileSync(path.join(vaultPath, 'b.md'), 'utf8');
        const output = await captureOutput(() => reviewCommand(' notes/alpha.md', '5'));
        assert.match(output, /No topic found matching/, output);
        assert.strictEqual(process.exitCode, 2, output);
        assert.strictEqual(
          fs.readFileSync(path.join(vaultPath, 'b.md'), 'utf8'),
          before,
          'the note whose title carries the path must not be written'
        );
      }
    );
  });

  test('a missing leading-space path cannot select the remaining unspaced note', async () => {
    const raw = ' notes/alpha.md';
    const original = note('Alpha', 'T-alpha');
    await runInTempVault({ 'notes/alpha.md': original }, async (vaultPath) => {
      const remaining = path.join(vaultPath, 'notes/alpha.md');
      for (const run of [
        () => reviewCommand(raw, '5'),
        () => assessCommand(raw, { conceptual: '0.8' }),
        () => progressCommand({ topic: raw }),
      ]) {
        process.exitCode = 0;
        const output = await captureOutput(run);
        assert.strictEqual(fs.readFileSync(remaining, 'utf8'), original, output);
        assert.strictEqual(process.exitCode, 2, output);
        assert.match(output, /No topic found matching|Topic not found/, output);
      }
    });
  });

  test('a path whose name begins with a space resolves to that note, not to the trimmed spelling', async () => {
    // `walkVault` keeps the space; the CLI prints `LoadedTopic.path` verbatim, so the
    // lookup must not trim the path it is handed back. Two notes exist on purpose: the
    // trimmed query is a valid path to the *other* one, which is why the failure mode
    // is a review recorded against the wrong topic rather than a plain refusal.
    await runInTempVault(
      {
        ' notes/alpha.md': note('Spaced Alpha', 'T-spaced'),
        'notes/alpha.md': note('Plain Alpha', 'T-plain'),
      },
      async (vaultPath) => {
        const spaced = loadTopics(vaultPath).find((t) => t.palee_id === 'T-spaced');
        assert.ok(spaced, 'the leading-space note must load as a topic');
        assert.strictEqual(spaced.path, ' notes/alpha.md');

        const output = await captureOutput(() => reviewCommand(spaced.path, '5'));
        assert.match(output, /Review recorded for Spaced Alpha/, output);
        assert.strictEqual(process.exitCode ?? 0, 0, output);

        const reviewed = parseFrontmatter(
          fs.readFileSync(path.join(vaultPath, ' notes', 'alpha.md'), 'utf8')
        );
        assert.strictEqual(reviewed.frontmatter?.repetition, 1, 'the spaced note is the one written');
        const untouched = parseFrontmatter(
          fs.readFileSync(path.join(vaultPath, 'notes', 'alpha.md'), 'utf8')
        );
        assert.strictEqual(untouched.frontmatter?.repetition, 0, 'the trimmed spelling must stay untouched');
      }
    );
  });
});
