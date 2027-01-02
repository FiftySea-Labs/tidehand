import type { SpeechSynthesizeResult } from '../../../shared/speech';

const MIN_RELATIVE_PLAYBACK_RATE = 0.25;
const MAX_RELATIVE_PLAYBACK_RATE = 4.0;
export const SPEECH_AUDIO_IDLE_SUSPEND_MS = 10_000;

/**
 * Clamps a relative Web Audio playback rate ratio (`targetSpeed / synthesizedSpeed`)
 * to `[0.25, 4.0]` so speed changes across the full `[0.75x, 2.0x]` range never distort.
 */
export function clampRelativePlaybackRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1.0;
  return Math.max(MIN_RELATIVE_PLAYBACK_RATE, Math.min(MAX_RELATIVE_PLAYBACK_RATE, rate));
}

/**
 * Decodes base64 audio bytes into a `Uint8Array`.
 */
export function decodeAudioBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decodes a `SpeechSynthesizeResult` (raw 16-bit signed LE PCM, WAV, or MP3) into a Web Audio `AudioBuffer`.
 */
export async function decodeSpeechResultToAudioBuffer(
  ctx: AudioContext,
  result: SpeechSynthesizeResult,
): Promise<AudioBuffer> {
  const bytes = decodeAudioBase64(result.audioBase64);
  if (result.format === 'pcm') {
    const channels = Math.max(1, Math.min(2, result.channels || 1));
    const totalSamples = Math.floor(bytes.byteLength / 2);
    const frameCount = Math.max(1, Math.floor(totalSamples / channels));
    const sampleRate = result.sampleRate >= 8000 && result.sampleRate <= 96000 ? result.sampleRate : 24_000;
    const buffer = ctx.createBuffer(channels, frameCount, sampleRate);
    const view = new DataView(bytes.buffer, bytes.byteOffset, totalSamples * 2);
    for (let ch = 0; ch < channels; ch += 1) {
      const channelData = buffer.getChannelData(ch);
      for (let i = 0; i < frameCount; i += 1) {
        const sampleIndex = i * channels + ch;
        const int16 = view.getInt16(sampleIndex * 2, true);
        channelData[i] = int16 < 0 ? int16 / 0x8000 : int16 / 0x7fff;
      }
    }
    return buffer;
  }

  // Copy into a standalone ArrayBuffer because decodeAudioData detaches its input buffer.
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return await ctx.decodeAudioData(copy);
}

export interface SpeechWebAudioSession {
  playBuffer: (buffer: AudioBuffer, playbackRate: number, onEnded: () => void) => void;
  setPlaybackRate: (rate: number) => void;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  stop: () => void;
  dispose: () => void;
}

/**
 * Lightweight Web Audio `AudioContext` + `AudioBufferSourceNode` wrapper supporting
 * instantaneous `suspend()` / `resume()` pause, live relative playback-rate changes (`0.25x–4.0x`),
 * and automatic 10-second idle `ctx.suspend()` power-saving hibernation.
 */
export function createSpeechWebAudioSession(
  ctx: AudioContext,
  options?: { idleSuspendMs?: number },
): SpeechWebAudioSession {
  const idleSuspendMs = Math.max(0, options?.idleSuspendMs ?? SPEECH_AUDIO_IDLE_SUSPEND_MS);
  let activeSource: AudioBufferSourceNode | null = null;
  let idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  let isPaused = false;
  let disposed = false;

  function clearIdleSuspendTimer() {
    if (idleSuspendTimer !== null) {
      clearTimeout(idleSuspendTimer);
      idleSuspendTimer = null;
    }
  }

  function armIdleSuspendTimer() {
    clearIdleSuspendTimer();
    if (disposed) return;
    idleSuspendTimer = setTimeout(() => {
      idleSuspendTimer = null;
      if (!activeSource && !disposed && ctx.state === 'running') {
        void ctx.suspend().catch(() => {
          // Ignore suspend failures on closed or detached audio contexts.
        });
      }
    }, idleSuspendMs);
  }

  function stopSource() {
    if (!activeSource) return;
    activeSource.onended = null;
    try {
      activeSource.stop();
    } catch {
      // Source may already be stopped.
    }
    try {
      activeSource.disconnect();
    } catch {
      // Best-effort node disconnect.
    }
    activeSource = null;
  }

  return {
    playBuffer(buffer, playbackRate, onEnded) {
      if (disposed) return;
      clearIdleSuspendTimer();
      stopSource();
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = clampRelativePlaybackRate(playbackRate);
      source.connect(ctx.destination);
      source.onended = () => {
        if (activeSource === source) {
          activeSource = null;
          armIdleSuspendTimer();
          onEnded();
        }
      };
      activeSource = source;
      if (!isPaused && ctx.state === 'suspended') {
        void ctx.resume().catch(() => {
          // Best-effort resume before starting playback.
        });
      }
      source.start(0);
    },
    setPlaybackRate(rate) {
      if (activeSource) {
        activeSource.playbackRate.value = clampRelativePlaybackRate(rate);
      }
    },
    async pause() {
      if (disposed) return;
      clearIdleSuspendTimer();
      isPaused = true;
      if (ctx.state !== 'running') return;
      await ctx.suspend().catch(() => {
        // Ignore suspend failures on closed audio contexts.
      });
    },
    async resume() {
      if (disposed) return;
      clearIdleSuspendTimer();
      isPaused = false;
      if (ctx.state !== 'suspended') return;
      await ctx.resume().catch(() => {
        // Ignore resume failures on closed audio contexts.
      });
    },
    stop() {
      isPaused = false;
      stopSource();
      if (!disposed) {
        armIdleSuspendTimer();
      }
    },
    dispose() {
      disposed = true;
      isPaused = false;
      clearIdleSuspendTimer();
      stopSource();
      void ctx.close().catch(() => {
        // Best-effort AudioContext teardown.
      });
    },
  };
}
