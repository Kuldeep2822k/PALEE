/**
 * PALEE shared types — per-user configuration.
 *
 * @remarks
 * The on-disk `config.json` contract. Add new configuration fields here.
 */

// ─── Config ──────────────────────────────────────────────────────────

/**
 * Per-user configuration, read from `$PALEE_CONFIG_DIR/config.json` when that
 * override is set and otherwise from the platform default —
 * `%LOCALAPPDATA%\palee\config.json` on Windows, `~/.config/palee/config.json`
 * elsewhere. Neither default is machine-wide: both sit under the current user's
 * profile, so two accounts on one machine keep separate vaults and credentials.
 * Resolution lives in `getConfigPath()`.
 */
export interface PaleeConfig {
  /** Absolute path to the active Obsidian vault */
  vaultPath?: string;
  /** AI backend provider (e.g., 'gemini', 'openai') */
  aiProvider?: string;
  /** Specific LLM model identifier */
  model?: string;
  /** OpenAI-compatible endpoint of the configured provider (e.g., `https://opencode.ai/zen/v1`) */
  baseUrl?: string;
  /**
   * Whether the first-run privacy notice has been acknowledged (#636 AC#7).
   *
   * @remarks
   * Preflight sends a real request, so the notice must be shown *before* it, not
   * after. This flag and {@link PaleeConfig.aiPrivacyNoticeOrigin} are the single
   * source of that state: no feature may add its own notice field or ordering rule.
   */
  aiPrivacyNoticeSeen?: boolean;
  /** The endpoint origin the notice was acknowledged for, so a new provider re-prompts. */
  aiPrivacyNoticeOrigin?: string;
  /**
   * Provider credential, stored as plaintext at rest in the config file, which is
   * written `0600` and whose value `palee config show` never prints.
   */
  apiKey?: string;
}
