# ADR-0047: Lenient Flag Spelling for the CLI

## Status

Proposed

## Context

Commander's defaults are strict about spelling. A long flag is `--json` and `--dry-run` only; one dash is parsed as a short flag or short-flag group, so `palee -json` exits 2 as an unknown option. Version is `-V` only because Commander's default `.version()` help entry advertises `-V, --version`; `palee -v` exits 2. Help is `-h` only, so `-H` also fails. A learner who types `-v` or `-help` gets a usage error for a flag that exists, and scripts that wrap the CLI have to remember which flags need two dashes.

The CLI has fourteen top-level commands, nested `config` actions (ADR-0040), and four single-letter flags (`-V`/`-v`, `-h`, `-y`, `-i`). Re-declaring an alias per option in `bin/palee.ts` would leave every new flag to remember its own aliases and would still not reach one-dash long spellings, which Commander cannot express as an option declaration.

## Decision

`bin/palee.ts` canonicalises argv once, before `program.parseAsync()`, through `collectFlagSurface()` and `normalizeCliArgs()` in `src/cli/flag-spelling.ts`. Three spellings are accepted on top of the declared ones:

- A long flag accepts one dash as well as two: `-json`, `-help`, `-version`, `-dry-run`, `-include=*.md` and the rest of the declared surface.
- A single-letter flag matches case-insensitively, with an exact declared spelling preferred: `-V` rewrites to `-v`, `-H` to `-h`, `-Y` to `-y`, `-I` to `-i`, and a short-flag group canonicalises each letter the same way (`-Vh` becomes `-vh`).
- The version option is declared as `-v, --version`, so help advertises the lowercase short flag; `-V` remains accepted through the case-insensitive rewrite.

Only flag names the command tree declares are rewritten. An undeclared token keeps its own spelling, so `-abc` still reaches Commander as a short-flag group and `-bogus` still fails as an unknown option. The token after a required-value flag is consumed unconditionally as that flag's value, exactly as Commander consumes it, and every token after `--` is an operand; neither is ever rewritten, so `--include -json` passes `-json` as the pattern. The canonical argv replaces `process.argv`, keeping the fatal `--json` fallback and any later argv reader aligned with what Commander parsed.

## Consequences

### Positive

- `palee -v`, `palee -V`, `palee -version` and `palee --version` all print the version; `-h`, `-H`, `-help` and `--help` all display help; `-json`, `-dry-run`, `-yes` and the rest work wherever the two-dash spelling does, including nested `config` actions.
- Existing invocations are unchanged: every two-dash spelling and every declared short flag parses exactly as before, and `process.argv` holds the canonical form for the fatal `--json` fallback.
- The normaliser walks Commander's own command tree (`command.options` plus `createHelp().visibleOptions()` for the lazily created help option), so a new flag or nested command is covered without a hand-maintained alias list.

### Negative / Tradeoffs

- A typo that happens to match a declared long flag is now that flag: `palee -json` selects JSON instead of failing as an unknown option. This is the intended leniency, and it is visible in the help's Flags block.
- The token after a required-value flag is treated as a value even when it looks like a flag, matching Commander's own unconditional consumption. A value that is meant to be a flag-looking operand must follow `--` or the `--flag=value` form, as before.
- The rewrite depends on Commander's option metadata (`Option.required`) and its help option helper; a future Commander change to either would need the surface collector revisited. `test/cli-flag-spelling.test.ts` pins the collected surface and the normaliser directly, and spawns the CLI for root, subcommand, nested-action, value-flag and `-Y` cases.
