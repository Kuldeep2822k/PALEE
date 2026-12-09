---
description: "How batch adoption turns a repository's numbered tree and its own README/SUMMARY enumeration into a dependency chain, and how Tier-0 hygiene keeps furniture out of the plan."
---

# Curriculum Chaining
::: details Relevant Source Files

- [src/engine/tier0-hygiene.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/engine/tier0-hygiene.ts)
- [src/engine/toc-chain.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/engine/toc-chain.ts)
- [src/engine/auto-chain.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/engine/auto-chain.ts)
- [src/cli/adopt-scan.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/adopt-scan.ts)
- [src/cli/adopt-plan.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/adopt-plan.ts)

:::

Batch adoption has two jobs before it writes a note: decide which files are
lessons at all, and—when `--auto-chain` is requested—decide what gates what.
Tier-0 hygiene runs on every batch; inferred prerequisite edges do not. Without
`--auto-chain`, a batch adopts notes but writes no numbered/TOC chain, so
authors who expect the numbering to set the order must opt in.

## Tier-0 hygiene first

`classifyNoteForChain(relPath)` answers one question per vault-relative path:

- **backbone** — may gate another note;
- **leaf** — attached to the chain, never gates;
- **excluded** — never adopted by a batch.

The pass is not opt-in. An explicit `--include` narrows the candidate set but
cannot re-admit an excluded note; single-file adoption remains the override
(ADR-0022). The CLI reports the per-rule counts whether or not anything was
dropped, so a silent discard is not possible.

```mermaid
flowchart TD
    A["vault-relative path"] --> B{"translations/ segment<br/>or empty stem?"}
    B -->|yes| C["excluded / leaf"]
    B -->|no| D{"repo-meta, template token,<br/>or generic locale suffix?"}
    D -->|yes| E["excluded"]
    D -->|no| F{"invalid palee_id, phase subtree,<br/>or other locale suffix?"}
    F -->|yes| G["leaf — never gates"]
    F -->|no| H{"README-class, numeric prefix,<br/>or content-doc prefix?"}
    H -->|yes| I["backbone — may gate"]
    H -->|no| G
```

The rules and their measured false-edge history are in
[ADR-0010](/adr/0010-tier0-hygiene-classification.md).

## Two chain tiers

`--auto-chain` takes a separate `--chain-tier <strict|full>`; a bare
`--auto-chain` is `strict`.

| Tier | Consumes | Edge labels |
| --- | --- | --- |
| `strict` (default) | the numbered tree | `numbered`, plus `tie` for same-rank filename collation |
| `full` | numbered tree + the author's README/SUMMARY enumeration | adds `toc` where the enumeration speaks |

Numbering dominates structurally: a path already in the numbered tree is removed
from the TOC candidate set before planning. A TOC edge *replaces* the numbered
predecessor rather than joining it, which is where the measured alphabetical
false edges disappear. A chain head keeps a justified numbered edge unless that
edge would close a cycle; then the head opens the chain instead. Every writable
edge records `depends_on_source`, so `toc` is visibly advisory and `numbered`
is visibly a decision.

The full composition rules and the rejection of an optional-value tier are in
[ADR-0011](/adr/0011-tiered-auto-chain.md).

## Ordering and the TOC

`planTocChain` produces one linear, cycle-free chain: first-appearance dedup,
directory groups in first-appearance order, then a same-directory resort —
README-class first, numeric by number, `deep-dive → lab → exam`, then other
docs, and `assignment` / `quiz` / `solution` last so homework never gates the
docs after it. Ties keep the author's document order. Cycle-freedom is asserted
in code (`assertBackwardEdges`, `assertAcyclicPlan`).

## Topic IDs

A batch may discover a note whose `palee_id` is absent, `null`, invalid, or
non-string. `null` is treated as never adopted, so a batch may adopt the note and
`--auto-chain` may assign it an ID and chain it. Any other present value that
fails `isValidPaleeId` (for example `palee_id: 12345`, `0`, or `""`) is recorded
as an invalid-ID skip: the plan never sees the note, so it is neither adopted nor
chained — not even as a leaf — until its ID is repaired. Topic-id
lifecycle, aliases, and the migration surface are covered in
[Topic Management Commands](./02-1-topic-management-commands.md) and
[ADR-0015](/adr/0015-identity-preservation.md).

## Related material

- [Dependency Graph Engine](./03-2-dependency-graph-engine.md)
- [Deep architecture: Auto-Chaining and Prerequisite Discovery](https://kuldeep2822k.github.io/palee-architecture/)
- [Deep architecture: Tier 0 Hygiene Rules](https://kuldeep2822k.github.io/palee-architecture/)
