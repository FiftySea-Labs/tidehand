import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  canReadMobileMessageAloud,
  pauseMobileSpeechTts,
  resumeMobileSpeechTts,
  setMobileSpeechTtsAdapterForTest,
  stopMobileSpeechTts,
  toggleMobileSpeakMessage,
  useMobileSpeechTtsStore,
  type MobileSpeechAdapter,
  type MobileSpeechSpeakOptions,
} from './mobileSpeechTts';

function createFakeSpeechAdapter(platform: 'ios' | 'android' = 'ios') {
  const calls: Array<{ text: string; options: MobileSpeechSpeakOptions }> = [];
  let stopCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;

  const adapter: MobileSpeechAdapter = {
    platform,
    isAvailable: () => true,
    speak: (text, options) => {
      calls.push({ text, options });
    },
    stop: () => {
      stopCount += 1;
    },
    ...(platform === 'ios'
      ? {
          pause: () => {
            pauseCount += 1;
          },
          resume: () => {
            resumeCount += 1;
          },
        }
      : {}),
  };

  return {
    adapter,
    calls,
    get stopCount() {
      return stopCount;
    },
    get pauseCount() {
      return pauseCount;
    },
    get resumeCount() {
      return resumeCount;
    },
  };
}

afterEach(() => {
  setMobileSpeechTtsAdapterForTest(null);
});

describe('mobileSpeechTts', () => {
  it('speaks multi-chunk replies sequentially, detects language, and ignores stale callbacks', () => {
    const fake = createFakeSpeechAdapter('ios');
    setMobileSpeechTtsAdapterForTest(fake.adapter);

    const longChinese = `${'这是第一段用于验证移动端分段朗读的中文回复内容，确保每个分段都按句子边界切分。'.repeat(6)}${'这是第二段内容，用来测试连续播放。'.repeat(6)}`;
    const started = toggleMobileSpeakMessage('m1', longChinese, {
      targetKind: 'bot',
      entityId: 'bot-1',
      entityName: 'Writer',
      sessionId: 'sess-1',
    });
    assert.equal(started, true);
    assert.equal(useMobileSpeechTtsStore.getState().status, 'speaking');
    assert.ok(useMobileSpeechTtsStore.getState().chunkCount >= 2);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]!.options.language, 'zh-CN');

    // Switch immediately to another message; stale callback from m1 must be ignored.
    const firstCall = fake.calls[0]!;
    toggleMobileSpeakMessage('m2', 'Hello **world** from @[Analyst](bot:b2).', {
      targetKind: 'group',
      entityId: 'grp-1',
      entityName: 'Design Group',
    });
    assert.equal(useMobileSpeechTtsStore.getState().messageId, 'm2');
    assert.equal(fake.calls[1]!.options.language, 'en-US');
    assert.equal(fake.calls[1]!.text, 'Hello world from @Analyst.');

    // Fire stale onDone/onError from m1 — must NOT alter m2 state.
    firstCall.options.onDone?.();
    firstCall.options.onError?.(new Error('stale'));
    assert.equal(useMobileSpeechTtsStore.getState().messageId, 'm2');
    assert.equal(useMobileSpeechTtsStore.getState().status, 'speaking');

    // Complete m2 -> returns to idle.
    fake.calls[1]!.options.onDone?.();
    assert.equal(useMobileSpeechTtsStore.getState().status, 'idle');
    assert.equal(useMobileSpeechTtsStore.getState().messageId, null);
  });

  it('uses native pause/resume on iOS and chunk-replay pause/resume on Android', () => {
    const iosFake = createFakeSpeechAdapter('ios');
    setMobileSpeechTtsAdapterForTest(iosFake.adapter);

    toggleMobileSpeakMessage('m-ios', 'First sentence on iOS.');
    pauseMobileSpeechTts();
    assert.equal(useMobileSpeechTtsStore.getState().status, 'paused');
    assert.equal(iosFake.pauseCount, 1);

    resumeMobileSpeechTts();
    assert.equal(useMobileSpeechTtsStore.getState().status, 'speaking');
    assert.equal(iosFake.resumeCount, 1);
    assert.equal(iosFake.calls.length, 1);

    // Switch to Android adapter without native pause/resume.
    const androidFake = createFakeSpeechAdapter('android');
    setMobileSpeechTtsAdapterForTest(androidFake.adapter);

    toggleMobileSpeakMessage('m-and', 'Sentence one on Android. Sentence two follows.');
    assert.equal(androidFake.calls.length, 1);
    const stopsBeforePause = androidFake.stopCount;

    pauseMobileSpeechTts();
    assert.equal(useMobileSpeechTtsStore.getState().status, 'paused');
    assert.equal(androidFake.stopCount, stopsBeforePause + 1);

    resumeMobileSpeechTts();
    assert.equal(useMobileSpeechTtsStore.getState().status, 'speaking');
    assert.equal(androidFake.calls.length, 2);
    assert.equal(androidFake.calls[1]!.text, androidFake.calls[0]!.text);

    // Tapping same message again stops playback cleanly.
    toggleMobileSpeakMessage('m-and', 'Sentence one on Android. Sentence two follows.');
    assert.equal(useMobileSpeechTtsStore.getState().status, 'idle');
  });

  it('returns false when message contains only stripped code blocks or engine is unavailable', () => {
    assert.equal(canReadMobileMessageAloud('```ts\nconst x = 1;\n```'), false);
    assert.equal(canReadMobileMessageAloud('Readable summary'), true);

    setMobileSpeechTtsAdapterForTest({
      platform: 'ios',
      isAvailable: () => false,
      speak: () => {},
      stop: () => {},
    });
    assert.equal(toggleMobileSpeakMessage('m-unavail', 'Hello world'), false);
    assert.equal(useMobileSpeechTtsStore.getState().status, 'idle');
    stopMobileSpeechTts();
  });

  it('ignores stale async pause() and resume() rejections after playback switches to another message', async () => {
    let rejectPause: ((err: Error) => void) | null = null;
    let rejectResume: ((err: Error) => void) | null = null;
    const spoken: string[] = [];
    let stopCount = 0;

    setMobileSpeechTtsAdapterForTest({
      platform: 'ios',
      isAvailable: () => true,
      speak: (text) => {
        spoken.push(text);
      },
      stop: () => {
        stopCount += 1;
      },
      pause: () =>
        new Promise<void>((_res, rej) => {
          rejectPause = rej;
        }),
      resume: () =>
        new Promise<void>((_res, rej) => {
          rejectResume = rej;
        }),
    });

    // 1. Stale async pause() rejection must not stop a newer message that was subsequently paused.
    toggleMobileSpeakMessage('m1', 'First message.');
    pauseMobileSpeechTts();
    const stalePauseReject = rejectPause as ((err: Error) => void) | null;
    assert.ok(stalePauseReject);

    toggleMobileSpeakMessage('m2', 'Second message.');
    pauseMobileSpeechTts();
    const stopsBeforeStalePauseReject = stopCount;
    stalePauseReject(new Error('stale pause failure'));
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(stopCount, stopsBeforeStalePauseReject);
    assert.equal(useMobileSpeechTtsStore.getState().messageId, 'm2');
    assert.equal(useMobileSpeechTtsStore.getState().status, 'paused');

    // 2. Stale async resume() rejection must not interrupt or replay a newly started message.
    resumeMobileSpeechTts();
    const staleResumeReject = rejectResume as ((err: Error) => void) | null;
    assert.ok(staleResumeReject);

    toggleMobileSpeakMessage('m3', 'Third message.');
    const spokenBeforeStaleResumeReject = spoken.length;
    const stopsBeforeStaleResumeReject = stopCount;
    staleResumeReject(new Error('stale resume failure'));
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(spoken.length, spokenBeforeStaleResumeReject);
    assert.equal(stopCount, stopsBeforeStaleResumeReject);
    assert.equal(useMobileSpeechTtsStore.getState().messageId, 'm3');
    assert.equal(useMobileSpeechTtsStore.getState().status, 'speaking');
  });
});
