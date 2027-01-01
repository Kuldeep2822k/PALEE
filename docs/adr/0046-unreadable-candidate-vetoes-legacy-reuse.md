# ADR-0046: Unreadable Session Notes Veto Legacy Draft Reuse and Surface in Validation

## Status

Proposed

## Context

Draft recovery compares a checkpoint against completed session notes in two places. ADR-0038 lets a markerless legacy note absorb a draft when the body and start (or write order for a derived start) match. The pre-scan that vetoes that legacy fallback skipped any session note it could not read or parse, treating it as unable to record another revision. A second scan (`getConsumedDraftPaths`) also skipped unreadable notes, so a checkpoint whose candidate session was unreadable was neither matched nor reported, and `palee validate` had no finding for that shape.

## Decision

An unreadable or unparseable candidate completed session is treated as **veto** evidence for the legacy fallback, never as absent: the legacy body match is not used, so retry recovery writes a new session instead of retiring the draft against an incomplete session set. Exact versioned-marker matching is unaffected (a confirmed note with the exact versioned marker still reuses safely when its notes are present). Both scans parse candidates with `parseSessionNote` so a truncated header is an error, and all candidate reads use a contained, non-following regular-file snapshot bounded to the draft's recovery limit. The consumption scan stays conservative (an unreadable note cannot prove consumption). `palee validate`'s `read-failure` rule gains a draft-scoped warning naming each draft checkpoint whose candidate completed session note could not be read or parsed, with the reason — emitted once per affected draft (summarizing candidates, never the draft×candidate cross product, which a hostile vault of tiny files could turn into a memory-exhaustion vector). `loadSessions` classifies linked, truncated, oversized-frontmatter and beyond-ceiling session notes with the same read/parse failures using the bounded `MAX_SESSION_NOTE_BYTES` (8 MiB + 8 KiB) recovery-seam cap and a 16 KiB frontmatter fence cap (so it accepts the largest note an explicit Save can write without retaining huge YAML mappings), while candidate lookup disables legacy fallback for fingerprinted drafts when any candidate is unreadable or unparseable; exact versioned matches and the path-only caller contract remain intact. `getConsumedDraftPathsState` surfaces those legacy-marker drafts as `uncertain` so `session end` excludes them from Tier-1 start time and new-session retirement; validation's per-draft warning also reports readable candidates above the session end consumption limit (`MAX_NOTE_SOURCE_BYTES`, 512 KiB), matching that uncovered scan.

## Consequences

- A vault with an unreadable candidate session can still save drafts, but legacy (markerless) retries prefer a duplicate session over retiring a draft on incomplete evidence — duplicates are recoverable, a wrongly retired draft is not.
- `palee validate` reports the affected drafts once each instead of silently leaving their recovery state unprovable; an unreadable, linked, oversized or malformed candidate keeps its own existing finding.
- Explicit interactive Save keeps a bounded recovery route for legacy oversized drafts (up to the larger recovery ceiling) and recognizes the slightly-over-cap completion note it writes on retry, and the automatic session-start gate keeps the normal 512 KiB draft cap while allowing candidate evidence up to `max(512 KiB, draftBytes + 8 KiB envelope slack)` so near-cap completion notes are still recognized; oversized drafts themselves stay for the interactive path. The session loader uses the `MAX_SESSION_NOTE_BYTES` (8 MiB + 8 KiB) recovery-seam ceiling so validation can read what Save may write; an incomplete candidate set disables legacy fallback for fingerprinted drafts in normal lookup too.
- Recorded as an amendment to ADR-0038's legacy-reuse rules; the draft-retirement lock/fingerprint contract is unchanged.
