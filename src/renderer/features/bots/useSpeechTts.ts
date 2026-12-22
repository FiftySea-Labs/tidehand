import {
  buildSpeechExcerpt,
  detectSpeechLanguage,
  prepareProjectMarkdownForSpeech,
  splitSpeechChunks,
  stripMarkdownForSpeech,
} from '@tidehand/composer-kit';
import { createSignal } from 'solid-js';
import {
  clampSpeechSpeed,
  DEFAULT_SPEECH_SPEED,
  type SpeechEngineMode,
  type SpeechSettingsSnapshot,
  type SpeechSynthesizeResult,
} from '../../../shared/speech';
import { invoke } from '../../app/host';
import { toast } from '../../ui/toast/toast-store';
import {
  createSpeechWebAudioSession,
  decodeSpeechResultToAudioBuffer,
  type SpeechWebAudioSession,
} from './speech-audio-player';

export { buildSpeechExcerpt, detectSpeechLanguage, splitSpeechChunks, stripMarkdownForSpeech };

export type SpeechTtsStatus = 'idle' | 'speaking' | 'paused';
export type SpeechTtsSourceKind = 'message' | 'project_file';

export interface SpeechTtsMetadata {
  botId?: string;
  botName?: string;
  sessionId?: string;
  excerpt?: string;
}

export interface SpeechTtsProjectFileSource {
  projectId: string;
  projectName: string;
  relPath: string;
  title: string;
}

export interface SpeechTtsState {
  status: SpeechTtsStatus;
  sourceKind: SpeechTtsSourceKind;
  messageId: string | null;
  botId: string | null;
  botName: string | null;
  sessionId: string | null;
  projectId: string | null;
  projectName: string | null;
  relPath: string | null;
  title: string | null;
  excerpt: string;
  chunkIndex: number;
  chunkCount: number;
  engine: SpeechEngineMode;
  speed: number;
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
  /** Optional override hooks for testing local/cloud Web Audio synthesis playback. */
  getSettings?: () => Promise<{ mode: SpeechEngineMode; speed: number }>;
  synthesize?: (params: {
    text: string;
    mode: Exclude<SpeechEngineMode, 'system'>;
    language: string;
    speed: number;
  }) => Promise<SpeechSynthesizeResult>;
  createAudioSession?: () => {
    decode: (result: SpeechSynthesizeResult) => Promise<AudioBuffer>;
    session: SpeechWebAudioSession;
  } | null;
  onFallbackNotice?: (mode: Exclude<SpeechEngineMode, 'system'>, reason: string) => void;
}

const REPLACE_SPEAK_DELAY_MS = 40;
const RESUME_VERIFY_DELAY_MS = 300;
const WATCHDOG_INTERVAL_MS = 1000;
const WATCHDOG_GRACE_MS = 1500;
const SETTINGS_CACHE_TTL_MS = 5_000;

const IDLE_STATE: SpeechTtsState = {
  status: 'idle',
  sourceKind: 'message',
  messageId: null,
  botId: null,
  botName: null,
  sessionId: null,
  projectId: null,
  projectName: null,
  relPath: null,
  title: null,
  excerpt: '',
  chunkIndex: 0,
  chunkCount: 0,
  engine: 'system',
  speed: DEFAULT_SPEECH_SPEED,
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
let activeEngine: SpeechEngineMode = 'system';
let activeSpeed = DEFAULT_SPEECH_SPEED;
let speakDelayTimer: ReturnType<typeof setTimeout> | null = null;
let resumeVerifyTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let lastSpeakStartedAt = 0;
let lifecycleListenersBound = false;

let cachedEngineMode: SpeechEngineMode = 'system';
let cachedSpeed = DEFAULT_SPEECH_SPEED;
let cachedSettingsFetchedAt = 0;

let activeAudioSession: {
  decode: (result: SpeechSynthesizeResult) => Promise<AudioBuffer>;
  session: SpeechWebAudioSession;
} | null = null;
let activePreviewResolve: (() => void) | null = null;
let currentChunkSynthesizedSpeed = DEFAULT_SPEECH_SPEED;
const prefetchCache = new Map<number, { promise: Promise<SpeechSynthesizeResult>; requestedSpeed: number }>();
let pendingStartupConfigPromise: Promise<{ mode: SpeechEngineMode; speed: number }> | null = null;

function resolveActivePreview(): void {
  const resolve = activePreviewResolve;
  activePreviewResolve = null;
  resolve?.();
}

function computeRelativePlaybackRate(targetSpeed: number, synthesizedSpeed: number): number {
  const base = Number.isFinite(synthesizedSpeed) && synthesizedSpeed > 0 ? synthesizedSpeed : 1.0;
  const raw = targetSpeed / base;
  return Math.max(0.25, Math.min(4.0, Math.round(raw * 1000) / 1000));
}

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

/**
 * Updates the in-memory speech engine config cache (called by Voice settings after save).
 */
export function updateCachedSpeechTtsConfig(config: { mode?: SpeechEngineMode; speed?: number }): void {
  if (config.mode) cachedEngineMode = config.mode;
  if (typeof config.speed === 'number') {
    cachedSpeed = clampSpeechSpeed(config.speed);
    activeSpeed = cachedSpeed;
    activeAudioSession?.session.setPlaybackRate(computeRelativePlaybackRate(cachedSpeed, currentChunkSynthesizedSpeed));
    setTtsState((prev) => (prev.status === 'idle' ? prev : { ...prev, speed: cachedSpeed }));
  }
  cachedSettingsFetchedAt = runtime.now();
}

export function setSpeechTtsSpeed(nextSpeed: number): void {
  const clamped = clampSpeechSpeed(nextSpeed);
  cachedSpeed = clamped;
  activeSpeed = clamped;
  activeAudioSession?.session.setPlaybackRate(computeRelativePlaybackRate(clamped, currentChunkSynthesizedSpeed));
  setTtsState((prev) => (prev.status === 'idle' ? prev : { ...prev, speed: clamped }));
  if (runtime === defaultRuntime) {
    void invoke('speech.updateSettings', { speed: clamped }).catch(() => {
      // Best-effort persist speed change.
    });
  }
}

export function getSpeechTtsSpeed(): number {
  return cachedSpeed;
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

function disposeActiveAudioSession(): void {
  prefetchCache.clear();
  currentChunkSynthesizedSpeed = DEFAULT_SPEECH_SPEED;
  resolveActivePreview();
  if (!activeAudioSession) return;
  activeAudioSession.session.dispose();
  activeAudioSession = null;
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

function hasSystemSpeechSynthesis(): boolean {
  if (runtime !== defaultRuntime) {
    return Boolean(runtime.getSynthesis());
  }
  return (
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

function hasWebAudioSupport(): boolean {
  if (runtime.createAudioSession) return true;
  return typeof window !== 'undefined' && typeof AudioContext !== 'undefined';
}

export function isSpeechTtsSupported(): boolean {
  return hasSystemSpeechSynthesis() || hasWebAudioSupport();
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
  disposeActiveAudioSession();
  pendingStartupConfigPromise = null;
  pendingChunks = [];
  activeEngine = 'system';
  setTtsState({ ...IDLE_STATE, speed: cachedSpeed });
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
    if (current.status !== 'speaking' || current.engine !== 'system') return;
    const synth = runtime.getSynthesis();
    if (!synth) {
      resetToIdle();
      return;
    }
    if (runtime.now() - lastSpeakStartedAt < WATCHDOG_GRACE_MS) return;
    if (!synth.speaking && !synth.pending && !synth.paused) {
      advanceAfterSystemChunk(seq, current.chunkIndex);
    }
  }, WATCHDOG_INTERVAL_MS);
}

function advanceAfterSystemChunk(seq: number, completedIndex: number): void {
  if (seq !== playbackSeq) return;
  const current = ttsState();
  if (current.status !== 'speaking') return;
  const nextIndex = completedIndex + 1;
  if (nextIndex >= pendingChunks.length) {
    resetToIdle();
    return;
  }
  const nextText = pendingChunks[nextIndex] ?? '';
  setTtsState((prev) => ({
    ...prev,
    chunkIndex: nextIndex,
    excerpt: buildSpeechExcerpt(nextText),
  }));
  speakSystemChunk(seq, nextIndex, false);
}

function speakSystemChunk(seq: number, index: number, deferAfterCancel: boolean): void {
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
    utterance.rate = clampSpeechSpeed(activeSpeed === 1.0 ? 1.05 : activeSpeed);
    utterance.onstart = () => {
      if (seq !== playbackSeq) return;
      lastSpeakStartedAt = runtime.now();
    };
    utterance.onend = () => {
      if (seq !== playbackSeq) return;
      advanceAfterSystemChunk(seq, index);
    };
    utterance.onerror = () => {
      if (seq !== playbackSeq) return;
      if (ttsState().status === 'paused') {
        detachActiveUtterance();
        return;
      }
      resetToIdle();
    };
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

function ensureAudioSession(): {
  decode: (result: SpeechSynthesizeResult) => Promise<AudioBuffer>;
  session: SpeechWebAudioSession;
} | null {
  if (activeAudioSession) return activeAudioSession;
  if (runtime.createAudioSession) {
    activeAudioSession = runtime.createAudioSession();
    return activeAudioSession;
  }
  if (typeof AudioContext === 'undefined') return null;
  const ctx = new AudioContext();
  activeAudioSession = {
    decode: (result) => decodeSpeechResultToAudioBuffer(ctx, result),
    session: createSpeechWebAudioSession(ctx),
  };
  return activeAudioSession;
}

function synthesizeChunkPromise(
  mode: Exclude<SpeechEngineMode, 'system'>,
  text: string,
  language: string,
  speed: number,
): Promise<SpeechSynthesizeResult> {
  if (runtime.synthesize) {
    return runtime.synthesize({ text, mode, language, speed });
  }
  return invoke<SpeechSynthesizeResult>('speech.synthesize', {
    text,
    mode,
    language,
    speed,
  });
}

function fetchOrPrefetchChunk(
  seq: number,
  index: number,
  mode: Exclude<SpeechEngineMode, 'system'>,
): { promise: Promise<SpeechSynthesizeResult>; requestedSpeed: number } | null {
  if (seq !== playbackSeq || index < 0 || index >= pendingChunks.length) return null;
  const existing = prefetchCache.get(index);
  if (existing) return existing;
  const text = pendingChunks[index];
  if (!text) return null;
  const requestedSpeed = activeSpeed;
  const promise = synthesizeChunkPromise(mode, text, activeLang, requestedSpeed);
  // Prevent unhandled rejection warnings if a prefetched chunk fails before it is awaited.
  promise.catch(() => {
    // Handled when chunk playback consumes the promise.
  });
  const entry = { promise, requestedSpeed };
  prefetchCache.set(index, entry);
  return entry;
}

function notifyFallbackToSystem(mode: Exclude<SpeechEngineMode, 'system'>, error: unknown): void {
  const code = error instanceof Error ? error.message : String(error ?? 'TTS_FAILED');
  if (runtime.onFallbackNotice) {
    runtime.onFallbackNotice(mode, code);
    return;
  }
  const message =
    mode === 'local'
      ? code.includes('TTS_LOCAL_NOT_INSTALLED')
        ? 'Local neural voice model is not downloaded. Switched to System voice.'
        : 'Local neural voice failed. Switched to System voice.'
      : 'Cloud voice failed. Switched to System voice.';
  toast.warning(message);
}

async function playSynthesizedChunk(
  seq: number,
  index: number,
  mode: Exclude<SpeechEngineMode, 'system'>,
): Promise<void> {
  if (seq !== playbackSeq) return;
  if (index >= pendingChunks.length) {
    resetToIdle();
    return;
  }

  const audio = ensureAudioSession();
  if (!audio) {
    fallbackToSystemFrom(seq, index, mode, new Error('WEB_AUDIO_UNAVAILABLE'));
    return;
  }

  // Trigger 1-chunk lookahead prefetch for chunk `index + 1` while playing chunk `index`.
  if (index + 1 < pendingChunks.length) {
    void fetchOrPrefetchChunk(seq, index + 1, mode);
  }

  try {
    const chunkEntry = fetchOrPrefetchChunk(seq, index, mode);
    if (!chunkEntry) {
      resetToIdle();
      return;
    }
    const result = await chunkEntry.promise;
    prefetchCache.delete(index);
    if (seq !== playbackSeq) return;

    const buffer = await audio.decode(result);
    if (seq !== playbackSeq) return;

    // If user paused while chunk was synthesizing, suspend context before starting playback.
    if (ttsState().status === 'paused') {
      await audio.session.pause();
    }
    if (seq !== playbackSeq) return;

    const synthesizedSpeed =
      typeof result.synthesizedSpeed === 'number' && result.synthesizedSpeed > 0
        ? result.synthesizedSpeed
        : chunkEntry.requestedSpeed;
    currentChunkSynthesizedSpeed = synthesizedSpeed;
    const relativeRate = computeRelativePlaybackRate(activeSpeed, synthesizedSpeed);

    const chunkText = pendingChunks[index] ?? '';
    setTtsState((prev) => ({
      ...prev,
      chunkIndex: index,
      excerpt: index > 0 || !prev.excerpt ? buildSpeechExcerpt(chunkText) : prev.excerpt,
    }));
    audio.session.playBuffer(buffer, relativeRate, () => {
      if (seq !== playbackSeq) return;
      const current = ttsState();
      if (current.status !== 'speaking' && current.status !== 'paused') return;
      const nextIndex = index + 1;
      if (nextIndex >= pendingChunks.length) {
        resetToIdle();
        return;
      }
      void playSynthesizedChunk(seq, nextIndex, mode);
    });
  } catch (err) {
    if (seq !== playbackSeq) return;
    fallbackToSystemFrom(seq, index, mode, err);
  }
}

function fallbackToSystemFrom(
  seq: number,
  index: number,
  failedMode: Exclude<SpeechEngineMode, 'system'>,
  error: unknown,
): void {
  if (seq !== playbackSeq) return;
  disposeActiveAudioSession();
  notifyFallbackToSystem(failedMode, error);
  if (!hasSystemSpeechSynthesis()) {
    resetToIdle();
    return;
  }
  activeEngine = 'system';
  setTtsState((prev) => ({ ...prev, engine: 'system', chunkIndex: index }));
  speakSystemChunk(seq, index, false);
}

/**
 * Plays a single synthesized preview clip (used by the Settings "Test voice" button).
 */
export async function playSynthesizedAudioPreview(result: SpeechSynthesizeResult, speed = 1.0): Promise<void> {
  stopSpeechTts();
  const audio = ensureAudioSession();
  if (!audio) return;
  const seq = ++playbackSeq;
  try {
    const buffer = await audio.decode(result);
    if (seq !== playbackSeq) return;
    const synthesizedSpeed =
      typeof result.synthesizedSpeed === 'number' && result.synthesizedSpeed > 0 ? result.synthesizedSpeed : 1.0;
    currentChunkSynthesizedSpeed = synthesizedSpeed;
    const relativeRate = computeRelativePlaybackRate(speed, synthesizedSpeed);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (activePreviewResolve === done) activePreviewResolve = null;
        resolve();
      };
      activePreviewResolve = done;
      audio.session.playBuffer(buffer, relativeRate, () => {
        if (seq === playbackSeq) disposeActiveAudioSession();
        done();
      });
    });
  } catch {
    if (seq === playbackSeq) disposeActiveAudioSession();
  } finally {
    if (seq === playbackSeq) resolveActivePreview();
  }
}

export function stopSpeechTts(): void {
  playbackSeq += 1;
  const synth = runtime.getSynthesis();
  clearTimers();
  detachActiveUtterance();
  disposeActiveAudioSession();
  pendingStartupConfigPromise = null;
  pendingChunks = [];
  activeEngine = 'system';
  setTtsState({ ...IDLE_STATE, speed: cachedSpeed });
  safeCancelSynthesis(synth);
}

export function pauseSpeechTts(): void {
  const current = ttsState();
  if (current.status !== 'speaking') return;

  if (current.engine !== 'system') {
    setTtsState((prev) => ({ ...prev, status: 'paused' }));
    void activeAudioSession?.session.pause();
    return;
  }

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

  if (current.engine !== 'system') {
    setTtsState((prev) => ({ ...prev, status: 'speaking' }));
    void activeAudioSession?.session.resume();
    return;
  }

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
          speakSystemChunk(replaySeq, chunkToReplay, needsDelay);
        }
      }, RESUME_VERIFY_DELAY_MS);
      return;
    } catch {
      // Fall back to re-speaking from the current chunk below.
    }
  }

  const nextSeq = ++playbackSeq;
  const needsDelay = Boolean(synth.speaking || synth.pending);
  safeCancelSynthesis(synth);
  speakSystemChunk(nextSeq, Math.min(current.chunkIndex, Math.max(0, pendingChunks.length - 1)), needsDelay);
}

export function togglePauseSpeechTts(): void {
  const status = ttsState().status;
  if (status === 'speaking') pauseSpeechTts();
  else if (status === 'paused') resumeSpeechTts();
}

export function stepSpeechTtsChunk(delta: -1 | 1): void {
  const current = ttsState();
  if (current.status === 'idle' || pendingChunks.length <= 1) return;
  const targetIndex = Math.max(0, Math.min(pendingChunks.length - 1, current.chunkIndex + delta));
  if (targetIndex === current.chunkIndex) return;

  const seq = ++playbackSeq;
  const startupPromise = pendingStartupConfigPromise;
  clearTimers();
  detachActiveUtterance();
  // Stop only the current audio buffer node without closing AudioContext or clearing prefetchCache
  // so +1 stepping reuses the already-prefetched chunk seamlessly.
  activeAudioSession?.session.stop();
  const synth = runtime.getSynthesis();
  const wasSystemActive = Boolean(synth?.speaking || synth?.pending || synth?.paused);
  safeCancelSynthesis(synth);

  const excerptText = pendingChunks[targetIndex] ?? '';
  setTtsState((prev) => ({
    ...prev,
    status: 'speaking',
    chunkIndex: targetIndex,
    excerpt: buildSpeechExcerpt(excerptText),
  }));

  if (startupPromise) {
    void startupPromise.then((cfg) => {
      if (seq !== playbackSeq) return;
      activeEngine = cfg.mode;
      activeSpeed = clampSpeechSpeed(cfg.speed);
      setTtsState((prev) => (prev.status === 'idle' ? prev : { ...prev, engine: activeEngine, speed: activeSpeed }));
      if (cfg.mode === 'system') {
        speakSystemChunk(seq, targetIndex, wasSystemActive);
        return;
      }
      void playSynthesizedChunk(seq, targetIndex, cfg.mode);
    });
    return;
  }

  if (activeEngine === 'system') {
    speakSystemChunk(seq, targetIndex, wasSystemActive);
    return;
  }
  void playSynthesizedChunk(seq, targetIndex, activeEngine);
}

async function resolveSpeechConfigForStart(): Promise<{ mode: SpeechEngineMode; speed: number }> {
  if (runtime.getSettings) {
    return runtime.getSettings();
  }
  if (runtime !== defaultRuntime) {
    return { mode: 'system', speed: cachedSpeed };
  }
  const now = runtime.now();
  if (cachedSettingsFetchedAt > 0 && now - cachedSettingsFetchedAt < SETTINGS_CACHE_TTL_MS) {
    return { mode: cachedEngineMode, speed: cachedSpeed };
  }
  try {
    const snap = await invoke<SpeechSettingsSnapshot>('speech.getSettings');
    cachedEngineMode = snap.settings.mode;
    cachedSpeed = clampSpeechSpeed(snap.settings.speed);
    cachedSettingsFetchedAt = runtime.now();
  } catch {
    // Keep cached/default system mode if host settings are unreachable.
  }
  return { mode: cachedEngineMode, speed: cachedSpeed };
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
  activeLang = detectSpeechLanguage(cleaned);
  activeSpeed = cachedSpeed;
  activeEngine = cachedEngineMode;

  setTtsState({
    status: 'speaking',
    sourceKind: 'message',
    messageId,
    botId: meta?.botId ?? null,
    botName: meta?.botName ?? null,
    sessionId: meta?.sessionId ?? null,
    projectId: null,
    projectName: null,
    relPath: null,
    title: null,
    excerpt: buildSpeechExcerpt(cleaned, meta?.excerpt),
    chunkIndex: 0,
    chunkCount: chunks.length,
    engine: activeEngine,
    speed: activeSpeed,
  });

  // Fast synchronous path for unit tests running with a system synthesis mock (no custom getSettings hook).
  if (runtime !== defaultRuntime && !runtime.getSettings) {
    speakSystemChunk(seq, 0, wasActive);
    return;
  }

  const configPromise = resolveSpeechConfigForStart();
  pendingStartupConfigPromise = configPromise;
  void configPromise.then((cfg) => {
    if (pendingStartupConfigPromise === configPromise) {
      pendingStartupConfigPromise = null;
    }
    if (seq !== playbackSeq) return;
    activeEngine = cfg.mode;
    activeSpeed = clampSpeechSpeed(cfg.speed);
    setTtsState((prev) => (prev.status === 'idle' ? prev : { ...prev, engine: activeEngine, speed: activeSpeed }));
    if (cfg.mode === 'system') {
      speakSystemChunk(seq, 0, wasActive);
      return;
    }
    void playSynthesizedChunk(seq, 0, cfg.mode);
  });
}

export function speakProjectFile(
  source: SpeechTtsProjectFileSource,
  markdown: string,
  options?: { startParagraphIndex?: number; startOffset?: number },
): void {
  if (!isSpeechTtsSupported()) return;
  bindWindowLifecycleOnce();

  const current = ttsState();
  if (
    current.status !== 'idle' &&
    current.sourceKind === 'project_file' &&
    current.projectId === source.projectId &&
    current.relPath === source.relPath &&
    options?.startParagraphIndex === undefined &&
    options?.startOffset === undefined
  ) {
    stopSpeechTts();
    return;
  }

  const synth = runtime.getSynthesis();
  const wasActive = Boolean(current.status !== 'idle' || synth?.speaking || synth?.pending || synth?.paused);
  stopSpeechTts();

  const prepared = prepareProjectMarkdownForSpeech(markdown, options);
  if (prepared.chunks.length === 0) return;

  const seq = ++playbackSeq;
  pendingChunks = prepared.chunks.map((c) => c.text);
  const startIdx = prepared.startChunkIndex;
  activeLang = detectSpeechLanguage(prepared.cleanedText);
  activeSpeed = cachedSpeed;
  activeEngine = cachedEngineMode;

  setTtsState({
    status: 'speaking',
    sourceKind: 'project_file',
    messageId: null,
    botId: null,
    botName: null,
    sessionId: null,
    projectId: source.projectId,
    projectName: source.projectName,
    relPath: source.relPath,
    title: source.title,
    excerpt: buildSpeechExcerpt(pendingChunks[startIdx] ?? prepared.cleanedText),
    chunkIndex: startIdx,
    chunkCount: pendingChunks.length,
    engine: activeEngine,
    speed: activeSpeed,
  });

  if (runtime !== defaultRuntime && !runtime.getSettings) {
    speakSystemChunk(seq, startIdx, wasActive);
    return;
  }

  const configPromise = resolveSpeechConfigForStart();
  pendingStartupConfigPromise = configPromise;
  void configPromise.then((cfg) => {
    if (pendingStartupConfigPromise === configPromise) {
      pendingStartupConfigPromise = null;
    }
    if (seq !== playbackSeq) return;
    activeEngine = cfg.mode;
    activeSpeed = clampSpeechSpeed(cfg.speed);
    setTtsState((prev) => (prev.status === 'idle' ? prev : { ...prev, engine: activeEngine, speed: activeSpeed }));
    if (cfg.mode === 'system') {
      speakSystemChunk(seq, startIdx, wasActive);
      return;
    }
    void playSynthesizedChunk(seq, startIdx, cfg.mode);
  });
}

export function isSpeakingProjectFile(projectId: string, relPath: string): boolean {
  const s = ttsState();
  return s.status !== 'idle' && s.sourceKind === 'project_file' && s.projectId === projectId && s.relPath === relPath;
}

export function isSpeechTtsActive(state: SpeechTtsState = ttsState()): boolean {
  return (
    state.status !== 'idle' &&
    (Boolean(state.messageId) || (state.sourceKind === 'project_file' && Boolean(state.projectId && state.relPath)))
  );
}

export function useSpeechTtsState() {
  return ttsState;
}

export function useSpeakingMessageId() {
  return () => (ttsState().status === 'idle' ? null : ttsState().messageId);
}

/**
 * Replaces the speech synthesis runtime for deterministic unit testing. Pass `null` to restore browser defaults.
 */
export function setSpeechTtsRuntimeForTest(override: SpeechTtsRuntime | null): void {
  stopSpeechTts();
  runtime = override ?? defaultRuntime;
  cachedEngineMode = 'system';
  cachedSpeed = DEFAULT_SPEECH_SPEED;
  cachedSettingsFetchedAt = 0;
}
