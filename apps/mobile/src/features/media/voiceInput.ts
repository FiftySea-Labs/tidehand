import { tMobile } from '../../i18n';
import { requireOptionalNativeModule } from 'expo-modules-core';

export interface VoiceDictationErrorEvent {
  error?: string;
  message?: string;
}

interface SpeechRecognitionNativeModule {
  isRecognitionAvailable?: () => boolean;
  requestPermissionsAsync?: () => Promise<{ granted?: boolean }>;
  start?: (options: { lang?: string; interimResults?: boolean; continuous?: boolean }) => void;
  stop?: () => void;
  addListener?: (
    event: string,
    listener: (payload: { results?: Array<{ transcript?: string }>; error?: string; message?: string }) => void,
  ) => { remove(): void };
}

export interface VoiceDictationSession {
  mode: 'native' | 'keyboard_fallback';
  stop(): void;
}

/**
 * Runtime-safe system speech dictation adapter (M13 P0).
 * Uses the native `ExpoSpeechRecognition` module when linked and available on the device;
 * gracefully falls back to the OS keyboard dictation prompt otherwise, cleans up all
 * native listeners on `'end'` or `'error'`, and keeps `stop()` strictly idempotent.
 */
export async function startSystemVoiceDictation(options: {
  language: 'en' | 'zh-CN';
  onTranscript: (text: string) => void;
  onEnd?: () => void;
  onError?: (err: VoiceDictationErrorEvent) => void;
  /** Optional cancellation probe checked after async permission prompt before touching the global native recognizer. */
  shouldAbort?: () => boolean;
}): Promise<VoiceDictationSession> {
  const nativeMod = requireOptionalNativeModule<SpeechRecognitionNativeModule>('ExpoSpeechRecognition');
  if (!nativeMod || typeof nativeMod.start !== 'function') {
    return {
      mode: 'keyboard_fallback',
      stop() {},
    };
  }

  if (typeof nativeMod.isRecognitionAvailable === 'function') {
    let available = false;
    try {
      available = nativeMod.isRecognitionAvailable() === true;
    } catch {
      available = false;
    }
    if (!available) {
      return {
        mode: 'keyboard_fallback',
        stop() {},
      };
    }
  }

  if (typeof nativeMod.requestPermissionsAsync === 'function') {
    const perm = await nativeMod.requestPermissionsAsync();
    if (options.shouldAbort?.()) {
      return {
        mode: 'native',
        stop() {},
      };
    }
    if (!perm?.granted) {
      throw new Error('MICROPHONE_PERMISSION_DENIED');
    }
  }

  if (options.shouldAbort?.()) {
    return {
      mode: 'native',
      stop() {},
    };
  }

  let finished = false;
  let subResult: { remove(): void } | undefined;
  let subEnd: { remove(): void } | undefined;
  let subError: { remove(): void } | undefined;

  const removeListeners = () => {
    subResult?.remove();
    subEnd?.remove();
    subError?.remove();
    subResult = undefined;
    subEnd = undefined;
    subError = undefined;
  };

  const settleOnce = (notifyEnd: boolean) => {
    if (finished) return false;
    finished = true;
    removeListeners();
    if (notifyEnd) {
      options.onEnd?.();
    }
    return true;
  };

  subResult = nativeMod.addListener?.('result', (ev) => {
    if (finished) return;
    const transcript = ev?.results?.[0]?.transcript;
    if (typeof transcript === 'string' && transcript.trim()) {
      options.onTranscript(transcript);
    }
  });
  subEnd = nativeMod.addListener?.('end', () => {
    settleOnce(true);
  });
  subError = nativeMod.addListener?.('error', (ev) => {
    if (finished) return;
    const errorPayload: VoiceDictationErrorEvent = {
      error: typeof ev?.error === 'string' ? ev.error : undefined,
      message: typeof ev?.message === 'string' ? ev.message : undefined,
    };
    settleOnce(true);
    options.onError?.(errorPayload);
  });

  try {
    nativeMod.start({
      lang: tMobile(options.language, 'mobile.flows.enUs'),
      interimResults: true,
      continuous: false,
    });
  } catch (err) {
    settleOnce(false);
    throw err;
  }

  return {
    mode: 'native',
    stop() {
      if (!settleOnce(false)) return;
      try {
        nativeMod.stop?.();
      } catch {
        // Ignore native recognizer teardown errors after listeners are detached.
      }
    },
  };
}

export interface VoiceDictationController {
  isListening(): boolean;
  toggle(params: {
    language: 'en' | 'zh-CN';
    onTranscript: (text: string) => void;
    onKeyboardFallback?: () => void;
    onError?: (err: VoiceDictationErrorEvent | Error) => void;
  }): Promise<void>;
  stop(): void;
  dispose(): void;
}

/**
 * Generation-fenced controller wrapping `startSystemVoiceDictation` for mobile composers.
 * Ensures calling `stop()` (e.g. synchronously on Send or conversation switch) immediately
 * invalidates any in-flight permission prompt and drops late native interim/final transcripts
 * so a cleared composer can never be repopulated after submission.
 */
export function createVoiceDictationController(options: {
  onListeningChange: (listening: boolean) => void;
  startDictation?: typeof startSystemVoiceDictation;
  onBeforeStart?: () => void;
}): VoiceDictationController {
  const startDictation = options.startDictation ?? startSystemVoiceDictation;
  let activeSession: VoiceDictationSession | null = null;
  let listening = false;
  let starting = false;
  let disposed = false;
  let generation = 0;

  const setListeningState = (next: boolean) => {
    if (listening === next) return;
    listening = next;
    if (!disposed) {
      options.onListeningChange(next);
    }
  };

  const stopInternal = () => {
    generation += 1;
    starting = false;
    const prev = activeSession;
    activeSession = null;
    prev?.stop();
    setListeningState(false);
  };

  return {
    isListening() {
      return listening;
    },

    stop() {
      stopInternal();
    },

    dispose() {
      disposed = true;
      stopInternal();
    },

    async toggle(params) {
      if (disposed) return;
      if (listening || activeSession) {
        stopInternal();
        return;
      }
      if (starting) return;

      options.onBeforeStart?.();
      starting = true;
      const myGen = ++generation;
      let settled = false;
      try {
        const session = await startDictation({
          language: params.language,
          shouldAbort: () => disposed || generation !== myGen,
          onTranscript: (text) => {
            if (disposed || generation !== myGen) return;
            params.onTranscript(text);
          },
          onEnd: () => {
            if (generation !== myGen) return;
            settled = true;
            activeSession = null;
            setListeningState(false);
          },
          onError: (err) => {
            if (generation !== myGen) return;
            settled = true;
            activeSession = null;
            setListeningState(false);
            params.onError?.(err);
          },
        });
        if (disposed || generation !== myGen) {
          session.stop();
          return;
        }
        if (settled) {
          return;
        }
        if (session.mode === 'keyboard_fallback') {
          params.onKeyboardFallback?.();
          return;
        }
        activeSession = session;
        setListeningState(true);
      } catch (err) {
        if (disposed || generation !== myGen) return;
        setListeningState(false);
        params.onError?.(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (generation === myGen) {
          starting = false;
        }
      }
    },
  };
}
