---
description: "The pure use-case layer shared by the CLI commands: what it owns, what it may import, and who calls it."
---

# Application Layer
::: details Relevant Source Files

- [src/application/due-topics.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/application/due-topics.ts)
- [src/application/get-next-topics.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/application/get-next-topics.ts)
- [src/application/mastery-summary.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/application/mastery-summary.ts)
- [src/application/record-review.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/application/record-review.ts)
- [src/application/record-assessment.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/application/record-assessment.ts)

:::

`src/application/` holds the use cases that sit between a CLI handler and the
engine. It is deliberately small: five modules, no filesystem access, no
Commander types, and no process state.

## The contract

An application module takes already-loaded topics (or plain values derived from
them), answers one question, and returns a value. It may import `src/engine/`
and `src/types.ts`; it must not import `src/cli/`, use `commander`, or perform
filesystem I/O. Type-only imports from `src/storage/` are allowed (for example
`TopicMetadata` in `get-next-topics.ts`); runtime storage imports are not.

The boundary is load-bearing because the same use case serves more than one
surface: `next`, `plan`, and `dashboard` share the readiness gate, while
`review` and `assess` each get their record builder from here. Keeping them out
of the handlers is what makes those commands agree.

## The five use cases

| Module | Question it answers | Consumers |
| --- | --- | --- |
| `due-topics.ts` | Which topics are due, and how do date-only and ISO due dates compare? | `next`, `plan`, `dashboard` |
| `get-next-topics.ts` | Which topics are ready, and which are blocked by a prerequisite? | `next`, `plan`, `dashboard` |
| `mastery-summary.ts` | What is the aggregate mastery picture for a set of topics? | `progress`, `plan`, `dashboard` |
| `record-review.ts` | What frontmatter changes does a review produce? | `review` |
| `record-assessment.ts` | What frontmatter changes does an assessment produce? | `assess` |

Each module is pure with respect to the vault: it never writes, and given the
same inputs — including the same clock and timezone — it returns the same result.
The record builders format dates with the local timezone, so for one instant
`record-review`'s `last_reviewed_at` can differ across environments. The caller
passes the loaded note and the command's options; the handler performs the
`atomicWrite` with the fingerprint the storage layer read.

## Call flow

```mermaid
flowchart LR
    CLI["CLI handler<br/>(Commander, exit codes)"]
    STO["src/storage<br/>(walk, read, atomicWrite)"]
    APP["src/application<br/>(pure use case)"]
    ENG["src/engine<br/>(SM-2, DAG, mastery)"]
    TYP["src/types.ts"]

    CLI --> STO
    CLI --> APP
    APP --> ENG
    APP --> TYP
    STO --> TYP
```

The handler is the only layer that knows about `process.exitCode`, JSON vs
human output, and options. The application layer returns data; the engine
decides scheduling and dependency rules; storage owns every byte that reaches
the vault.

## Related material

- [ADR-0025: The Application Layer and the CLI Boundary](/adr/0025-application-layer.md)
- [Architecture Overview](./01-2-architecture-overview.md)
- [Deep architecture: Application Layer](https://kuldeep2822k.github.io/palee-architecture/) — the six-page, diagram-heavy treatment.
