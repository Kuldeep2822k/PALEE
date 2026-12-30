# ADR-0044: Legacy Tie Eligibility Uses the Pre-#703 Repo-Meta Blocklist

## Status

Proposed

## Context

ADR-0023 lets `migrate --relabel-ties --include-unlabeled-ties` demote a stored edge only when the auto-chain could have written it, and implements that side of the decision by calling the shipped Tier-0 classifier (`classifyNoteForChain`). The coupling is deliberate: the migration re-asks the planner's predicates instead of restating them, so a later change to the planner cannot leave the migration behind.

#703 added `_navbar` and `_sidebar` to `REPO_META_STEMS` so current batch adoption excludes Docsify's navigation files (INV-46). The older planner whose edges the unlabeled route judges treated those names as ordinary topics. Reading the updated blocklist in the eligibility predicate would silently refuse a stored `lesson -> _sidebar.md` tie and leave the lesson gated on a navigation file — the state the pass exists to unlock.

## Decision

Current plans — batch adoption, auto-chain and the TOC tiers — keep using `classifyNoteForChain` with the current `REPO_META_STEMS`. The legacy tie eligibility check in `migrate --relabel-ties --include-unlabeled-ties` calls `classifyNoteForLegacyTie`, the same classifier reading the repo-meta blocklist as it stood before #703: `_navbar` and `_sidebar` are ordinary names again. Every other blocklist entry, the template, translation and `palee_id` rules, and the ordering predicates (`tiedByName`, `compareLessonOrderTier0`) are unchanged. The legacy list is derived from `REPO_META_STEMS` minus the `DOCSIFY_NAV_STEMS` that are spread into it, so the two arms cannot drift on any name but those.

## Consequences

- An old vault whose lesson was chained behind a Docsify navigation file keeps a demotable tie on `--include-unlabeled-ties`, while current batch plans never adopt those files.
- The migration's eligibility check is no longer literally the current blocklist; the comment on `unlabeledEdgeCouldComeFromTheChain` and ADR-0023's consequence line name the pre-#703 arm.
- A later addition to `REPO_META_STEMS` must ask the same question. If the planner of the unlabeled-era edges could have adopted the name, the legacy arm stays eligible for it and a migration test pins that.
