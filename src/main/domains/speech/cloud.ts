import { HostError } from '../../../shared/host';
import { clampSpeechSpeed, SPEECH_MAX_RESPONSE_BYTES, type SpeechAudioFormat } from '../../../shared/speech';
import { getRegisteredRuntimeFetch } from '../../platform/runtime-fetch';

const SPEECH_TIMEOUT_MS = 45_000;
const ERROR_BODY_LIMIT = 16 * 1024;
const ERROR_SNIPPET_MAX = 240;
const CLOUD_PCM_SAMPLE_RATE = 24_000;

const ELEVENLABS_UNLISTED_LANGUAGES = new Set(['et', 'lt', 'lv', 'sl']);
const ELEVENLABS_NO_LANGUAGE_CODE_MODELS = new Set(['eleven_multilingual_v2']);

export type SpeechFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type CloudSpeechOutput = {
  audioBytes: Uint8Array;
  format: SpeechAudioFormat;
  sampleRate: number;
  channels: number;
};

export type OpenAiCloudSpeechInput = {
  text: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  voice: string;
  speed?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetcher?: SpeechFetcher;
};

export type ElevenLabsCloudSpeechInput = {
  text: string;
  apiKey: string;
  modelId: string;
  voiceId: string;
  language?: string;
  speed?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetcher?: SpeechFetcher;
};

/**
 * Redacts any occurrence of the secret API key from provider error snippets before surfacing.
 */
export function redactSpeechSecret(text: string, secret?: string): string {
  const cleaned = secret && secret.trim() ? text.replaceAll(secret.trim(), '[REDACTED]') : text;
  return cleaned.trim().slice(0, ERROR_SNIPPET_MAX);
}

/**
 * Normalizes a user- or provider-configured base URL to an OpenAI-compatible `/v1/audio/speech` endpoint
 * while enforcing HTTPS for remote hosts (allowing plain HTTP strictly on loopback addresses).
 */
export function resolveSpeechEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HostError('TTS_INVALID_ENDPOINT');
  }
  const loopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new HostError('TTS_INSECURE_ENDPOINT');
  }
  if (parsed.username || parsed.password) {
    throw new HostError('TTS_INVALID_ENDPOINT');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (/\/audio\/speech$/i.test(path)) return parsed.href;
  if (/\/v\d+$/i.test(path) || /\/openai\/v\d+$/i.test(path)) {
    parsed.pathname = `${path}/audio/speech`;
    return parsed.href;
  }
  parsed.pathname = `${path}/v1/audio/speech`;
  return parsed.href;
}

async function readLimitedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel when request signal is already aborted.
    });
    throw signal.reason ?? new Error('tts-aborted');
  }

  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel on oversized content-length header.
    });
    throw new HostError('TTS_RESPONSE_TOO_LARGE', { maxBytes });
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (signal?.aborted) {
      throw signal.reason ?? new Error('tts-aborted');
    }
    if (ab.byteLength > maxBytes) {
      throw new HostError('TTS_RESPONSE_TOO_LARGE', { maxBytes });
    }
    return new Uint8Array(ab);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel(signal?.reason ?? new Error('tts-aborted')).catch(() => {
      // Best-effort cancel when abort or timeout fires mid-stream.
    });
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error('tts-aborted');
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason ?? new Error('tts-aborted');
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort cancel when streamed body exceeds maxBytes.
        });
        throw new HostError('TTS_RESPONSE_TOO_LARGE', { maxBytes });
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function createTimedSignal(
  parent?: AbortSignal,
  timeoutMs = SPEECH_TIMEOUT_MS,
): {
  signal: AbortSignal;
  wasTimedOut: () => boolean;
  dispose: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('tts-timeout'));
  }, timeoutMs);
  timer.unref?.();

  const onParentAbort = () => controller.abort(parent?.reason ?? new Error('tts-aborted'));
  if (parent?.aborted) {
    onParentAbort();
  } else {
    parent?.addEventListener('abort', onParentAbort, { once: true });
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

function parseProviderErrorStatusAndMessage(rawText: string): { statusCode?: string; message: string } {
  try {
    const parsed = JSON.parse(rawText) as {
      detail?: string | { status?: string; message?: string };
      error?: string | { code?: string; type?: string; message?: string };
    };
    if (parsed.detail) {
      if (typeof parsed.detail === 'string') return { message: parsed.detail };
      return {
        statusCode: typeof parsed.detail.status === 'string' ? parsed.detail.status : undefined,
        message: typeof parsed.detail.message === 'string' ? parsed.detail.message : rawText,
      };
    }
    if (parsed.error) {
      if (typeof parsed.error === 'string') return { message: parsed.error };
      return {
        statusCode:
          typeof parsed.error.code === 'string'
            ? parsed.error.code
            : typeof parsed.error.type === 'string'
              ? parsed.error.type
              : undefined,
        message: typeof parsed.error.message === 'string' ? parsed.error.message : rawText,
      };
    }
  } catch {
    // Fall back to plain text error snippet.
  }
  return { message: rawText };
}

async function mapCloudError(response: Response, apiKey?: string, signal?: AbortSignal): Promise<HostError> {
  const rawBytes = await readLimitedResponseBytes(response, ERROR_BODY_LIMIT, signal).catch((err) => {
    if (signal?.aborted) throw err;
    return new Uint8Array(0);
  });
  const rawText = new TextDecoder().decode(rawBytes);
  const { statusCode, message } = parseProviderErrorStatusAndMessage(rawText);
  const redacted = redactSpeechSecret(message, apiKey);

  if (statusCode === 'quota_exceeded' || statusCode === 'insufficient_quota') {
    return new HostError('TTS_QUOTA_EXCEEDED', { status: response.status, ...(redacted ? { detail: redacted } : {}) });
  }
  if (response.status === 401 || response.status === 403) {
    return new HostError('TTS_AUTH_FAILED', { status: response.status });
  }
  if (response.status === 429) {
    return new HostError('TTS_RATE_LIMITED', { status: response.status });
  }
  return new HostError('TTS_CLOUD_FAILED', {
    status: response.status,
    ...(redacted ? { detail: redacted } : {}),
  });
}

function shouldFallbackFromPcmToMp3(status: number, rawDetail: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const lower = rawDetail.toLowerCase();
  return lower.includes('pcm') || lower.includes('response_format') || lower.includes('format');
}

/**
 * Synthesizes speech via any OpenAI-compatible `/v1/audio/speech` endpoint.
 * Requests raw 24 kHz 16-bit PCM first for lowest decode latency and automatically falls back
 * to MP3 if a third-party proxy rejects `response_format: "pcm"`.
 */
export async function synthesizeCloudOpenAi(input: OpenAiCloudSpeechInput): Promise<CloudSpeechOutput> {
  const endpoint = resolveSpeechEndpoint(input.baseUrl);
  const fetcher: SpeechFetcher = input.fetcher ?? ((url, init) => (getRegisteredRuntimeFetch() ?? fetch)(url, init));
  const model = input.model.trim() || 'gpt-4o-mini-tts';
  const voice = input.voice.trim() || 'alloy';
  const speed = clampSpeechSpeed(input.speed ?? 1.0);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: '*/*',
  };
  if (input.apiKey?.trim()) {
    headers.Authorization = `Bearer ${input.apiKey.trim()}`;
  }

  const timed = createTimedSignal(input.signal, input.timeoutMs ?? SPEECH_TIMEOUT_MS);
  try {
    const requestFormat = (format: 'pcm' | 'mp3'): Promise<Response> =>
      fetcher(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          input: input.text,
          voice,
          response_format: format,
          speed,
        }),
        redirect: 'error',
        signal: timed.signal,
      });

    let chosenFormat: 'pcm' | 'mp3' = 'pcm';
    let response = await requestFormat('pcm');

    if (!response.ok) {
      const rawBytes = await readLimitedResponseBytes(response, ERROR_BODY_LIMIT, timed.signal).catch((err) => {
        if (timed.signal.aborted) throw err;
        return new Uint8Array(0);
      });
      const rawText = new TextDecoder().decode(rawBytes);
      if (shouldFallbackFromPcmToMp3(response.status, rawText)) {
        chosenFormat = 'mp3';
        response = await requestFormat('mp3');
        if (!response.ok) {
          throw await mapCloudError(response, input.apiKey, timed.signal);
        }
      } else {
        const { statusCode, message } = parseProviderErrorStatusAndMessage(rawText);
        const redacted = redactSpeechSecret(message, input.apiKey);
        if (statusCode === 'quota_exceeded' || statusCode === 'insufficient_quota') {
          throw new HostError('TTS_QUOTA_EXCEEDED', {
            status: response.status,
            ...(redacted ? { detail: redacted } : {}),
          });
        }
        if (response.status === 401 || response.status === 403) {
          throw new HostError('TTS_AUTH_FAILED', { status: response.status });
        }
        if (response.status === 429) {
          throw new HostError('TTS_RATE_LIMITED', { status: response.status });
        }
        throw new HostError('TTS_CLOUD_FAILED', {
          status: response.status,
          ...(redacted ? { detail: redacted } : {}),
        });
      }
    }

    const body = await readLimitedResponseBytes(response, SPEECH_MAX_RESPONSE_BYTES, timed.signal);
    if (body.byteLength < 2) {
      throw new HostError('TTS_CLOUD_FAILED', { detail: 'empty-audio-response' });
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const actualFormat: SpeechAudioFormat =
      contentType.includes('mpeg') || contentType.includes('mp3')
        ? 'mp3'
        : contentType.includes('wav')
          ? 'wav'
          : chosenFormat;

    const audioBytes =
      actualFormat === 'pcm' ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength & ~1) : body;

    return {
      audioBytes,
      format: actualFormat,
      sampleRate: CLOUD_PCM_SAMPLE_RATE,
      channels: 1,
    };
  } catch (err) {
    if (input.signal?.aborted) throw new HostError('TTS_ABORTED');
    if (timed.wasTimedOut()) throw new HostError('TTS_TIMEOUT');
    if (err instanceof HostError) throw err;
    throw new HostError('TTS_NETWORK_FAILED', {
      detail: redactSpeechSecret(err instanceof Error ? err.message : 'network-error', input.apiKey),
    });
  } finally {
    timed.dispose();
  }
}

/**
 * Normalizes a BCP-47 tag (e.g. `zh-CN`, `en-US`) to a two-letter ISO-639-1 code for ElevenLabs.
 */
function normalizeElevenLabsLanguageCode(language?: string): string | undefined {
  if (!language || !language.trim()) return undefined;
  const base = language.trim().toLowerCase().split(/[-_]/)[0];
  if (!base || base.length !== 2 || ELEVENLABS_UNLISTED_LANGUAGES.has(base)) return undefined;
  return base;
}

/**
 * Synthesizes speech via ElevenLabs BYOK `/v1/text-to-speech/:voiceId/stream?output_format=pcm_24000`.
 * Automatically omits `language_code` for `eleven_multilingual_v2` (which rejects that field).
 */
export async function synthesizeCloudElevenLabs(input: ElevenLabsCloudSpeechInput): Promise<CloudSpeechOutput> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new HostError('TTS_CLOUD_NOT_CONFIGURED');

  const voiceId = input.voiceId.trim();
  if (!voiceId || !/^[a-zA-Z0-9_-]{4,64}$/.test(voiceId)) {
    throw new HostError('INVALID_FIELD', { field: 'elevenlabsVoiceId' });
  }

  const modelId = input.modelId.trim() || 'eleven_multilingual_v2';
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm_${CLOUD_PCM_SAMPLE_RATE}`;
  const fetcher: SpeechFetcher =
    input.fetcher ?? ((target, init) => (getRegisteredRuntimeFetch() ?? fetch)(target, init));

  const langCode = ELEVENLABS_NO_LANGUAGE_CODE_MODELS.has(modelId)
    ? undefined
    : normalizeElevenLabsLanguageCode(input.language);

  const payload: Record<string, unknown> = {
    text: input.text,
    model_id: modelId,
  };
  if (langCode) {
    payload.language_code = langCode;
  }

  const timed = createTimedSignal(input.signal, input.timeoutMs ?? SPEECH_TIMEOUT_MS);
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: '*/*',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: timed.signal,
    });

    if (!response.ok) {
      throw await mapCloudError(response, apiKey, timed.signal);
    }

    const body = await readLimitedResponseBytes(response, SPEECH_MAX_RESPONSE_BYTES, timed.signal);
    if (body.byteLength < 2) {
      throw new HostError('TTS_CLOUD_FAILED', { detail: 'empty-audio-response' });
    }

    return {
      audioBytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength & ~1),
      format: 'pcm',
      sampleRate: CLOUD_PCM_SAMPLE_RATE,
      channels: 1,
    };
  } catch (err) {
    if (input.signal?.aborted) throw new HostError('TTS_ABORTED');
    if (timed.wasTimedOut()) throw new HostError('TTS_TIMEOUT');
    if (err instanceof HostError) throw err;
    throw new HostError('TTS_NETWORK_FAILED', {
      detail: redactSpeechSecret(err instanceof Error ? err.message : 'network-error', apiKey),
    });
  } finally {
    timed.dispose();
  }
}
