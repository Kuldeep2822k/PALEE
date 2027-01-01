---
description: "This directory records significant architectural and design decisions for PALEE."
---


# Architectural Decision Records (ADRs)

This directory records significant architectural and design decisions for PALEE.

## Status vocabulary

Use one of `Proposed`, `Accepted`, or `Superseded by ADR-nnnn`. If a later ADR changes part of a decision without replacing the whole record, add an `Amended by ADR-nnnn` line and a short note at the affected decision.

```markdown
## Status

Accepted (YYYY-MM-DD)

Amended by ADR-nnnn: one-line scope of the change.
```

Page titles and content headings use Title Case. ADR titles follow the same convention; ADR section headings use the standard template headings (`Status`, `Context`, `Decision`, `Consequences`). Keep one convention within a page rather than mixing them.

## Index

| ADR | Title | Status |
| --- | --- | --- |
| [ADR-0001: SuperMemo SM-2 Spaced Repetition Algorithm](./0001-supermemo-sm2-algorithm.md) | SuperMemo SM-2 Spaced Repetition Algorithm | Accepted |
| [ADR-0002: Atomic File Locking and Optimistic Concurrency Control](./0002-atomic-file-locking-and-occ.md) | Atomic File Locking and Optimistic Concurrency Control | Accepted |
| [ADR-0003: Non-Destructive Frontmatter Updates via YAML Document API](./0003-concrete-syntax-tree-yaml-frontmatter.md) | Non-Destructive Frontmatter Updates via YAML Document API | Accepted |
| [ADR-0004: Four-Pillar Pedagogical Assessment Model](./0004-four-pillar-pedagogical-mastery.md) | Four-Pillar Pedagogical Assessment Model | Accepted |
| [ADR-0005: Concurrency-Hardened Storage and Automated Schema Migration](./0005-concurrency-storage-and-schema-migration.md) | Concurrency-Hardened Storage and Automated Schema Migration | Accepted |
| [ADR-0006: Phase 1 Concurrency Resilience, Storage Layer Isolation & Session Duration Tracking](./0006-phase-1-concurrency-resilience-and-storage-isolation.md) | Phase 1 Concurrency Resilience, Storage Layer Isolation & Session Duration Tracking | Accepted |
| [ADR-0007: Hot-Memory Read-State Contract](./0007-hot-memory-read-state-contract.md) | Hot-Memory Read-State Contract | Accepted |
| [ADR-0008: Validation Rule Framework — Architecture and Product Decisions](./0008-validation-framework-decisions.md) | Validation Rule Framework — Architecture and Product Decisions | Accepted (2026-09-13) |
| [ADR-0009: The Gating Model — What May Lock a Note](./0009-gating-model-depends-on-source.md) | The Gating Model — What May Lock a Note | Accepted |
| [ADR-0010: Tier-0 Hygiene Classification for Batch Adoption](./0010-tier0-hygiene-classification.md) | Tier-0 Hygiene Classification for Batch Adoption | Accepted |
| [ADR-0011: Tiered Auto-Chain — strict \| full](./0011-tiered-auto-chain.md) | Tiered Auto-Chain — strict \| full | Accepted |
| [ADR-0012: Declared Prerequisites — Reading a Note's Own Text](./0012-declared-prerequisites.md) | Declared Prerequisites — Reading a Note's Own Text | Accepted |
| [ADR-0013: Per-Edge Blocking Policy and OR-Groups](./0013-per-edge-blocking-policy.md) | Per-Edge Blocking Policy and OR-Groups | Proposed |
| [ADR-0014: Atomic-Write Durability and Vault Containment](./0014-atomic-write-durability-and-containment.md) | Atomic-Write Durability and Vault Containment | Accepted |
| [ADR-0015: Identity Preservation — An Identity on Disk Is Not a Command's to Invent](./0015-identity-preservation.md) | Identity Preservation — An Identity on Disk Is Not a Command's to Invent | Accepted |
| [ADR-0016: Frontmatter Byte Fidelity and Unicode Fold Discipline](./0016-frontmatter-fidelity-and-unicode-fold.md) | Frontmatter Byte Fidelity and Unicode Fold Discipline | Accepted |
| [ADR-0017: Roadmap Import Safety](./0017-roadmap-import-safety.md) | Roadmap Import Safety | Accepted |
| [ADR-0018: Note Read Path, Caching, and Locking](./0018-read-path-caching-and-locking.md) | Note Read Path, Caching, and Locking | Accepted |
| [ADR-0019: Session-Memory Lifecycle and Staleness Clamps](./0019-session-memory-lifecycle.md) | Session-Memory Lifecycle and Staleness Clamps | Accepted |
| [ADR-0020: Readiness and Scheduling Contracts](./0020-readiness-and-scheduling-contracts.md) | Readiness and Scheduling Contracts | Accepted |
| [ADR-0021: The Assessment Surface](./0021-assessment-surface.md) | The Assessment Surface | Accepted |
| [ADR-0022: Adoption — Non-Destructive, Reversible, Honest About Filters](./0022-adoption-contracts.md) | Adoption — Non-Destructive, Reversible, Honest About Filters | Accepted |
| [ADR-0023: `migrate --relabel-ties` as the Migration Surface](./0023-migrate-relabel-ties.md) | `migrate --relabel-ties` as the Migration Surface | Accepted |
| [ADR-0024: Exit Codes and the Machine-Readable Error Contract](./0024-exit-codes-and-error-contract.md) | Exit Codes and the Machine-Readable Error Contract | Accepted |
| [ADR-0025: The Application Layer and the CLI Boundary](./0025-application-layer.md) | The Application Layer and the CLI Boundary | Accepted |
| [ADR-0026: Test Discipline — Falsifiability Over Ceremony](./0026-test-discipline.md) | Test Discipline — Falsifiability Over Ceremony | Accepted |
| [ADR-0027: The AI Provider Adapter and Its Network Boundary](./0027-ai-provider-boundary.md) | The AI Provider Adapter and Its Network Boundary | Accepted |
| [ADR-0028: Phase-2 Design Directions](./0028-phase-2-design-directions.md) | Phase-2 Design Directions | Proposed |
| [ADR-0029: Test-Time CLI Launch Policy](./0029-test-cli-launch-policy.md) | Test-Time CLI Launch Policy | Accepted |
| [ADR-0030: Installed-Artifact CI Evidence](./0030-installed-artifact-ci-evidence.md) | Installed-Artifact CI Evidence | Accepted |
| [ADR-0031: Documentation Truth - Current-State Docs, Labeled History](./0031-documentation-truth.md) | Documentation Truth - Current-State Docs, Labeled History | Accepted |
| [ADR-0032: Direct Spawn Bounding — What ADR-0029 Claimed, and the Check That Pins It](./0032-direct-spawn-bounding.md) | Direct Spawn Bounding — What ADR-0029 Claimed, and the Check That Pins It | Accepted |
| [ADR-0033: The Update Command and Its npm Child Process](./0033-update-command-and-npm-child-process-boundary.md) | The Update Command and Its npm Child Process | Accepted |
| [ADR-0034: Reclaiming a Killed Writer's Temporary File](./0034-abandoned-temp-file-reclaim.md) | Reclaiming a Killed Writer's Temporary File | Accepted |
| [ADR-0035: `--fix` Mastery Repair and Partial Pillar Eligibility](./0035-validate-fix-partial-pillar-eligibility.md) | `--fix` Mastery Repair and Partial Pillar Eligibility | Accepted (2026-10-22) |
| [ADR-0036: Bounded Lock Acquisition — A Non-Empty Lockdir Is Not a Retry Signal](./0036-bounded-lock-acquisition.md) | Bounded Lock Acquisition — A Non-Empty Lockdir Is Not a Retry Signal | Accepted |
| [ADR-0037: Manifest Values Reach the Shell as Data, Never as Interpolation](./0037-manifest-values-are-data.md) | Manifest Values Reach the Shell as Data, Never as Interpolation | Accepted |
| [ADR-0038: Draft Checkpoint Retirement — Session-Scoped, Lock-Guarded, Fingerprint-Versioned](./0038-draft-checkpoint-retirement.md) | Draft Checkpoint Retirement — Session-Scoped, Lock-Guarded, Fingerprint-Versioned | Accepted (2026-11-29) |
| [ADR-0039: A Persistent Lock Handle Is a Conflict, Not an Unexpected Error](./0039-lock-conflict-exit-code.md) | A Persistent Lock Handle Is a Conflict, Not an Unexpected Error | Accepted |
| [ADR-0040: Nested CLI Subcommands](./0040-nested-cli-subcommands.md) | Nested CLI Subcommands | Accepted |
| [ADR-0040: The Single-Note Selected Read and Its Identity Guard](./0040-single-note-selected-read-and-identity-guard.md) | The Single-Note Selected Read and Its Identity Guard | Accepted (2026-12-09) |
| [ADR-0041: A Machine Surface for the Five Vault Commands](./0041-machine-surface-for-vault-commands.md) | A Machine Surface for the Five Vault Commands | Accepted (2026-12-09) |
| [ADR-0042: Session Ownership and Exact Recovery](./0042-session-recovery.md) | Session Ownership and Exact Recovery | Accepted |
| [ADR-0043: Keep the YAML Document Private to Frontmatter Parsing](./0043-frontmatter-result-boundary.md) | Keep the YAML Document Private to Frontmatter Parsing | Proposed |
| [ADR-0044: Legacy Tie Eligibility Uses the Pre-#703 Repo-Meta Blocklist](./0044-legacy-tie-hygiene-eligibility.md) | Legacy Tie Eligibility Uses the Pre-#703 Repo-Meta Blocklist | Proposed |
| [ADR-0045: Retiring Consumed Draft Leftovers Before Session Start](./0045-session-start-draft-leftover-gate.md) | Retiring Consumed Draft Leftovers Before Session Start | Proposed |
| [ADR-0046: Unreadable Session Notes Veto Legacy Draft Reuse and Surface in Validation](./0046-unreadable-candidate-vetoes-legacy-reuse.md) | Unreadable Session Notes Veto Legacy Draft Reuse and Surface in Validation | Proposed |
| [ADR-0047: Lenient Flag Spelling for the CLI](./0047-lenient-flag-spelling.md) | Lenient Flag Spelling for the CLI | Proposed |
