---
description: "Five vault commands still emit only prose: review, assess, adopt (with --undo), migrate and roadmap. This ADR decides the machine document each one emits, why JSON mode may never prompt, and that no exit code moves to get it."
---

# ADR-0040: A Machine Surface for the Five Vault Commands

## Status

Accepted (2026-12-09)

Implementation status: **not implemented** — see [Not Implemented](#not-implemented).

## Not Implemented

This decision is the contract to build, not a description of current behaviour. As of 2026-12-10 none of its new surface is in force:

- `bin/palee.ts` declares `--json` on `config`, `next`, `plan`, `progress`, `validate`, `session` and `dashboard` only. `review`, `assess`, `adopt` (including `--undo`), `migrate` and `roadmap` declare no flag, so `PALEE_JSON` cannot switch them either.
- The five handlers still call `resolveVaultTarget(config, { json: false })` — `src/cli/review.ts`, `assess.ts`, `adopt.ts`, `migrate.ts` and `roadmap.ts` — the spelling this record replaces.
- `ReviewOptions`, `AssessOptions`, `AdoptOptions`, `MigrateOptions` and `RoadmapOptions` in `src/types.ts` carry no `json?: boolean`, and no document type or payload builder exists for them.
- No conformance test asserts the shapes this record specifies, and `README.md` still lists the five commands as human-only, which is accurate for the current code.

This section is dated history and stays in place. When the flag, the document and its conformance
test land in the same change, record that in an amendment; until then, the documents specified in
this record are a target, not a description of current output.

## Context

`--json` is declared on seven commands: the six reading commands (`next`, `plan`, `progress`,
`validate`, `session`, `dashboard`) and `config`. Five vault commands declare nothing: `review`,
`assess`, `adopt` (and its `--undo` mode), `migrate` and `roadmap`. Their handlers hand-roll
`console.error('Error: …')` and exit through `exitCodeFor`; a script that runs `palee adopt --all`
learns how many notes were adopted only by counting `  + <path>` lines in prose, and a CI that runs
`palee migrate --fix` cannot tell which notes it failed on without matching English.

The `json: false` each of them passes to `resolveVaultTarget` is the load-bearing part of that
state. It is not an oversight: `src/cli/vault-echo.ts` says why — an explicit `false` beats
`PALEE_JSON`, so a global env setting cannot turn one of these commands' vault refusal into a JSON
error line printed above prose results. Adding a document makes that `false` wrong, which is why
this is a contract decision and not an implementer's choice: `AGENTS.md` routes "a command, a flag,
an option type, an exit code, a JSON shape" through ADR-0024, and a shape decided in five handlers
would be five different contracts.

Two commands are deliberately outside this decision. `palee update` keeps no `--json`, because
during a real install npm owns stdout and a machine document there would be a promise the install
path cannot keep (ADR-0033). `config test-connection` is not in scope either: this ADR neither
widens nor narrows the `config` surface. The six reading commands' existing documents are not
touched, and neither is any human report — this decision adds a branch beside the prose, it does
not reword the prose.

## Decision

### One document, one line, one envelope

In JSON mode a command writes exactly one `JSON.stringify(document)` line to stdout and no other
stdout line. The document is compact, never pretty-printed: a caller pipes it into `jq`, and
indentation is bytes nobody reads.

Every document starts with the same two facts, in the shape `session` already uses
(`src/cli/session.ts` calls `resolveVaultTarget(config, { json: jsonMode })` and then spreads
`...vaultTargetFields(target)`):

```
{ status: <token>, vault_path: <absolute>, config_path: <absolute>, … }
```

`status` is a state token, not a boolean: `session`'s `status: 'drafts_pending'` is the precedent.
The `vault_path` and `config_path` fields are not decoration — in JSON mode the two `• Vault:` /
`• Config:` echo lines are suppressed, and #311's question ("which vault did this run touch?") is
the one a scripted run is most likely to get wrong. The echo stays a human-path concern:
`echo`/`willWrite` continue to gate the printed line only, and the document carries both fields
whether or not the human path would have echoed.

All other keys are snake_case. `JSON.stringify` key order is not part of the contract, and a
conformance test compares parsed values rather than serialized strings.

Values come from the data model, not from the report formatter:

- `topic_id` is the topic's `palee_id`. The document key is `topic_id`, the spelling `validate`'s
  repair rows and `session`'s documents already emit — the same documents whose envelope this ADR
  copies; `palee_id` stays the on-disk frontmatter key. `next` and `plan` call the same value `id`
  in their list rows; their documents are not changed here, so a caller reading both maps the two
  spellings once. `topic_id` is chosen over `id` because these documents also carry a `path` and a
  `title` from untrusted note text, and "id of what" should not have to be inferred.
- `path` is the vault-relative path, `/`-separated, as `relativeVaultPath` produces it. An
  implementer who hands the document an absolute path that `atomicWrite` accepted has broken the
  field on Windows only, which is the kind of defect no reviewer sees on Linux CI.
- `last_reviewed_at` is the stored calendar day (`YYYY-MM-DD`), not an ISO instant;
  `progress --json`'s single-topic document already emits it this way. `due_at` and `previous_due_at`
  use the shared boundary form from `src/cli/json-contract.ts` — an ISO 8601 timestamp or `null`,
  with both stored spellings accepted on read — exactly as `next`/`plan`/`dashboard` already do.
  The note keeps the calendar day INV-20's local-day arithmetic produced; `dueAtIso` re-expresses
  only the boundary due-date fields.
- A number the engine computed is emitted as the engine's number. Nothing in a formatter
  recomputes mastery, ease factor, intervals or unlock counts (`INV-12`…`INV-21`, `INV-24`,
  `INV-26`).

### JSON mode is `isJsonOutput(options)`, and `PALEE_JSON` now applies

These five stop being human-only. They read `isJsonOutput(options)` on exactly the terms the six
reading commands do — `--json` when declared, otherwise `PALEE_JSON=1`/`true`, no argument sniffs
and no `process.argv` re-derivation (ADR-0024).

The consequence for the vault refusal is the reason this needs saying twice: each handler must call

```typescript
const jsonMode = isJsonOutput(options);
const target = resolveVaultTarget(config, { json: jsonMode });
```

Never `{ json: false }` — that spelling was correct only while the command had no document, and
after this decision it would print a human `Error:` line into a run that is otherwise JSON. Never
an unconditional `true` either: with neither the flag nor `PALEE_JSON`, the refusal must stay the
text a learner reads.

Declaring `--json` in `bin/palee.ts` also flips `actionDeclaresJson` for these commands, so the
top-level fatal handler starts emitting the shared error envelope with its `code` for them. That is
the intended consequence, and it is why the flag declaration must not land in a release without the
document: until the handler writes one, a `--json` run would get machine-readable stderr and prose
stdout. Intermediate build rows may reach the new branch through `PALEE_JSON=1` alone; the surface
is complete only when the flag is declared and the document is written in the same change.

### Exit codes do not move

`exitCodeFor(e)` stays the only classifier, every in-band code stays where it is, and adding a
machine surface changes none of them. No exit code moves without its own ADR. The set each command
can return today, unchanged:

- `review`: 0, 2 (usage, unresolved or ambiguous topic), 4 (OCC), 5 (unexpected, including a note
  whose stored SM-2 state is invalid — that is what makes the `validate --fix` hint worth printing).
- `assess`: 0, 2, 4, 5.
- `adopt` / `adopt --undo`: 0, 2, 3 (an auto-chain plan that would close a cycle), 4, 5.
- `migrate`: 0, 2, 3, 4, 5.
- `roadmap`: 0, 1 (partial import), 2, 3, 4, 5.

Exit 1 is a partial outcome and `roadmap` is the only one of the five that has one. `review` and
`assess` write exactly one note — it landed or it did not, and a failed write is a 4 or a 5, never
a 1. `adopt` and `adopt --undo` are all-or-rollback: a batch either lands whole or starts an unwind,
so a successful batch in which some notes landed does not exist. The unwind is OCC-verified per note
(ADR-0022), and an error document reports which notes it could not restore rather than claiming a
partial success. `migrate` files every unfinished outcome under 3, 4 or 5, because each one
instructs the caller to do something different and none of them is "part of it worked". For `roadmap`
the partial outcome is carried by `status: "partial"` together with `failed[]` and `conflict_count`.

A document and a non-zero exit may coexist, but only where the document *is* the report — the
`validate --json` precedent, which prints its report and then exits 3. Among these five that is
`roadmap`'s partial import (1 or 4: a report of what landed) and `migrate`'s completed-but-incomplete
run (3, 4 or 5 after its report was printed: a description of what the vault now is). Every other
non-zero path aborts before the report stage and writes the shared error envelope to stderr instead,
through `emitError(e, options)`: `{ "status": "error", "error": "<message>" }` in JSON mode, and
`Error: <message>` when JSON mode is off. In JSON mode that is one line and one shape.

The `review` hint (`Run "palee validate --fix" to repair it`) is prose about a retry, not a field:
in JSON mode it is not printed at all. A consumer branches on the `error` string; it does not need
a second line that would make stderr unparseable as one document.

### A JSON-mode run never prompts

`adopt`, `adopt --undo` and `roadmap` confirm interactively. A JSON run refuses instead of
prompting, at exit 2, naming the flag that skips the prompt (`--yes`), which is exactly the rule
ADR-0027 set for `config set-base-url`: a non-interactive or `--json` run refuses with exit 2 and
takes the explicit opt-in. This is not a new policy, it is the existing one applied to three more
commands, and all three already implement the non-TTY refusal this reuses — the JSON check simply
selects it one environment sooner.

The reason is not taste. A prompt in JSON mode writes a question to stdout or reads an answer from
a stdin nobody is watching, and either one destroys the "one document on stdout" property the whole
surface exists for.

### `review`

```json
{ "status": "recorded", "vault_path": "…", "config_path": "…",
  "topic_id": "T-git-rebase", "title": "…", "path": "notes/git/rebase.md",
  "quality": 4,
  "ease_factor": 2.5, "interval_days": 6, "repetition": 2, "lapses": 0,
  "last_reviewed_at": "2026-12-09",
  "due_at": "2026-12-15T00:00:00.000Z",
  "early": true, "previous_due_at": "2026-12-12T00:00:00.000Z" }
```

Every value is read from what the command wrote: `newState` for the four SM-2 fields,
`updates.last_reviewed_at` for the review day, `dueAtIso` over `updates.due_at` and `currentDueAt`
for the two boundary timestamps, and `early` as `buildReviewUpdate` returned it. `previous_due_at`
is `null` when the note carried no due date.

`early: true` also exits 0: an early review is recorded and the warning is a notice, never a
verdict (#301). `--force` silences the notice and changes nothing in the document — a script must
see the same `early` either way.

No pillar or mastery key appears. `review` writes the pillar scores it read back byte-identically
and recomputes `topic_mastery` from them; neither is a review outcome, and echoing them here would
invite a consumer to read a mastery change into a command that does not make one (`INV-12`…`INV-19`).

### `assess`

```json
{ "status": "recorded", "vault_path": "…", "config_path": "…",
  "topic_id": "T-git-rebase", "title": "…", "path": "notes/git/rebase.md",
  "scores": { "conceptual": 0.8, "practical": 0.7, "debug": 0.6, "feynman": 0.9 },
  "previous_mastery": 0.72, "mastery": 0.78, "topic_mastery": 0.78,
  "unlocked": ["T-git-bisect"], "newly_blocked": [] }
```

`status` is `"preview"` for `--dry-run`, which exits 0 and writes nothing. `scores` is the full set
after merging the stored values, all four pillars present, which the caller then does not have to
reconstruct from the note. Which pillars the caller passed on the command line is the caller's own
input and is not repeated as a result. `previous_mastery` and `mastery` are the two numbers the
human report prints, from `buildAssessmentUpdate`, not recomputed here (`INV-21`). `mastery` is the
canonical topic-level field; `topic_mastery` is the deprecated alias `masteryFields` emits alongside
it (`src/cli/json-contract.ts`), and both carry the same value.

`unlocked` and `newly_blocked` are topic ids the graph pass reported (`INV-24`, `INV-26`); the
document lists them all, where the human report names three and counts the rest. `--force` changes
nothing but the notice, so a script sees the same `newly_blocked` with or without it.

### `adopt` and `adopt --undo`

```json
{ "status": "adopted", "mode": "adopt", "vault_path": "…", "config_path": "…",
  "scanned": 41,
  "adopted": [ { "path": "notes/git/rebase.md", "topic_id": "T-git-rebase" } ],
  "skipped": [ { "path": "notes/README.md", "reason": "hygiene" } ],
  "chain_edges": 12 }
```

```json
{ "status": "un_adopted", "mode": "undo", "vault_path": "…", "config_path": "…",
  "scanned": 41,
  "removed": [ { "path": "notes/git/rebase.md", "topic_id": "T-git-rebase" } ],
  "skipped": [ { "path": "notes/README.md", "reason": "not_adopted" } ] }
```

`mode` exists because `--undo` is one command that does two opposite things; a document that did not
say which was happening would be unreadable (`adopt --undo` is a mode, not a command, per ADR-0022).
`status` is `"preview"` for `--dry-run`, in which case `adopted`/`removed` describe what would have
been written and the exit code is still 0.

`reason` is a fixed token, never a sentence: `already_adopted` / `not_adopted` (which mode is
happening), `pattern`, `tag`, `frontmatter`, `unterminated`, `oversized`, `invalid_id`, `hygiene`,
`orphan_keys`. The list is closed; `hygiene` is an adopt token, `orphan_keys` an undo token, and the
rest apply to both. It covers every bucket the human batch report prints, because the point of the
document is that no note the run declined goes unaccounted — the same standard `INV-46` sets for the
auto-chain report. A new skip bucket adds its token in the same change that adds the bucket; adding
a bucket with no token is how a document silently starts lying about coverage.

`chain_edges` is `null` when `--auto-chain` was not passed. A `preview` document reports the edges
the plan would write; a committed document counts only the edges actually written — a note dropped
for crossing the read cap never carried its edges (`INV-46`, `INV-47`). A scan with no order signal
is not a skip: every note in scope is still adopted and `chain_edges` is `0`, which is the machine
form of the honest-refusal line.

There is no `partial` status and no `failed` list in a success document, because the batch has no
"some of it landed" outcome: a run either writes every note or starts an unwind and emits no
success document. A batch whose notes changed under the run aborts at exit 4 before the write loop,
and a write that fails rolls the journal back and exits through `exitCodeFor`. Both paths write the
shared error envelope to stderr instead — `{ "status": "error", "error": "…" }` — which is truthful:
a document promising `adopted` entries for bytes that were rolled back would be worse than the prose
it replaces.

The unwind is OCC-verified per note (ADR-0022) but does not stop at the first refusal, so a restore
can itself fail. When the unwind has a journal, the error envelope for both `adopt` and
`adopt --undo` carries its outcome as data:
`rollback: { attempted, restored, unrestored: [ { path, error } ] }`. `attempted` is the journal
size, `restored` the number of notes put back, and each `unrestored` row names the vault-relative
`path` and the restore's `error`. `unrestored: []` means the unwind completed; a non-empty list
names every note whose restore did not complete. Another writer may have moved, rewritten or removed
such a note before the restore was refused, so its current contents are unknown: the path needs
reconciliation, not an assumption about what it holds. The machine surface adds no new exit code:
`adopt` keeps the code of the failure that started the unwind, and `adopt --undo` reports 4 when a
restore is refused by a collision (ADR-0022).

### `migrate`

```json
{ "status": "migrated", "vault_path": "…", "config_path": "…",
  "relabel": { "relabelled": 4, "skipped_stale": 0, "skipped_vanished": 1,
               "locked": 0, "failed": 0, "unresolved": 0, "declined": 0,
               "candidates": [] },
  "schema": { "v1": 12, "migrated": 3, "missing": [], "unrecognized": [],
              "conflicts": [], "write_failures": [], "unreadable": [], "vanished": [] } }
```

`status` is `"migrated"`, `"up_to_date"`, `"preview"` or `"incomplete"`. `relabel` is always
present, because the label audit runs on every `migrate` — the flag decides whether the pass
*writes*, not whether it reports. `unresolved` (a `numbered` edge naming an id the vault no longer
holds) and `declined` (an edge the numbered plan does not produce) are the audit's own populations,
printed by the human path on every run; the write counters stay `0` unless `--relabel-ties` ran the
pass, and `locked`/`failed` are the two ways that write pass can leave a note still gated.
`candidates` is the preview's plan: on `migrate --relabel-ties --dry-run` it lists each note the
pass would rewrite as `{ path, predecessor }`, with `relabelled` still `0`; on any other run it is
empty. The array is the relabel pass's own plan, not `schema`'s path lists.

`schema.migrated` is notes this run wrote; `v1` is the post-run total. The remaining four keys are
the human report's headings as complete path lists rather than counts with a sample, so no note the
report names is missing from the document.

`"incomplete"` is the status for a run that reached its report with a non-zero code: an OCC/lock
conflict (4), a refused write or an unreadable note (5), or an unrecognized schema this phase cannot
repair (3). The document is emitted because the human report is emitted, and the exit code carries
the verdict. This is deliberately the same shape as `validate --json`: the report describes what the
vault now is, and a caller that reads it as "the migration succeeded" without checking the exit code
has misread the contract, not been misled by it.

### `roadmap`

```json
{ "status": "imported", "vault_path": "…", "config_path": "…",
  "topics": 12, "created": 9, "updated": 3,
  "failed": [], "conflict_count": 0,
  "chain_edges": 8,
  "dangling_edges": [] }
```

`status` is `"imported"`, `"partial"` or `"preview"`. This is the one command with a partial
outcome, and it is the existing one: `failed` topics exit 1, or exit 4 when any of those failures was
a lock/OCC conflict, because "re-run to retry" is not the same instruction as "fix the roadmap". The
document carries `failed` as `{ id, path, error }` rows and `conflict_count`, so the per-topic
reasons the human path prints to stderr are fields here instead of prose. Exit 3 (validation refused)
writes nothing and emits the shared error envelope, `{ "status": "error", "error": … }`, only,
because there is no report to make: `INV-32` says a roadmap is validated before any vault mutation,
and a refused roadmap changed nothing to describe.

`chain_edges` is `null` unless `--auto-chain`, and `dangling_edges` lists `{ from, to }` rows the
import already computes — `INV-47`'s synthesized edges and the dangling-edge warning, as data.

### Where this lives

The document types belong in `src/types.ts`, beside the option types they ship with: they are the
contract the flag promises, and `src/index.ts` already re-exports that module. Building the payload
belongs in the handler that owns the command, in `src/cli/`. No new file appears under
`src/engine/`, `src/storage/` or `src/application/`: the application layer returns data and never
formats it (ADR-0025), and a storage function that knew about `--json` would be the layer violation
this project exists to avoid. A payload builder that outgrows its handler becomes a
`src/cli/<command>-json.ts` module, still in the display layer — not something the engine imports.

The five option types gain `json?: boolean` in `src/types.ts`, and nothing else about them changes.
That one field is the entire flag surface; no command gains a `--format`, a `--quiet` or a
`--no-color`.

## Consequences

### Positive

- A script can learn what a mutating command did from one document and one exit code, without
  matching English. `palee adopt --all --yes --json | jq '.adopted[].topic_id'` becomes the way to
  hand a batch of freshly adopted ids to the next step.
- The five commands stop being a second, quieter error contract. Their refusals now reach a
  consumer in the same `{ "status": "error", "error": … }` envelope and the same exit codes as every
  command that already declared `--json`, which is what ADR-0024 asked for in the first place.
- `vault_path` and `config_path` are in every document, so the #311 mistake is impossible for a
  scripted run — the one place it is easiest to make, because there is no human reading a header.
- The `reason` and `status` vocabularies are closed token sets, so a test can assert them and a
  caller can branch on them without string matching.

### Negative / Tradeoffs

- **Five new shapes to keep true.** Each is pinned by a conformance test in the row that adds it;
  the risk this ADR accepts is that a handler later grows a field the test does not describe, which
  is the ordinary cost of a documented surface and the reason the tokens are closed.
- **`--json` makes `PALEE_JSON` bite on these five.** A user who exports `PALEE_JSON=1` globally
  now gets documents where they used to get prose. That is the intended reading of the env var —
  it is the same contract the six reading commands already have — but it is a behaviour change for
  anyone relying on the old asymmetry, and it belongs in the PR description rather than in a
  changelog line nobody reads.
- **A JSON-mode batch refuses instead of asking.** A script that used to be able to answer a prompt
  now must pass `--yes`. The alternative — reading an answer from a stdin nobody watches — is worse
  in every failure mode.
- **The document carries vault-derived text.** `title` and `path` are untrusted note content, and
  JSON carries the stored value rather than the terminal-sanitised one; `JSON.stringify` is what
  keeps a C0 escape from being terminal-active, which is the same reasoning `display-safety.ts`
  already records. A consumer that renders these values into a terminal must sanitise them the way
  the CLI does. `INV-30` holds unchanged and needs no wording for the new commands: it is
  command-agnostic and the sink that enforces it is the JSON emitter itself.

### What this ADR does not do

It does not declare the flag in `bin/palee.ts`, make the README claim true, or write a test; those
are the implementation rows for this track, and this record is the gate they build to. It does not
touch the six reading commands' documents, `palee update`'s human-only surface, or any exit code.

It also does not repair the stale cross-reference it declines to repeat. ADR-0033 records that
`config test-connection` "deliberately has no machine surface either (ADR-0027)"; the command emits
a document today (`src/cli/config.ts`, the `test-connection` action's `--json` branch), because
`palee config` declares the flag for every action. An accepted ADR's text is not rewritten, so
correcting that sentence needs its own record; this ADR states the drift here rather than carrying
a claim forward that the code contradicts.

## Alternatives Considered

1. **Leave the five human-only and document that as the intended state.**
   - *Why Rejected*: it is the current state, and it is what the milestone exists to change. The
     cost is concrete — a script cannot learn which notes a batch adopted — and error-only was the
     weaker half of the alternative: it would still leave every success unreadable while promising
     machine-readable failures, so a caller would get JSON exactly when things went wrong, which is
     the half it can already infer from the exit code.
2. **A shared `--format=json|text` flag instead of `--json`.**
   - *Why Rejected*: six commands already promise `--json` and `PALEE_JSON`; a second spelling for
     the same switch makes every document, test and doc example ambiguous, and there is no third
     format to select.
3. **Emit a document from every command including `update`, for uniformity.**
   - *Why Rejected*: during a real install npm owns stdout and the install is interactive by design;
     a document there is a promise PALEE cannot keep. ADR-0033 decided this and is not overridden
     here.
4. **Keep `json: false` on the vault refusal and emit the document only on success.**
   - *Why Rejected*: it splits one run's output across two formats — a JSON document on stdout and
     a human `Error:` line on stderr — and the refusal is exactly the case a script most needs to
     parse. `isJsonOutput` is one answer for the whole run or it is not a contract.
5. **Recompute the reported mastery, interval or unlock set in the formatter so the document is
   self-contained.**
   - *Why Rejected*: every one of those numbers has one owner (`src/engine/`), pinned by `INV-17`,
     `INV-21` and `INV-26`. A formatter that recomputes is a second implementation that will agree
     with the first until the day it does not, and the document would then disagree with the vault
     while both look correct.
6. **Free-form `reason` strings, copied from the human report.**
   - *Why Rejected*: it makes the document unparseable in exactly the way the prose was, and every
     wording edit would become a breaking change for a caller or a test. A closed token set can be
     enumerated and asserted.
7. **Mirror `validate` everywhere: emit the document on every non-zero exit.**
   - *Why Rejected*: for `review`, `assess`, `adopt` and `adopt --undo` those exits mean nothing was
     written — there is no state to report, and a document would have to invent fields to say so.
     `roadmap` and `migrate` do have reports at a non-zero exit and emit them, per the decision
     above.
