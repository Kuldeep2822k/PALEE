/**
 * Captures `console.log` / `console.error` for in-process command tests.
 *
 * @remarks
 * Handler-level tests call a command function rather than spawning, so the
 * only output surface is the console. The per-suite copies each reimplemented
 * the swap-and-restore pair; the restore was easy to miss on a throwing
 * assertion. These helpers keep both streams, in arrival order, and restore in
 * `finally`.
 */

/** Lines captured while a console capture is installed. */
export interface ConsoleCapture {
  /** Lines written through `console.log`. */
  readonly log: string[];
  /** Lines written through `console.error`. */
  readonly error: string[];
  /** Every captured line, both streams, in the order it was written. */
  text(): string;
  /** Puts the original `console.log` / `console.error` back. Idempotent. */
  restore(): void;
}

/**
 * Installs a capture on the current process.
 *
 * @returns The capture handle; call {@link ConsoleCapture.restore} when done
 *
 * @remarks
 * Prefer {@link withConsoleCapture} / {@link withConsoleCaptureAsync}: they
 * restore even when the body throws.
 */
export function captureConsole(): ConsoleCapture {
  const log: string[] = [];
  const error: string[] = [];
  const entries: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  let restored = false;

  console.log = (...args: unknown[]): void => {
    const line = args.map(String).join(' ');
    log.push(line);
    entries.push(line);
  };
  console.error = (...args: unknown[]): void => {
    const line = args.map(String).join(' ');
    error.push(line);
    entries.push(line);
  };

  return {
    log,
    error,
    text: () => entries.join('\n'),
    restore: () => {
      if (restored) return;
      restored = true;
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

/**
 * Runs `body` with the console captured, restoring in `finally`.
 *
 * @param body - Synchronous work to run
 * @returns Whatever `body` returns
 */
export function withConsoleCapture<T>(body: (capture: ConsoleCapture) => T): T {
  const capture = captureConsole();
  try {
    return body(capture);
  } finally {
    capture.restore();
  }
}

/**
 * Async form of {@link withConsoleCapture}.
 *
 * @param body - Async work to run
 * @returns Whatever the promise resolves to; restored after it settles
 */
export async function withConsoleCaptureAsync<T>(body: (capture: ConsoleCapture) => Promise<T>): Promise<T> {
  const capture = captureConsole();
  try {
    return await body(capture);
  } finally {
    capture.restore();
  }
}
