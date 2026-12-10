import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Isolated vault + config directory for a CLI suite.
 *
 * @remarks
 * The per-suite copies all built the same shape: `mkdtempSync`, a `vault`
 * directory, a config directory whose `config.json` points at it, then
 * `rmSync` in `after`. Pointing the CLI at the vault is setup, not behaviour
 * under test, so the config file is written directly instead of costing a
 * `config set-vault` child per fixture.
 */

/** Options for {@link createTempVault}. */
export interface TempVaultOptions {
  /** `mkdtemp` prefix; keep it unique per suite so failures name the owner. */
  prefix?: string;
  /** Vault-relative files to seed, as `path -> exact bytes`. */
  files?: Record<string, string>;
  /**
   * Resolve the vault root through `realpathSync`.
   *
   * @remarks
   * The loader walks from a resolved root, so suites that compare walked
   * paths against `path.join(vaultDir, ...)` need the same form on both sides.
   * A machine whose temp dir passes through a symlink (macOS `/var` →
   * `/private/var`) otherwise sees paths that never compare equal.
   */
  realpath?: boolean;
}

/** A temporary vault whose lifetime the test owns. */
export interface TempVault {
  /** The `mkdtemp` root; cleanup removes this and everything under it. */
  root: string;
  /** The vault the CLI reads and writes. */
  vaultDir: string;
  /** Directory holding the `config.json` the child reads. */
  configDir: string;
  /** Absolute path of a vault-relative file. */
  resolve(rel: string): string;
  /** Writes one file under the vault, creating parent directories. */
  write(rel: string, content: string): string;
  /** Writes several vault-relative files. */
  writeFiles(files: Record<string, string>): void;
  /** Reads a vault-relative file back as UTF-8. */
  read(rel: string): string;
  /** Whether a vault-relative path exists. */
  exists(rel: string): boolean;
  /** Removes the whole temp root. Safe to call twice. */
  cleanup(): void;
}

/**
 * Creates an isolated vault and config directory.
 *
 * @param options - Prefix, seed files, and whether to resolve the vault root
 * @returns The fixture handle; call {@link TempVault.cleanup} in `after`
 */
export function createTempVault(options: TempVaultOptions = {}): TempVault {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? 'palee-harness-'));
  const created = options.realpath === true ? fs.realpathSync(root) : root;
  try {
  const vaultDir = path.join(created, 'vault');
  const configDir = path.join(created, 'config');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ vaultPath: vaultDir }, null, 2), 'utf8');

  const resolve = (rel: string): string => {
    const abs = path.resolve(vaultDir, rel);
    const relative = path.relative(vaultDir, abs);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`createTempVault: ${rel} escapes the vault`);
    }
    return abs;
  };

  const write = (rel: string, content: string): string => {
    const abs = resolve(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return abs;
  };

  const writeFiles = (files: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(files)) write(rel, content);
  };

  if (options.files) writeFiles(options.files);

  return {
    root: created,
    vaultDir,
    configDir,
    resolve,
    write,
    writeFiles,
    read: (rel) => fs.readFileSync(resolve(rel), 'utf8'),
    exists: (rel) => fs.existsSync(resolve(rel)),
    cleanup: () => {
      fs.rmSync(created, { recursive: true, force: true });
    },
  };
  } catch (error) {
    fs.rmSync(created, { recursive: true, force: true });
    throw error;
  }
}
