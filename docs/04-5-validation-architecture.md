---
description: "The collector → managed-note classifier → rule runner → formatter → repair planner pipeline behind palee validate."
---

# Validation Architecture
::: details Relevant Source Files

- [src/validation/collect-vault.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/validation/collect-vault.ts)
- [src/validation/managed-note.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/validation/managed-note.ts)
- [src/validation/run-rules.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/validation/run-rules.ts)
- [src/validation/format.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/validation/format.ts)
- [src/cli/validate.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/validate.ts)

:::

`palee validate` is a read-only report unless `--fix` is passed. The report is
produced by four layers, not by the command handler; the 19-rule catalog is the
data those layers execute.

## Pipeline

```mermaid
flowchart LR
    C["collect-vault<br/>scan, read, parse, session/hot views"]
    M["managed-note<br/>is this note ours to judge?"]
    R["run-rules<br/>19 deterministic rules"]
    F["format<br/>human / JSON, exit class"]
    P["repair planner<br/>--fix only"]
    W["atomicWrite<br/>one note at a time"]

    C --> M
    M --> R
    R --> F
    F --> P
    P --> W
```

- **Collector** (`src/validation/collect-vault.ts`) walks the vault once,
  records per-note read/parse failures instead of throwing, and loads the
  session index and hot memory the rules need. A note that cannot be parsed is a
  warning (`parse-frontmatter` reports it in `warnings[]`), not a schema error.
  `--fix` re-reads only when it changed the vault: a write, a skipped write, or
  an attempted derived-view rebuild (even one that conflicted). That re-read
  covers the notes it wrote or skipped, notes whose read failed, and the
  session/`index.md`/`hot.md` set when a rebuild was attempted or a memory read
  failed. A transient read failure with nothing repaired triggers no re-read, so
  its warning stands.
- **Managed-note classifier** (`src/validation/managed-note.ts`) separates notes
  PALEE owns from notes it merely observes. A plain Markdown file without the
  managed frontmatter is not a schema violation.
- **Runner** (`src/validation/run-rules.ts`, `src/validation/rules/`) executes
  the ordered catalog. Each rule declares severity and fixability; the runner
  never writes.
- **Formatter** (`src/validation/format.ts`) builds the human report or the
  `--json` document and maps the result to exit `0` or `3`.
- **Repair planner** (`src/cli/validate.ts`) runs only for `--fix`. It applies
  the rules that declare a fix, one note per `atomicWrite`, and re-validates
  the changed files from the post-write bytes. A refused write is a conflict,
  not a schema error.

## Rules and fixes

The catalog is documented in
[Reporting Commands](./02-3-reporting-commands.md); the product decisions
(warning defaults, missing-dependency severity, derived views never gating) are
in [ADR-0008](/adr/0008-validation-framework-decisions.md). `--fix` mastery
repair and partial-pillar eligibility are in
[ADR-0035](/adr/0035-validate-fix-partial-pillar-eligibility.md).

A rule's `fixable` flag is a promise about the repair planner, not about the
report: a fixable rule still reports when `--fix` is absent. `--fix` never
rewrites a note whose fingerprint changed after collection; the refusal is
recorded per note in `repair_conflicts[]` (JSON) or as a skipped repair
(human), and the remaining findings decide the exit code (`3` for an error, or
`--strict` with a warning; otherwise `0`). It is not an `ECONFLICT` process
exit.

## Failure model

Read and parse failures are data. A note that cannot be read appears in
`warnings[]` under the `read-failure` rule with its path, and the run continues;
one unreadable note does not hide the other 99. When a draft checkpoint's
candidate completed session note cannot be read or parsed, the same rule also
warns once per affected draft (summarizing the candidate set rather than
emitting a draft×candidate cross product): its recovery state is unprovable
(ADR-0046). Session loading applies the same contained, non-following
regular-file and source-cap classification, so oversized, linked and truncated
candidate notes are reported too. A malformed managed note is a
`parse-frontmatter` warning as well, so it gates the exit code only under
`--strict`. The session index and hot memory are derived views, and absence is a
legal state for both. A corrupt `index.md` is a warning; an unparseable
`hot.md` produces no finding at all — it is rebuilt on the next session end
(INV-45) — while an unsupported `palee_schema` in it is a warning. A read-only
run never rebuilds either.

## Related material

- [Deep architecture: Validation Framework](https://kuldeep2822k.github.io/palee-architecture/)
- [Deep architecture: Rule Catalog](https://kuldeep2822k.github.io/palee-architecture/)
- [ADR-0014: Atomic-Write Durability and Vault Containment](/adr/0014-atomic-write-durability-and-containment.md)
