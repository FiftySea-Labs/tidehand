import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { SpeechSynthesizeResult } from '../src/shared/speech';
import {
  clampRelativePlaybackRate,
  createSpeechWebAudioSession,
} from '../src/renderer/features/bots/speech-audio-player';
import {
  pauseSpeechTts,
  playSynthesizedAudioPreview,
  resumeSpeechTts,
  setSpeechTtsRuntimeForTest,
  setSpeechTtsSpeed,
  stopSpeechTts,
  toggleSpeakMessage,
  useSpeechTtsState,
  type SpeechSynthesisLike,
  type SpeechUtteranceLike,
} from '../src/renderer/features/bots/useSpeechTts';

function createSystemStub() {
  const spoken: Array<SpeechUtteranceLike & { text: string }> = [];
  const synth: SpeechSynthesisLike = {
    speaking: false,
    pending: false,
    paused: false,
    speak(u) {
      synth.speaking = true;
      spoken.push(u as SpeechUtteranceLike & { text: string });
      u.onstart?.();
    },
    cancel() {
      synth.speaking = false;
      synth.pending = false;
      synth.paused = false;
    },
    pause() {
      synth.paused = true;
    },
    resume() {
      synth.paused = false;
    },
  };
  return { synth, spoken };
}

describe('Pluggable Renderer TTS Engine (Web Audio lookahead prefetch, pause/resume, speed, and System fallback)', () => {
  afterEach(() => {
    setSpeechTtsRuntimeForTest(null);
  });

  it('prefetches chunk N+1 while playing chunk N, pauses/resumes via Web Audio session, and updates playback rate live', async () => {
    const synthCalls: string[] = [];
    const playbackEvents: string[] = [];
    const endedCallbacks: Array<() => void> = [];
    const appliedRates: number[] = [];

    const { synth } = createSystemStub();
    setSpeechTtsRuntimeForTest({
      getSynthesis: () => synth,
      createUtterance: (text) =>
        ({ text, lang: '', rate: 1, onstart: null, onend: null, onerror: null }) as unknown as SpeechUtteranceLike,
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (h) => globalThis.clearInterval(h),
      getSettings: async () => ({ mode: 'local', speed: 1.25 }),
      synthesize: async ({ text, speed }) => {
        synthCalls.push(text);
        return {
          audioBase64: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64'),
          format: 'pcm',
          sampleRate: 24_000,
          channels: 1,
          engine: 'local',
          model: 'kokoro-int8-multi-lang-v1_1',
          durationMs: 5,
          synthesizedSpeed: speed,
        } satisfies SpeechSynthesizeResult;
      },
      createAudioSession: () => ({
        decode: async () => ({}) as AudioBuffer,
        session: {
          playBuffer: (_buf, rate, onEnded) => {
            appliedRates.push(rate);
            playbackEvents.push(`play@${rate}`);
            endedCallbacks.push(onEnded);
          },
          setPlaybackRate: (rate) => {
            appliedRates.push(rate);
            playbackEvents.push(`rate@${rate}`);
          },
          pause: async () => {
            playbackEvents.push('pause');
          },
          resume: async () => {
            playbackEvents.push('resume');
          },
          stop: () => {
            playbackEvents.push('stop');
          },
          dispose: () => {
            playbackEvents.push('dispose');
          },
        },
      }),
    });

    const longTwoChunkText = `${'Sentence one has plenty of words to fill a speech chunk cleanly. '.repeat(6)}\n\n${'Sentence two starts the second chunk for prefetch verification. '.repeat(6)}`;
    toggleSpeakMessage('m-local', longTwoChunkText);

    // Wait for async settings + chunk 0 decode + chunk 1 prefetch
    await new Promise((r) => setTimeout(r, 20));

    const state = useSpeechTtsState();
    assert.equal(state().status, 'speaking');
    assert.equal(state().engine, 'local');
    assert.equal(state().chunkCount >= 2, true);
    // Both chunk 0 AND lookahead chunk 1 were requested before chunk 0 finished!
    assert.equal(synthCalls.length, 2, 'chunk 1 must be prefetched while chunk 0 plays');
    // T1-P1-7: chunk 0 was already synthesized at 1.25x, so Web Audio playbackRate must be 1.0 (effective speed = 1.25x, NOT 1.5625x).
    assert.equal(appliedRates[0], 1.0);

    // Instant pause & resume
    pauseSpeechTts();
    assert.equal(state().status, 'paused');
    assert.ok(playbackEvents.includes('pause'));

    resumeSpeechTts();
    assert.equal(state().status, 'speaking');
    assert.ok(playbackEvents.includes('resume'));

    // Live playback speed update from 1.25x -> 1.5x applies relative ratio 1.5 / 1.25 = 1.2x.
    setSpeechTtsSpeed(1.5);
    assert.equal(state().speed, 1.5);
    assert.ok(playbackEvents.includes('rate@1.2'));

    // Finish chunk 0 -> prefetched chunk 1 (synthesized at 1.25x) plays at relative ratio 1.5 / 1.25 = 1.2x.
    endedCallbacks[0]!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(state().chunkIndex, 1);
    assert.equal(appliedRates[appliedRates.length - 1], 1.2);

    stopSpeechTts();
    assert.equal(state().status, 'idle');
  });

  it('T1-P1-7: ElevenLabs synthesizedSpeed=1.0 applies full activeSpeed via Web Audio so effective speed equals activeSpeed', async () => {
    const appliedRates: number[] = [];
    const { synth } = createSystemStub();
    setSpeechTtsRuntimeForTest({
      getSynthesis: () => synth,
      createUtterance: (text) =>
        ({ text, lang: '', rate: 1, onstart: null, onend: null, onerror: null }) as unknown as SpeechUtteranceLike,
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (h) => globalThis.clearInterval(h),
      getSettings: async () => ({ mode: 'cloud', speed: 1.5 }),
      synthesize: async () => ({
        audioBase64: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64'),
        format: 'pcm',
        sampleRate: 24_000,
        channels: 1,
        engine: 'cloud',
        model: 'eleven_multilingual_v2',
        durationMs: 4,
        synthesizedSpeed: 1.0,
      }),
      createAudioSession: () => ({
        decode: async () => ({}) as AudioBuffer,
        session: {
          playBuffer: (_buf, rate) => {
            appliedRates.push(rate);
          },
          setPlaybackRate: (rate) => {
            appliedRates.push(rate);
          },
          pause: async () => {},
          resume: async () => {},
          stop: () => {},
          dispose: () => {},
        },
      }),
    });

    toggleSpeakMessage('m-eleven', 'ElevenLabs playback speed test.');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(appliedRates[0], 1.5);
    stopSpeechTts();
  });

  it('gracefully falls back to System speech with notice when local/cloud synthesis fails', async () => {
    const { synth, spoken } = createSystemStub();
    const notices: Array<{ mode: string; reason: string }> = [];

    setSpeechTtsRuntimeForTest({
      getSynthesis: () => synth,
      createUtterance: (text) =>
        ({ text, lang: '', rate: 1, onstart: null, onend: null, onerror: null }) as unknown as SpeechUtteranceLike,
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (h) => globalThis.clearInterval(h),
      getSettings: async () => ({ mode: 'cloud', speed: 1.0 }),
      synthesize: async () => {
        throw new Error('TTS_AUTH_FAILED');
      },
      createAudioSession: () => ({
        decode: async () => ({}) as AudioBuffer,
        session: {
          playBuffer: () => {},
          setPlaybackRate: () => {},
          pause: async () => {},
          resume: async () => {},
          stop: () => {},
          dispose: () => {},
        },
      }),
      onFallbackNotice: (mode, reason) => notices.push({ mode, reason }),
    });

    toggleSpeakMessage('m-fallback', 'Fallback to system speech cleanly.');
    await new Promise((r) => setTimeout(r, 25));

    const state = useSpeechTtsState();
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.mode, 'cloud');
    assert.equal(notices[0]!.reason, 'TTS_AUTH_FAILED');
    assert.equal(state().engine, 'system');
    assert.equal(state().status, 'speaking');
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0]!.text, 'Fallback to system speech cleanly.');

    stopSpeechTts();
  });

  it('T1-CR2-P1-3: widens relative playbackRate clamp to [0.25, 4.0] and never overrides explicit pause in playBuffer()', async () => {
    assert.equal(clampRelativePlaybackRate(0.375), 0.375);
    assert.equal(clampRelativePlaybackRate(2.667), 2.667);
    assert.equal(clampRelativePlaybackRate(0.1), 0.25);
    assert.equal(clampRelativePlaybackRate(8.0), 4.0);

    let ctxState: AudioContextState = 'suspended';
    let resumeCalls = 0;
    let suspendCalls = 0;
    const createdSources: Array<{
      buffer: AudioBuffer | null;
      playbackRate: { value: number };
      onended: (() => void) | null;
      connect: () => void;
      start: () => void;
      stop: () => void;
      disconnect: () => void;
    }> = [];

    const fakeCtx = {
      get state() {
        return ctxState;
      },
      destination: {},
      createBufferSource() {
        const src = {
          buffer: null as AudioBuffer | null,
          playbackRate: { value: 1 },
          onended: null as (() => void) | null,
          connect: () => {},
          start: () => {},
          stop: () => {},
          disconnect: () => {},
        };
        createdSources.push(src);
        return src;
      },
      async resume() {
        resumeCalls += 1;
        ctxState = 'running';
      },
      async suspend() {
        suspendCalls += 1;
        ctxState = 'suspended';
      },
      async close() {
        ctxState = 'closed';
      },
    } as unknown as AudioContext;

    const session = createSpeechWebAudioSession(fakeCtx);

    // Pause while AudioContext is still suspended during synthesis -> playBuffer MUST NOT auto-resume!
    await session.pause();
    session.playBuffer({} as AudioBuffer, 0.375, () => {});
    assert.equal(createdSources[0]!.playbackRate.value, 0.375);
    assert.equal(resumeCalls, 0, 'playBuffer must not call ctx.resume() while paused');
    assert.equal(ctxState, 'suspended');

    // Live rate update to 2.667 (2.0 / 0.75) is preserved without [0.75, 2.0] clamping.
    session.setPlaybackRate(2.667);
    assert.equal(createdSources[0]!.playbackRate.value, 2.667);

    // Explicit resume() now resumes the suspended AudioContext.
    await session.resume();
    assert.equal(resumeCalls, 1);
    assert.equal(ctxState, 'running');

    // Pause while running suspends the context, and next buffer stays paused.
    await session.pause();
    assert.equal(suspendCalls, 1);
    assert.equal(ctxState, 'suspended');
    session.playBuffer({} as AudioBuffer, 1.0, () => {});
    assert.equal(resumeCalls, 1);

    session.dispose();
  });

  it('T1-CR2-P2-1: playSynthesizedAudioPreview resolves cleanly when interrupted mid-playback by stopSpeechTts()', async () => {
    const { synth } = createSystemStub();
    let started = false;
    setSpeechTtsRuntimeForTest({
      getSynthesis: () => synth,
      createUtterance: (text) =>
        ({ text, lang: '', rate: 1, onstart: null, onend: null, onerror: null }) as unknown as SpeechUtteranceLike,
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (h) => globalThis.clearInterval(h),
      createAudioSession: () => ({
        decode: async () => ({}) as AudioBuffer,
        session: {
          playBuffer: () => {
            // Simulate long clip that never calls onEnded because it is interrupted.
            started = true;
          },
          setPlaybackRate: () => {},
          pause: async () => {},
          resume: async () => {},
          stop: () => {},
          dispose: () => {},
        },
      }),
    });

    const previewPromise = playSynthesizedAudioPreview({
      audioBase64: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64'),
      format: 'pcm',
      sampleRate: 24_000,
      channels: 1,
      engine: 'cloud',
      model: 'gpt-4o-mini-tts',
      durationMs: 5000,
    });

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(started, true);

    stopSpeechTts();

    // Promise must resolve promptly rather than hanging indefinitely.
    const outcome = await Promise.race([
      previewPromise.then(() => 'resolved'),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 50)),
    ]);
    assert.equal(outcome, 'resolved');
  });
});
