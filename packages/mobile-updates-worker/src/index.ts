import { type BinaryMirrorObjectHead, type BinaryMirrorRange, handleBinaryMirrorRequest } from './binary-mirror';
import {
  hasPinnedAndroidVersion,
  mergePolicyWithAndroidRelease,
  parseStaticPolicyDocument,
  resolveLatestAndroidPolicySurface,
} from './policy-resolver';
import {
  ASSET_HASH_PATTERN,
  assetKey,
  CHANNEL_PATTERN,
  decodeStoredUpdate,
  decodeUpdatePointer,
  isUpdatePlatform,
  pointerKey,
  POLICY_OBJECT_KEY,
  rolloutBucket,
  RUNTIME_VERSION_PATTERN,
  type StoredDirective,
  type StoredUpdate,
  UPDATE_ID_PATTERN,
  updateKey,
} from './protocol';

export type UpdateRange = BinaryMirrorRange;
export type UpdateObjectHead = BinaryMirrorObjectHead;

export interface UpdateObject {
  readonly body: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly httpEtag: string;
  readonly httpMetadata?: { contentType?: string };
  readonly range?: { offset: number; length: number };
  text(): Promise<string>;
}

export interface UpdateBucket {
  head?(key: string): Promise<UpdateObjectHead | null>;
  get(key: string, options?: { range?: UpdateRange }): Promise<UpdateObject | null>;
}

export interface MobileUpdatesEnv {
  UPDATES: UpdateBucket;
  GITHUB_TOKEN?: string;
  POLICY_GITHUB_REPO?: string;
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface MobileUpdatesRuntime {
  cache?: CacheLike;
  schedule?: (work: Promise<void>) => void;
  fetchImpl?: typeof fetch;
}

const POINTER_CACHE_SECONDS = 30;
const UPDATE_CACHE_SECONDS = 24 * 60 * 60;
// Cold-update policy changes infrequently; 5-min per-POP caching cuts R2 Class B reads by 10x
// while keeping emergency OTA rollback propagation at 30s via POINTER_CACHE_SECONDS.
const POLICY_CACHE_SECONDS = 300;
const NEGATIVE_POLICY_CACHE_SECONDS = 60;
const POLICY_RESOLVED_CACHE_PATH = '/_cache/policy.resolved.v1.json';
const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

function protocolHeaders(): Headers {
  return new Headers({
    'expo-protocol-version': '1',
    'expo-sfv-version': '0',
    'Cache-Control': 'private, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  });
}

function noUpdateResponse(): Response {
  return new Response(null, { status: 204, headers: protocolHeaders() });
}

function textResponse(status: number, text: string): Response {
  return new Response(`${text}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function partResponse(name: 'manifest' | 'directive', part: StoredDirective, signed: boolean): Response | null {
  if (signed && part.signature === null) return null;
  const boundary = `tidehand-${crypto.randomUUID()}`;
  const lines = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="${name}"`,
    'Content-Type: application/json; charset=utf-8',
    ...(signed && part.signature !== null ? [`expo-signature: ${part.signature}`] : []),
    '',
    part.body,
  ];
  if (name === 'manifest') {
    lines.push(
      `--${boundary}`,
      'Content-Disposition: form-data; name="extensions"',
      'Content-Type: application/json',
      '',
      '{"assetRequestHeaders":{}}',
    );
  }
  lines.push(`--${boundary}--`, '');
  const headers = protocolHeaders();
  headers.set('Content-Type', `multipart/mixed; boundary=${boundary}`);
  return new Response(lines.join('\r\n'), { status: 200, headers });
}

function failedUpdateIds(header: string | null): Set<string> {
  const ids = new Set<string>();
  for (const part of header?.toLowerCase().split(',') ?? []) {
    const id = part.trim().replace(/^"|"$/gu, '');
    if (UPDATE_ID_PATTERN.test(id)) ids.add(id);
  }
  return ids;
}

function matchesTuple(update: StoredUpdate, channel: string, platform: string, runtimeVersion: string): boolean {
  return update.channel === channel && update.platform === platform && update.runtimeVersion === runtimeVersion;
}

async function readCachedText(
  bucket: UpdateBucket,
  url: URL,
  key: string,
  cacheSeconds: number,
  runtime?: MobileUpdatesRuntime,
): Promise<string | null> {
  const cacheReq = new Request(new URL(`/_cache/${key}`, url.origin), { method: 'GET' });
  if (runtime?.cache) {
    try {
      const hit = await runtime.cache.match(cacheReq);
      if (hit?.status === 200) {
        const txt = await hit.text();
        return txt === 'null' ? null : txt;
      }
    } catch {
      // Ignore transient edge cache read errors.
    }
  }
  const obj = await bucket.get(key);
  const text = obj ? await obj.text() : 'null';
  if (runtime?.cache && runtime.schedule) {
    const cacheResp = new Response(text, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${cacheSeconds}` },
    });
    runtime.schedule(runtime.cache.put(cacheReq, cacheResp).catch(() => {}));
  }
  return text === 'null' ? null : text;
}

async function handleManifest(
  request: Request,
  url: URL,
  bucket: UpdateBucket,
  runtime?: MobileUpdatesRuntime,
): Promise<Response> {
  const headers = request.headers;
  const platform = headers.get('expo-platform');
  const runtimeVersion = headers.get('expo-runtime-version') ?? '';
  const rawChannel = headers.get('expo-channel-name');
  // Local Xcode archives built without EAS may omit `expo-channel-name`; fall back to the
  // worker host's default channel while still rejecting explicitly invalid header values.
  const channel = rawChannel === null ? (url.hostname.includes('staging') ? 'preview' : 'production') : rawChannel;
  if (!isUpdatePlatform(platform)) return textResponse(400, 'The expo-platform header must be ios or android.');
  if (!RUNTIME_VERSION_PATTERN.test(runtimeVersion)) {
    return textResponse(400, 'The expo-runtime-version header is missing or invalid.');
  }
  if (!CHANNEL_PATTERN.test(channel)) {
    return textResponse(400, 'The expo-channel-name header is missing or invalid.');
  }
  if (headers.get('expo-protocol-version') !== '1') {
    return textResponse(400, 'Use expo-protocol-version 1.');
  }

  const pointerText = await readCachedText(
    bucket,
    url,
    pointerKey(channel, platform, runtimeVersion),
    POINTER_CACHE_SECONDS,
    runtime,
  );
  const pointer = pointerText ? decodeUpdatePointer(pointerText) : null;
  if (!pointer) return noUpdateResponse();

  const signed = headers.has('expo-expect-signature');
  const currentId = headers.get('expo-current-update-id')?.toLowerCase() ?? null;
  const target = pointer.target;

  if (target.kind === 'embedded') {
    const embeddedId = headers.get('expo-embedded-update-id')?.toLowerCase() ?? null;
    if (!embeddedId || embeddedId === currentId) return noUpdateResponse();
    return partResponse('directive', target.directive, signed) ?? noUpdateResponse();
  }

  let inRollout = target.rollout === 100;
  if (!inRollout) {
    const clientId = headers.get('eas-client-id');
    if (clientId) {
      const bucketIdx = await rolloutBucket(clientId.toLowerCase(), target.id);
      inRollout = bucketIdx < target.rollout;
    }
  }

  const chosenId = inRollout ? target.id : target.baseId;
  if (
    !chosenId ||
    chosenId === currentId ||
    failedUpdateIds(headers.get('expo-recent-failed-update-ids')).has(chosenId)
  ) {
    return noUpdateResponse();
  }

  const updateText = await readCachedText(bucket, url, updateKey(chosenId), UPDATE_CACHE_SECONDS, runtime);
  const update = updateText ? decodeStoredUpdate(updateText) : null;
  if (!update || !matchesTuple(update, channel, platform, runtimeVersion)) {
    return noUpdateResponse();
  }

  return partResponse('manifest', { body: update.manifest, signature: update.signature }, signed) ?? noUpdateResponse();
}

async function handleAsset(
  url: URL,
  hash: string,
  bucket: UpdateBucket,
  runtime?: MobileUpdatesRuntime,
): Promise<Response> {
  if (!ASSET_HASH_PATTERN.test(hash)) return textResponse(404, 'Not found.');
  const cacheReq = new Request(new URL(`/assets/${hash}`, url.origin), { method: 'GET' });
  if (runtime?.cache) {
    try {
      const hit = await runtime.cache.match(cacheReq);
      if (hit?.status === 200) return hit;
    } catch {
      // Ignore cache read error.
    }
  }
  const obj = await bucket.get(assetKey(hash));
  if (!obj) return textResponse(404, 'Not found.');
  const response = new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'Content-Length': String(obj.size),
      'Cache-Control': ASSET_CACHE_CONTROL,
      ETag: obj.httpEtag,
      'X-Content-Type-Options': 'nosniff',
    },
  });
  if (runtime?.cache && runtime.schedule) {
    runtime.schedule(runtime.cache.put(cacheReq, response.clone()).catch(() => {}));
  }
  return response;
}

function policyJsonResponse(text: string, maxAgeSeconds = POLICY_CACHE_SECONDS): Response {
  return new Response(text, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${maxAgeSeconds}`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function handlePolicy(url: URL, env: MobileUpdatesEnv, runtime?: MobileUpdatesRuntime): Promise<Response> {
  const cacheReq = new Request(new URL(POLICY_RESOLVED_CACHE_PATH, url.origin), { method: 'GET' });
  if (runtime?.cache) {
    try {
      const hit = await runtime.cache.match(cacheReq);
      if (hit?.status === 200) {
        const cachedText = await hit.text();
        if (cachedText === 'null') return textResponse(404, 'Policy not configured.');
        const cachedMaxAgeMatch = /max-age=(\d+)/i.exec(hit.headers.get('cache-control') ?? '');
        const cachedMaxAge = cachedMaxAgeMatch ? Number.parseInt(cachedMaxAgeMatch[1]!, 10) : POLICY_CACHE_SECONDS;
        return policyJsonResponse(cachedText, Number.isFinite(cachedMaxAge) ? cachedMaxAge : POLICY_CACHE_SECONDS);
      }
    } catch {
      // Ignore transient edge cache read errors.
    }
  }

  const staticObj = await env.UPDATES.get(POLICY_OBJECT_KEY);
  const staticText = staticObj ? await staticObj.text() : null;
  const staticDoc = parseStaticPolicyDocument(staticText);

  let resolvedText: string | null = null;
  let degradedDynamicLookup = false;
  if (staticDoc && hasPinnedAndroidVersion(staticDoc)) {
    resolvedText = staticText;
  } else if (runtime?.fetchImpl) {
    const dynamicAndroid = await resolveLatestAndroidPolicySurface(runtime.fetchImpl, {
      repo: env.POLICY_GITHUB_REPO,
      githubToken: env.GITHUB_TOKEN,
    });
    if (!dynamicAndroid) {
      degradedDynamicLookup = true;
    }
    const merged = mergePolicyWithAndroidRelease(staticDoc, dynamicAndroid);
    resolvedText = merged ? JSON.stringify(merged) : null;
  } else if (staticText) {
    resolvedText = staticText;
  }

  const ttl = resolvedText && !degradedDynamicLookup ? POLICY_CACHE_SECONDS : NEGATIVE_POLICY_CACHE_SECONDS;
  if (runtime?.cache && runtime.schedule) {
    const cacheResp = new Response(resolvedText ?? 'null', {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
    });
    runtime.schedule(runtime.cache.put(cacheReq, cacheResp).catch(() => {}));
  }

  if (!resolvedText) return textResponse(404, 'Policy not configured.');
  return policyJsonResponse(resolvedText, ttl);
}

export async function routeRequest(
  request: Request,
  env: MobileUpdatesEnv,
  runtime?: MobileUpdatesRuntime,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const res = textResponse(405, 'Use GET.');
    res.headers.set('Allow', 'GET, HEAD');
    return res;
  }
  const url = new URL(request.url);
  let res: Response;
  if (url.pathname === '/manifest') {
    res = await handleManifest(request, url, env.UPDATES, runtime);
  } else if (url.pathname.startsWith('/assets/')) {
    res = await handleAsset(url, url.pathname.slice('/assets/'.length), env.UPDATES, runtime);
  } else if (url.pathname === '/policy.json') {
    res = await handlePolicy(url, env, runtime);
  } else if (url.pathname.startsWith('/desktop/') || url.pathname.startsWith('/android/')) {
    return handleBinaryMirrorRequest(request, url, env.UPDATES);
  } else if (url.pathname === '/healthz') {
    res = textResponse(200, 'ok');
  } else if (url.pathname === '/') {
    res = textResponse(200, 'TideHand updates.');
  } else {
    res = textResponse(404, 'Not found.');
  }
  return request.method === 'HEAD' ? new Response(null, res) : res;
}

export default {
  async fetch(
    request: Request,
    env: MobileUpdatesEnv,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    try {
      const runtime: MobileUpdatesRuntime = {
        fetchImpl: globalThis.fetch.bind(globalThis),
      };
      if (typeof caches !== 'undefined' && typeof caches.open === 'function') {
        const cache = await caches.open('tidehand-mobile-updates-v1');
        runtime.cache = cache;
        runtime.schedule = (work) => ctx.waitUntil(work);
      }
      return await routeRequest(request, env, runtime);
    } catch {
      return textResponse(500, 'The update server failed.');
    }
  },
};
