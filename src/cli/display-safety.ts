import { TERMINAL_ACTIVE_CHARACTERS } from '../text-safety';

/**
 * Display sanitisation for vault-derived text.
 *
 * A cloned or shared vault can carry ANSI/OSC escape sequences in a note's
 * frontmatter `title` (or H1), and the CLI printed them straight to the
 * terminal: `plan`'s due list, `next`, `dashboard`, `progress`, `review`,
 * `assess`, `session` and `adopt` all interpolate a stored title into human
 * output. An escape sequence there can recolor or hide warnings, retitle the
 * window, or set the clipboard via OSC 52 (#565 P2-06).
 *
 * The character class is shared with the AI provider boundary
 * (`TERMINAL_ACTIVE_CHARACTERS`): C0 except tab/newline/carriage return, DEL,
 * the C1 range, and the bidi overrides and isolates that can reorder a rendered
 * line without being Cc. Whitespace-shaped controls (tab, newline, vertical tab,
 * form feed, carriage return) become a single space first: the loader trims a
 * title but does not collapse its interior newlines, and deleting them would
 * join words. `\p{Cf}` characters that shape legitimate text (ZWJ, ZWNJ) are
 * kept, so accented titles and emoji sequences survive.
 *
 * JSON output is unaffected: machine consumers are entitled to the stored value,
 * and `JSON.stringify` escapes the C0 characters that matter for the ANSI/OSC
 * vector.
 *
 * @param value - Text derived from a vault note or configuration
 * @returns The same text with terminal-actionable characters removed
 */
export function sanitizeForDisplay(value: string): string {
  return value
    .replace(/[\t\n\v\f\r]+/g, ' ')
    .replace(TERMINAL_ACTIVE_CHARACTERS, '');
}

/**
 * Sanitises multi-line vault text (a session's working memory) for the terminal.
 *
 * @param value - Text that is meant to be read line by line
 * @returns The text with line breaks and tabs preserved, everything else dropped
 *
 * @remarks
 * The single-line sanitizer collapses every whitespace control to a space, which
 * is right for a title and wrong for a body: it would flatten the working-memory
 * block into one paragraph. Line endings are normalised to `\n`, tabs are kept,
 * and every other Cc character — escape, BEL, the C1 range — is removed, as are
 * bidi overrides. A body still cannot emit a terminal command, but it keeps the
 * shape the learner wrote.
 */
export function sanitizeMultilineForDisplay(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(TERMINAL_ACTIVE_CHARACTERS, '');
}

/**
 * Renders a possibly-absent vault path for display.
 *
 * @param value - A vault-relative path that may be missing on the topic
 * @returns The path with terminal-actionable characters removed
 */
export function sanitizePathForDisplay(value: string | undefined): string {
  return sanitizeForDisplay(value ?? '');
}

/**
 * The display class plus the tab, line-feed and carriage-return controls: a path
 * is never meant to wrap a line, so those are escaped rather than kept.
 */
const PATH_ESCAPE_CHARACTERS = new RegExp(`[\\t\\n\\r]|${TERMINAL_ACTIVE_CHARACTERS.source}`, 'g');

/**
 * The character that introduces an escape: `\u001B` is written `<U+001B>`.
 *
 * @remarks
 * Deliberately not a backslash: a Windows path contains a separator before every
 * name, so a `\u001B` spelling can be forged by a directory that happens to be
 * called `u001B`, and closing that hole by doubling separators would garble every
 * path the notice prints. `<` cannot appear in a Windows file name at all, and on
 * POSIX — where it can — it is doubled below, so the spelling stays unambiguous on
 * both platforms.
 */
const ESCAPE_INTRODUCER = '<';

/** Spells one character the terminal would act on as `<U+001B>`. */
function escapeCharacter(character: string): string {
  const code = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
  return `${ESCAPE_INTRODUCER}U+${code}>`;
}

/**
 * Renders configuration-derived text — a vault or config path, or a refusal that
 * names one — with the characters a terminal acts on escaped, not dropped.
 *
 * @param value - A path or single-line diagnostic, or `undefined`
 * @returns The same text with every terminal-active character spelled as text
 *
 * @remarks
 * {@link sanitizeForDisplay} deletes what a terminal would act on, which is the
 * right trade for a note title and the wrong one for a string an operator
 * approves: `/vault` and `/vault<ESC>` both print as `/vault`, so a batch
 * confirmation cannot tell apart the two vaults it is choosing between while the
 * write itself uses the raw path (#548 A13). Escaping keeps the printed forms
 * distinct, and still puts no raw control character on the terminal or into a log
 * line. Unlike a title, a path must not wrap either, so line controls are escaped
 * here where {@link sanitizeForDisplay} would turn them into a space that a
 * filename can already contain.
 *
 * The introducer is doubled before any control is encoded, so a name that literally
 * reads `<U+001B>` keeps its own spelling and cannot pass for the byte it names.
 */
export function escapeForDisplay(value: string | undefined): string {
  return (value ?? '')
    .replaceAll(ESCAPE_INTRODUCER, ESCAPE_INTRODUCER + ESCAPE_INTRODUCER)
    .replace(PATH_ESCAPE_CHARACTERS, escapeCharacter);
}

/**
 * Serialises a machine-readable payload, escaping terminal-active characters in
 * the JSON text.
 *
 * @param value - The payload handed to `JSON.stringify`
 * @returns JSON text safe to print or pipe
 *
 * @remarks
 * `JSON.stringify` escapes C0, but not the C1 range or bidi controls: a vault
 * title carrying `U+009B` or `U+202E` would reach `--json` consumers raw and can
 * still drive a terminal that renders the output (INV-30). Serialise first, then
 * replace every remaining terminal-active character with a `\uXXXX` escape
 * **inside the JSON string**. `JSON.parse` recovers the original value, so a
 * filename or path reported by `--json` still opens the file on disk; only the
 * wire bytes change. Removing the character instead would silently alter machine
 * values (a session filename would no longer name its directory entry).
 */
export function stringifyMachineOutput(value: unknown): string {
  return JSON.stringify(value).replace(TERMINAL_ACTIVE_CHARACTERS, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}
