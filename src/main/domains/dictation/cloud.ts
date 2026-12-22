import { HostError } from '../../../shared/host';
import type { DictationLanguage } from '../../../shared/dictation';

export type CloudTranscribeInput = {
  wavBytes: Uint8Array;
  baseUrl: string;
  apiKey?: string;
  model: string;
  language: DictationLanguage;
  hotwords?: string[];
  signal?: AbortSignal;
  /** Skip attempting `verbose_json` and call `response_format = 'json'` directly. */
  skipVerboseJson?: boolean;
};

export interface CloudTranscriptSegment {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface CloudSegmentedTranscribeResult {
  text: string;
  segments?: CloudTranscriptSegment[];
  usedVerboseJson: boolean;
}

/**
 * Known OpenAI transcription models that only accept `json`/`text` and reject `verbose_json` with HTTP 400.
 */
export function modelKnownNoVerboseJson(model: string): boolean {
  return /(?:^|\/)gpt-4o(?:-[a-z0-9.]+)?-transcribe(?:-diarize)?$/i.test(model.trim());
}

function isVerboseJsonUnsupportedError(status: number, snippet: string): boolean {
  if (status !== 400) return false;
  const lower = snippet.toLowerCase();
  return (
    lower.includes('response_format') ||
    lower.includes('verbose_json') ||
    lower.includes('timestamp_granularities') ||
    lower.includes('not supported') ||
    lower.includes('unsupported')
  );
}

/**
 * Normalizes a user- or provider-configured base URL to an OpenAI-compatible
 * `/audio/transcriptions` endpoint while rejecting non-HTTPS remote URLs.
 */
export function resolveTranscriptionEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HostError('DICTATION_INVALID_ENDPOINT');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new HostError('DICTATION_INSECURE_ENDPOINT');
  }
  if (parsed.username || parsed.password) {
    throw new HostError('DICTATION_INVALID_ENDPOINT');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (/\/audio\/transcriptions$/i.test(path)) return parsed.href;
  if (/\/v\d+$/i.test(path) || /\/openai\/v\d+$/i.test(path)) {
    parsed.pathname = `${path}/audio/transcriptions`;
    return parsed.href;
  }
  parsed.pathname = `${path}/v1/audio/transcriptions`;
  return parsed.href;
}

/**
 * Transcribes 16kHz mono WAV audio against any OpenAI-compatible `/v1/audio/transcriptions`
 * endpoint (OpenAI, Groq Whisper, Deepgram OpenAI bridge, local FunASR/Whisper server).
 */
export async function transcribeCloudOpenAi(input: CloudTranscribeInput): Promise<{ text: string }> {
  const endpoint = resolveTranscriptionEndpoint(input.baseUrl);
  const form = new FormData();
  const audioCopy = new Uint8Array(input.wavBytes.byteLength);
  audioCopy.set(input.wavBytes);
  form.append('file', new Blob([audioCopy], { type: 'audio/wav' }), 'dictation.wav');
  form.append('model', input.model.trim() || 'gpt-4o-mini-transcribe');
  form.append('response_format', 'json');
  if (input.language !== 'auto') {
    form.append('language', input.language);
  }
  if (input.hotwords && input.hotwords.length > 0) {
    form.append('prompt', input.hotwords.slice(0, 64).join(', '));
  }

  const headers: Record<string, string> = {};
  if (input.apiKey?.trim()) {
    headers.Authorization = `Bearer ${input.apiKey.trim()}`;
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: input.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw new HostError('DICTATION_ABORTED');
    throw new HostError('DICTATION_NETWORK_FAILED');
  }

  if (response.status === 401 || response.status === 403) {
    throw new HostError('DICTATION_AUTH_FAILED', { status: response.status });
  }
  if (response.status === 429) {
    throw new HostError('DICTATION_RATE_LIMITED', { status: response.status });
  }
  if (!response.ok) {
    const snippet = (await response.text().catch(() => '')).slice(0, 240);
    throw new HostError('DICTATION_CLOUD_FAILED', { status: response.status, detail: snippet });
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const payload = (await response.json()) as { text?: unknown };
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    return { text };
  }
  const plain = (await response.text()).trim();
  return { text: plain };
}

/**
 * Transcribes 16kHz mono WAV audio requesting `verbose_json` segment timestamps when supported
 * by the model/provider, and transparently falls back to `response_format = 'json'` on
 * `gpt-4o*-transcribe` models or HTTP 400 `response_format` rejections.
 */
export async function transcribeCloudOpenAiSegments(
  input: CloudTranscribeInput,
  options?: { fetchImpl?: typeof fetch },
): Promise<CloudSegmentedTranscribeResult> {
  const model = input.model.trim() || 'gpt-4o-mini-transcribe';
  const fetchFn = options?.fetchImpl ?? fetch;

  const callJsonFallback = async (): Promise<CloudSegmentedTranscribeResult> => {
    if (!options?.fetchImpl) {
      const res = await transcribeCloudOpenAi(input);
      return { text: res.text, usedVerboseJson: false };
    }
    const endpoint = resolveTranscriptionEndpoint(input.baseUrl);
    const form = new FormData();
    const audioCopy = new Uint8Array(input.wavBytes.byteLength);
    audioCopy.set(input.wavBytes);
    form.append('file', new Blob([audioCopy], { type: 'audio/wav' }), 'dictation.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    if (input.language !== 'auto') form.append('language', input.language);
    if (input.hotwords && input.hotwords.length > 0) form.append('prompt', input.hotwords.slice(0, 64).join(', '));
    const headers: Record<string, string> = {};
    if (input.apiKey?.trim()) headers.Authorization = `Bearer ${input.apiKey.trim()}`;
    let res: Response;
    try {
      res = await fetchFn(endpoint, { method: 'POST', headers, body: form, signal: input.signal });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw new HostError('DICTATION_ABORTED');
      throw new HostError('DICTATION_NETWORK_FAILED');
    }
    if (res.status === 401 || res.status === 403) throw new HostError('DICTATION_AUTH_FAILED', { status: res.status });
    if (res.status === 429) throw new HostError('DICTATION_RATE_LIMITED', { status: res.status });
    if (!res.ok) {
      const snippet = (await res.text().catch(() => '')).slice(0, 240);
      throw new HostError('DICTATION_CLOUD_FAILED', { status: res.status, detail: snippet });
    }
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('application/json')) {
      const payload = (await res.json()) as { text?: unknown };
      return { text: typeof payload.text === 'string' ? payload.text.trim() : '', usedVerboseJson: false };
    }
    return { text: (await res.text()).trim(), usedVerboseJson: false };
  };

  if (input.skipVerboseJson || modelKnownNoVerboseJson(model)) {
    return callJsonFallback();
  }

  const endpoint = resolveTranscriptionEndpoint(input.baseUrl);
  const form = new FormData();
  const audioCopy = new Uint8Array(input.wavBytes.byteLength);
  audioCopy.set(input.wavBytes);
  form.append('file', new Blob([audioCopy], { type: 'audio/wav' }), 'dictation.wav');
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  if (input.language !== 'auto') form.append('language', input.language);
  if (input.hotwords && input.hotwords.length > 0) form.append('prompt', input.hotwords.slice(0, 64).join(', '));

  const headers: Record<string, string> = {};
  if (input.apiKey?.trim()) headers.Authorization = `Bearer ${input.apiKey.trim()}`;

  let response: Response;
  try {
    response = await fetchFn(endpoint, { method: 'POST', headers, body: form, signal: input.signal });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw new HostError('DICTATION_ABORTED');
    throw new HostError('DICTATION_NETWORK_FAILED');
  }

  if (response.status === 401 || response.status === 403) {
    throw new HostError('DICTATION_AUTH_FAILED', { status: response.status });
  }
  if (response.status === 429) {
    throw new HostError('DICTATION_RATE_LIMITED', { status: response.status });
  }
  if (!response.ok) {
    const snippet = (await response.text().catch(() => '')).slice(0, 240);
    if (isVerboseJsonUnsupportedError(response.status, snippet)) {
      return callJsonFallback();
    }
    throw new HostError('DICTATION_CLOUD_FAILED', { status: response.status, detail: snippet });
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const payload = (await response.json()) as {
      text?: unknown;
      segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }>;
    };
    const fullText = typeof payload.text === 'string' ? payload.text.trim() : '';
    const rawSegments = Array.isArray(payload.segments) ? payload.segments : [];
    const parsedSegments: CloudTranscriptSegment[] = [];
    for (const seg of rawSegments) {
      if (!seg || typeof seg.text !== 'string') continue;
      const segText = seg.text.trim();
      if (!segText) continue;
      const start = typeof seg.start === 'number' && Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0;
      const end = typeof seg.end === 'number' && Number.isFinite(seg.end) ? Math.max(start, seg.end) : start;
      parsedSegments.push({ startSeconds: start, endSeconds: end, text: segText });
    }
    return {
      text:
        fullText ||
        parsedSegments
          .map((s) => s.text)
          .join(' ')
          .trim(),
      ...(parsedSegments.length > 0 ? { segments: parsedSegments } : {}),
      usedVerboseJson: true,
    };
  }
  const plain = (await response.text()).trim();
  return { text: plain, usedVerboseJson: false };
}
