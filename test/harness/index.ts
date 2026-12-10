/**
 * The shared test harness: one CLI launcher, one temp-vault fixture, one
 * `fs`-spy, one console capture.
 *
 * @remarks
 * Import from `./harness` (or a named module) instead of copying a launcher
 * into a suite. `test/harness-guard.test.ts` fails when a test file outside
 * this directory declares its own `runCLI`.
 *
 * `runCLI` reaches `test/palee-cli.ts`, which asserts the build at import, so a
 * suite that never spawns the CLI takes the named module (`./harness/fs-spy`,
 * `./harness/note`, …) — importing this barrel would make it need `dist` too.
 */
export { runCLI, type RunCLIOptions, type RunCLIResult } from './run-cli';
export { createTempVault, type TempVault, type TempVaultOptions } from './temp-vault';
export { withFsSpy, withFsSpyAsync, type FsPatch, type FsPatchMap, type FsMember } from './fs-spy';
export { captureConsole, withConsoleCapture, withConsoleCaptureAsync, type ConsoleCapture } from './console-capture';
export { buildNote, type NoteFixtureOptions } from './note';
