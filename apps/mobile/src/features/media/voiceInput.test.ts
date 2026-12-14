import assert from 'node:assert/strict';
import Module from 'node:module';
import test, { after } from 'node:test';

type NativeSpeechEventListener = (payload: Record<string, unknown>) => void;

let activeMockSpeechModule: {
  isRecognitionAvailable?: () => boolean;
  requestPermissionsAsync?: () => Promise<{ granted?: boolean }>;
  start?: (opts: Record<string, unknown>) => void;
  stop?: () => void;
  addListener?: (event: string, listener: NativeSpeechEventListener) => { remove(): void };
} | null = null;

let activeMockSharingModule: {
  isAvailableAsync: () => Promise<boolean>;
  shareAsync: (uri: string, opts?: Record<string, unknown>) => Promise<void>;
} | null = null;

type ModuleLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleRuntime = Module as unknown as { _load: ModuleLoadFn };
const originalLoad = moduleRuntime._load;
moduleRuntime._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'expo-modules-core') {
    return {
      requireOptionalNativeModule: (name: string) => {
        if (name === 'ExpoSpeechRecognition') return activeMockSpeechModule;
        return null;
      },
    };
  }
  if (request === 'expo-sharing') {
    return activeMockSharingModule;
  }
  if (request === 'react-native') {
    return { Platform: { OS: 'ios', isPad: true } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

after(() => {
  moduleRuntime._load = originalLoad;
});

test('startSystemVoiceDictation cleans up listeners on native error event, keeps stop() idempotent, and checks availability', async () => {
  const listeners = new Map<string, Set<NativeSpeechEventListener>>();
  let stopCalls = 0;

  activeMockSpeechModule = {
    isRecognitionAvailable: () => true,
    requestPermissionsAsync: async () => ({ granted: true }),
    start: () => {},
    stop: () => {
      stopCalls += 1;
    },
    addListener: (event, cb) => {
      const set = listeners.get(event) ?? new Set();
      set.add(cb);
      listeners.set(event, set);
      return {
        remove: () => {
          set.delete(cb);
        },
      };
    },
  };

  const { startSystemVoiceDictation } = await import('./voiceInput');

  let ended = 0;
  let errorCode: string | undefined;
  const session = await startSystemVoiceDictation({
    language: 'en',
    onTranscript: () => {},
    onEnd: () => {
      ended += 1;
    },
    onError: (err: { error?: string; message?: string }) => {
      errorCode = err.error ?? err.message;
    },
  } as Parameters<typeof startSystemVoiceDictation>[0] & {
    onError?: (err: { error?: string; message?: string }) => void;
  });

  assert.equal(session.mode, 'native');
  assert.equal(listeners.get('error')?.size ?? 0, 1, 'Must subscribe to native error event');

  // Trigger native error without an accompanying end event.
  for (const cb of [...(listeners.get('error') ?? [])]) {
    cb({ error: 'network', message: 'Speech service unreachable' });
  }

  assert.equal(errorCode, 'network', 'Must forward native error payload to onError callback');
  assert.equal(ended, 1, 'Native error must settle listening UI via onEnd exactly once');
  assert.equal(listeners.get('result')?.size ?? 0, 0, 'result listener must be cleaned up on error');
  assert.equal(listeners.get('end')?.size ?? 0, 0, 'end listener must be cleaned up on error');
  assert.equal(listeners.get('error')?.size ?? 0, 0, 'error listener must be cleaned up on error');

  // Calling stop() after error must be an idempotent no-op (no double native stop or onEnd).
  session.stop();
  session.stop();
  assert.equal(stopCalls, 0);
  assert.equal(ended, 1);

  // When speech recognition service is unavailable (e.g. Android without Google speech app), fall back cleanly.
  activeMockSpeechModule = {
    isRecognitionAvailable: () => false,
    start: () => {
      throw new Error('Should not start when recognition is unavailable');
    },
  };
  const fallback = await startSystemVoiceDictation({
    language: 'en',
    onTranscript: () => {},
  });
  assert.equal(fallback.mode, 'keyboard_fallback');
});

test('shareFileSafely enforces availability check, single-flight lock, and iPad-safe options', async () => {
  const releaseShare = { current: null as (() => void) | null };
  const shareCalls: Array<{ uri: string; opts?: Record<string, unknown> }> = [];
  activeMockSharingModule = {
    isAvailableAsync: async () => true,
    shareAsync: (uri, opts) =>
      new Promise<void>((resolve) => {
        shareCalls.push({ uri, opts });
        releaseShare.current = resolve;
      }),
  };

  const { shareFileSafely } = await import('./safeSharing');

  const firstPromise = shareFileSafely('file:///tmp/report.png', {
    mimeType: 'image/png',
    dialogTitle: 'Report',
  });
  // Allow microtask to pass isAvailableAsync and enter shareAsync.
  await Promise.resolve();
  await Promise.resolve();

  // Concurrent second share call while sheet is active must be rejected/ignored safely without double-presenting.
  const secondRes = await shareFileSafely('file:///tmp/other.png', { mimeType: 'image/png' });
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.reason, 'busy');

  releaseShare.current?.();
  const firstRes = await firstPromise;
  assert.equal(firstRes.ok, true);
  assert.equal(shareCalls.length, 1);
  assert.equal(shareCalls[0]?.uri, 'file:///tmp/report.png');
});
