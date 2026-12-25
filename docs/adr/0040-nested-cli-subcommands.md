---
description: "When PALEE uses nested Commander commands, with config as the first migration."
---

# ADR-0040: Nested CLI Subcommands

## Status

Accepted

## Context

The CLI had two groups that dispatched on a positional action. The other top-level commands accept operands or flags for a single operation. This evaluation tracks [GitHub issue #67](https://github.com/Kuldeep2822k/PALEE/issues/67).

| Group | Actions | Where Inputs Diverge |
| --- | --- | --- |
| `config` | `show`, `set-vault`, `set-provider`, `set-base-url`, `set-api-key`, `unset-api-key`, `test-connection`, `set-model` | Four setters require different positional values. `set-api-key` accepts `--from-env` and refuses a key in argv. `set-base-url` accepts `--keep-key`. Reads and checks need no value. All actions support `--json`. |
| `session` | `start`, `draft`, `end`, `list` | No action takes an extra positional value. `start`, `draft`, and `end` use `--topic`. Only `start` uses `--interactive` for draft recovery. All actions support `--json`. |

## Decision

Use nested commands when a group has both action-specific positional argument rules and action-only flags, or when multiple actions have independent flags or usage rules that need their own examples or validation. Reassess a group when adding an action or changing its inputs. The number of actions alone is insufficient.

Pilot the pattern with `config`. Its previous help advertised one generic value and every flag, so users had to work out which setter needed a path, which accepted a URL, and how to provide a credential. `palee config --help` now lists the actions and their usage. `palee config set-vault --help` shows the required path, and `palee config set-api-key --help` explains the allowed input sources.

Keep the existing configuration handler as the owner of value validation and the JSON usage diagnostics. The group still accepts configuration flags before or after the action. Bare `palee config` still runs the default view. The smaller `session` group has one action-only flag and otherwise shares the same input grammar. Revisit it when another action needs its own flags, arguments, or substantially different usage guidance.

## Consequences

Each config action has a Commander help entry and a named dispatch path. The existing handler continues to enforce the exit, output, and credential-redaction contracts. Before migrating another group, pin its existing invocations, option placement, help exit status, and machine-readable errors.

### Positive

- Help now matches how the actions differ. `palee config --help` lists each action with its own usage line, and an action's help shows only the flags that affect it: `set-vault --help` names the `<path>` it needs, and `set-api-key --help` shows `--from-env` and the accepted input sources without `--keep-key`.
- Existing scripts keep working. A flag may sit before or after the action, bare `palee config` still shows the settings, and tokens after `--` are still values.
- Validation keeps one owner, and it is the handler that did not change. A missing setter value still exits `2` with `{error}`, and an unknown action still reports `valid_actions`, in JSON or in prose, so no second set of usage errors grows beside [ADR-0024](./0024-exit-codes-and-error-contract.md).

### Negative / Tradeoffs

- **An action is now described in three hand-maintained places.** The handler's dispatch and its `valid_actions` list predate this record; the `configAction(...)` registration in `bin/palee.ts` is new, and nothing ties it to the other two. An action added to the handler without a registration is absent from `palee config --help`, and no test reddens.
- **Compatibility rests on declarations that serve only the old forms.** The group keeps unnamed `[action]` and `[value]` arguments so bare `palee config` and an unknown action still reach the handler, and hidden `--from-env` and `--keep-key` options so those flags still parse before an action. `--json` is declared on the group and again on every action. The shared help strings keep each duplicate identical.
- **Help promises more than the parser enforces.** `set-vault --help` shows `<path>`, but the argument is optional to Commander, so a missing value reaches the handler and exits `2` with the `{error}` payload instead of Commander's plain usage error. The usage line and the check that backs it live in different files.
- **The wiring is longer and needs its own guard exception.** The registration block is larger than the positional form it replaced, and the lazy-handler guard in `test/cli-lazy-handlers.test.ts` now special-cases the one handler the group shares with its actions.
- **Two help shapes coexist.** Until `session` meets the threshold, `config` lists subcommands while `session` documents one positional action with all of its flags.
