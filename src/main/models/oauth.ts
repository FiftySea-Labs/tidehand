import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { HostError, type Data } from '../../shared/host';
import {
  providerOAuthDescriptor,
  type OAuthSessionStatus,
  type ProviderOAuthDescriptor,
} from '../../shared/provider-oauth';
import { getModelNetworkFetch } from './proxy-env';
import { record, str, type Credentials, type Secrets } from './types';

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

type ActiveOAuthSession = {
  sessionId: string;
  presetId: string;
  descriptor: ProviderOAuthDescriptor;
  connectionId?: string;
  status: OAuthSessionStatus;
  abort: AbortController;
  tokenBlob?: OAuthTokenBlob;
  callbackServer?: Server;
  createdAt: number;
};

export type OAuthServiceOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  callbackPortOverride?: number;
  onAuthUrl?: (url: string) => void;
};

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const REFRESH_MARGIN_MS = 120_000;
const FETCH_TIMEOUT_MS = 15_000;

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

function isAllowedXaiOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && (parsed.hostname === 'x.ai' || parsed.hostname.endsWith('.x.ai'));
  } catch {
    return false;
  }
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

function readJwtSub(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined;
  const parts = idToken.split('.');
  if (parts.length < 2) return undefined;
  try {
    const payload = record(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
    return str(payload.email) ?? str(payload.preferred_username) ?? str(payload.sub);
  } catch {
    return undefined;
  }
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

  async function resolveXaiEndpoints(descriptor: ProviderOAuthDescriptor, signal: AbortSignal) {
    let authorizeUrl = descriptor.authorizeUrl!;
    let tokenUrl = descriptor.tokenUrl;
    if (descriptor.oidcDiscoveryUrl) {
      try {
        const res = await fetchImpl(descriptor.oidcDiscoveryUrl, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
        });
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
  ): Promise<{ server: Server; redirectUri: string; waitForCode: Promise<string> }> {
    let resolveCode!: (code: string) => void;
    let rejectCode!: (error: Error) => void;
    const waitForCode = new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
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
      if (errorParam) {
        res
          .writeHead(400, { ...cors, 'content-type': 'text/html; charset=utf-8' })
          .end(resultHtml(false, 'Authorization was declined. You can close this tab and retry in TideHand.'));
        rejectCode(new HostError('MODEL_AUTH_FAILED'));
        return;
      }
      if (!code || (expectedState && state !== expectedState)) {
        res
          .writeHead(400, { ...cors, 'content-type': 'text/html; charset=utf-8' })
          .end(resultHtml(false, 'Invalid callback parameters.'));
        rejectCode(new HostError('MODEL_AUTH_FAILED'));
        return;
      }
      res
        .writeHead(200, { ...cors, 'content-type': 'text/html; charset=utf-8' })
        .end(resultHtml(true, 'Authorization received. Return to TideHand to finish setup.'));
      resolveCode(code);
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
    const onAbort = () => {
      server.close();
      rejectCode(new HostError('MODEL_LOGIN_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    waitForCode
      .finally(() => {
        signal.removeEventListener('abort', onAbort);
        server.close();
        server.closeAllConnections?.();
      })
      .catch(() => {});
    return {
      server,
      redirectUri: `http://127.0.0.1:${addr.port}/callback`,
      waitForCode,
    };
  }

  async function runBrowserPkce(session: ActiveOAuthSession): Promise<void> {
    const { descriptor, abort } = session;
    const isGrok = descriptor.flow === 'grok-oidc';
    const verifier = base64Url(randomBytes(32));
    const challenge = base64Url(createHash('sha256').update(verifier).digest());
    const state = base64Url(randomBytes(16));
    const endpoints = isGrok
      ? await resolveXaiEndpoints(descriptor, abort.signal)
      : { authorizeUrl: descriptor.authorizeUrl!, tokenUrl: descriptor.tokenUrl };

    const callback = await startLoopbackCallback(descriptor.callbackPort, isGrok ? state : '', isGrok, abort.signal);
    session.callbackServer = callback.server;

    const authUrl = new URL(endpoints.authorizeUrl);
    if (descriptor.presetId === 'openrouter') {
      authUrl.searchParams.set('callback_url', callback.redirectUri);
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
    }
    session.status.authUrl = authUrl.toString();
    options.onAuthUrl?.(session.status.authUrl);

    const code = await callback.waitForCode;
    if (abort.signal.aborted) throw new HostError('MODEL_LOGIN_CANCELLED');

    let res: Response;
    if (descriptor.presetId === 'openrouter') {
      res = await fetchImpl(endpoints.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      });
    } else {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: descriptor.clientId,
        code,
        redirect_uri: callback.redirectUri,
        code_verifier: verifier,
        ...(isGrok ? { code_challenge: challenge, code_challenge_method: 'S256' } : {}),
      });
      res = await fetchImpl(endpoints.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      });
    }
    if (!res.ok) throw new HostError('MODEL_AUTH_FAILED');
    const body = record(await res.json());
    const accessToken = str(body.access_token) ?? str(body.key);
    if (!accessToken) throw new HostError('MODEL_AUTH_FAILED');
    const expiresIn =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
    const identity =
      readJwtSub(str(body.id_token)) ?? str(body.email) ?? str(body.user_id) ?? `${descriptor.familyKey}-account`;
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
  }

  async function runDeviceCode(session: ActiveOAuthSession): Promise<void> {
    const { descriptor, abort } = session;
    const form = new URLSearchParams({ client_id: descriptor.clientId });
    if (descriptor.scopes) form.set('scope', descriptor.scopes);
    const startRes = await fetchImpl(descriptor.deviceAuthorizationUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    });
    if (!startRes.ok) throw new HostError('MODEL_AUTH_FAILED');
    const started = record(await startRes.json());
    const deviceCode = str(started.device_code);
    const userCode = str(started.user_code);
    const verificationUrl = str(started.verification_uri_complete) ?? str(started.verification_uri);
    if (!deviceCode || !userCode || !verificationUrl) throw new HostError('MODEL_AUTH_FAILED');
    const expiresIn = typeof started.expires_in === 'number' && started.expires_in > 0 ? started.expires_in : 300;
    let intervalMs = typeof started.interval === 'number' && started.interval > 0 ? started.interval * 1000 : 5_000;
    const expiresAt = now() + expiresIn * 1000;

    session.status = {
      ...session.status,
      phase: 'device-code',
      userCode,
      verificationUrl,
      authUrl: verificationUrl,
      expiresAt,
    };
    options.onAuthUrl?.(verificationUrl);

    while (!abort.signal.aborted && now() < expiresAt) {
      await sleep(Math.min(intervalMs, Math.max(50, expiresAt - now())), abort.signal);
      if (abort.signal.aborted) throw new HostError('MODEL_LOGIN_CANCELLED');

      const pollBody = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: deviceCode,
        client_id: descriptor.clientId,
      });
      const pollRes = await fetchImpl(descriptor.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: pollBody.toString(),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      });
      const body = record(await pollRes.json().catch(() => ({})));
      const accessToken = str(body.access_token);
      if (pollRes.ok && accessToken) {
        const tokenExpiresIn =
          typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
        const identity =
          str(body.email) ?? str(body.login) ?? str(body.user_id) ?? `${descriptor.familyKey}-${userCode.slice(0, 4)}`;
        session.tokenBlob = {
          access_token: accessToken,
          refresh_token: str(body.refresh_token),
          expires_at: tokenExpiresIn ? now() + tokenExpiresIn * 1000 : undefined,
          obtained_at: now(),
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
      const errCode = str(body.error);
      if (errCode === 'authorization_pending') continue;
      if (errCode === 'slow_down') {
        intervalMs += 5_000;
        continue;
      }
      if (errCode === 'expired_token') throw new HostError('MODEL_OAUTH_EXPIRED');
      if (errCode === 'access_denied') throw new HostError('MODEL_AUTH_FAILED');
      if (!pollRes.ok) throw new HostError('MODEL_AUTH_FAILED');
    }
    throw new HostError(abort.signal.aborted ? 'MODEL_LOGIN_CANCELLED' : 'MODEL_OAUTH_EXPIRED');
  }

  async function start(
    presetId: string,
    context: { connectionId?: string; hasExistingPoolPeers?: boolean; existingPoolName?: string } = {},
  ): Promise<OAuthSessionStatus> {
    const descriptor = providerOAuthDescriptor(presetId);
    if (!descriptor) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
    // Prune stale sessions older than 10 minutes.
    for (const [id, existing] of sessions) {
      if (now() - existing.createdAt > 10 * 60_000) {
        existing.abort.abort();
        sessions.delete(id);
      }
    }
    const sessionId = randomUUID();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), LOGIN_TIMEOUT_MS);
    timer.unref?.();
    const session: ActiveOAuthSession = {
      sessionId,
      presetId,
      descriptor,
      connectionId: context.connectionId,
      abort,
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
        session.status = {
          ...session.status,
          phase: code === 'MODEL_LOGIN_CANCELLED' ? 'cancelled' : 'failed',
          error: code,
        };
      })
      .finally(() => {
        clearTimeout(timer);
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

  /**
   * Resolves stored OAuth credentials and proactively refreshes expiring access
   * tokens using a single-flight lock per secret ID.
   */
  async function resolveCredentials(secretId: string): Promise<Credentials | undefined> {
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
    const expiresAt = typeof oauth.expires_at === 'number' ? oauth.expires_at : undefined;
    const refreshToken = str(oauth.refresh_token);
    const tokenUrl = str(oauth.tokenUrl);
    const clientId = str(oauth.clientId);
    if (!expiresAt || expiresAt - now() > REFRESH_MARGIN_MS || !refreshToken || !tokenUrl || !clientId) {
      return { apiKey: accessToken };
    }
    let flight = inflightRefresh.get(secretId);
    if (!flight) {
      flight = (async () => {
        const res = await fetchImpl(tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientId,
          }).toString(),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (res.status === 400 || res.status === 401) throw new HostError('MODEL_AUTH_REQUIRED');
          return { apiKey: accessToken };
        }
        const body = record(await res.json());
        const nextToken = str(body.access_token);
        if (!nextToken) return { apiKey: accessToken };
        const nextExpires = typeof body.expires_in === 'number' ? now() + body.expires_in * 1000 : undefined;
        const nextBlob: OAuthTokenBlob = {
          access_token: nextToken,
          refresh_token: str(body.refresh_token) ?? refreshToken,
          expires_at: nextExpires,
          obtained_at: now(),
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
    consumeAuthorized,
    resolveCredentials,
    close,
  };
}

export type OAuthService = ReturnType<typeof createOAuthService>;
