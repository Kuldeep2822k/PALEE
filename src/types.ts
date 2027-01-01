/**
 * PALEE shared domain types — compatibility re-export barrel.
 *
 * @remarks
 * Domain types live in focused modules under `src/types/`, grouped by the
 * subsystem that owns them:
 *
 * - `topic.ts` — topic schema, assessment/review shapes, difficulty/progress,
 *   and `normalizeAssessedAt`
 * - `session.ts` — session snapshots/records and draft recovery actions
 * - `memory.ts` — `.palee/hot.md` and active-session marker state
 * - `storage.ts` — lock, cache, frontmatter, walker, and scanner contracts
 * - `dependency.ts` — dependency graph node and provenance helpers
 * - `validation.ts` — dependency-graph validation results
 * - `roadmap.ts` — roadmap entries and resolved import updates
 * - `config.ts` — per-user configuration
 * - `cli.ts` — command option interfaces
 * - `errors.ts` — shared Node error contract
 *
 * Add new types to the owning module above, not to this file. This barrel is
 * kept only so the published root export and the package deep-import path
 * `@kuldeep2822k/palee/dist/src/types` keep their existing surface.
 */

export * from './types/topic';
export * from './types/session';
export * from './types/memory';
export * from './types/storage';
export * from './types/dependency';
export * from './types/validation';
export * from './types/roadmap';
export * from './types/config';
export * from './types/cli';
export * from './types/errors';
