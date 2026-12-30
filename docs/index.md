---
layout: home
description: "A deterministic study tracker with spaced repetition and dependency-aware topic scheduling for Obsidian vaults."

hero:
  name: "PALEE CLI"
  text: "Personal Active Learning & Evaluation Engine"
  tagline: "A deterministic study tracker with spaced repetition and dependency-aware topic scheduling for Obsidian vaults."
  image:
    src: /palee-logo.png
    alt: PALEE CLI
  actions:
    - theme: brand
      text: Get Started
      link: /01-1-getting-started
    - theme: alt
      text: CLI Reference
      link: /02-0-cli-commands

features:
  - icon:
      src: /icons/sm2.svg
      width: 24
      height: 24
    title: Deterministic SM-2 Engine
    details: Spaced repetition scheduling with ease factor clamping (min 1.3), lapse tracking, and exact calendar-day interval progression.

  - icon:
      src: /icons/dag.svg
      width: 24
      height: 24
    title: Dependency Graph & DAG
    details: Prerequisite topic gating, automated cycle detection, and mastery-threshold readiness checks before advancing.

  - icon:
      src: /icons/vault.svg
      width: 24
      height: 24
    title: Obsidian-Native Vault
    details: Markdown files with YAML frontmatter serve as the canonical source of truth—preserving comments, formatting, and custom metadata.

  - icon:
      src: /icons/lock.svg
      width: 24
      height: 24
    title: Atomic Writes & Advisory Locks
    details: Crash-resilient OCC SHA-256 fingerprinting, staged file writes with fsync, and cross-platform heartbeat-managed directory locks.

  - icon:
      src: /icons/memory.svg
      width: 24
      height: 24
    title: Session Memory (hot.md)
    details: Bounded 250-word working memory and durable ISO-8601 session logging designed for LLM context continuity.

  - icon:
      src: /icons/terminal.svg
      width: 24
      height: 24
    title: Developer & Pipeline Ready
    details: High performance CLI built in TypeScript with machine-readable JSON output (--json / PALEE_JSON) and 96.7% line coverage, enforced at 96% in CI.
---

## Documentation map

New to PALEE: [Overview](./01-0-overview.md) → [Getting Started](./01-1-getting-started.md) → [CLI Commands](./02-0-cli-commands.md) → [Architecture Overview](./01-2-architecture-overview.md).

The chapters below follow the runtime path, not the source tree:

- **Use it** — [Getting Started](./01-1-getting-started.md), [Topic Management](./02-1-topic-management-commands.md), [Review and Scheduling](./02-2-review-and-scheduling-commands.md), [Reporting](./02-3-reporting-commands.md), [Session Management](./02-4-session-management-command.md).
- **Understand it** — [Architecture Overview](./01-2-architecture-overview.md), [Application Layer](./02-5-application-layer.md), [Engine Core](./03-0-engine-core.md), [SM-2](./03-1-sm2-spaced-repetition-algorithm.md), [Dependency Graph](./03-2-dependency-graph-engine.md), [Curriculum Chaining](./02-6-curriculum-chaining.md), [Data Model and Types](./05-0-data-model-and-types.md).
- **Trust it** — [Storage Layer](./04-0-storage-layer.md), [Atomic Writes](./04-1-frontmatter-parser-and-atomic-writes.md), [File Locking](./04-2-file-locking.md), [Validation Architecture](./04-5-validation-architecture.md), [Safety Model](./04-6-safety-model.md).
- **Work on it** — [Testing](./06-0-testing.md), [CI/CD](./07-0-cicd-and-release-pipeline.md), [Planning Documents](./08-0-planning-and-design-documents.md), [ADRs](./adr/README.md), [Glossary](./09-glossary.md).

For the diagram-heavy, long-form treatment, see the [deep architecture site](https://kuldeep2822k.github.io/palee-architecture/). The CLI pages are the current-state reference; the deep site is the explanatory companion.

