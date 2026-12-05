import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  hasInlineSpeechHost,
  isSpeechTtsSupported,
  pauseSpeechTts,
  registerInlineSpeechHost,
  resumeSpeechTts,
  setSpeechTtsRuntimeForTest,
  splitSpeechChunks,
  stopSpeechTts,
  stripMarkdownForSpeech,
  togglePauseSpeechTts,
  toggleSpeakMessage,
  useSpeakingMessageId,
  useSpeechTtsState,
  type SpeechSynthesisLike,
  type SpeechTtsRuntime,
  type SpeechUtteranceLike,
} from '../src/renderer/features/bots/useSpeechTts';

interface FakeUtterance extends SpeechUtteranceLike {
  text: string;
}

function createFakeSpeechHarness(options?: {
  supportPause?: boolean;
  dropPausedOnPause?: boolean;
  resumeStuckPaused?: boolean;
  resumeDropsPlayback?: boolean;
}) {
  const spoken: FakeUtterance[] = [];
  const calls: string[] = [];
  let nowMs = 10_000;
  let nextTimerId = 1;
  const timeouts = new Map<number, { fn: () => void; at: number }>();
  const intervals = new Map<number, { fn: () => void; every: number; nextAt: number }>();

  const synth: SpeechSynthesisLike = {
    speaking: false,
    pending: false,
    paused: false,
    speak(utterance) {
      calls.push(`speak:${(utterance as FakeUtterance).text}`);
      spoken.push(utterance as FakeUtterance);
      synth.speaking = true;
      synth.paused = false;
      utterance.onstart?.();
    },
    cancel() {
      calls.push('cancel');
      synth.speaking = false;
      synth.pending = false;
      synth.paused = false;
    },
    ...(options?.supportPause === false
      ? {}
      : {
          pause() {
            calls.push('pause');
            if (!options?.dropPausedOnPause) {
              synth.paused = true;
            } else {
              // Simulate an engine that silently drops playback when paused.
              synth.speaking = false;
              synth.paused = false;
            }
          },
          resume() {
            calls.push('resume');
            if (options?.resumeStuckPaused) {
              // Simulate a desktop engine where resume() silently leaves paused=true.
              return;
            }
            if (options?.resumeDropsPlayback) {
              // Simulate a desktop engine where resume() clears paused but drops playback.
              synth.paused = false;
              synth.speaking = false;
              return;
            }
            if (synth.paused) {
              synth.paused = false;
              synth.speaking = true;
            }
          },
        }),
  };

  const runtime: SpeechTtsRuntime = {
    getSynthesis: () => synth,
    createUtterance: (text: string): FakeUtterance => ({
      text,
      lang: '',
      rate: 1,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timeouts.set(id, { fn, at: nowMs + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      timeouts.delete(handle as unknown as number);
    },
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, every: ms, nextAt: nowMs + ms });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (handle) => {
      intervals.delete(handle as unknown as number);
    },
  };

  function advanceTime(ms: number) {
    const target = nowMs + ms;
    while (true) {
      let earliestTime = target + 1;
      let kind: 'timeout' | 'interval' | null = null;
      let chosenId = -1;

      for (const [id, t] of timeouts.entries()) {
        if (t.at <= target && t.at < earliestTime) {
          earliestTime = t.at;
          kind = 'timeout';
          chosenId = id;
        }
      }
      for (const [id, iv] of intervals.entries()) {
        if (iv.nextAt <= target && iv.nextAt < earliestTime) {
          earliestTime = iv.nextAt;
          kind = 'interval';
          chosenId = id;
        }
      }

      if (!kind) {
        nowMs = target;
        break;
      }

      nowMs = earliestTime;
      if (kind === 'timeout') {
        const entry = timeouts.get(chosenId);
        timeouts.delete(chosenId);
        entry?.fn();
      } else {
        const entry = intervals.get(chosenId);
        if (entry) {
          entry.nextAt = nowMs + entry.every;
          entry.fn();
        }
      }
    }
  }

  return { synth, runtime, spoken, calls, advanceTime };
}

afterEach(() => {
  setSpeechTtsRuntimeForTest(null);
});

describe('Read Aloud playback & stop controls', () => {
  it('splits long CJK and Latin prose along sentence and clause boundaries', () => {
    const cjk =
      '第一句话描述当前状态。第二句话解释排查结论，并补充了上下文信息。第三句话给出最终修复建议！第四句话确认验收结果？';
    const cjkChunks = splitSpeechChunks(cjk, 48);
    assert.ok(cjkChunks.length >= 2);
    assert.ok(cjkChunks.every((chunk) => chunk.length <= 48));
    assert.equal(cjkChunks.join(''), cjk);

    const english =
      'First sentence explains the incident clearly. Second sentence details the root cause and why stopping failed. Third sentence describes the floating control pill.';
    const enChunks = splitSpeechChunks(english, 60);
    assert.ok(enChunks.length >= 3);
    assert.ok(enChunks.every((chunk) => chunk.length <= 60));

    assert.equal(stripMarkdownForSpeech('**Bold** and `inline` [link](https://example.com)'), 'Bold and inline link');

    // ASCII decimals, versions, and filenames must not be split mid-token.
    const versionText =
      'Please verify the release candidate v3.14 and inspect AGENTS.md carefully before publishing to production.';
    const versionChunks = splitSpeechChunks(versionText, 44);
    assert.ok(
      versionChunks.some((chunk) => chunk.includes('v3.14')),
      `v3.14 was split: ${JSON.stringify(versionChunks)}`,
    );
    assert.ok(
      versionChunks.some((chunk) => chunk.includes('AGENTS.md')),
      `AGENTS.md was split: ${JSON.stringify(versionChunks)}`,
    );
  });

  it('tracks metadata, advances through multi-chunk replies, and stops cleanly mid-stream', () => {
    const h = createFakeSpeechHarness();
    setSpeechTtsRuntimeForTest(h.runtime);
    assert.equal(isSpeechTtsSupported(), true);

    const state = useSpeechTtsState();
    const speakingId = useSpeakingMessageId();

    const longReply = `${'这是第一段用于验证分段朗读能力的中文长回复。'.repeat(12)} ${'这是第二段用于验证停止按钮能够彻底取消后续分段的文本。'.repeat(12)}`;
    toggleSpeakMessage('msg-1', longReply, {
      botId: 'bot-alpha',
      botName: 'Ops Assistant',
      sessionId: 'sess-1',
    });

    assert.equal(state().status, 'speaking');
    assert.equal(state().messageId, 'msg-1');
    assert.equal(speakingId(), 'msg-1');
    assert.equal(state().botId, 'bot-alpha');
    assert.equal(state().botName, 'Ops Assistant');
    assert.equal(state().sessionId, 'sess-1');
    assert.ok(state().chunkCount >= 2);
    assert.equal(state().chunkIndex, 0);
    assert.equal(h.spoken.length, 1);
    assert.equal(h.spoken[0]!.lang, 'zh-CN');

    // Finish first chunk -> automatically starts second chunk.
    h.spoken[0]!.onend?.();
    assert.equal(state().status, 'speaking');
    assert.equal(state().chunkIndex, 1);
    assert.equal(h.spoken.length, 2);

    // Stop mid-stream -> cancels synthesis, resets to idle, ignores stale callbacks.
    const secondUtterance = h.spoken[1]!;
    stopSpeechTts();
    assert.equal(state().status, 'idle');
    assert.equal(state().messageId, null);
    assert.equal(speakingId(), null);
    assert.ok(h.calls.includes('cancel'));

    // Stale callback from canceled utterance must not re-advance or corrupt state.
    secondUtterance.onend?.();
    secondUtterance.onerror?.();
    assert.equal(state().status, 'idle');
    assert.equal(h.spoken.length, 2);
  });

  it('isolates stale onerror callbacks when switching from one message to another', () => {
    const h = createFakeSpeechHarness();
    setSpeechTtsRuntimeForTest(h.runtime);
    const state = useSpeechTtsState();

    toggleSpeakMessage('msg-a', 'First message to read aloud.', { botId: 'b1', botName: 'Bot A', sessionId: 's1' });
    const firstUtterance = h.spoken[0]!;
    assert.equal(state().messageId, 'msg-a');

    // Switch immediately to msg-b while msg-a is active.
    toggleSpeakMessage('msg-b', 'Second message takes over immediately.', {
      botId: 'b2',
      botName: 'Bot B',
      sessionId: 's2',
    });
    assert.equal(state().messageId, 'msg-b');
    assert.equal(state().status, 'speaking');

    // Simulate async canceled/interrupted error arriving from the previous utterance.
    firstUtterance.onerror?.();
    assert.equal(state().messageId, 'msg-b');
    assert.equal(state().status, 'speaking');

    // Replacement utterance dispatches after the brief cancel settle delay.
    h.advanceTime(50);
    assert.equal(h.spoken.length, 2);
    assert.equal(h.spoken[1]!.text, 'Second message takes over immediately.');

    // Toggling the same active message stops playback.
    toggleSpeakMessage('msg-b', 'Second message takes over immediately.');
    assert.equal(state().status, 'idle');
    assert.equal(state().messageId, null);
  });

  it('flushes paused synthesis before cancel on stop and supports pause/resume fallback', () => {
    const h = createFakeSpeechHarness();
    setSpeechTtsRuntimeForTest(h.runtime);
    const state = useSpeechTtsState();

    toggleSpeakMessage('msg-p', 'Pause and resume verification sentence.', { botId: 'b1', botName: 'Bot' });
    assert.equal(state().status, 'speaking');

    togglePauseSpeechTts();
    assert.equal(state().status, 'paused');
    assert.equal(h.synth.paused, true);

    // Stopping while paused must resume-before-cancel so native queues flush reliably.
    stopSpeechTts();
    assert.equal(state().status, 'idle');
    const resumeIdx = h.calls.lastIndexOf('resume');
    const cancelIdx = h.calls.lastIndexOf('cancel');
    assert.ok(resumeIdx >= 0 && cancelIdx > resumeIdx, 'expected resume() before cancel() when stopping while paused');

    // Verify fallback re-speak when native engine drops paused state.
    const dropHarness = createFakeSpeechHarness({ dropPausedOnPause: true });
    setSpeechTtsRuntimeForTest(dropHarness.runtime);
    toggleSpeakMessage('msg-fb', 'Fallback resume should continue speaking.', { botId: 'b1', botName: 'Bot' });
    assert.equal(dropHarness.spoken.length, 1);

    pauseSpeechTts();
    assert.equal(state().status, 'paused');
    assert.equal(dropHarness.synth.paused, false);

    resumeSpeechTts();
    assert.equal(state().status, 'speaking');
    assert.equal(dropHarness.spoken.length, 2);
    assert.equal(dropHarness.spoken[1]!.text, 'Fallback resume should continue speaking.');
  });

  it('preserves paused state across transient onerror and replays current chunk when native resume() silently fails', () => {
    // 1. Transient onerror while paused must not reset to idle.
    const errHarness = createFakeSpeechHarness();
    setSpeechTtsRuntimeForTest(errHarness.runtime);
    const state = useSpeechTtsState();
    const multiChunk = `${'第一段中文内容用于测试暂停容错。'.repeat(12)} ${'第二段中文内容紧随其后。'.repeat(12)}`;

    toggleSpeakMessage('msg-err', multiChunk, { botId: 'b1', botName: 'Bot' });
    const firstChunkText = errHarness.spoken[0]!.text;
    pauseSpeechTts();
    assert.equal(state().status, 'paused');

    // Engine fires transient onerror during pause -> state stays paused and chunkIndex stays 0.
    errHarness.spoken[0]!.onerror?.();
    assert.equal(state().status, 'paused');
    assert.equal(state().chunkIndex, 0);

    // Resuming replays chunk 0 cleanly.
    resumeSpeechTts();
    assert.equal(state().status, 'speaking');
    errHarness.advanceTime(50);
    assert.equal(errHarness.spoken.length, 2);
    assert.equal(errHarness.spoken[1]!.text, firstChunkText);

    // 2. Native resume() silently leaving paused=true must trigger fallback replay of current chunk (not hang).
    const stuckHarness = createFakeSpeechHarness({ resumeStuckPaused: true });
    setSpeechTtsRuntimeForTest(stuckHarness.runtime);
    toggleSpeakMessage('msg-stuck', multiChunk, { botId: 'b1', botName: 'Bot' });
    const stuckChunk0 = stuckHarness.spoken[0]!.text;
    pauseSpeechTts();
    resumeSpeechTts();
    assert.equal(state().status, 'speaking');
    assert.equal(stuckHarness.spoken.length, 1);

    stuckHarness.advanceTime(350);
    assert.equal(stuckHarness.spoken.length, 2);
    assert.equal(state().chunkIndex, 0);
    assert.equal(stuckHarness.spoken[1]!.text, stuckChunk0);

    // 3. Native resume() dropping playback must replay chunk 0 (never skip straight to chunk 1).
    const dropResumeHarness = createFakeSpeechHarness({ resumeDropsPlayback: true });
    setSpeechTtsRuntimeForTest(dropResumeHarness.runtime);
    toggleSpeakMessage('msg-drop-resume', multiChunk, { botId: 'b1', botName: 'Bot' });
    const dropChunk0 = dropResumeHarness.spoken[0]!.text;
    pauseSpeechTts();
    resumeSpeechTts();
    dropResumeHarness.advanceTime(350);
    assert.equal(dropResumeHarness.spoken.length, 2);
    assert.equal(state().chunkIndex, 0);
    assert.equal(dropResumeHarness.spoken[1]!.text, dropChunk0);
  });

  it('recovers cleanly via watchdog if the speech engine silently finishes without onend', () => {
    const h = createFakeSpeechHarness();
    setSpeechTtsRuntimeForTest(h.runtime);
    const state = useSpeechTtsState();

    toggleSpeakMessage('msg-wd', 'Short utterance whose onend event gets dropped.');
    assert.equal(state().status, 'speaking');

    // Engine stops speaking silently without invoking onend.
    h.synth.speaking = false;
    h.synth.pending = false;

    // Within grace period, state remains speaking.
    h.advanceTime(1000);
    assert.equal(state().status, 'speaking');

    // Past grace period, watchdog settles state cleanly to idle.
    h.advanceTime(1000);
    assert.equal(state().status, 'idle');
    assert.equal(state().messageId, null);
  });

  it('tracks inline composer host registration cleanly for collar-to-floating handoff', () => {
    assert.equal(hasInlineSpeechHost(), false);
    const releaseA = registerInlineSpeechHost();
    assert.equal(hasInlineSpeechHost(), true);
    const releaseB = registerInlineSpeechHost();
    assert.equal(hasInlineSpeechHost(), true);

    // Calling cleanup twice is idempotent and does not underflow.
    releaseA();
    releaseA();
    assert.equal(hasInlineSpeechHost(), true);

    releaseB();
    assert.equal(hasInlineSpeechHost(), false);
  });

  it('wires global floating stop pill, composer collar, message inline stop control, and lifecycle cleanup hooks', () => {
    const root = resolve(import.meta.dirname, '..');
    const appSrc = readFileSync(resolve(root, 'src/renderer/app/App.tsx'), 'utf8');
    const botPageSrc = readFileSync(resolve(root, 'src/renderer/features/bots/BotPage.tsx'), 'utf8');
    const secondarySrc = readFileSync(resolve(root, 'src/renderer/features/bots/SecondarySessionPane.tsx'), 'utf8');
    const composerSrc = readFileSync(resolve(root, 'src/renderer/features/bots/BotComposer.tsx'), 'utf8');
    const groupComposerSrc = readFileSync(resolve(root, 'src/renderer/features/groups/GroupComposer.tsx'), 'utf8');
    const barSrc = readFileSync(resolve(root, 'src/renderer/features/bots/SpeechTtsBar.tsx'), 'utf8');
    const msgSrc = readFileSync(resolve(root, 'src/renderer/features/bots/MessageItem.tsx'), 'utf8');
    const dictSrc = readFileSync(resolve(root, 'src/renderer/features/bots/useDictation.ts'), 'utf8');

    assert.ok(appSrc.includes('<SpeechTtsBar'), 'App shell must mount SpeechTtsBar inside workspace-content');
    assert.ok(appSrc.includes('rightOffset='), 'App shell must offset floating pill past an open inline inspector');
    assert.ok(appSrc.includes('stopSpeechTts()'), 'App shell must stop TTS on host switch');
    assert.ok(composerSrc.includes('<SpeechTtsBar variant="collar" />'), 'BotComposer must dock TTS collar');
    assert.ok(composerSrc.includes('registerInlineSpeechHost()'), 'BotComposer must register inline host lifecycle');
    assert.ok(
      secondarySrc.includes('showSpeechCollar={false}'),
      'SecondarySessionPane must suppress duplicate collar in split view',
    );
    assert.ok(
      groupComposerSrc.includes('<SpeechTtsBar variant="collar" />') &&
        groupComposerSrc.includes('registerInlineSpeechHost()'),
      'GroupComposer must dock TTS collar and register inline host',
    );
    assert.ok(
      botPageSrc.includes('consumeJumpMessageIf') && botPageSrc.includes('stopSpeechTts()'),
      'BotPage must guard cross-session jump consumption and stop TTS on message delete/rewind',
    );
    assert.ok(barSrc.includes('stopSpeechTts()'), 'SpeechTtsBar must expose one-click stop');
    assert.ok(barSrc.includes('togglePauseSpeechTts()'), 'SpeechTtsBar must expose pause/resume');
    assert.ok(barSrc.includes('scheduleJumpMessage'), 'SpeechTtsBar must support jumping back to the reading message');
    assert.ok(msgSrc.includes("'is-speaking': isSpeakingThis()"), 'MessageItem must pin actions while speaking');
    assert.ok(msgSrc.includes('msg-speaking-stop-btn'), 'MessageItem must render inline stop button while speaking');
    assert.ok(msgSrc.includes('msg-speaking-badge'), 'MessageItem must render reading indicator in message header');
    assert.ok(
      msgSrc.includes('stripMarkdownForSpeech(props.message.text)'),
      'MessageItem must hide Read aloud on code-only replies with no speakable text',
    );
    assert.ok(dictSrc.includes('stopSpeechTts()'), 'Starting voice dictation must stop active TTS playback');
  });
});
