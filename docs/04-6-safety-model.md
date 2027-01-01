---
description: "The trust boundaries and failure limits around vault content, writes, locks, derived memory, and the one network path."
---

# Safety Model
::: details Relevant Source Files

- [src/storage/atomic-write.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/atomic-write.ts)
- [src/storage/lock.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/lock.ts)
- [src/storage/containment.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/containment.ts)
- [src/storage/source-cap.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/source-cap.ts)
- [src/storage/hot-index.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/hot-index.ts)
- [src/ai/provider.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/ai/provider.ts)
- [src/cli/update-check.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/update-check.ts)

:::

PALEE treats the vault as both the user's data and untrusted input. The
controls below are deliberately plain: containment before write, a content
fingerprint for every overwrite, a lock that names its holder, bounded reads,
and one network boundary.

## Trust boundaries

```mermaid
flowchart LR
    U["Learner / CLI input"] --> V["Vault notes<br/>(untrusted bytes)"]
    V --> C["Collector<br/>512 KiB per-note cap"]
    C --> R["Rules / loaders<br/>(no writes)"]
    R --> W["atomicWrite<br/>containment + OCC"]
    W --> L[".palee/locks<br/>bounded, named"]
    W --> D["Vault note<br/>(canonical)"]
    R --> M["hot.md / index.md<br/>(bounded derived views)"]
    A["AI provider<br/>(only socket)"] -. explicit command .-> N["Network"]
```

### Containment

Every write resolves the vault root and the destination, then asserts the
destination is inside the vault before it takes a lock. A symlink or junction
that leaves the vault is refused with `ECONTAINMENT` (exit `3`), not silently
followed. `getPaleeDir` applies the same rule to `.palee/`; a planted junction is
refused before `mkdir`. See
[ADR-0014](/adr/0014-atomic-write-durability-and-containment.md).

### Optimistic concurrency

Every overwrite carries the SHA-256 fingerprint of the bytes the caller read.
`atomicWrite` re-reads under the lock and refuses a mismatch as `ECONFLICT`
(exit `4`), leaving the target untouched. A first creation states
`expectExists: false`; a file that appeared meanwhile is a conflict, never a
silent overwrite. This is the same rule for notes, `hot.md`, `index.md`, and
session files.

### Locks

A write serializes on `.palee/locks/<sha256>.lockdir/`. The directory holds a
record naming the owner; acquisition is bounded, a non-empty directory is not
by itself a retry signal, and a crash between `mkdir` and the record is handled
by a grace window rather than an unsafe immediate reclaim. See
[ADR-0036](/adr/0036-bounded-lock-acquisition.md).

### Bounded input and derived state

- A note source is capped at **512 KiB** (`MAX_NOTE_SOURCE_BYTES`). The scanner
  checks the size before reading (`statSync`, then `readFileSync`), so a file
  that grows past the cap between those two calls can still be read whole: the
  cap is a pre-read check, not a bounded read. The scan and validation paths
  report an oversized note; `loadTopics` skips it silently, so a command that
  resolves a topic by id can answer "No topic found" instead of naming the cap.
  `palee migrate --fix` re-reads a schema-less note to rewrite it, so a file that
  grew past the cap after the scan is still migrated.
- Note/session snapshot reads used by draft recovery, the session-start gate and
  `loadSessions` go through a contained, non-following descriptor reader
  (`lstat` regular non-symlink, `O_NOFOLLOW|O_NONBLOCK`, `dev`/`ino` identity
  check, descriptor-sized bounded buffer). The automatic gate reads draft
  checkpoints up to 512 KiB (`MAX_NOTE_SOURCE_BYTES`); an explicit Save may read
  legacy draft checkpoints up to `MAX_RECOVERY_SOURCE_BYTES` (8 MiB). Candidate
  session evidence is read up to `max(MAX_NOTE_SOURCE_BYTES, draftBytes +
  RECOVERY_ENVELOPE_SLACK_BYTES)` (the draft's byte length plus 8 KiB envelope
  slack when that is larger) so a near-cap draft's over-cap completion note is
  recognized on retry. `loadSessions`/validation accepts session notes up to
  `MAX_SESSION_NOTE_BYTES = MAX_RECOVERY_SOURCE_BYTES +
  RECOVERY_ENVELOPE_SLACK_BYTES` (8 MiB + 8 KiB), covering the largest note an
  explicit Save can write, and refuses linked, special or larger entries. The
  YAML frontmatter fence is separately capped at 16 KiB (`MAX_SESSION_FRONTMATTER_BYTES`)
  before parsing, so a large Save body cannot carry a multi-megabyte parsed
  frontmatter mapping into validation; `loadSessions` records a read error for
  frontmatter past that fence cap, and recovery treats such candidates as
  uncheckable evidence. Fence detection mirrors `parseFrontmatter`: a leading BOM
  is normalized, CRLF counts both bytes, and a closing line beginning with `---`
  (including trailing whitespace or body text on that line) ends the counted
  header at the three fence bytes.
- `hot.md` is bounded to **250 words** (`MAX_HOT_WORDS`) and an 8 KiB UTF-8 byte
  ceiling (`MAX_HOT_BYTES`) for its body; it is a derived view,
  rebuilt from canonical sessions, never a second source of truth.
- `index.md` is derived and rebuildable; deleting it is a legal state.
- The CLI does not put diagnostics or history under `.palee`; that directory is
  vault-scoped user data.

### AI egress

`src/ai/provider.ts` is the only module that opens a socket, and only
`config test-connection` and the Phase-2 AI commands reach it. Non-AI commands
open no network sockets and perform no DNS lookups. The API key is read from
the config directory outside the vault and is never printed by `config show`.
The boundary is recorded in
[ADR-0027](/adr/0027-ai-provider-boundary.md).

There is one indirect network path outside the AI module: after a successful
non-AI command on an interactive terminal, the update check may ask npm for the
latest version. That check is cached for 24 hours, is skipped when output is
piped or `--json` is requested, and never runs after a failed command. It is
the `npm view` child process that opens the socket, not PALEE. Set
`PALEE_NO_UPDATE_CHECK=1` to opt out entirely.

## Related material

- [Frontmatter Parser and Atomic Writes](./04-1-frontmatter-parser-and-atomic-writes.md)
- [File Locking](./04-2-file-locking.md)
- [Session Memory Storage](./04-4-session-memory-storage.md)
- [Deep architecture: Security and Concurrency Model](https://kuldeep2822k.github.io/palee-architecture/)
