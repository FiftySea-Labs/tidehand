/**
 * Shared quiet-run token detection for `silentByDefault` automated BOT turns.
 *
 * Strictly scoped to automated runs (`schedule`, `proactive`, `webhook`) with
 * `silentByDefault: true`; never applied to ordinary interactive user conversations.
 */

const MAX_QUIET_TOKEN_CHARS = 32;

// Matches canonical `[[no-update]]` (repeated allowed).
const CANONICAL_NO_UPDATE_RE = /^(?:\s*\[\[no-update\]\]\s*)+$/i;

// Matches bracketed, parenthesized, HTML-comment, or snake/kebab-case quiet markers
// (e.g. `[NO_UPDATE]`, `(silent)`, `<!-- routine_no_update -->`, `no_update`, `no-update`),
// while deliberately NOT matching natural prose like `"No reply."` or `"Nothing changed."`.
const VARIANT_QUIET_MARKER_RE =
  /^(?:\[\s*(?:no[_-]?update|no[_-]?change|silent|nothing[_-]?new|routine[_-]?no[_-]?update)\s*\]|\(\s*(?:no[_-]?update|no[_-]?change|silent|routine[_-]?no[_-]?update)\s*\)|<!--\s*(?:no[_-]?update|no[_-]?change|silent|routine[_-]?no[_-]?update)\s*-->|(?:no[_-]update|no[_-]change|routine[_-]no[_-]update))$/i;

/**
 * Returns true if `text` is a quiet no-update sentinel.
 * When `allowVariants` is true (strictly `silentByDefault` automated runs),
 * also recognizes concise bracketed/comment/hyphenated quiet tokens <= 32 chars.
 */
export function isQuietNoUpdateText(text: string | undefined, allowVariants = false): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CANONICAL_NO_UPDATE_RE.test(trimmed)) return true;
  if (!allowVariants) return false;
  if (trimmed.length > MAX_QUIET_TOKEN_CHARS) return false;
  return VARIANT_QUIET_MARKER_RE.test(trimmed);
}

/**
 * Determines whether the initial streaming delta of a `silentByDefault` automated run
 * should be briefly buffered in case it completes into a quiet sentinel token.
 * Normal prose streams with 0ms delay.
 */
export function shouldHoldQuietStreamingStart(prefix: string): boolean {
  const trimmed = prefix.trimStart();
  if (!trimmed) return true;
  if (trimmed.length > MAX_QUIET_TOKEN_CHARS) return false;
  const first = trimmed[0];
  if (first === '[' || first === '(' || first === '<') return true;
  return /^(?:n|no|no[_-]|r|ro|rou|rout|routi|routin|routine[_-])/i.test(trimmed) && !/\s/.test(trimmed);
}
