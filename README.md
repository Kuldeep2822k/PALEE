<p align="center">
  <img src="https://raw.githubusercontent.com/Kuldeep2822k/PALEE/main/assets/palee-logo.png" width="128" alt="PALEE logo">
</p>

# PALEE CLI

PALEE (Personal Active Learning & Evaluation Engine) helps you decide **what to study next** in your Obsidian vault. Run `palee next` for one topic, or `palee plan` to see what's due for review, ready to learn, or blocked by prerequisites. It uses SM-2 spaced repetition for review scheduling and stores your progress in Markdown. No API key is needed to study.

<p align="center">
  <a href="https://kuldeep2822k.github.io/PALEE/"><img src="https://img.shields.io/badge/docs-kuldeep2822k.github.io%2FPALEE-blue?style=flat-square&logo=gitbook&logoColor=white" alt="Documentation" /></a>
  <a href="https://www.npmjs.com/package/@kuldeep2822k/palee"><img src="https://img.shields.io/npm/v/@kuldeep2822k/palee?style=flat-square&color=blue" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@kuldeep2822k/palee"><img src="https://img.shields.io/npm/dm/@kuldeep2822k/palee?style=flat-square&color=blue" alt="npm monthly downloads" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square&color=yellow" alt="License: MIT" /></a>
</p>

[Quick start](#quick-start) · [Commands](#commands) · [Documentation](https://kuldeep2822k.github.io/PALEE/)

In the [three-note Docker example](https://github.com/Kuldeep2822k/PALEE/tree/v2.0.0/examples), `palee plan` reports Docker Fundamentals ready to learn and due for review. Docker Networking and Docker Volumes stay blocked until your mastery of Fundamentals is high enough.

<details>
<summary>Watch PALEE adopt notes and log a review (29-second demo)</summary>

<img src="https://raw.githubusercontent.com/Kuldeep2822k/PALEE/1643408f42b48fe91499c46c9360df3a9e06858a/assets/demo.gif" width="738" alt="PALEE adopts course notes, recommends a topic, records a review and an assessment, then shows the dashboard.">

Recorded with v1.2.0 using 33 course notes ([#633](https://github.com/Kuldeep2822k/PALEE/pull/633)).

</details>

## Quick start

Install the CLI with npm (Node.js **22.12.0 or newer**):

```sh
npm install -g @kuldeep2822k/palee
```

In a new, empty folder (it doesn't need to be open in Obsidian), create a Markdown note named `Containers.md` with the heading `# Containers` and a sentence you want to remember. Open a terminal **in that folder**. If you already use PALEE, first run `palee config show` and save the current vault path. The first command below changes your active vault. Restore your original vault afterward with `palee config set-vault "<original path>"`.

```sh
palee config set-vault .
palee adopt Containers.md --dry-run
palee adopt Containers.md
palee next
palee plan
```

The preview leaves the note alone. The second `adopt` adds a topic ID and study fields above your text. With just this note, the output of `palee next` starts with:

```text
Next topic due for review:

  Containers
```

`plan` shows what is due, ready or blocked. Read the note. If you recalled it well, give it a **4 out of 5**. Rate your understanding separately:

```sh
palee review Containers 4
palee assess Containers --conceptual 0.8
```

In this example, a first review rated 4 puts Containers on tomorrow's review list. It changes the review date, not mastery. The assessment sets the conceptual score to 0.8; with only that score entered, overall mastery is 0.16. Reopen `Containers.md` to see both changes in its YAML frontmatter. The original Markdown body is unchanged.

## Commands

| Command | Use it to |
| --- | --- |
| `palee next` | Pick a topic. Eligible never-reviewed notes come first, then the oldest due review. Advisory links don't block a topic. |
| `palee plan` | See reviews, topics ready to learn, and unmet prerequisites. Add `--json` for the full machine-readable plan, or `--json --summary` for totals and counts only. |
| `palee progress` | Inspect mastery across the vault. |
| `palee dashboard` | See review and mastery totals together. |
| `palee review <topic> <quality>` | Record recall from 0 to 5 and update the SM-2 schedule. |
| `palee assess <topic> --conceptual <score>` | Record at least one 0–1 score: `--conceptual`, `--practical`, `--debug` or `--feynman`. Other scores stay as they were. |
| `palee session start` | Resume from session memory; warns when no AI provider is configured. Provider status is explicit in `--json`. |
| `palee session draft` | Save a checkpoint for the active session. |
| `palee session end` | Record the topic and duration of a confirmed session and refresh session memory. |
| `palee session list` | List past sessions and pending drafts. |
| `palee adopt <note>` | Add study fields to an existing note. |
| `palee roadmap --from <file>` | Import a roadmap you supply. This does not generate a curriculum. |
| `palee validate` | Inspect the vault for errors. |
| `palee migrate` | Inspect older data. The bare command does not upgrade it. |
| `palee config show` | Check the active vault and provider settings without printing the key. |
| `palee update --dry-run` | Check for a new version through npm. Omit `--dry-run` to update a global install. |

Flag spellings are lenient: long flags accept one dash or two (`-json` is `--json`), single-letter flags are case-insensitive (`-v`/`-V` for the version, `-h`/`-H` for help, `-y`/`-Y`, `-i`/`-I`), including inside a short-flag group (`-Vh` works like `-vh`), and values after a flag or `--` are never rewritten.

### Key Options

| Command | What changes |
| --- | --- |
| `palee adopt <note> --dry-run` | Preview adoption without writing. `adopt --undo` removes PALEE-owned fields; adding `--drop-title` also removes the title, even one you wrote. |
| `palee validate --fix` | Repair derived views, recompute mastery and reset invalid SM-2 fields where applicable. |
| `palee migrate --fix` | Write missing schema markers. `--relabel-ties` is a separate write operation; use `--dry-run` to preview either. |

For batch adoption, chained prerequisites, session recovery and individual flags, see the [CLI reference](https://kuldeep2822k.github.io/PALEE/02-0-cli-commands) or run `palee <command> --help`.

## What PALEE stores

Topic scores and review dates live in your note's YAML frontmatter. On first adoption of a plain note, ease starts at 2.5, the interval at one day, and repetitions and lapses at zero. The last quality, last review date and due date are unset until you record a review. See the [topic schema](https://kuldeep2822k.github.io/PALEE/05-1-topic-and-assessment-schema) for field names and the mastery formula.

Sessions are separate Markdown files under `.palee/` in the vault. The [storage guide](https://kuldeep2822k.github.io/PALEE/04-4-session-memory-storage) explains how the current summary and session index are rebuilt.

## Optional provider connection

`palee config test-connection` sends a diagnostic prompt to your configured OpenAI-compatible provider, not your notes, vault paths or session history. It doesn't grade notes or start a tutoring session. Feynman testing, interactive tutoring and AI-generated roadmaps are [planned work](https://github.com/Kuldeep2822k/PALEE/issues/717).

Use your provider's base URL and model ID with `palee config set-base-url` and `palee config set-model`. Supply the key at runtime through `PALEE_API_KEY` to avoid saving it. To store it instead, run `palee config set-api-key` at a prompt (never pass the key as an argument). See [configuration](https://kuldeep2822k.github.io/PALEE/05-2-configuration-and-cli-option-types) for endpoint and credential options.

Study commands do not call a model. On interactive runs, PALEE may ask npm to check for an update; set `PALEE_NO_UPDATE_CHECK=1` to disable that notice.

### Windows Notes

A saved key is plaintext in your config file. PALEE uses mode `0600` on POSIX; Windows uses directory permissions instead. By default PALEE refuses to store the key in a config directory outside your Windows profile. The runtime environment variable avoids writing a key on either platform.

## Scripting and upgrading

Output stays human-readable when piped. On commands that support it, request JSON explicitly:

```sh
palee next --json | jq -r '.next.path // empty'
palee plan --json --summary | jq '.counts.due'
```

`palee plan --json --summary` is an opt-in counts view that omits the detail arrays while keeping the same totals, seven `counts` properties and `quarantined_cycles_truncated`; it requires JSON mode (`--json` or `PALEE_JSON=1`), and `PALEE_JSON=1` alone still emits the full plan.

The example uses [jq](https://jqlang.org/); an empty queue prints no path. In v2, use `mastery` in topic JSON (`topic_mastery` remains an alias); vault frontmatter still uses `topic_mastery`. Fatal JSON errors go to stderr, but validation findings remain a report on stdout and argument parsing errors are plain text on stderr.

For breaking changes, including removal of `FrontmatterResult.doc`, read the [v2.0.0 changelog](https://github.com/Kuldeep2822k/PALEE/blob/v2.0.0/CHANGELOG.md). The [Library API and JSON contract](https://kuldeep2822k.github.io/PALEE/10-library-api) covers the supported import paths and output fields.

### Exit codes

For scripts, exit `0` means success, `1` partial failure, `2` usage or configuration refusal, `3` validation failure, `4` write or lock conflict, and `5` unexpected error. See the [per-command exit-code contract](https://kuldeep2822k.github.io/PALEE/02-0-cli-commands#exit-code-contract-0-to-5) for exceptions.

## Contributing

Start with [CONTRIBUTING.md](https://github.com/Kuldeep2822k/PALEE/blob/main/CONTRIBUTING.md) for the build and test workflow. [AGENTS.md](https://github.com/Kuldeep2822k/PALEE/blob/main/AGENTS.md) maps the code and design decisions. PALEE is released under the [MIT license](LICENSE).
