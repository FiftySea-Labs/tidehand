const SAFE_FENCE_HEADER_RE = /^\s*(```[A-Za-z0-9_+-]{0,32}|~~~[A-Za-z0-9_+-]{0,32})\s*$/;
const FENCE_LINE_RE = /^\s*(```|~~~)/;

export interface ChannelTextChunkOptions {
  /** Maximum UTF-16 length per chunk (never splitting a surrogate pair). */
  maxChars?: number;
  /** Optional maximum UTF-8 byte length per chunk. */
  maxUtf8Bytes?: number;
}

/**
 * Slices a UTF-16 prefix from `text` without splitting Unicode surrogate pairs,
 * respecting both `maxChars` (UTF-16 code units) and optional `maxUtf8Bytes`.
 */
function takeSafePrefix(text: string, maxChars: number, maxUtf8Bytes?: number): { prefix: string; nextOffset: number } {
  let offset = 0;
  let bytes = 0;
  for (const cp of text) {
    const cpLen = cp.length;
    const cpBytes = maxUtf8Bytes !== undefined ? Buffer.byteLength(cp, 'utf8') : 0;
    if (offset > 0 && (offset + cpLen > maxChars || (maxUtf8Bytes !== undefined && bytes + cpBytes > maxUtf8Bytes))) {
      break;
    }
    offset += cpLen;
    bytes += cpBytes;
    if (offset >= maxChars || (maxUtf8Bytes !== undefined && bytes >= maxUtf8Bytes)) {
      break;
    }
  }
  return { prefix: text.slice(0, offset), nextOffset: offset };
}

function sliceByLimits(text: string, maxChars: number, maxUtf8Bytes?: number): { head: string; tail: string } {
  const fitsChars = text.length <= maxChars;
  const fitsBytes = maxUtf8Bytes === undefined || Buffer.byteLength(text, 'utf8') <= maxUtf8Bytes;
  if (fitsChars && fitsBytes) return { head: text, tail: '' };

  const { prefix: candidate, nextOffset } = takeSafePrefix(text, maxChars, maxUtf8Bytes);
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

  const head = candidate.trimEnd();
  const tail = text.slice(nextOffset).trimStart();
  if (!head) {
    // Whitespace-only prefix guard: advance strictly past the candidate window to avoid stalling.
    const trimmedRest = text.slice(nextOffset).trimStart();
    return { head: candidate, tail: trimmedRest };
  }
  return { head, tail };
}

/**
 * Splits IM outbound text safely along Unicode codepoint boundaries while honoring
 * character and optional UTF-8 byte caps, and cleanly closing/reopening fenced code
 * blocks across chunk boundaries.
 */
export function chunkChannelText(rawText: string, options: ChannelTextChunkOptions = {}): string[] {
  const normalized = rawText.trim();
  if (!normalized) return [];

  const maxChars = Math.max(64, Math.floor(options.maxChars ?? Number.MAX_SAFE_INTEGER));
  const maxUtf8Bytes = options.maxUtf8Bytes !== undefined ? Math.max(128, Math.floor(options.maxUtf8Bytes)) : undefined;

  const chunks: string[] = [];
  let remaining = normalized;
  let openFence: { header: string; marker: string } | null = null;

  while (remaining.length > 0) {
    const prefix = openFence ? `${openFence.header}\n` : '';
    const closingOverheadChars = 6; // "\n```" + safety margin
    const closingOverheadBytes = 8;
    const budgetChars = Math.max(32, maxChars - prefix.length - closingOverheadChars);
    const budgetBytes =
      maxUtf8Bytes !== undefined
        ? Math.max(64, maxUtf8Bytes - Buffer.byteLength(prefix, 'utf8') - closingOverheadBytes)
        : undefined;

    const prevLen = remaining.length;
    const { head, tail } = sliceByLimits(remaining, budgetChars, budgetBytes);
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
      piece = `${piece}\n${fenceState.marker}`;
      openFence = fenceState;
    } else {
      openFence = null;
    }

    const trimmedPiece = piece.trim();
    if (trimmedPiece) chunks.push(trimmedPiece);

    if (tail.length >= prevLen) {
      // Defensive termination guard if tail failed to shrink.
      break;
    }
    remaining = tail;
  }

  return chunks;
}
