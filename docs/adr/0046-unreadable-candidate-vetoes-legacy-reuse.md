# ADR-0046: Unreadable Session Notes Veto Legacy Draft Reuse and Surface in Validation

## Status

Proposed

## Context

Draft recovery compares a checkpoint against completed session notes in two places. ADR-0038 lets a markerless legacy note absorb a draft when the body and start (or write order for a derived start) match. The pre-scan that vetoes that legacy fallback skipped any session note it could not read or parse, treating it as unable to record another revision. A second scan (`getConsumedDraftPaths`) also skipped unreadable notes, so a checkpoint whose candidate session was unreadable was neither matched nor reported, and `palee validate` had no finding for that shape.

## Decision

An unreadable or unparseable candidate completed session is treated as **veto** evidence for the legacy fallback, never as absent: the legacy body match is not used, so retry recovery writes a new session instead of retiring the draft against an incomplete session set. Exact versioned-marker matching is unaffected (a confirmed note with the exact versioned marker still reuses safely). The consumption scan stays conservative (an unreadable note cannot prove consumption), and `palee validate`'s `read-failure` rule gains a draft-scoped warning naming each draft checkpoint whose candidate completed session note could not be read or parsed, with the reason.

## Consequences

- A vault with an unreadable candidate session can still save drafts, but legacy (markerless) retries prefer a duplicate session over retiring a draft on incomplete evidence — duplicates are recoverable, a wrongly retired draft is not.
- `palee validate` reports the affected drafts instead of silently leaving their recovery state unprovable; the unreadable or malformed candidate keeps its own existing finding.
- Recorded as an amendment to ADR-0038's legacy-reuse rules; the draft-retirement lock/fingerprint contract is unchanged.
