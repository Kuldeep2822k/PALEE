import fs from 'fs';
import type { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { isatty } from 'node:tty';
import { isAffirmativeEnvFlag } from './env-flag';

/**
 * Per-request cancellation for CLI provider calls (#636, AC#6).
 *
 * The adapter has honoured a caller `AbortSignal` since it was written, and nothing
 * in `src/cli/` ever supplied one — so ctrl-c during a slow request had no effect
 * until the 30 s deadline fired. This module is the missing half: it owns a signal
 * for exactly one request and aborts it when the user interrupts the command.
 *
 * @remarks
 * The signal is taken once, at provider construction, which means one instance has
 * one signal lifetime: an aborted signal poisons every later `complete()` on that
 * instance. Cancellation is therefore **per request** — build the provider, issue
 * the call, dispose the scope. Never hold a scope for a session.
 */

/** One request's abort scope. */
export interface RequestAbortScope {
  readonly signal: AbortSignal;
  /** Await before sending. Startup EOF on a pipe is unattended input. */
  readonly ready: Promise<void>;
  /** Idempotently remove our listeners and stop any fd read we started. */
  dispose(): void;
}

/** The signals that mean "the user wants out", not "the process should die mid-write". */
const INTERRUPT_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

/** The POSIX socket file type; win32's `fs.constants` does not export `S_IFSOCK`. */
const S_IFSOCK_MODE = 0o140000;

/**
 * Decides whether an fd-0 descriptor is a channel where EOF means the user cancelled.
 *
 * @param input - `isTTY` from the stream (or `false`) and the raw `mode` from `fstat`
 * @returns `true` for a terminal, FIFO/pipe, or socket; `false` for a character
 * device (NUL / `/dev/null`), a regular file, or an unreadable descriptor
 *
 * @remarks
 * Uses raw mode bits rather than `Stats.isFIFO()`/`Stats.isSocket()`: on Windows a
 * pipe's `Stats.isFIFO()` is false and `fs.constants.S_IFSOCK` is undefined, so the
 * check masks with `fs.constants.S_IFMT` and compares against `S_IFIFO` (4096 on
 * win32) and the literal socket mode `0o140000`. A non-interactive run whose stdin
 * is `/dev/null`/NUL or a redirected file is at immediate EOF and must not treat
 * that as cancellation; a piped stdin whose writer closes mid-request must.
 */
export function isStdinCancelChannel(input: { isTTY: boolean; mode?: number | undefined }): boolean {
  if (input.isTTY) return true;
  if (input.mode === undefined) return false;
  const type = input.mode & fs.constants.S_IFMT;
  return type === fs.constants.S_IFIFO || type === S_IFSOCK_MODE;
}

function isWatchableStdin(stream: Readable): boolean {
  return !stream.destroyed && !stream.readableEnded;
}

function isTerminal(stream: Readable): boolean {
  return 'isTTY' in stream && stream.isTTY === true;
}

/**
 * Resolves which stdin stream, if any, this scope should watch for EOF.
 *
 * @param injected - Optional caller-owned cancellation stream
 * @returns The stream to watch, or `null` when stdin is not a cancellation channel
 *
 * @remarks
 * An explicitly supplied non-null stream is trusted as a cancellation channel after
 * the absent/destroyed/ended checks; only the default `process.stdin` resolution
 * consults `isTTY` and `fstat(0)`. Watch terminals automatically. A pipe or
 * socket must be dedicated to cancellation by the caller. For a run with
 * `stdio: 'ignore'` or a redirected empty file, fd 0 is a character device or
 * regular file at immediate EOF, which must not abort.
 */
function resolveCancelStdin(injected: Readable | null | undefined): Readable | null {
  if (injected !== undefined) {
    if (injected === null) return null;
    return isWatchableStdin(injected) ? injected : null;
  }

  // Avoid even opening process.stdin on a shared pipe. Node may switch the
  // descriptor to nonblocking mode and read(0) can prefetch the parent's records.
  const terminal = isatty(0);
  if (!terminal && !isAffirmativeEnvFlag(process.env.PALEE_CANCEL_ON_EOF)) return null;
  try {
    if (!terminal && !isStdinCancelChannel({ isTTY: false, mode: fs.fstatSync(0).mode })) return null;
    const stream = process.stdin;
    return stream && isWatchableStdin(stream) ? stream : null;
  } catch {
    return null;
  }
}

/**
 * Creates a scope whose signal aborts on ctrl-c / SIGTERM / EOF on stdin.
 *
 * @param options - `stdin` is an internal test seam: `null` disables stdin watching,
 * a stream overrides fd-0 resolution, and omitting it resolves `process.stdin`.
 * Tests can select the pipe startup policy with `platform`.
 * @returns The scope. Await `ready` before dispatch and call `dispose()` when the request settles.
 *
 * @remarks
 * Registering a listener suppresses Node's default "die immediately" behaviour, which
 * is the point: the in-flight request is aborted, the handler reports a classified
 * failure, and the process exits through its normal path instead of being killed
 * mid-write. Disposing restores the default for any later signal.
 *
 * A pipe already at EOF is unattended input. Finish checking it before dispatch
 * so even a close immediately after dispatch cancels the request. Buffered input
 * belongs to the next reader. Node delivers end only after that input is consumed.
 */
export function requestAbortScope(options?: { stdin?: Readable | null; platform?: NodeJS.Platform }): RequestAbortScope {
  const injected = options?.stdin;
  const stdin = resolveCancelStdin(injected);
  const controller = new AbortController();
  let finishStartup: (() => void) | undefined;
  const onInterrupt = (): void => {
    controller.abort();
    finishStartup?.();
  };

  for (const signal of INTERRUPT_SIGNALS) {
    process.once(signal, onInterrupt);
  }

  let eofArmed = stdin === null || isTerminal(stdin);
  const onStdinEnd = (): void => {
    if (eofArmed) controller.abort();
    else finishStartup?.();
  };
  const onStdinError = (): void => {
    // A broken stdin pipe is not the user cancelling: keep the event guarded, do not abort.
  };
  const onReadable = (): void => {
    if (stdin?.readableLength === 0) stdin.read(0);
    else finishStartup?.();
  };
  let startedFdRead = false;
  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    finishStartup?.();
    for (const signal of INTERRUPT_SIGNALS) {
      process.removeListener(signal, onInterrupt);
    }
    if (stdin !== null) {
      stdin.removeListener('end', onStdinEnd);
      stdin.removeListener('error', onStdinError);
      stdin.removeListener('readable', onReadable);
      if (startedFdRead) stdin.pause();
    }
  }
  async function checkInitialPipeEof(stream: Readable): Promise<void> {
    if ((options?.platform ?? process.platform) !== 'win32') {
      // Two check phases guarantee an intervening I/O poll on POSIX.
      await setImmediate();
      await setImmediate();
      return;
    }
    if (controller.signal.aborted || !isWatchableStdin(stream) || stream.readableLength > 0) return;
    // Windows can deliver spawnSync EOF several polls after read(0). Share
    // the scope's end listener and bound the wait for a live, silent writer.
    await new Promise<void>((resolve) => {
      function finish(): void {
        finishStartup = undefined;
        clearTimeout(timer);
        if (poll) clearInterval(poll);
        stream.removeListener('close', finish);
        stream.removeListener('data', finish);
        resolve();
      }
      const timer = setTimeout(finish, 250);
      // A 'readable' listener forces native stdin into paused mode, preventing
      // dispose's pause() from emitting the event that stops the fd read.
      const poll = startedFdRead ? setInterval(() => {
        if (stream.readableLength > 0) finish();
      }, 10) : undefined;
      finishStartup = finish;
      stream.once('close', finish);
      // Flowing pipes can still have EOF queued. Observe their existing data
      // flow without switching a paused stream into flowing mode.
      if (stream.readableFlowing) stream.once('data', finish);
    });
  }
  function prepareStdin(): Promise<void> {
    if (stdin === null || disposed || !isWatchableStdin(stdin)) return Promise.resolve();
    if (stdin.readableFlowing !== true && stdin.readableLength === 0) {
      // Native stdin sockets and terminals deliver end on a zero-byte read.
      // Generic Readables also need read(0) when EOF becomes readable.
      if (injected !== undefined) stdin.on('readable', onReadable);
      else startedFdRead = true;
      stdin.read(0);
    }
    return eofArmed ? Promise.resolve() : checkInitialPipeEof(stdin).then(() => {
      eofArmed = true;
    });
  }
  try {
    if (stdin !== null) {
      stdin.on('error', onStdinError);
      stdin.once('end', onStdinEnd);
    }
    // Node stops the native read on the tick after process.stdin.pause().
    // Let the previous scope finish that stop before starting another read.
    const ready = injected === undefined && stdin?.isPaused()
      ? new Promise<void>((resolve) => { process.nextTick(resolve); }).then(prepareStdin)
      : prepareStdin();
    return { signal: controller.signal, ready, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}
