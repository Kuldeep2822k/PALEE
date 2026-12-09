---
description: "`review` and `assess` resolved a note in one pass and then re-read the whole vault for its body. This records the single-note read that replaced it, the identity guard bound to it, and the three residuals that guard deliberately leaves open."
---


# ADR-0040: The Single-Note Selected Read and Its Identity Guard

## Status

Accepted (2026-12-09)

## Context

`palee review <topic> <0..5>` and `palee assess <topic> --conceptual …` need one note's body. Until now they obtained it by loading the vault: `loadTopics` walked every note, read every body, and hashed every fingerprint, so the cost of recording a score on one topic grew with the size of the vault rather than with the size of the note. The metadata-only pass added in ADR-0018 bounded the *scan*, but the write path still went back to the full load to get the body it was about to modify.

Reading one note is a different problem from scanning many, in two ways that a naive substitution gets wrong.

**The scan's protection does not travel.** `walkVault` excludes symlinks and linked directories (ADR-0018, `INV-10`), so a full scan never opens an escaping path. A targeted read does not walk: `loadTopics(vault, { files: [...] })` opens exactly the paths it is handed. A note replaced by a link between the two passes would therefore be read — and, for `review`, *rewritten* — wherever that link points, outside the vault included. On `assess --dry-run` the outside file's stored assessment values would simply be printed. Nothing about the walker covers this, because nothing about the walker is consulted.

**The two passes can disagree.** Pass one resolves the note from its frontmatter head; pass two reads the body. Between them sits the caller's own work. A note that vanished, grew past `MAX_NOTE_SOURCE_BYTES`, lost its `palee_id`, or was replaced by a different note in that window is a real state, and the command must not record against a file it no longer means.

The head commit of that change also carried a guard input that no shipped command could reach: `TopicMetadata.resolvedPath`, recorded only when a caller passed an explicit file list, and `loadSelectedTopic`'s third parameter, compared against it. `walkVault` refuses linked directories, so a walked pass never produces an alias spelling, so the field was never populated for any command, so the branch that read it never ran. It was a public field on the type that flows into the application layer and out through the package barrel, with no consumer — an undocumented contract in ADR-0031's sense.

## Decision

### One guarded read, bound to the note a command selected

`loadSelectedTopic(vaultPath, filePath)` is the single-note read. `review` and `assess` call it with the path their metadata pass resolved, and no other command does. The full scans stay unguarded deliberately: a `realpathSync` per note is precisely the cost the metadata path exists to remove, and the walker already declines escaping links before a scan ever names a path. The guard is bound to the one read a command actually performs, which is where the exposure is.

It canonicalises the path with the same `assertContainedInVault` the write path uses — the one containment predicate in the repository, not a second one that could disagree with it — and refuses before opening anything.

### The read is bound to the certified file, not to its name

Certifying a path and then reading that path are two different lookups, and between them the name can be made to mean something else. So after the assertion and the relative-path comparison the function binds the read to the inode it just certified:

1. `fs.lstatSync(contained)` — deliberately `lstat`, not `stat`, so an entry replaced by a symlink is seen as a symlink rather than resolved into the check meant to reject it.
2. `isReadableNoteSource(st)` is re-applied here. It has to be: the bytes are handed to `loadTopics` as a snapshot, and the snapshot route never reaches the loader's own stat gate, so without this the non-regular and over-cap declines documented in ADR-0018 would be bypassed on exactly this path. A non-regular entry (a symlink included), a directory, a socket, a device, or an over-cap document is refused.
3. `fs.openSync(contained, 'r')`, then `fs.fstatSync(fd)`, and the descriptor's `dev`/`ino` are compared with the `lstat`ed identity. A mismatch is a substitution between the `lstat` and the open, and is refused.
4. The bytes come from the descriptor (`fs.readFileSync(fd, 'utf8')`), with `closeSync` in a `finally`. No path resolution happens at read time, so there is nothing left for a swap to redirect.
5. They are passed back as `loadTopics(vaultPath, { files: [filePath], contents: new Map([[filePath, text]]) })`, keyed and listed under **the caller's spelling**, so `TopicMetadata.filePath` — and with it `replaceAssessedNode` and `atomicWrite` — observe no change from before the binding.

Every failure in that block is the same fact, so all of them classify as `ECONFLICT` (exit 4) with the message `<path> could not be read from the certified path after selection`. None of them is an `ECONTAINMENT` or a security accusation: a replacement after selection is a redirect, and the refusal names no cause beyond the OS errno, consistent with the sentinel rule below. One case is not a refusal at all — a certified path that no longer exists (`ENOENT`/`ENOTDIR`) keeps returning `undefined`, because absence yields no bytes to bind to and the callers' "could not be re-read after selection" route is built on that sentinel.

**`O_NOFOLLOW` is not used, and could not be.** `fs.constants.O_NOFOLLOW` is undefined on win32, which is the platform most users run; the flag is not a portable primitive here, and it is not needed — the `realpathSync` canonicalisation plus the descriptor binding above are what close the link case.

**The `ino === 0` fallback is a named limitation, not a silent pass.** FAT and some network volumes report `ino === 0` as a placeholder rather than an identity, and every file on them reports the same `0`, so the comparison there would either refuse every note or discriminate nothing. When either stat carries `ino === 0` the identity check is skipped, the read still comes from the descriptor at the certified path, and the `lstat`-to-open window is simply **unbound on such a volume**. Pretending the comparison had run would be worse than the narrower guarantee.

### A resolution failure is classified by whether a retry can change the answer

`assertContainedInVault` fails closed: it vouches for an ancestry it can canonicalise and rethrows anything outside `ENOENT`/`ENOTDIR`. Every rethrow landed in one bucket, stamped `ECONFLICT` → exit 4. ADR-0024 defines 4 as "retryable — re-read and re-run" and 3 as a vault-integrity condition "no retry makes safe", so a permanent symlink cycle, an unreadable ancestry, and a name the path layer cannot express all told a script to loop forever on a state that will not change.

The catch now routes by the error's `code`:

| errno out of canonicalisation | code | exit | why |
|---|---|---|---|
| `ECONTAINMENT` (resolves outside the vault) | passthrough | 3 | the security answer, unchanged |
| `EPERM` | `ECONFLICT` | 4 | another writer's rename in flight; re-reading is the right advice |
| `ELOOP`, `EACCES`, `ENAMETOOLONG`, unrecognised | `ECONTAINMENT` | 3 | no retry clears it, and this function cannot promise a retry would clear a code it has never seen |

The transient set holds one entry on purpose. `ENOENT` and `ENOTDIR` — the other spellings a momentary state produces — are swallowed inside `canonicalExistingPrefix`, which walks up the chain instead of rethrowing them, so they cannot reach this classification; `EISDIR` is not something `fs.realpathSync` reports. Listing an errno no filesystem state can select would reintroduce exactly the dead branch this ADR removes elsewhere.

The re-classified errors keep a message that names the OS cause (`Could not resolve <path> on disk: ELOOP: …`) and carry **no** `Security error:` prefix. `isContainmentError` recognises the class from the `code` alone, so the routing needs no prefix; prefixing would print a security accusation about a loop that never left the vault and would leave a caller unable to tell a resolution failure from a planted escape from the text the user sees. Classification is by code, diagnosis is by message, and the two stay separable.

### The destination check is the relative-path comparison, and nothing else

`loadSelectedTopic` accepts two parameters. It refuses a note whose relative path below the canonical vault root changes between the name the caller passed and the path the filesystem resolved: a vault root reached through a link keeps its relative path and still loads, while a directory redirected *beneath* the root, and a redirected leaf, both change it and are refused.

`TopicMetadata.resolvedPath` and the `expectedResolvedPath` parameter are removed. The field is a public declaration shipped in `dist/src/index.d.ts`, and removing it changes one measured, stable-state outcome:

| caller | before | after |
|---|---|---|
| CLI `review` / `assess` | relative-path branch | identical — the field was never populated |
| library caller passing an **alias spelling** of an in-vault note | loaded, **exit 0** | refused, **exit 4** |

The second row is a behaviour change for a programmatic caller, not a hypothetical: `loadSelectedTopic` and `TopicMetadata` are exported from the root barrel, and a caller that recorded the destination from its own metadata pass and passed it back succeeded on a stable filesystem. It is recorded here, and in the changelog, rather than described as unreachable.

The refusal is **safe** — the read still runs behind the unconditional containment assertion, so nothing outside the vault is opened — and **false** for a stable alias, which is not a redirect. Both properties are intended to be visible: the limit is stated, and the retry path is named.

### What the guard does not claim

Three residuals are accepted rather than engineered away, each with the reason it stays.

1. **The assertion-to-`lstat` window remains; the `lstat`-to-open window does not.** A path replaced between the containment assertion and the `lstat` is still followed — that gap predates this function, and no portable primitive closes it, because win32 exposes no `O_NOFOLLOW` for the open to use. What the certified read does close is the substitution it can see: a change between the `lstat` and the open is caught by the descriptor's `dev`/`ino`, and anything after that is a read of bytes already bound to the certified inode. On a volume reporting `ino === 0` even that second window stays open, as named above. What this covers, in short, is the window between the two passes plus every link that already resolves out of the vault, and every replacement of the certified file before the descriptor is taken.
2. **The identity check below the read is bounded by `palee_id` and `title` equality.** A replacement that keeps both and changes its body is not a different topic to this function; it is the same topic edited between the passes, and it is recorded against the revision the certified read returned. That is the accepted reconciliation, and it is deliberately not treated as an attack surface: a writer with live access to the vault who edits the *content* of the certified file while preserving the victim's `palee_id` and title is indistinguishable from a legitimate concurrent edit, which is the very thing OCC exists to permit. The write remains OCC-checked under the target lock, so `INV-03` holds at the point of mutation rather than being claimed at the point of resolution — and that under-lock fingerprint check is the compensating control for this residual, not an afterthought.
3. **Containment holds while canonicalisation succeeds.** Degraded `fs.realpathSync` — reporting `ENOENT`/`ENOTDIR` for a path that exists — degrades `canonicalExistingPrefix` to a lexical comparison, and `readFileSync` then follows the link. That is a fail-open in the pre-existing containment layer, not in this read: before this change the selected-note path had **no** guard at all, so the exposure was strictly narrowed, and the state needs an ordinary filesystem failure rather than an attacker. **The follow-up is identified, not yet filed** — opening it and naming its owner is an owner action recorded as PAL-678 R10, and no issue exists for it as this ADR is written. It is not closed here, and no docstring in this path may claim an unconditional guarantee.

### The sentinel says only what the boundary knows

`loadSelectedTopic` returns `undefined` when the loader declines, and the decline collapses at least four distinguishable causes: the note vanished, it is not a regular file or is over the read cap, the stat or read threw, or its frontmatter no longer carries a usable `palee_id`. The handlers used to print one of those causes as fact — "does not exist or was removed" — which is false for a note that grew past the cap or lost its id while sitting in place, and which paired that claim with retry advice that cannot succeed for the same cases.

The message is now `OCC conflict: Topic note <path> could not be re-read after selection`: the class, the path, and no cause. The `OCC conflict:` prefix is kept deliberately. `isConflictError` accepts either `code === 'ECONFLICT'` or that prefix, so dropping it while keeping the code would silently change behaviour for any consumer keying on the sentence rather than the code — and the exit code is unchanged at 4, because for the transient causes, which are the ordinary ones, re-running does help. The cause is `palee validate`'s to report; a note that will not load is a `read-failure` there.

## Consequences

### Positive

- Recording a score costs one bounded read of one note instead of a whole-vault body load and fingerprint pass.
- A note swapped for an escaping link between the passes is refused before it is opened, on both commands, including `--dry-run`.
- Exit 3 and exit 4 mean what ADR-0024 says they mean on this path, so a script's retry decision is correct for a permanent condition.
- The public surface loses a field and a parameter that no caller could reach usefully, which makes the version story smaller rather than larger.
- The refusal message no longer asserts a cause the layer cannot distinguish, and no longer advises a retry that cannot work.

### Negative / Tradeoffs

- **A library caller passing an alias spelling of an in-vault note now gets exit 4 where it got exit 0.** This is the one stable-state outcome the change moves. Its retry path is to pass the canonical path — `fs.realpathSync` of the note — which the relative-path comparison accepts. The genuinely correct fix for alias support is to bind the read to the path `assertContainedInVault` already certified, which is a separate, ADR'd change and is not done here.
- **A permanent resolution failure is exit 3, and exit 3 is the class `palee validate` also uses for content problems.** That is the point — "no retry makes it safe" — but a script that branches on exit 3 alone cannot separate a planted link from an unresolvable path without reading the message.
- **On Windows a genuine traversal denial is not reclassified.** `icacls /deny` reaches Node as `EPERM` (`chmod 000` is a no-op), and `EPERM` is the errno a momentary rename produces. An errno-keyed split therefore cannot tell a real Windows permission denial from transient contention, and it stays exit 4. Naming this is the requirement; the split is not full closure, and no Windows claim about permission handling should read as if it were.
- **`undefined` is still a lossy sentinel.** A discriminated return would give each cause its own exit class, which is a contract redesign on a fresh export and belongs in its own ADR. The message was made honest instead of the boundary made precise.
- **The residual two-pass window is bounded by identity, not by freshness.** A same-id, same-title edit landing between the passes is recorded against the revision that was read. `atomicWrite`'s OCC check under the target lock is what protects the note from a later change; nothing here protects it from an earlier one that the metadata pass already missed.
- **A broken `yaml` install fails the read path and not the layer.** `parseFrontmatter` loads the runtime outside its per-file guard, and the loaders reach it outside their own per-file try, so the command fails. Other callers wrap the parse in a catch-all and still swallow it, so no document in this repository may state a layer-wide "a broken install fails the command" promise. Where laziness created an ordering problem rather than a silence, it is closed: making the parser lazy (WS6-004) had let `session start --interactive` reach its recovery menu without ever loading `yaml`, and that menu's discard answer unlinks a draft through a path that parses nothing — so an irreversible deletion could precede the dependency check. The command now calls `ensureYamlRuntime()` after the non-interactive return and before the menu is offered, so a broken install stops the run with the draft still on disk. A failure there exits `5`: this repository declares no dependency-specific exit code, and the merge-base behaviour at module load was also `5`, so the fix restores the ordering without inventing a new class. The probe is not called on the no-draft path, which is precisely the case WS6-004 made the parser lazy for.

## Alternatives Considered

1. **Keep `resolvedPath` and name its real caller.**
   - *Why Rejected*: there is no CLI-reachable caller to name, and there cannot be one while `walkVault` refuses linked directories — a CLI-level test of the branch would have to inject the file list itself, which is the library seam the existing tests already exercise. Pinning unreachable code harder does not make it live, and the trust anchor the parameter accepts is caller-supplied and therefore forgeable.
2. **Keep the recorded destination but source it internally rather than from the caller.**
   - *Why Rejected*: it reintroduces a `realpathSync` per explicitly supplied note to serve a case no in-tree caller has, and the answer would go stale between the passes anyway — the same window the parameter was introduced to close.
3. **Amend ADR-0024 to declare symlink loops retryable instead of splitting the catch.**
   - *Why Rejected*: it would make exit 4 mean "retry a permanent condition" for every command, which is the failure the classifier exists to prevent. A code comment is not a decision; if this route were wanted it would need a written ADR of its own.
4. **Prefix the re-classified resolution failures with `Security error:` so message-keying containment consumers keep working.**
   - *Why Rejected*: the class is already recognised from the code, so the prefix buys nothing, and it would print a false security accusation about a loop that never left the vault while erasing the only text-level difference between a resolution bug and an actual escape.
5. **Return a discriminated reason from `loadSelectedTopic` so each `undefined` cause gets its own exit class.**
   - *Why Rejected*: a contract redesign on a brand-new public export, which needs its own ADR and its own review. The cheap honest step — make the message claim only what the sentinel supports — clears the defect a user actually sees.
6. **Bind the read to the canonicalised path the guard returned.**
   - *Status: ADOPTED, not deferred.* This was recorded as the right home for alias support when the ADR was first written; the same branch now implements the binding as the decision above (lstat → gate → open → `fstat` `dev`/`ino` → bytes from the descriptor → snapshot injection). It is worth stating exactly what that delivered and what it did not: it closes the substitution between the `lstat` and the open, and it makes the read independent of any second path resolution. It does **not** dissolve the alias-spelling limitation (the relative-path comparison still refuses an alias the caller named, and that stays the named limitation with its retry path) and it does **not** close the degraded-canonicalisation fail-open, which lives in `containment.ts` and remains an unfilled owner action under PAL-678 R10.
