---
description: "The palee session command suite manages the real-time learning lifecycle, active focus tracking, and persistence of study session records. It maintains a short-term working memory file, a chronological session index, and durable session notes under .palee/."
---


# Session Management Command

::: details Relevant Source Files

- [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)
- [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- [src/storage/frontmatter.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/frontmatter.ts)
- [src/storage/vault-walker.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/vault-walker.ts)
- [src/types.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/types.ts)
- [test/session-cli.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/session-cli.test.ts)
- [test/cli-commands.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/cli-commands.test.ts)
- [test/cli-json-output.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/cli-json-output.test.ts)

:::

The `palee session` command suite manages the real-time learning lifecycle, active focus tracking, and persistence of study session records. It maintains a short-term "working memory" file (`.palee/hot.md`), a chronological session index (`.palee/index.md`), and durable session notes in `.palee/sessions/`.

---

## 1. Session Lifecycle & Architecture

A session represents an active period of study focused on a single PALEE topic. The lifecycle encompasses topic resolution, working memory synchronization, interim draft checkpoints, and final session confirmation.

### Topic Resolution Hierarchy

When running commands that require an active study target (`start`, `draft`, `end`), PALEE resolves the target topic with `resolveSessionTopicResolution()` [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts):

1. **Explicit topic.** Start, draft and end try exact ID, exact case-insensitive title, exact normalized vault path, then a case-insensitive ID/title substring. End checks recorded identity before substrings. Multiple matches at the decisive step exit 2. The session stores the canonical topic ID.
2. **Sentinel**: A `--topic` of `(none)` (whitespace tolerated) means "no topic" and is not looked up.
3. **Canonical Marker**: With no flag, `.palee/active-session.md` — the in-progress marker — names the session's topic. It is not re-resolved: refusing to end a session because its note was renamed or deleted since the session started would discard recorded work. `hot.md`'s `active_topic` is the fallback only for a vault that predates the marker; as a derived view it never overrides a marker that names a session.
4. **Refusal**: A `--topic` that matches no topic, or matches several, terminates with exit code `2` and lists the candidates. A `start`/`draft`/`end` with neither a flag nor an active topic terminates with exit code `2`; a refused `start` creates no new active session and prints no success banner (#546).

---

### Working Memory (`hot.md`), Index (`index.md`) & True Duration Tracking

- **`.palee/hot.md` (Working Memory)**: Automatically generated and refreshed by `rebuildHotAndIndex()` [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts). Contains metadata on the current active topic (`active_topic`), session start timestamp (`started_at`), timestamp of last update (`updated_at`), and a truncated 250-word working memory excerpt of the note body for quick context recovery.
- **`.palee/index.md` (Session Index)**: Chronological index of completed learning sessions, cross-referenced with topic IDs and formatted as Obsidian-style links.
- **True Session Duration Persistence**: When a session starts or checkpoints, its precise ISO-8601 start timestamp (`started_at`) is written to `.palee/hot.md` and interim draft checkpoints. Upon session completion, PALEE computes the exact elapsed study time in minutes and persists `started_at`, `ended_at`, and `duration_minutes` to the permanent session note.

---

### Draft Recovery Protocol

If an unexpected interruption occurs (such as terminal closure or system reboot), PALEE leaves an unconfirmed draft note (`DRAFT-S-<hex>.md`) in `.palee/sessions/` preserving the original `started_at` timestamp.

When `palee session start` is executed:
- **Non-Interactive Mode**: Before refusing, saves and retires any leftover draft that a confirmed completed session records under a **versioned** marker naming the draft's exact current fingerprint (`Draft checkpoint: <filename> [fingerprint: <sha256>]`). A marker proves consumption, not that the notes were stored, so retirement first goes through the Save path: `recoverDraft(..., 'save')` reuses the marked note only when it actually carries the draft's notes and otherwise writes a new session carrying them, then unlinks the draft under its own lock after re-checking that fingerprint. A draft that is locked, changed since the scan, or proven only by a legacy path-only marker is left in place and still refuses. Candidate session notes used as evidence are read only as contained, non-following regular files: the automatic gate reads draft checkpoints up to the normal 512 KiB source cap and candidate notes up to `max(512 KiB, draft bytes + 8 KiB envelope slack)` so a near-cap draft's completed note is still recognized, while an unusable candidate leaves the draft unresolved instead of hanging on the read. Remaining unconfirmed drafts produce the `drafts_pending` notice/warning and exit code `2`, suggesting `palee session start --interactive`.
- **Interactive Mode (`-i, --interactive`)**: never applies that leftover gate — the menu stays available for every draft, including a lock-retained `session end` checkpoint whose notes only an explicit Save can store. Prompts the user with four recovery options for each orphaned draft [src/cli/session.ts#L945-L1011](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L945-L1011):
  - `[R]esume`: Continues the previous session, retaining the draft.
  - `[S]ave`: Immediately finalizes and converts the draft into a confirmed session note (`S-*.md`), calculating true elapsed duration from its `started_at` timestamp, and unlinks the draft. The note is kept when that unlink is skipped (the draft's lock is held, or it changed during the save), so the recovery can be retried; a `session end` note that merely recorded the checkpoint is not reused, because it never held the draft's notes.
  - `[D]iscard`: Safely unlinks the orphaned draft checkpoint via `deleteSessionNote()`.
  - `[I]gnore`: Leaves the draft file untouched on disk.
- **Interactive Recovery in JSON Mode**: with `--json` (or `PALEE_JSON=1`) the recovery banner and menu are written to `stderr`, so `stdout` still carries exactly one document. `drafts_pending` is only the non-interactive arm; an interactive run that resolves its drafts then resolves its topic like any other start — it finishes with `started`, or refuses with one `{status: "error", error}` document at exit `2` when no topic resolves (#546).
- **Interactive Mode at End of Input or Skipped Retirement**: If stdin closes before every draft has been answered (a piped or scripted run, or `Ctrl+D` at the prompt), the menu ends instead of re-prompting a dead stream. Likewise, if a `discard` or `save` leaves a draft on disk because its target lock is held or because the draft's content changed before `save` could retire it (a fingerprint mismatch, which still preserves the updated draft), the draft stays unresolved, no session starts, and the run exits with code `2` naming the unresolved checkpoints and reason. With `--json`, the error envelope also carries `draft_outcomes: [{ draft, reason, session_id }]`: `reason` is `locked`, `fingerprint_mismatch` or `stdin_closed`, and `session_id` names the completed session a skipped `save` wrote or reused (`null` otherwise).

```mermaid
flowchart TD
    StartCmd["palee session start [-i]"] --> ScanDrafts["Scan .palee/sessions/ for DRAFT-S-*.md"]

    ScanDrafts --> HasDrafts{"Unconfirmed Drafts Found?"}
    HasDrafts -->|"No"| SyncHot["Verify & Sync Working Memory<br/>(.palee/hot.md)"]

    HasDrafts -->|"Yes"| InterCheck{"Interactive Mode (-i)?"}
    InterCheck -->|"No"| RetireLeftover["Save notes, then retire consumed leftovers<br/>(strict versioned marker, own lock + fingerprint)"]
    RetireLeftover -->|"drafts remain"| WarnDraft["Print Draft Warning<br/>Exit Code 2 / drafts_pending"]
    RetireLeftover -->|"none remain"| SyncHot
    InterCheck -->|"Yes"| PromptRecovery["Prompt User: [R]esume / [S]ave / [D]iscard / [I]gnore"]

    PromptRecovery --> ExecuteAction["recoverDraft() (Storage Isolation)"]
    PromptRecovery -->|"stdin closes unanswered"| WarnDraft
    ExecuteAction -->|"resolved (draft retired or kept by choice)"| SyncHot
    ExecuteAction -->|"unresolved: target locked, or draft changed during Save"| RefuseRecovery["Report unresolved draft + reason<br/>Exit Code 2"]
    WarnDraft --> Stop(("Exit"))
    RefuseRecovery --> Stop

    SyncHot --> SetStart["Record started_at in hot.md"]
    SetStart --> PrintHot["Display Active Topic &<br/>Working Memory Excerpt"]
```

---

## 2. Command Subactions

The `palee session` command accepts four distinct action arguments:

### 1. `palee session start`
Initializes the study environment:
- Scans `.palee/sessions/` for unconfirmed draft checkpoints.
- Rebuilds `hot.md` if missing or corrupted using `resetHotMemory()` and `rebuildHotAndIndex()`.
- Resolves the study topic (via `--topic`, or the active topic from `hot.md`) and exits `2` when neither names one — no success banner is printed and no session is written (#546).
- Records the current timestamp as `started_at` in `.palee/hot.md` for the resolved topic.
- Prints the active topic ID, last session timestamp, and the working memory body excerpt from `hot.md`.

```bash
# Start study session in interactive recovery mode
palee session start --interactive

# Query session start status as structured JSON
# (emits drafts_pending on unconfirmed checkpoints, otherwise status: started;
# a start with no resolvable topic emits one {status, error} document on stderr at exit 2)
palee session start --json
```

### 2. `palee session draft`
Captures an interim checkpoint during an ongoing study session without closing the session:
- Resolves the study topic against the vault (`--topic` resolved via `resolveTopicQuery`, or the active topic from `hot.md`) and exits `2` when the flag names no single topic.
- Inherits the `started_at` timestamp from active hot memory if available, or records current timestamp.
- Generates a unique draft identifier (`DRAFT-S-<random_hex>`).
- Persists a draft markdown file in `.palee/sessions/` containing `topic_id`, `started_at`, and `status: 'draft'`.

```bash
# Capture a checkpoint for the active topic
palee session draft

# Capture a checkpoint for an explicit topic
palee session draft --topic "T-20260814T120000-abcd"
```

### 3. `palee session end`
Concludes the study period, calculates actual elapsed time, and formalizes the session:
- Resolves the target topic ID against the vault (via `--topic`, the active-session marker, or `hot.md` as a pre-marker fallback) and exits `2` when the flag names no single topic, before any session note is written.
- **3-Tier Start Timestamp Recovery Algorithm**:
  - **Tier 1 (Topic Draft Checkpoints)**: Queries `getTopicDrafts(vaultPath, topicId)` for drafts matching the topic, excluding checkpoints already recorded as consumed by completed sessions (`Draft checkpoint: <filename> [fingerprint: <hash>]` — so a checkpoint refreshed at the same path with new content is treated as unconsumed, while legacy path-only markers without a fingerprint remain conservatively consumed), then sorts chronologically to recover the earliest `started_at`.
  - **Tier 2 (Active Working Memory)**: Reads `started_at` from `.palee/hot.md` if `active_topic` matches the session topic.
  - **Tier 3 (Current Instant Fallback)**: Falls back to the current instant `ended_at` if no prior timestamp exists.
- **Duration Calculation**:
  ```typescript
  const endedAt = new Date().toISOString();
  const durationMs = Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime());
  const durationMinutes = Math.round(durationMs / 60000);
  ```
- Generates a confirmed session ID (`S-YYYYMMDDTHHMMSS-<hex>.md`) and writes the permanent session note via `writeSessionNote()` containing `started_at`, `ended_at`, `duration_minutes`, and `status: 'completed'`.
- Deletes the draft checkpoints this session consumed via storage helper `deleteTopicDrafts(vaultPath, topicId, draftPaths, expectedFingerprints)` — the exact checkpoints the session note records above. Each fingerprint comes from the session's scan and is rechecked under the target lock before deletion. A draft created or refreshed after that scan survives for the session that holds it, and a draft whose target lock a live writer holds is left in place and reported with `⚠` rather than counted as deleted.
- Executes `rebuildHotAndIndex()` to refresh `hot.md` and `index.md`.
- A retried `session end` whose completion note already exists acknowledges it instead of minting a second note: the ended topic is cleared from `hot.md`, and the marker is removed only if it still names that session (the clear is a compare-and-delete under the marker lock). The checkpoints the note names that still exist are left in place and reported with a `⚠`: the note records their markers, not their notes, so they remain the learner's copy for Save recovery. The completion note itself is write-once: a second writer at the same session ID conflicts and takes the acknowledgement path instead of replacing the committed note.
- If marker cleanup is deferred, retry with the completion ID. Find it in `palee session list` or the original note under `.palee/sessions/`. Omit the filename extension.

#### Recover a recorded end

```bash
palee session end --session S-20260814T120000-1234abcd --json
```

This returns `already_recorded` for that ID, preserves checkpoints and leaves any replacement session active. It works after Save changes `last_session` or the topic note disappears. Use it only with `end`, without `--topic` or `--interactive`. An invalid or missing completion exits 2.

A topic identifies a subject that may have several completions. For `end --topic`, an exact live ID, title or vault path takes precedence over recorded history. A retained revision can identify an older completion. The `last_session` link alone authorizes acknowledgement only while a different topic is active. After a clean end, repeating the topic exits 2. A matching markerless legacy topic remains live. Incomplete history reads stop a fuzzy lookup. Use the session ID when the original completion matters, especially after Save.

When the topic has a prior completion and an unsaved checkpoint but no matching live marker, topic-based end refuses with exit 2. This includes a fresh draft after an earlier clean end. Start a session before drafting again to establish a new live marker. Run `palee session start --interactive` to Save the text or deliberately Discard it. Ordinary end records checkpoint references only. Save first if you need the text.

```bash
# Finalize the current study session
palee session end --topic "T-20260814T120000-abcd"
```

### 4. `palee session list`
Displays session history and pending drafts:
- Lists the most recent 10 confirmed sessions in chronological order.
- Lists all active draft checkpoints awaiting resolution.
- Supports `--json` for machine-readable integrations.

```bash
# List sessions in terminal
palee session list

# Output structured session JSON
palee session list --json
```

---

## 3. Options Reference for `palee session`

The following table lists all supported arguments and options for `palee session` [src/types.ts#464-474](https://github.com/Kuldeep2822k/cli/blob/main/src/types.ts#L464-L474):

| Parameter / Flag | Type | Default | Description | Example |
| :--- | :--- | :--- | :--- | :--- |
| `<action>` | `string` | **Required** | Session action to perform: `start`, `draft`, `end`, or `list`. | `palee session start` |
| `-i, --interactive` | `boolean` | `false` | Enable interactive prompt mode for draft recovery during `palee session start`. | `palee session start -i` |
| `--topic <query>` | `string` | `undefined` | Target topic, resolved like `review`'s argument: an exact ID, an exact title, the exact vault path, then an ID/title substring; `(none)` selects no topic. Overrides the `active_topic` defined in `.palee/hot.md`. For `end`, recorded identity is checked before substrings. | `palee session end --topic "T-01"` |
| `--session <id>` | `string` | `undefined` | Acknowledge one completed session. End only, incompatible with `--topic` and `--interactive`. | `palee session end --session S-20260814T120000-1234abcd` |
| `--json` | `boolean` | `false` | Output results as structured JSON. Every action answers exactly one document on stdout — `start` → `status: "started"`, `draft` → `"drafted"`, `end` → `"recorded"` or `"already_recorded"`, `list` → `{confirmed, drafts, total_confirmed, total_drafts}`, and unconfirmed checkpoints on `start` → `"drafts_pending"` — while refusals put `{status: "error", error}` on `stderr` at exit `2`. Per-line notices and warnings are fields inside the document (`consumed_drafts`, `warnings`), never prose above it, so `2>&1` stays parseable. | `palee session start --json` |

---

## 4. Physical Storage Layout & Boundary Isolation

All session metadata is isolated within the `.palee/` directory at the vault root. CLI command handlers interact with this storage strictly via dedicated storage helpers (`src/storage/index.ts`), with **zero direct `fs.unlinkSync` or `fs.mkdirSync` calls** in CLI handlers:

```text
<vaultPath>/
├── .palee/
│   ├── active-session.md          # Canonical in-progress session
│   ├── hot.md                     # Active working memory, topic context & started_at
│   ├── index.md                   # Chronological session index
│   └── sessions/
│       ├── S-20260814T120000-abcd1234.md       # Confirmed session record (with duration_minutes)
│       ├── S-20260814T153000-efgh5678.md       # Confirmed session record (with duration_minutes)
│       └── DRAFT-S-98765432.md             # Unconfirmed draft checkpoint (with started_at)
└── Topics/
    └── Topic-Note.md
```

### File Naming & Schema Specifications

| File Type | Path Pattern | Frontmatter Key Fields |
| :--- | :--- | :--- |
| **Working Memory** | `.palee/hot.md` | `palee_schema: 1`, `memory_id: "H-active"`, `active_topic: string \| null`, `started_at: string \| null`, `last_session: string \| null`, `updated_at: string` |
| **Confirmed Session** | `.palee/sessions/S-<TIMESTAMP>-<HEX>.md` | `palee_schema: 1`, `session_id: string`, `topic_id: string`, `started_at: string`, `ended_at: string`, `duration_minutes: number`, `status: "completed"` |
| **Draft Checkpoint** | `.palee/sessions/DRAFT-S-<HEX>.md` | `palee_schema: 1`, `session_id: string`, `topic_id: string`, `started_at: string`, `ended_at: null`, `status: "draft"` |

---

## 5. Exit Codes for Session Management

| Exit | Behavior |
| :---: | :--- |
| 0 | Session action (`start`, `draft`, `end`, `list`) completed successfully. A draft that `session end` kept because its lock is held, it changed after the scan, it could not be verified, or it no longer names the topic is **not** a failure: it is reported with its own `⚠` line (a `warnings[]` entry under `--json`) and the run stays `0`. |
| 1 | A recorded end had draft cleanup failures, including a containment error while reading a consumed checkpoint. The session note is already committed, so a successful derived rebuild still reports `status: "recorded"`; the exit marks the cleanup, not the recording. Also set when acknowledgement cannot list its checkpoints for a non-containment reason. A busy `.palee/active-session.md` lock defers marker removal with a warning and keeps exit 0. |
| 2 | Invalid or missing `--session` target, incompatible options, ambiguous unsaved checkpoints, vault path not configured, a `--topic` that resolves to no topic or to several (every candidate is listed), missing `--topic` for `start`/`draft`/`end` when no active topic exists (a refused `start` creates no new active session and prints no banner, so a following `end` still reports no active session — #546), unconfirmed drafts blocking non-interactive `session start`, an interactive recovery that could not retire a draft (its target lock is held by another process, or the draft changed during Save), or unknown action specified. |
| 3 | Vault containment refusal, including a linked session or checkpoint outside the vault. Exact acknowledgement (`end --session`) refuses here. Ordinary end can discover the same linked checkpoint only during cleanup, after its note is committed; that is the exit-1 partial failure above, not a refusal. |
| 4 | Session coordination lock conflict or per-file lock or fingerprint conflict. |
| 5 | Unexpected runtime or I/O failure. |
