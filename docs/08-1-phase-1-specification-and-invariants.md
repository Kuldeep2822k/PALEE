---
description: "This page summarizes the foundational specifications, architectural requirements, and safety invariants established for Phase 1 of the PALEE (Personal Active Learning & Evaluation Engine) CLI."
---


# Phase 1 Specification and Invariants
::: details Relevant Source Files

- [README.md](https://github.com/Kuldeep2822k/cli/blob/main/README.md?plain=1)
- [CHANGELOG.md](https://github.com/Kuldeep2822k/cli/blob/main/CHANGELOG.md?plain=1)
- [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1)
- [planning/PHASE_2_GAPS.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/PHASE_2_GAPS.md?plain=1)
- [planning/invariants.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)

:::

This page summarizes the foundational specifications, architectural requirements, and safety invariants established for Phase 1 of the PALEE (Personal Active Learning & Evaluation Engine) CLI. Phase 1 focuses on a deterministic, AI-free core that handles storage, spaced repetition, and dependency management with high reliability.

## 1. Solution Architecture

PALEE is designed with a strict separation of concerns, ensuring that the engine remains deterministic and reliable even when AI features are added in later phases [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1)

### 1.1 Architectural Layers

| Layer | Responsibility | Key Files |
| --- | --- | --- |
| Storage | Obsidian vault as source of truth, atomic writes, and locking. | `src/storage/` |
| Engine Core | Pure library for SM-2, mastery, and dependency graphs. | `src/engine/` |
| Tool Interface | Validated mutation contract for state changes. | `src/types.ts` |
| CLI Layer | Deterministic commands (e.g., `next`, `plan`, `review`). | `src/cli/`, `bin/palee.ts` |


### 1.2 Data Flow: Command Execution

The following diagram illustrates how a deterministic command (like `palee review`) flows through the system entities.

CLI to Storage Data Flow

```mermaid
flowchart LR
    User["User/Shell"]
    Bin["bin/palee.ts"]
    Cmd["src/cli/review.ts"]
    Walker["src/storage/vault-walker.ts"]
    FM["src/storage/frontmatter.ts"]
    SM2["src/engine/sm2.ts"]
    Lock["src/storage/lock.ts"]
    AW["src/storage/atomic-write.ts"]
    User --> Bin
    Bin --> Cmd
    Cmd --> Walker
    Walker --> FM
    Cmd --> SM2
    SM2 --> Cmd
    Cmd --> Lock
    Cmd --> AW
    AW --> FM
    AW --> User
```


---

## 2. System Invariants

Invariants are non-negotiable rules that the codebase must satisfy to ensure data integrity and algorithmic correctness.

### 2.1 Storage Invariants

- Frontmatter Preservation: Updating a PALEE field must preserve the Markdown body byte-for-byte [planning/invariants.md — INV-01](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)
- Optimistic Concurrency Control (OCC): Any change in file fingerprint during an operation must trigger a conflict (Exit Code 4) and abort the write [planning/invariants.md — INV-03](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)
- Atomic Writes: Temporary files and renames are used to prevent file truncation during failures [planning/invariants.md — INV-08](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)
- Locking: Locks become stale after 60s on Windows and 120s elsewhere; heartbeats occur every 15s [planning/invariants.md — INV-05](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)

### 2.2 SM-2 and Mastery Invariants

- SM-2 Bounds: The `ease_factor` must never drop below `1.30` [planning/invariants.md — INV-14](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)
- Interval Logic: A `quality < 3` result resets repetition to 0 and interval to 1 [planning/invariants.md — INV-16](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)
- Mastery Calculation: `topic_mastery` is calculated as `round((conceptual + practical + debug + (feynman * 2)) / 5, 4)` [planning/invariants.md — INV-21](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)


---

## 3. Command Contracts

Phase 1 implements a set of deterministic commands designed for both human use and machine integration via the `--json` flag.

| Command | Purpose | Output/Contract |
| --- | --- | --- |
| `adopt` | Injects `palee_id` and schema into a note. | Adds `palee_schema: 1` [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1) |
| `next` | Suggests the next topic based on due date and dependencies. | Supports `--json` for automation [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1) |
| `plan` | Generates an ordered study session. | Respects `depends_on` graph [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1) |
| `validate` | Checks for cycles and missing dependencies. | Reports exact cycle paths [planning/invariants.md — INV-25](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1) |

### Topic Identification Logic

All topic queries try exact ID and then exact case-insensitive title. Review, assess and progress try a case-insensitive ID/title substring before the exact vault path. Session start, draft and end prefer the exact vault path over substrings, so the path printed by `next` identifies the same topic throughout a session — unless another note's exact ID or title equals that printed path, because the exact ID/title rung is decided first. Paths fold separators and, on Windows, case. Multiple candidates at the decisive step exit 2. Session end also checks historical identity before substring matching. Without a topic flag the active-session marker owns the topic, with hot memory as the legacy fallback. See [session recovery](./02-4-session-management-command.md).

Entity Mapping: Natural Language to Code

```mermaid
flowchart TD
    subgraph subGraph1 ["Code Entities (src/)"]
        TopicInterface["interface Topic (types.ts)"]
        SM2Func["processReview (engine/sm2.ts)"]
        VaultWalker["walkVault (storage/vault-walker.ts)"]
        GraphEngine["TopicNode (engine/dependency.ts)"]
    end
    subgraph subGraph0 ["Natural Language Concepts"]
        TopicConcept["Study Topic"]
        ReviewAction["Spaced Repetition"]
        Vault["Obsidian Vault"]
        DepGraph["Prerequisites"]
    end
    TopicConcept --> TopicInterface
    ReviewAction --> SM2Func
    Vault --> VaultWalker
    DepGraph --> GraphEngine
```


---

## 4. Phase 1 Completion Status

All Phase 1 gates have been verified as of August 2026.

### Resolved Issues & Implemented Features

- JSON Support: Implemented across all reading commands (`next`, `plan`, `progress`, `dashboard`, `validate`, `session list`) [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1)
- Batch Adoption: Fully implemented in `palee adopt` with `--all`, `--include`, `--exclude`, `--tag`, and `--dry-run` [src/cli/adopt.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/adopt.ts)
- Markdown Roadmap Import: Supports importing from `.md` files containing YAML frontmatter or YAML code fences [src/storage/roadmap-parser.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/roadmap-parser.ts)
- Difficulty Normalization: A runtime helper now maps numeric (1-5) and string inputs to the `Difficulty` enum [planning/invariants.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/invariants.md?plain=1)
- Empty States: Actionable onboarding guidance replaces empty terminal dumps [planning/palee_cli_spec.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/palee_cli_spec.md?plain=1)

### Known Gaps (Phase 2)

- AI Integration: `test` and `tutor` are not shipped; they exist only as Phase 2 design. See [Future AI Module & Phase 2 Design](./08-2-future-ai-module-and-phase-2-design.md) and [planning/PHASE_2_GAPS.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/PHASE_2_GAPS.md?plain=1).
- Broader Auto-Fix: `validate --fix` ships three conservative repairs - rebuilding `.palee/hot.md` and `.palee/index.md`, recomputing `topic_mastery` when all four pillars are present, and resetting invalid SM-2 fields to adopt defaults via OCC-safe atomic writes. A general transactional fix engine for every `fixable` finding remains future work; see [ADR-0035](https://github.com/Kuldeep2822k/cli/blob/main/docs/adr/0035-validate-fix-partial-pillar-eligibility.md) and [ADR-0008](https://github.com/Kuldeep2822k/cli/blob/main/docs/adr/0008-validation-framework-decisions.md).

