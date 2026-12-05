/**
 * Canonical inline mention wire format for TideHand Desktop, Mobile, and Host.
 *
 * Format:
 * - Standard: `@[Label](kind:id)`
 * - URI-encoded fallback (when label or id contains delimiters/newlines):
 *   `@[encodeURIComponent(Label)](kind+uri:encodeURIComponent(id))`
 *
 * Fully backward-compatible with existing group chat `@[DisplayName](bot:<botId>)`
 * messages and plain-text `@all` / `@everyone` / localized group broadcast aliases.
 */

export const MENTION_KINDS = ['bot', 'all', 'file', 'dir', 'attachment', 'skill', 'flow', 'session'] as const;
export type MentionKind = (typeof MENTION_KINDS)[number];

export interface ParsedMentionToken {
  kind: MentionKind;
  id: string;
  label: string;
  start: number;
  end: number;
  raw: string;
}

export type MentionTextSegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'mention';
      mentionKind: MentionKind;
      id: string;
      label: string;
      text: string;
      /** Legacy alias kept for group chat consumers. */
      botId?: string;
    };

export interface StructuredContextRef {
  kind: Exclude<MentionKind, 'all' | 'attachment'>;
  id: string;
  label: string;
}

const MENTION_KIND_SET = new Set<string>(MENTION_KINDS);

/** Matches `@[Label](kind:id)` and `@[EncodedLabel](kind+uri:EncodedId)`. */
export const WIRE_MENTION_TOKEN_RE =
  /@\[([^\]]{1,240})\]\((bot|all|file|dir|attachment|skill|flow|session)(\+uri)?:([^)\r\n]{1,512})\)/g;

/** Matches standalone `@all` / `@everyone` / CJK broadcast aliases (Unicode-escaped). */
export const ALL_BROADCAST_RE =
  /(?:^|[\s,\uff0c\u3001;\uff1b(\uff08[\u3010])(@(?:all|everyone|\u6240\u6709\u4eba|\u5168\u4f53))(?=$|[\s,\uff0c.\u3002!\uff01?\uff1f:\uff1a;\uff1b)\uff09\]\u3011])/giu;

function needsUriEncoding(label: string, id: string): boolean {
  return /[[\]\r\n]/.test(label) || /[)\s\r\n]/.test(id) || id.includes('%');
}

function encodeWirePart(raw: string): string {
  return encodeURIComponent(raw).replace(/[()[\]]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Formats a single structured mention wire token. */
export function formatMentionToken(kind: MentionKind, id: string, label: string): string {
  if (kind === 'all') return '@all';
  const cleanLabel = label.trim() || id;
  const cleanId = id.trim();
  if (!cleanId) return `@${cleanLabel}`;
  if (needsUriEncoding(cleanLabel, cleanId)) {
    return `@[${encodeWirePart(cleanLabel)}](${kind}+uri:${encodeWirePart(cleanId)})`;
  }
  return `@[${cleanLabel}](${kind}:${cleanId})`;
}

/** Parses all structured `@[Label](kind:id)` wire tokens in appearance order. */
export function parseMentionTokens(raw: string): ParsedMentionToken[] {
  if (!raw?.includes('@[')) return [];
  const tokens: ParsedMentionToken[] = [];
  for (const match of raw.matchAll(WIRE_MENTION_TOKEN_RE)) {
    const rawLabel = match[1] ?? '';
    const kind = match[2] as MentionKind;
    const encoded = match[3] === '+uri';
    const rawId = match[4] ?? '';
    if (!MENTION_KIND_SET.has(kind)) continue;
    const label = encoded ? safeDecodeUri(rawLabel) : rawLabel;
    const id = encoded ? safeDecodeUri(rawId) : rawId;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    tokens.push({
      kind,
      id,
      label: label || id,
      start,
      end,
      raw: match[0],
    });
  }
  return tokens;
}

/** Converts structured mention wire tokens into clean human-readable `@Label` text. */
export function renderMentionDisplayText(raw: string): string {
  if (!raw?.includes('@[')) return raw;
  return raw.replace(WIRE_MENTION_TOKEN_RE, (_full, rawLabel: string, kind: string, uriFlag: string | undefined) => {
    const label = uriFlag === '+uri' ? safeDecodeUri(rawLabel) : rawLabel;
    if (kind === 'all') return '@all';
    return `@${label}`;
  });
}

/**
 * Splits a wire message string into plain text and typed mention chip segments
 * for uniform rendering in Desktop and Mobile message bubbles.
 */
export function splitMentionSegments(raw: string, options?: { highlightAllBroadcast?: boolean }): MentionTextSegment[] {
  if (!raw) return [];
  const tokens = parseMentionTokens(raw);
  const segments: MentionTextSegment[] = [];
  let cursor = 0;

  const pushPlain = (chunk: string) => {
    if (!chunk) return;
    if (!options?.highlightAllBroadcast || !chunk.includes('@')) {
      segments.push({ kind: 'text', text: chunk });
      return;
    }
    let last = 0;
    for (const match of chunk.matchAll(ALL_BROADCAST_RE)) {
      const fullStart = match.index ?? 0;
      const tokenText = match[1] ?? '@all';
      const tokenOffset = match[0].lastIndexOf(tokenText);
      const start = fullStart + Math.max(0, tokenOffset);
      const end = start + tokenText.length;
      if (start > last) {
        segments.push({ kind: 'text', text: chunk.slice(last, start) });
      }
      segments.push({
        kind: 'mention',
        mentionKind: 'all',
        id: '__all__',
        label: tokenText.slice(1),
        text: tokenText,
      });
      last = end;
    }
    if (last < chunk.length) {
      segments.push({ kind: 'text', text: chunk.slice(last) });
    }
  };

  for (const token of tokens) {
    if (token.start > cursor) {
      pushPlain(raw.slice(cursor, token.start));
    }
    segments.push({
      kind: 'mention',
      mentionKind: token.kind,
      id: token.id,
      label: token.label,
      text: token.kind === 'all' ? '@all' : `@${token.label}`,
      ...(token.kind === 'bot' ? { botId: token.id } : {}),
    });
    cursor = token.end;
  }

  if (cursor < raw.length) {
    pushPlain(raw.slice(cursor));
  }
  return segments;
}

/** Extracts deduplicated non-`all` structured references from wire text + explicit tray refs. */
export function collectUniqueContextRefs(
  wireText: string,
  extraRefs: readonly StructuredContextRef[] = [],
): StructuredContextRef[] {
  const seen = new Set<string>();
  const result: StructuredContextRef[] = [];
  const push = (ref: StructuredContextRef) => {
    const key = `${ref.kind}:${ref.id}`;
    if (!ref.id.trim() || seen.has(key)) return;
    seen.add(key);
    result.push({ kind: ref.kind, id: ref.id.trim(), label: ref.label.trim() || ref.id.trim() });
  };
  for (const token of parseMentionTokens(wireText)) {
    if (token.kind === 'all' || token.kind === 'attachment') continue;
    push({ kind: token.kind, id: token.id, label: token.label });
  }
  for (const ref of extraRefs) {
    push(ref);
  }
  return result;
}
