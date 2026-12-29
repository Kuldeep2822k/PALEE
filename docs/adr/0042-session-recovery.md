# ADR-0042: Session Ownership and Exact Recovery

## Status

Accepted. Amends [ADR-0038](./0038-draft-checkpoint-retirement.md).

## Context

A hot-memory fingerprint cannot detect a concurrent marker publication. Save can also replace the only derived link to an earlier completion. A topic alone cannot distinguish that completion from a newer checkpoint.

## Decision

Across session actions an exact vault path follows exact ID and title but precedes substring lookup; a query shaped like a vault path is resolved before that ladder as that exact path — or by an exact ID spelling the same string, with an id/path collision ambiguous — never against a title or substring. This keeps a displayed path stable across start, draft and end. Historical identity can prevent a fuzzy match without authorizing acknowledgement. A clean end leaves no active topic, and a matching legacy owner is still live. Only a different active topic makes the last-session link evidence of displacement.

Acquire the vault's session-state lock before individual file locks for start publication, end, Save and derived rebuilds. Release it in a finally block. Prompts run outside the lock. Keep atomic writes, fingerprint checks and marker compare-and-delete. Only a markerless decision may preserve legacy hot state.

A topic with history and unsaved drafts requires an uncompleted matching marker for ordinary retirement. Otherwise refuse with exit 2. Use `end --session <id>` to acknowledge one existing completion without retiring drafts. An exact retry preserves even a same-topic replacement.

## Consequences

Overlapping commands may return conflict (4). Each file commits independently. After interruption the marker owns live state and exact recovery still works after Save. Schema 1 and existing completion notes remain unchanged.
