import { joinDecodedPieces } from '../dictation/local-segments';

export interface TimestampedTranscriptSegment {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

const CJK_SENTENCE_END_RE = /[。！？]$/;
const ASCII_STRONG_END_RE = /[!?]$/;
const TOKEN_PAUSE_SPLIT_SECONDS = 0.65;
const MIN_PAUSE_SPLIT_CHARS = 6;
const MIN_PAUSE_SPLIT_DURATION_SECONDS = 2.0;

/**
 * Formats a sequence of raw sherpa-onnx tokens (which may contain SentencePiece `▁`
 * word-boundary prefixes or BPE leading spaces) into clean natural prose.
 */
function renderSherpaTokenRun(rawTokens: readonly string[]): string {
  const pieces: string[] = [];
  let current = '';
  for (const raw of rawTokens) {
    if (!raw) continue;
    // Strip SenseVoice special control tags like `<|zh|>`, `<|NEUTRAL|>`, `<|Speech|>`.
    if (/^<\|[^|]+\|>$/.test(raw.trim())) continue;
    const hasWordStart = raw.startsWith('▁') || raw.startsWith(' ');
    const cleaned = raw.replace(/^▁+/, '').trim();
    if (!cleaned) continue;
    if (hasWordStart) {
      if (current) pieces.push(current);
      current = cleaned;
    } else if (
      /^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af，。！？；：、,.!?;:]$/.test(cleaned)
    ) {
      if (current) {
        pieces.push(current);
        current = '';
      }
      pieces.push(cleaned);
    } else {
      current += cleaned;
    }
  }
  if (current) pieces.push(current);
  return joinDecodedPieces(pieces)
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

function isGuardedPeriodBoundary(currentToken: string, nextToken: string | undefined): boolean {
  if (!currentToken.endsWith('.')) return false;
  // Avoid breaking decimals or abbreviations like `3.14`, `v1.2`, `e.g.`, `Dr.`
  if (/\d\.$/.test(currentToken)) return false;
  if (/^(?:mr|mrs|ms|dr|prof|st|vs|etc|eg|ie|fig|no)\.$/i.test(currentToken.replace(/^▁+/, '').trim())) {
    return false;
  }
  if (!nextToken) return true;
  return nextToken.startsWith('▁') || nextToken.startsWith(' ') || /^[\u4e00-\u9fff]/.test(nextToken);
}

/**
 * Splits `sherpa-onnx-offline` token arrays + per-token timestamps into sentence-level
 * `[mm:ss]` segments by cutting on sentence-ending punctuation (`。！？!?` / guarded `.`)
 * and inter-token silence pauses `>= 0.65s`.
 */
export function splitSherpaTokensIntoSentences(
  tokens: readonly string[],
  timestamps: readonly number[],
  chunkOffsetSec: number,
  chunkDurationSec?: number,
): TimestampedTranscriptSegment[] {
  if (tokens.length === 0 || tokens.length !== timestamps.length) return [];

  const safeOffset = Number.isFinite(chunkOffsetSec) ? Math.max(0, chunkOffsetSec) : 0;
  const safeDuration =
    typeof chunkDurationSec === 'number' && Number.isFinite(chunkDurationSec)
      ? Math.max(0, chunkDurationSec)
      : undefined;

  const segments: TimestampedTranscriptSegment[] = [];
  let bufTokens: string[] = [];
  let bufStartTs: number | null = null;
  let lastTs = 0;

  const flush = (endTs: number) => {
    if (bufTokens.length === 0 || bufStartTs === null) return;
    const text = renderSherpaTokenRun(bufTokens);
    if (text) {
      const safeEndTs = Number.isFinite(endTs) ? Math.max(bufStartTs, endTs) : bufStartTs;
      const startSeconds = Math.max(0, safeOffset + bufStartTs);
      const endSeconds = Math.max(startSeconds, safeOffset + safeEndTs);
      segments.push({ startSeconds, endSeconds, text });
    }
    bufTokens = [];
    bufStartTs = null;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const rawTs = timestamps[i];
    const finiteNonNegTs = typeof rawTs === 'number' && Number.isFinite(rawTs) ? Math.max(0, rawTs) : lastTs;
    const ts = Math.max(lastTs, finiteNonNegTs);
    if (/^<\|[^|]+\|>$/.test(tok.trim())) continue;

    if (bufStartTs !== null && ts - lastTs >= TOKEN_PAUSE_SPLIT_SECONDS) {
      const candidateText = renderSherpaTokenRun(bufTokens);
      const nonSpaceChars = candidateText.replace(/\s+/g, '').length;
      if (nonSpaceChars >= MIN_PAUSE_SPLIT_CHARS || ts - bufStartTs >= MIN_PAUSE_SPLIT_DURATION_SECONDS) {
        flush(lastTs);
      }
    }

    if (bufStartTs === null) bufStartTs = ts;
    bufTokens.push(tok);
    lastTs = ts;

    const cleanTok = tok.replace(/^▁+/, '').trim();
    const nextTok = tokens[i + 1];
    const endsSentence =
      CJK_SENTENCE_END_RE.test(cleanTok) || ASCII_STRONG_END_RE.test(cleanTok) || isGuardedPeriodBoundary(tok, nextTok);

    if (endsSentence) {
      const rawNextTs = nextTok !== undefined ? timestamps[i + 1] : undefined;
      const nextTs = typeof rawNextTs === 'number' && Number.isFinite(rawNextTs) ? Math.max(ts, rawNextTs) : ts;
      flush(nextTs);
    }
  }

  const finalEnd = safeDuration !== undefined ? Math.max(lastTs, safeDuration) : lastTs;
  flush(finalEnd);
  return segments;
}

/**
 * Splits a plain transcript string (when an ASR model returns text without token/segment
 * timestamps) into sentence-level segments with proportional timestamp interpolation across
 * `[chunkStartSec, chunkEndSec]`. Single-sentence inputs always stay 1:1 (zero over-splitting).
 */
export function splitPlainTranscriptIntoInterpolatedSentences(
  rawText: string,
  chunkStartSec: number,
  chunkEndSec: number,
): TimestampedTranscriptSegment[] {
  const cleaned = rawText.trim();
  if (!cleaned) return [];
  const safeStart = Number.isFinite(chunkStartSec) ? Math.max(0, chunkStartSec) : 0;
  const safeEnd = Number.isFinite(chunkEndSec) ? Math.max(safeStart, chunkEndSec) : safeStart;

  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    const next = cleaned[i + 1];
    let split = false;
    if (ch === '。' || ch === '！' || ch === '？') {
      split = true;
    } else if (ch === '!' || ch === '?') {
      if (next === undefined || /\s/.test(next)) split = true;
    } else if (ch === '.') {
      const prev = cleaned[i - 1] ?? '';
      const isDecimal = /\d/.test(prev) && next !== undefined && /\d/.test(next);
      const beforeWord = cleaned.slice(Math.max(start, i - 6), i + 1).toLowerCase();
      const isAbbrev = /(?:^|\s)(?:mr|mrs|ms|dr|prof|st|vs|etc|e\.g|i\.e|fig|no)\.$/.test(beforeWord);
      if (!isDecimal && !isAbbrev && (next === undefined || /\s/.test(next))) {
        split = true;
      }
    }
    if (split) {
      const piece = cleaned.slice(start, i + 1).trim();
      if (piece) sentences.push(piece);
      start = i + 1;
    }
  }
  const tail = cleaned.slice(start).trim();
  if (tail) sentences.push(tail);

  if (sentences.length <= 1) {
    return [{ startSeconds: safeStart, endSeconds: safeEnd, text: cleaned }];
  }

  const totalWeight = sentences.reduce((acc, s) => acc + Math.max(1, s.replace(/\s+/g, '').length), 0);
  const span = safeEnd - safeStart;
  const out: TimestampedTranscriptSegment[] = [];
  let accWeight = 0;
  for (const sentence of sentences) {
    const w = Math.max(1, sentence.replace(/\s+/g, '').length);
    const segStart = safeStart + (span * accWeight) / totalWeight;
    accWeight += w;
    const segEnd = safeStart + (span * accWeight) / totalWeight;
    out.push({ startSeconds: segStart, endSeconds: segEnd, text: sentence });
  }
  return out;
}
