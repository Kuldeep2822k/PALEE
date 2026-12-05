/**
 * The shared test harness: one CLI launcher, one temp-vault fixture, one
 * `fs`-spy, one console capture.
 *
 * @remarks
 * Import from `./harness` (or a named module) instead of copying a launcher
 * into a suite. `test/harness-guard.test.ts` fails when a test file outside
 * this directory declares its own `runCLI`.
 */
export { runCLI, type RunCLIOptions, type RunCLIResult } from './run-cli';
export { createTempVault, type TempVault, type TempVaultOptions } from './temp-vault';
export { withFsSpy, withFsSpyAsync, type FsPatch, type FsPatchMap, type FsMember } from './fs-spy';
export { captureConsole, withConsoleCapture, withConsoleCaptureAsync, type ConsoleCapture } from './console-capture';
export { buildNote, type NoteFixtureOptions } from './note';
