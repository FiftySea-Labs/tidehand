import { createSignal, onCleanup } from 'solid-js';
import {
  DICTATION_SAMPLE_RATE,
  downsampleFloat32ToPcm16,
  MAX_DICTATION_SECONDS,
  type DictationFailedAudioMeta,
  type DictationFailedAudioWavResult,
  type DictationMode,
  type DictationTranscribeResult,
} from '../../../shared/dictation';
import { invoke } from '../../app/host';
import { stopSpeechTts } from './useSpeechTts';

const WORKLET_PROCESSOR_NAME = 'tidehand-pcm-capture';
const MAX_DICTATION_PCM_SAMPLES = MAX_DICTATION_SECONDS * DICTATION_SAMPLE_RATE;
const WORKLET_ADD_MODULE_TIMEOUT_MS = 2_000;
const AUDIO_CTX_RESUME_TIMEOUT_MS = 3_000;

const WORKLET_SOURCE = `
class TideHandPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._length = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      const copy = new Float32Array(channel.length);
      copy.set(channel);
      this._buffer.push(copy);
      this._length += copy.length;
      if (this._length >= 2048) {
        const merged = new Float32Array(this._length);
        let offset = 0;
        for (const chunk of this._buffer) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        this._buffer = [];
        this._length = 0;
        this.port.postMessage(merged, [merged.buffer]);
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', TideHandPcmCaptureProcessor);
`;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function stopStreamTracks(stream: MediaStream | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Best-effort track teardown.
    }
  }
}

function closeAudioContextSafely(ctx: AudioContext | undefined): void {
  if (!ctx) return;
  try {
    void ctx.close();
  } catch {
    // Best-effort AudioContext cleanup.
  }
}

function pcm16ChunksToBase64(chunks: Int16Array[]): string {
  const rawTotal = chunks.reduce((acc, c) => acc + c.length, 0);
  const totalSamples = Math.min(rawTotal, MAX_DICTATION_PCM_SAMPLES);
  const merged = new Int16Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= totalSamples) break;
    const remaining = totalSamples - offset;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    merged.set(slice, offset);
    offset += slice.length;
  }
  const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Web Audio 16kHz mono PCM capture hook for BotComposer dictation.
 * Prefers `AudioWorkletNode` (off-main-thread capture via inline Blob processor)
 * with timeout-guarded fallback to `ScriptProcessorNode`, caps samples at the
 * 5-minute PCM limit, guards async setup/transcription with a monotonic
 * cancellation epoch, computes live RMS amplitude, relies on the main-process
 * single-source failed-audio buffer for local replay and cross-engine retry
 * (zero duplicate base64 retention in renderer memory), and supports Option+Space toggling.
 */
export function createDictationController(options: {
  disabled: () => boolean;
  onTranscript: (text: string) => void;
  onNotice?: (text: string) => void;
}) {
  const [recording, setRecording] = createSignal(false);
  const [transcribing, setTranscribing] = createSignal(false);
  const [level, setLevel] = createSignal(0);
  const [elapsedSec, setElapsedSec] = createSignal(0);
  const [errorCode, setErrorCode] = createSignal<string>();
  const [failedMeta, setFailedMeta] = createSignal<DictationFailedAudioMeta | null>(null);
  const [replaying, setReplaying] = createSignal(false);
  const [captureEngine, setCaptureEngine] = createSignal<'worklet' | 'script-processor'>('worklet');

  let mediaStream: MediaStream | undefined;
  let audioCtx: AudioContext | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let scriptNode: ScriptProcessorNode | undefined;
  let silentGain: GainNode | undefined;
  let sourceNode: MediaStreamAudioSourceNode | undefined;
  let workletBlobUrl: string | undefined;
  let replayAudio: HTMLAudioElement | undefined;
  let replayBlobUrl: string | undefined;
  let pcmChunks: Int16Array[] = [];
  let pcmSampleCount = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let startedAt = 0;
  let captureEpoch = 0;
  let replaySeq = 0;
  let starting = false;
  let disposed = false;

  function teardownReplayHandles() {
    if (replayAudio) {
      replayAudio.onended = null;
      replayAudio.onerror = null;
      try {
        replayAudio.pause();
        replayAudio.src = '';
      } catch {
        // Best-effort HTMLAudioElement teardown.
      }
      replayAudio = undefined;
    }
    if (replayBlobUrl) {
      URL.revokeObjectURL(replayBlobUrl);
      replayBlobUrl = undefined;
    }
    setReplaying(false);
  }

  function stopReplay() {
    replaySeq += 1;
    teardownReplayHandles();
  }

  function ingestAudioFrame(input: Float32Array, sampleRate: number, epoch: number) {
    if (epoch !== captureEpoch) return;
    let sumSq = 0;
    for (let i = 0; i < input.length; i++) sumSq += input[i]! * input[i]!;
    const rms = Math.sqrt(sumSq / Math.max(1, input.length));
    setLevel(Math.min(1, rms * 5.5));

    const remaining = MAX_DICTATION_PCM_SAMPLES - pcmSampleCount;
    if (remaining <= 0) return;

    const downsampled = downsampleFloat32ToPcm16(input, sampleRate, DICTATION_SAMPLE_RATE);
    if (!downsampled.length) return;
    const bounded = downsampled.length > remaining ? downsampled.subarray(0, remaining) : downsampled;
    pcmChunks.push(bounded);
    pcmSampleCount += bounded.length;
  }

  function stopCaptureHandles() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    try {
      workletNode?.port.close();
    } catch {
      /* ignore */
    }
    try {
      workletNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      scriptNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      silentGain?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      sourceNode?.disconnect();
    } catch {
      /* ignore */
    }
    closeAudioContextSafely(audioCtx);
    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = undefined;
    }
    stopStreamTracks(mediaStream);
    workletNode = undefined;
    scriptNode = undefined;
    silentGain = undefined;
    sourceNode = undefined;
    audioCtx = undefined;
    mediaStream = undefined;
    setLevel(0);
    setRecording(false);
  }

  onCleanup(() => {
    disposed = true;
    captureEpoch += 1;
    starting = false;
    pcmChunks = [];
    pcmSampleCount = 0;
    stopReplay();
    stopCaptureHandles();
  });

  async function refreshFailedMeta(epoch: number) {
    const meta = await invoke<DictationFailedAudioMeta | null>('dictation.getLastFailedMeta').catch(() => null);
    if (epoch !== captureEpoch) return;
    setFailedMeta(meta && meta.available ? meta : null);
  }

  async function submitPcmBase64(pcm16Base64: string, epoch: number) {
    setTranscribing(true);
    setErrorCode(undefined);
    stopReplay();
    try {
      const res = await invoke<DictationTranscribeResult>('dictation.transcribe', {
        pcm16Base64,
        sampleRate: DICTATION_SAMPLE_RATE,
      });
      if (epoch !== captureEpoch) return;
      setFailedMeta(null);
      if (res.text.trim()) {
        options.onTranscript(res.text.trim());
      } else {
        setErrorCode('DICTATION_EMPTY');
      }
    } catch (err) {
      if (epoch !== captureEpoch) return;
      setErrorCode(err instanceof Error ? err.message : 'DICTATION_FAILED');
      await refreshFailedMeta(epoch);
    } finally {
      if (epoch === captureEpoch) {
        setTranscribing(false);
      }
    }
  }

  async function start() {
    if (options.disabled() || starting || recording() || transcribing()) return;
    starting = true;
    const epoch = ++captureEpoch;
    stopSpeechTts();
    stopReplay();
    setFailedMeta(null);
    setErrorCode(undefined);

    let localStream: MediaStream | undefined;
    let localCtx: AudioContext | undefined;
    let localSourceNode: MediaStreamAudioSourceNode | undefined;
    let localBlobUrl: string | undefined;

    const cleanupLocalAttempt = () => {
      try {
        localSourceNode?.disconnect();
      } catch {
        /* ignore */
      }
      if (sourceNode === localSourceNode) sourceNode = undefined;
      closeAudioContextSafely(localCtx);
      if (audioCtx === localCtx) audioCtx = undefined;
      if (localBlobUrl && workletBlobUrl === localBlobUrl) {
        URL.revokeObjectURL(localBlobUrl);
        workletBlobUrl = undefined;
      }
      stopStreamTracks(localStream);
      if (mediaStream === localStream) mediaStream = undefined;
    };

    try {
      const perm = await invoke<{ micPermission: string }>('dictation.requestMicPermission').catch(() => ({
        micPermission: 'unsupported',
      }));
      if (epoch !== captureEpoch) return;
      if (perm.micPermission === 'denied') {
        setErrorCode('DICTATION_MIC_DENIED');
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setErrorCode('DICTATION_MIC_UNAVAILABLE');
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      localStream = stream;
      if (epoch !== captureEpoch) {
        cleanupLocalAttempt();
        return;
      }
      mediaStream = stream;

      let ctx = new AudioContext();
      localCtx = ctx;
      audioCtx = ctx;
      if (typeof ctx.resume === 'function') {
        try {
          await withTimeout(ctx.resume(), AUDIO_CTX_RESUME_TIMEOUT_MS, 'AudioContext.resume');
        } catch {
          // Continue to capture fallback if initial resume times out or rejects.
        }
        if (epoch !== captureEpoch) {
          cleanupLocalAttempt();
          return;
        }
      }

      localSourceNode = ctx.createMediaStreamSource(stream);
      sourceNode = localSourceNode;
      pcmChunks = [];
      pcmSampleCount = 0;

      let sampleRate = ctx.sampleRate || DICTATION_SAMPLE_RATE;
      let attachedWorklet = false;
      if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
          localBlobUrl = URL.createObjectURL(blob);
          workletBlobUrl = localBlobUrl;
          await withTimeout(
            ctx.audioWorklet.addModule(localBlobUrl),
            WORKLET_ADD_MODULE_TIMEOUT_MS,
            'AudioWorklet.addModule',
          );
          if (epoch !== captureEpoch) {
            cleanupLocalAttempt();
            return;
          }
          workletNode = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME);
          workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
            if (event.data instanceof Float32Array) {
              ingestAudioFrame(event.data, sampleRate, epoch);
            }
          };
          silentGain = ctx.createGain();
          silentGain.gain.value = 0;
          localSourceNode.connect(workletNode);
          workletNode.connect(silentGain);
          silentGain.connect(ctx.destination);
          setCaptureEngine('worklet');
          attachedWorklet = true;
        } catch {
          // Close potentially wedged worklet context, revoke blob URL, and fall back to ScriptProcessorNode
          // only if this capture epoch is still active.
          if (localBlobUrl && workletBlobUrl === localBlobUrl) {
            URL.revokeObjectURL(localBlobUrl);
            workletBlobUrl = undefined;
          }
          localBlobUrl = undefined;
          try {
            localSourceNode?.disconnect();
          } catch {
            // Best-effort disconnect before recreating fallback context.
          }
          if (sourceNode === localSourceNode) sourceNode = undefined;
          localSourceNode = undefined;
          closeAudioContextSafely(ctx);
          if (audioCtx === ctx) audioCtx = undefined;
          localCtx = undefined;
          if (epoch !== captureEpoch) {
            cleanupLocalAttempt();
            return;
          }
          ctx = new AudioContext();
          localCtx = ctx;
          audioCtx = ctx;
          if (typeof ctx.resume === 'function') {
            try {
              await withTimeout(ctx.resume(), AUDIO_CTX_RESUME_TIMEOUT_MS, 'AudioContext.resume');
            } catch {
              // Proceed with fallback ScriptProcessorNode attachment.
            }
            if (epoch !== captureEpoch) {
              cleanupLocalAttempt();
              return;
            }
          }
          localSourceNode = ctx.createMediaStreamSource(stream);
          sourceNode = localSourceNode;
          sampleRate = ctx.sampleRate || DICTATION_SAMPLE_RATE;
        }
      }

      if (epoch !== captureEpoch) {
        cleanupLocalAttempt();
        return;
      }

      if (!attachedWorklet) {
        scriptNode = ctx.createScriptProcessor(4096, 1, 1);
        scriptNode.onaudioprocess = (event) => {
          ingestAudioFrame(event.inputBuffer.getChannelData(0), sampleRate, epoch);
        };
        localSourceNode.connect(scriptNode);
        scriptNode.connect(ctx.destination);
        setCaptureEngine('script-processor');
      }

      startedAt = Date.now();
      setElapsedSec(0);
      setRecording(true);
      timer = setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000);
        setElapsedSec(sec);
        if (sec >= MAX_DICTATION_SECONDS) {
          void stopAndTranscribe();
        }
      }, 250);
    } catch {
      if (epoch !== captureEpoch) {
        cleanupLocalAttempt();
        return;
      }
      stopCaptureHandles();
      setErrorCode('DICTATION_MIC_DENIED');
    } finally {
      if (epoch === captureEpoch) {
        starting = false;
      }
    }
  }

  async function stopAndTranscribe() {
    if (!recording() && !starting) return;
    const epoch = ++captureEpoch;
    starting = false;
    const captured = pcmChunks;
    pcmChunks = [];
    pcmSampleCount = 0;
    stopCaptureHandles();
    if (!captured.length) return;
    const base64 = pcm16ChunksToBase64(captured);
    await submitPcmBase64(base64, epoch);
  }

  function cancel() {
    captureEpoch += 1;
    starting = false;
    pcmChunks = [];
    pcmSampleCount = 0;
    stopReplay();
    stopCaptureHandles();
    setTranscribing(false);
    setErrorCode(undefined);
  }

  async function retryLast(overrideMode?: DictationMode) {
    if (!failedMeta()?.available || transcribing()) return;
    const epoch = ++captureEpoch;
    stopReplay();
    setTranscribing(true);
    setErrorCode(undefined);
    try {
      const res = await invoke<DictationTranscribeResult>(
        'dictation.retryLastFailed',
        overrideMode ? { mode: overrideMode } : {},
      );
      if (epoch !== captureEpoch) return;
      setFailedMeta(null);
      if (res.text.trim()) {
        options.onTranscript(res.text.trim());
      } else {
        setErrorCode('DICTATION_EMPTY');
      }
    } catch (err) {
      if (epoch !== captureEpoch) return;
      setErrorCode(err instanceof Error ? err.message : 'DICTATION_FAILED');
      await refreshFailedMeta(epoch);
    } finally {
      if (epoch === captureEpoch) {
        setTranscribing(false);
      }
    }
  }

  async function toggleReplay() {
    if (replaying()) {
      stopReplay();
      return;
    }
    if (disposed || starting || !failedMeta()?.available || transcribing() || recording()) return;
    const epoch = captureEpoch;
    const seq = ++replaySeq;
    stopSpeechTts();
    try {
      const wav = await invoke<DictationFailedAudioWavResult>('dictation.getLastFailedAudioWav');
      if (
        disposed ||
        epoch !== captureEpoch ||
        seq !== replaySeq ||
        starting ||
        recording() ||
        transcribing() ||
        !failedMeta()?.available
      ) {
        return;
      }
      const bytes = base64ToUint8Array(wav.wavBase64);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: 'audio/wav' });
      const url = URL.createObjectURL(blob);
      teardownReplayHandles();
      replayBlobUrl = url;
      const audio = new Audio(url);
      replayAudio = audio;
      audio.onended = () => {
        stopReplay();
      };
      audio.onerror = () => {
        stopReplay();
      };
      setReplaying(true);
      await audio.play();
      if (disposed || epoch !== captureEpoch || seq !== replaySeq || starting || recording() || transcribing()) {
        stopReplay();
      }
    } catch {
      if (seq === replaySeq) {
        stopReplay();
      }
    }
  }

  function dismissRetry() {
    stopReplay();
    setFailedMeta(null);
    setErrorCode(undefined);
    void invoke('dictation.clearLastFailed').catch(() => {
      // Best-effort clear on host.
    });
  }

  function toggle() {
    if (recording() || starting) void stopAndTranscribe();
    else void start();
  }

  return {
    recording,
    transcribing,
    level,
    elapsedSec,
    errorCode,
    captureEngine,
    failedMeta,
    replaying,
    hasRetry: () => Boolean(failedMeta()?.available),
    start,
    stopAndTranscribe,
    cancel,
    retryLast,
    toggleReplay,
    stopReplay,
    dismissRetry,
    toggle,
  };
}
