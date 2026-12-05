import { createSignal } from 'solid-js';

export type SpeechTtsStatus = 'idle' | 'speaking' | 'paused';

export interface SpeechTtsMetadata {
  botId?: string;
  botName?: string;
  sessionId?: string;
  excerpt?: string;
}

export interface SpeechTtsState {
  status: SpeechTtsStatus;
  messageId: string | null;
  botId: string | null;
  botName: string | null;
  sessionId: string | null;
  excerpt: string;
  chunkIndex: number;
  chunkCount: number;
}

export interface SpeechUtteranceLike {
  lang: string;
  rate: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event?: unknown) => void) | null;
}

export interface SpeechSynthesisLike {
  speaking: boolean;
  pending: boolean;
  paused: boolean;
  speak: (utterance: SpeechUtteranceLike) => void;
  cancel: () => void;
  pause?: () => void;
  resume?: () => void;
}

export interface SpeechTtsRuntime {
  getSynthesis: () => SpeechSynthesisLike | undefined;
  createUtterance: (text: string) => SpeechUtteranceLike;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

const DEFAULT_MAX_CHUNK_CHARS = 320;
const DEFAULT_MAX_TOTAL_CHARS = 24_000;
const EXCERPT_MAX_CHARS = 96;
const REPLACE_SPEAK_DELAY_MS = 40;
const RESUME_VERIFY_DELAY_MS = 300;
const WATCHDOG_INTERVAL_MS = 1000;
const WATCHDOG_GRACE_MS = 1500;

const IDLE_STATE: SpeechTtsState = {
  status: 'idle',
  messageId: null,
  botId: null,
  botName: null,
  sessionId: null,
  excerpt: '',
  chunkIndex: 0,
  chunkCount: 0,
};

const defaultRuntime: SpeechTtsRuntime = {
  getSynthesis: () =>
    typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined'
      ? (window.speechSynthesis as unknown as SpeechSynthesisLike)
      : undefined,
  createUtterance: (text: string) => new SpeechSynthesisUtterance(text) as unknown as SpeechUtteranceLike,
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle),
};

let runtime: SpeechTtsRuntime = defaultRuntime;
let playbackSeq = 0;
let activeUtterance: SpeechUtteranceLike | null = null;
let pendingChunks: string[] = [];
let activeLang = 'en-US';
let speakDelayTimer: ReturnType<typeof setTimeout> | null = null;
let resumeVerifyTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let lastSpeakStartedAt = 0;
let lifecycleListenersBound = false;

const [ttsState, setTtsState] = createSignal<SpeechTtsState>(IDLE_STATE);
const [inlineHostCount, setInlineHostCount] = createSignal(0);

export function registerInlineSpeechHost(): () => void {
  setInlineHostCount((count) => count + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    setInlineHostCount((count) => Math.max(0, count - 1));
  };
}

export function hasInlineSpeechHost(): boolean {
  return inlineHostCount() > 0;
}

function clearTimers(): void {
  if (speakDelayTimer !== null) {
    runtime.clearTimeout(speakDelayTimer);
    speakDelayTimer = null;
  }
  if (resumeVerifyTimer !== null) {
    runtime.clearTimeout(resumeVerifyTimer);
    resumeVerifyTimer = null;
  }
  if (watchdogTimer !== null) {
    runtime.clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

function detachActiveUtterance(): void {
  if (!activeUtterance) return;
  activeUtterance.onstart = null;
  activeUtterance.onend = null;
  activeUtterance.onerror = null;
  activeUtterance = null;
}

function bindWindowLifecycleOnce(): void {
  if (lifecycleListenersBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  lifecycleListenersBound = true;
  const handleUnload = () => {
    stopSpeechTts();
  };
  window.addEventListener('beforeunload', handleUnload);
  window.addEventListener('pagehide', handleUnload);
}

/**
 * Strips Markdown formatting and fenced code blocks so Web Speech Synthesis
 * reads natural prose cleanly without spelling out punctuation.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]{1,3}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits cleaned speech text into bounded chunks along sentence, clause, or
 * whitespace boundaries to prevent long-utterance stalls in desktop speech engines.
 */
export function splitSpeechChunks(
  text: string,
  maxChunkChars = DEFAULT_MAX_CHUNK_CHARS,
  maxTotalChars = DEFAULT_MAX_TOTAL_CHARS,
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim().slice(0, maxTotalChars).trim();
  if (!normalized) return [];
  const limit = Math.max(40, Math.floor(maxChunkChars));
  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    while (cursor < normalized.length && normalized[cursor] === ' ') cursor += 1;
    if (cursor >= normalized.length) break;

    const remaining = normalized.length - cursor;
    if (remaining <= limit) {
      const tail = normalized.slice(cursor).trim();
      if (tail) chunks.push(tail);
      break;
    }

    const windowText = normalized.slice(cursor, cursor + limit + 1);
    let splitAt = -1;

    // 1. Prefer sentence boundary in the back half of the window.
    // For ASCII terminators (., !, ?), require whitespace, end-of-text, or a closing quote/bracket
    // after the punctuation so decimals/versions/filenames like v3.14 or AGENTS.md stay intact.
    const minPreferred = Math.floor(limit * 0.45);
    for (let i = limit; i >= minPreferred; i -= 1) {
      const ch = windowText[i - 1];
      if (ch === '。' || ch === '！' || ch === '？') {
        splitAt = i;
        break;
      }
      if (ch === '.' || ch === '!' || ch === '?') {
        const nextCh = windowText[i];
        if (
          nextCh === undefined ||
          nextCh === ' ' ||
          nextCh === ')' ||
          nextCh === ']' ||
          nextCh === '"' ||
          nextCh === "'" ||
          nextCh === '”' ||
          nextCh === '’'
        ) {
          splitAt = i;
          break;
        }
      }
    }

    // 2. Fall back to clause punctuation.
    if (splitAt === -1) {
      for (let i = limit; i >= minPreferred; i -= 1) {
        const ch = windowText[i - 1];
        if (ch === '，' || ch === '；' || ch === '、' || ch === ',' || ch === ';' || ch === ':') {
          splitAt = i;
          break;
        }
      }
    }

    // 3. Fall back to whitespace boundary.
    if (splitAt === -1) {
      const spaceIdx = windowText.lastIndexOf(' ', limit);
      if (spaceIdx >= minPreferred) {
        splitAt = spaceIdx;
      }
    }

    // 4. Hard slice if no punctuation/space exists.
    if (splitAt === -1) {
      splitAt = limit;
    }

    const piece = normalized.slice(cursor, cursor + splitAt).trim();
    if (piece) chunks.push(piece);
    cursor += splitAt;
  }

  return chunks;
}

function buildExcerpt(cleanedText: string, explicitExcerpt?: string): string {
  const source = (explicitExcerpt ?? cleanedText).replace(/\s+/g, ' ').trim();
  if (source.length <= EXCERPT_MAX_CHARS) return source;
  return `${source.slice(0, EXCERPT_MAX_CHARS - 1).trimEnd()}…`;
}

export function isSpeechTtsSupported(): boolean {
  if (runtime !== defaultRuntime) {
    return Boolean(runtime.getSynthesis());
  }
  return (
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

function safeCancelSynthesis(synth: SpeechSynthesisLike | undefined): void {
  if (!synth) return;
  try {
    // Some desktop speech engines ignore cancel() while paused; resume first so the queue flushes.
    if (synth.paused && typeof synth.resume === 'function') {
      synth.resume();
    }
  } catch {
    // Ignore resume-before-cancel errors.
  }
  try {
    synth.cancel();
  } catch {
    // Ignore synthesis cancel errors.
  }
}

function resetToIdle(): void {
  clearTimers();
  detachActiveUtterance();
  pendingChunks = [];
  setTtsState(IDLE_STATE);
}

function startWatchdog(seq: number): void {
  if (watchdogTimer !== null) {
    runtime.clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  watchdogTimer = runtime.setInterval(() => {
    if (seq !== playbackSeq) {
      clearTimers();
      return;
    }
    const current = ttsState();
    if (current.status !== 'speaking') return;
    const synth = runtime.getSynthesis();
    if (!synth) {
      resetToIdle();
      return;
    }
    if (runtime.now() - lastSpeakStartedAt < WATCHDOG_GRACE_MS) return;
    if (!synth.speaking && !synth.pending && !synth.paused) {
      advanceAfterChunk(seq, current.chunkIndex);
    }
  }, WATCHDOG_INTERVAL_MS);
}

function advanceAfterChunk(seq: number, completedIndex: number): void {
  if (seq !== playbackSeq) return;
  const current = ttsState();
  if (current.status !== 'speaking') return;
  const nextIndex = completedIndex + 1;
  if (nextIndex >= pendingChunks.length) {
    resetToIdle();
    return;
  }
  setTtsState((prev) => ({ ...prev, chunkIndex: nextIndex }));
  speakChunk(seq, nextIndex, false);
}

function speakChunk(seq: number, index: number, deferAfterCancel: boolean): void {
  if (seq !== playbackSeq) return;
  const synth = runtime.getSynthesis();
  const text = pendingChunks[index];
  if (!synth || !text) {
    resetToIdle();
    return;
  }

  const dispatch = () => {
    if (seq !== playbackSeq) return;
    const activeSynth = runtime.getSynthesis();
    if (!activeSynth) {
      resetToIdle();
      return;
    }
    detachActiveUtterance();
    const utterance = runtime.createUtterance(text);
    utterance.lang = activeLang;
    utterance.rate = 1.05;
    utterance.onstart = () => {
      if (seq !== playbackSeq) return;
      lastSpeakStartedAt = runtime.now();
    };
    utterance.onend = () => {
      if (seq !== playbackSeq) return;
      advanceAfterChunk(seq, index);
    };
    utterance.onerror = () => {
      if (seq !== playbackSeq) return;
      // If an engine emits a transient error while paused (e.g., audio route change),
      // keep the paused state and chunkIndex intact so Resume replays cleanly.
      if (ttsState().status === 'paused') {
        detachActiveUtterance();
        return;
      }
      resetToIdle();
    };
    // Retain reference at module scope so the utterance is not garbage-collected mid-speech.
    activeUtterance = utterance;
    lastSpeakStartedAt = runtime.now();
    startWatchdog(seq);
    try {
      activeSynth.speak(utterance);
    } catch {
      if (seq === playbackSeq) resetToIdle();
    }
  };

  if (deferAfterCancel) {
    speakDelayTimer = runtime.setTimeout(() => {
      speakDelayTimer = null;
      dispatch();
    }, REPLACE_SPEAK_DELAY_MS);
  } else {
    dispatch();
  }
}

export function stopSpeechTts(): void {
  playbackSeq += 1;
  const synth = runtime.getSynthesis();
  clearTimers();
  detachActiveUtterance();
  pendingChunks = [];
  setTtsState(IDLE_STATE);
  safeCancelSynthesis(synth);
}

export function pauseSpeechTts(): void {
  const current = ttsState();
  if (current.status !== 'speaking') return;
  const synth = runtime.getSynthesis();
  if (!synth) {
    stopSpeechTts();
    return;
  }
  clearTimers();
  setTtsState((prev) => ({ ...prev, status: 'paused' }));
  if (typeof synth.pause === 'function') {
    try {
      synth.pause();
      return;
    } catch {
      // Fall back to canceling the active chunk while preserving chunkIndex for resume.
    }
  }
  playbackSeq += 1;
  detachActiveUtterance();
  safeCancelSynthesis(synth);
}

export function resumeSpeechTts(): void {
  const current = ttsState();
  if (current.status !== 'paused') return;
  const synth = runtime.getSynthesis();
  if (!synth) {
    stopSpeechTts();
    return;
  }
  setTtsState((prev) => ({ ...prev, status: 'speaking' }));
  lastSpeakStartedAt = runtime.now();

  if (synth.paused && typeof synth.resume === 'function' && activeUtterance) {
    const resumeSeq = playbackSeq;
    const chunkToReplay = Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1));
    try {
      synth.resume();
      startWatchdog(resumeSeq);
      // Verify that native resume actually unstuck playback; some desktop engines silently
      // keep paused=true or drop the utterance without firing an event.
      resumeVerifyTimer = runtime.setTimeout(() => {
        resumeVerifyTimer = null;
        if (resumeSeq !== playbackSeq || ttsState().status !== 'speaking') return;
        const activeSynth = runtime.getSynthesis();
        if (!activeSynth) {
          resetToIdle();
          return;
        }
        if (activeSynth.paused || (!activeSynth.speaking && !activeSynth.pending)) {
          const replaySeq = ++playbackSeq;
          const needsDelay = Boolean(activeSynth.speaking || activeSynth.pending || activeSynth.paused);
          safeCancelSynthesis(activeSynth);
          speakChunk(replaySeq, chunkToReplay, needsDelay);
        }
      }, RESUME_VERIFY_DELAY_MS);
      return;
    } catch {
      // Fall back to re-speaking from the current chunk below.
    }
  }

  // Native engine dropped or does not support pause/resume; continue cleanly from current chunk.
  const nextSeq = ++playbackSeq;
  const needsDelay = Boolean(synth.speaking || synth.pending);
  safeCancelSynthesis(synth);
  speakChunk(nextSeq, Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1)), needsDelay);
}

export function togglePauseSpeechTts(): void {
  const status = ttsState().status;
  if (status === 'speaking') pauseSpeechTts();
  else if (status === 'paused') resumeSpeechTts();
}

export function toggleSpeakMessage(messageId: string, rawText: string, meta?: SpeechTtsMetadata): void {
  if (!isSpeechTtsSupported()) return;
  bindWindowLifecycleOnce();

  const current = ttsState();
  if (current.messageId === messageId && current.status !== 'idle') {
    stopSpeechTts();
    return;
  }

  const synth = runtime.getSynthesis();
  const wasActive = Boolean(current.status !== 'idle' || synth?.speaking || synth?.pending || synth?.paused);
  stopSpeechTts();

  const cleaned = stripMarkdownForSpeech(rawText);
  const chunks = splitSpeechChunks(cleaned);
  if (chunks.length === 0) return;

  const seq = ++playbackSeq;
  pendingChunks = chunks;
  activeLang = /[\u4e00-\u9fff]/.test(cleaned) ? 'zh-CN' : 'en-US';
  setTtsState({
    status: 'speaking',
    messageId,
    botId: meta?.botId ?? null,
    botName: meta?.botName ?? null,
    sessionId: meta?.sessionId ?? null,
    excerpt: buildExcerpt(cleaned, meta?.excerpt),
    chunkIndex: 0,
    chunkCount: chunks.length,
  });

  speakChunk(seq, 0, wasActive);
}

export function useSpeechTtsState() {
  return ttsState;
}

export function useSpeakingMessageId() {
  return () => ttsState().messageId;
}

/**
 * Test-only runtime override for deterministic unit testing of Web Speech lifecycles.
 */
export function setSpeechTtsRuntimeForTest(override: SpeechTtsRuntime | null): void {
  stopSpeechTts();
  runtime = override ?? defaultRuntime;
}
