import { tMobile } from '../../i18n';
import { requireOptionalNativeModule } from 'expo-modules-core';

interface SpeechRecognitionNativeModule {
  requestPermissionsAsync?: () => Promise<{ granted?: boolean }>;
  start?: (options: { lang?: string; interimResults?: boolean; continuous?: boolean }) => void;
  stop?: () => void;
  addListener?: (
    event: string,
    listener: (payload: { results?: Array<{ transcript?: string }> }) => void,
  ) => { remove(): void };
}

export interface VoiceDictationSession {
  mode: 'native' | 'keyboard_fallback';
  stop(): void;
}

/**
 * Runtime-safe system speech dictation adapter (M13 P0).
 * Uses the native `ExpoSpeechRecognition` module when linked into the binary;
 * gracefully falls back to the OS keyboard dictation prompt otherwise so builds
 * never crash or require extra native Pods to boot.
 */
export async function startSystemVoiceDictation(options: {
  language: 'en' | 'zh-CN';
  onTranscript: (text: string) => void;
  onEnd?: () => void;
}): Promise<VoiceDictationSession> {
  const nativeMod = requireOptionalNativeModule<SpeechRecognitionNativeModule>('ExpoSpeechRecognition');
  if (!nativeMod || typeof nativeMod.start !== 'function') {
    return {
      mode: 'keyboard_fallback',
      stop() {},
    };
  }

  if (typeof nativeMod.requestPermissionsAsync === 'function') {
    const perm = await nativeMod.requestPermissionsAsync();
    if (!perm?.granted) {
      throw new Error('MICROPHONE_PERMISSION_DENIED');
    }
  }

  const subResult = nativeMod.addListener?.('result', (ev) => {
    const transcript = ev?.results?.[0]?.transcript;
    if (typeof transcript === 'string' && transcript.trim()) {
      options.onTranscript(transcript);
    }
  });
  const subEnd = nativeMod.addListener?.('end', () => {
    subResult?.remove();
    subEnd?.remove();
    options.onEnd?.();
  });

  nativeMod.start({
    lang: tMobile(options.language, 'mobile.flows.enUs'),
    interimResults: true,
    continuous: false,
  });

  return {
    mode: 'native',
    stop() {
      subResult?.remove();
      subEnd?.remove();
      nativeMod.stop?.();
    },
  };
}
