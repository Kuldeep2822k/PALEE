/**
 * PALEE shared types — `.palee/` working-memory domain.
 *
 * @remarks
 * The derived hot-memory state (`hot.md`) and the canonical active-session
 * marker (`active-session.md`). Add new working-memory state types here.
 */

// ─── Memory & Active Session ─────────────────────────────────────────

/**
 * Hot working memory state stored in `.palee/hot.md`.
 *
 * @remarks
 * Maintains quick-lookup context for the latest active topic and recent study notes.
 * Readers must treat `started_at` as nullable: current writers always emit it,
 * but legacy files may omit it, and consumers tolerate its absence. Unknown
 * additional keys are ignored, never rejected.
 */
export interface HotMemoryData {
  /** Schema version */
  palee_schema: number;
  /** Fixed identifier (`H-active`) */
  memory_id: string;
  /** ID of the most recent confirmed session, or null */
  last_session: string | null;
  /** ID of the topic currently active in working memory, or null */
  active_topic: string | null;
  /** ISO 8601 timestamp when active session started, or null */
  started_at?: string | null;
  /** Date formatted as YYYY-MM-DD when hot memory was last regenerated */
  updated_at: string;
}

/** Persisted state for the session currently in progress, if any. */
export interface ActiveSessionData {
  palee_schema: number;
  session_id: string;
  topic_id: string;
  started_at: string;
  updated_at: string;
}
