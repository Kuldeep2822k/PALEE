/**
 * PALEE shared types — session lifecycle domain.
 *
 * @remarks
 * Runtime session snapshots, stored session-note records, and draft recovery
 * actions. Add new session types here.
 */

// ─── Sessions ────────────────────────────────────────────────────────

/** Base fields shared across all session states */
export interface BaseSession {
  /** Schema version identifier */
  palee_schema: number;
  /** Unique session ID (`S-YYYYMMDDTHHMMSS-XXXX` or `DRAFT-S-*`) */
  session_id: string;
  /** ID of the topic studied in this session */
  topic_id: string;
  /** ISO 8601 start timestamp */
  started_at: string;
}

/**
 * Completed learning session with a recorded end timestamp.
 *
 * @remarks
 * Reserved for the Phase-2 AI session flow; the discriminated-union shape is pinned by
 * `test/types-difficulty.test.ts`. Runtime session records are `SessionRecord`/`CompletedSessionRecord`
 * (in this file, `src/types/session.ts`). Do not delete.
 */
export interface CompletedSession extends BaseSession {
  /** Finalized session status */
  status: 'completed';
  /** ISO 8601 end timestamp when session was finished */
  ended_at: string;
}

/**
 * In-progress draft session without an end timestamp.
 *
 * @remarks
 * Reserved for the Phase-2 AI session flow; the discriminated-union shape is pinned by
 * `test/types-difficulty.test.ts`. Runtime session records are `SessionRecord`/`DraftSessionRecord`
 * (in this file, `src/types/session.ts`). Do not delete.
 */
export interface DraftSession extends BaseSession {
  /** Draft session status */
  status: 'draft';
  /** End timestamp is null for in-progress draft checkpoints */
  ended_at: null;
}

/**
 * Learning session state snapshot (discriminated union by status).
 *
 * @remarks
 * Reserved for the Phase-2 AI session flow; the discriminated-union shape is pinned by
 * `test/types-difficulty.test.ts`. Runtime session records are `SessionRecord`
 * (in this file, `src/types/session.ts`). Do not delete.
 */
export type Session = CompletedSession | DraftSession;

/** Base stored session file frontmatter record */
export interface BaseSessionRecord {
  /** PALEE session schema version */
  palee_schema: number;
  /** Unique session identifier */
  session_id: string;
  /** Topic ID studied */
  topic_id: string;
  /** ISO 8601 timestamp when session started */
  started_at: string;
}

/** Completed session file frontmatter record */
export interface CompletedSessionRecord extends BaseSessionRecord {
  /** Completion status */
  status: 'completed';
  /** ISO 8601 timestamp when session ended */
  ended_at: string;
  /** Total elapsed duration of the completed session in minutes */
  duration_minutes?: number;
}

/** In-progress draft session file frontmatter record */
export interface DraftSessionRecord extends BaseSessionRecord {
  /** Draft status */
  status: 'draft';
  /** End timestamp is null for in-progress drafts */
  ended_at: null;
}

/**
 * Stored session file frontmatter record (discriminated union by status).
 */
export type SessionRecord = CompletedSessionRecord | DraftSessionRecord;

/**
 * User action choices when recovering or processing an unfinished draft session.
 */
export type DraftRecoveryAction = 'resume' | 'save' | 'discard' | 'ignore';
