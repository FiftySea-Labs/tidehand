import type { NativeAudioModule, RecordingOptions } from 'expo-audio';

export const PROJECT_AUDIO_DRAFTS_SUBDIR = 'th-audio-drafts/';
export const PROJECT_AUDIO_BITRATE_BPS = 64_000;
export const PROJECT_AUDIO_SAMPLE_RATE = 24_000;
/** Warn and suggest saving a segment approaching 90 minutes (~43 MiB at 64 kbps mono AAC-LC). */
export const PROJECT_AUDIO_WARN_DURATION_SEC = 90 * 60;

/**
 * AAC-LC mono 24 kHz 64 kbps recording preset (~28.8 MiB/hr):
 * stays under both the 30 MiB mobile playback cap (for 1 hr recordings)
 * and the 50 MiB upload cap (up to ~104 min).
 */
export const PROJECT_AUDIO_RECORDING_OPTIONS: RecordingOptions = {
  extension: '.m4a',
  sampleRate: PROJECT_AUDIO_SAMPLE_RATE,
  numberOfChannels: 1,
  bitRate: PROJECT_AUDIO_BITRATE_BPS,
  isMeteringEnabled: true,
  ios: {
    extension: '.m4a',
    outputFormat: 'aac ',
    audioQuality: 64,
    sampleRate: PROJECT_AUDIO_SAMPLE_RATE,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  android: {
    extension: '.m4a',
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
    sampleRate: PROJECT_AUDIO_SAMPLE_RATE,
  },
};

function resolvePlatformOs(): string {
  try {
    const rn = require('react-native') as { Platform?: { OS?: string } };
    if (typeof rn.Platform?.OS === 'string') return rn.Platform.OS;
  } catch {
    // Node test runtime without react-native.
  }
  return 'other';
}

/**
 * Flattens Expo 53 nested `RecordingOptions` (`{ ...common, ios, android }`) into the
 * flat top-level record expected by native `ExpoAudio.AudioRecorder` constructors on iOS and Android.
 */
export function flattenRecordingOptionsForPlatform(
  options: RecordingOptions,
  os: string = resolvePlatformOs(),
): Record<string, unknown> {
  const common: Record<string, unknown> = {
    extension: options.extension,
    sampleRate: options.sampleRate,
    numberOfChannels: options.numberOfChannels,
    bitRate: options.bitRate,
    isMeteringEnabled: options.isMeteringEnabled ?? false,
  };
  if (os === 'ios' && options.ios) {
    return { ...common, ...options.ios };
  }
  if (os === 'android' && options.android) {
    return { ...common, ...options.android };
  }
  return common;
}

/**
 * Maps audio-session flags into platform-supported `ExpoAudio.setAudioModeAsync` keys.
 * Android `AudioMode` rejects iOS-only keys (`allowsRecording`, `playsInSilentMode`),
 * so Android receives only `{ shouldPlayInBackground, shouldRouteThroughEarpiece }`.
 */
export function buildPlatformAudioMode(
  mode: { allowsRecording: boolean; playsInSilentMode: boolean; shouldPlayInBackground: boolean },
  os: string = resolvePlatformOs(),
): Record<string, unknown> {
  if (os === 'android') {
    return {
      shouldPlayInBackground: mode.shouldPlayInBackground,
      shouldRouteThroughEarpiece: false,
    };
  }
  return {
    allowsRecording: mode.allowsRecording,
    playsInSilentMode: mode.playsInSilentMode,
    shouldPlayInBackground: mode.shouldPlayInBackground,
  };
}

const activeAudioSubsystems = new Set<'recorder' | 'tts'>();

export function markAudioSubsystemActive(kind: 'recorder' | 'tts', active: boolean): void {
  if (active) activeAudioSubsystems.add(kind);
  else activeAudioSubsystems.delete(kind);
}

export function isAudioSubsystemActive(kind: 'recorder' | 'tts'): boolean {
  return activeAudioSubsystems.has(kind);
}

function loadNativeExpoAudioModule(): NativeAudioModule | null {
  try {
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    if (typeof core.requireOptionalNativeModule !== 'function') return null;
    return core.requireOptionalNativeModule<NativeAudioModule>('ExpoAudio') ?? null;
  } catch {
    return null;
  }
}

function loadExpoFileSystemSafe(): typeof import('expo-file-system') | null {
  try {
    return require('expo-file-system') as typeof import('expo-file-system');
  } catch {
    return null;
  }
}

export function isNativeProjectAudioRecorderAvailable(): boolean {
  const mod = loadNativeExpoAudioModule();
  return Boolean(mod && typeof mod.AudioRecorder === 'function');
}

/**
 * Configures playback audio session (silent-mode override + optional background playback)
 * without crashing on older native builds that do not ship `ExpoAudio`.
 */
export async function configurePlaybackAudioModeSafe(
  shouldPlayInBackground: boolean,
  subsystem: 'tts' | 'recorder' = 'tts',
  options?: { nativeModule?: NativeAudioModule | null; platformOs?: string },
): Promise<void> {
  markAudioSubsystemActive(subsystem, true);
  const mod = options?.nativeModule !== undefined ? options.nativeModule : loadNativeExpoAudioModule();
  if (!mod || typeof mod.setAudioModeAsync !== 'function') return;
  try {
    const payload = buildPlatformAudioMode(
      {
        allowsRecording: false,
        playsInSilentMode: true,
        shouldPlayInBackground,
      },
      options?.platformOs,
    );
    await mod.setAudioModeAsync(payload as never);
  } catch {
    // Best-effort audio session configuration.
  }
}

/**
 * Deactivates the native audio session when neither recorder nor TTS is actively playing,
 * releasing `AVAudioSession` cleanly so background music/podcasts resume and battery isn't held.
 */
export async function deactivateAudioSessionSafe(
  subsystem?: 'recorder' | 'tts',
  options?: { nativeModule?: NativeAudioModule | null; platformOs?: string },
): Promise<void> {
  if (subsystem) {
    activeAudioSubsystems.delete(subsystem);
  }
  if (activeAudioSubsystems.size > 0) return;
  const mod = options?.nativeModule !== undefined ? options.nativeModule : loadNativeExpoAudioModule();
  if (!mod) return;
  try {
    if (typeof mod.setAudioModeAsync === 'function') {
      const payload = buildPlatformAudioMode(
        {
          allowsRecording: false,
          playsInSilentMode: false,
          shouldPlayInBackground: false,
        },
        options?.platformOs,
      );
      await mod.setAudioModeAsync(payload as never);
    }
    if (typeof mod.setIsAudioActiveAsync === 'function') {
      await mod.setIsAudioActiveAsync(false);
    }
  } catch {
    // Best-effort audio session deactivation.
  }
}

export function estimateAacRecordingBytes(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.round(durationSeconds * (PROJECT_AUDIO_BITRATE_BPS / 8));
}

export function formatRecordingFileName(now: Date = new Date()): string {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const sec = String(now.getSeconds()).padStart(2, '0');
  return `recording-${yyyy}-${mm}-${dd}-${hh}${min}${sec}.m4a`;
}

/**
 * Normalizes CoreAudio/Android dBFS metering (`-60..0`) into a `0..1` bar height.
 */
export function normalizeAudioMeteringLevel(meteringDb: number | undefined): number {
  if (typeof meteringDb !== 'number' || !Number.isFinite(meteringDb)) return 0.08;
  const clamped = Math.max(-60, Math.min(0, meteringDb));
  return Math.max(0.08, (clamped + 60) / 60);
}

export interface PersistedAudioDraft {
  uri: string;
  name: string;
  bytes: number;
  durationSeconds: number;
}

export async function listRecoverableAudioDrafts(): Promise<PersistedAudioDraft[]> {
  const fsMod = loadExpoFileSystemSafe();
  if (!fsMod?.documentDirectory) return [];
  const dir = `${fsMod.documentDirectory}${PROJECT_AUDIO_DRAFTS_SUBDIR}`;
  try {
    const dirInfo = await fsMod.getInfoAsync(dir);
    if (!dirInfo.exists || !dirInfo.isDirectory) return [];
    const names = await fsMod.readDirectoryAsync(dir);
    const out: PersistedAudioDraft[] = [];
    for (const name of names) {
      if (!name.endsWith('.m4a')) continue;
      const uri = `${dir}${name}`;
      const info = await fsMod.getInfoAsync(uri);
      if (info.exists && !info.isDirectory && typeof info.size === 'number' && info.size > 0) {
        out.push({
          uri,
          name,
          bytes: info.size,
          durationSeconds: Math.round(info.size / (PROJECT_AUDIO_BITRATE_BPS / 8)),
        });
      }
    }
    return out.sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

export async function deleteAudioDraftSafe(uri: string): Promise<void> {
  const fsMod = loadExpoFileSystemSafe();
  if (!fsMod || !uri) return;
  try {
    await fsMod.deleteAsync(uri, { idempotent: true });
  } catch {
    // Best-effort draft cleanup.
  }
}

export type ProjectAudioRecorderStartResult =
  | { ok: true }
  | { ok: false; reason: 'NATIVE_MODULE_UNAVAILABLE' | 'PERMISSION_DENIED' | 'START_FAILED'; detail?: string };

export interface ProjectAudioRecorderController {
  start: () => Promise<ProjectAudioRecorderStartResult>;
  pause: () => void;
  resume: () => void;
  pollStatus: () => { isRecording: boolean; durationSeconds: number; level: number };
  stopAndPersistDraft: () => Promise<PersistedAudioDraft | null>;
  cancelAndCleanup: () => Promise<void>;
  dispose: () => void;
}

export interface ProjectAudioRecorderControllerOptions {
  nativeModule?: NativeAudioModule | null;
  platformOs?: string;
}

/**
 * Imperative wrapper around Expo 53's `ExpoAudio.AudioRecorder` with graceful
 * optional-module degradation and crash-safe `documentDirectory/th-audio-drafts/` persistence.
 */
export function createProjectAudioRecorderController(
  controllerOptions?: ProjectAudioRecorderControllerOptions,
): ProjectAudioRecorderController {
  let recorder: InstanceType<NativeAudioModule['AudioRecorder']> | null = null;
  let lastDurationSec = 0;

  const getMod = () =>
    controllerOptions?.nativeModule !== undefined ? controllerOptions.nativeModule : loadNativeExpoAudioModule();
  const getOs = () => controllerOptions?.platformOs ?? resolvePlatformOs();

  async function releaseAudioSessionAfterRecording(): Promise<void> {
    const mod = getMod();
    const os = getOs();
    markAudioSubsystemActive('recorder', false);
    if (isAudioSubsystemActive('tts')) {
      await configurePlaybackAudioModeSafe(true, 'tts', { nativeModule: mod, platformOs: os });
      return;
    }
    await deactivateAudioSessionSafe('recorder', { nativeModule: mod, platformOs: os });
  }

  async function start(): Promise<ProjectAudioRecorderStartResult> {
    const mod = getMod();
    if (!mod || typeof mod.AudioRecorder !== 'function') {
      return { ok: false, reason: 'NATIVE_MODULE_UNAVAILABLE' };
    }
    const os = getOs();
    let audioSessionActivated = false;
    try {
      const perm = await mod.requestRecordingPermissionsAsync();
      if (!perm?.granted) {
        return { ok: false, reason: 'PERMISSION_DENIED' };
      }
      markAudioSubsystemActive('recorder', true);
      audioSessionActivated = true;
      await mod.setAudioModeAsync(
        buildPlatformAudioMode(
          {
            allowsRecording: true,
            playsInSilentMode: true,
            shouldPlayInBackground: true,
          },
          os,
        ) as never,
      );
      const flattenedOptions = flattenRecordingOptionsForPlatform(PROJECT_AUDIO_RECORDING_OPTIONS, os);
      const next = new mod.AudioRecorder(flattenedOptions as Partial<RecordingOptions>);
      recorder = next;
      await next.prepareToRecordAsync();
      if (!next.getStatus()?.canRecord) {
        throw new Error('RECORDER_PREPARE_FAILED');
      }
      next.record();
      lastDurationSec = 0;
      return { ok: true };
    } catch (err) {
      dispose();
      if (audioSessionActivated) {
        await releaseAudioSessionAfterRecording();
      }
      return {
        ok: false,
        reason: 'START_FAILED',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function pause(): void {
    try {
      recorder?.pause();
    } catch {
      // Ignore pause errors on disposed recorder.
    }
  }

  function resume(): void {
    try {
      recorder?.record();
    } catch {
      // Ignore resume errors on disposed recorder.
    }
  }

  function pollStatus(): { isRecording: boolean; durationSeconds: number; level: number } {
    if (!recorder) return { isRecording: false, durationSeconds: lastDurationSec, level: 0.08 };
    try {
      const st = recorder.getStatus();
      const durationSeconds = Math.max(0, (st.durationMillis || 0) / 1000);
      lastDurationSec = durationSeconds;
      return {
        isRecording: Boolean(st.isRecording),
        durationSeconds,
        level: st.isRecording ? normalizeAudioMeteringLevel(st.metering) : 0.08,
      };
    } catch {
      return { isRecording: false, durationSeconds: lastDurationSec, level: 0.08 };
    }
  }

  async function stopAndPersistDraft(): Promise<PersistedAudioDraft | null> {
    const active = recorder;
    if (!active) return null;
    try {
      const stBefore = active.getStatus();
      const durationSeconds = Math.max(lastDurationSec, (stBefore.durationMillis || 0) / 1000);
      await active.stop();
      const sourceUri = active.uri || stBefore.url;
      dispose();
      await releaseAudioSessionAfterRecording();
      if (!sourceUri) return null;

      const fsMod = loadExpoFileSystemSafe();
      if (!fsMod?.documentDirectory) {
        return {
          uri: sourceUri,
          name: formatRecordingFileName(),
          bytes: estimateAacRecordingBytes(durationSeconds),
          durationSeconds,
        };
      }
      const dir = `${fsMod.documentDirectory}${PROJECT_AUDIO_DRAFTS_SUBDIR}`;
      await fsMod.makeDirectoryAsync(dir, { intermediates: true });
      const draftName = `draft-${Date.now()}.m4a`;
      const targetUri = `${dir}${draftName}`;
      await fsMod.copyAsync({ from: sourceUri, to: targetUri });
      await fsMod.deleteAsync(sourceUri, { idempotent: true }).catch(() => {});
      const info = await fsMod.getInfoAsync(targetUri);
      const bytes =
        info.exists && !info.isDirectory && typeof info.size === 'number' && info.size > 0
          ? info.size
          : estimateAacRecordingBytes(durationSeconds);
      return { uri: targetUri, name: draftName, bytes, durationSeconds };
    } catch {
      dispose();
      await releaseAudioSessionAfterRecording();
      return null;
    }
  }

  async function cancelAndCleanup(): Promise<void> {
    const active = recorder;
    if (!active) {
      if (isAudioSubsystemActive('recorder')) {
        await releaseAudioSessionAfterRecording();
      }
      return;
    }
    let sourceUri: string | null = null;
    try {
      await active.stop();
      sourceUri = active.uri;
    } catch {
      // Ignore stop failure on cancel.
    }
    dispose();
    await releaseAudioSessionAfterRecording();
    if (sourceUri) {
      await deleteAudioDraftSafe(sourceUri);
    }
  }

  function dispose(): void {
    if (!recorder) return;
    try {
      const releasable = recorder as unknown as { release?: () => void };
      releasable.release?.();
    } catch {
      // Best-effort release.
    }
    recorder = null;
  }

  return {
    start,
    pause,
    resume,
    pollStatus,
    stopAndPersistDraft,
    cancelAndCleanup,
    dispose,
  };
}
