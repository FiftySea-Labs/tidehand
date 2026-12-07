import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import pkg from '../../../package.json';
import type { ModelPrice } from '../../shared/model-routing';
import {
  adaptMagpieUrlForProtocol,
  MAGPIE_ROUTING_GROUP_SUPPLIER,
  type ModelProtocol,
} from '../../shared/provider-presets';
import { record, str, type ListedModel } from './types';

export const MAGPIE_PRESET_ID = 'magpie';
export const MAGPIE_DEFAULT_PORT = 3425;
export const MAGPIE_APP_KEY = 'magpie-tidehand';

function resolveAppVersion(): string {
  const pkgVersion = typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined;
  return pkgVersion ?? process.env.npm_package_version?.trim() ?? '0.1.0';
}

export const MAGPIE_USER_AGENT = `TideHand/${resolveAppVersion()}`;

const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_HELLO_BYTES = 16 * 1024;
const MAX_MODELS_BYTES = 2 * 1024 * 1024;
const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const NON_CHAT_KINDS = new Set(['image', 'video', 'embedding', 'rerank', 'audio', 'speech', 'transcription']);

export interface MagpieHelloIdentity {
  name: 'magpie';
  version?: string;
}

export interface MagpieLocalDiscovery {
  reachable: boolean;
  port: number;
  rootUrl: string;
  baseUrl: string;
  version?: string;
  models: ListedModel[];
}

export function isMagpiePreset(presetId?: string): boolean {
  return presetId === MAGPIE_PRESET_ID;
}

export function isLoopbackUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
    return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  } catch {
    return false;
  }
}

function safeControlFreeText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

function parsePositiveInt(value: unknown, min: number, max: number): number | undefined {
  let num: number;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) return undefined;
    num = Number(trimmed);
  } else if (typeof value === 'number') {
    num = value;
  } else {
    return undefined;
  }
  if (!Number.isFinite(num)) return undefined;
  const rounded = Math.floor(num);
  return Number.isSafeInteger(rounded) && rounded >= min && rounded <= max ? rounded : undefined;
}

function parsePerMillionPrice(raw: unknown): number | undefined {
  if ((typeof raw !== 'string' || raw.trim() === '') && typeof raw !== 'number') return undefined;
  const amount = Number(raw) * 1_000_000;
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) return undefined;
  return amount === 0 ? 0 : Math.round(amount * 1_000_000) / 1_000_000;
}

async function readBoundedText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > limit) return null;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readLocalSettingsFile(path: string): Promise<Record<string, unknown> | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SETTINGS_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)).replace(/^\uFEFF/u, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Reads the configured local Magpie gateway port from settings.json without ever
 * mutating external config files. Falls back to the default port 3425 on any error.
 */
export async function resolveMagpieLocalPort(options?: {
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<number> {
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const candidates: string[] = [];
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig) {
    candidates.push(join(xdgConfig, 'magpie', 'settings.json'));
  }
  const defaultPath = join(home, '.config', 'magpie', 'settings.json');
  if (!candidates.includes(defaultPath)) {
    candidates.push(defaultPath);
  }

  for (const path of candidates) {
    const parsed = await readLocalSettingsFile(path);
    if (!parsed) continue;
    const port = parsePositiveInt(parsed.port, 1, 65535);
    if (port !== undefined) return port;
  }
  return MAGPIE_DEFAULT_PORT;
}

/**
 * Verifies a Magpie gateway instance via GET <base>/api/hello without sending credentials.
 * Enforces HTTPS for non-loopback destinations, preserves reverse-proxy path prefixes,
 * and rejects redirects to prevent SSRF or cross-origin confusion.
 */
export async function probeMagpieHello(
  rootUrl: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<MagpieHelloIdentity | null> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 1_500;
  if (timeoutMs <= 0) return null;
  let helloUrl: string;
  try {
    const parsed = new URL(rootUrl.trim());
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackUrl(parsed.href))) {
      return null;
    }
    if (/%2[fF]|%5[cC]|%00/u.test(parsed.pathname)) return null;
    const baseWithoutV1 = resolveMagpieProtocolBaseUrl(parsed.href, 'anthropic-messages');
    const target = new URL(`${baseWithoutV1}/api/hello`);
    const basePrefix = parsed.pathname.replace(/\/v1\/?$/u, '').replace(/\/+$/u, '');
    if (target.origin !== parsed.origin || (basePrefix && !target.pathname.startsWith(`${basePrefix}/`))) {
      return null;
    }
    helloUrl = target.href;
  } catch {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(helloUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': MAGPIE_USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const rawText = await readBoundedText(res.body, MAX_HELLO_BYTES);
    if (!rawText) return null;
    const parsed = record(JSON.parse(rawText));
    if (parsed.name !== 'magpie' || (parsed.error !== undefined && parsed.error !== null && parsed.error !== '')) {
      return null;
    }
    const version = safeControlFreeText(parsed.version, 64);
    return { name: 'magpie', ...(version ? { version } : {}) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Derives a concise, display-only supplier label for Magpie models so users can
 * distinguish identical model names routed through different upstream providers
 * or routing groups.
 */
export function deriveMagpieSupplierLabel(input: {
  id: string;
  displayName?: string;
  ownedBy?: string;
  magpieLabel?: string;
}): string | undefined {
  const magpieLabel = safeControlFreeText(input.magpieLabel, 1024);
  const displayName = safeControlFreeText(input.displayName, 512);
  const ownedBy = safeControlFreeText(input.ownedBy, 256);

  if (magpieLabel && displayName) {
    const prefix = `${displayName} · `;
    if (magpieLabel.startsWith(prefix)) {
      const extracted = safeControlFreeText(magpieLabel.slice(prefix.length), 256);
      if (extracted) return extracted;
    }
  }
  if (input.id.startsWith('group/')) {
    return MAGPIE_ROUTING_GROUP_SUPPLIER;
  }
  if (ownedBy && ownedBy.toLowerCase() !== 'magpie') {
    return ownedBy;
  }
  const slashIdx = input.id.indexOf('/');
  if (slashIdx > 0) {
    return safeControlFreeText(input.id.slice(0, slashIdx), 128);
  }
  return ownedBy;
}

function parseReasoningEfforts(item: Record<string, unknown>): string[] | undefined {
  const collectLevels = (raw: unknown): string[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const levels: string[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      const candidate =
        typeof entry === 'string'
          ? entry.trim().toLowerCase()
          : entry && typeof entry === 'object'
            ? (str(record(entry).effort) ?? str(record(entry).value) ?? '').trim().toLowerCase()
            : '';
      if (!candidate || candidate === 'none' || !VALID_EFFORTS.has(candidate) || seen.has(candidate)) continue;
      seen.add(candidate);
      levels.push(candidate);
    }
    return levels;
  };

  const fromStructured = collectLevels(item.supported_reasoning_levels);
  if (fromStructured !== undefined) return fromStructured;

  const fromPlain = collectLevels(item.reasoning_levels);
  if (fromPlain !== undefined) return fromPlain;

  const reasoningObj = item.reasoning && typeof item.reasoning === 'object' ? record(item.reasoning) : undefined;
  const fromNested = collectLevels(reasoningObj?.supported_efforts ?? reasoningObj?.supportedEfforts);
  if (fromNested !== undefined) return fromNested;

  if (item.reasoning === false) return [];
  if (item.reasoning === true) return ['low', 'medium', 'high'];
  return undefined;
}

function parseImageInputSupport(item: Record<string, unknown>): boolean | undefined {
  if (typeof item.supports_image_input === 'boolean') return item.supports_image_input;
  const modalities = item.modalities && typeof item.modalities === 'object' ? record(item.modalities) : undefined;
  const inputModalities = Array.isArray(modalities?.input)
    ? modalities.input
    : Array.isArray(item.input_modalities)
      ? item.input_modalities
      : undefined;
  if (inputModalities?.every((value) => typeof value === 'string')) {
    return inputModalities.includes('image');
  }
  return undefined;
}

function parseToolSupport(item: Record<string, unknown>, isMagpieCatalog: boolean): boolean | undefined {
  if (typeof item.tool_call === 'boolean') return item.tool_call;
  if (Array.isArray(item.supported_parameters)) {
    return item.supported_parameters.includes('tools');
  }
  return isMagpieCatalog ? true : undefined;
}

function parsePricing(item: Record<string, unknown>): ModelPrice | undefined {
  const pricing =
    item.pricing && typeof item.pricing === 'object' && !Array.isArray(item.pricing) ? record(item.pricing) : undefined;
  if (!pricing) return undefined;
  const input = parsePerMillionPrice(pricing.prompt ?? pricing.input);
  const output = parsePerMillionPrice(pricing.completion ?? pricing.output);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = parsePerMillionPrice(pricing.input_cache_read ?? pricing.cache_read);
  const cacheWrite = parsePerMillionPrice(pricing.input_cache_write ?? pricing.cache_write);
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    currency: 'USD',
  };
}

/**
 * Parses a /v1/models item array into TideHand ListedModel entries with rich
 * capabilities, USD/1M pricing, opaque routing markers, and supplier labels.
 */
export function parseMagpieCatalogItems(
  items: readonly unknown[],
  options?: { assumeMagpie?: boolean },
): { models: ListedModel[]; isMagpiePayload: boolean } {
  const hasMagpieMarker = items.some((entry) => {
    const obj = record(entry);
    return Boolean(safeControlFreeText(obj.magpie_label, 1024) && safeControlFreeText(obj.owned_by, 256));
  });
  const isMagpiePayload = Boolean(options?.assumeMagpie || hasMagpieMarker);
  const seen = new Set<string>();
  const models: ListedModel[] = [];

  for (const raw of items) {
    const obj = record(raw);
    const kind = str(obj.kind)?.trim().toLowerCase();
    if (kind && NON_CHAT_KINDS.has(kind)) continue;

    const rawId = safeControlFreeText(obj.id, 256) ?? safeControlFreeText(obj.name, 256);
    const modelId = !isMagpiePayload && rawId?.startsWith('models/') ? rawId.slice('models/'.length) : rawId;
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);

    const displayName =
      safeControlFreeText(obj.display_name, 256) ??
      safeControlFreeText(obj.displayName, 256) ??
      safeControlFreeText(obj.name, 256);
    const name = displayName ?? modelId;
    const contextWindow = parsePositiveInt(
      obj.context_window ?? obj.context_length ?? obj.max_input_tokens ?? obj.max_context_length,
      1_024,
      100_000_000,
    );
    const maxOutput = parsePositiveInt(obj.max_output_tokens ?? obj.maxOutputTokens, 256, 10_000_000);
    const efforts = parseReasoningEfforts(obj);
    const images = parseImageInputSupport(obj);
    const tools = parseToolSupport(obj, isMagpiePayload);
    const price = isMagpiePayload ? parsePricing(obj) : undefined;
    const supplierLabel = isMagpiePayload
      ? deriveMagpieSupplierLabel({
          id: modelId,
          displayName,
          ownedBy: str(obj.owned_by),
          magpieLabel: str(obj.magpie_label),
        })
      : undefined;

    models.push({
      modelId,
      name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
      ...(images !== undefined ? { images } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(price ? { price } : {}),
      ...(supplierLabel ? { supplierLabel } : {}),
      ...(isMagpiePayload ? { opaqueRoute: true } : {}),
    });
  }

  return { models, isMagpiePayload };
}

/**
 * Maps a Magpie gateway base URL to the exact root or /v1 base URL expected
 * by the target wire protocol on the same gateway origin.
 */
export function resolveMagpieProtocolBaseUrl(baseUrl: string, targetProtocol: ModelProtocol): string {
  return adaptMagpieUrlForProtocol(baseUrl, targetProtocol);
}

/**
 * Probes the local Magpie gateway (reading any custom port from settings.json,
 * confirming identity via unauthenticated GET /api/hello, and optionally fetching
 * enabled chat models from GET /v1/models) within a single shared timeout budget.
 */
export async function discoverLocalMagpie(options?: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  portOverride?: number;
  includeModels?: boolean;
}): Promise<MagpieLocalDiscovery> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 1_500;
  const deadline = Date.now() + timeoutMs;
  const port =
    options?.portOverride ?? (await resolveMagpieLocalPort({ homeDir: options?.homeDir, env: options?.env }));
  const rootUrl = `http://127.0.0.1:${port}`;
  const baseUrl = `${rootUrl}/v1`;

  const helloBudgetMs = Math.max(1, deadline - Date.now());
  const identity = await probeMagpieHello(rootUrl, { fetchImpl, timeoutMs: helloBudgetMs });
  if (!identity) {
    return { reachable: false, port, rootUrl, baseUrl, models: [] };
  }
  if (options?.includeModels === false) {
    return { reachable: true, port, rootUrl, baseUrl, version: identity.version, models: [] };
  }

  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return { reachable: true, port, rootUrl, baseUrl, version: identity.version, models: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${baseUrl}/models`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${MAGPIE_APP_KEY}`,
        'User-Agent': MAGPIE_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { reachable: true, port, rootUrl, baseUrl, version: identity.version, models: [] };
    }
    const rawText = await readBoundedText(res.body, MAX_MODELS_BYTES);
    if (!rawText) {
      return { reachable: true, port, rootUrl, baseUrl, version: identity.version, models: [] };
    }
    const json = record(JSON.parse(rawText));
    const items = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
    const { models } = parseMagpieCatalogItems(items, { assumeMagpie: true });
    return {
      reachable: true,
      port,
      rootUrl,
      baseUrl,
      version: identity.version,
      models,
    };
  } catch {
    return { reachable: true, port, rootUrl, baseUrl, version: identity.version, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
