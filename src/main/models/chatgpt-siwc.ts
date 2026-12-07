import { constants, createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CHATGPT_SIWC_BASE_URL,
  CHATGPT_SIWC_DEFAULT_ISSUER,
  CHATGPT_SIWC_DYNAMIC_CLIENT_ID,
  CHATGPT_SIWC_PRESET_ID,
  CHATGPT_SIWC_SCOPES,
  maskAccountEmail,
  type ChatGptSignInSnapshot,
  type ChatGptSignInState,
} from '../../shared/chatgpt-siwc';
import { HostError, type Data, type Item, type Store } from '../../shared/host';
import { getModelNetworkFetch } from './proxy-env';
import { TABLE } from './routes';
import { record, str, type Connection, type Credentials, type ListedModel, type Secrets } from './types';

const META_TABLE = 'model_settings';
const META_ID = 'chatgpt_siwc_registration';
const DEFAULT_SECRET_ID = 'model-chatgpt-siwc';
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const REFRESH_MARGIN_MS = 120_000;
const JWKS_CACHE_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_SEC = 60;

const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
]);

export type ChatGptSiwcRegistrationMeta = Item & {
  id: string;
  extAgentHostId: string;
  clientId?: string;
  verifiedSub?: string;
  maskedEmail?: string;
  connectionId?: string;
  secretId: string;
  planUsageEnabled?: boolean;
  lastKnownState?: Exclude<ChatGptSignInState, 'signing-in'>;
  updatedAt: number;
};

export interface ChatGptSiwcTokenBlob {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_at?: number;
  obtained_at: number;
  scope?: string;
  sub?: string;
  email?: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  planUsageEnabled: boolean;
}

interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  revocation_endpoint?: string;
}

interface ActiveSiwcSession {
  sessionId: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  authUrl: string;
  consent: boolean;
  abort: AbortController;
  server?: Server;
  resolveCode: (code: string) => void;
  rejectCode: (error: Error) => void;
  settled: boolean;
  createdAt: number;
}

export interface ChatGptSiwcCommitContext {
  accountEmail?: string;
  maskedEmail?: string;
  verifiedSub: string;
  secretId: string;
  models: ListedModel[];
  planUsageEnabled: boolean;
}

export interface ChatGptSiwcOptions {
  store: Store;
  secrets: Secrets;
  issuer?: string;
  apiBaseUrl?: string;
  allowLoopbackIssuer?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onAuthUrl?: (url: string) => void;
  onConnected?: (ctx: ChatGptSiwcCommitContext) => Promise<{ connectionId: string; modelCount: number }>;
  onSignedOut?: (connectionId: string | undefined) => Promise<void> | void;
  onAuthLost?: (connectionId: string | undefined) => Promise<void> | void;
  onStateChange?: (snapshot: ChatGptSignInSnapshot) => void;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function callbackHtml(ok: boolean, message: string): string {
  const safe = message.replace(
    /[<>&"]/g,
    (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch] ?? ch,
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TideHand — Sign in with ChatGPT</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f5f3f0;color:#181818}
main{max-width:420px;padding:28px;border-radius:16px;background:#fff;border:1px solid #e6e2dc;text-align:center}
h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#6a6a6a;margin:0}</style></head>
<body><main><h1>${ok ? 'Sign-in complete' : 'Sign-in incomplete'}</h1><p>${safe}</p></main></body></html>`;
}

function isAllowedEndpointUrl(raw: string, allowLoopback: boolean): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return true;
    if (
      allowLoopback &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function hasDirectPlanScope(scope: string | undefined): boolean {
  if (!scope) return false;
  return scope.split(/\s+/u).includes('chatgpt.tokens.use.direct');
}

function parseJsonJwtPart(segment: string): Data {
  return record(JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')));
}

function verifyJwtSignature(header: Data, signingInput: string, signatureB64Url: string, jwks: Data[]): boolean {
  const alg = str(header.alg);
  const kid = str(header.kid);
  const candidates = kid ? jwks.filter((k) => str(k.kid) === kid) : jwks;
  const keysToTry = candidates.length > 0 ? candidates : jwks;
  const sigBuf = Buffer.from(signatureB64Url, 'base64url');
  const dataBuf = Buffer.from(signingInput, 'utf8');

  for (const jwk of keysToTry) {
    try {
      const publicKey = createPublicKey({ key: jwk as never, format: 'jwk' });
      if (alg === 'RS256') {
        if (verify('sha256', dataBuf, publicKey, sigBuf)) return true;
      } else if (alg === 'PS256') {
        if (
          verify(
            'sha256',
            dataBuf,
            { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
            sigBuf,
          )
        ) {
          return true;
        }
      } else if (alg === 'ES256') {
        if (verify('sha256', dataBuf, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sigBuf)) return true;
      }
    } catch {
      // Try next JWK candidate.
    }
  }
  return false;
}

/**
 * Official OpenAI Sign in with ChatGPT (SIWC) service implementing:
 * - OIDC Discovery + dynamic_agent_client registration with persistent `ext_agent_host_id`
 * - PKCE S256 + 127.0.0.1:0 loopback callback + manual callback URL paste fallback
 * - Strict JWKS signature, issuer, audience, nonce, and anti-account-swap `sub` verification
 * - Fail-closed OS `safeStorage` gating (`unsupported` when encryption is unavailable)
 * - Single-flight persist-before-use token rotation & 7-state lifecycle
 * - Remote token revocation on sign-out while preserving registration metadata
 */
export function createChatGptSiwcService(options: ChatGptSiwcOptions) {
  const issuer = (options.issuer ?? CHATGPT_SIWC_DEFAULT_ISSUER).replace(/\/+$/u, '');
  const apiBaseUrl = (options.apiBaseUrl ?? CHATGPT_SIWC_BASE_URL).replace(/\/+$/u, '');
  const allowLoopback = options.allowLoopbackIssuer === true;
  const fetchImpl: typeof fetch = (input, init) => (options.fetchImpl ?? getModelNetworkFetch())(input, init);
  const now = options.now ?? Date.now;

  let activeSession: ActiveSiwcSession | undefined;
  let transientError: string | undefined;
  let lastRevocationConfirmed: boolean | undefined;
  let lastModelCount: number | undefined;
  let cachedDiscovery: { doc: OidcDiscoveryDoc; fetchedAt: number } | undefined;
  let cachedJwks: { uri: string; keys: Data[]; fetchedAt: number } | undefined;
  const inflightRefresh = new Map<string, Promise<Credentials>>();

  function readMeta(): ChatGptSiwcRegistrationMeta {
    const existing = options.store.get<ChatGptSiwcRegistrationMeta>(META_TABLE, META_ID);
    if (existing && typeof existing.extAgentHostId === 'string' && existing.extAgentHostId) {
      return {
        ...existing,
        secretId: existing.secretId || DEFAULT_SECRET_ID,
      };
    }
    const fresh: ChatGptSiwcRegistrationMeta = {
      id: META_ID,
      extAgentHostId: randomUUID(),
      secretId: DEFAULT_SECRET_ID,
      updatedAt: now(),
    };
    options.store.put(META_TABLE, fresh);
    return fresh;
  }

  function writeMeta(patch: Partial<ChatGptSiwcRegistrationMeta>): ChatGptSiwcRegistrationMeta {
    const current = readMeta();
    const next: ChatGptSiwcRegistrationMeta = {
      ...current,
      ...patch,
      id: META_ID,
      updatedAt: now(),
    };
    options.store.put(META_TABLE, next);
    return next;
  }

  async function isSafeStorageAvailable(): Promise<boolean> {
    if (typeof options.secrets.isAvailable === 'function') {
      try {
        return await options.secrets.isAvailable();
      } catch {
        return false;
      }
    }
    return true;
  }

  async function readTokenBlob(secretId: string): Promise<{ raw: string; blob: ChatGptSiwcTokenBlob } | undefined> {
    const raw = await options.secrets.get(secretId);
    if (!raw) return undefined;
    try {
      const parsed = record(JSON.parse(raw));
      const siwc = record(parsed.siwc);
      const accessToken = str(siwc.access_token);
      if (!accessToken) return undefined;
      return {
        raw,
        blob: {
          access_token: accessToken,
          refresh_token: str(siwc.refresh_token),
          id_token: str(siwc.id_token),
          expires_at: typeof siwc.expires_at === 'number' ? siwc.expires_at : undefined,
          obtained_at: typeof siwc.obtained_at === 'number' ? siwc.obtained_at : now(),
          scope: str(siwc.scope),
          sub: str(siwc.sub),
          email: str(siwc.email),
          clientId: str(siwc.clientId) ?? CHATGPT_SIWC_DYNAMIC_CLIENT_ID,
          tokenEndpoint: str(siwc.tokenEndpoint) ?? `${issuer}/oauth/token`,
          revocationEndpoint: str(siwc.revocationEndpoint),
          planUsageEnabled: siwc.planUsageEnabled === true,
        },
      };
    } catch {
      return undefined;
    }
  }

  async function persistTokenBlob(secretId: string, blob: ChatGptSiwcTokenBlob): Promise<void> {
    await options.secrets.set(
      secretId,
      JSON.stringify({
        apiKey: blob.access_token,
        siwc: blob,
      }),
    );
  }

  async function discoverOidc(signal?: AbortSignal): Promise<OidcDiscoveryDoc> {
    if (cachedDiscovery && now() - cachedDiscovery.fetchedAt < JWKS_CACHE_TTL_MS) {
      return cachedDiscovery.doc;
    }
    const url = `${issuer}/.well-known/openid-configuration`;
    const res = await fetchImpl(url, {
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
        : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new HostError('MODEL_ENDPOINT_FAILED');
    const doc = record(await res.json());
    const discoveredIssuer = str(doc.issuer);
    if (!discoveredIssuer || discoveredIssuer.replace(/\/+$/u, '') !== issuer) {
      throw new HostError('MODEL_PROTOCOL_ERROR');
    }
    const authorization_endpoint = str(doc.authorization_endpoint);
    const token_endpoint = str(doc.token_endpoint);
    const jwks_uri = str(doc.jwks_uri);
    const revocation_endpoint = str(doc.revocation_endpoint);
    if (
      !authorization_endpoint ||
      !token_endpoint ||
      !jwks_uri ||
      !isAllowedEndpointUrl(authorization_endpoint, allowLoopback) ||
      !isAllowedEndpointUrl(token_endpoint, allowLoopback) ||
      !isAllowedEndpointUrl(jwks_uri, allowLoopback) ||
      (revocation_endpoint && !isAllowedEndpointUrl(revocation_endpoint, allowLoopback))
    ) {
      throw new HostError('MODEL_PROTOCOL_ERROR');
    }
    const parsed: OidcDiscoveryDoc = {
      issuer: discoveredIssuer,
      authorization_endpoint,
      token_endpoint,
      jwks_uri,
      ...(revocation_endpoint ? { revocation_endpoint } : {}),
    };
    cachedDiscovery = { doc: parsed, fetchedAt: now() };
    return parsed;
  }

  async function fetchJwks(jwksUri: string, forceRefresh = false, signal?: AbortSignal): Promise<Data[]> {
    if (!forceRefresh && cachedJwks && cachedJwks.uri === jwksUri && now() - cachedJwks.fetchedAt < JWKS_CACHE_TTL_MS) {
      return cachedJwks.keys;
    }
    const res = await fetchImpl(jwksUri, {
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
        : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new HostError('MODEL_AUTH_FAILED');
    const body = record(await res.json());
    const keys = Array.isArray(body.keys) ? body.keys.map(record) : [];
    if (keys.length === 0) throw new HostError('MODEL_AUTH_FAILED');
    cachedJwks = { uri: jwksUri, keys, fetchedAt: now() };
    return keys;
  }

  async function verifyIdToken(params: {
    idToken: string;
    expectedIssuer: string;
    expectedClientId: string;
    expectedNonce: string;
    jwksUri: string;
    signal?: AbortSignal;
  }): Promise<{ sub: string; email?: string }> {
    const parts = params.idToken.split('.');
    if (parts.length !== 3) throw new HostError('MODEL_AUTH_FAILED');
    const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
    const header = parseJsonJwtPart(rawHeader);
    const payload = parseJsonJwtPart(rawPayload);

    let keys = await fetchJwks(params.jwksUri, false, params.signal);
    let verified = verifyJwtSignature(header, `${rawHeader}.${rawPayload}`, rawSig, keys);
    if (!verified) {
      keys = await fetchJwks(params.jwksUri, true, params.signal);
      verified = verifyJwtSignature(header, `${rawHeader}.${rawPayload}`, rawSig, keys);
    }
    if (!verified) throw new HostError('MODEL_AUTH_FAILED');

    const tokenIssuer = str(payload.iss)?.replace(/\/+$/u, '');
    if (tokenIssuer !== params.expectedIssuer.replace(/\/+$/u, '')) {
      throw new HostError('MODEL_AUTH_FAILED');
    }

    const aud = payload.aud;
    const audList =
      typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud.filter((x): x is string => typeof x === 'string') : [];
    if (!audList.includes(params.expectedClientId)) {
      throw new HostError('MODEL_AUTH_FAILED');
    }
    if (audList.length > 1) {
      const azp = str(payload.azp);
      if (azp && azp !== params.expectedClientId) {
        throw new HostError('MODEL_AUTH_FAILED');
      }
    }

    const nowSec = Math.floor(now() / 1000);
    const exp = typeof payload.exp === 'number' ? payload.exp : 0;
    if (!exp || nowSec > exp + CLOCK_SKEW_SEC) {
      throw new HostError('MODEL_AUTH_FAILED');
    }
    const nbf = typeof payload.nbf === 'number' ? payload.nbf : undefined;
    if (nbf !== undefined && nowSec + CLOCK_SKEW_SEC < nbf) {
      throw new HostError('MODEL_AUTH_FAILED');
    }

    const nonce = str(payload.nonce);
    if (!nonce || !safeEqual(nonce, params.expectedNonce)) {
      throw new HostError('MODEL_AUTH_FAILED');
    }

    const sub = str(payload.sub);
    if (!sub) throw new HostError('MODEL_AUTH_FAILED');
    const email = str(payload.email);
    return { sub, ...(email ? { email } : {}) };
  }

  async function probeModelsWithToken(
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; planUsageDisabled?: boolean; models: ListedModel[] }> {
    const res = await fetchImpl(`${apiBaseUrl}/models`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
        : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel();
      throw new HostError('MODEL_REDIRECT_BLOCKED');
    }
    if (res.status === 403) {
      const text = await res.text().catch(() => '');
      const lower = text.toLowerCase();
      if (lower.includes('plan_usage') || lower.includes('subscription_sharing_disabled') || lower.includes('direct')) {
        return { ok: false, planUsageDisabled: true, models: [] };
      }
      return { ok: false, models: [] };
    }
    if (!res.ok) {
      void res.body?.cancel();
      return { ok: false, models: [] };
    }
    const payload = record(await res.json().catch(() => ({})));
    const data = Array.isArray(payload.data) ? payload.data : [];
    const models: ListedModel[] = data.flatMap((entry) => {
      const item = record(entry);
      const id = str(item.id);
      if (!id) return [];
      return [{ modelId: id, name: str(item.display_name) ?? str(item.name) ?? id }];
    });
    return { ok: true, models };
  }

  async function buildSnapshot(): Promise<ChatGptSignInSnapshot> {
    const supported = await isSafeStorageAvailable();
    const meta = readMeta();
    if (!supported) {
      return {
        state: 'unsupported',
        supported: false,
        accountEmail: meta.maskedEmail,
      };
    }

    if (activeSession && !activeSession.settled) {
      return {
        state: 'signing-in',
        supported: true,
        sessionId: activeSession.sessionId,
        authUrl: activeSession.authUrl,
        connectionId: meta.connectionId,
        accountEmail: meta.maskedEmail,
      };
    }

    if (meta.lastKnownState === 'needs-sign-in') {
      return {
        state: 'needs-sign-in',
        supported: true,
        connectionId: meta.connectionId,
        accountEmail: meta.maskedEmail,
        planUsageEnabled: false,
        error: transientError ?? 'MODEL_AUTH_REQUIRED',
      };
    }

    if (meta.lastKnownState === 'temporarily-unavailable') {
      return {
        state: 'temporarily-unavailable',
        supported: true,
        connectionId: meta.connectionId,
        accountEmail: meta.maskedEmail,
        planUsageEnabled: meta.planUsageEnabled,
        error: transientError ?? 'MODEL_ENDPOINT_FAILED',
      };
    }

    // Do NOT call secrets.get() unless we already have an active connection/plan-usage registration,
    // preserving lazy safeStorage zero-Keychain-prompt behavior on fresh cold starts.
    if (
      meta.lastKnownState === 'signed-out' ||
      (!meta.connectionId && meta.lastKnownState !== 'plan-usage-off' && meta.lastKnownState !== 'connected')
    ) {
      return {
        state: 'signed-out',
        supported: true,
        accountEmail: meta.maskedEmail,
        ...(lastRevocationConfirmed !== undefined ? { remoteRevocationConfirmed: lastRevocationConfirmed } : {}),
      };
    }

    if (meta.connectionId) {
      const storedConnection = options.store.get<Connection>(TABLE.connection, meta.connectionId);
      if (
        storedConnection
          ? storedConnection.removed || storedConnection.disconnected || !storedConnection.secretId
          : options.store.list<Connection>(TABLE.connection).length > 0
      ) {
        return {
          state: 'signed-out',
          supported: true,
          accountEmail: meta.maskedEmail,
          ...(lastRevocationConfirmed !== undefined ? { remoteRevocationConfirmed: lastRevocationConfirmed } : {}),
        };
      }
    }

    const state: ChatGptSignInState =
      meta.lastKnownState === 'plan-usage-off' || meta.planUsageEnabled === false ? 'plan-usage-off' : 'connected';

    return {
      state,
      supported: true,
      connectionId: meta.connectionId,
      accountEmail: meta.maskedEmail,
      planUsageEnabled: state === 'connected',
      ...(lastModelCount !== undefined ? { modelCount: lastModelCount } : {}),
    };
  }

  async function emitState(): Promise<ChatGptSignInSnapshot> {
    const snapshot = await buildSnapshot();
    options.onStateChange?.(snapshot);
    return snapshot;
  }

  async function startSignIn(input: { consent?: boolean } = {}): Promise<ChatGptSignInSnapshot> {
    if (!(await isSafeStorageAvailable())) {
      return { state: 'unsupported', supported: false };
    }
    if (activeSession && !activeSession.settled) {
      return buildSnapshot();
    }

    transientError = undefined;
    lastRevocationConfirmed = undefined;
    const meta = readMeta();
    const discovery = await discoverOidc();

    const verifier = base64Url(randomBytes(32));
    const challenge = base64Url(createHash('sha256').update(verifier).digest());
    const state = base64Url(randomBytes(16));
    const nonce = base64Url(randomBytes(16));
    const sessionId = randomUUID();
    const abort = new AbortController();

    let resolveCode!: (code: string) => void;
    let rejectCode!: (error: Error) => void;
    const waitForCode = new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const errParam = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      if (!returnedState || !safeEqual(returnedState, state)) {
        res
          .writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          .end(callbackHtml(false, 'Invalid callback parameters.'));
        // Do NOT abort the active login session on stray/prefetched/mismatched requests.
        return;
      }
      if (errParam) {
        res
          .writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          .end(callbackHtml(false, 'Authorization was declined. You can close this tab and retry in TideHand.'));
        rejectCode(new HostError('MODEL_AUTH_FAILED'));
        return;
      }
      if (!code) {
        res
          .writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          .end(callbackHtml(false, 'Invalid callback parameters.'));
        return;
      }
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(callbackHtml(true, 'Authorization received. Return to TideHand to finish setup.'));
      resolveCode(code);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new HostError('MODEL_AUTH_FAILED');
    }
    const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

    const authUrl = new URL(discovery.authorization_endpoint);
    const registeredClientId = meta.clientId || CHATGPT_SIWC_DYNAMIC_CLIENT_ID;
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', registeredClientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', CHATGPT_SIWC_SCOPES);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    if (registeredClientId === CHATGPT_SIWC_DYNAMIC_CLIENT_ID) {
      authUrl.searchParams.set('agent_name_hint', 'TideHand');
      authUrl.searchParams.set('ext_agent_host_id', meta.extAgentHostId);
    }
    if (input.consent) {
      authUrl.searchParams.set('prompt', 'consent');
    }

    const wasConnectedBeforeAttempt = meta.lastKnownState === 'connected' || meta.lastKnownState === 'plan-usage-off';
    const session: ActiveSiwcSession = {
      sessionId,
      state,
      nonce,
      verifier,
      redirectUri,
      authUrl: authUrl.toString(),
      consent: input.consent === true,
      abort,
      server,
      resolveCode,
      rejectCode,
      settled: false,
      createdAt: now(),
    };
    activeSession = session;

    const timer = setTimeout(() => {
      if (!session.settled) {
        abort.abort();
        rejectCode(new HostError('MODEL_OAUTH_EXPIRED'));
      }
    }, LOGIN_TIMEOUT_MS);
    timer.unref?.();

    const finishCleanup = () => {
      session.settled = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      if (activeSession?.sessionId === session.sessionId) {
        activeSession = undefined;
      }
    };

    void waitForCode
      .then(async (code) => {
        if (abort.signal.aborted) throw new HostError('MODEL_LOGIN_CANCELLED');

        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: registeredClientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        if (registeredClientId === CHATGPT_SIWC_DYNAMIC_CLIENT_ID) {
          form.set('ext_agent_host_id', meta.extAgentHostId);
        }

        const tokenRes = await fetchImpl(discovery.token_endpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: form.toString(),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
        });
        if (!tokenRes.ok) throw new HostError('MODEL_AUTH_FAILED');
        const tokenBody = record(await tokenRes.json());
        const accessToken = str(tokenBody.access_token);
        const idToken = str(tokenBody.id_token);
        if (!accessToken || !idToken) throw new HostError('MODEL_AUTH_FAILED');

        const assignedClientId = str(tokenBody.client_id) ?? registeredClientId;
        if (meta.clientId && assignedClientId !== meta.clientId) {
          throw new HostError('MODEL_ACCOUNT_MISMATCH');
        }

        const identity = await verifyIdToken({
          idToken,
          expectedIssuer: discovery.issuer,
          expectedClientId: assignedClientId,
          expectedNonce: nonce,
          jwksUri: discovery.jwks_uri,
          signal: abort.signal,
        });

        // Anti-account-swap guard when re-authorizing an existing client registration.
        if (meta.verifiedSub && identity.sub !== meta.verifiedSub) {
          throw new HostError('MODEL_ACCOUNT_MISMATCH');
        }

        const scope = str(tokenBody.scope) ?? '';
        const scopeGranted = hasDirectPlanScope(scope);
        const probe = scopeGranted
          ? await probeModelsWithToken(accessToken, abort.signal)
          : { ok: false, planUsageDisabled: true, models: [] };

        const planUsageEnabled = scopeGranted && !probe.planUsageDisabled;
        const expiresIn =
          typeof tokenBody.expires_in === 'number' && Number.isFinite(tokenBody.expires_in)
            ? tokenBody.expires_in
            : undefined;
        const masked = maskAccountEmail(identity.email) ?? meta.maskedEmail;

        const blob: ChatGptSiwcTokenBlob = {
          access_token: accessToken,
          refresh_token: str(tokenBody.refresh_token),
          id_token: idToken,
          expires_at: expiresIn ? now() + expiresIn * 1000 : undefined,
          obtained_at: now(),
          scope,
          sub: identity.sub,
          email: identity.email,
          clientId: assignedClientId,
          tokenEndpoint: discovery.token_endpoint,
          revocationEndpoint: discovery.revocation_endpoint,
          planUsageEnabled,
        };

        // Persist-before-use invariant: encrypt and write tokens before updating connection/state.
        await persistTokenBlob(meta.secretId, blob);

        let connectionId = meta.connectionId;
        if (planUsageEnabled && options.onConnected) {
          const committed = await options.onConnected({
            accountEmail: identity.email,
            maskedEmail: masked,
            verifiedSub: identity.sub,
            secretId: meta.secretId,
            models: probe.models,
            planUsageEnabled: true,
          });
          connectionId = committed.connectionId;
          lastModelCount = committed.modelCount;
        }

        writeMeta({
          clientId: assignedClientId,
          verifiedSub: identity.sub,
          maskedEmail: masked,
          connectionId,
          planUsageEnabled,
          lastKnownState: planUsageEnabled ? 'connected' : 'plan-usage-off',
        });
        transientError = undefined;
      })
      .catch((err) => {
        const code = err instanceof HostError ? err.code : 'MODEL_AUTH_FAILED';
        transientError = code;
        if (code !== 'MODEL_LOGIN_CANCELLED' && code !== 'MODEL_ACCOUNT_MISMATCH') {
          writeMeta({
            lastKnownState: wasConnectedBeforeAttempt
              ? 'temporarily-unavailable'
              : (meta.lastKnownState ?? 'signed-out'),
          });
        }
      })
      .finally(() => {
        finishCleanup();
        void emitState();
      });

    options.onAuthUrl?.(session.authUrl);
    return emitState();
  }

  /**
   * Manual firewall fallback: allows pasting the full redirected loopback URL
   * (`http://127.0.0.1:<port>/callback?code=...&state=...`) when local loopback
   * redirects are blocked by a VPN or browser security policy.
   */
  async function submitCallbackUrl(rawUrl: string): Promise<ChatGptSignInSnapshot> {
    if (!activeSession || activeSession.settled) {
      throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new HostError('INVALID_FIELD', { field: 'callbackUrl' });
    }
    const errParam = parsed.searchParams.get('error');
    if (errParam) {
      activeSession.rejectCode(new HostError('MODEL_AUTH_FAILED'));
      await new Promise((r) => setTimeout(r, 20));
      return buildSnapshot();
    }
    const code = parsed.searchParams.get('code');
    const returnedState = parsed.searchParams.get('state');
    if (!code || !returnedState || !safeEqual(returnedState, activeSession.state)) {
      throw new HostError('MODEL_AUTH_FAILED');
    }
    activeSession.resolveCode(code);
    // Allow token exchange microtask/network work to start; caller can poll or await status.
    const deadline = now() + 5_000;
    while (activeSession && !activeSession.settled && now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return buildSnapshot();
  }

  function cancelSignIn(): ChatGptSignInSnapshot {
    if (activeSession && !activeSession.settled) {
      activeSession.abort.abort();
      activeSession.rejectCode(new HostError('MODEL_LOGIN_CANCELLED'));
      activeSession.settled = true;
      activeSession.server?.close();
      activeSession.server?.closeAllConnections?.();
      activeSession = undefined;
    }
    const meta = readMeta();
    return {
      state: meta.lastKnownState ?? 'signed-out',
      supported: true,
      connectionId: meta.connectionId,
      accountEmail: meta.maskedEmail,
      planUsageEnabled: meta.planUsageEnabled,
    };
  }

  /**
   * Resolves credentials for SIWC connections with single-flight, persist-before-use
   * token rotation. Distinguishes terminal refresh errors (`needs-sign-in`) from
   * transient outages (`temporarily-unavailable`, preserving tokens).
   */
  async function resolveCredentials(
    secretId: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<Credentials | undefined> {
    if (!(await isSafeStorageAvailable())) {
      throw new HostError('KEYCHAIN_UNAVAILABLE');
    }
    const stored = await readTokenBlob(secretId);
    if (!stored) return undefined;
    const { blob } = stored;

    const needsRefresh =
      opts.forceRefresh === true || (blob.expires_at !== undefined && blob.expires_at - now() <= REFRESH_MARGIN_MS);

    if (!needsRefresh) {
      return { apiKey: blob.access_token };
    }

    if (!blob.refresh_token) {
      if (opts.forceRefresh) {
        await options.secrets.remove(secretId);
        const meta = readMeta();
        writeMeta({ lastKnownState: 'needs-sign-in', planUsageEnabled: false });
        await options.onAuthLost?.(meta.connectionId);
        transientError = 'MODEL_AUTH_REQUIRED';
        void emitState();
        throw new HostError('MODEL_AUTH_REQUIRED');
      }
      return { apiKey: blob.access_token };
    }

    let flight = inflightRefresh.get(secretId);
    if (!flight) {
      flight = (async () => {
        const res = await fetchImpl(blob.tokenEndpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: blob.refresh_token!,
            client_id: blob.clientId,
          }).toString(),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }).catch(() => undefined);

        if (!res) {
          // Network/timeout outage: preserve existing credentials and mark temporarily unavailable.
          transientError = 'MODEL_ENDPOINT_FAILED';
          writeMeta({ lastKnownState: 'temporarily-unavailable' });
          void emitState();
          throw new HostError('MODEL_ENDPOINT_FAILED');
        }

        const body = record(await res.json().catch(() => ({})));
        if (!res.ok) {
          const errCode = str(body.error)?.toLowerCase() ?? '';
          if (TERMINAL_REFRESH_ERRORS.has(errCode) || res.status === 401) {
            await options.secrets.remove(secretId);
            const meta = readMeta();
            writeMeta({ lastKnownState: 'needs-sign-in', planUsageEnabled: false });
            await options.onAuthLost?.(meta.connectionId);
            transientError = errCode || 'MODEL_AUTH_REQUIRED';
            void emitState();
            throw new HostError('MODEL_AUTH_REQUIRED');
          }
          // Transient 5xx / 429: keep stored credentials intact!
          transientError = errCode || `HTTP_${res.status}`;
          writeMeta({ lastKnownState: 'temporarily-unavailable' });
          void emitState();
          throw new HostError('MODEL_ENDPOINT_FAILED');
        }

        const nextAccess = str(body.access_token);
        if (!nextAccess) {
          transientError = 'MODEL_PROTOCOL_ERROR';
          writeMeta({ lastKnownState: 'temporarily-unavailable' });
          void emitState();
          throw new HostError('MODEL_PROTOCOL_ERROR');
        }

        const nextExpiresIn =
          typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
        const nextScope = str(body.scope) ?? blob.scope;
        const nextBlob: ChatGptSiwcTokenBlob = {
          ...blob,
          access_token: nextAccess,
          refresh_token: str(body.refresh_token) ?? blob.refresh_token,
          id_token: str(body.id_token) ?? blob.id_token,
          expires_at: nextExpiresIn ? now() + nextExpiresIn * 1000 : blob.expires_at,
          obtained_at: now(),
          scope: nextScope,
          planUsageEnabled: nextScope ? hasDirectPlanScope(nextScope) : blob.planUsageEnabled,
        };

        // Persist-before-use: never return rotated token until encrypted persistence succeeds.
        try {
          await persistTokenBlob(secretId, nextBlob);
        } catch {
          transientError = 'KEYCHAIN_UNAVAILABLE';
          writeMeta({ lastKnownState: 'temporarily-unavailable' });
          void emitState();
          throw new HostError('KEYCHAIN_UNAVAILABLE');
        }

        transientError = undefined;
        writeMeta({
          planUsageEnabled: nextBlob.planUsageEnabled,
          lastKnownState: nextBlob.planUsageEnabled ? 'connected' : 'plan-usage-off',
        });
        void emitState();
        return { apiKey: nextAccess };
      })().finally(() => {
        inflightRefresh.delete(secretId);
      });
      inflightRefresh.set(secretId, flight);
    }
    return flight;
  }

  /**
   * Signs out: attempts remote RFC 7009 token revocation, unconditionally removes local
   * encrypted tokens, marks the connection disconnected, and retains non-secret registration
   * (`clientId`, `verifiedSub`, `extAgentHostId`, `maskedEmail`) for smooth re-auth.
   */
  async function signOut(opts: { forgetAccount?: boolean } = {}): Promise<ChatGptSignInSnapshot> {
    cancelSignIn();
    const meta = readMeta();
    let remoteRevocationConfirmed = false;

    try {
      const stored = await readTokenBlob(meta.secretId);
      const revocationEndpoint = stored?.blob.revocationEndpoint;
      if (stored && revocationEndpoint && isAllowedEndpointUrl(revocationEndpoint, allowLoopback)) {
        const tokenToRevoke = stored.blob.refresh_token ?? stored.blob.access_token;
        const res = await fetchImpl(revocationEndpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token: tokenToRevoke,
            client_id: stored.blob.clientId,
          }).toString(),
          signal: AbortSignal.timeout(8_000),
        }).catch(() => undefined);
        remoteRevocationConfirmed = Boolean(res && (res.ok || res.status === 200));
      }
    } catch {
      remoteRevocationConfirmed = false;
    }

    await options.secrets.remove(meta.secretId).catch(() => {});
    await options.onSignedOut?.(meta.connectionId);
    lastRevocationConfirmed = remoteRevocationConfirmed;
    transientError = undefined;
    writeMeta({
      planUsageEnabled: false,
      lastKnownState: 'signed-out',
      ...(opts.forgetAccount === true
        ? {
            clientId: undefined,
            verifiedSub: undefined,
            maskedEmail: undefined,
            connectionId: undefined,
          }
        : {}),
    });
    return emitState();
  }

  function close(): void {
    cancelSignIn();
  }

  return {
    presetId: CHATGPT_SIWC_PRESET_ID,
    status: buildSnapshot,
    startSignIn,
    submitCallbackUrl,
    cancelSignIn,
    resolveCredentials,
    signOut,
    close,
  };
}

export type ChatGptSiwcService = ReturnType<typeof createChatGptSiwcService>;
