/**
 * PALEE shared types — dependency graph domain.
 *
 * @remarks
 * Graph node shape and `depends_on_source` provenance helpers consumed by the
 * engine and storage loader. Add new dependency graph types here.
 */

import type { Difficulty } from './topic';

// ─── Dependency Graph ────────────────────────────────────────────────

/**
 * Which tier authored a note's `depends_on` (persisted as `depends_on_source`).
 *
 * @remarks
 * `numbered` edges come from the note's own numeric prefix, `toc` edges from a
 * listing document's enumeration order, and `declared` edges from the links in
 * the note's own `## Prerequisites` section — a wikilink or a markdown link, the
 * one form whose referent is not a guess. `tie` edges
 * join two notes carrying the *same* number or phase, where the tree declined to
 * order them and the filename collation did.
 *
 * Enumeration position is not a prerequisite claim, so `toc` and `tie` are
 * advisory: their edges still take part in cycle detection and ranking, they
 * just never gate. `numbered` and `declared` both gate, because each records an
 * order someone wrote down on purpose.
 */
export type DependsOnSource = 'numbered' | 'toc' | 'declared' | 'tie';

/** Sources that order or rank but never gate a note. */
const ADVISORY_DEPENDS_ON_SOURCES: readonly DependsOnSource[] = ['toc', 'tie'];

/**
 * Whether a provenance label marks its edges as advisory rather than gating.
 *
 * @param source - The parsed label, or `undefined` for a note with none
 * @returns `true` only for an explicit advisory source
 *
 * @remarks
 * Fail-closed by construction: `undefined` and every unlisted source gate, so a
 * typo or a label an older build invented can only ever keep a gate in place,
 * never relax one.
 */
export function isAdvisoryDependsOnSource(source: DependsOnSource | undefined): boolean {
  return source !== undefined && ADVISORY_DEPENDS_ON_SOURCES.includes(source);
}

/**
 * Normalizes a raw `depends_on_source` frontmatter value.
 *
 * @param raw - Frontmatter value of unknown shape
 * @returns The recognized source, or `undefined` when the value is absent or unrecognized
 *
 * @remarks
 * Fail-closed on purpose: an unrecognized label yields `undefined`, which means
 * "learner-authored, do gate" — the pre-existing behaviour. A typo must not
 * silently demote hand-written prerequisites to advisory.
 */
export function normalizeDependsOnSource(raw: unknown): DependsOnSource | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  return s === 'numbered' || s === 'toc' || s === 'declared' || s === 'tie' ? s : undefined;
}

/**
 * In-memory topic node representation for dependency graph analysis and scheduling.
 */
export interface TopicNode {
  /** Unique PALEE topic identifier */
  palee_id: string;
  /** Alternative alias for `palee_id` */
  id?: string;
  /** Note title or subject name */
  title?: string;
  /** Relative path within the vault */
  path?: string;
  /** Difficulty categorization */
  difficulty?: Difficulty;
  /**
   * List of prerequisite topic IDs
   *
   * @remarks The legacy `dependencies` alias is intentionally NOT part of this
   * type: engine functions (`getTopicDependencies` and everything downstream)
   * read the canonical `depends_on` field only (see #140). Storage-layer
   * parsing still tolerates the alias on disk (`normalizeDependencies`), but
   * programmatic callers of the engine barrel must pass `depends_on`.
   */
  depends_on?: string[];
  /** Legacy alias forbidden on TopicNode (#140: rejected at construction time) */
  dependencies?: never;
  /**
   * Which tier authored `depends_on` (frontmatter `depends_on_source`).
   *
   * @remarks Absent means the learner authored it (or a numbered-tier chain
   * wrote it) and the edges gate. `'toc'` means the edges came from a listing
   * document's order, so `areDependenciesSatisfied` treats them as advisory.
   * Anything other than a known literal parses to absent.
   */
  depends_on_source?: DependsOnSource;
  /** Computed overall mastery score (0.0 - 1.0) */
  topic_mastery: number;

  /** Learning status */
  status?: string;
  /** Conceptual assessment score */
  conceptual?: number;
  /** Practical assessment score */
  practical?: number;
  /** Debugging assessment score */
  debug?: number;
  /** Feynman assessment score */
  feynman?: number;
  /** SM-2 ease factor */
  ease_factor?: number;
  /** SM-2 interval in days */
  interval_days?: number;
  /** SM-2 repetition count */
  repetition?: number;
  /** SM-2 lapse counter */
  lapses?: number;
  /** Quality rating from previous review */
  last_quality?: number | null;
  /** Last assessment timestamp — ISO 8601 string or null */
  assessed_at?: string | null;
  /** Last review timestamp */
  last_reviewed_at?: string | null;
  /** Due date for next review */
  due_at?: string | Date | null;
  /**
   * Extra frontmatter keys not covered by the enumerated fields above.
   *
   * @remarks Replaces the former `[key: string]: unknown` catch-all index
   * signature. Removing the signature means typos on the *known* fields (e.g.
   * `node.feyman` for `feynman`) now fail to compile instead of resolving to
   * `unknown`. Arbitrary untyped reads move one level down into `extra` — a
   * deliberate hole, but the enumerated SM-2/assessment fields are now guarded.
   */
  extra?: Record<string, unknown>;
}
