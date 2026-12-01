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
};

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
