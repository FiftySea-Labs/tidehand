import { renderMentionDisplayText } from '@tidehand/composer-kit';
import { DEFAULT_SESSION_TITLE, type SessionTitleSource } from '@tidehand/remote-protocol';

export const AUTO_TITLE_MAX_CHARS = 40;
export const PLACEHOLDER_CJK_MAX_CHARS = 22;
export const PLACEHOLDER_LATIN_MAX_CHARS = 38;
export const DELEGATION_TITLE_MAX_CHARS = 32;

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u;
const LEADING_MENTION_RE = /^(?:@(?:"[^"]+"|[^\s@:：,，;；]+)\s*[:：,，]?\s*)+/u;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((?:[^)]+)\)/gu;
const URL_SCHEME_RE = /\bhttps?:\/\/(?:www\.)?/giu;
const WRAP_QUOTES_RE = /^(["'`「『“‘《【]+)(.+?)(["'`」』”’》】]+)$/u;
const TRAILING_PUNCT_RE = /[.。!！?？:：;；,，、~～]+$/u;
const MULTILINE_RE = /[\r\n\u2028\u2029]/u;
const CODE_FENCE_RE = /```/u;
const MD_HEADING_RE = /^#{1,6}\s/u;

const META_PREFIX_RE =
  /^(?:(?:title|session title|chat title|conversation title|topic|summary|here(?:'s| is)(?: the| a)?(?: concise| short)? title|suggested title|标题|对话标题|会话标题|主题|摘要|以下是标题|为您生成(?:的)?标题|根据对话(?:内容)?)\s*[:：\-—]?)\s*/iu;

const ROLE_LABEL_RE = /^(?:user|assistant|system|bot|human|用户|助手|系统)\s*[:：]\s*/iu;

const INSTRUCTION_ECHO_RES: readonly RegExp[] = [
  /generate a concise/iu,
  /output only a single json/iu,
  /conversation_excerpt/iu,
  /treat everything inside/iu,
  /生成.*?(?:简洁|简短).*?标题/u,
  /只输出.*?(?:标题|json)/iu,
];

const SYSTEM_FALLBACK_PROMPTS = new Set([
  'please inspect the referenced context.',
  'please inspect the attached files.',
  'please inspect the attached file.',
  'please inspect the attachments.',
]);

const LOW_SIGNAL_GREETINGS = new Set([
  'hi',
  'hello',
  'hey',
  'yo',
  'sup',
  'ping',
  'test',
  'testing',
  'ok',
  'okay',
  'thanks',
  'thank you',
  'help',
  'start',
  'continue',
  '你好',
  '您好',
  '在吗',
  '在么',
  '在不在',
  '嗨',
  '哈喽',
  '你好呀',
  '你好啊',
  '早',
  '早上好',
  '晚上好',
  '下午好',
  '测试',
  '测试一下',
  '试一下',
  '帮我看看',
  '帮我一下',
  '帮个忙',
  '帮我个忙',
  '继续',
  '好的',
  '收到',
  '谢谢',
]);

/**
 * Truncates text cleanly by Unicode code points so surrogate pairs / emojis are never split.
 */
export function truncateByCodePoints(input: string, maxChars: number): string {
  const chars = Array.from(input);
  if (chars.length <= maxChars) return input;
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join('')
    .trimEnd()}…`;
}

/**
 * Computes whether the string is predominantly CJK (used to pick tighter visual length budgets).
 */
export function isMostlyCjk(text: string): boolean {
  let cjk = 0;
  let total = 0;
  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    total += 1;
    if (CJK_CHAR_RE.test(ch)) cjk += 1;
  }
  return total > 0 && cjk / total >= 0.35;
}

/**
 * Strips mention wire encoding, Markdown syntax, URL schemes, and collapses whitespace
 * into a clean single-line candidate string.
 */
export function sanitizeTitleText(raw: string, options?: { stripLeadingMentions?: boolean }): string {
  if (!raw) return '';
  let text = renderMentionDisplayText(raw);
  // Strip fenced code blocks first so pasted code/JSON snippets do not eclipse the user's question.
  const withoutFences = text.replace(/```[\s\S]*?```/gu, '\n');
  const pickFirstLine = (src: string) =>
    src
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('```')) ?? '';
  text = pickFirstLine(withoutFences) || pickFirstLine(text);
  if (!text) return '';
  if (options?.stripLeadingMentions) {
    text = text.replace(LEADING_MENTION_RE, '').trim();
  }
  text = text
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^[-*+]\s+/u, '')
    .replace(/^>\s+/u, '')
    .replace(/[*_`~]+/gu, '')
    .replace(URL_SCHEME_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return text;
}

/**
 * Detects trivial short greetings or low-information probes so L2 LLM titling can
 * defer until a substantive topic appears instead of locking a multi-turn session to "你好".
 */
export function isLowSignalGreeting(raw: string): boolean {
  const cleaned = sanitizeTitleText(raw, { stripLeadingMentions: true })
    .replace(/[.。!！?？,，、~～\s]+/gu, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return true;
  if (SYSTEM_FALLBACK_PROMPTS.has(cleaned) || SYSTEM_FALLBACK_PROMPTS.has(`${cleaned}.`)) return true;
  if (LOW_SIGNAL_GREETINGS.has(cleaned)) return true;
  const compact = cleaned.replace(/\s+/gu, '');
  if (LOW_SIGNAL_GREETINGS.has(compact)) return true;
  // Pure punctuation or 1-character non-informative probes (e.g. "?", "1").
  const codePoints = Array.from(compact);
  if (codePoints.length <= 1) return true;
  return false;
}

export interface PlaceholderTitleInput {
  text?: string;
  attachmentNames?: readonly string[];
  cardLabel?: string;
  locationLabel?: string;
  referencedFileNames?: readonly string[];
  stripLeadingMentions?: boolean;
  fallback?: string;
}

export interface PlaceholderTitleResult {
  title: string;
  hasProse: boolean;
  isLowSignal: boolean;
}

/**
 * Derives a clean, zero-latency synchronous L1 placeholder title from the first user message.
 */
export function derivePlaceholderTitle(input: PlaceholderTitleInput): PlaceholderTitleResult {
  const fallback = input.fallback ?? DEFAULT_SESSION_TITLE;
  const cleanedProse = sanitizeTitleText(input.text ?? '', {
    stripLeadingMentions: input.stripLeadingMentions,
  });
  const lowerProse = cleanedProse.toLowerCase();
  const isSystemFallback = !cleanedProse || SYSTEM_FALLBACK_PROMPTS.has(lowerProse);

  if (!isSystemFallback) {
    const cap = isMostlyCjk(cleanedProse) ? PLACEHOLDER_CJK_MAX_CHARS : PLACEHOLDER_LATIN_MAX_CHARS;
    const stripped = cleanedProse.replace(TRAILING_PUNCT_RE, '').trim() || cleanedProse;
    return {
      title: truncateByCodePoints(stripped, cap),
      hasProse: true,
      isLowSignal: isLowSignalGreeting(cleanedProse),
    };
  }

  const firstAttachment = input.attachmentNames?.map((name) => name.trim()).find(Boolean);
  if (firstAttachment) {
    const base = firstAttachment.split(/[\\/]/u).pop() ?? firstAttachment;
    return {
      title: truncateByCodePoints(base, PLACEHOLDER_LATIN_MAX_CHARS),
      hasProse: false,
      isLowSignal: true,
    };
  }

  const cardLabel = sanitizeTitleText(input.cardLabel ?? '');
  if (cardLabel) {
    const cap = isMostlyCjk(cardLabel) ? PLACEHOLDER_CJK_MAX_CHARS : PLACEHOLDER_LATIN_MAX_CHARS;
    return {
      title: truncateByCodePoints(cardLabel, cap),
      hasProse: true,
      isLowSignal: false,
    };
  }

  const locationLabel = sanitizeTitleText(input.locationLabel ?? '');
  if (locationLabel) {
    const cap = isMostlyCjk(locationLabel) ? PLACEHOLDER_CJK_MAX_CHARS : PLACEHOLDER_LATIN_MAX_CHARS;
    return {
      title: truncateByCodePoints(locationLabel, cap),
      hasProse: false,
      isLowSignal: true,
    };
  }

  const firstRef = input.referencedFileNames?.map((name) => name.trim()).find(Boolean);
  if (firstRef) {
    const base = firstRef.split(/[\\/]/u).pop() ?? firstRef;
    return {
      title: truncateByCodePoints(base, PLACEHOLDER_LATIN_MAX_CHARS),
      hasProse: false,
      isLowSignal: true,
    };
  }

  return { title: fallback, hasProse: false, isLowSignal: true };
}

/**
 * Computes deduplicated lineage fork titles (`Base Title #2`, `#3`, ...) while stripping
 * legacy `(Fork)` suffixes and prior auto-generated `#N` numbers.
 */
export function resolveForkLineageTitle(
  sourceTitle: string,
  sourceTitleSource: SessionTitleSource | undefined,
  existingTitles: readonly string[],
  fallbackRoot = DEFAULT_SESSION_TITLE,
): string {
  let root = (sourceTitle || '').trim();
  // Strip repeated legacy `(Fork)` suffixes.
  root = root.replace(/(?:\s*\(Fork\))+$/iu, '').trim();
  // Strip trailing `#N` only when branching from a fork-lineage title or untagged legacy title.
  if (!sourceTitleSource || sourceTitleSource === 'fork_default') {
    root = root.replace(/\s+#\d{1,4}$/u, '').trim();
  }
  if (!root) root = fallbackRoot;
  // Reserve room for ` #999` within 120 chars.
  root = truncateByCodePoints(root, 112);

  const escapedRoot = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffixRe = new RegExp(`^${escapedRoot}\\s+#(\\d{1,4})$`, 'iu');
  let maxNumber = 1;
  for (const existing of existingTitles) {
    const m = suffixRe.exec(existing.trim());
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > maxNumber) maxNumber = n;
    }
  }
  return `${root} #${maxNumber + 1}`;
}

function tryExtractJsonTitle(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = trimmed
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();
  const tryParse = (candidate: string): string | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>).title;
        if (typeof value === 'string') return value;
      }
    } catch {
      // Not valid JSON.
    }
    return null;
  };
  const direct = tryParse(fenced);
  if (direct !== null) return direct;
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return tryParse(fenced.slice(start, end + 1));
  }
  return null;
}

/**
 * Validates and sanitizes an LLM-generated title (accepting JSON `{"title":"..."}`
 * or clean single-line plain text). Rejects prompt echoes, multiline prose, code fences,
 * Markdown headings, role labels, and empty strings.
 */
export function validateGeneratedTitle(raw: string, maxChars = AUTO_TITLE_MAX_CHARS): string | null {
  if (typeof raw !== 'string') return null;
  const extracted = tryExtractJsonTitle(raw);
  let candidate = (extracted ?? raw).trim();
  if (!candidate) return null;

  if (CODE_FENCE_RE.test(candidate)) return null;
  if (MULTILINE_RE.test(candidate)) {
    // Only tolerate multiline if JSON extraction succeeded and yielded a clean single line;
    // otherwise reject chatty multi-line completions.
    return null;
  }
  if (MD_HEADING_RE.test(candidate)) return null;

  candidate = candidate.replace(/\s+/gu, ' ').trim();
  // Strip wrapping quotes iteratively (handles nested `「"..."」`).
  for (let i = 0; i < 3; i += 1) {
    const m = WRAP_QUOTES_RE.exec(candidate);
    if (!m) break;
    candidate = m[2]!.trim();
  }
  candidate = candidate.replace(/^["'`「『“‘《【]+|["'`」』”’》】]+$/gu, '').trim();

  if (ROLE_LABEL_RE.test(candidate)) return null;
  if (META_PREFIX_RE.test(candidate)) {
    const stripped = candidate.replace(META_PREFIX_RE, '').trim();
    if (!stripped) return null;
    candidate = stripped;
  }

  for (const re of INSTRUCTION_ECHO_RES) {
    if (re.test(candidate)) return null;
  }

  candidate = candidate.replace(TRAILING_PUNCT_RE, '').trim();
  if (!candidate) return null;
  if (isLowSignalGreeting(candidate)) return null;

  return truncateByCodePoints(candidate, maxChars);
}

/**
 * Formats a prefixed title such as `FlowName · Topic` or `ChannelName · Topic`
 * within a bounded character budget so the prefix never crowds out the topic.
 */
export function formatPrefixedSessionTitle(prefix: string, topic: string, maxChars = 48): string {
  const cleanPrefix = sanitizeTitleText(prefix);
  const cleanTopic = sanitizeTitleText(topic);
  if (!cleanPrefix) return truncateByCodePoints(cleanTopic, maxChars);
  if (!cleanTopic) return truncateByCodePoints(cleanPrefix, maxChars);
  const sep = ' · ';
  const maxPrefixChars = Math.min(18, Math.floor(maxChars * 0.4));
  const boundedPrefix = truncateByCodePoints(cleanPrefix, maxPrefixChars);
  const remaining = Math.max(8, maxChars - Array.from(boundedPrefix).length - sep.length);
  return `${boundedPrefix}${sep}${truncateByCodePoints(cleanTopic, remaining)}`;
}
