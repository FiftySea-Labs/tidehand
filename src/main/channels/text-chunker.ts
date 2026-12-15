const SAFE_FENCE_HEADER_RE = /^\s*(```[A-Za-z0-9_+-]{0,32}|~~~[A-Za-z0-9_+-]{0,32})\s*$/;
const FENCE_LINE_RE = /^\s*(```|~~~)/;

export interface ChannelTextChunkOptions {
  /** Maximum UTF-16 length per chunk (never splitting a surrogate pair). */
  maxChars?: number;
  /** Optional maximum UTF-8 byte length per chunk. */
  maxUtf8Bytes?: number;
  /** Optional maximum UTF-8 byte length of `JSON.stringify(chunk)` (guards against JSON escaping expansion). */
  maxJsonBytes?: number;
}

function jsonEscapedUtf8ByteLength(cp: string): number {
  if (cp.length === 1) {
    const code = cp.charCodeAt(0);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x0c ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09
    ) {
      return 2;
    }
    if (code < 0x20) return 6;
  }
  return Buffer.byteLength(cp, 'utf8');
}

/**
 * Slices a UTF-16 prefix from `text` without splitting Unicode surrogate pairs,
 * respecting `maxChars`, optional `maxUtf8Bytes`, and optional `maxJsonBytes`.
 */
function takeSafePrefix(
  text: string,
  maxChars: number,
  maxUtf8Bytes?: number,
  maxJsonBytes?: number,
): { prefix: string; nextOffset: number } {
  let offset = 0;
  let bytes = 0;
  let jsonBytes = 2; // opening and closing quotes of JSON.stringify(chunk)
  for (const cp of text) {
    const cpLen = cp.length;
    const cpBytes = maxUtf8Bytes !== undefined ? Buffer.byteLength(cp, 'utf8') : 0;
    const cpJsonBytes = maxJsonBytes !== undefined ? jsonEscapedUtf8ByteLength(cp) : 0;
    if (
      offset > 0 &&
      (offset + cpLen > maxChars ||
        (maxUtf8Bytes !== undefined && bytes + cpBytes > maxUtf8Bytes) ||
        (maxJsonBytes !== undefined && jsonBytes + cpJsonBytes > maxJsonBytes))
    ) {
      break;
    }
    offset += cpLen;
    bytes += cpBytes;
    jsonBytes += cpJsonBytes;
    if (
      offset >= maxChars ||
      (maxUtf8Bytes !== undefined && bytes >= maxUtf8Bytes) ||
      (maxJsonBytes !== undefined && jsonBytes >= maxJsonBytes)
    ) {
      break;
    }
  }
  return { prefix: text.slice(0, offset), nextOffset: offset };
}

function sliceByLimits(
  text: string,
  maxChars: number,
  maxUtf8Bytes?: number,
  maxJsonBytes?: number,
  preserveIndent = false,
): { head: string; tail: string } {
  const fitsChars = text.length <= maxChars;
  const fitsBytes = maxUtf8Bytes === undefined || Buffer.byteLength(text, 'utf8') <= maxUtf8Bytes;
  const fitsJson = maxJsonBytes === undefined || Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxJsonBytes;
  if (fitsChars && fitsBytes && fitsJson) return { head: text, tail: '' };

  const { prefix: candidate, nextOffset } = takeSafePrefix(text, maxChars, maxUtf8Bytes, maxJsonBytes);
  if (nextOffset >= text.length) return { head: text, tail: '' };

  const minSplit = Math.floor(candidate.length * 0.55);

  const paraIdx = candidate.lastIndexOf('\n\n');
  if (paraIdx >= minSplit) {
    return { head: text.slice(0, paraIdx).trimEnd(), tail: text.slice(paraIdx + 2).replace(/^\n+/u, '') };
  }

  const lineIdx = candidate.lastIndexOf('\n');
  if (lineIdx >= minSplit) {
    return { head: text.slice(0, lineIdx).trimEnd(), tail: text.slice(lineIdx + 1) };
  }

  if (!preserveIndent) {
    const sentenceMatch = /[。！？.!?;；]\s*/g;
    let lastSentenceEnd = -1;
    for (const match of candidate.matchAll(sentenceMatch)) {
      const end = (match.index ?? 0) + match[0].length;
      if (end >= minSplit) lastSentenceEnd = end;
    }
    if (lastSentenceEnd > 0) {
      return { head: text.slice(0, lastSentenceEnd).trimEnd(), tail: text.slice(lastSentenceEnd).trimStart() };
    }

    const spaceIdx = candidate.lastIndexOf(' ');
    if (spaceIdx >= minSplit) {
      return { head: text.slice(0, spaceIdx).trimEnd(), tail: text.slice(spaceIdx + 1).trimStart() };
    }
  }

  // Hard cut: preserve leading indentation in `tail` so indented code/blocks stay intact.
  const head = preserveIndent ? candidate : candidate.trimEnd();
  const tail = text.slice(nextOffset);
  if (!head) {
    return { head: candidate, tail: tail.trimStart() };
  }
  return { head, tail };
}

/**
 * Splits IM outbound text safely along Unicode codepoint boundaries while honoring
 * character, optional UTF-8 byte, and optional JSON-escaped byte caps, and cleanly
 * closing/reopening fenced code blocks across chunk boundaries.
 */
export function chunkChannelText(rawText: string, options: ChannelTextChunkOptions = {}): string[] {
  const normalized = rawText.replace(/^\n+/u, '').trimEnd();
  if (!normalized.trim()) return [];

  const maxChars = options.maxChars !== undefined ? Math.max(1, Math.floor(options.maxChars)) : Number.MAX_SAFE_INTEGER;
  const maxUtf8Bytes = options.maxUtf8Bytes !== undefined ? Math.max(4, Math.floor(options.maxUtf8Bytes)) : undefined;
  const maxJsonBytes = options.maxJsonBytes !== undefined ? Math.max(8, Math.floor(options.maxJsonBytes)) : undefined;

  const chunks: string[] = [];
  let remaining = normalized;
  let openFence: { header: string; marker: string } | null = null;

  while (remaining.length > 0) {
    const rawPrefix = openFence ? `${openFence.header}\n` : '';
    const closingOverheadChars = 4; // "\n```"
    const closingOverheadBytes = 4;
    const closingOverheadJsonBytes = 5; // "\\n```"
    const rawPrefixBytes = Buffer.byteLength(rawPrefix, 'utf8');
    const rawPrefixJsonBytes = rawPrefix ? Buffer.byteLength(JSON.stringify(rawPrefix), 'utf8') - 2 : 0;

    // Only wrap with fence open/close when the configured limits leave room for at least 1 char of body.
    const canWrapFence =
      rawPrefix.length + closingOverheadChars < maxChars &&
      (maxUtf8Bytes === undefined || rawPrefixBytes + closingOverheadBytes < maxUtf8Bytes) &&
      (maxJsonBytes === undefined || rawPrefixJsonBytes + closingOverheadJsonBytes + 2 < maxJsonBytes);

    const prefix = canWrapFence ? rawPrefix : '';
    const prefixBytes = canWrapFence ? rawPrefixBytes : 0;
    const prefixJsonBytes = canWrapFence ? rawPrefixJsonBytes : 0;
    const activeClosingChars = canWrapFence ? closingOverheadChars : 0;
    const activeClosingBytes = canWrapFence ? closingOverheadBytes : 0;
    const activeClosingJsonBytes = canWrapFence ? closingOverheadJsonBytes : 0;

    const budgetChars = Math.max(1, maxChars - prefix.length - activeClosingChars);
    const budgetBytes =
      maxUtf8Bytes !== undefined ? Math.max(4, maxUtf8Bytes - prefixBytes - activeClosingBytes) : undefined;
    const budgetJsonBytes =
      maxJsonBytes !== undefined ? Math.max(6, maxJsonBytes - prefixJsonBytes - activeClosingJsonBytes) : undefined;

    const prevLen = remaining.length;
    const preserveIndent = Boolean(openFence);
    const { head, tail } = sliceByLimits(remaining, budgetChars, budgetBytes, budgetJsonBytes, preserveIndent);
    let piece = prefix + head;

    let fenceState: { header: string; marker: string } | null = openFence;
    for (const line of head.split('\n')) {
      const fenceMatch = FENCE_LINE_RE.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        if (fenceState) {
          if (marker === fenceState.marker) {
            fenceState = null;
          }
        } else {
          const safeHeader = SAFE_FENCE_HEADER_RE.exec(line);
          fenceState = { header: safeHeader ? safeHeader[1]! : marker, marker };
        }
      }
    }

    if (tail.length > 0 && fenceState) {
      if (canWrapFence) {
        piece = `${piece}\n${fenceState.marker}`;
      }
      openFence = fenceState;
    } else {
      openFence = null;
    }

    const cleanedPiece = piece.replace(/^\n+/u, '').trimEnd();
    if (cleanedPiece.trim()) chunks.push(cleanedPiece);

    if (tail.length >= prevLen) {
      // Defensive termination guard if tail failed to shrink.
      break;
    }
    remaining = tail;
  }

  return chunks;
}
