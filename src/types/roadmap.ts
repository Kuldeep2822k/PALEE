/**
 * PALEE shared types — roadmap import domain.
 *
 * @remarks
 * Parsed roadmap files and the effective frontmatter values resolved for one
 * imported topic. Add new roadmap types here.
 */

import type { Difficulty } from './topic';

// ─── Roadmap YAML ────────────────────────────────────────────────────

/**
 * Single topic entry parsed from a curriculum roadmap file.
 */
export interface RoadmapTopic {
  /** Target topic ID */
  id: string;
  /** Descriptive title */
  title: string;
  /** Target file path relative to vault */
  path: string;
  /** Assigned difficulty */
  difficulty?: Difficulty;
  /** List of prerequisite topic IDs */
  depends_on?: string[];
  /** True when this topic's `depends_on` is final and must not be re-chained (#73) */
  chained?: boolean;
  /** Optional sequence ordering */
  order?: number;
}

/**
 * Structured roadmap file content.
 */
export interface RoadmapFile {
  /** List of topics defined in the roadmap */
  topics: RoadmapTopic[];
}

/**
 * Effective frontmatter values a roadmap import writes for ONE topic.
 *
 * @remarks
 * SINGLE SOURCE OF TRUTH for both roadmap passes (#139): the validation pass
 * and the `doImport` writeback pass must both consume `resolveTopicUpdates()`
 * in `src/cli/roadmap.ts` — never re-derive a field at the call site. Any new
 * field added to the roadmap import path must be added to that helper (and this
 * interface), not to one pass only.
 *
 * Frontmatter pass-through fields are typed `unknown` because they mirror raw
 * on-disk frontmatter values verbatim (same `??` fallback semantics the
 * writeback has always used); validation checks constrain them before
 * writeback runs.
 *
 * The four pillar scores are optional: `undefined` means the note carries no
 * assessment data and the key must not be written. Minting them at `0.0` would
 * erase the distinction `valid-topic-mastery` (#37) depends on — it skips a
 * topic whose pillars are all absent, and compares stored mastery against
 * computed `0` once any pillar key exists (#191).
 */
export interface ResolvedTopicUpdates {
  /** Target topic ID (`palee_id`) from the roadmap */
  palee_id: string;
  /** Schema version preserved from the note at the target path (default 1) */
  palee_schema: unknown;
  /** Roadmap-declared title */
  title: string;
  /** Effective difficulty: roadmap value, else on-disk value, else 'intermediate' */
  difficulty: unknown;
  /** Effective prerequisites: explicit `[]` clears, omitted preserves the existing topic's, populated replaces */
  depends_on: string[];
  /** Preserved topic mastery from the note at the target path (default 0.0) */
  topic_mastery: unknown;
  /** Preserved assessment timestamp (default null) */
  assessed_at: unknown;
  /** Preserved conceptual score; omitted when the note carries no assessment data (#191) */
  conceptual?: unknown;
  /** Preserved practical score; omitted when the note carries no assessment data (#191) */
  practical?: unknown;
  /** Preserved debug score; omitted when the note carries no assessment data (#191) */
  debug?: unknown;
  /** Preserved feynman score; omitted when the note carries no assessment data (#191) */
  feynman?: unknown;
  /** Preserved SM-2 ease factor (default 2.5) */
  ease_factor: unknown;
  /** Preserved SM-2 interval in days (default 1) */
  interval_days: unknown;
  /** Preserved SM-2 repetition count (default 0) */
  repetition: unknown;
  /** Preserved SM-2 lapse counter (default 0) */
  lapses: unknown;
  /** Preserved last review quality (default null) */
  last_quality: unknown;
  /** Preserved last review date (default null) */
  last_reviewed_at: unknown;
  /** Preserved next-review due date (default null) */
  due_at: unknown;
}
