import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import roadmapCommand from '../src/cli/roadmap';
import { saveConfig } from '../src/cli/config';
import { Lock, parseFrontmatter } from '../src/storage';

/**
 * #655 — two roadmap-import races that used to escape the per-topic isolation:
 *
 * 1. `realpathSync` ran outside `inspectExistingNote`'s lstat try, so a target
 *    removed between the two calls threw before the per-topic loop and failed
 *    the whole import instead of blocking that one topic.
 * 2. A new note that depends on `T-a` could be written before `T-a`'s update
 *    (which removes `T-a`'s dangling edge to it) hit an OCC conflict, leaving
 *    both edges on disk as a cycle the dangling-edge report cannot see.
 */
describe('roadmap import isolates inspection races and never lands a cycle (#655)', () => {
  let tempDir: string;
  let prevConfigDir: string | undefined;

  before(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-roadmap-races-')));
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    process.env.PALEE_CONFIG_DIR = tempDir;
  });

  after(() => {
    process.exitCode = undefined;
    if (prevConfigDir === undefined) delete process.env.PALEE_CONFIG_DIR;
    else process.env.PALEE_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  function note(id: string, title: string, storedDeps: string[]): string {
    return [
      '---',
      'palee_schema: 1',
      `palee_id: ${id}`,
      `title: ${title}`,
      ...(storedDeps.length > 0 ? ['depends_on:', ...storedDeps.map((dep) => `  - ${dep}`)] : ['depends_on: []']),
      'topic_mastery: 0',
      '---',
      '',
      `# ${title}`,
      '',
    ].join('\n');
  }

  async function capture(run: () => Promise<void>): Promise<string> {
    const origLog = console.log;
    const origError = console.error;
    let transcript = '';
    console.log = (...args: unknown[]) => { transcript += args.map((a) => String(a)).join(' ') + '\n'; };
    console.error = (...args: unknown[]) => { transcript += args.map((a) => String(a)).join(' ') + '\n'; };
    try {
      await run();
    } finally {
      console.log = origLog;
      console.error = origError;
    }
    return transcript;
  }

  test('a target removed between lstat and realpath blocks only that topic', async () => {
    const dir = path.join(tempDir, 'realpath-race');
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(path.join(vault, 'n'), { recursive: true });
    saveConfig({ vaultPath: vault });

    const alphaPath = path.join(vault, 'n', 'alpha.md');
    const bravoPath = path.join(vault, 'n', 'bravo.md');
    fs.writeFileSync(alphaPath, note('T-alpha', 'Alpha', []), 'utf8');
    fs.writeFileSync(bravoPath, note('T-bravo', 'Bravo', []), 'utf8');
    const yaml = path.join(dir, 'roadmap.yaml');
    fs.writeFileSync(
      yaml,
      [
        'topics:',
        '  - id: T-alpha',
        '    title: Alpha Rewritten',
        '    path: n/alpha.md',
        '    depends_on: []',
        '  - id: T-bravo',
        '    title: Bravo Rewritten',
        '    path: n/bravo.md',
        '    depends_on: []',
        '',
      ].join('\n'),
      'utf8'
    );

    const originalRealpath = fs.realpathSync;
    (fs as any).realpathSync = (...args: unknown[]) => {
      const p = args[0];
      if (typeof p === 'string' && path.resolve(p) === path.resolve(bravoPath)) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${p}'`), { code: 'ENOENT' });
      }
      return (originalRealpath as (...a: unknown[]) => unknown).apply(fs, args);
    };

    let transcript: string;
    try {
      transcript = await capture(async () => {
        await roadmapCommand({ from: yaml, yes: true });
      });
    } finally {
      (fs as any).realpathSync = originalRealpath;
    }

    assert.strictEqual(Number(process.exitCode), 1, `one blocked topic is a partial import:\n${transcript}`);
    assert.match(fs.readFileSync(alphaPath, 'utf8'), /Alpha Rewritten/, 'the other topic still lands');
    assert.match(fs.readFileSync(bravoPath, 'utf8'), /# Bravo\n/, 'the blocked note keeps its bytes');
    assert.match(transcript, /T-bravo/, `the blocked topic must be named:\n${transcript}`);
  });

  test('a failed removal first blocks the dependent write instead of landing a cycle', async () => {
    const dir = path.join(tempDir, 'occ-cycle');
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(path.join(vault, 'n'), { recursive: true });
    saveConfig({ vaultPath: vault });

    // T-a holds a dangling edge to the not-yet-existing T-b.
    const alphaPath = path.join(vault, 'n', 'alpha.md');
    fs.writeFileSync(alphaPath, note('T-a', 'Alpha', ['T-b']), 'utf8');
    const yaml = path.join(dir, 'roadmap.yaml');
    fs.writeFileSync(
      yaml,
      [
        'topics:',
        '  - id: T-b',
        '    title: Bravo',
        '    path: n/b.md',
        '    depends_on: [T-a]',
        '  - id: T-a',
        '    title: Alpha Updated',
        '    path: n/alpha.md',
        '    depends_on: []',
        '',
      ].join('\n'),
      'utf8'
    );

    // T-a's update — the removal of its dangling edge — will hit this lock.
    const lock = new Lock(vault, alphaPath);
    await lock.acquire();
    let transcript: string;
    try {
      transcript = await capture(async () => {
        await roadmapCommand({ from: yaml, yes: true });
      });
    } finally {
      lock.release();
    }

    assert.strictEqual(Number(process.exitCode), 4, `the conflict still sets the conflict exit code:\n${transcript}`);
    assert.ok(!fs.existsSync(path.join(vault, 'n', 'b.md')), 'the dependent note must not be created');
    const alphaFm = parseFrontmatter(fs.readFileSync(alphaPath, 'utf8')).frontmatter;
    assert.deepStrictEqual(alphaFm?.depends_on, ['T-b'], 'the failed note keeps its stored edge');
    assert.match(transcript, /T-b/, `the skipped dependent must be named:\n${transcript}`);
  });

  test('a pure removal goes first and an unrelated topic still imports after it fails', async () => {
    const dir = path.join(tempDir, 'occ-two-removals');
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(path.join(vault, 'n'), { recursive: true });
    saveConfig({ vaultPath: vault });

    // T-a drops its dangling edge to T-x but adds T-b; T-b's pending write is
    // the pure removal of T-b -> T-a. Writing T-a first and then failing T-b
    // leaves T-a <-> T-b on disk.
    const alphaPath = path.join(vault, 'n', 'alpha.md');
    const bravoPath = path.join(vault, 'n', 'bravo.md');
    fs.writeFileSync(alphaPath, note('T-a', 'Alpha', ['T-x']), 'utf8');
    fs.writeFileSync(bravoPath, note('T-b', 'Bravo', ['T-a']), 'utf8');
    const yaml = path.join(dir, 'roadmap.yaml');
    fs.writeFileSync(
      yaml,
      [
        'topics:',
        '  - id: T-a',
        '    title: Alpha Updated',
        '    path: n/alpha.md',
        '    depends_on: [T-b]',
        '  - id: T-b',
        '    title: Bravo Updated',
        '    path: n/bravo.md',
        '    depends_on: []',
        '  - id: T-c',
        '    title: Charlie',
        '    path: n/charlie.md',
        '    depends_on: []',
        '',
      ].join('\n'),
      'utf8'
    );

    const lock = new Lock(vault, bravoPath);
    await lock.acquire();
    let transcript: string;
    try {
      transcript = await capture(async () => {
        await roadmapCommand({ from: yaml, yes: true });
      });
    } finally {
      lock.release();
    }

    assert.strictEqual(Number(process.exitCode), 4, `the conflict still sets the conflict exit code:\n${transcript}`);
    const alphaFm = parseFrontmatter(fs.readFileSync(alphaPath, 'utf8')).frontmatter;
    const bravoFm = parseFrontmatter(fs.readFileSync(bravoPath, 'utf8')).frontmatter;
    assert.deepStrictEqual(alphaFm?.depends_on, ['T-x'], 'the edge-adding update must not land on a failed removal');
    assert.deepStrictEqual(bravoFm?.depends_on, ['T-a'], 'the locked removal keeps its stored edge');
    const charliePath = path.join(vault, 'n', 'charlie.md');
    assert.strictEqual(fs.existsSync(charliePath), true, 'the unrelated topic still imports (partial import)');
    assert.strictEqual(parseFrontmatter(fs.readFileSync(charliePath, 'utf8')).frontmatter?.palee_id, 'T-c');
  });

  test('two removal-with-addition updates order the reverse-edge remover first', async () => {
    const dir = path.join(tempDir, 'occ-rank1-pair');
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(path.join(vault, 'n'), { recursive: true });
    saveConfig({ vaultPath: vault });

    // T-a drops T-x but adds T-b; T-b drops T-a but adds T-y. Both rank as
    // removal-with-addition, so rank alone leaves YAML order (T-a first) — and
    // when T-b's locked write then fails, T-a's added edge survives against
    // T-b's stored edge as a cycle.
    const alphaPath = path.join(vault, 'n', 'alpha.md');
    const bravoPath = path.join(vault, 'n', 'bravo.md');
    fs.writeFileSync(alphaPath, note('T-a', 'Alpha', ['T-x']), 'utf8');
    fs.writeFileSync(bravoPath, note('T-b', 'Bravo', ['T-a']), 'utf8');
    const yaml = path.join(dir, 'roadmap.yaml');
    fs.writeFileSync(
      yaml,
      [
        'topics:',
        '  - id: T-a',
        '    title: Alpha Updated',
        '    path: n/alpha.md',
        '    depends_on: [T-b]',
        '  - id: T-b',
        '    title: Bravo Updated',
        '    path: n/bravo.md',
        '    depends_on: [T-y]',
        '  - id: T-y',
        '    title: Yankee',
        '    path: n/yankee.md',
        '    depends_on: []',
        '',
      ].join('\n'),
      'utf8'
    );

    const lock = new Lock(vault, bravoPath);
    await lock.acquire();
    let transcript: string;
    try {
      transcript = await capture(async () => {
        await roadmapCommand({ from: yaml, yes: true });
      });
    } finally {
      lock.release();
    }

    assert.strictEqual(Number(process.exitCode), 4, `the conflict still sets the conflict exit code:\n${transcript}`);
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(alphaPath, 'utf8')).frontmatter?.depends_on,
      ['T-x'],
      'the addition must wait for the removal it would reverse'
    );
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(bravoPath, 'utf8')).frontmatter?.depends_on,
      ['T-a'],
      'the locked removal keeps its stored edge'
    );
    assert.strictEqual(fs.existsSync(path.join(vault, 'n', 'yankee.md')), true, 'the independent creation still lands');
  });

  test('a cycle-closing update is deferred until a pending removal breaks the loop', async () => {
    const dir = path.join(tempDir, 'occ-transitive-defer');
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(path.join(vault, 'n'), { recursive: true });
    saveConfig({ vaultPath: vault });

    // Stored: T-b -> T-c -> T-a, with T-a -> T-x and a no-dep T-y. The
    // roadmap moves T-a to T-b and T-c to T-y; T-a's write would close
    // T-a -> T-b -> T-c -> T-a until T-c's removal lands. An unrelated locked
    // update fails first and must not make the guard skip T-a permanently.
    const alphaPath = path.join(vault, 'n', 'alpha.md');
    const bravoPath = path.join(vault, 'n', 'bravo.md');
    const charliePath = path.join(vault, 'n', 'charlie.md');
    const yankeePath = path.join(vault, 'n', 'yankee.md');
    const zuluPath = path.join(vault, 'n', 'zulu.md');
    fs.writeFileSync(alphaPath, note('T-a', 'Alpha', ['T-x']), 'utf8');
    fs.writeFileSync(bravoPath, note('T-b', 'Bravo', ['T-c']), 'utf8');
    fs.writeFileSync(charliePath, note('T-c', 'Charlie', ['T-a']), 'utf8');
    fs.writeFileSync(yankeePath, note('T-y', 'Yankee', []), 'utf8');
    fs.writeFileSync(zuluPath, note('T-z', 'Zulu', ['T-q']), 'utf8');
    const yaml = path.join(dir, 'roadmap.yaml');
    fs.writeFileSync(
      yaml,
      [
        'topics:',
        '  - id: T-z',
        '    title: Zulu Updated',
        '    path: n/zulu.md',
        '    depends_on: []',
        '  - id: T-a',
        '    title: Alpha Updated',
        '    path: n/alpha.md',
        '    depends_on: [T-b]',
        '  - id: T-c',
        '    title: Charlie Updated',
        '    path: n/charlie.md',
        '    depends_on: [T-y]',
        '',
      ].join('\n'),
      'utf8'
    );

    const lock = new Lock(vault, zuluPath);
    await lock.acquire();
    let transcript: string;
    try {
      transcript = await capture(async () => {
        await roadmapCommand({ from: yaml, yes: true });
      });
    } finally {
      lock.release();
    }

    assert.strictEqual(Number(process.exitCode), 4, `the unrelated conflict still sets exit 4:\n${transcript}`);
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(alphaPath, 'utf8')).frontmatter?.depends_on,
      ['T-b'],
      'the deferred update lands after the pending removal breaks the loop'
    );
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(charliePath, 'utf8')).frontmatter?.depends_on,
      ['T-y'],
      'the removal that breaks the loop lands'
    );
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(bravoPath, 'utf8')).frontmatter?.depends_on,
      ['T-c'],
      'untouched stored edges stay'
    );
  });

  test('a cycle-closing update stays blocked when the pending removal fails', async () => {
    const dir = path.join(tempDir, 'occ-transitive-fail');
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(path.join(vault, 'n'), { recursive: true });
    saveConfig({ vaultPath: vault });

    const alphaPath = path.join(vault, 'n', 'alpha.md');
    const bravoPath = path.join(vault, 'n', 'bravo.md');
    const charliePath = path.join(vault, 'n', 'charlie.md');
    fs.writeFileSync(alphaPath, note('T-a', 'Alpha', ['T-x']), 'utf8');
    fs.writeFileSync(bravoPath, note('T-b', 'Bravo', ['T-c']), 'utf8');
    fs.writeFileSync(charliePath, note('T-c', 'Charlie', ['T-a']), 'utf8');
    fs.writeFileSync(path.join(vault, 'n', 'yankee.md'), note('T-y', 'Yankee', []), 'utf8');
    const yaml = path.join(dir, 'roadmap.yaml');
    fs.writeFileSync(
      yaml,
      [
        'topics:',
        '  - id: T-a',
        '    title: Alpha Updated',
        '    path: n/alpha.md',
        '    depends_on: [T-b]',
        '  - id: T-c',
        '    title: Charlie Updated',
        '    path: n/charlie.md',
        '    depends_on: [T-y]',
        '',
      ].join('\n'),
      'utf8'
    );

    const lock = new Lock(vault, charliePath);
    await lock.acquire();
    let transcript: string;
    try {
      transcript = await capture(async () => {
        await roadmapCommand({ from: yaml, yes: true });
      });
    } finally {
      lock.release();
    }

    assert.strictEqual(Number(process.exitCode), 4, `the conflict still sets exit 4:\n${transcript}`);
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(alphaPath, 'utf8')).frontmatter?.depends_on,
      ['T-x'],
      'the cycle-closing write is refused instead of landing against the failed removal'
    );
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(charliePath, 'utf8')).frontmatter?.depends_on,
      ['T-a'],
      'the locked removal keeps its stored edge'
    );
    assert.deepStrictEqual(
      parseFrontmatter(fs.readFileSync(bravoPath, 'utf8')).frontmatter?.depends_on,
      ['T-c']
    );
    assert.match(transcript, /T-a/, `the refused topic must be named:\n${transcript}`);
  });
});
