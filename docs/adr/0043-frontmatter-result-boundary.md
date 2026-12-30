# ADR-0043: Keep the YAML Document Private to Frontmatter Parsing

## Status

Proposed for the next major release.

## Context

`parseFrontmatter` returns a public `FrontmatterResult`. On a successful mapping parse, it also exposed the YAML library's document as an optional, untyped `doc` property. No production caller in PALEE reads that property. [PR #670](https://github.com/Kuldeep2822k/PALEE/pull/670) deprecated it rather than changing an exported type in a compatible release.

## Decision

Remove `doc` from both the runtime result and the public interface in the next major release. Keep `frontmatter`, `raw`, `body`, and the existing error behavior. This narrows the read API only: the parser still uses YAML documents internally, and [ADR-0003](./0003-concrete-syntax-tree-yaml-frontmatter.md) still governs preservation-aware writes.

## Consequences

Library consumers use `result.frontmatter` for metadata or parse non-null `result.raw` themselves when they need YAML syntax nodes. Note metadata may still contain its own key named `doc`. No note migration, CLI change, or package version bump is part of this change.
