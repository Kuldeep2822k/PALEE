/**
 * PALEE shared types — shared Node error contract.
 *
 * @remarks
 * Shape used by catch blocks that inspect a Node.js system error code. Add
 * new cross-layer error contracts here.
 */

// ─── Node Error (for catch blocks) ───────────────────────────────────

/**
 * Extension of standard Error containing optional Node.js error code (e.g. `'ENOENT'`, `'ECONFLICT'`).
 */
export interface NodeError extends Error {
  /** System error code */
  code?: string;
}
