import { deflateSync } from 'node:zlib';

const WHISPER_TOKENS_PER_SECOND = 15;
const WHISPER_MAXIMUM_TOKENS = 224;
const TOKEN_LIMIT_SHARE = 0.9;
const REPEAT_LOOP_COMPRESSION_RATIO = 2.4;
const FALLBACK_MIN_CHARS = 60;
const FALLBACK_COMPRESSION_RATIO = 3.2;
const SINGLE_LETTER_MIN_RUN = 10;
const SINGLE_LETTER_MIN_SHARE = 0.6;

/**
 * Computes a Unicode-fair zlib compression ratio by mapping each unique code point
 * to a single byte before deflating so multi-byte CJK/non-Latin UTF-8 sequences
 * do not artificially inflate compression ratios.
 */
export function computeUnicodeFairCompressionRatio(text: string): number {
  const chars = [...text];
  if (chars.length === 0) return 0;
  const codes = new Map<string, number>();
  const bytes = new Uint8Array(chars.length);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    let code = codes.get(ch);
    if (code === undefined) {
      code = codes.size % 256;
      codes.set(ch, code);
    }
    bytes[i] = code;
  }
  const compressed = deflateSync(bytes);
  if (compressed.byteLength === 0) return 0;
  return bytes.byteLength / compressed.byteLength;
}

export interface WhisperRepeatLoopInput {
  text: string;
  tokens?: number;
  durationSeconds: number;
}

export interface WhisperRepeatLoopResult {
  isLoop: boolean;
  reason?: 'single_letter_run' | 'token_limit_compression' | 'fallback_compression';
}

/**
 * Detects local Whisper (`whisper-turbo-int8`) hallucination repetition loops produced
 * over silence, static, or ambient noise.
 */
export function detectWhisperRepeatLoop(input: WhisperRepeatLoopInput): WhisperRepeatLoopResult {
  const trimmed = input.text.trim();
  if (!trimmed) return { isLoop: false };

  // Rule B: single repeated Unicode letter run (>= 10 consecutive and >= 60% of all letters).
  const letters = [...trimmed].filter((ch) => /\p{L}/u.test(ch));
  if (letters.length >= SINGLE_LETTER_MIN_RUN) {
    let longestRun = 1;
    let currentRun = 1;
    for (let i = 1; i < letters.length; i += 1) {
      if (letters[i] === letters[i - 1]) {
        currentRun += 1;
        if (currentRun > longestRun) longestRun = currentRun;
      } else {
        currentRun = 1;
      }
    }
    if (longestRun >= SINGLE_LETTER_MIN_RUN && longestRun >= letters.length * SINGLE_LETTER_MIN_SHARE) {
      return { isLoop: true, reason: 'single_letter_run' };
    }
  }

  // Rule A: token-limit hit + high Unicode-fair compression ratio.
  const ratio = computeUnicodeFairCompressionRatio(trimmed);
  if (typeof input.tokens === 'number' && Number.isFinite(input.tokens) && input.tokens > 0) {
    const safeDuration = Math.max(1, input.durationSeconds);
    const tokenLimit = Math.min(Math.floor(safeDuration * WHISPER_TOKENS_PER_SECOND), WHISPER_MAXIMUM_TOKENS);
    if (tokenLimit > 0 && input.tokens >= tokenLimit * TOKEN_LIMIT_SHARE && ratio > REPEAT_LOOP_COMPRESSION_RATIO) {
      return { isLoop: true, reason: 'token_limit_compression' };
    }
  } else if ([...trimmed].length >= FALLBACK_MIN_CHARS && ratio > FALLBACK_COMPRESSION_RATIO) {
    return { isLoop: true, reason: 'fallback_compression' };
  }

  return { isLoop: false };
}
