import { createSignal, onCleanup } from 'solid-js';
import {
  DICTATION_SAMPLE_RATE,
  downsampleFloat32ToPcm16,
  MAX_DICTATION_SECONDS,
  type DictationTranscribeResult,
} from '../../../shared/dictation';
import { invoke } from '../../app/host';
import { stopSpeechTts } from './useSpeechTts';

const WORKLET_PROCESSOR_NAME = 'tidehand-pcm-capture';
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

function pcm16ChunksToBase64(chunks: Int16Array[]): string {
  const totalSamples = chunks.reduce((acc, c) => acc + c.length, 0);
  const merged = new Int16Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(binary);
}

/**
 * Web Audio 16kHz mono PCM capture hook for BotComposer dictation.
 * Prefers `AudioWorkletNode` (off-main-thread capture via inline Blob processor)
 * with graceful fallback to `ScriptProcessorNode`, computes live RMS amplitude,
 * retains failed audio in memory for one-click retry, and supports Option+Space toggling.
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
  const [retryBuffer, setRetryBuffer] = createSignal<string>();
  const [captureEngine, setCaptureEngine] = createSignal<'worklet' | 'script-processor'>('worklet');

  let mediaStream: MediaStream | undefined;
  let audioCtx: AudioContext | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let scriptNode: ScriptProcessorNode | undefined;
  let silentGain: GainNode | undefined;
  let sourceNode: MediaStreamAudioSourceNode | undefined;
  let workletBlobUrl: string | undefined;
  let pcmChunks: Int16Array[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let startedAt = 0;

  function ingestAudioFrame(input: Float32Array, sampleRate: number) {
    let sumSq = 0;
    for (let i = 0; i < input.length; i++) sumSq += input[i]! * input[i]!;
    const rms = Math.sqrt(sumSq / Math.max(1, input.length));
    setLevel(Math.min(1, rms * 5.5));
    const downsampled = downsampleFloat32ToPcm16(input, sampleRate, DICTATION_SAMPLE_RATE);
    if (downsampled.length) pcmChunks.push(downsampled);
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
    try {
      void audioCtx?.close();
    } catch {
      /* ignore */
    }
    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = undefined;
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) track.stop();
    }
    workletNode = undefined;
    scriptNode = undefined;
    silentGain = undefined;
    sourceNode = undefined;
    audioCtx = undefined;
    mediaStream = undefined;
    setLevel(0);
    setRecording(false);
  }

  onCleanup(() => stopCaptureHandles());

  async function submitPcmBase64(pcm16Base64: string) {
    setTranscribing(true);
    setErrorCode(undefined);
    try {
      const res = await invoke<DictationTranscribeResult>('dictation.transcribe', {
        pcm16Base64,
        sampleRate: DICTATION_SAMPLE_RATE,
      });
      setRetryBuffer(undefined);
      if (res.text.trim()) {
        options.onTranscript(res.text.trim());
      } else {
        setErrorCode('DICTATION_EMPTY');
      }
    } catch (err) {
      setRetryBuffer(pcm16Base64);
      setErrorCode(err instanceof Error ? err.message : 'DICTATION_FAILED');
    } finally {
      setTranscribing(false);
    }
  }

  async function start() {
    if (options.disabled() || recording() || transcribing()) return;
    stopSpeechTts();
    setErrorCode(undefined);
    try {
      const perm = await invoke<{ micPermission: string }>('dictation.requestMicPermission').catch(() => ({
        micPermission: 'unsupported',
      }));
      if (perm.micPermission === 'denied') {
        setErrorCode('DICTATION_MIC_DENIED');
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setErrorCode('DICTATION_MIC_UNAVAILABLE');
        return;
      }
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      audioCtx = new AudioContext();
      sourceNode = audioCtx.createMediaStreamSource(mediaStream);
      pcmChunks = [];
      startedAt = Date.now();
      setElapsedSec(0);
      setRecording(true);

      const sampleRate = audioCtx.sampleRate || DICTATION_SAMPLE_RATE;
      let attachedWorklet = false;
      if (audioCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
          workletBlobUrl = URL.createObjectURL(blob);
          await audioCtx.audioWorklet.addModule(workletBlobUrl);
          workletNode = new AudioWorkletNode(audioCtx, WORKLET_PROCESSOR_NAME);
          workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
            if (event.data instanceof Float32Array) {
              ingestAudioFrame(event.data, sampleRate);
            }
          };
          silentGain = audioCtx.createGain();
          silentGain.gain.value = 0;
          sourceNode.connect(workletNode);
          workletNode.connect(silentGain);
          silentGain.connect(audioCtx.destination);
          setCaptureEngine('worklet');
          attachedWorklet = true;
        } catch {
          // Fall back to ScriptProcessorNode below if CSP/environment blocks AudioWorklet.
          if (workletBlobUrl) {
            URL.revokeObjectURL(workletBlobUrl);
            workletBlobUrl = undefined;
          }
        }
      }

      if (!attachedWorklet) {
        scriptNode = audioCtx.createScriptProcessor(4096, 1, 1);
        scriptNode.onaudioprocess = (event) => {
          ingestAudioFrame(event.inputBuffer.getChannelData(0), sampleRate);
        };
        sourceNode.connect(scriptNode);
        scriptNode.connect(audioCtx.destination);
        setCaptureEngine('script-processor');
      }

      timer = setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000);
        setElapsedSec(sec);
        if (sec >= MAX_DICTATION_SECONDS) {
          void stopAndTranscribe();
        }
      }, 250);
    } catch {
      stopCaptureHandles();
      setErrorCode('DICTATION_MIC_DENIED');
    }
  }

  async function stopAndTranscribe() {
    if (!recording()) return;
    const captured = pcmChunks;
    pcmChunks = [];
    stopCaptureHandles();
    if (!captured.length) return;
    const base64 = pcm16ChunksToBase64(captured);
    await submitPcmBase64(base64);
  }

  function cancel() {
    pcmChunks = [];
    stopCaptureHandles();
    setErrorCode(undefined);
  }

  async function retryLast() {
    const cached = retryBuffer();
    if (!cached || transcribing()) return;
    await submitPcmBase64(cached);
  }

  function dismissRetry() {
    setRetryBuffer(undefined);
    setErrorCode(undefined);
  }

  function toggle() {
    if (recording()) void stopAndTranscribe();
    else void start();
  }

  return {
    recording,
    transcribing,
    level,
    elapsedSec,
    errorCode,
    captureEngine,
    hasRetry: () => Boolean(retryBuffer()),
    start,
    stopAndTranscribe,
    cancel,
    retryLast,
    dismissRetry,
    toggle,
  };
}
