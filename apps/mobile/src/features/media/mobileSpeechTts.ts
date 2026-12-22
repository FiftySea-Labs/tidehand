import {
  buildSpeechExcerpt,
  detectSpeechLanguage,
  prepareProjectMarkdownForSpeech,
  splitSpeechChunks,
  stripMarkdownForSpeech,
} from '@tidehand/composer-kit';
import { create } from 'zustand';
import { configurePlaybackAudioModeSafe, deactivateAudioSessionSafe } from './projectAudioRecorder';

export const MOBILE_TTS_RATE_STORAGE_KEY = 'tidehand.mobile.tts.rate.v1';
export const MOBILE_TTS_SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0] as const;
export type MobileSpeechRate = (typeof MOBILE_TTS_SPEED_OPTIONS)[number];

export type MobileSpeechTtsStatus = 'idle' | 'speaking' | 'paused';
export type MobileSpeechTargetKind = 'bot' | 'group' | 'project_file';

export interface MobileSpeechTtsMetadata {
  targetKind?: MobileSpeechTargetKind;
  entityId?: string;
  entityName?: string;
  sessionId?: string;
  projectId?: string;
  relPath?: string;
  title?: string;
  excerpt?: string;
}

export interface MobileSpeechProjectFileSource {
  projectId: string;
  projectName?: string;
  relPath: string;
  title: string;
}

export interface MobileSpeechTtsState {
  status: MobileSpeechTtsStatus;
  messageId: string | null;
  targetKind: MobileSpeechTargetKind | null;
  entityId: string | null;
  entityName: string | null;
  sessionId: string | null;
  projectId: string | null;
  relPath: string | null;
  title: string | null;
  excerpt: string;
  chunkIndex: number;
  chunkCount: number;
  rate: MobileSpeechRate;
  continueInBackground: boolean;
}

export interface MobileSpeechSpeakOptions {
  language: string;
  rate: number;
  onDone?: () => void;
  onStopped?: () => void;
  onError?: (err?: unknown) => void;
}

export interface MobileSpeechPrefsStorageLike {
  getItemSync?: (key: string) => string | null;
  setItemSync?: (key: string, value: string) => void;
  setItem?: (key: string, value: string) => Promise<void> | void;
}

export interface MobileSpeechAdapter {
  platform: 'ios' | 'android' | 'other';
  isAvailable: () => boolean;
  speak: (text: string, options: MobileSpeechSpeakOptions) => void;
  stop: () => Promise<void> | void;
  pause?: () => Promise<void> | void;
  resume?: () => Promise<void> | void;
  configureAudioMode?: (shouldPlayInBackground: boolean) => Promise<void> | void;
  deactivateAudioSession?: () => Promise<void> | void;
}

export function normalizeMobileSpeechRate(raw: number): MobileSpeechRate {
  if (!Number.isFinite(raw)) return 1.0;
  let best: MobileSpeechRate = 1.0;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const candidate of MOBILE_TTS_SPEED_OPTIONS) {
    const diff = Math.abs(candidate - raw);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

let customPrefsStorage: MobileSpeechPrefsStorageLike | null = null;

function resolvePrefsStorage(): MobileSpeechPrefsStorageLike | null {
  if (customPrefsStorage) return customPrefsStorage;
  try {
    const mod = require('../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage?: () => MobileSpeechPrefsStorageLike;
    };
    return mod.getSharedMobilePrefsStorage?.() ?? null;
  } catch {
    return null;
  }
}

function loadPersistedRate(): MobileSpeechRate {
  try {
    const raw = resolvePrefsStorage()?.getItemSync?.(MOBILE_TTS_RATE_STORAGE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return normalizeMobileSpeechRate(parsed);
    }
  } catch {
    // Ignore storage read errors in tests or early boot.
  }
  return 1.0;
}

function persistRate(rate: MobileSpeechRate): void {
  try {
    const storage = resolvePrefsStorage();
    if (storage?.setItemSync) {
      storage.setItemSync(MOBILE_TTS_RATE_STORAGE_KEY, String(rate));
    } else if (storage?.setItem) {
      void Promise.resolve(storage.setItem(MOBILE_TTS_RATE_STORAGE_KEY, String(rate))).catch(() => {});
    }
  } catch {
    // Ignore best-effort preference persistence errors.
  }
}

const IDLE_STATE: MobileSpeechTtsState = {
  status: 'idle',
  messageId: null,
  targetKind: null,
  entityId: null,
  entityName: null,
  sessionId: null,
  projectId: null,
  relPath: null,
  title: null,
  excerpt: '',
  chunkIndex: 0,
  chunkCount: 0,
  rate: loadPersistedRate(),
  continueInBackground: true,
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
    configureAudioMode: (shouldPlayInBackground) => configurePlaybackAudioModeSafe(shouldPlayInBackground, 'tts'),
    deactivateAudioSession: () => deactivateAudioSessionSafe('tts'),
  };
}

let adapter: MobileSpeechAdapter = createDefaultSpeechAdapter();
let playbackSeq = 0;
let pendingChunks: string[] = [];
let activeLang = 'en-US';
let pausedViaNative = false;
let appStateBound = false;

function isPromiseLike<T>(val: unknown): val is PromiseLike<T> {
  return (
    val !== null &&
    (typeof val === 'object' || typeof val === 'function') &&
    typeof (val as PromiseLike<T>).then === 'function'
  );
}

/**
 * Handles React Native `AppState` transitions: honors `continueInBackground` (default `true`)
 * so screen-off listening continues uninterrupted unless the user explicitly disables background playback.
 */
export function handleMobileSpeechAppStateChange(nextState: string): void {
  const current = useMobileSpeechTtsStore.getState();
  if (nextState !== 'active' && current.status !== 'idle' && !current.continueInBackground) {
    stopMobileSpeechTts();
  }
}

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
      rn.AppState.addEventListener('change', handleMobileSpeechAppStateChange);
    }
  } catch {
    // Non-RN test runtime; skip AppState binding.
  }
}

function safeDeactivateAudioSession(): void {
  try {
    const res = adapter.deactivateAudioSession?.();
    if (isPromiseLike<void>(res)) {
      void Promise.resolve(res).catch(() => {
        // Ignore best-effort audio session deactivation errors.
      });
    }
  } catch {
    // Ignore synchronous deactivation errors.
  }
}

function resetToIdle(shouldDeactivateAudioSession = false): void {
  const wasActive = useMobileSpeechTtsStore.getState().status !== 'idle';
  pendingChunks = [];
  pausedViaNative = false;
  const { rate, continueInBackground } = useMobileSpeechTtsStore.getState();
  useMobileSpeechTtsStore.setState({
    ...IDLE_STATE,
    rate,
    continueInBackground,
  });
  if (shouldDeactivateAudioSession && wasActive) {
    safeDeactivateAudioSession();
  }
}

function safeStopAdapter(): Promise<void> | void {
  try {
    const res = adapter.stop();
    if (isPromiseLike<void>(res)) {
      return Promise.resolve(res).catch(() => {
        // Ignore best-effort stop failures on native speech engine.
      });
    }
  } catch {
    // Ignore synchronous stop errors.
  }
}

function safeConfigureAudioMode(shouldPlayInBackground: boolean): Promise<void> | void {
  try {
    const res = adapter.configureAudioMode?.(shouldPlayInBackground);
    if (isPromiseLike<void>(res)) {
      return Promise.resolve(res).catch(() => {
        // Ignore best-effort audio mode configuration errors.
      });
    }
  } catch {
    // Ignore synchronous audio mode errors.
  }
}

/**
 * Serializes `await stop()` -> `await configureAudioMode(...)` -> `seq === playbackSeq` -> `speakChunk(...)`
 * so slow native `stop()` calls can never cancel a newly queued utterance, while remaining
 * zero-tick synchronous for synchronous test adapters.
 */
function startSerializedPlayback(seq: number, index: number, shouldConfigureAudioMode: boolean): void {
  const stopRes = safeStopAdapter();
  const afterStop = () => {
    if (seq !== playbackSeq) return;
    if (shouldConfigureAudioMode) {
      const { continueInBackground } = useMobileSpeechTtsStore.getState();
      const modeRes = safeConfigureAudioMode(continueInBackground);
      if (isPromiseLike<void>(modeRes)) {
        void modeRes.then(() => {
          if (seq !== playbackSeq) return;
          speakChunk(seq, index);
        });
        return;
      }
    }
    speakChunk(seq, index);
  };
  if (isPromiseLike<void>(stopRes)) {
    void stopRes.then(afterStop);
  } else {
    afterStop();
  }
}

function speakChunk(seq: number, index: number): void {
  if (seq !== playbackSeq) return;
  const text = pendingChunks[index];
  if (!text) {
    resetToIdle(true);
    return;
  }

  pausedViaNative = false;
  const currentRate = useMobileSpeechTtsStore.getState().rate;
  useMobileSpeechTtsStore.setState({
    status: 'speaking',
    chunkIndex: index,
    excerpt: buildSpeechExcerpt(text),
  });

  try {
    adapter.speak(text, {
      language: activeLang,
      rate: currentRate,
      onDone: () => {
        if (seq !== playbackSeq) return;
        const current = useMobileSpeechTtsStore.getState();
        if (current.status !== 'speaking') return;
        const nextIndex = index + 1;
        if (nextIndex >= pendingChunks.length) {
          resetToIdle(true);
          return;
        }
        speakChunk(seq, nextIndex);
      },
      onStopped: () => {
        // Explicit stop/pause increments playbackSeq; ignore stale stop callbacks.
        if (seq !== playbackSeq) return;
        if (useMobileSpeechTtsStore.getState().status === 'paused') return;
        resetToIdle(true);
      },
      onError: () => {
        if (seq !== playbackSeq) return;
        if (useMobileSpeechTtsStore.getState().status === 'paused') return;
        resetToIdle(true);
      },
    });
  } catch {
    if (seq === playbackSeq) resetToIdle(true);
  }
}

export function isMobileSpeechTtsSupported(): boolean {
  return adapter.isAvailable();
}

export function canReadMobileMessageAloud(rawText: string | null | undefined): boolean {
  if (!rawText) return false;
  return stripMarkdownForSpeech(rawText).length > 0;
}

export function getMobileSpeechTtsRate(): MobileSpeechRate {
  return useMobileSpeechTtsStore.getState().rate;
}

export function setMobileSpeechTtsRate(nextRate: number): MobileSpeechRate {
  const normalized = normalizeMobileSpeechRate(nextRate);
  persistRate(normalized);
  const current = useMobileSpeechTtsStore.getState();
  useMobileSpeechTtsStore.setState({ rate: normalized });
  if (current.status === 'speaking' && pendingChunks.length > 0) {
    const nextSeq = ++playbackSeq;
    const idx = Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1));
    startSerializedPlayback(nextSeq, idx, true);
  } else if (current.status === 'paused') {
    pausedViaNative = false;
    playbackSeq += 1;
    void safeStopAdapter();
  }
  return normalized;
}

export function setMobileSpeechContinueInBackground(enabled: boolean): void {
  useMobileSpeechTtsStore.setState({ continueInBackground: enabled });
  if (useMobileSpeechTtsStore.getState().status !== 'idle') {
    void safeConfigureAudioMode(enabled);
  }
}

export function stopMobileSpeechTts(): void {
  const wasActive = useMobileSpeechTtsStore.getState().status !== 'idle';
  const seq = ++playbackSeq;
  resetToIdle(false);
  const stopRes = safeStopAdapter();
  if (wasActive) {
    if (isPromiseLike<void>(stopRes)) {
      void stopRes.then(() => {
        if (seq === playbackSeq) {
          safeDeactivateAudioSession();
        }
      });
    } else {
      safeDeactivateAudioSession();
    }
  }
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
          void safeStopAdapter();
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
  void safeStopAdapter();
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
          startSerializedPlayback(replaySeq, Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1)), true);
        }
      });
      return;
    } catch {
      // Fall back to replaying from current chunk below.
    }
  }

  const nextSeq = ++playbackSeq;
  const idx = Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1));
  startSerializedPlayback(nextSeq, idx, true);
}

export function togglePauseMobileSpeechTts(): void {
  const status = useMobileSpeechTtsStore.getState().status;
  if (status === 'speaking') pauseMobileSpeechTts();
  else if (status === 'paused') resumeMobileSpeechTts();
}

export function stepMobileSpeechChunk(delta: -1 | 1): void {
  const current = useMobileSpeechTtsStore.getState();
  if (current.status === 'idle' || pendingChunks.length <= 1) return;
  const targetIndex = Math.max(0, Math.min(pendingChunks.length - 1, current.chunkIndex + delta));
  if (targetIndex === current.chunkIndex) return;
  const nextSeq = ++playbackSeq;
  const text = pendingChunks[targetIndex] ?? '';
  pausedViaNative = false;
  useMobileSpeechTtsStore.setState({
    status: 'speaking',
    chunkIndex: targetIndex,
    excerpt: buildSpeechExcerpt(text),
  });
  startSerializedPlayback(nextSeq, targetIndex, true);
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

  const { rate, continueInBackground } = useMobileSpeechTtsStore.getState();
  const seq = ++playbackSeq;
  pausedViaNative = false;
  pendingChunks = chunks;
  activeLang = detectSpeechLanguage(cleaned);
  useMobileSpeechTtsStore.setState({
    status: 'speaking',
    messageId,
    targetKind: meta?.targetKind ?? null,
    entityId: meta?.entityId ?? null,
    entityName: meta?.entityName ?? null,
    sessionId: meta?.sessionId ?? null,
    projectId: meta?.projectId ?? null,
    relPath: meta?.relPath ?? null,
    title: meta?.title ?? null,
    excerpt: buildSpeechExcerpt(cleaned, meta?.excerpt),
    chunkIndex: 0,
    chunkCount: chunks.length,
    rate,
    continueInBackground,
  });

  startSerializedPlayback(seq, 0, true);
  return true;
}

/**
 * Starts reading a Project Markdown/text document aloud (or stops if that exact file is already active).
 * Strips YAML frontmatter, cleans `[[wiki-links]]`, and supports documents up to 200k characters.
 */
export function speakMobileProjectFile(
  source: MobileSpeechProjectFileSource,
  markdown: string,
  options?: { startParagraphIndex?: number; startOffset?: number },
): boolean {
  const current = useMobileSpeechTtsStore.getState();
  if (
    current.status !== 'idle' &&
    current.targetKind === 'project_file' &&
    current.projectId === source.projectId &&
    current.relPath === source.relPath &&
    options?.startParagraphIndex === undefined &&
    options?.startOffset === undefined
  ) {
    stopMobileSpeechTts();
    return true;
  }

  if (!adapter.isAvailable()) {
    return false;
  }

  const prepared = prepareProjectMarkdownForSpeech(markdown, options);
  if (prepared.chunks.length === 0) {
    return false;
  }

  bindAppStateAutoStopOnce();

  const { rate, continueInBackground } = useMobileSpeechTtsStore.getState();
  const seq = ++playbackSeq;
  pausedViaNative = false;
  pendingChunks = prepared.chunks.map((c) => c.text);
  const startIdx = prepared.startChunkIndex;
  activeLang = detectSpeechLanguage(prepared.cleanedText);
  useMobileSpeechTtsStore.setState({
    status: 'speaking',
    messageId: null,
    targetKind: 'project_file',
    entityId: source.projectId,
    entityName: source.title || source.projectName || source.relPath,
    sessionId: null,
    projectId: source.projectId,
    relPath: source.relPath,
    title: source.title,
    excerpt: buildSpeechExcerpt(pendingChunks[startIdx] ?? prepared.cleanedText),
    chunkIndex: startIdx,
    chunkCount: pendingChunks.length,
    rate,
    continueInBackground,
  });

  startSerializedPlayback(seq, startIdx, true);
  return true;
}

export function isSpeakingMobileProjectFile(projectId: string, relPath: string): boolean {
  const s = useMobileSpeechTtsStore.getState();
  return s.status !== 'idle' && s.targetKind === 'project_file' && s.projectId === projectId && s.relPath === relPath;
}

/**
 * Test-only speech adapter & prefs storage override for deterministic unit testing.
 */
export function setMobileSpeechTtsAdapterForTest(
  override: MobileSpeechAdapter | null,
  prefsStorageOverride?: MobileSpeechPrefsStorageLike | null,
): void {
  stopMobileSpeechTts();
  if (prefsStorageOverride !== undefined) {
    customPrefsStorage = prefsStorageOverride;
  } else if (override === null) {
    customPrefsStorage = null;
  }
  adapter = override ?? createDefaultSpeechAdapter();
  useMobileSpeechTtsStore.setState({
    ...IDLE_STATE,
    rate: loadPersistedRate(),
    continueInBackground: true,
  });
}
