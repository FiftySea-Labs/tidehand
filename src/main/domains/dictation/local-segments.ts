export const MAX_LOCAL_ASR_SEGMENT_SECONDS = 28;
const PAUSE_SEARCH_WINDOW_SECONDS = 10;
const RMS_WINDOW_MS = 200;
const RMS_STEP_MS = 20;

export interface PcmSegmentSlice {
  startSample: number;
  endSample: number;
  pcm16: Uint8Array;
}

function windowRmsEnergy(samples: Int16Array, start: number, length: number): number {
  const end = Math.min(samples.length, start + length);
  if (end <= start) return Number.POSITIVE_INFINITY;
  let sumSq = 0;
  for (let i = start; i < end; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / (end - start));
}

/**
 * Splits long 16-bit mono PCM recordings into <= 28-second segments by scanning
 * the trailing 10-second search window in 20ms steps over 200ms RMS energy frames
 * and cutting at the quietest speech pause.
 */
export function planDecodeSegments(
  pcm16Bytes: Uint8Array,
  sampleRate = 16_000,
  maxSegmentSeconds = MAX_LOCAL_ASR_SEGMENT_SECONDS,
): PcmSegmentSlice[] {
  const alignedLen = pcm16Bytes.byteLength - (pcm16Bytes.byteLength % 2);
  if (alignedLen <= 0) return [];
  const totalSamples = alignedLen / 2;
  const maxSamples = Math.max(sampleRate, Math.floor(maxSegmentSeconds * sampleRate));

  if (totalSamples <= maxSamples) {
    return [
      {
        startSample: 0,
        endSample: totalSamples,
        pcm16: pcm16Bytes.subarray(0, alignedLen),
      },
    ];
  }

  const samples = new Int16Array(pcm16Bytes.buffer, pcm16Bytes.byteOffset, totalSamples);
  const searchSamples = Math.min(maxSamples - sampleRate, Math.floor(PAUSE_SEARCH_WINDOW_SECONDS * sampleRate));
  const winSamples = Math.max(1, Math.floor((RMS_WINDOW_MS / 1000) * sampleRate));
  const stepSamples = Math.max(1, Math.floor((RMS_STEP_MS / 1000) * sampleRate));

  const slices: PcmSegmentSlice[] = [];
  let cursor = 0;

  while (cursor < totalSamples) {
    if (totalSamples - cursor <= maxSamples) {
      slices.push({
        startSample: cursor,
        endSample: totalSamples,
        pcm16: pcm16Bytes.subarray(cursor * 2, totalSamples * 2),
      });
      break;
    }

    const hardEnd = cursor + maxSamples;
    const searchStart = Math.max(cursor + sampleRate, hardEnd - searchSamples);
    let bestCut = hardEnd;
    let bestEnergy = Number.POSITIVE_INFINITY;

    for (let pos = searchStart; pos + winSamples <= hardEnd; pos += stepSamples) {
      const energy = windowRmsEnergy(samples, pos, winSamples);
      if (energy < bestEnergy) {
        bestEnergy = energy;
        bestCut = pos + Math.floor(winSamples / 2);
      }
    }

    const endSample = Math.max(cursor + 1, Math.min(hardEnd, bestCut));
    slices.push({
      startSample: cursor,
      endSample,
      pcm16: pcm16Bytes.subarray(cursor * 2, endSample * 2),
    });
    cursor = endSample;
  }

  return slices;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const LATIN_WORD_RE = /[A-Za-z0-9]/;

/**
 * Joins decoded transcript chunks cleanly across CJK and Latin boundaries
 * without inserting awkward spaces between CJK characters.
 */
export function joinDecodedPieces(pieces: readonly string[]): string {
  let out = '';
  for (const raw of pieces) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!out) {
      out = piece;
      continue;
    }
    const prevChar = out[out.length - 1] ?? '';
    const nextChar = piece[0] ?? '';
    const needSpace =
      (LATIN_WORD_RE.test(prevChar) && LATIN_WORD_RE.test(nextChar)) ||
      (/[.,!?;:]/.test(prevChar) && LATIN_WORD_RE.test(nextChar)) ||
      (!CJK_CHAR_RE.test(prevChar) &&
        !CJK_CHAR_RE.test(nextChar) &&
        !/\s/.test(prevChar) &&
        !/[.,!?;:，。！？；：]/.test(nextChar));
    out = needSpace ? `${out} ${piece}` : `${out}${piece}`;
  }
  return out;
}
