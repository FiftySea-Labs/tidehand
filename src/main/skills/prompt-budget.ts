/**
 * Startup Skill prompt budget guards.
 *
 * Ensures Skill catalog descriptions injected into system prompts (both TideHand's
 * own catalog index and Pi's `<available_skills>` XML blocks) are truncated cleanly
 * by Unicode code points at natural boundaries without splitting surrogate pairs or
 * XML entities, and remain bounded by an aggregate startup description budget.
 */

export const MAX_SKILL_DESCRIPTION_CODEPOINTS = 160;
export const MAX_SKILL_CATALOG_DESCRIPTION_CHARS = 4_800;

const XML_ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const XML_ENTITY_RE = /&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos);/giu;
const NATURAL_BOUNDARY_RE = /[。；！？.!?;,\s]/u;

function decodeXmlEntities(value: string): string {
  return value.replace(XML_ENTITY_RE, (match, entity: string) => {
    if (entity[0] === '#') {
      const hex = entity[1]?.toLowerCase() === 'x';
      const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (
        Number.isSafeInteger(codePoint) &&
        codePoint >= 0 &&
        codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return String.fromCodePoint(codePoint);
      }
      return match;
    }
    return XML_ENTITY_MAP[entity.toLowerCase()] ?? match;
  });
}

function encodeXmlEntities(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

/**
 * Truncates a plain-text Skill description to at most `maxCodePoints` Unicode code
 * points (including the trailing `…`), preferring a natural punctuation or whitespace
 * boundary at or after 60% of the limit and never splitting surrogate pairs.
 */
export function truncateSkillDescription(raw: string, maxCodePoints = MAX_SKILL_DESCRIPTION_CODEPOINTS): string {
  const normalized = raw.replace(/\s+/gu, ' ').trim();
  if (!normalized || maxCodePoints <= 0) return '';
  const codePoints = Array.from(normalized);
  if (codePoints.length <= maxCodePoints) return normalized;
  const contentLimit = Math.max(0, maxCodePoints - 1);
  const minBoundary = Math.ceil(maxCodePoints * 0.6);
  let end = contentLimit;
  for (let index = contentLimit; index >= minBoundary; index -= 1) {
    if (NATURAL_BOUNDARY_RE.test(codePoints[index - 1] ?? '')) {
      end = index;
      break;
    }
  }
  let prefix = codePoints.slice(0, end).join('').replace(/\s+$/u, '');
  if (!prefix) {
    prefix = codePoints.slice(0, contentLimit).join('');
  }
  return `${prefix}…`;
}

/**
 * Bounds `<description>...</description>` elements strictly inside `<available_skills>`
 * XML blocks (e.g. Pi's native startup prompt) by Unicode code points, decoding and
 * re-escaping XML entities safely so neither entities nor surrogate pairs are ever split.
 *
 * Returns `undefined` when no description exceeds `limit` or no `<available_skills>`
 * block is present.
 */
export function limitSkillPromptDescriptions(
  systemPrompt: string,
  limit = MAX_SKILL_DESCRIPTION_CODEPOINTS,
): string | undefined {
  if (typeof systemPrompt !== 'string' || !systemPrompt.includes('<available_skills')) {
    return undefined;
  }
  const truncateXmlValue = (rawXmlValue: string): string => {
    const decoded = decodeXmlEntities(rawXmlValue).replace(/\s+/gu, ' ').trim();
    const codePoints = Array.from(decoded);
    if (codePoints.length <= limit) return rawXmlValue;
    return encodeXmlEntities(truncateSkillDescription(decoded, limit));
  };
  let changed = false;
  const limited = systemPrompt.replace(
    /<available_skills\b[^>]*>(?:(?!<available_skills\b)[\s\S])*?<\/available_skills>/gu,
    (block) =>
      block.replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gu, (skill) =>
        skill.replace(
          /(<description\b[^>]*>)([\s\S]*?)(<\/description>)/gu,
          (match, open: string, value: string, close: string) => {
            const replacement = truncateXmlValue(value);
            if (replacement === value) return match;
            changed = true;
            return `${open}${replacement}${close}`;
          },
        ),
      ),
  );
  return changed ? limited : undefined;
}
