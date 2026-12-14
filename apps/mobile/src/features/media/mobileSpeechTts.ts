import {
  buildSpeechExcerpt,
  detectSpeechLanguage,
  splitSpeechChunks,
  stripMarkdownForSpeech,
} from '@tidehand/composer-kit';
import { create } from 'zustand';

export type MobileSpeechTtsStatus = 'idle' | 'speaking' | 'paused';
export type MobileSpeechTargetKind = 'bot' | 'group';

export interface MobileSpeechTtsMetadata {
  targetKind?: MobileSpeechTargetKind;
  entityId?: string;
  entityName?: string;
  sessionId?: string;
  excerpt?: string;
}

export interface MobileSpeechTtsState {
  status: MobileSpeechTtsStatus;
  messageId: string | null;
  targetKind: MobileSpeechTargetKind | null;
  entityId: string | null;
  entityName: string | null;
  sessionId: string | null;
  excerpt: string;
  chunkIndex: number;
  chunkCount: number;
}

export interface MobileSpeechSpeakOptions {
  language: string;
  rate: number;
  onDone?: () => void;
  onStopped?: () => void;
  onError?: (err?: unknown) => void;
}

export interface MobileSpeechAdapter {
  platform: 'ios' | 'android' | 'other';
  isAvailable: () => boolean;
  speak: (text: string, options: MobileSpeechSpeakOptions) => void;
  stop: () => Promise<void> | void;
  pause?: () => Promise<void> | void;
  resume?: () => Promise<void> | void;
}

const IDLE_STATE: MobileSpeechTtsState = {
  status: 'idle',
  messageId: null,
  targetKind: null,
  entityId: null,
  entityName: null,
  sessionId: null,
  excerpt: '',
  chunkIndex: 0,
  chunkCount: 0,
};

export const useMobileSpeechTtsStore = create<MobileSpeechTtsState>(() => ({ ...IDLE_STATE }));

interface ExpoSpeechRuntime {
  speak: (text: string, options?: Record<string, unknown>) => void;
  stop: () => Promise<void>;
  pause?: () => Promise<void>;
  resume?: () => Promise<void>;
}

function resolveRuntimePlatform(): 'ios' | 'android' | 'other' {
  try {
    const rn = require('react-native') as { Platform?: { OS?: string } };
    if (rn.Platform?.OS === 'ios') return 'ios';
    if (rn.Platform?.OS === 'android') return 'android';
  } catch {
    // Node test environment without react-native runtime.
  }
  return 'other';
}

function loadExpoSpeechSafe(): ExpoSpeechRuntime | null {
  try {
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: (name: string) => unknown;
    };
    if (typeof core.requireOptionalNativeModule === 'function' && !core.requireOptionalNativeModule('ExpoSpeech')) {
      return null;
    }
    const mod = require('expo-speech') as Partial<ExpoSpeechRuntime>;
    if (typeof mod.speak === 'function' && typeof mod.stop === 'function') {
      return mod as ExpoSpeechRuntime;
    }
    return null;
  } catch {
    // Gracefully degrade when ExpoSpeech native binding is absent (older binary or Node test).
    return null;
  }
}

function createDefaultSpeechAdapter(): MobileSpeechAdapter {
  return {
    get platform() {
      return resolveRuntimePlatform();
    },
    isAvailable: () => Boolean(loadExpoSpeechSafe()),
    speak: (text, options) => {
      const speech = loadExpoSpeechSafe();
      if (!speech) {
        options.onError?.(new Error('SPEECH_UNAVAILABLE'));
        return;
      }
      speech.speak(text, {
        language: options.language,
        rate: options.rate,
        onDone: options.onDone,
        onStopped: options.onStopped,
        onError: options.onError,
      });
    },
    stop: () => {
      const speech = loadExpoSpeechSafe();
      return speech?.stop();
    },
    pause: () => {
      const speech = loadExpoSpeechSafe();
      return speech?.pause?.();
    },
    resume: () => {
      const speech = loadExpoSpeechSafe();
      return speech?.resume?.();
    },
  };
}

let adapter: MobileSpeechAdapter = createDefaultSpeechAdapter();
let playbackSeq = 0;
let pendingChunks: string[] = [];
let activeLang = 'en-US';
let pausedViaNative = false;
let appStateBound = false;

function bindAppStateAutoStopOnce(): void {
  if (appStateBound) return;
  try {
    const rn = require('react-native') as {
      AppState?: {
        addEventListener?: (event: string, cb: (state: string) => void) => { remove?: () => void };
      };
    };
    if (typeof rn.AppState?.addEventListener === 'function') {
      appStateBound = true;
      rn.AppState.addEventListener('change', (nextState: string) => {
        if (nextState !== 'active' && useMobileSpeechTtsStore.getState().status !== 'idle') {
          stopMobileSpeechTts();
        }
      });
    }
  } catch {
    // Non-RN test runtime; skip AppState binding.
  }
}

function resetToIdle(): void {
  pendingChunks = [];
  pausedViaNative = false;
  useMobileSpeechTtsStore.setState({ ...IDLE_STATE });
}

function safeStopAdapter(): void {
  try {
    void Promise.resolve(adapter.stop()).catch(() => {
      // Ignore best-effort stop failures on native speech engine.
    });
  } catch {
    // Ignore synchronous stop errors.
  }
}

function speakChunk(seq: number, index: number): void {
  if (seq !== playbackSeq) return;
  const text = pendingChunks[index];
  if (!text) {
    resetToIdle();
    return;
  }

  pausedViaNative = false;
  useMobileSpeechTtsStore.setState({ status: 'speaking', chunkIndex: index });

  try {
    adapter.speak(text, {
      language: activeLang,
      rate: 1.0,
      onDone: () => {
        if (seq !== playbackSeq) return;
        const current = useMobileSpeechTtsStore.getState();
        if (current.status !== 'speaking') return;
        const nextIndex = index + 1;
        if (nextIndex >= pendingChunks.length) {
          resetToIdle();
          return;
        }
        speakChunk(seq, nextIndex);
      },
      onStopped: () => {
        // Explicit stop/pause increments playbackSeq; ignore stale stop callbacks.
        if (seq !== playbackSeq) return;
        if (useMobileSpeechTtsStore.getState().status === 'paused') return;
        resetToIdle();
      },
      onError: () => {
        if (seq !== playbackSeq) return;
        if (useMobileSpeechTtsStore.getState().status === 'paused') return;
        resetToIdle();
      },
    });
  } catch {
    if (seq === playbackSeq) resetToIdle();
  }
}

export function isMobileSpeechTtsSupported(): boolean {
  return adapter.isAvailable();
}

export function canReadMobileMessageAloud(rawText: string | null | undefined): boolean {
  if (!rawText) return false;
  return stripMarkdownForSpeech(rawText).length > 0;
}

export function stopMobileSpeechTts(): void {
  playbackSeq += 1;
  resetToIdle();
  safeStopAdapter();
}

export function pauseMobileSpeechTts(): void {
  const current = useMobileSpeechTtsStore.getState();
  if (current.status !== 'speaking') return;

  if (adapter.platform === 'ios' && typeof adapter.pause === 'function' && typeof adapter.resume === 'function') {
    const opSeq = playbackSeq;
    try {
      pausedViaNative = true;
      useMobileSpeechTtsStore.setState({ status: 'paused' });
      void Promise.resolve(adapter.pause()).catch(() => {
        // Ignore stale rejections if playback was stopped, restarted, or switched before the promise settled.
        if (playbackSeq !== opSeq) return;
        // If native iOS pause fails asynchronously, fall back cleanly to chunk-replay pause.
        if (useMobileSpeechTtsStore.getState().status === 'paused') {
          pausedViaNative = false;
          playbackSeq += 1;
          safeStopAdapter();
        }
      });
      return;
    } catch {
      // Fall through to chunk-replay pause emulation below.
    }
  }

  // Android (and fallback): stop active utterance while retaining `chunkIndex` for clean replay on resume.
  pausedViaNative = false;
  playbackSeq += 1;
  useMobileSpeechTtsStore.setState({ status: 'paused' });
  safeStopAdapter();
}

export function resumeMobileSpeechTts(): void {
  const current = useMobileSpeechTtsStore.getState();
  if (current.status !== 'paused') return;

  if (pausedViaNative && adapter.platform === 'ios' && typeof adapter.resume === 'function') {
    const opSeq = playbackSeq;
    try {
      pausedViaNative = false;
      useMobileSpeechTtsStore.setState({ status: 'speaking' });
      void Promise.resolve(adapter.resume()).catch(() => {
        // Ignore stale rejections if playback was stopped, restarted, or switched before the promise settled.
        if (playbackSeq !== opSeq) return;
        if (useMobileSpeechTtsStore.getState().status === 'speaking') {
          const replaySeq = ++playbackSeq;
          safeStopAdapter();
          speakChunk(replaySeq, Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1)));
        }
      });
      return;
    } catch {
      // Fall back to replaying from current chunk below.
    }
  }

  const nextSeq = ++playbackSeq;
  const idx = Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1));
  safeStopAdapter();
  speakChunk(nextSeq, idx);
}

export function togglePauseMobileSpeechTts(): void {
  const status = useMobileSpeechTtsStore.getState().status;
  if (status === 'speaking') pauseMobileSpeechTts();
  else if (status === 'paused') resumeMobileSpeechTts();
}

/**
 * Starts reading a message aloud (or stops if that exact message is already active).
 * Returns `false` if speech synthesis is unavailable or the cleaned message has no spoken prose.
 */
export function toggleMobileSpeakMessage(messageId: string, rawText: string, meta?: MobileSpeechTtsMetadata): boolean {
  const current = useMobileSpeechTtsStore.getState();
  if (current.messageId === messageId && current.status !== 'idle') {
    stopMobileSpeechTts();
    return true;
  }

  if (!adapter.isAvailable()) {
    return false;
  }

  const cleaned = stripMarkdownForSpeech(rawText);
  const chunks = splitSpeechChunks(cleaned);
  if (chunks.length === 0) {
    return false;
  }

  bindAppStateAutoStopOnce();
  stopMobileSpeechTts();

  const seq = ++playbackSeq;
  pendingChunks = chunks;
  activeLang = detectSpeechLanguage(cleaned);
  useMobileSpeechTtsStore.setState({
    status: 'speaking',
    messageId,
    targetKind: meta?.targetKind ?? null,
    entityId: meta?.entityId ?? null,
    entityName: meta?.entityName ?? null,
    sessionId: meta?.sessionId ?? null,
    excerpt: buildSpeechExcerpt(cleaned, meta?.excerpt),
    chunkIndex: 0,
    chunkCount: chunks.length,
  });

  speakChunk(seq, 0);
  return true;
}

/**
 * Test-only speech adapter override for deterministic unit testing.
 */
export function setMobileSpeechTtsAdapterForTest(override: MobileSpeechAdapter | null): void {
  stopMobileSpeechTts();
  adapter = override ?? createDefaultSpeechAdapter();
}
