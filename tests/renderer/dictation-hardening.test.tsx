import { createRoot, createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_DICTATION_PCM_BYTES, MAX_DICTATION_SECONDS } from '../../src/shared/dictation';
import { BotComposer } from '../../src/renderer/features/bots/BotComposer';
import type { Bot, Conversation } from '../../src/renderer/features/bots/live-types';
import { createDictationController } from '../../src/renderer/features/bots/useDictation';
import {
  flushUi,
  installMockBridge,
  renderWithProviders,
  type MockBridgeController,
  type RenderedView,
} from './render-helper';

function makeBot(id = 'bot-dict-1'): Bot {
  return {
    id,
    version: 1,
    name: 'DictBot',
    role: 'Assistant',
    archived: false,
  } as unknown as Bot;
}

function makeSession(id = 'sess-dict-1', botId = 'bot-dict-1'): Conversation {
  return {
    id,
    botId,
    title: 'Dictation chat',
    purpose: 'chat',
    archived: false,
    updatedAt: 100,
  } as unknown as Conversation;
}

describe('Desktop dictation hardening (5-min cap, worklet fallback timeout, cancellation epoch, session switch cleanup)', () => {
  let view: RenderedView | undefined;
  let bridge: MockBridgeController | undefined;
  const origAudioContext = globalThis.AudioContext;
  const origWorkletNode = globalThis.AudioWorkletNode;
  const origMediaDevices = navigator.mediaDevices;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    vi.useRealTimers();
    view?.unmount();
    view = undefined;
    bridge?.restore();
    bridge = undefined;
    (globalThis as { AudioContext?: unknown }).AudioContext = origAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = origWorkletNode;
    Object.defineProperty(navigator, 'mediaDevices', { value: origMediaDevices, configurable: true });
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('caps accumulated PCM16 samples to exact 5-minute limit (MAX_DICTATION_PCM_BYTES)', async () => {
    let sentPcmBytes = 0;
    let scriptCallback: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | undefined;

    class FakeAudioContext {
      sampleRate = 16_000;
      destination = {};
      audioWorklet = undefined;
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
        set onaudioprocess(fn: (ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) {
          scriptCallback = fn;
        },
      });
    }

    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
      configurable: true,
    });
    (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = undefined;

    bridge = installMockBridge({
      handlers: {
        'dictation.requestMicPermission': () => ({ micPermission: 'granted' }),
        'dictation.transcribe': (payload) => {
          const b64 = typeof payload?.pcm16Base64 === 'string' ? payload.pcm16Base64 : '';
          sentPcmBytes = Buffer.from(b64, 'base64').byteLength;
          return { text: 'capped ok', engine: 'local', model: 'm', durationMs: 1 };
        },
      },
    });

    let ctrl!: ReturnType<typeof createDictationController>;
    let disposeRoot!: () => void;
    createRoot((dispose) => {
      disposeRoot = dispose;
      ctrl = createDictationController({
        disabled: () => false,
        onTranscript: () => {},
      });
    });

    try {
      await ctrl.start();
      expect(scriptCallback).toBeDefined();
      const oneSecond = new Float32Array(16_000).fill(0.1);
      for (let i = 0; i < MAX_DICTATION_SECONDS + 5; i += 1) {
        scriptCallback!({ inputBuffer: { getChannelData: () => oneSecond } });
      }
      await ctrl.stopAndTranscribe();
      expect(sentPcmBytes).toBe(MAX_DICTATION_PCM_BYTES);
    } finally {
      disposeRoot();
    }
  });

  it('times out hung AudioWorklet addModule() at 2s and falls back cleanly to ScriptProcessorNode', async () => {
    vi.useFakeTimers();
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:fake-worklet');
    URL.revokeObjectURL = revokeSpy;

    class HungWorkletAudioContext {
      sampleRate = 16_000;
      destination = {};
      audioWorklet = {
        addModule: vi.fn(() => new Promise<void>(() => {})),
      };
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createGain = () => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
    }

    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
      configurable: true,
    });
    (globalThis as { AudioContext?: unknown }).AudioContext = HungWorkletAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = class {};

    bridge = installMockBridge({
      handlers: {
        'dictation.requestMicPermission': () => ({ micPermission: 'granted' }),
      },
    });

    let ctrl!: ReturnType<typeof createDictationController>;
    let disposeRoot!: () => void;
    createRoot((dispose) => {
      disposeRoot = dispose;
      ctrl = createDictationController({
        disabled: () => false,
        onTranscript: () => {},
      });
    });

    try {
      const startPromise = ctrl.start();
      await vi.advanceTimersByTimeAsync(2_100);
      await startPromise;
      expect(ctrl.recording()).toBe(true);
      expect(ctrl.captureEngine()).toBe('script-processor');
      expect(revokeSpy).toHaveBeenCalledWith('blob:fake-worklet');
      ctrl.cancel();
    } finally {
      disposeRoot();
    }
  });

  it('stopping while AudioWorklet.addModule() is hanging leaks zero AudioContext, MediaStream, or setInterval timers', async () => {
    vi.useFakeTimers();
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:hung-worklet');
    URL.revokeObjectURL = revokeSpy;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    let notifyAddModuleCalled!: () => void;
    const addModuleCalled = new Promise<void>((resolve) => {
      notifyAddModuleCalled = resolve;
    });
    const createdContexts: Array<{ close: ReturnType<typeof vi.fn>; createScriptProcessor: ReturnType<typeof vi.fn> }> =
      [];

    class HungWorkletAudioContext {
      sampleRate = 16_000;
      destination = {};
      audioWorklet = {
        addModule: vi.fn(() => {
          notifyAddModuleCalled();
          return new Promise<void>(() => {});
        }),
      };
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createGain = () => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }));
      constructor() {
        createdContexts.push(this);
      }
    }

    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
      configurable: true,
    });
    (globalThis as { AudioContext?: unknown }).AudioContext = HungWorkletAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = class {};

    bridge = installMockBridge({
      handlers: {
        'dictation.requestMicPermission': () => ({ micPermission: 'granted' }),
      },
    });

    let ctrl!: ReturnType<typeof createDictationController>;
    let disposeRoot!: () => void;
    createRoot((dispose) => {
      disposeRoot = dispose;
      ctrl = createDictationController({
        disabled: () => false,
        onTranscript: () => {},
      });
    });

    try {
      const startPromise = ctrl.start();
      await addModuleCalled;

      // recording() must stay false until worklet or ScriptProcessorNode is actually attached.
      expect(ctrl.recording()).toBe(false);

      // User stops dictation while addModule() is still hanging.
      await ctrl.stopAndTranscribe();
      expect(ctrl.recording()).toBe(false);
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(createdContexts).toHaveLength(1);
      expect(createdContexts[0]!.close).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:hung-worklet');

      // Advance past the 2s addModule timeout so the hung start() wakes up into its catch block.
      await vi.advanceTimersByTimeAsync(5_000);
      await startPromise;

      // Must NOT spawn a fallback AudioContext, ScriptProcessorNode, or 250ms interval timer.
      expect(createdContexts).toHaveLength(1);
      expect(createdContexts[0]!.createScriptProcessor).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(ctrl.recording()).toBe(false);
    } finally {
      setIntervalSpy.mockRestore();
      disposeRoot();
    }
  });

  it('cancelling mid-getUserMedia stops returned MediaStream tracks immediately and never starts recording', async () => {
    let resolveStream!: (stream: { getTracks: () => Array<{ stop: ReturnType<typeof vi.fn> }> }) => void;
    let notifyGumCalled!: () => void;
    const gumCalled = new Promise<void>((resolve) => {
      notifyGumCalled = resolve;
    });
    const track = { stop: vi.fn() };

    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(() => {
          notifyGumCalled();
          return new Promise((resolve) => {
            resolveStream = resolve;
          });
        }),
      },
      configurable: true,
    });

    class FakeAudioContext {
      sampleRate = 16_000;
      destination = {};
      audioWorklet = undefined;
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
    }
    (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = undefined;

    bridge = installMockBridge({
      handlers: {
        'dictation.requestMicPermission': () => ({ micPermission: 'granted' }),
      },
    });

    let ctrl!: ReturnType<typeof createDictationController>;
    let disposeRoot!: () => void;
    createRoot((dispose) => {
      disposeRoot = dispose;
      ctrl = createDictationController({
        disabled: () => false,
        onTranscript: () => {},
      });
    });

    try {
      const startPromise = ctrl.start();
      await gumCalled;
      ctrl.cancel();
      resolveStream({ getTracks: () => [track] });
      await startPromise;
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(ctrl.recording()).toBe(false);
    } finally {
      disposeRoot();
    }
  });

  it('BotComposer cancels active dictation and clears stale retry state when switching sessions', async () => {
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
      configurable: true,
    });

    class FakeAudioContext {
      sampleRate = 16_000;
      destination = {};
      audioWorklet = undefined;
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
    }
    (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = undefined;

    const [session, setSession] = createSignal(makeSession('sess-a'));
    const [draft, setDraft] = createSignal('');
    const [stagedAttachments, setStagedAttachments] = createSignal([]);

    view = renderWithProviders(
      () => (
        <BotComposer
          bot={makeBot('bot-1')}
          session={session()}
          queuedRuns={[]}
          userHistory={[]}
          draft={draft()}
          setDraft={setDraft}
          stagedAttachments={stagedAttachments()}
          setStagedAttachments={setStagedAttachments}
          onClearReply={() => {}}
          onSend={async () => true}
          onStop={() => {}}
          onNewConversation={() => {}}
          onPreviewAttachment={() => {}}
          inputRef={() => {}}
          pending={false}
        />
      ),
      {
        handlers: {
          'dictation.getState': () => ({
            config: {
              enabled: true,
              mode: 'local',
              cloudSource: 'reuse_provider',
              cloudModel: 'w',
              localModelId: 'sensevoice-small-int8',
              language: 'auto',
              polishEnabled: false,
              hasCustomApiKey: false,
            },
            micPermission: 'granted',
            runtime: { installedModels: [], running: false, downloading: false },
            models: [],
            reusableConnections: [],
          }),
          'dictation.requestMicPermission': () => ({ micPermission: 'granted' }),
          'bots.list': () => [makeBot('bot-1')],
          'skills.listForExecutor': () => ({ items: [] }),
        },
      },
    );

    await flushUi(4);
    document.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'Space', bubbles: true }));
    await flushUi(4);
    expect(track.stop).toHaveBeenCalledTimes(0);

    setSession(makeSession('sess-b'));
    await flushUi(4);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('T1-P1-8: guards toggleReplay across async WAV fetch so cancel or new recording never leaks Blob URLs or plays stale audio', async () => {
    const createUrlSpy = vi.fn(() => 'blob:stale-replay');
    const revokeUrlSpy = vi.fn();
    URL.createObjectURL = createUrlSpy;
    URL.revokeObjectURL = revokeUrlSpy;

    const audioPlaySpy = vi.fn(async () => {});
    const origAudio = globalThis.Audio;
    (globalThis as { Audio?: unknown }).Audio = class FakeAudio {
      src: string;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(src: string) {
        this.src = src;
      }
      play = audioPlaySpy;
      pause = vi.fn();
    };

    let resolveWav!: (v: { wavBase64: string }) => void;
    const wavPromise = new Promise<{ wavBase64: string }>((resolve) => {
      resolveWav = resolve;
    });

    let scriptCallback: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | undefined;
    class FakeAudioContext {
      sampleRate = 16_000;
      destination = {};
      audioWorklet = undefined;
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
        set onaudioprocess(fn: (ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) {
          scriptCallback = fn;
        },
      });
    }
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
      configurable: true,
    });
    (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = undefined;

    bridge = installMockBridge({
      handlers: {
        'dictation.requestMicPermission': () => ({ micPermission: 'granted' }),
        'dictation.transcribe': () => {
          throw new Error('DICTATION_FAILED');
        },
        'dictation.getLastFailedMeta': () => ({ available: true, durationSec: 2, bytes: 32000 }),
        'dictation.getLastFailedAudioWav': () => wavPromise,
      },
    });

    let ctrl!: ReturnType<typeof createDictationController>;
    let disposeRoot!: () => void;
    createRoot((dispose) => {
      disposeRoot = dispose;
      ctrl = createDictationController({
        disabled: () => false,
        onTranscript: () => {},
      });
    });

    try {
      // Produce a failed transcription so failedMeta.available becomes true.
      await ctrl.start();
      scriptCallback!({ inputBuffer: { getChannelData: () => new Float32Array(16_000).fill(0.1) } });
      await ctrl.stopAndTranscribe();
      expect(ctrl.hasRetry()).toBe(true);

      // Start replay (blocks on wavPromise), then immediately cancel / start a new recording before WAV resolves.
      const replayTask = ctrl.toggleReplay();
      ctrl.cancel();
      resolveWav({ wavBase64: Buffer.from([0x52, 0x49, 0x46, 0x46]).toString('base64') });
      await replayTask;

      expect(createUrlSpy).not.toHaveBeenCalled();
      expect(audioPlaySpy).not.toHaveBeenCalled();
      expect(ctrl.replaying()).toBe(false);
    } finally {
      disposeRoot();
      (globalThis as { Audio?: unknown }).Audio = origAudio;
    }
  });
});
