/**
 * Lenient Flag Spelling
 *
 * @remarks
 * `palee` accepts the flag spellings Commander declares (`--json`, `-h`, `-v`)
 * and three forgiving variants on top of them: a long flag with one dash
 * (`-json`, `-dry-run`), a single-letter flag in either case (`-V` for `-v`,
 * `-H` for `-h`), and therefore `-v`/`-V` for the version whose help line now
 * advertises `-v, --version`. The rewrite happens once, before Commander parses
 * argv, so every command and nested action (ADR-0040) gets the same spellings
 * without re-declaring aliases per option.
 *
 * Only flag names the command tree declares are rewritten: an undeclared token
 * keeps its spelling (`-abc` still reaches Commander as a short-flag group, and
 * `-bogus` still fails as an unknown option). The argument after a required-value
 * flag and every token after `--` are values and are copied verbatim, so
 * `--include -json` passes `-json` as the pattern instead of turning the value
 * into a flag.
 */

import type { Command, Option } from 'commander';

/**
 * Every flag spelling Commander will accept for one command tree.
 *
 * @remarks
 * Sets hold the declared spelling including its dash (`--json`, `-h`), which is
 * exactly what `Option.long` and `Option.short` carry. Help options count even
 * though Commander creates them lazily and keeps them out of `command.options`.
 */
export interface FlagSurface {
  readonly longFlags: ReadonlySet<string>;
  readonly shortFlags: ReadonlySet<string>;
  readonly valueLongFlags: ReadonlySet<string>;
  readonly valueShortFlags: ReadonlySet<string>;
}

/**
 * Collects the flag surface of a Commander command tree.
 *
 * @param root - The program whose commands and nested subcommands to walk
 * @returns The declared long and short flags, plus those that require a value
 *
 * @remarks
 * Hidden options are declared options and belong in the surface. Commander's
 * built-in help option is read through the public `createHelp()` helper so a
 * command that disables help does not advertise `-h` here; every command in
 * `bin/palee.ts` keeps the default.
 */
export function collectFlagSurface(root: Command): FlagSurface {
  const longFlags = new Set<string>();
  const shortFlags = new Set<string>();
  const valueLongFlags = new Set<string>();
  const valueShortFlags = new Set<string>();

  const visit = (command: Command): void => {
    const options: readonly Option[] = [
      ...command.options,
      ...command.createHelp().visibleOptions(command),
    ];
    for (const option of options) {
      if (option.long) {
        longFlags.add(option.long);
        if (option.required) valueLongFlags.add(option.long);
      }
      if (option.short) {
        shortFlags.add(option.short);
        if (option.required) valueShortFlags.add(option.short);
      }
    }
    for (const child of command.commands) visit(child);
  };

  visit(root);
  return { longFlags, shortFlags, valueLongFlags, valueShortFlags };
}

/** One rewritten argv token and whether Commander will consume the next token as its value. */
interface RewrittenFlag {
  readonly token: string;
  readonly expectsValue: boolean;
}

/**
 * Rewrites lenient flag spellings to the spellings Commander declares.
 *
 * @param args - Arguments after the program name (`process.argv.slice(2)`)
 * @param surface - Flag spellings declared by the command tree
 * @returns A new array with declared flags canonicalised; values untouched
 *
 * @remarks
 * The loop mirrors Commander's own value handling: a required-value option
 * takes the next token unconditionally (even `--`), so that token is never
 * rewritten; a standalone `--` ends flag parsing and the rest is copied as is.
 * A short-flag group such as `-yi` stays untouched when every letter names a
 * declared short flag.
 */
export function normalizeCliArgs(args: readonly string[], surface: FlagSurface): string[] {
  const normalized: string[] = [];
  let expectsValue = false;
  let index = -1;

  for (const arg of args) {
    index += 1;

    if (expectsValue) {
      expectsValue = false;
      normalized.push(arg);
      continue;
    }

    if (arg === '--') {
      normalized.push(...args.slice(index));
      break;
    }

    const rewritten = rewriteFlag(arg, surface);
    normalized.push(rewritten.token);
    expectsValue = rewritten.expectsValue;
  }

  return normalized;
}

/**
 * Rewrites one argv token, if it is a lenient spelling of a declared flag.
 *
 * @param arg - One argv token
 * @param surface - Flag spellings declared by the command tree
 * @returns The token to keep (possibly canonicalised) and its value expectation
 */
function rewriteFlag(arg: string, surface: FlagSurface): RewrittenFlag {
  if (arg.length < 2 || !arg.startsWith('-')) {
    return { token: arg, expectsValue: false };
  }
  if (arg.startsWith('--')) {
    return { token: arg, expectsValue: surface.valueLongFlags.has(arg) };
  }

  const body = arg.slice(1);

  if (body.length === 1) {
    if (surface.shortFlags.has(arg)) {
      return { token: arg, expectsValue: surface.valueShortFlags.has(arg) };
    }
    const lower = arg.toLowerCase();
    if (surface.shortFlags.has(lower)) {
      return { token: lower, expectsValue: surface.valueShortFlags.has(lower) };
    }
    const upper = arg.toUpperCase();
    if (surface.shortFlags.has(upper)) {
      return { token: upper, expectsValue: surface.valueShortFlags.has(upper) };
    }
    return { token: arg, expectsValue: false };
  }

  const equalsIndex = body.indexOf('=');
  const name = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
  const suffix = equalsIndex === -1 ? '' : body.slice(equalsIndex);

  let isShortGroup = name.length > 0;
  for (let index = 0; index < name.length; index += 1) {
    if (!surface.shortFlags.has(`-${name.charAt(index)}`)) {
      isShortGroup = false;
      break;
    }
  }
  const longFlag = `--${name}`;
  if (!isShortGroup && surface.longFlags.has(longFlag)) {
    return {
      token: `${longFlag}${suffix}`,
      expectsValue: suffix === '' && surface.valueLongFlags.has(longFlag),
    };
  }

  return { token: arg, expectsValue: false };
}
