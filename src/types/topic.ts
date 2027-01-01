/**
 * PALEE shared types — learning topic domain.
 *
 * @remarks
 * The topic schema and its assessment/review shapes, difficulty normalization,
 * aggregate progress stats, and the `assessed_at` normalizer. Add new topic
 * model types here.
 */

// ─── Assessment, Review & Topic ──────────────────────────────────────

/**
 * Four-pillar pedagogical assessment breakdown for a topic.
 *
 * @remarks
 * Reserved for the Phase-2 AI module assessment schema (`docs/08-2-future-ai-module-and-phase-2-design.md`).
 * Not the runtime shape: CLI/storage read and write **flat frontmatter keys**, normalized by `loadTopics`
 * (`src/storage/loader.ts`). Do not delete; do not use as the runtime contract.
 *
 * Each pillar is evaluated on a scale of `0.0` (uninitiated) to `1.0` (fully mastered).
 */
export interface Assessment {
  /** Conceptual understanding score (20% weight, 0.0 - 1.0) */
  conceptual: number;
  /** Practical application score (20% weight, 0.0 - 1.0) */
  practical: number;
  /** Debugging / troubleshooting skill score (20% weight, 0.0 - 1.0) */
  debug: number;
  /** Feynman articulation score (40% weight, 0.0 - 1.0, double weighted) */
  feynman: number;
  /** ISO 8601 timestamp of when the assessment was last updated, or null if unassessed */
  assessed_at: string | null;
}

/**
 * SuperMemo SM-2 spaced repetition state for scheduling topic reviews.
 *
 * @remarks
 * Reserved for the Phase-2 AI module assessment schema (`docs/08-2-future-ai-module-and-phase-2-design.md`).
 * Not the runtime shape: CLI/storage read and write **flat frontmatter keys**, normalized by `loadTopics`
 * (`src/storage/loader.ts`). Do not delete; do not use as the runtime contract.
 *
 * Tracks repetition intervals, ease factors, lapses, and due dates.
 *
 * @see {@link https://www.supermemo.com/en/archives1990-2015/english/ol/sm2} SuperMemo-2 Algorithm
 */
export interface Review {
  /** Current review interval in days (>= 1) */
  interval_days: number;
  /** Number of consecutive successful review repetitions (>= 0) */
  repetition: number;
  /** Easiness factor determining interval scaling (minimum 1.3, initial 2.5) */
  ease_factor: number;
  /** Cumulative count of failed reviews after previously mastering the item */
  lapses: number;
  /** Quality rating submitted during the last review session (0 - 5), or null */
  last_quality: number | null;
  /** ISO 8601 timestamp of the last completed review, or null */
  last_reviewed_at: string | null;
  /** ISO 8601 or date-only string when the topic is next due for review, or null */
  due_at: string | null;
}

/**
 * Canonical topic difficulty levels.
 */
export type Difficulty = 'beginner' | 'intermediate' | 'advanced';

/**
 * Normalizes any raw difficulty input (string, number, or variant) into a canonical {@link Difficulty} value.
 *
 * @remarks
 * Normalization rules:
 * - String inputs: trimmed and lowercased (`'beginner'`, `'intermediate'`, `'advanced'`).
 * - Numeric inputs: `1` -> `'beginner'`, `2..3` -> `'intermediate'`, `4..5` -> `'advanced'`.
 * - Numeric strings: parsed to integers and mapped according to numeric rules.
 * - Fallback / invalid: defaults to `'intermediate'`.
 *
 * @example
 * ```typescript
 * normalizeDifficulty('BEGINNER'); // 'beginner'
 * normalizeDifficulty(1);          // 'beginner'
 * normalizeDifficulty('4');        // 'advanced'
 * normalizeDifficulty(undefined);  // 'intermediate'
 * ```
 *
 * @param raw - Raw difficulty value from YAML frontmatter or CLI arguments
 * @returns Canonical difficulty string: `'beginner'`, `'intermediate'`, or `'advanced'`
 */
export function normalizeDifficulty(raw: unknown): Difficulty {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'beginner' || s === 'intermediate' || s === 'advanced') {
      return s;
    }
    const num = Number.parseInt(s, 10);
    if (!Number.isNaN(num)) {
      if (num <= 1) return 'beginner';
      if (num <= 3) return 'intermediate';
      return 'advanced';
    }
  } else if (typeof raw === 'number' && !Number.isNaN(raw)) {
    if (raw <= 1) return 'beginner';
    if (raw <= 3) return 'intermediate';
    return 'advanced';
  }
  return 'intermediate';
}

/**
 * Full schema representation of a PALEE topic note.
 *
 * @remarks
 * Reserved for the Phase-2 AI module assessment schema (`docs/08-2-future-ai-module-and-phase-2-design.md`).
 * Not the runtime shape: CLI/storage read and write **flat frontmatter keys**, normalized by `loadTopics`
 * (`src/storage/loader.ts`). Do not delete; do not use as the runtime contract.
 */
export interface Topic {
  /** PALEE frontmatter schema version */
  palee_schema: number;
  /** Unique topic identifier within the vault */
  palee_id: string;
  /** Human-readable title or subject name */
  topic: string;
  /** Optional curriculum track or category grouping */
  track?: string;
  /** Learning status lifecycle state */
  status: 'not_started' | 'learning' | 'paused' | 'archived';
  /** Difficulty categorization */
  difficulty: Difficulty;
  /** Array of parent topic IDs required before this topic is ready */
  dependencies?: string[];
  /** Alias for `dependencies` matching topic graph terminology */
  depends_on?: string[];
  /** Four-pillar assessment breakdown */
  assessment: Assessment;
  /** Spaced repetition review metadata */
  review: Review;
}

/**
 * Aggregate progress statistics across all topics in a vault.
 *
 * @remarks
 * Reserved for the machine-readable progress JSON contract (`planning/palee_cli_spec.md`);
 * runtime progress output is built inline in `src/cli/progress.ts`. Do not delete.
 */
export interface Progress {
  /** Count of non-archived active topics */
  active_topic_count: number;
  /** Count of archived topics */
  archived_topic_count?: number;
  /** Global weighted mastery percentage across all topics (0.0 - 1.0), or null */
  global_mastery: number | null;
  /** High-level mastery health status */
  mastery_status: 'no_data' | 'learning' | 'mastered';
}

// ─── Assessment Timestamp ────────────────────────────────────────────

/**
 * Normalizes a raw `assessed_at` value into a canonical ISO 8601 string or null.
 *
 * @remarks
 * - String values are returned verbatim if non-empty (assumed already ISO 8601).
 * - Finite numeric values are treated as epoch-milliseconds and converted via
 *   `new Date(value).toISOString()`.
 * - Empty strings, non-finite numbers, and any other type yield `null`.
 *
 * This implements the #179 contract: `assessed_at` must always be stored as an
 * ISO 8601 string so downstream consumers (progress, validation rules) need no
 * additional coercion.
 *
 * @param raw - Raw frontmatter value
 * @returns ISO 8601 string or null
 *
 * @example
 * ```typescript
 * normalizeAssessedAt('2026-08-30T10:00:00Z'); // '2026-08-30T10:00:00Z'
 * normalizeAssessedAt(1771075200000);          // '2026-02-14T...Z'
 * normalizeAssessedAt(null);                    // null
 * ```
 */
export function normalizeAssessedAt(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return raw.trim() ? raw : null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const date = new Date(raw);
    // Reject out-of-range finite numbers: new Date() produces an invalid
    // time value (NaN) for timestamps beyond ±8.64e15 ms, which would
    // throw on toISOString(). Finite fractional epochs are clipped to
    // millisecond precision by Date but still valid — keep those.
    const time = date.getTime();
    if (!Number.isFinite(time)) return null;
    return date.toISOString();
  }
  return null;
}
