import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { HostError, type Data } from '../../shared/host';
import {
  isMiniMaxOAuthDescriptor,
  oauthApiRedirectHosts,
  providerOAuthDescriptor,
  type OAuthSessionStatus,
  type ProviderOAuthDescriptor,
} from '../../shared/provider-oauth';
import { createLogger } from '../diagnostics/logger';
import { COPILOT_CLIENT_HEADERS, resolveCopilotAccountUrl } from './network';
import { getModelNetworkFetch } from './proxy-env';
import { record, str, type Credentials, type Secrets } from './types';

const log = createLogger('models:oauth');

export type OAuthTokenBlob = {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  obtained_at: number;
  scope?: string;
  identity?: string;
  presetId: string;
  tokenUrl: string;
  clientId: string;
};

type CallbackDelivery = {
  code: string;
  respond: (ok: boolean, message: string) => void;
};

type ActiveOAuthSession = {
  sessionId: string;
  presetId: string;
  descriptor: ProviderOAuthDescriptor;
  connectionId?: string;
  status: OAuthSessionStatus;
  abort: AbortController;
  tokenBlob?: OAuthTokenBlob;
  callbackServer?: Server;
  expectedState?: string;
  resolveCallbackCode?: (delivery: CallbackDelivery) => void;
  rejectCallbackCode?: (error: Error) => void;
  suppressAuthUrlCallback?: boolean;
  createdAt: number;
};

export type OAuthServiceOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  callbackPortOverride?: number;
  copilotTokenUrl?: string;
  onAuthUrl?: (url: string) => void;
};

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const DEVICE_CODE_MAX_LIFETIME_MS = 30 * 60_000;
const SESSION_PRUNE_AGE_MS = 35 * 60_000;
const REFRESH_MARGIN_MS = 120_000;
const COPILOT_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';
const DEFAULT_COPILOT_API_BASE = 'https://api.individual.githubcopilot.com';
const FETCH_TIMEOUT_MS = 15_000;
const MAX_OAUTH_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  for (const [key, value] of new Headers(headers).entries()) {
    result[key] = value;
  }
  return result;
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new HostError('MODEL_LOGIN_CANCELLED'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new HostError('MODEL_LOGIN_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const ALLOWED_XAI_HOSTS = new Set(['auth.x.ai', 'accounts.x.ai']);

function isAllowedOAuthUrl(rawUrl: string, allowedHosts: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return allowedHosts.some((allowed) => allowed.toLowerCase() === host);
  } catch {
    return false;
  }
}

function isAllowedXaiOrigin(rawUrl: string): boolean {
  return isAllowedOAuthUrl(rawUrl, [...ALLOWED_XAI_HOSTS]);
}

/**
 * Computes CORS + Chrome Private Network Access headers required by xAI's
 * consent page (accounts.x.ai) when delivering the OAuth code via cross-origin fetch.
 */
export function xaiCallbackCorsHeaders(origin?: string): Record<string, string> {
  const allowedOrigin = origin && isAllowedXaiOrigin(origin) ? origin : 'https://accounts.x.ai';
  return {
    'access-control-allow-origin': allowedOrigin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-private-network': 'true',
    vary: 'Origin',
  };
}

function resultHtml(ok: boolean, message: string): string {
  const safe = message.replace(
    /[<>&"]/g,
    (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch] ?? ch,
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TideHand Sign-in</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f5f3f0;color:#181818}
main{max-width:420px;padding:28px;border-radius:16px;background:#fff;border:1px solid #e6e2dc;text-align:center}
h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#6a6a6a;margin:0}</style></head>
<body><main><h1>${ok ? 'Sign-in complete' : 'Sign-in incomplete'}</h1><p>${safe}</p></main></body></html>`;
}

function normalizeMiniMaxExpiresAt(value: unknown, nowMs: number): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  if (numeric > 1e12) return numeric;
  if (numeric > 1e9) return numeric * 1000;
  return nowMs + numeric * 1000;
}

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readJwtPayload(idToken: string | undefined): Data | undefined {
  if (!idToken) return undefined;
  const parts = idToken.split('.');
  if (parts.length < 2) return undefined;
  try {
    return record(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
  } catch {
    return undefined;
  }
}

function readJwtSub(idToken: string | undefined): string | undefined {
  const payload = readJwtPayload(idToken);
  if (!payload) return undefined;
  return str(payload.email) ?? str(payload.preferred_username) ?? str(payload.sub);
}

/**
 * Executes an OAuth HTTP request with `redirect: 'manual'` and `credentials: 'omit'`
 * on every hop, validating the initial URL and only following HTTPS redirects whose
 * target host is explicitly listed in `allowedHosts`. Preserves method/body on
 * 307/308, converts 303 and POST-on-301/302 to GET, and strips sensitive headers
 * across origin changes.
 */
export async function fetchWithAllowedRedirects(
  fetchImpl: typeof fetch,
  initialUrl: string,
  init: Omit<RequestInit, 'redirect' | 'credentials'>,
  allowedHosts: readonly string[],
  meta: { presetId: string; stage: string },
): Promise<Response> {
  if (!isAllowedOAuthUrl(initialUrl, allowedHosts)) {
    log.warn('Blocked OAuth request to disallowed initial URL', {
      presetId: meta.presetId,
      stage: meta.stage,
    });
    throw new HostError('MODEL_AUTH_URL_INVALID');
  }

  let currentUrl = initialUrl;
  let currentMethod = (init.method ?? 'GET').toUpperCase();
  let currentBody = init.body;
  let currentHeaders = normalizeHeaders(init.headers);

  for (let hop = 0; hop <= MAX_OAUTH_REDIRECTS; hop++) {
    const res = await fetchImpl(currentUrl, {
      ...init,
      method: currentMethod,
      body: currentBody,
      headers: currentHeaders,
      redirect: 'manual',
      credentials: 'omit',
    });
    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }
    await res.body?.cancel().catch(() => {
      // Best-effort cleanup of intermediate redirect response streams.
    });
    const location = res.headers.get('location');
    if (!location) {
      log.warn('OAuth redirect missing Location header', {
        presetId: meta.presetId,
        stage: meta.stage,
        httpStatus: res.status,
        hop,
      });
      throw new HostError('MODEL_AUTH_FAILED');
    }
    if (hop === MAX_OAUTH_REDIRECTS) {
      log.warn('OAuth redirect hop limit exceeded', {
        presetId: meta.presetId,
        stage: meta.stage,
        httpStatus: res.status,
        hop,
      });
      throw new HostError('MODEL_AUTH_FAILED');
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      log.warn('OAuth redirect Location is invalid', {
        presetId: meta.presetId,
        stage: meta.stage,
        httpStatus: res.status,
      });
      throw new HostError('MODEL_AUTH_URL_INVALID');
    }
    if (!isAllowedOAuthUrl(nextUrl.href, allowedHosts)) {
      log.warn('Blocked OAuth redirect to disallowed target', {
        presetId: meta.presetId,
        stage: meta.stage,
        httpStatus: res.status,
        targetHost: nextUrl.hostname,
        targetProtocol: nextUrl.protocol,
      });
      throw new HostError('MODEL_AUTH_URL_INVALID');
    }
    if (nextUrl.origin !== new URL(currentUrl).origin) {
      const nextHeaders = { ...currentHeaders };
      delete nextHeaders.authorization;
      delete nextHeaders['x-nous-refresh-token'];
      delete nextHeaders.cookie;
      delete nextHeaders['proxy-authorization'];
      currentHeaders = nextHeaders;
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      const nextHeaders = { ...currentHeaders };
      delete nextHeaders['content-type'];
      delete nextHeaders['content-length'];
      currentHeaders = nextHeaders;
    }
    currentUrl = nextUrl.href;
  }
  throw new HostError('MODEL_AUTH_FAILED');
}

/**
 * Unified OAuth & Device Code runner supporting:
 * - xAI SuperGrok browser OAuth (OIDC discovery + fixed port 56121 + CORS/PNA + PKCE)
 * - OpenRouter PKCE browser OAuth
 * - GitHub Copilot / MiniMax (Global & CN) / Kimi Code / Nous RFC 8628 device code flows
 * Includes cancellation, retry, renewal, and single-flight proactive token refresh.
 */
export function createOAuthService(secrets: Secrets, options: OAuthServiceOptions = {}) {
  const fetchImpl: typeof fetch = (input, init) => (options.fetchImpl ?? getModelNetworkFetch())(input, init);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const sessions = new Map<string, ActiveOAuthSession>();
  const inflightRefresh = new Map<string, Promise<Credentials>>();
  const copilotSessionCache = new Map<string, { token: string; expiresAt: number; baseUrl: string }>();
  const copilotTokenUrl = options.copilotTokenUrl ?? DEFAULT_COPILOT_TOKEN_URL;

  const fetchOAuth = (
    initialUrl: string,
    init: Omit<RequestInit, 'redirect' | 'credentials'>,
    allowedHosts: readonly string[],
    meta: { presetId: string; stage: string },
  ) => fetchWithAllowedRedirects(fetchImpl, initialUrl, init, allowedHosts, meta);

  async function exchangeCopilotToken(
    ghoToken: string,
    signal?: AbortSignal,
  ): Promise<{ token: string; expiresAt: number; baseUrl: string }> {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const res = await fetchImpl(copilotTokenUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `token ${ghoToken}`,
        Accept: 'application/json',
        'Editor-Version': COPILOT_CLIENT_HEADERS['editor-version'],
        'Editor-Plugin-Version': COPILOT_CLIENT_HEADERS['editor-plugin-version'],
        'User-Agent': COPILOT_CLIENT_HEADERS['user-agent'],
        'Copilot-Integration-Id': COPILOT_CLIENT_HEADERS['copilot-integration-id'],
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new HostError('MODEL_AUTH_REQUIRED', {
        reason: res.status === 401 ? 'copilot_unauthorized' : 'copilot_not_entitled',
      });
    }
    if (!res.ok) {
      throw new HostError('MODEL_ENDPOINT_FAILED');
    }
    const body = record(await res.json());
    const sessionToken = str(body.token);
    if (!sessionToken) throw new HostError('MODEL_PROTOCOL_ERROR');
    const rawExp =
      typeof body.expires_at === 'number' && Number.isFinite(body.expires_at) ? body.expires_at : undefined;
    // GitHub returns Unix seconds; normalize to epoch ms (default 30 min if omitted).
    const expiresAt = rawExp ? (rawExp > 1e12 ? rawExp : rawExp * 1000) : now() + 30 * 60_000;
    const baseUrl = resolveCopilotAccountUrl(DEFAULT_COPILOT_API_BASE, sessionToken, str(record(body.endpoints).api));
    return { token: sessionToken, expiresAt, baseUrl };
  }

  async function resolveXaiEndpoints(descriptor: ProviderOAuthDescriptor, signal: AbortSignal) {
    let authorizeUrl = descriptor.authorizeUrl!;
    let tokenUrl = descriptor.tokenUrl;
    if (descriptor.oidcDiscoveryUrl) {
      try {
        const res = await fetchOAuth(
          descriptor.oidcDiscoveryUrl,
          {
            method: 'GET',
            signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          },
          [...ALLOWED_XAI_HOSTS],
          { presetId: descriptor.presetId, stage: 'oidc_discovery' },
        );
        if (res.ok) {
          const doc = record(await res.json());
          const discoveredAuth = str(doc.authorization_endpoint);
          const discoveredToken = str(doc.token_endpoint);
          if (discoveredAuth && isAllowedXaiOrigin(discoveredAuth)) authorizeUrl = discoveredAuth;
          if (discoveredToken && isAllowedXaiOrigin(discoveredToken)) tokenUrl = discoveredToken;
        }
      } catch {
        // Fall back to verified static endpoints when discovery is temporarily unreachable.
      }
    }
    return { authorizeUrl, tokenUrl };
  }

  async function startLoopbackCallback(
    preferredPort: number | undefined,
    expectedState: string,
    xaiCors: boolean,
    signal: AbortSignal,
  ): Promise<{
    server: Server;
    redirectUri: string;
    waitForCode: Promise<CallbackDelivery>;
    resolveCode: (delivery: CallbackDelivery) => void;
    rejectCode: (error: Error) => void;
    close: () => void;
  }> {
    let resolveCode!: (delivery: CallbackDelivery) => void;
    let rejectCode!: (error: Error) => void;
    let delivered = false;
    let settledResponse: { ok: boolean; message: string } | undefined;
    const pendingResponses: Array<{ res: ServerResponse; cors: Record<string, string> }> = [];

    const flushResponses = (ok: boolean, message: string) => {
      settledResponse = { ok, message };
      while (pendingResponses.length > 0) {
        const next = pendingResponses.shift()!;
        if (!next.res.writableEnded) {
          next.res
            .writeHead(ok ? 200 : 400, { ...next.cors, 'content-type': 'text/html; charset=utf-8' })
            .end(resultHtml(ok, message));
        }
      }
    };

    const waitForCode = new Promise<CallbackDelivery>((resolve, reject) => {
      resolveCode = (delivery) => {
        if (delivered) return;
        delivered = true;
        resolve(delivery);
      };
      rejectCode = (error) => {
        if (delivered) return;
        delivered = true;
        reject(error);
      };
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const cors = xaiCors ? xaiCallbackCorsHeaders(str(req.headers.origin)) : {};
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors).end();
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404, cors).end();
        return;
      }
      const errorParam = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      if (expectedState && (!state || !safeEqualString(state, expectedState))) {
        res
          .writeHead(400, { ...cors, 'content-type': 'text/html; charset=utf-8' })
          .end(resultHtml(false, 'Invalid callback parameters.'));
        // Do NOT abort active login on stray/prefetched/mismatched requests.
        return;
      }
      if (errorParam) {
        res
          .writeHead(400, { ...cors, 'content-type': 'text/html; charset=utf-8' })
          .end(resultHtml(false, 'Authorization was declined. You can close this tab and retry in TideHand.'));
        rejectCode(new HostError('MODEL_AUTH_FAILED'));
        return;
      }
      if (!code) {
        res
          .writeHead(400, { ...cors, 'content-type': 'text/html; charset=utf-8' })
          .end(resultHtml(false, 'Invalid callback parameters.'));
        return;
      }
      if (settledResponse) {
        res
          .writeHead(settledResponse.ok ? 200 : 400, { ...cors, 'content-type': 'text/html; charset=utf-8' })
          .end(resultHtml(settledResponse.ok, settledResponse.message));
        return;
      }
      pendingResponses.push({ res, cors });
      if (!delivered) {
        resolveCode({ code, respond: flushResponses });
      }
    });

    const port = options.callbackPortOverride ?? preferredPort ?? 0;
    await new Promise<void>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') reject(new HostError('MODEL_OAUTH_PORT_OCCUPIED'));
        else reject(error);
      });
      server.listen(port, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new HostError('MODEL_AUTH_FAILED');
    }
    const close = () => {
      signal.removeEventListener('abort', onAbort);
      if (!settledResponse && pendingResponses.length > 0) {
        flushResponses(false, 'Sign-in did not complete. Return to TideHand and try again.');
      }
      server.close();
      server.closeAllConnections?.();
    };
    const onAbort = () => {
      close();
      rejectCode(new HostError('MODEL_LOGIN_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return {
      server,
      redirectUri: `http://127.0.0.1:${addr.port}/callback`,
      waitForCode,
      resolveCode,
      rejectCode,
      close,
    };
  }

  async function runBrowserPkce(session: ActiveOAuthSession): Promise<void> {
    const { descriptor, abort } = session;
    const isGrok = descriptor.flow === 'grok-oidc';
    const verifier = base64Url(randomBytes(32));
    const challenge = base64Url(createHash('sha256').update(verifier).digest());
    const state = base64Url(randomBytes(16));
    const nonce = isGrok ? base64Url(randomBytes(16)) : undefined;
    const endpoints = isGrok
      ? await resolveXaiEndpoints(descriptor, abort.signal)
      : { authorizeUrl: descriptor.authorizeUrl!, tokenUrl: descriptor.tokenUrl };

    const expectedState = state;
    let callback: Awaited<ReturnType<typeof startLoopbackCallback>>;
    try {
      callback = await startLoopbackCallback(descriptor.callbackPort, expectedState, isGrok, abort.signal);
    } catch (error) {
      // Graceful fallback: if fixed port (e.g. xAI 56121) is occupied and device-code is supported, switch automatically.
      if (
        error instanceof HostError &&
        error.code === 'MODEL_OAUTH_PORT_OCCUPIED' &&
        descriptor.deviceAuthorizationUrl
      ) {
        session.status = { ...session.status, flow: 'device-code', error: undefined };
        await runDeviceCode(session);
        return;
      }
      throw error;
    }
    session.callbackServer = callback.server;
    session.expectedState = expectedState;
    session.resolveCallbackCode = callback.resolveCode;
    session.rejectCallbackCode = callback.rejectCode;

    const authUrl = new URL(endpoints.authorizeUrl);
    if (descriptor.presetId === 'openrouter') {
      const callbackWithState = new URL(callback.redirectUri);
      callbackWithState.searchParams.set('state', state);
      authUrl.searchParams.set('callback_url', callbackWithState.toString());
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
    } else {
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', descriptor.clientId);
      authUrl.searchParams.set('redirect_uri', callback.redirectUri);
      if (descriptor.scopes) authUrl.searchParams.set('scope', descriptor.scopes);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      if (isGrok && nonce) {
        authUrl.searchParams.set('nonce', nonce);
        authUrl.searchParams.set('plan', 'generic');
      }
    }
    session.status.authUrl = authUrl.toString();
    options.onAuthUrl?.(session.status.authUrl);

    let delivery: CallbackDelivery | undefined;
    try {
      delivery = await callback.waitForCode;
      if (abort.signal.aborted) throw new HostError('MODEL_LOGIN_CANCELLED');

      let res: Response;
      const tokenRedirectHosts = oauthApiRedirectHosts(descriptor, endpoints.tokenUrl);
      if (descriptor.presetId === 'openrouter') {
        res = await fetchOAuth(
          endpoints.tokenUrl,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ code: delivery.code, code_verifier: verifier, code_challenge_method: 'S256' }),
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
          },
          tokenRedirectHosts,
          { presetId: descriptor.presetId, stage: 'token_exchange' },
        );
      } else {
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: descriptor.clientId,
          code: delivery.code,
          redirect_uri: callback.redirectUri,
          code_verifier: verifier,
          ...(isGrok ? { code_challenge: challenge, code_challenge_method: 'S256' } : {}),
        });
        res = await fetchOAuth(
          endpoints.tokenUrl,
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
            body: form.toString(),
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
          },
          tokenRedirectHosts,
          { presetId: descriptor.presetId, stage: 'token_exchange' },
        );
      }
      if (!res.ok) {
        log.warn('OAuth browser PKCE token exchange failed', {
          presetId: descriptor.presetId,
          stage: 'token_exchange',
          httpStatus: res.status,
        });
        throw new HostError('MODEL_AUTH_FAILED');
      }
      const body = record(await res.json());
      const idToken = str(body.id_token);
      if (isGrok && nonce && idToken) {
        const jwtPayload = readJwtPayload(idToken);
        const tokenNonce = str(jwtPayload?.nonce);
        if (!tokenNonce || !safeEqualString(tokenNonce, nonce)) {
          throw new HostError('MODEL_AUTH_FAILED');
        }
      }
      const accessToken = str(body.access_token) ?? str(body.key);
      if (!accessToken) throw new HostError('MODEL_AUTH_FAILED');
      const expiresIn =
        typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
      const identity = readJwtSub(idToken) ?? str(body.email) ?? str(body.user_id) ?? `${descriptor.familyKey}-account`;
      session.tokenBlob = {
        access_token: accessToken,
        refresh_token: str(body.refresh_token),
        expires_at: expiresIn ? now() + expiresIn * 1000 : undefined,
        obtained_at: now(),
        scope: str(body.scope) ?? descriptor.scopes,
        identity,
        presetId: descriptor.presetId,
        tokenUrl: endpoints.tokenUrl,
        clientId: descriptor.clientId,
      };
      session.status = {
        ...session.status,
        phase: 'authorized',
        accountLabel: identity,
      };
      delivery.respond(true, 'Authorization complete. Return to TideHand to finish setup.');
    } catch (error) {
      delivery?.respond(false, 'Authorization could not be completed. Return to TideHand and try again.');
      throw error;
    } finally {
      callback.close();
    }
  }

  async function runDeviceCode(session: ActiveOAuthSession): Promise<void> {
    const { descriptor, abort } = session;
    const isMiniMax = isMiniMaxOAuthDescriptor(descriptor);
    const verifier = isMiniMax ? base64Url(randomBytes(32)) : '';
    const form = new URLSearchParams();
    if (isMiniMax) {
      const challenge = base64Url(createHash('sha256').update(verifier).digest());
      const state = base64Url(randomBytes(16));
      form.set('response_type', 'code');
      form.set('code_challenge', challenge);
      form.set('code_challenge_method', 'S256');
      form.set('state', state);
    }
    form.set('client_id', descriptor.clientId);
    if (descriptor.scopes) form.set('scope', descriptor.scopes);
    const startRes = await fetchOAuth(
      descriptor.deviceAuthorizationUrl!,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      },
      oauthApiRedirectHosts(descriptor, descriptor.deviceAuthorizationUrl!),
      { presetId: descriptor.presetId, stage: 'device_code_start' },
    );
    if (!startRes.ok) {
      log.warn('OAuth device-code start returned non-OK status', {
        presetId: descriptor.presetId,
        stage: 'device_code_start',
        httpStatus: startRes.status,
      });
      throw new HostError('MODEL_AUTH_FAILED');
    }
    const started = record(await startRes.json());
    const userCode = str(started.user_code);
    const deviceCode = str(started.device_code) ?? (isMiniMax ? userCode : undefined);
    const verificationUrl =
      str(started.verification_uri_complete) ?? str(started.verification_uri) ?? str(started.verification_url);
    if (!deviceCode || !userCode || !verificationUrl) throw new HostError('MODEL_AUTH_FAILED');
    if (!isAllowedOAuthUrl(verificationUrl, descriptor.allowedAuthHosts)) {
      throw new HostError('MODEL_AUTH_URL_INVALID');
    }
    const currentNow = now();
    let expiresAt: number;
    if (isMiniMax) {
      const resolvedExpiry = normalizeMiniMaxExpiresAt(started.expired_in ?? started.expires_in, currentNow);
      if (!resolvedExpiry || resolvedExpiry <= currentNow) throw new HostError('MODEL_AUTH_FAILED');
      expiresAt = Math.min(resolvedExpiry, currentNow + DEVICE_CODE_MAX_LIFETIME_MS);
    } else {
      const expiresIn = readPositiveNumber(started.expires_in) ?? 300;
      expiresAt = Math.min(currentNow + expiresIn * 1000, currentNow + DEVICE_CODE_MAX_LIFETIME_MS);
    }
    const rawInterval = readPositiveNumber(started.interval);
    let intervalMs = isMiniMax
      ? Math.min(Math.max(rawInterval ?? 2_000, 2_000), 60_000)
      : Math.min(Math.max((rawInterval ?? 5) * 1000, 1_000), 60_000);

    session.status = {
      ...session.status,
      phase: 'device-code',
      userCode,
      verificationUrl,
      authUrl: verificationUrl,
      expiresAt,
    };
    if (!session.suppressAuthUrlCallback) {
      options.onAuthUrl?.(verificationUrl);
    }

    while (!abort.signal.aborted && now() < expiresAt) {
      await sleep(Math.min(intervalMs, Math.max(50, expiresAt - now())), abort.signal);
      if (abort.signal.aborted) throw new HostError('MODEL_LOGIN_CANCELLED');

      const pollBody = new URLSearchParams(
        isMiniMax
          ? {
              grant_type: 'urn:ietf:params:oauth:grant-type:user_code',
              user_code: deviceCode,
              code_verifier: verifier,
              client_id: descriptor.clientId,
            }
          : {
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              device_code: deviceCode,
              client_id: descriptor.clientId,
            },
      );
      const pollRes = await fetchOAuth(
        descriptor.tokenUrl,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: pollBody.toString(),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
        },
        oauthApiRedirectHosts(descriptor, descriptor.tokenUrl),
        { presetId: descriptor.presetId, stage: 'device_code_poll' },
      );
      const body = record(await pollRes.json().catch(() => ({})));
      const accessToken = str(body.access_token);
      if (pollRes.ok && accessToken) {
        if (descriptor.presetId === 'github-copilot') {
          // Verify Copilot subscription entitlement before marking sign-in authorized.
          await exchangeCopilotToken(accessToken, abort.signal);
        }
        const obtainedAt = now();
        const tokenExpiresAt = isMiniMax
          ? normalizeMiniMaxExpiresAt(body.expired_in ?? body.expires_in, obtainedAt)
          : readPositiveNumber(body.expires_in) !== undefined
            ? obtainedAt + readPositiveNumber(body.expires_in)! * 1000
            : undefined;
        const identity =
          str(body.email) ?? str(body.login) ?? str(body.user_id) ?? `${descriptor.familyKey}-${userCode.slice(0, 4)}`;
        session.tokenBlob = {
          access_token: accessToken,
          refresh_token: str(body.refresh_token),
          expires_at: tokenExpiresAt,
          obtained_at: obtainedAt,
          scope: str(body.scope) ?? descriptor.scopes,
          identity,
          presetId: descriptor.presetId,
          tokenUrl: descriptor.tokenUrl,
          clientId: descriptor.clientId,
        };
        session.status = {
          ...session.status,
          phase: 'authorized',
          accountLabel: identity,
        };
        return;
      }
      const miniMaxStatus = isMiniMax ? str(body.status)?.toLowerCase() : undefined;
      if (pollRes.ok && miniMaxStatus === 'pending') continue;
      if (pollRes.ok && miniMaxStatus === 'expired') throw new HostError('MODEL_OAUTH_EXPIRED');
      if (pollRes.ok && miniMaxStatus === 'error') {
        log.warn('OAuth device-code poll returned error status', {
          presetId: descriptor.presetId,
          stage: 'device_code_poll',
          httpStatus: pollRes.status,
        });
        throw new HostError('MODEL_AUTH_FAILED');
      }
      const errCode = str(body.error);
      if (errCode === 'authorization_pending') continue;
      if (errCode === 'slow_down') {
        intervalMs = Math.min(intervalMs + 5_000, 60_000);
        continue;
      }
      if (errCode === 'expired_token') throw new HostError('MODEL_OAUTH_EXPIRED');
      if (errCode === 'access_denied') {
        log.warn('OAuth device-code authorization denied', {
          presetId: descriptor.presetId,
          stage: 'device_code_poll',
          httpStatus: pollRes.status,
        });
        throw new HostError('MODEL_AUTH_FAILED');
      }
      if (!pollRes.ok || errCode) {
        log.warn('OAuth device-code poll failed', {
          presetId: descriptor.presetId,
          stage: 'device_code_poll',
          httpStatus: pollRes.status,
        });
        throw new HostError('MODEL_AUTH_FAILED');
      }
    }
    throw new HostError(abort.signal.aborted ? 'MODEL_LOGIN_CANCELLED' : 'MODEL_OAUTH_EXPIRED');
  }

  async function start(
    presetId: string,
    context: {
      connectionId?: string;
      hasExistingPoolPeers?: boolean;
      existingPoolName?: string;
      suppressAuthUrlCallback?: boolean;
    } = {},
  ): Promise<OAuthSessionStatus> {
    const descriptor = providerOAuthDescriptor(presetId);
    if (!descriptor) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
    // Prune stale sessions older than the device-code safety window.
    for (const [id, existing] of sessions) {
      if (now() - existing.createdAt > SESSION_PRUNE_AGE_MS) {
        existing.abort.abort();
        sessions.delete(id);
      }
    }
    const sessionId = randomUUID();
    const abort = new AbortController();
    const timer = descriptor.flow === 'device-code' ? undefined : setTimeout(() => abort.abort(), LOGIN_TIMEOUT_MS);
    timer?.unref?.();
    const session: ActiveOAuthSession = {
      sessionId,
      presetId,
      descriptor,
      connectionId: context.connectionId,
      abort,
      suppressAuthUrlCallback: context.suppressAuthUrlCallback,
      createdAt: now(),
      status: {
        sessionId,
        presetId,
        flow: descriptor.flow,
        phase: 'pending',
        hasExistingPoolPeers: context.hasExistingPoolPeers,
        existingPoolName: context.existingPoolName,
      },
    };
    sessions.set(sessionId, session);

    const runner = descriptor.flow === 'device-code' ? runDeviceCode(session) : runBrowserPkce(session);
    void runner
      .catch((error) => {
        const code = error instanceof HostError ? error.code : 'MODEL_AUTH_FAILED';
        if (code !== 'MODEL_LOGIN_CANCELLED') {
          log.warn('OAuth sign-in session failed', {
            presetId,
            flow: descriptor.flow,
            stage: 'session',
            errorCode: code,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
        session.status = {
          ...session.status,
          phase: code === 'MODEL_LOGIN_CANCELLED' ? 'cancelled' : 'failed',
          error: code,
        };
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
      });

    // Give the flow a brief tick so initial authUrl / device code is populated before returning.
    const deadline = now() + 2_500;
    while (session.status.phase === 'pending' && !session.status.authUrl && now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { ...session.status };
  }

  function status(sessionId: string): OAuthSessionStatus {
    const session = sessions.get(sessionId);
    if (!session) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
    return { ...session.status };
  }

  function cancel(sessionId: string): { ok: true } {
    const session = sessions.get(sessionId);
    if (session) {
      session.abort.abort();
      session.callbackServer?.close();
      session.status = { ...session.status, phase: 'cancelled', error: 'MODEL_LOGIN_CANCELLED' };
      sessions.delete(sessionId);
    }
    return { ok: true };
  }

  /**
   * Manual callback URL paste fallback for browser PKCE / OIDC flows when a local
   * firewall or VPN blocks loopback redirects back into the desktop app.
   */
  async function submitCallbackUrl(sessionId: string, rawUrl: string): Promise<OAuthSessionStatus> {
    const session = sessions.get(sessionId);
    if (!session || session.status.phase !== 'pending' || !session.resolveCallbackCode) {
      throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new HostError('INVALID_FIELD', { field: 'callbackUrl' });
    }
    const errParam = parsed.searchParams.get('error');
    const code = parsed.searchParams.get('code');
    const returnedState = parsed.searchParams.get('state') ?? '';
    if (session.expectedState && !safeEqualString(returnedState, session.expectedState)) {
      throw new HostError('MODEL_AUTH_FAILED');
    }
    if (errParam) {
      session.rejectCallbackCode?.(new HostError('MODEL_AUTH_FAILED'));
      await new Promise((r) => setTimeout(r, 20));
      return { ...session.status };
    }
    if (!code) {
      throw new HostError('MODEL_AUTH_FAILED');
    }
    session.resolveCallbackCode({ code, respond: () => {} });
    const deadline = now() + 5_000;
    while (session.status.phase === 'pending' && now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return { ...session.status };
  }

  function consumeAuthorized(sessionId: string): {
    presetId: string;
    descriptor: ProviderOAuthDescriptor;
    connectionId?: string;
    blob: OAuthTokenBlob;
  } {
    const session = sessions.get(sessionId);
    if (!session || session.status.phase !== 'authorized' || !session.tokenBlob) {
      throw new HostError('MODEL_AUTH_REQUIRED');
    }
    const result = {
      presetId: session.presetId,
      descriptor: session.descriptor,
      connectionId: session.connectionId,
      blob: session.tokenBlob,
    };
    sessions.delete(sessionId);
    return result;
  }

  async function resolveCopilotSessionToken(
    secretId: string,
    ghoToken: string,
    forceRefresh: boolean,
  ): Promise<Credentials> {
    const formatCreds = (entry: { token: string; baseUrl: string }): Credentials => ({
      apiKey: entry.token,
      baseUrl: entry.baseUrl,
      headers: { ...COPILOT_CLIENT_HEADERS },
    });

    const cached = copilotSessionCache.get(secretId);
    if (!forceRefresh && cached && cached.expiresAt - now() > COPILOT_REFRESH_MARGIN_MS) {
      return formatCreds(cached);
    }

    const flightKey = `copilot:${secretId}`;
    let flight = inflightRefresh.get(flightKey);
    if (!flight) {
      flight = (async () => {
        try {
          const exchanged = await exchangeCopilotToken(ghoToken);
          copilotSessionCache.set(secretId, exchanged);
          return formatCreds(exchanged);
        } catch (error) {
          if (error instanceof HostError && error.code === 'MODEL_AUTH_REQUIRED') {
            copilotSessionCache.delete(secretId);
            throw error;
          }
          if (cached && cached.expiresAt > now()) {
            return formatCreds(cached);
          }
          throw error;
        }
      })().finally(() => {
        inflightRefresh.delete(flightKey);
      });
      inflightRefresh.set(flightKey, flight);
    }
    return flight;
  }

  /**
   * Resolves stored OAuth credentials and proactively refreshes expiring access
   * tokens using a single-flight lock per secret ID.
   * For GitHub Copilot, exchanges the encrypted long-lived `gho_*` token for a
   * short-lived session token via `/copilot_internal/v2/token` (cached in memory,
   * refreshed 5 minutes before expiry).
   */
  async function resolveCredentials(
    secretId: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<Credentials | undefined> {
    const raw = await secrets.get(secretId);
    if (!raw) return undefined;
    let parsed: Data;
    try {
      parsed = record(JSON.parse(raw));
    } catch {
      return undefined;
    }
    const oauth = record(parsed.oauth);
    const accessToken = str(oauth.access_token);
    if (!accessToken) return undefined;
    const presetId = str(oauth.presetId);
    if (presetId === 'github-copilot') {
      return resolveCopilotSessionToken(secretId, accessToken, opts.forceRefresh === true);
    }
    const expiresAt = typeof oauth.expires_at === 'number' ? oauth.expires_at : undefined;
    const refreshToken = str(oauth.refresh_token);
    const tokenUrl = str(oauth.tokenUrl);
    const clientId = str(oauth.clientId);
    const needsRefresh =
      opts.forceRefresh === true || (expiresAt !== undefined && expiresAt - now() <= REFRESH_MARGIN_MS);
    if (!needsRefresh || !refreshToken || !tokenUrl || !clientId) {
      return { apiKey: accessToken };
    }
    const descriptor = providerOAuthDescriptor(presetId);
    const refreshRedirectHosts = descriptor ? oauthApiRedirectHosts(descriptor, descriptor.tokenUrl) : [];
    if (!descriptor || !isAllowedOAuthUrl(tokenUrl, refreshRedirectHosts)) {
      throw new HostError('MODEL_AUTH_URL_INVALID');
    }
    let flight = inflightRefresh.get(secretId);
    if (!flight) {
      flight = (async () => {
        const isNousRefresh = presetId === 'nous';
        const refreshHeaders: Record<string, string> = {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          ...(isNousRefresh ? { 'x-nous-refresh-token': refreshToken } : {}),
        };
        const refreshParams = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          ...(isNousRefresh ? {} : { refresh_token: refreshToken }),
        });
        const res = await fetchOAuth(
          tokenUrl,
          {
            method: 'POST',
            headers: refreshHeaders,
            body: refreshParams.toString(),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          },
          refreshRedirectHosts,
          { presetId: presetId ?? 'unknown', stage: 'token_refresh' },
        );
        if (!res.ok) {
          log.warn('OAuth token refresh returned non-OK status', {
            presetId: presetId ?? 'unknown',
            stage: 'token_refresh',
            httpStatus: res.status,
          });
          if (res.status === 400 || res.status === 401) throw new HostError('MODEL_AUTH_REQUIRED');
          return { apiKey: accessToken };
        }
        const body = record(await res.json());
        const nextToken = str(body.access_token);
        if (!nextToken) return { apiKey: accessToken };
        const refreshedAt = now();
        const isMiniMaxRefresh = presetId === 'minimax-cn' || presetId === 'minimax-global';
        const nextExpires = isMiniMaxRefresh
          ? normalizeMiniMaxExpiresAt(body.expired_in ?? body.expires_in, refreshedAt)
          : readPositiveNumber(body.expires_in) !== undefined
            ? refreshedAt + readPositiveNumber(body.expires_in)! * 1000
            : undefined;
        const nextBlob: OAuthTokenBlob = {
          access_token: nextToken,
          refresh_token: str(body.refresh_token) ?? refreshToken,
          expires_at: nextExpires,
          obtained_at: refreshedAt,
          scope: str(body.scope) ?? str(oauth.scope),
          identity: str(oauth.identity),
          presetId: str(oauth.presetId) ?? '',
          tokenUrl,
          clientId,
        };
        // Re-verify secret hasn't been replaced concurrently before persisting.
        if ((await secrets.get(secretId)) === raw) {
          await secrets.set(secretId, JSON.stringify({ apiKey: nextToken, oauth: nextBlob }));
        }
        return { apiKey: nextToken };
      })().finally(() => {
        inflightRefresh.delete(secretId);
      });
      inflightRefresh.set(secretId, flight);
    }
    return flight;
  }

  /**
   * Returns the raw stored OAuth `access_token` without exchanging it for a
   * downstream session token (used for GitHub Copilot `/copilot_internal/user`
   * quota probes which authenticate with the raw `gho_*` token).
   */
  async function resolveRawAccessToken(secretId: string): Promise<string | undefined> {
    const raw = await secrets.get(secretId);
    if (!raw) return undefined;
    try {
      const parsed = record(JSON.parse(raw));
      return str(record(parsed.oauth).access_token);
    } catch {
      return undefined;
    }
  }

  function close(): void {
    for (const session of sessions.values()) {
      session.abort.abort();
      session.callbackServer?.close();
    }
    sessions.clear();
  }

  return {
    start,
    status,
    cancel,
    submitCallbackUrl,
    consumeAuthorized,
    resolveCredentials,
    resolveRawAccessToken,
    close,
  };
}

export type OAuthService = ReturnType<typeof createOAuthService>;
