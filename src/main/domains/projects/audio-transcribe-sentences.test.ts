import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { encodePcm16ToWav } from '../../../shared/dictation';
import { modelKnownNoVerboseJson, transcribeCloudOpenAiSegments } from '../dictation/cloud';
import { parseSherpaResult } from '../dictation/local-worker';
import {
  decodeAudioToPcm16Mono16k,
  formatAudioTimestamp,
  isProjectAudioExt,
  isProjectTranscribableExt,
  MAX_PROJECT_AUDIO_SECONDS,
  splitPlainTranscriptIntoInterpolatedSentences,
  splitSherpaTokensIntoSentences,
  transcribeProjectAudio,
} from './audio-transcribe';

function makeToneWavBytes(durationSeconds: number, sampleRate = 16_000): Uint8Array {
  const totalSamples = Math.round(durationSeconds * sampleRate);
  const pcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
  }
  return encodePcm16ToWav(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), sampleRate);
}

describe('audio-transcribe sentence timestamps, cloud fallback, and macOS afconvert', () => {
  it('parses sherpa-onnx tokens + timestamps while preserving token count compatibility', () => {
    const line = JSON.stringify({
      text: '今天讨论核心方案。下一步开始实现。',
      tokens: [
        '<|zh|>',
        '今',
        '天',
        '讨',
        '论',
        '核',
        '心',
        '方',
        '案',
        '。',
        '下',
        '一',
        '步',
        '开',
        '始',
        '实',
        '现',
        '。',
      ],
      timestamps: [0.0, 0.1, 0.25, 0.4, 0.6, 0.8, 1.0, 1.2, 1.4, 1.6, 2.5, 2.7, 2.9, 3.1, 3.3, 3.5, 3.7, 3.9],
    });
    const parsed = parseSherpaResult('', `LOG info\n${line}\n`);
    assert.equal(parsed.text, '今天讨论核心方案。下一步开始实现。');
    assert.equal(parsed.tokens, 18);
    assert.equal(parsed.tokenTexts?.length, 18);
    assert.equal(parsed.timestamps?.length, 18);

    const segments = splitSherpaTokensIntoSentences(parsed.tokenTexts!, parsed.timestamps!, 10.0, 5.0);
    assert.equal(segments.length, 2);
    assert.equal(segments[0]!.text, '今天讨论核心方案。');
    assert.equal(segments[0]!.startSeconds, 10.1);
    assert.equal(segments[1]!.text, '下一步开始实现。');
    assert.equal(segments[1]!.startSeconds, 12.5);
  });

  it('splits sherpa tokens on >= 0.65s pauses and preserves decimals like 3.14', () => {
    const tokens = ['▁Value', '▁is', '▁3.', '14', '▁today', '▁and', '▁next', '▁step', '▁begins', '▁now.'];
    const timestamps = [0.0, 0.3, 0.6, 0.7, 1.0, 2.2, 2.5, 2.8, 3.1, 3.5];
    const segs = splitSherpaTokensIntoSentences(tokens, timestamps, 0, 4.0);
    assert.equal(segs.length, 2);
    assert.ok(segs[0]!.text.includes('3.14'));
    assert.equal(segs[0]!.startSeconds, 0);
    assert.equal(segs[1]!.startSeconds, 2.2);
    assert.ok(segs[1]!.text.includes('begins now.'));
  });

  it('falls back cleanly when sherpa JSON lacks timestamps (e.g. whisper-turbo-int8)', () => {
    const parsed = parseSherpaResult(JSON.stringify({ text: 'Whisper output only.' }), '');
    assert.equal(parsed.text, 'Whisper output only.');
    assert.equal(parsed.tokenTexts, undefined);
    assert.equal(parsed.timestamps, undefined);
  });

  it('keeps single-sentence plain text 1:1 and interpolates multi-sentence plain text proportionally', () => {
    const single = splitPlainTranscriptIntoInterpolatedSentences('Welcome to the Q4 call.', 12, 28);
    assert.equal(single.length, 1);
    assert.equal(single[0]!.startSeconds, 12);
    assert.equal(single[0]!.endSeconds, 28);

    const multi = splitPlainTranscriptIntoInterpolatedSentences(
      'First sentence is short. Second sentence is significantly longer than the first one!',
      10,
      30,
    );
    assert.equal(multi.length, 2);
    assert.equal(multi[0]!.startSeconds, 10);
    assert.ok(multi[1]!.startSeconds > 10 && multi[1]!.startSeconds < 20);
    assert.equal(multi[1]!.endSeconds, 30);
  });

  it('parses Cloud verbose_json segments and falls back transparently on HTTP 400 or gpt-4o-mini-transcribe', async () => {
    const wav = makeToneWavBytes(1);
    assert.equal(modelKnownNoVerboseJson('gpt-4o-mini-transcribe'), true);
    assert.equal(modelKnownNoVerboseJson('gpt-4o-transcribe'), true);
    assert.equal(modelKnownNoVerboseJson('openai/gpt-4o-mini-transcribe'), true);
    assert.equal(modelKnownNoVerboseJson('gpt-4o-transcribe-diarize'), true);
    assert.equal(modelKnownNoVerboseJson('openai/gpt-4o-transcribe-diarize'), true);
    assert.equal(modelKnownNoVerboseJson('whisper-1'), false);

    // 1. verbose_json happy path
    const verboseRes = await transcribeCloudOpenAiSegments(
      { wavBytes: wav, baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'whisper-1', language: 'en' },
      {
        fetchImpl: async (_url, init) => {
          const body = init?.body as FormData;
          assert.equal(body.get('response_format'), 'verbose_json');
          assert.equal(body.get('timestamp_granularities[]'), 'segment');
          return new Response(
            JSON.stringify({
              text: 'Hello world. Next topic.',
              segments: [
                { start: 0.2, end: 2.1, text: 'Hello world.' },
                { start: 2.4, end: 5.0, text: 'Next topic.' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );
    assert.equal(verboseRes.usedVerboseJson, true);
    assert.equal(verboseRes.segments?.length, 2);
    assert.equal(verboseRes.segments?.[1]?.startSeconds, 2.4);

    // 2. HTTP 400 response_format fallback for custom/unknown model
    const seenFormats: string[] = [];
    const fallbackRes = await transcribeCloudOpenAiSegments(
      { wavBytes: wav, baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'custom-asr', language: 'auto' },
      {
        fetchImpl: async (_url, init) => {
          const body = init?.body as FormData;
          const fmt = String(body.get('response_format'));
          seenFormats.push(fmt);
          if (fmt === 'verbose_json') {
            return new Response('{"error":"response_format verbose_json is not supported"}', { status: 400 });
          }
          return new Response(JSON.stringify({ text: 'Fallback transcript.' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    );
    assert.deepEqual(seenFormats, ['verbose_json', 'json']);
    assert.equal(fallbackRes.usedVerboseJson, false);
    assert.equal(fallbackRes.text, 'Fallback transcript.');

    // 3. gpt-4o-mini-transcribe goes straight to json (1 request)
    let calls = 0;
    const directJsonRes = await transcribeCloudOpenAiSegments(
      {
        wavBytes: wav,
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-4o-mini-transcribe',
        language: 'auto',
      },
      {
        fetchImpl: async (_url, init) => {
          calls += 1;
          const body = init?.body as FormData;
          assert.equal(body.get('response_format'), 'json');
          return new Response(JSON.stringify({ text: 'Direct json text.' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    );
    assert.equal(calls, 1);
    assert.equal(directJsonRes.usedVerboseJson, false);
    assert.equal(directJsonRes.text, 'Direct json text.');
  });

  it('invokes macOS afconvert fallback when ffmpeg is unavailable and cleans temp files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-afconvert-test-'));
    try {
      const fakeM4a = join(dir, 'lecture.m4a');
      writeFileSync(fakeM4a, Buffer.from('fake-m4a-payload'));

      let seenBin = '';
      let seenArgs: readonly string[] = [];
      let createdTmpPath = '';
      const wavOut = makeToneWavBytes(1.5);

      const decoded = await decodeAudioToPcm16Mono16k(fakeM4a, {
        ffmpegBin: null,
        afconvertBin: '/usr/bin/afconvert',
        afinfoBin: '/usr/bin/afinfo',
        platform: 'darwin',
        execFileFn: ((
          bin: string,
          args: readonly string[],
          _opts: unknown,
          cb: (err: Error | null, stdout?: string, stderr?: string) => void,
        ) => {
          if (bin === '/usr/bin/afinfo') {
            cb(null, 'estimated duration: 1.500000 sec\n', '');
            return {} as never;
          }
          seenBin = bin;
          seenArgs = args;
          createdTmpPath = args[args.length - 1]!;
          writeFileSync(createdTmpPath, wavOut);
          cb(null, '', '');
          return {} as never;
        }) as unknown as typeof import('node:child_process').execFile,
      });

      assert.equal(seenBin, '/usr/bin/afconvert');
      assert.deepEqual(seenArgs.slice(0, 6), ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1']);
      assert.equal(seenArgs[6], fakeM4a);
      assert.ok(Math.abs(decoded.durationSeconds - 1.5) < 0.05);
      assert.equal(existsSync(createdTmpPath), false);

      // afinfo rejects compressed audio bombs BEFORE invoking afconvert
      let afconvertCalledOnBomb = false;
      await assert.rejects(
        () =>
          decodeAudioToPcm16Mono16k(fakeM4a, {
            ffmpegBin: null,
            afconvertBin: '/usr/bin/afconvert',
            afinfoBin: '/usr/bin/afinfo',
            platform: 'darwin',
            execFileFn: ((
              bin: string,
              _args: readonly string[],
              _opts: unknown,
              cb: (err: Error | null, stdout?: string, stderr?: string) => void,
            ) => {
              if (bin === '/usr/bin/afinfo') {
                cb(null, `estimated duration: ${MAX_PROJECT_AUDIO_SECONDS + 120}.0 sec\n`, '');
                return {} as never;
              }
              afconvertCalledOnBomb = true;
              cb(null, '', '');
              return {} as never;
            }) as unknown as typeof import('node:child_process').execFile,
          }),
        (err: { code?: string }) => err.code === 'AUDIO_TOO_LONG',
      );
      assert.equal(afconvertCalledOnBomb, false);

      // Size-cap guard rejects oversized decoded WAV BEFORE calling readFileSync
      await assert.rejects(
        () =>
          decodeAudioToPcm16Mono16k(fakeM4a, {
            ffmpegBin: null,
            afconvertBin: '/usr/bin/afconvert',
            afinfoBin: null,
            platform: 'darwin',
            execFileFn: ((
              _bin: string,
              args: readonly string[],
              _opts: unknown,
              cb: (err: Error | null, stdout?: string, stderr?: string) => void,
            ) => {
              const outWav = args[args.length - 1]!;
              writeFileSync(outWav, Buffer.alloc(0));
              // Sparse truncate > MAX_PCM16_BYTES + 1 MiB to verify statSync size check without allocating RAM
              truncateSync(outWav, MAX_PROJECT_AUDIO_SECONDS * 16_000 * 2 + 2 * 1024 * 1024);
              cb(null, '', '');
              return {} as never;
            }) as unknown as typeof import('node:child_process').execFile,
          }),
        (err: { code?: string }) => err.code === 'AUDIO_TOO_LONG',
      );

      // Leading `-` relative path is normalized to an absolute path before execFile
      const dashFile = join(dir, '-flag-injection.m4a');
      writeFileSync(dashFile, Buffer.from('fake-m4a-payload'));
      const relDashPath = relative(process.cwd(), dashFile);
      let seenInputArg = '';
      await decodeAudioToPcm16Mono16k(relDashPath, {
        ffmpegBin: null,
        afconvertBin: '/usr/bin/afconvert',
        afinfoBin: null,
        platform: 'darwin',
        execFileFn: ((
          _bin: string,
          args: readonly string[],
          _opts: unknown,
          cb: (err: Error | null, stdout?: string, stderr?: string) => void,
        ) => {
          seenInputArg = args[6]!;
          writeFileSync(args[args.length - 1]!, wavOut);
          cb(null, '', '');
          return {} as never;
        }) as unknown as typeof import('node:child_process').execFile,
      });
      assert.equal(seenInputArg, resolve(relDashPath));
      assert.equal(seenInputArg.startsWith('-'), false);

      // afconvert error surfaces as AUDIO_DECODE_FAILED
      await assert.rejects(
        () =>
          decodeAudioToPcm16Mono16k(fakeM4a, {
            ffmpegBin: null,
            afconvertBin: '/usr/bin/afconvert',
            afinfoBin: null,
            platform: 'darwin',
            execFileFn: ((_bin: string, _args: readonly string[], _opts: unknown, cb: (err: Error | null) => void) => {
              cb(new Error('afconvert failed'));
              return {} as never;
            }) as unknown as typeof import('node:child_process').execFile,
          }),
        (err: { code?: string }) => err.code === 'AUDIO_DECODE_FAILED',
      );

      // `.opus` and video extensions are accepted; `.ogg` without ffmpeg still throws AUDIO_DECODER_UNAVAILABLE
      assert.equal(isProjectAudioExt('.opus'), true);
      assert.equal(isProjectTranscribableExt('.mp4'), true);
      assert.equal(isProjectTranscribableExt('.mov'), true);
      assert.equal(isProjectTranscribableExt('.m4v'), true);
      const fakeOgg = join(dir, 'voice.ogg');
      writeFileSync(fakeOgg, Buffer.from('OggS'));
      await assert.rejects(
        () =>
          decodeAudioToPcm16Mono16k(fakeOgg, {
            ffmpegBin: null,
            afconvertBin: '/usr/bin/afconvert',
            platform: 'darwin',
          }),
        (err: { code?: string }) => err.code === 'AUDIO_DECODER_UNAVAILABLE',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards NaN, negative, and non-monotonic timestamps and persists cloud verbose_json fallback across chunks', async () => {
    assert.equal(formatAudioTimestamp(Number.NaN), '[00:00]');
    assert.equal(formatAudioTimestamp(Number.POSITIVE_INFINITY), '[00:00]');
    assert.equal(formatAudioTimestamp(-5), '[00:00]');

    const sherpaSegs = splitSherpaTokensIntoSentences(
      ['▁First', '▁part.', '▁Second', '▁part.'],
      [Number.NaN, -3, 1.5, 0.2],
      Number.NaN,
      Number.NaN,
    );
    assert.equal(sherpaSegs.length, 2);
    for (let i = 0; i < sherpaSegs.length; i += 1) {
      const s = sherpaSegs[i]!;
      assert.equal(Number.isFinite(s.startSeconds), true);
      assert.equal(Number.isFinite(s.endSeconds), true);
      assert.ok(s.startSeconds >= 0 && s.endSeconds >= s.startSeconds);
      if (i > 0) {
        assert.ok(s.startSeconds >= sherpaSegs[i - 1]!.startSeconds);
      }
    }

    const plainSegs = splitPlainTranscriptIntoInterpolatedSentences('One. Two.', Number.NaN, Number.POSITIVE_INFINITY);
    assert.equal(plainSegs.length, 2);
    assert.equal(plainSegs[0]!.startSeconds, 0);
    assert.equal(plainSegs[1]!.endSeconds, 0);

    // Cloud verbose_json fallback remembers skipVerboseJson=true on subsequent chunks and clamps out-of-range segments
    const dir = mkdtempSync(join(tmpdir(), 'th-cloud-clamp-'));
    try {
      const wavPath = join(dir, 'clip.wav');
      writeFileSync(wavPath, makeToneWavBytes(3));
      const seenSkipFlags: Array<boolean | undefined> = [];
      const fakeStore = {
        get: () => ({
          id: 'default',
          enabled: true,
          mode: 'cloud',
          cloudSource: 'custom',
          cloudBaseUrl: 'https://api.openai.com/v1',
          cloudModel: 'custom-whisper',
          language: 'en',
          polishEnabled: false,
        }),
        list: () => [],
      } as unknown as import('../../../shared/host').Store;

      const mockProject = {
        id: 'p1',
        version: 1,
        name: 'Demo',
        rootPath: dir,
        extraReadPaths: [],
        leadBotId: 'b1',
        memberBotIds: [],
        groupChatIds: [],
        flowIds: [],
        archived: false,
        lastActivityAt: 0,
        createdAt: 0,
        updatedAt: 0,
      };

      const res = await transcribeProjectAudio({
        store: fakeStore,
        project: mockProject,
        relPath: 'clip.wav',
        mode: 'cloud',
        cloudSegmentedTranscriber: async (input) => {
          seenSkipFlags.push(input.skipVerboseJson);
          return {
            text: 'Clamped segment.',
            usedVerboseJson: true,
            segments: [{ startSeconds: -5, endSeconds: 9999, text: 'Clamped segment.' }],
          };
        },
      });
      assert.deepEqual(seenSkipFlags, [undefined]);
      assert.ok(res.content.includes('[00:00] Clamped segment.'));

      // Multi-chunk cloud fallback: when chunk 0 returns usedVerboseJson: false, remaining PCM is
      // re-sliced at 25s and every subsequent chunk receives skipVerboseJson: true (no repeated 400 loop)
      const longPcm = new Uint8Array(660 * 16_000 * 2); // 660s silent 16kHz mono PCM16 (~21 MB)
      const longWavPath = join(dir, 'long.wav');
      writeFileSync(longWavPath, encodePcm16ToWav(longPcm, 16_000));
      const longSkipFlags: Array<boolean | undefined> = [];
      await transcribeProjectAudio({
        store: fakeStore,
        project: mockProject,
        relPath: 'long.wav',
        mode: 'cloud',
        cloudSegmentedTranscriber: async (input) => {
          longSkipFlags.push(input.skipVerboseJson);
          return { text: 'Chunk text.', usedVerboseJson: false };
        },
      });
      // Initial chunk 0 (~600s) has skipVerboseJson=undefined, then remaining ~60s is re-sliced into >= 3 chunks (<=25s each) all with skipVerboseJson=true
      assert.ok(longSkipFlags.length >= 4, `expected >= 4 chunks after re-slicing, got ${longSkipFlags.length}`);
      assert.equal(longSkipFlags[0], undefined);
      assert.ok(longSkipFlags.slice(1).every((flag) => flag === true));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
