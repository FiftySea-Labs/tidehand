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

  let unlocked = true;
  const protectedShare = shareFileSafely('file:///tmp/private.png', { canShare: () => unlocked });
  unlocked = false;
  assert.equal((await protectedShare).ok, false);
  assert.equal(shareCalls.length, 1);
});

test('createVoiceDictationController stops active session on Send, drops late transcripts, and fences pending starts', async () => {
  const { createVoiceDictationController } = await import('./voiceInput');

  const listeningHistory: boolean[] = [];
  const transcripts: string[] = [];
  let stopCount = 0;
  let capturedOnTranscript: ((text: string) => void) | undefined;
  let capturedOnEnd: (() => void) | undefined;
  let startCalls = 0;

  const ctrl = createVoiceDictationController({
    onListeningChange: (next) => listeningHistory.push(next),
    startDictation: async (opts) => {
      startCalls += 1;
      capturedOnTranscript = opts.onTranscript;
      capturedOnEnd = opts.onEnd;
      return {
        mode: 'native',
        stop: () => {
          stopCount += 1;
        },
      };
    },
  });

  await ctrl.toggle({
    language: 'zh-CN',
    onTranscript: (text) => transcripts.push(text),
  });
  assert.equal(ctrl.isListening(), true);
  capturedOnTranscript?.('帮我看看最新');
  assert.deepEqual(transcripts, ['帮我看看最新']);

  // Synchronously stop dictation on Send -> native session stops and listening resets immediately.
  ctrl.stop();
  assert.equal(ctrl.isListening(), false);
  assert.equal(stopCount, 1);

  // Late cumulative transcript arriving after Send MUST be dropped and never repopulate draft.
  capturedOnTranscript?.('帮我看看最新的新闻');
  capturedOnEnd?.();
  assert.deepEqual(transcripts, ['帮我看看最新']);
  assert.deepEqual(listeningHistory, [true, false]);

  // Stopping while a new start is awaiting permission resolution immediately tears down the resolved session.
  let resolvePendingStart: ((s: { mode: 'native'; stop(): void }) => void) | null = null;
  let lateStopCalls = 0;
  let lateOnTranscript: ((text: string) => void) | undefined;
  const pendingCtrl = createVoiceDictationController({
    onListeningChange: () => {},
    startDictation: (opts) => {
      lateOnTranscript = opts.onTranscript;
      return new Promise((resolve) => {
        resolvePendingStart = resolve;
      });
    },
  });

  const p1 = pendingCtrl.toggle({ language: 'zh-CN', onTranscript: (t) => transcripts.push(t) });
  // Concurrent toggle while starting must be ignored.
  const p2 = pendingCtrl.toggle({ language: 'zh-CN', onTranscript: (t) => transcripts.push(t) });
  pendingCtrl.stop();
  resolvePendingStart!({
    mode: 'native',
    stop: () => {
      lateStopCalls += 1;
    },
  });
  await Promise.all([p1, p2]);
  lateOnTranscript?.('should-never-write');

  assert.equal(startCalls, 1);
  assert.equal(lateStopCalls, 1);
  assert.equal(pendingCtrl.isListening(), false);
  assert.deepEqual(transcripts, ['帮我看看最新']);
});

test('createVoiceDictationController handles synchronous start error and prevents stale gen1 permission from stopping gen2', async () => {
  const { createVoiceDictationController, startSystemVoiceDictation } = await import('./voiceInput');

  // 1. Synchronous native error during start() must not stick controller in listening=true.
  const listeningStates: boolean[] = [];
  const errors: string[] = [];
  const syncErrCtrl = createVoiceDictationController({
    onListeningChange: (next) => listeningStates.push(next),
    startDictation: async (opts) => {
      opts.onEnd?.();
      opts.onError?.({ error: 'audio-capture', message: 'Audio session busy' });
      return { mode: 'native', stop() {} };
    },
  });
  await syncErrCtrl.toggle({
    language: 'zh-CN',
    onTranscript: () => {},
    onError: (err) => errors.push(err instanceof Error ? err.message : (err.error ?? '')),
  });
  assert.equal(syncErrCtrl.isListening(), false);
  assert.deepEqual(listeningStates, []);
  assert.deepEqual(errors, ['audio-capture']);

  // 2. toggle -> stop -> toggle: stale gen1 permission resolving late must abort via shouldAbort
  // without calling global nativeMod.start() or nativeMod.stop() on active gen2.
  const permResolvers: Array<(perm: { granted: boolean }) => void> = [];
  const nativeCalls: string[] = [];
  activeMockSpeechModule = {
    isRecognitionAvailable: () => true,
    requestPermissionsAsync: () =>
      new Promise((resolve) => {
        permResolvers.push(resolve);
      }),
    start: () => {
      nativeCalls.push('start');
    },
    stop: () => {
      nativeCalls.push('stop');
    },
    addListener: () => ({ remove: () => {} }),
  };

  const crossGenCtrl = createVoiceDictationController({
    onListeningChange: () => {},
    startDictation: startSystemVoiceDictation,
  });

  const gen1Promise = crossGenCtrl.toggle({ language: 'zh-CN', onTranscript: () => {} });
  await Promise.resolve();
  crossGenCtrl.stop();
  const gen2Promise = crossGenCtrl.toggle({ language: 'zh-CN', onTranscript: () => {} });
  await Promise.resolve();

  // Gen 2 permission resolves first and starts listening.
  permResolvers[1]!({ granted: true });
  await gen2Promise;
  assert.equal(crossGenCtrl.isListening(), true);
  assert.deepEqual(nativeCalls, ['start']);

  // Gen 1 permission resolves late: MUST abort cleanly without touching nativeMod.
  permResolvers[0]!({ granted: true });
  await gen1Promise;
  assert.equal(crossGenCtrl.isListening(), true);
  assert.deepEqual(nativeCalls, ['start']);
});
