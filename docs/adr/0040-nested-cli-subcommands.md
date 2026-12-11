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
