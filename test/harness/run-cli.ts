import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV } from '../palee-cli';
import { CLI_SPAWN_TIMEOUT_MS } from '../cli-spawn-env';

/**
 * The one way a test launches the real CLI.
 *
 * @remarks
 * Before this module every CLI suite carried its own `runCLI`: 23 copies of the
 * same `spawnSync(process.execPath, [...PALEE_ARGV, ...args])` call, seven of
 * them shell-quoting arguments into `execSync` where a glob or a space could
 * split one argv word into several. This helper keeps the argv array intact,
 * carries the shared 120 s budget, always keeps stderr (an `execSync` copy
 * discarded it unless the child exited 0), and reports a spawn failure instead
 * of silently turning it into exit code 1.
 *
 * Arguments travel as separate argv entries, so nothing is quoted or escaped.
 * The child inherits the parent environment; `PALEE_CONFIG_DIR` is set from
 * {@link RunCLIOptions.configDir} and then `env` is applied on top, matching
 * the order the per-suite copies used.
 */

/** Repository root, the default child working directory. */
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** What a CLI child reported. `status` is 1 when the child never started. */
export interface RunCLIResult {
  status: number;
  stdout: string;
  stderr: string;
  /**
   * Diagnostic when the child could not be spawned or hit the timeout; empty
   * on a normal run. Assertion messages include it so a missing build or an
   * ETIMEDOUT does not read as an ordinary non-zero exit.
   */
  spawnError: string;
}

/** Per-run overrides. */
export interface RunCLIOptions {
  /**
   * Value for `PALEE_CONFIG_DIR`. Omit to inherit the parent value; pass
   * `null` to remove it from the child environment (the default-config-path
   * suites need that).
   */
  configDir?: string | null;
  /** Extra environment variables, applied after `configDir`. */
  env?: NodeJS.ProcessEnv;
  /** Child working directory. Defaults to the repository root. */
  cwd?: string;
  /** Data piped to the child's stdin. */
  input?: string;
  /** Per-spawn budget. Defaults to {@link CLI_SPAWN_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Runs the built CLI (or the tsx sources under coverage) in a child process.
 *
 * @param args - Arguments after the CLI entry point, one argv word each
 * @param options - Config dir, extra env, cwd, stdin, or a timeout override;
 *   a bare string is accepted as `configDir` for the many suites whose helper
 *   had exactly that signature
 * @returns Exit status plus both streams; never throws on a non-zero exit
 */
export function runCLI(args: string[], options: string | RunCLIOptions = {}): RunCLIResult {
  const opts: RunCLIOptions = typeof options === 'string' ? { configDir: options } : options;

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts.configDir === null) delete env.PALEE_CONFIG_DIR;
  else if (opts.configDir !== undefined) env.PALEE_CONFIG_DIR = opts.configDir;
  Object.assign(env, opts.env);

  const result = spawnSync(process.execPath, [...PALEE_ARGV, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    input: opts.input,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: opts.timeoutMs ?? CLI_SPAWN_TIMEOUT_MS,
  });

  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    spawnError: result.error ? `spawn failed: ${result.error.message}\n` : '',
  };
}
