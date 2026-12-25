import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  HostError,
  type AttachmentMeta,
  type AttachmentOrigin,
  type Data,
  type Execution,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../diagnostics/redact';
import { parseImageDimensions } from '../models/image-generation';
import type { Connection } from '../models/types';
import { getRegisteredRuntimeFetch } from '../platform/runtime-fetch';
import { isSensitiveWorkspacePath, resolveRealOrParentStrict } from '../policy/sensitive-paths';
import { isWorkspaceSkillConfigPath } from '../policy/skill-paths';
import type { PrincipalAclPolicy } from '../remote/acl';
import {
  recordRunDeliverableAttachment,
  resolveAuthorizedFileForExport,
  RUN_ATTACHMENTS_STAGE_TABLE,
  type RunAttachmentsStageRecord,
} from './attach-file-tool';
import { id } from './common';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { validateImageBuffer } from './image-validation';
import type { DomainSecrets } from './mcp';
import { guardedFetch, readBodyLimited, type DnsLookupFn } from './net-guard';
import { within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
  resolveNonOwnerAclPolicy,
} from './trusted-policy';
import type { TurnChanges } from './turn-changes';
import { resolveExecutorWorkspace, type ReadGrantRow } from './workspace-tools';

export const IMAGE_GEN_PROVIDERS = ['auto', 'openai', 'gemini', 'xai'] as const;
export type ImageProviderPreference = (typeof IMAGE_GEN_PROVIDERS)[number];
export type ResolvedImageProvider = 'openai' | 'gemini' | 'xai';

export const IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

export const IMAGE_QUALITIES = ['low', 'medium', 'high'] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

export const MAX_IMAGE_DOWNLOAD_BYTES = 15 * 1024 * 1024;
const MAX_API_JSON_BYTES = 32 * 1024 * 1024;
const IMAGE_GEN_TIMEOUT_MS = 120_000;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_STAGED_DELIVERABLES_PER_RUN = 10;

const PROVIDER_DEFAULTS: Record<ResolvedImageProvider, { baseUrl: string; defaultModel: string }> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-image-1',
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash-image',
  },
  xai: {
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-imagine-image',
  },
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const KNOWN_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

export interface ImageProviderCredentials {
  provider: ResolvedImageProvider;
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  connectionId: string;
}

export interface GenerateImageDeps {
  store: Store;
  secrets?: DomainSecrets;
  resolveCredentials?: (preferredProvider?: ImageProviderPreference) => Promise<ImageProviderCredentials | undefined>;
  activeGrants?: readonly ReadGrantRow[];
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
  stageRunAttachment?: (
    run: Run,
    params: {
      name: string;
      mimeType?: string;
      bytes: Buffer;
      caption?: string;
      origin?: AttachmentOrigin;
    },
  ) => AttachmentMeta;
  approveWrite?: (relPath: string) => Promise<void>;
  turnChanges?: TurnChanges;
  onIntent?: () => void;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
}

export const generateImageSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(4000).describe('Detailed prompt for generating or editing an image.'),
  provider: z.enum(IMAGE_GEN_PROVIDERS).default('auto').describe('Image provider to use (default: auto).'),
  model: z.string().trim().max(120).optional().describe('Optional provider-specific image model override.'),
  aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).default('1:1').describe('Output aspect ratio (default: 1:1).'),
  quality: z.enum(IMAGE_QUALITIES).default('medium').describe('Output quality tier (default: medium).'),
  referenceImagePaths: z
    .array(z.string().trim().min(1).max(1000))
    .max(3)
    .optional()
    .describe('Up to 3 workspace or authorized image paths for image-to-image editing.'),
  saveToPath: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .optional()
    .describe('Optional workspace-relative path to save the generated image.'),
  caption: z.string().trim().max(500).optional().describe('Optional caption displayed with the attached image.'),
});

export const GENERATE_IMAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'generate_image',
  domain: 'presentation',
  description: 'Generate or edit an image using configured OpenAI, Gemini, or xAI API key.',
  guidance:
    'Generate or edit an image using the user’s configured OpenAI, Google Gemini, or xAI API key. Pass referenceImagePaths (max 3) for image editing and optional saveToPath to write inside the workspace.',
  searchAlias: 'generate image draw create picture illustration edit photo openai gemini xai',
  schema: generateImageSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

interface ReferenceImage {
  bytes: Buffer;
  mimeType: string;
  name: string;
}

interface RawGeneratedImage {
  bytes: Buffer;
  hintedMime?: string;
}

function asRecord(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function matchImageProvider(conn: Connection): ResolvedImageProvider | undefined {
  if (conn.authMode === 'oauth' || conn.presetId === 'chatgpt-siwc') return undefined;
  if (conn.presetId === 'openai-api') return 'openai';
  if (conn.presetId === 'google-gemini-api' || conn.protocol === 'google-generative-ai') return 'gemini';
  if (conn.presetId === 'xai-api') return 'xai';
  return undefined;
}

function compareConnections(a: Connection, b: Connection): number {
  const orderA =
    typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder) ? a.sortOrder : Number.POSITIVE_INFINITY;
  const orderB =
    typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder) ? b.sortOrder : Number.POSITIVE_INFINITY;
  if (orderA !== orderB) return orderA - orderB;
  const createdA = typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : 0;
  const createdB = typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : 0;
  if (createdA !== createdB) return createdA - createdB;
  return a.id.localeCompare(b.id);
}

function extractApiKey(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        return typeof rec.apiKey === 'string' && rec.apiKey.trim() ? rec.apiKey.trim() : undefined;
      }
    } catch {
      // Fall through to raw string key handling when stored secret is not JSON.
    }
  }
  return trimmed;
}

function normalizeBaseUrl(rawBaseUrl: string | undefined, fallback: string): string {
  const candidate = rawBaseUrl?.trim() || fallback;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return fallback;
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    return fallback;
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/u, '');
}

function normalizeGeminiNativeBaseUrl(baseUrl: string): string {
  return baseUrl
    .replace(/\/+$/u, '')
    .replace(/\/openai$/iu, '')
    .replace(/\/+$/u, '');
}

/**
 * Resolves the highest-priority enabled API-key model connection supporting
 * direct image generation (OpenAI, Google Gemini, or xAI).
 */
export async function resolveImageProviderCredentials(
  store: Store,
  secrets: DomainSecrets | undefined,
  preferredProvider?: ImageProviderPreference,
): Promise<ImageProviderCredentials | undefined> {
  if (!secrets) return undefined;
  const rows = store.list<Connection>(STORE_TABLES.model_connections);
  const candidates = rows
    .filter(
      (conn) =>
        conn.enabled !== false &&
        !conn.removed &&
        !conn.disconnected &&
        !conn.pendingLogin &&
        typeof conn.secretId === 'string' &&
        conn.secretId.length > 0,
    )
    .sort(compareConnections);

  for (const conn of candidates) {
    const provider = matchImageProvider(conn);
    if (!provider) continue;
    if (preferredProvider && preferredProvider !== 'auto' && provider !== preferredProvider) continue;
    try {
      const raw = await secrets.get(conn.secretId!);
      const apiKey = extractApiKey(raw);
      if (!apiKey) continue;
      const defaults = PROVIDER_DEFAULTS[provider];
      const normalizedBase = normalizeBaseUrl(conn.baseUrl, defaults.baseUrl);
      return {
        provider,
        apiKey,
        baseUrl: provider === 'gemini' ? normalizeGeminiNativeBaseUrl(normalizedBase) : normalizedBase,
        defaultModel: defaults.defaultModel,
        connectionId: conn.id,
      };
    } catch {
      // Skip unreadable secret slot and continue checking other configured connections.
    }
  }
  return undefined;
}

function mapOpenAiSize(aspectRatio: ImageAspectRatio): string {
  switch (aspectRatio) {
    case '16:9':
    case '4:3':
      return '1536x1024';
    case '9:16':
    case '3:4':
      return '1024x1536';
    default:
      return '1024x1024';
  }
}

function isGptImageModel(model: string): boolean {
  return /^gpt-image/i.test(model);
}

function toDataUri(ref: ReferenceImage): string {
  return `data:${ref.mimeType};base64,${ref.bytes.toString('base64')}`;
}

function decodeBase64ImagePayload(
  raw: string,
  provider: ResolvedImageProvider,
): { bytes: Buffer; hintedMime?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HostError('CORRUPT_IMAGE_DATA', { provider, reason: 'Provider returned empty base64 image data.' });
  }
  let hintedMime: string | undefined;
  let payload = trimmed;
  const dataUri = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (dataUri) {
    hintedMime = dataUri[1]!.toLowerCase();
    payload = dataUri[2]!.replace(/\s+/gu, '');
  } else {
    payload = trimmed.replace(/\s+/gu, '');
  }
  const maxEncodedChars = Math.ceil((MAX_IMAGE_DOWNLOAD_BYTES * 4) / 3) + 8;
  if (!payload || payload.length > maxEncodedChars || payload.length % 4 === 1) {
    throw new HostError('CORRUPT_IMAGE_DATA', { provider, reason: 'Provider returned invalid base64 image payload.' });
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(payload)) {
    throw new HostError('CORRUPT_IMAGE_DATA', { provider, reason: 'Provider returned malformed base64 characters.' });
  }
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length === 0) {
    throw new HostError('CORRUPT_IMAGE_DATA', { provider, reason: 'Decoded image payload is empty.' });
  }
  if (bytes.length > MAX_IMAGE_DOWNLOAD_BYTES) {
    throw new HostError('IMAGE_TOO_LARGE', { provider, maxBytes: MAX_IMAGE_DOWNLOAD_BYTES });
  }
  return { bytes, hintedMime };
}

function extractUpstreamErrorMessage(bodyText: string, apiKey?: string): string | undefined {
  const trimmed = bodyText.trim();
  if (!trimmed) return undefined;
  const extraSecrets = apiKey ? [apiKey] : [];
  let rawMessage = trimmed;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      const nested = asRecord(parsed.error);
      const msg = asString(nested.message) || asString(parsed.message) || asString(parsed.error);
      if (msg) rawMessage = msg;
    } catch {
      // Fall back to raw snippet when upstream error response is not valid JSON.
    }
  }
  const redacted = redactOutboundText(rawMessage.slice(0, 2000), extraSecrets).trim();
  return redacted ? redacted.slice(0, 400) : undefined;
}

async function performProviderFetch(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string | FormData;
  },
  provider: ResolvedImageProvider,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
  apiKey?: string,
): Promise<Data> {
  const transportFetch = fetchImpl ?? getRegisteredRuntimeFetch() ?? fetch;
  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS)]);
  let response: Response;
  try {
    response = await transportFetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'manual',
      credentials: 'omit',
      signal: combinedSignal,
    });
  } catch (error) {
    if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const rawMessage = error instanceof Error ? error.message : 'Network error';
    throw new HostError(isTimeout ? 'IMAGE_GENERATION_TIMEOUT' : 'IMAGE_GENERATION_NETWORK_ERROR', {
      provider,
      message: redactOutboundText(rawMessage, apiKey ? [apiKey] : []).slice(0, 200),
    });
  }

  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {
      // Best-effort cancellation of unused redirect response body.
    });
    throw new HostError('IMAGE_GENERATION_FAILED', {
      provider,
      status: response.status,
      reason: 'Unexpected redirect from image generation endpoint.',
    });
  }

  const { buffer, truncated } = await readBodyLimited(response.body, MAX_API_JSON_BYTES);
  const rawText = buffer.toString('utf8');
  const upstreamMessage = !response.ok ? extractUpstreamErrorMessage(rawText, apiKey) : undefined;

  if (response.status === 401 || response.status === 403) {
    throw new HostError('IMAGE_GENERATION_AUTH_FAILED', {
      provider,
      status: response.status,
      ...(upstreamMessage ? { message: upstreamMessage } : {}),
    });
  }
  if (response.status === 429) {
    throw new HostError('IMAGE_GENERATION_RATE_LIMITED', {
      provider,
      status: response.status,
      ...(upstreamMessage ? { message: upstreamMessage } : {}),
    });
  }
  if (!response.ok) {
    throw new HostError('IMAGE_GENERATION_FAILED', {
      provider,
      status: response.status,
      ...(upstreamMessage ? { message: upstreamMessage } : {}),
    });
  }
  if (truncated) {
    throw new HostError('IMAGE_TOO_LARGE', { provider, maxBytes: MAX_IMAGE_DOWNLOAD_BYTES });
  }

  try {
    return asRecord(JSON.parse(rawText));
  } catch {
    throw new HostError('IMAGE_GENERATION_FAILED', {
      provider,
      reason: 'Provider returned non-JSON response.',
    });
  }
}

async function downloadGeneratedImageUrl(
  rawUrl: string,
  provider: ResolvedImageProvider,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
  lookupImpl?: DnsLookupFn,
): Promise<RawGeneratedImage> {
  const { response } = await guardedFetch(rawUrl, {
    method: 'GET',
    headers: { Accept: 'image/*' },
    signal,
    timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxRedirects: 3,
    requireHttps: true,
    fetchImpl,
    lookupImpl,
  });

  if (!response.ok) {
    void response.body?.cancel().catch(() => {
      // Best-effort cancellation of failed download response body.
    });
    throw new HostError('IMAGE_DOWNLOAD_FAILED', {
      provider,
      status: response.status,
    });
  }

  const { buffer, truncated } = await readBodyLimited(response.body, MAX_IMAGE_DOWNLOAD_BYTES);
  if (truncated || buffer.length > MAX_IMAGE_DOWNLOAD_BYTES) {
    throw new HostError('IMAGE_TOO_LARGE', { provider, maxBytes: MAX_IMAGE_DOWNLOAD_BYTES });
  }
  if (buffer.length === 0) {
    throw new HostError('CORRUPT_IMAGE_DATA', { provider, reason: 'Downloaded image body was empty.' });
  }
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return {
    bytes: buffer,
    ...(contentType?.startsWith('image/') ? { hintedMime: contentType } : {}),
  };
}

async function extractOpenAiLikeImage(
  payload: Data,
  provider: ResolvedImageProvider,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
  lookupImpl?: DnsLookupFn,
): Promise<RawGeneratedImage> {
  const items = Array.isArray(payload.data) ? payload.data : [];
  const first = asRecord(items[0]);
  const b64 = asString(first.b64_json);
  if (b64) {
    return decodeBase64ImagePayload(b64, provider);
  }
  const imageUrl = asString(first.url);
  if (imageUrl) {
    return downloadGeneratedImageUrl(imageUrl, provider, signal, fetchImpl, lookupImpl);
  }
  throw new HostError('IMAGE_GENERATION_FAILED', {
    provider,
    reason: 'Provider response did not contain image data.',
  });
}

async function generateWithOpenAi(params: {
  creds: ImageProviderCredentials;
  model: string;
  prompt: string;
  aspectRatio: ImageAspectRatio;
  quality: ImageQuality;
  referenceImages: readonly ReferenceImage[];
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
}): Promise<RawGeneratedImage> {
  const { creds, model, prompt, aspectRatio, quality, referenceImages, signal, fetchImpl, lookupImpl } = params;
  const size = mapOpenAiSize(aspectRatio);
  const gptImage = isGptImageModel(model);

  if (referenceImages.length > 0) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('size', size);
    if (gptImage) {
      form.append('quality', quality);
    } else {
      form.append('response_format', 'b64_json');
    }
    for (const ref of referenceImages) {
      const blob = new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType });
      form.append('image[]', blob, ref.name);
    }
    const payload = await performProviderFetch(
      `${creds.baseUrl}/images/edits`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        body: form,
      },
      'openai',
      signal,
      fetchImpl,
      creds.apiKey,
    );
    return extractOpenAiLikeImage(payload, 'openai', signal, fetchImpl, lookupImpl);
  }

  const body: Data = {
    model,
    prompt,
    n: 1,
    size,
  };
  if (gptImage) {
    body.quality = quality;
  } else {
    body.quality = quality === 'high' ? 'hd' : 'standard';
    body.response_format = 'b64_json';
  }
  const payload = await performProviderFetch(
    `${creds.baseUrl}/images/generations`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${creds.apiKey}`,
      },
      body: JSON.stringify(body),
    },
    'openai',
    signal,
    fetchImpl,
    creds.apiKey,
  );
  return extractOpenAiLikeImage(payload, 'openai', signal, fetchImpl, lookupImpl);
}

async function generateWithGemini(params: {
  creds: ImageProviderCredentials;
  model: string;
  prompt: string;
  aspectRatio: ImageAspectRatio;
  referenceImages: readonly ReferenceImage[];
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<RawGeneratedImage> {
  const { creds, model, prompt, aspectRatio, referenceImages, signal, fetchImpl } = params;
  const parts: Data[] = [{ text: prompt }];
  for (const ref of referenceImages) {
    parts.push({
      inlineData: {
        mimeType: ref.mimeType,
        data: ref.bytes.toString('base64'),
      },
    });
  }

  const body: Data = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: {
        aspectRatio,
      },
    },
  };

  const geminiBaseUrl = normalizeGeminiNativeBaseUrl(creds.baseUrl);
  const payload = await performProviderFetch(
    `${geminiBaseUrl}/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': creds.apiKey,
      },
      body: JSON.stringify(body),
    },
    'gemini',
    signal,
    fetchImpl,
    creds.apiKey,
  );

  const promptFeedback = asRecord(payload.promptFeedback);
  const blockReason = asString(promptFeedback.blockReason);
  if (blockReason) {
    throw new HostError('IMAGE_GENERATION_BLOCKED', {
      provider: 'gemini',
      blockReason,
      message: `Image generation was blocked by provider policy (${blockReason}).`,
    });
  }

  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  let finishReason: string | undefined;
  for (const candidate of candidates) {
    const candRec = asRecord(candidate);
    if (!finishReason) {
      const reason = asString(candRec.finishReason);
      if (reason) finishReason = reason;
    }
    const content = asRecord(candRec.content);
    const responseParts = Array.isArray(content.parts) ? content.parts : [];
    for (const part of responseParts) {
      const partRec = asRecord(part);
      const inline = asRecord(partRec.inlineData ?? partRec.inline_data);
      const b64 = asString(inline.data);
      const mime = asString(inline.mimeType ?? inline.mime_type);
      if (b64 && (!mime || mime.toLowerCase().startsWith('image/'))) {
        const decoded = decodeBase64ImagePayload(b64, 'gemini');
        return {
          bytes: decoded.bytes,
          hintedMime: mime || decoded.hintedMime,
        };
      }
    }
  }

  throw new HostError('IMAGE_GENERATION_FAILED', {
    provider: 'gemini',
    ...(finishReason ? { finishReason } : {}),
    reason: 'Gemini response did not include an inline image part.',
  });
}

async function generateWithXai(params: {
  creds: ImageProviderCredentials;
  model: string;
  prompt: string;
  aspectRatio: ImageAspectRatio;
  referenceImages: readonly ReferenceImage[];
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
}): Promise<RawGeneratedImage> {
  const { creds, model, prompt, aspectRatio, referenceImages, signal, fetchImpl, lookupImpl } = params;
  const isEdit = referenceImages.length > 0;
  const endpoint = isEdit ? `${creds.baseUrl}/images/edits` : `${creds.baseUrl}/images/generations`;

  const body: Data = {
    model,
    prompt,
    aspect_ratio: aspectRatio,
    response_format: 'b64_json',
  };
  if (isEdit) {
    if (referenceImages.length === 1) {
      body.image = { url: toDataUri(referenceImages[0]!), type: 'image_url' };
    } else {
      body.images = referenceImages.map((ref) => ({ url: toDataUri(ref), type: 'image_url' }));
    }
  } else {
    body.n = 1;
  }

  const payload = await performProviderFetch(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${creds.apiKey}`,
      },
      body: JSON.stringify(body),
    },
    'xai',
    signal,
    fetchImpl,
    creds.apiKey,
  );
  return extractOpenAiLikeImage(payload, 'xai', signal, fetchImpl, lookupImpl);
}

interface ScopedWorkspaceTarget {
  realWs: string;
  candidate: string;
  relPath: string;
  policy: string;
  isEphemeralOutput: boolean;
  requiresSkillApproval: boolean;
}

function lstatOrNull(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

function resolveWorkspaceSaveTarget(
  deps: GenerateImageDeps,
  execution: Execution,
  rawPath: string,
  defaultExt?: string,
): ScopedWorkspaceTarget {
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(deps.store, execution.run, deps.principalPolicy, deps.dataRoot, runOutputDir);
  if (!ws.allowWorkspaceWrite) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: GENERATE_IMAGE_SPEC.name,
      reason: 'Workspace write is not permitted for this run.',
    });
  }
  if (!ws.workspacePath) {
    throw new HostError('WORKSPACE_NOT_BOUND', {
      currentState: { workspaceBound: false },
      requiredState: { workspaceBound: true },
      reason: 'No workspace directory is bound to save generated images.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "workspace" }) so the user can bind a workspace folder.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'workspace',
        reason: 'Bind a workspace directory in the inspector.',
      },
    });
  }

  const existingExt = extname(rawPath).toLowerCase();
  const finalRawPath = defaultExt && !KNOWN_IMAGE_EXTENSIONS.has(existingExt) ? `${rawPath}.${defaultExt}` : rawPath;
  const realWs = realpathSync(ws.workspacePath);
  const candidate = isAbsolute(finalRawPath) ? resolve(finalRawPath) : resolve(realWs, finalRawPath);
  if (!within(realWs, candidate)) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  // Resolve canonical path (including dangling symlinks) and enforce strict workspace containment.
  let canonicalCandidate: string;
  try {
    canonicalCandidate = resolveRealOrParentStrict(candidate);
  } catch {
    // Fail closed on symlink loops or unreadable link targets.
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }
  if (!within(realWs, canonicalCandidate)) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  // Reject any symbolic link directly at the destination path (including dangling symlinks).
  let candidateStat: ReturnType<typeof lstatSync> | null;
  try {
    candidateStat = lstatOrNull(candidate);
  } catch {
    // Fail closed if destination cannot be inspected safely.
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }
  if (candidateStat?.isSymbolicLink()) {
    const canonicalRel = relative(realWs, canonicalCandidate).replace(/\\/gu, '/');
    if (!canonicalRel || canonicalRel.startsWith('..')) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    if (isSensitiveWorkspacePath(canonicalRel) || isWorkspaceSkillConfigPath(canonicalRel)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    throw new HostError('RESOURCE_OUT_OF_SCOPE', {
      reason: 'Refusing to save generated image through a symbolic link.',
    });
  }

  // Walk parent directories using lstat + realpath to verify no ancestor escapes the workspace.
  let probe = dirname(candidate);
  while (true) {
    let probeStat: ReturnType<typeof lstatSync> | null;
    try {
      probeStat = lstatOrNull(probe);
    } catch {
      // Fail closed on unreadable ancestor path.
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    if (probeStat) {
      let realProbe: string;
      try {
        realProbe = realpathSync(probe);
      } catch {
        // Dangling symlink ancestor or broken directory chain.
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      if (!within(realWs, realProbe)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      const tail = relative(probe, candidate);
      const resolvedViaParent = tail ? resolve(realProbe, tail) : realProbe;
      if (!within(realWs, resolvedViaParent)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const relPath = relative(realWs, candidate).replace(/\\/gu, '/');
  const resolvedRelPath = relative(realWs, canonicalCandidate).replace(/\\/gu, '/');
  if (
    !relPath ||
    relPath.startsWith('..') ||
    !resolvedRelPath ||
    resolvedRelPath.startsWith('..') ||
    isSensitiveWorkspacePath(relPath) ||
    isSensitiveWorkspacePath(resolvedRelPath)
  ) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }

  const isNativeGroupChat = isNativeGroupChatRun(execution.run);
  const trustedOwnerBypass = isTrustedOwnerBypass(ws.policy, {
    isGroupChannel: isExternalGroupChannel(execution.run),
    nonOwnerRun: isNonOwnerRun(execution.run, deps.principalPolicy),
    isNativeGroupChat,
    privateOwnerGroup: isNativeGroupChat
      ? isPrivateOwnerNativeGroupChat(deps.store, execution.run, deps.principalPolicy)
      : false,
  });
  const requiresSkillApproval =
    (isWorkspaceSkillConfigPath(relPath) || isWorkspaceSkillConfigPath(resolvedRelPath)) && !trustedOwnerBypass;

  return {
    realWs,
    candidate,
    relPath,
    policy: ws.policy,
    isEphemeralOutput: Boolean(ws.isEphemeralOutput),
    requiresSkillApproval,
  };
}

/**
 * Generates or edits an image using a user-configured BYOK API key (OpenAI,
 * Google Gemini, or xAI), validates the resulting image buffer, stages it as
 * an inline deliverable attachment, and optionally writes it inside the workspace.
 */
export async function executeGenerateImage(
  deps: GenerateImageDeps,
  execution: Execution,
  rawArgs: unknown,
): Promise<Data> {
  if (!deps.stageRunAttachment) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: GENERATE_IMAGE_SPEC.name });
  }

  if (isExternalGroupChannel(execution.run)) {
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      toolName: GENERATE_IMAGE_SPEC.name,
      reason: 'Image generation is restricted in external group channels.',
    });
  }

  if (isNonOwnerRun(execution.run, deps.principalPolicy)) {
    const nonOwnerPolicy = resolveNonOwnerAclPolicy(deps.principalPolicy);
    const canAttach = Boolean(
      nonOwnerPolicy?.capabilities.attachmentUpload && nonOwnerPolicy?.capabilities.artifactDownload,
    );
    if (!canAttach) {
      throw new HostError('TOOL_PERMISSION_REQUIRED', {
        toolName: GENERATE_IMAGE_SPEC.name,
        reason: 'Image generation requires attachment permissions for non-owner callers.',
      });
    }
  }

  const existingCount =
    deps.store.get<RunAttachmentsStageRecord>(RUN_ATTACHMENTS_STAGE_TABLE, execution.run.id)?.attachments.length ?? 0;
  if (existingCount >= MAX_STAGED_DELIVERABLES_PER_RUN) {
    throw new HostError('TOO_MANY_ATTACHMENTS', { max: MAX_STAGED_DELIVERABLES_PER_RUN });
  }

  const args = parseToolArguments(
    GENERATE_IMAGE_SPEC.name,
    generateImageSchema,
    rawArgs,
    GENERATE_IMAGE_SPEC.inputSchema,
  );

  // Preflight optional saveToPath before issuing a billed provider API request.
  let preflightSaveTarget: ScopedWorkspaceTarget | undefined;
  if (args.saveToPath) {
    preflightSaveTarget = resolveWorkspaceSaveTarget(deps, execution, args.saveToPath);
  }

  const creds = deps.resolveCredentials
    ? await deps.resolveCredentials(args.provider)
    : await resolveImageProviderCredentials(deps.store, deps.secrets, args.provider);
  if (!creds) {
    throw new HostError('MODEL_NOT_CONFIGURED', {
      message:
        'No supported image generation API key (OpenAI, Google Gemini, or xAI) is configured. Configure one in Settings -> Models.',
      action: { scope: 'settings', section: 'models' },
    });
  }

  const referenceImages: ReferenceImage[] = [];
  if (args.referenceImagePaths && args.referenceImagePaths.length > 0) {
    const activeGrants = deps.activeGrants ?? [];
    for (const refPath of args.referenceImagePaths) {
      const resolved = await resolveAuthorizedFileForExport(
        deps.store,
        execution,
        activeGrants,
        refPath,
        deps.principalPolicy,
        deps.dataRoot,
      );
      const bytes = await withFsTimeout(() => readFile(resolved.realPath), {
        targetPath: resolved.realPath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
      const validation = validateImageBuffer(bytes);
      if (!validation.ok) {
        throw new HostError(validation.code, {
          path: resolved.relPath,
          reason: validation.reason,
        });
      }
      if (validation.format === 'svg') {
        throw new HostError('UNSUPPORTED_IMAGE_FORMAT', {
          path: resolved.relPath,
          reason: 'Reference images for image editing must be raster images (PNG, JPEG, WebP, or GIF).',
        });
      }
      referenceImages.push({
        bytes,
        mimeType: validation.mimeType,
        name: basename(resolved.realPath),
      });
    }
  }

  // Obtain workspace write approval BEFORE calling onIntent() or issuing a billed API request.
  if (preflightSaveTarget) {
    const needsApproval =
      (preflightSaveTarget.policy === 'ask' && !preflightSaveTarget.isEphemeralOutput) ||
      preflightSaveTarget.requiresSkillApproval;
    if (needsApproval) {
      if (deps.approveWrite) {
        await deps.approveWrite(preflightSaveTarget.relPath);
      } else if (preflightSaveTarget.requiresSkillApproval) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
    }
  }

  const model = args.model?.trim() || creds.defaultModel;
  deps.onIntent?.();

  let generated: RawGeneratedImage;
  if (creds.provider === 'openai') {
    generated = await generateWithOpenAi({
      creds,
      model,
      prompt: args.prompt,
      aspectRatio: args.aspectRatio,
      quality: args.quality,
      referenceImages,
      signal: execution.signal,
      fetchImpl: deps.fetchImpl,
      lookupImpl: deps.lookupImpl,
    });
  } else if (creds.provider === 'gemini') {
    generated = await generateWithGemini({
      creds,
      model,
      prompt: args.prompt,
      aspectRatio: args.aspectRatio,
      referenceImages,
      signal: execution.signal,
      fetchImpl: deps.fetchImpl,
    });
  } else {
    generated = await generateWithXai({
      creds,
      model,
      prompt: args.prompt,
      aspectRatio: args.aspectRatio,
      referenceImages,
      signal: execution.signal,
      fetchImpl: deps.fetchImpl,
      lookupImpl: deps.lookupImpl,
    });
  }

  const validation = validateImageBuffer(generated.bytes, generated.hintedMime);
  if (!validation.ok) {
    throw new HostError(validation.code, {
      provider: creds.provider,
      reason: validation.reason,
    });
  }
  if (validation.format === 'svg') {
    throw new HostError('UNSUPPORTED_IMAGE_FORMAT', {
      provider: creds.provider,
      reason: 'Generated output must be a raster image format (PNG, JPEG, WebP, or GIF).',
    });
  }

  const dims =
    parseImageDimensions(generated.bytes, validation.mimeType) ??
    (validation.width && validation.height ? { width: validation.width, height: validation.height } : undefined);
  const ext = EXT_BY_MIME[validation.mimeType] ?? 'png';

  let savedPath: string | undefined;
  if (args.saveToPath) {
    // Re-validate containment immediately prior to write to prevent symlink TOCTOU races.
    const target = resolveWorkspaceSaveTarget(deps, execution, args.saveToPath, ext);
    if (!target.isEphemeralOutput) {
      deps.turnChanges?.capturePreimage(execution.run.id, target.candidate);
    }
    mkdirSync(dirname(target.candidate), { recursive: true });
    writeFileSync(target.candidate, generated.bytes);
    savedPath = target.relPath;
  }

  const attachmentName = savedPath ? basename(savedPath) : `generated-${creds.provider}-${id().slice(0, 8)}.${ext}`;
  const caption = args.caption?.trim() || undefined;
  const meta = deps.stageRunAttachment(execution.run, {
    name: attachmentName,
    mimeType: validation.mimeType,
    bytes: generated.bytes,
    ...(caption ? { caption } : {}),
    origin: 'generated',
  });
  recordRunDeliverableAttachment(deps.store, execution.run.id, meta);

  return {
    ok: true,
    provider: creds.provider,
    model,
    attachmentId: meta.id,
    name: meta.name,
    mimeType: validation.mimeType,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    bytes: generated.bytes.byteLength,
    ...(savedPath ? { savedPath } : {}),
  };
}
