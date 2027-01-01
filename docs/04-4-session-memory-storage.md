---
description: "The Session Memory Storage system manages the persistence of learning sessions, working memory, and draft recovery within the .palee/ directory of an Obsidian vault."
---


# Session Memory Storage
::: details Relevant Source Files

- [planning/memory_design.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/memory_design.md?plain=1)
- [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)
- [src/storage/cache.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/cache.ts)
- [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- [test/session-cli.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/session-cli.test.ts)
- [test/storage-memory.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/storage-memory.test.ts)

:::

The Session Memory Storage system manages the persistence of learning sessions, working memory, and draft recovery within the `.palee/` directory of an Obsidian vault. It ensures learning continuity by providing the AI with a concise "hot" context while maintaining a durable, human-readable history of all sessions.

## Storage Layout and Schema

All session-related data is stored in a hidden `.palee/` directory at the vault root. This directory contains canonical session records and derived views.

| File/Directory | Role | Description |
| --- | --- | --- |
| `hot.md` | Working Memory | A derived view containing the most recent context, capped at 250 words. |
| `sessions/` | Canonical History | Directory containing durable Markdown notes for every completed session. |
| `index.md` | Session Index | A derived list of all sessions for human browsing and internal navigation. |

### ID Generation

The system uses unique, immutable identifiers for sessions and drafts to prevent collisions and ensure stable references.

- **Session ID (`S-*)**: Generated using `generateSessionId`with the format`S-YYYYMMDDTHHMMSS-xxxx`(where`xxxx` is a 2-byte hex random suffix) [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- **Draft ID (`DRAFT-S-*)**: Generated using `generateDraftId`with the format`DRAFT-S-xxxxxxxx`(where`xxxxxxxx` is a 4-byte hex random suffix) [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)

### Hot Memory Contract & Duration Tracking

`hot.md` acts as a singleton (`H-active`) that summarizes the current state of learning [planning/memory_design.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/memory_design.md?plain=1):

- **Word and Byte Cap**: The human-readable body is capped at 250 words and an 8 KiB UTF-8 byte ceiling (`MAX_HOT_BYTES`) via `truncateWords` to keep AI prompts efficient and prevent a single huge token from bloating the derived view [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts).
- **Frontmatter**: Includes `palee_schema: 1`, `memory_id: "H-active"`, `active_topic`, `started_at` (ISO timestamp of active study initiation), `last_session`, and `updated_at` (date only: `YYYY-MM-DD`) [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts).
- **Safe Reset (`resetHotMemory`)**: Safely unlinks `hot.md` during reinitialization or corrupt state recovery [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts).


---

## Data Flow: Session Lifecycle

The following diagram maps the CLI actions to the underlying storage implementation functions.

### Session State Transitions

```mermaid
flowchart TD
    HOT_FILE[".palee/hot.md"]
    subgraph subGraph1 ["Storage Space (memory.ts)"]
        RH["rebuildHotAndIndex"]
        WDC["writeDraftCheckpoint"]
        WSN["writeSessionNote"]
        RI["regenerateIndex"]
        UH["updateHotMemory"]
        RHM["resetHotMemory"]
        DTD["deleteTopicDrafts"]
        DSN["deleteSessionNote"]
    end
    subgraph subGraph0 ["CLI Space (session.ts)"]
        START["session start"]
        DRAFT_CMD["session draft"]
        END_CMD["session end"]
    end
    START --> RHM & RH
    DRAFT_CMD --> WDC
    END_CMD --> WSN
    END_CMD --> DTD
    DTD --> DSN
    WSN --> RI
    RI --> UH
    UH --> HOT_FILE
```


---

## Implementation Details

### Derived View Regeneration

`rebuildHotAndIndex` is the primary maintenance function. It scans the `sessions/` directory, identifies the most recent completed session, and triggers a refresh of both `hot.md` and `index.md` [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts):

1. **Scanning**: Reads all `S-*.md` files in `.palee/sessions/`.
2. **Validation**: Skips zero-byte files and safely parses frontmatter to ensure session integrity.
3. **Sorting**: Sessions are sorted newest-first based on `started_at`.
4. **Indexing**: `regenerateIndex` creates a Markdown list with Obsidian-style links (e.g., `[[S-20260808T180000-a1b2c3d4]] - Topic: T-01 (2026-08-08)`).

### Draft Checkpoints & Storage Boundary Functions

During a session, the system captures progress using `writeDraftCheckpoint` [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts). The storage layer provides dedicated helpers:

- **`getTopicDrafts(vaultPath, topicId)`**: Returns matching drafts with their paths, `started_at` timestamps, body text, and fingerprints of the complete scanned notes.
- **`getConsumedDraftPaths(vaultPath, drafts)`**: Scans completed session notes to identify which checkpoints have already been consumed. It takes the scanned `{ path, fingerprint }` records and matches versioned markers (`Draft checkpoint: <filename> [fingerprint: <hash>]`) by line, wherever the line sits in the note body, so a checkpoint refreshed at the same path with new content is treated as unconsumed. Only a confirmed session (supported `palee_schema`, non-draft `session_id`) counts as evidence. A legacy path-only marker counts only when the line is exactly `Draft checkpoint: <filename>` **and** no versioned line exists for that filename: it cannot prove which revision was saved, so it stays conservative, while a marker that fits neither shape is not evidence at all. The path-only form of the argument (`getConsumedDraftPaths(vaultPath, string[])`) is still supported for callers that hold no fingerprints; with no revision to compare, any marker naming the file counts. An optional third argument `{ strictRevision: true }` drops the legacy path-only fallback entirely: only a versioned marker naming the draft's exact current fingerprint counts, and `maxCandidateBytes` raises the bounded candidate-read ceiling for the leftover gate's near-cap drafts. The non-interactive `session start` leftover gate uses this mode, so a path-only marker never authorizes deleting a draft. When any candidate session note is unreadable, unparseable or past the candidate cap, legacy fallback is disabled for fingerprinted drafts in the normal mode too — a skipped note could have recorded another revision — while exact versioned matches and the separate path-only caller contract still hold. `getConsumedDraftPathsState` returns `{ consumed, uncertain }` so callers can distinguish a readable legacy marker whose acceptance was blocked by incomplete candidate evidence from a genuinely fresh draft: `session end` excludes uncertain drafts from its Tier-1 start-time calculation, from the marker/cleanup set of the new session, and from the active-work fallback that would otherwise mint an instantaneous completion, leaving them on disk. Candidate session notes are read only when they are contained, non-following regular files within the bounded cap; a linked, special, oversized or unreadable candidate is skipped as evidence, leaving affected drafts unresolved (and therefore still refusing) instead of hanging on the read. `loadSessions` applies the same contained, non-following regular-file classification and `parseSessionNote` with the bounded `MAX_SESSION_NOTE_BYTES` (8 MiB + 8 KiB) ceiling and a separate 16 KiB frontmatter-fence cap (`MAX_SESSION_FRONTMATTER_BYTES`), so validation reports linked, truncated, oversized-frontmatter and beyond-recovery-ceiling candidates while accepting the largest note an explicit Save can write. Validation's `read-failure` warning also classifies readable candidates above the session-end consumption scan's candidate limit (`MAX_NOTE_SOURCE_BYTES`, 512 KiB), since that uncovered scan treats such candidates as uncertain even when a larger draft's recovery Save could read them.
- **`deleteTopicDrafts(vaultPath, topicId, draftPaths?, expectedFingerprints?)`**: Deletes matching drafts, limited to `draftPaths` when supplied. With the scanned fingerprint map, refreshed drafts and paths without a supplied fingerprint are preserved. Without either argument, every same-topic draft is eligible. Locked drafts are always left in place.
- **`deleteSessionNote(vaultPath, targetPath, expectedFingerprint?)`**: Safely deletes a session or draft note with strict directory boundary validation preventing unlinks outside `.palee/sessions/`. The unlink and optional fingerprint check run under the target's lock — the same one `atomicWrite` takes. It returns `false` without deleting when a live process holds the lock or the note no longer matches the supplied fingerprint.
- **`getRecordedDraftCheckpoints(vaultPath, sessionId)`**: Reads the checkpoints a completed note records as consumed and returns each one's path plus the exact revision from its versioned marker. `session end`'s already-recorded retry uses it to report the checkpoints the note names and clear the marker without deleting them — the note stores markers, not notes, so the checkpoint stays available to Save.
- **`writeSessionNote`**: writes a completion note create-only. A session ID is a write-once record — a second writer at the same ID gets `ECONFLICT` instead of replacing the note the first writer committed.
- **`clearActiveSession(vaultPath, expectedSessionId?)`**: removes `.palee/active-session.md` under its target lock. When the caller passes the ID it read, the clear is a compare-and-delete: a marker now naming a different session is left in place (`'different'`), a live writer's lock yields (`'locked'`), and only the named session's marker is unlinked. A lock-tree fault (invalid directory, unremovable entry, residue that will not clear) is propagated as a repair-needed error, never reported as live contention.

The `recoverDraft` function handles four distinct actions [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts):

| Action | Logic |
| --- | --- |
| `resume` | Retains the draft checkpoint note for continued study. |
| `save` | Converts the draft into a completed session note via `writeSessionNote`, recording the saved revision's `Draft checkpoint: <filename> [fingerprint: <hash>]` marker so a retry reuses the note it wrote and retires the draft without duplicating it. Recognition is by the marker line naming that exact fingerprint, wherever it sits, **and** by that note actually carrying the draft's notes: a `session end` marker names the revision but never the notes, so an explicit Save after one writes a new session rather than deleting the only copy. A legacy note with no versioned marker is reused only when its body is identical and, unless this run derived the start from "now", so is `started_at`. It then computes elapsed `duration_minutes`, refreshes views via `rebuildHotAndIndex`, and retires the draft via `deleteSessionNote` guarded by that fingerprint. If the draft is locked or changed after the snapshot read, `deleteSessionNote` preserves the draft and `recoverDraft` returns `false` so the caller keeps it unresolved. An optional `expectedFingerprint` lets the session-start leftover gate refuse a draft that changed after the gate's snapshot (returning `false` with `fingerprint_mismatch` instead of saving the new revision on stale evidence). Existing legacy drafts larger than the normal note cap can still be saved through this explicit path under the larger bounded recovery ceiling (`MAX_RECOVERY_SOURCE_BYTES`); candidate evidence is scanned up to the draft's size plus the small recovery-envelope slack so a completion note that crossed the normal cap is recognized on retry. A save also captures a markerless legacy active topic from `hot.md` (while no active-session marker exists) and hands it to the rebuild's preservation option for automatic cleanup (the `session start` gate) or when the draft belongs to a different active session; an interactive Save that completes the very session `hot.md` still names (same topic and start instant, parsed timestamps compared as instants across `Z`/offset spellings) lets the rebuild clear that legacy projection. Automatic cleanup save output records `ended_at === started_at` and `duration_minutes: 0` (the consuming `session end` already recorded study time), and when it preserves a markerless owner belonging to the saved draft it resets that topic's `started_at` to null while keeping the topic so the next start begins at the current time. Callers pass `{ automaticCleanup: true }` for the gate path. A malformed non-string `topic_id` falls back to `unknown` instead of blocking Save. |
| `discard` | Permanently and safely deletes the draft file via `deleteSessionNote` (returns `false` if locked). |
| `ignore` | Leaves the draft file in place without taking action. |


---

## Topic Resolution Logic

When starting or ending a session, the system must determine the `active_topic`. The resolver follows a specific precedence [src/cli/session.ts#105-183](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L105-L183):

1. Explicit selection. `end --session <id>` acknowledges only a confirmed completion with matching filename and stored identity. It preserves drafts. For `end --topic`, exact live ID, title and normalized path precede historical identity, which precedes fuzzy matches. A prior completion plus an unconsumed checkpoint without a matching live marker is ambiguous even if legacy hot memory names the topic. End refuses with exit 2. Save the checkpoint interactively to preserve its text. Start and draft use the same live precedence, including exact path before substring, without historical lookup. A clean end cannot be acknowledged from `last_session` alone unless a different topic is active.
2. Canonical Marker: If no flag is provided, `.palee/active-session.md` names the in-progress session's topic [src/cli/session.ts#171-176](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L171-L176)
3. Hot Memory Fallback: a vault that predates the marker falls back to `hot.md`'s `active_topic`. `hot.md` is a derived view, so it never overrides a marker that names a session [src/cli/session.ts#177-182](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L177-L182)
4. None: If neither holds a usable value, nothing resolves — `start`, `draft`, and `end` each refuse with exit code `2` instead of proceeding, and a refused `start` creates no new active session and prints no success banner (#546)

### Natural Language to Code Mapping

```mermaid
flowchart LR
    subgraph subGraph1 ["Code Entities"]
        E1["resolveSessionTopic()"]
        E2[".palee/sessions/S-*.md"]
        E3["recoverDraft()"]
    end
    subgraph subGraph0 ["Natural Language Concepts"]
        T1["'Which topic are we studying?'"]
        T2["'Where is the session saved?'"]
        T3["'Clean up after crash'"]
    end
    T1 --> E1
    T2 --> E2
    T3 --> E3
```

