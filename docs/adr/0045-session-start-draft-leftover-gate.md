# ADR-0045: Retiring Consumed Draft Leftovers Before Session Start

## Status

Proposed

## Context

ADR-0038 made draft retirement session-scoped, lock-guarded and versioned, and made `session start` refuse while any draft checkpoint is pending. That refusal is right for an unresolved choice. It is a trap for a choice already applied: a `session end` that wrote its completed note but whose unlink was skipped — its target lock was held, or the draft changed during the pass — leaves a checkpoint on disk that a confirmed session records under its exact fingerprint. A later non-interactive `session start` saw a pending draft, emitted `drafts_pending` and exited 2, with no command able to clear the leftover short of an interactive Save/Discard.

An earlier attempt to gate this in the #611 round was reverted. It decided from an unlocked snapshot of the marker list and accepted legacy path-only markers. Both were unsafe: an unlocked snapshot races a concurrent writer, and a path-only marker cannot say which revision it consumed.

## Decision

`session start` attempts to retire consumed draft leftovers before its pending-draft refusal **when it is non-interactive** — the mode with no menu to resolve them. Evidence is strict: `getConsumedDraftPaths(..., { strictRevision: true })` counts only a versioned marker naming the draft's exact current fingerprint; a legacy path-only marker never authorizes deletion. Because a marker proves the checkpoint was recorded, not that its notes were copied (`session end` writes only a summary plus markers), retirement does not simply unlink the draft: it runs `recoverDraft(..., 'save')`, which reuses a marked note only when that note carries the draft's notes and otherwise writes a new session carrying them, then removes the draft under the target's own lock and fingerprint. A draft the gate cannot save or retire — locked, changed since the scan, or proven only by a legacy marker — stays in place and the existing refusal (exit 2 / `drafts_pending`) names it. Interactive starts keep the menu, so a lock-retained session-end checkpoint still offers Save to store its notes (ADR-0038). The gate adds the evidence rule, the save-before-retire rule and the non-interactive scope; retirement uses the same Save path and lock primitive as the rest of the lifecycle.

## Consequences

- A lock-skipped `session end` no longer wedges the next non-interactive `session start`: the consumed checkpoint's notes are saved first (reusing a marked session only when it contains them, otherwise as a new accepted duplicate) and the checkpoint is retired under its lock before the start proceeds.
- Saving through `recoverDraft` preserves a markerless legacy active topic from `hot.md` (when no active-session marker exists) across its rebuild, so an automatic Save during an unqualified `session start` does not clear the active-topic state start still needs; the explicit Save path also reads legacy oversized drafts under a larger bounded recovery ceiling and recognizes the over-cap completion notes it writes on retry.
- Interactive starts still show the recovery menu for a lock-retained session-end checkpoint, so the explicit Save path that stores the draft's notes (ADR-0038) remains available.
- Legacy vaults whose only consumption record is path-only still refuse at exit 2 and leave the draft; nothing is deleted on legacy evidence.
- A draft refreshed after the consuming session wrote its marker no longer matches the exact fingerprint, so it survives and still blocks.
- `getConsumedDraftPaths` gains an optional `strictRevision` mode; the default used by `session end`'s Tier-1 scan keeps its existing legacy fallback.
- For machine consumers, a skipped Save reports the session it resolved to: `recoverDraft`'s `onSkip` callback carries the session id, and the interactive `--json` error envelope adds `draft_outcomes` naming each retained draft's reason and that session.
