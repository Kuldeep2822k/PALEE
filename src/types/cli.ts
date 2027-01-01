/**
 * PALEE shared types — CLI command options.
 *
 * @remarks
 * One option interface per command, consumed by `bin/palee.ts` and the lazily
 * loaded handlers in `src/cli/`. Add new command option types here.
 */

import type { Difficulty } from './topic';

// ─── CLI Options ─────────────────────────────────────────────────────

/**
 * Options for the `palee migrate` command
 */
export interface MigrateOptions {
  /** Automatically migrate and fix schema-less notes to schema v1 */
  fix?: boolean;
  /**
   * Rewrite `depends_on_source: numbered` to `tie` on notes whose only stored
   * prerequisite is a same-rank sibling in the same directory.
   *
   * @remarks Edges written before the `tie` label existed recorded an
   * alphabetical tiebreak as a numbering decision, and a `numbered` edge gates.
   * This changes the label only — never `depends_on` — so the note stops being
   * held off the ready list by a filename collation. Notes with **no**
   * `depends_on_source` key at all are not in this population; see
   * {@link MigrateOptions.includeUnlabeledTies}.
   */
  relabelTies?: boolean;
  /**
   * Extend the `--relabel-ties` scan to notes that carry no `depends_on_source`
   * key at all — the shape the auto-chain left behind before that label existed
   * (#266) — and report that population on a preview run.
   *
   * @remarks Opt-in by design. An absent label is the fail-closed spelling for
   * "the learner typed this list", and it is byte-identical to what a chain edge
   * looks like, so nothing on disk separates the two: only the user knows the
   * vault was adopted. Opening the route on upgrade would rewrite frontmatter
   * nobody asked to touch, so a bare `--relabel-ties` keeps its pre-#266 meaning
   * exactly. Even opted in, a note is demoted only when the planner itself could
   * have written the edge — one prerequisite, pointing backward, same directory,
   * equal rank, no same-rank sibling still between the pair, no legacy
   * `dependencies` alias, and both notes inside the plan — and `depends_on` is
   * never edited.
   */
  includeUnlabeledTies?: boolean;
  /**
   * Report what the pass would touch and write nothing, even alongside
   * `--relabel-ties`.
   *
   * @remarks `palee migrate` with no flag already only reports; this exists so a
   * caller that always passes `--relabel-ties` can be made safe without editing
   * the command.
   */
  dryRun?: boolean;
}

/**
 * Command-line options for `palee adopt`.
 */
export interface AdoptOptions {
  /** Override default difficulty */
  difficulty?: Difficulty;
  /** Comma-separated list of prerequisite topic IDs */
  dependsOn?: string;
  /** Adopt all discovered unmanaged Markdown notes */
  all?: boolean;
  /** Glob pattern(s) or file paths to include */
  include?: string;
  /** Glob pattern(s) to exclude from adoption */
  exclude?: string;
  /** Tag filter to match in note frontmatter */
  tag?: string;
  /** Preview adoption changes without modifying files */
  dryRun?: boolean;
  /** Show verbose diagnostic details */
  verbose?: boolean;
  /** Skip interactive confirmation prompts */
  yes?: boolean;
  /**
   * Auto-wire `depends_on` from the numbered tree, extended by the TOC tier
   * (#73, PAL-205-C). A plain boolean: it takes no value, because an
   * optional-value flag would swallow the following positional path. The tier
   * is requested separately through {@link AdoptOptions#chainTier}. Batch mode
   * only; conflicts with `dependsOn`.
   */
  autoChain?: boolean;
  /**
   * Which order signal `--auto-chain` may consume: `strict` (numbered tree
   * only) or `full` (numbered tree plus author enumeration). Optional; absent,
   * `--auto-chain` runs the `strict` tier. Validated by the CLI — anything else
   * is a usage error — and meaningless without `--auto-chain`.
   */
  chainTier?: string;
  /**
   * Reverse an adoption instead of performing one (#299): strip only the
   * PALEE-owned frontmatter keys from the notes this scope selects, leaving
   * every other key, comment and byte of the body untouched. Selecting the
   * notes is the same scan `adopt` already runs, so `all`, `include`, `exclude`,
   * `tag`, `dryRun`, `verbose` and `yes` all carry over; `difficulty`,
   * `dependsOn`, `autoChain` and `chainTier` describe what to write and are
   * refused with this flag.
   */
  undo?: boolean;
  /**
   * With {@link AdoptOptions#undo}: also remove the note's `title` key.
   *
   * Adoption writes `title`, but the key is not on the PALEE-owned list and a note
   * that already carried one keeps it, so reversal cannot tell an authored title
   * from a minted one and leaves it by default. `migrate --relabel-ties`
   * establishes the same rule for an unlabeled `depends_on`: only the user can say
   * whether a key was adopted or typed by hand, so this opt-in is how that
   * judgement is handed back to them rather than guessed at. Meaningless without
   * `undo`, and refused with `undo` absent.
   */
  dropTitle?: boolean;
}

/**
 * Command-line options for `palee next`.
 */
export interface NextOptions {
  /** List all ready topics instead of just the single highest priority topic */
  all?: boolean;
  /** Output results as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee plan`.
 */
export interface PlanOptions {
  /** Output topological study plan as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee review`.
 */
export interface ReviewOptions {
  /**
   * Record the review even when the note's stored `due_at` is still in the
   * future (#301), without printing the early-review warning. The review is
   * recorded and exits `0` either way; the flag only silences the notice.
   */
  force?: boolean;
}

/**
 * Command-line options for `palee dashboard`.
 */
export interface DashboardOptions {
  /** Output dashboard metrics as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee progress`.
 */
export interface ProgressOptions {
  /** Specific topic query to inspect */
  topic?: string;
  /** Output progress metrics as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee validate`.
 */
export interface ValidateOptions {
  /** Attempt automatic repairs where possible */
  fix?: boolean;
  /** Output validation report as JSON */
  json?: boolean;
  /**
   * Escalate warnings to a non-zero exit code.
   *
   * @remarks
   * Without `--strict`, warnings never gate the exit code (adopted severity
   * policy, #25). With `--strict`, a warnings-only vault exits `3` like an
   * errors vault — the same zero-tolerance stance other linters express
   * through `--max-warnings 0`-style flags.
   */
  strict?: boolean;
}

/**
 * Command-line options for `palee session`.
 */
export interface SessionOptions {
  session?: string;
  /** Enable interactive prompt mode */
  interactive?: boolean;
  /** Target topic ID for the session */
  topic?: string;
  /** Output session details as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee roadmap`.
 */
export interface RoadmapOptions {
  /** Path to external roadmap YAML or Markdown definition */
  from?: string;
  /** Automatically approve adoption without confirmation */
  yes?: boolean;
  /**
   * Chain roadmap topics by their `order` field (#73): each topic depends on
   * the previous one. Topics without `order` keep file order, appended after
   * ordered ones. An explicit non-empty `depends_on` wins over the chain.
   */
  autoChain?: boolean;
  /**
   * Print the full per-note import plan — ids, target paths, resolved
   * `depends_on`, and which notes would be created — and write nothing (#309).
   * The plan is printed after the same pre-write validation that gates a real
   * import; a plan the validator rejects still exits `3`.
   */
  dryRun?: boolean;
}

/**
 * Command-line options for `palee assess`.
 *
 * @remarks Each pillar is optional on its own, but at least one must be given:
 * an assessment carrying no scores would write a timestamp and change nothing.
 */
export interface AssessOptions {
  /** Conceptual understanding score (0.0 - 1.0) */
  conceptual?: string;
  /** Practical application score (0.0 - 1.0) */
  practical?: string;
  /** Debugging & troubleshooting score (0.0 - 1.0) */
  debug?: string;
  /** Feynman articulation score (0.0 - 1.0) */
  feynman?: string;
  /**
   * Record an assessment that lowers `topic_mastery` and so re-hides dependent
   * notes (#269), without printing the notice that names them. The assessment
   * is recorded and exits `0` either way; the flag only silences the notice —
   * the same shape `palee review --force` set for an early review (#301).
   */
  force?: boolean;
  /**
   * Run every check a real assessment runs — vault, topic resolution, the
   * stored pillar values, and the re-read and fingerprint compare that can
   * still raise `ECONFLICT` — then report the mastery transition and what it
   * would do to dependent notes. Acquires no lock and writes no file, so a
   * preview exits `0` where the same call recorded would have modified the note.
   */
  dryRun?: boolean;
}

/**
 * Command-line options for `palee update`.
 */
export interface UpdateOptions {
  /** Report the current and latest published versions and the exact npm command; install nothing */
  dryRun?: boolean;
}
