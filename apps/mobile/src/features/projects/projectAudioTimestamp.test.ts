import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import {
  buildPlatformAudioMode,
  createProjectAudioRecorderController,
  deactivateAudioSessionSafe,
  estimateAacRecordingBytes,
  flattenRecordingOptionsForPlatform,
  formatRecordingFileName,
  isNativeProjectAudioRecorderAvailable,
  markAudioSubsystemActive,
  normalizeAudioMeteringLevel,
  PROJECT_AUDIO_RECORDING_OPTIONS,
} from '../media/projectAudioRecorder';
import { extractAudioTimestampChips, isProjectAudioExt, parseAudioTranscriptLines } from './projectMediaClient';
import { createProjectOfflineQueueStore } from './projectOfflineQueue';

function createMemoryStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: async (k) => map.get(k) ?? null,
    setItem: async (k, v) => {
      map.set(k, v);
    },
    removeItem: async (k) => {
      map.delete(k);
    },
    listKeys: async () => [...map.keys()],
  };
}

describe('Mobile project audio timestamps, recorder helpers, and offline auto-transcribe queue', () => {
  it('parses >= 100 minute timestamps and does not truncate beyond 40 rows', () => {
    const lines = [
      '---',
      'title: "Lecture Transcript"',
      'kind: audio-transcript',
      '---',
      '',
      '# Lecture — Transcript',
      '',
    ];
    for (let i = 0; i < 55; i += 1) {
      const mins = i * 2;
      lines.push(`- [${String(mins).padStart(2, '0')}:15] Segment number ${i + 1}.`);
    }
    lines.push('- [105:12] Closing Q&A past 100 minutes.');
    lines.push('- [02:05:30] Deep dive with hh:mm:ss format.');
    const md = lines.join('\n');

    const chips = extractAudioTimestampChips(md);
    assert.equal(chips.length, 57);
    assert.ok(chips.some((c) => c.label === '105:12' && c.seconds === 105 * 60 + 12));
    assert.ok(chips.some((c) => c.label === '02:05:30' && c.seconds === 2 * 3600 + 5 * 60 + 30));

    const parsed = parseAudioTranscriptLines(md);
    assert.equal(parsed.length, 57);
    assert.equal(parsed[55]!.label, '105:12');
    assert.equal(parsed[55]!.seconds, 6312);
    assert.equal(parsed[55]!.text, 'Closing Q&A past 100 minutes.');
  });

  it('aligns .opus audio extension and computes AAC-LC size/filename helpers safely without native module', () => {
    assert.equal(isProjectAudioExt('.opus'), true);
    assert.equal(isProjectAudioExt('.m4a'), true);
    // 60 min at 64 kbps = 28,800,000 bytes (~27.5 MiB < 30 MiB playback cap)
    assert.equal(estimateAacRecordingBytes(3600), 28_800_000);
    assert.equal(formatRecordingFileName(new Date(2026, 11, 22, 9, 5, 7)), 'recording-2026-12-22-090507.m4a');
    assert.equal(normalizeAudioMeteringLevel(undefined), 0.08);
    assert.equal(normalizeAudioMeteringLevel(0), 1);
    assert.equal(normalizeAudioMeteringLevel(-60), 0.08);
    // Never throws in Node / older native binary without ExpoAudio
    assert.equal(isNativeProjectAudioRecorderAvailable(), false);

    // Leading horizontal rule `---` is preserved by parseAudioTranscriptLines
    const hrTranscript = ['---', '', '# Transcript', '', '- [00:10] Hello world.'].join('\n');
    const hrRows = parseAudioTranscriptLines(hrTranscript);
    assert.ok(hrRows.some((r) => r.label === '00:10' && r.text === 'Hello world.'));
  });

  it('flattens expo-audio options per platform, validates canRecord before record(), and guards Android audio mode & session deactivation', async () => {
    // 1. Flattened options omit nested ios/android keys and hoist required top-level native fields
    const iosFlat = flattenRecordingOptionsForPlatform(PROJECT_AUDIO_RECORDING_OPTIONS, 'ios');
    assert.equal('ios' in iosFlat, false);
    assert.equal('android' in iosFlat, false);
    assert.equal(typeof iosFlat.audioQuality, 'number');
    assert.equal(iosFlat.outputFormat, 'aac ');

    const androidFlat = flattenRecordingOptionsForPlatform(PROJECT_AUDIO_RECORDING_OPTIONS, 'android');
    assert.equal('ios' in androidFlat, false);
    assert.equal('android' in androidFlat, false);
    assert.equal(androidFlat.outputFormat, 'mpeg4');
    assert.equal(androidFlat.audioEncoder, 'aac');

    // 2. Android audio mode only passes Android-supported keys
    const androidMode = buildPlatformAudioMode(
      { allowsRecording: true, playsInSilentMode: true, shouldPlayInBackground: true },
      'android',
    );
    assert.deepEqual(androidMode, { shouldPlayInBackground: true, shouldRouteThroughEarpiece: false });

    // 3. Controller constructs AudioRecorder with flattened options, calls prepareToRecordAsync() with 0 args, and checks canRecord
    let ctorOpts: Record<string, unknown> | undefined;
    let prepareArgCount = -1;
    let recordCalled = false;
    let setAudioActiveValues: boolean[] = [];
    const audioModes: Record<string, unknown>[] = [];
    let mockCanRecord = true;

    class FakeAudioRecorder {
      uri = 'file:///tmp/rec.m4a';
      constructor(opts: Record<string, unknown>) {
        ctorOpts = opts;
      }
      async prepareToRecordAsync(...args: unknown[]) {
        prepareArgCount = args.length;
      }
      getStatus() {
        return { canRecord: mockCanRecord, isRecording: recordCalled, durationMillis: 1200, metering: -20 };
      }
      record() {
        recordCalled = true;
      }
      pause() {}
      async stop() {
        recordCalled = false;
      }
      release() {}
    }

    const fakeNativeMod = {
      requestRecordingPermissionsAsync: async () => ({ granted: true }),
      setAudioModeAsync: async (mode: Record<string, unknown>) => {
        audioModes.push(mode);
      },
      setIsAudioActiveAsync: async (active: boolean) => {
        setAudioActiveValues.push(active);
      },
      AudioRecorder: FakeAudioRecorder,
    } as unknown as import('expo-audio').NativeAudioModule;

    const ctrl = createProjectAudioRecorderController({ nativeModule: fakeNativeMod, platformOs: 'ios' });
    const startOk = await ctrl.start();
    assert.equal(startOk.ok, true);
    assert.equal('ios' in (ctorOpts ?? {}), false);
    assert.equal(typeof ctorOpts?.audioQuality, 'number');
    assert.equal(prepareArgCount, 0);
    assert.equal(recordCalled, true);

    await ctrl.cancelAndCleanup();
    assert.deepEqual(setAudioActiveValues, [false]);

    // When canRecord is false after prepareToRecordAsync, start() fails cleanly with RECORDER_PREPARE_FAILED
    mockCanRecord = false;
    recordCalled = false;
    const startFail = await ctrl.start();
    assert.equal(startFail.ok, false);
    if (!startFail.ok) {
      assert.equal(startFail.reason, 'START_FAILED');
      assert.equal(startFail.detail, 'RECORDER_PREPARE_FAILED');
    }
    assert.equal(recordCalled, false);

    // deactivateAudioSessionSafe does NOT deactivate when TTS subsystem is still active
    setAudioActiveValues = [];
    markAudioSubsystemActive('tts', true);
    await deactivateAudioSessionSafe('recorder', { nativeModule: fakeNativeMod, platformOs: 'ios' });
    assert.deepEqual(setAudioActiveValues, []);
    await deactivateAudioSessionSafe('tts', { nativeModule: fakeNativeMod, platformOs: 'ios' });
    assert.deepEqual(setAudioActiveValues, [false]);
  });

  it('persists autoTranscribeAfterSync on offline share_drop audio queue entries across reload', async () => {
    const storage = createMemoryStorage();
    const store1 = createProjectOfflineQueueStore({ storage });

    await store1.enqueue({
      hostId: 'host-1',
      principalId: 'owner',
      aclVersion: 1,
      projectId: 'proj-1',
      projectName: 'Research',
      kind: 'share_drop',
      parentRelDir: '00-Inbox',
      autoTranscribeAfterSync: true,
      files: [
        {
          id: 'audio-0',
          name: 'recording-2026-12-22-0905.m4a',
          mimeType: 'audio/mp4',
          persistedUri: 'file:///docs/th-project-outbox/host-1/rec-1/audio-0.m4a',
          bytes: 480_000,
        },
      ],
    });

    // Reload from persisted storage into fresh queue instance
    const store2 = createProjectOfflineQueueStore({ storage });
    const loaded = await store2.loadHost('host-1');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.autoTranscribeAfterSync, true);

    let flushedFlag: boolean | undefined;
    await store2.flushHost(
      'host-1',
      async (entry) => {
        flushedFlag = entry.autoTranscribeAfterSync;
        return { ok: true };
      },
      { principalId: 'owner', aclVersion: 1 },
    );
    assert.equal(flushedFlag, true);
    assert.equal(store2.listForHost('host-1').length, 0);
  });
});
