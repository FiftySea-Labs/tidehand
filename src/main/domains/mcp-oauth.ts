import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { HostError, type Data } from '../../shared/host';
import { fetchSameOriginSafe, isLoopbackHostname, normalizeRemoteMcpUrl, readBoundedText } from './mcp-http';

export interface OAuthSecrets {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface StoredOAuthGrant {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  issuer: string;
  scope?: string;
}

export type OAuthFlowState = {
  flowId: string;
  serverId: string;
  status: 'pending' | 'signed_in' | 'error' | 'cancelled';
  authorizeUrl: string;
  redirectUri: string;
  expiresAt: number;
  error?: string;
};

interface ActiveFlow {
  state: OAuthFlowState;
  oauthState: string;
  verifier: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  issuer: string;
  resourceUrl: string;
  oauthRef: string;
  listener: Server;
  timer: NodeJS.Timeout;
  done: Promise<void>;
}

const DEFAULT_CALLBACK_PORT = 28417;
const FLOW_TTL_MS = 10 * 60_000;
const TOKEN_SKEW_MS = 60_000;
const MAX_OAUTH_BODY = 256 * 1024;
const MAX_PROXY_BODY = 4 * 1024 * 1024;

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function sha256Base64url(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function validateOAuthEndpoint(raw: unknown): string {
  if (typeof raw !== 'string') throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
  }
  if (parsed.username || parsed.password) throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
  return parsed.href;
}

function parseResourceMetadataFromChallenge(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /resource_metadata\s*=\s*"([^"]+)"/i.exec(header);
  return match?.[1];
}

async function fetchJson(
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; data?: Data }> {
  const response = await fetchSameOriginSafe(url, init, fetchImpl);
  const raw = await readBoundedText(response, MAX_OAUTH_BODY);
  if (!raw.trim()) return { ok: response.ok, status: response.status };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: response.ok, status: response.status, data: parsed as Data };
    }
  } catch {
    // Non-JSON error body.
  }
  return { ok: response.ok, status: response.status };
}

function renderResultHtml(ok: boolean, message: string): string {
  const safe = message.replace(
    /[&<>"]/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ?? ch,
  );
  return `<!doctype html><html><head><meta charset="utf-8"><title>TideHand</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f7f5f2;color:#181818;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #e7e2dc;border-radius:20px;padding:28px 32px;max-width:420px;text-align:center}
h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#6a6a6a;margin:0}</style></head>
<body><main><h1>${ok ? 'Connected to TideHand' : 'Authorization Incomplete'}</h1><p>${safe}</p></main></body></html>`;
}

async function listenCallbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  preferredPort = DEFAULT_CALLBACK_PORT,
): Promise<{ server: Server; redirectUri: string }> {
  const tryListen = (port: number) =>
    new Promise<{ server: Server; redirectUri: string }>((resolve, reject) => {
      const server = createServer(handler);
      server.once('error', (error) => {
        server.close();
        reject(error);
      });
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close();
          reject(new HostError('MCP_OAUTH_CALLBACK_FAILED'));
          return;
        }
        resolve({ server, redirectUri: `http://127.0.0.1:${addr.port}/callback` });
      });
    });

  try {
    return await tryListen(preferredPort);
  } catch {
    return await tryListen(0);
  }
}

export interface OAuthDiscoveryResult {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
}

export async function discoverMcpOAuth(mcpUrl: string, fetchImpl: typeof fetch = fetch): Promise<OAuthDiscoveryResult> {
  const { upstreamUrl } = normalizeRemoteMcpUrl(mcpUrl);
  const parsedMcp = new URL(upstreamUrl);
  let resourceMetadataUrl: string | undefined;

  // Step 1: Probe the MCP endpoint to pick up WWW-Authenticate resource_metadata if advertised.
  try {
    const probe = await fetchSameOriginSafe(
      upstreamUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', clientInfo: { name: 'tidehand', version: '0.1' }, capabilities: {} },
        }),
      },
      fetchImpl,
    );
    if (probe.status === 401) {
      resourceMetadataUrl = parseResourceMetadataFromChallenge(probe.headers.get('www-authenticate'));
    }
  } catch {
    // Fall through to well-known discovery.
  }

  // Step 2: Protected Resource Metadata (RFC 9728) -> authorization server origin.
  const prmCandidates = [
    ...(resourceMetadataUrl ? [resourceMetadataUrl] : []),
    `${parsedMcp.origin}/.well-known/oauth-protected-resource${parsedMcp.pathname === '/' ? '' : parsedMcp.pathname}`,
    `${parsedMcp.origin}/.well-known/oauth-protected-resource`,
  ];
  let authServerBase = parsedMcp.origin;
  let resourceScopes: string[] | undefined;
  for (const candidate of prmCandidates) {
    try {
      const validCandidate = validateOAuthEndpoint(candidate);
      const res = await fetchJson(
        validCandidate,
        { method: 'GET', headers: { accept: 'application/json' } },
        fetchImpl,
      );
      if (
        res.ok &&
        res.data &&
        Array.isArray(res.data.authorization_servers) &&
        typeof res.data.authorization_servers[0] === 'string'
      ) {
        authServerBase = validateOAuthEndpoint(res.data.authorization_servers[0]);
        if (Array.isArray(res.data.scopes_supported)) {
          resourceScopes = res.data.scopes_supported.filter((s): s is string => typeof s === 'string');
        }
        break;
      }
    } catch {
      // Try next well-known location.
    }
  }

  // Step 3: Authorization Server Metadata (RFC 8414 / OIDC).
  const authUrl = new URL(authServerBase);
  const authPath = authUrl.pathname.replace(/\/+$/, '');
  const asCandidates = [
    `${authUrl.origin}/.well-known/oauth-authorization-server${authPath}`,
    `${authUrl.origin}/.well-known/openid-configuration${authPath}`,
    `${authUrl.origin}${authPath}/.well-known/oauth-authorization-server`,
  ];
  for (const candidate of asCandidates) {
    try {
      const res = await fetchJson(candidate, { method: 'GET', headers: { accept: 'application/json' } }, fetchImpl);
      if (!res.ok || !res.data) continue;
      const authorizationEndpoint = validateOAuthEndpoint(res.data.authorization_endpoint);
      const tokenEndpoint = validateOAuthEndpoint(res.data.token_endpoint);
      if (
        Array.isArray(res.data.code_challenge_methods_supported) &&
        !res.data.code_challenge_methods_supported.includes('S256')
      ) {
        throw new HostError('MCP_OAUTH_PKCE_UNSUPPORTED');
      }
      const registrationEndpoint =
        typeof res.data.registration_endpoint === 'string'
          ? validateOAuthEndpoint(res.data.registration_endpoint)
          : undefined;
      const issuer = typeof res.data.issuer === 'string' ? res.data.issuer : authServerBase;
      const scopesSupported =
        resourceScopes ??
        (Array.isArray(res.data.scopes_supported)
          ? res.data.scopes_supported.filter((s): s is string => typeof s === 'string')
          : undefined);
      return { issuer, authorizationEndpoint, tokenEndpoint, registrationEndpoint, scopesSupported };
    } catch (error) {
      if (error instanceof HostError && error.code === 'MCP_OAUTH_PKCE_UNSUPPORTED') throw error;
    }
  }
  throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
}

export class McpOAuthManager {
  private readonly flows = new Map<string, ActiveFlow>();
  private readonly refreshes = new Map<string, Promise<string>>();

  constructor(
    private readonly secrets: OAuthSecrets | undefined,
    private readonly onStateChange?: (
      serverId: string,
      patch: { oauthStatus: string; oauthExpiresAt?: number; oauthLastError?: string; oauthRef?: string },
    ) => void,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly preferredPort = DEFAULT_CALLBACK_PORT,
  ) {}

  getFlowStatus(serverId: string): OAuthFlowState | undefined {
    return this.flows.get(serverId)?.state;
  }

  cancelFlow(serverId: string): void {
    const existing = this.flows.get(serverId);
    if (!existing) return;
    clearTimeout(existing.timer);
    existing.listener.close();
    if (existing.state.status === 'pending') {
      existing.state.status = 'cancelled';
    }
    this.flows.delete(serverId);
  }

  async startFlow(params: {
    serverId: string;
    url: string;
    oauthRef: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
  }): Promise<OAuthFlowState> {
    if (!this.secrets) throw new HostError('MCP_SECRET_UNAVAILABLE');
    this.cancelFlow(params.serverId);

    const { upstreamUrl } = normalizeRemoteMcpUrl(params.url);
    const discovered = await discoverMcpOAuth(upstreamUrl, this.fetchImpl);

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const oauthState = base64url(randomBytes(32));
    const verifier = base64url(randomBytes(48));
    const challenge = sha256Base64url(verifier);

    let activeFlow: ActiveFlow | undefined;
    const { server: listener, redirectUri } = await listenCallbackServer((req, res) => {
      void this.handleCallback(req, res, activeFlow, resolveDone);
    }, this.preferredPort);

    try {
      let clientId = params.clientId?.trim();
      let clientSecret = params.clientSecret?.trim() || undefined;

      if (!clientId) {
        if (!discovered.registrationEndpoint) {
          throw new HostError('MCP_OAUTH_CLIENT_REQUIRED');
        }
        const registered = await fetchJson(
          discovered.registrationEndpoint,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              client_name: 'TideHand',
              redirect_uris: [redirectUri],
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
              token_endpoint_auth_method: 'none',
            }),
          },
          this.fetchImpl,
        );
        if (!registered.ok || typeof registered.data?.client_id !== 'string') {
          throw new HostError('MCP_OAUTH_CLIENT_REQUIRED');
        }
        clientId = registered.data.client_id;
        if (typeof registered.data.client_secret === 'string' && registered.data.client_secret) {
          clientSecret = registered.data.client_secret;
        }
      }

      const authorize = new URL(discovered.authorizationEndpoint);
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('client_id', clientId);
      authorize.searchParams.set('redirect_uri', redirectUri);
      authorize.searchParams.set('state', oauthState);
      authorize.searchParams.set('code_challenge', challenge);
      authorize.searchParams.set('code_challenge_method', 'S256');
      authorize.searchParams.set('resource', upstreamUrl);
      const scopes = params.scopes?.length ? params.scopes : discovered.scopesSupported?.slice(0, 12);
      if (scopes?.length) authorize.searchParams.set('scope', scopes.join(' '));

      const flowState: OAuthFlowState = {
        flowId: base64url(randomBytes(16)),
        serverId: params.serverId,
        status: 'pending',
        authorizeUrl: authorize.href,
        redirectUri,
        expiresAt: Date.now() + FLOW_TTL_MS,
      };

      const timer = setTimeout(() => {
        if (flowState.status === 'pending') {
          flowState.status = 'error';
          flowState.error = 'MCP_OAUTH_TIMEOUT';
          this.onStateChange?.(params.serverId, { oauthStatus: 'error', oauthLastError: 'MCP_OAUTH_TIMEOUT' });
        }
        listener.close();
        this.flows.delete(params.serverId);
        resolveDone();
      }, FLOW_TTL_MS);
      timer.unref();

      activeFlow = {
        state: flowState,
        oauthState,
        verifier,
        tokenEndpoint: discovered.tokenEndpoint,
        clientId,
        clientSecret,
        issuer: discovered.issuer,
        resourceUrl: upstreamUrl,
        oauthRef: params.oauthRef,
        listener,
        timer,
        done,
      };
      this.flows.set(params.serverId, activeFlow);
      this.onStateChange?.(params.serverId, {
        oauthStatus: 'pending',
        oauthLastError: undefined,
        oauthRef: params.oauthRef,
      });
      return { ...flowState };
    } catch (error) {
      listener.close();
      throw error;
    }
  }

  private async handleCallback(
    req: IncomingMessage,
    res: ServerResponse,
    flow: ActiveFlow | undefined,
    resolveDone: () => void,
  ): Promise<void> {
    if (!flow || flow.state.status !== 'pending') {
      res.writeHead(410, { 'content-type': 'text/plain' }).end('Expired');
      return;
    }
    const hostHeader = req.headers.host ?? '';
    const hostname = hostHeader.split(':')[0] ?? '';
    if (!isLoopbackHostname(hostname) || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden');
      return;
    }
    const url = new URL(req.url ?? '/', `http://${hostHeader}`);
    if (url.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
      return;
    }
    const returnedState = url.searchParams.get('state') ?? '';
    if (!returnedState || !safeEqual(returnedState, flow.oauthState)) {
      res
        .writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        .end(renderResultHtml(false, 'State mismatch. Please retry from TideHand.'));
      return;
    }

    clearTimeout(flow.timer);
    flow.listener.close();
    const errorParam = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (errorParam || !code) {
      flow.state.status = 'error';
      flow.state.error = 'MCP_OAUTH_DENIED';
      this.onStateChange?.(flow.state.serverId, { oauthStatus: 'error', oauthLastError: 'MCP_OAUTH_DENIED' });
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(renderResultHtml(false, 'Authorization was cancelled or denied.'));
      this.flows.delete(flow.state.serverId);
      resolveDone();
      return;
    }

    try {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: flow.state.redirectUri,
        client_id: flow.clientId,
        code_verifier: flow.verifier,
        resource: flow.resourceUrl,
      });
      if (flow.clientSecret) form.set('client_secret', flow.clientSecret);
      const tokenRes = await fetchJson(
        flow.tokenEndpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: form.toString(),
        },
        this.fetchImpl,
      );
      if (!tokenRes.ok || typeof tokenRes.data?.access_token !== 'string') {
        throw new HostError('MCP_OAUTH_TOKEN_FAILED');
      }
      const expiresIn =
        typeof tokenRes.data.expires_in === 'number' && Number.isFinite(tokenRes.data.expires_in)
          ? tokenRes.data.expires_in
          : undefined;
      const grant: StoredOAuthGrant = {
        accessToken: tokenRes.data.access_token,
        refreshToken: typeof tokenRes.data.refresh_token === 'string' ? tokenRes.data.refresh_token : undefined,
        expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined,
        tokenEndpoint: flow.tokenEndpoint,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        issuer: flow.issuer,
        scope: typeof tokenRes.data.scope === 'string' ? tokenRes.data.scope : undefined,
      };
      await this.secrets!.set(flow.oauthRef, JSON.stringify(grant));
      flow.state.status = 'signed_in';
      this.onStateChange?.(flow.state.serverId, {
        oauthStatus: 'signed_in',
        oauthExpiresAt: grant.expiresAt,
        oauthLastError: undefined,
        oauthRef: flow.oauthRef,
      });
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(renderResultHtml(true, 'Authorization succeeded. You can return to TideHand.'));
    } catch {
      flow.state.status = 'error';
      flow.state.error = 'MCP_OAUTH_TOKEN_FAILED';
      this.onStateChange?.(flow.state.serverId, { oauthStatus: 'error', oauthLastError: 'MCP_OAUTH_TOKEN_FAILED' });
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(renderResultHtml(false, 'Could not complete token exchange. Please retry from TideHand.'));
    } finally {
      this.flows.delete(flow.state.serverId);
      resolveDone();
    }
  }

  async getValidAccessToken(serverId: string, oauthRef: string | undefined, forceRefresh = false): Promise<string> {
    if (!this.secrets || !oauthRef) throw new HostError('MCP_AUTH_REQUIRED');
    const raw = await this.secrets.get(oauthRef);
    if (!raw) throw new HostError('MCP_AUTH_REQUIRED');
    let grant: StoredOAuthGrant;
    try {
      grant = JSON.parse(raw) as StoredOAuthGrant;
    } catch {
      throw new HostError('MCP_AUTH_REQUIRED');
    }
    const isFresh = !grant.expiresAt || grant.expiresAt - TOKEN_SKEW_MS > Date.now();
    if (!forceRefresh && isFresh && grant.accessToken) {
      return grant.accessToken;
    }
    if (!grant.refreshToken) {
      await this.secrets.remove(oauthRef).catch(() => {});
      this.onStateChange?.(serverId, {
        oauthStatus: 'expired',
        oauthExpiresAt: undefined,
        oauthLastError: 'MCP_AUTH_EXPIRED',
      });
      throw new HostError('MCP_AUTH_EXPIRED');
    }

    const inflight = this.refreshes.get(serverId);
    if (inflight) return inflight;

    const refreshWork = (async () => {
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: grant.refreshToken!,
        client_id: grant.clientId,
      });
      if (grant.clientSecret) form.set('client_secret', grant.clientSecret);
      const res = await fetchJson(
        grant.tokenEndpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: form.toString(),
        },
        this.fetchImpl,
      );
      if (!res.ok || typeof res.data?.access_token !== 'string') {
        const errCode = typeof res.data?.error === 'string' ? res.data.error : '';
        if (errCode === 'invalid_grant' || res.status === 400 || res.status === 401) {
          await this.secrets!.remove(oauthRef).catch(() => {});
          this.onStateChange?.(serverId, {
            oauthStatus: 'expired',
            oauthExpiresAt: undefined,
            oauthLastError: 'MCP_AUTH_EXPIRED',
          });
          throw new HostError('MCP_AUTH_EXPIRED');
        }
        throw new HostError('MCP_OAUTH_REFRESH_FAILED');
      }
      const expiresIn =
        typeof res.data.expires_in === 'number' && Number.isFinite(res.data.expires_in)
          ? res.data.expires_in
          : undefined;
      const updated: StoredOAuthGrant = {
        ...grant,
        accessToken: res.data.access_token,
        refreshToken: typeof res.data.refresh_token === 'string' ? res.data.refresh_token : grant.refreshToken,
        expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : grant.expiresAt,
      };
      await this.secrets!.set(oauthRef, JSON.stringify(updated));
      this.onStateChange?.(serverId, {
        oauthStatus: 'signed_in',
        oauthExpiresAt: updated.expiresAt,
        oauthLastError: undefined,
      });
      return updated.accessToken;
    })();

    this.refreshes.set(serverId, refreshWork);
    try {
      return await refreshWork;
    } finally {
      this.refreshes.delete(serverId);
    }
  }

  async signOut(serverId: string, oauthRef: string | undefined): Promise<void> {
    this.cancelFlow(serverId);
    if (oauthRef && this.secrets) {
      await this.secrets.remove(oauthRef).catch(() => {});
    }
    this.onStateChange?.(serverId, { oauthStatus: 'none', oauthExpiresAt: undefined, oauthLastError: undefined });
  }

  close(): void {
    for (const serverId of [...this.flows.keys()]) {
      this.cancelFlow(serverId);
    }
  }
}

export interface ProxyTarget {
  serverId: string;
  upstreamUrl: string;
  authKind: 'none' | 'headers' | 'oauth';
  headers: Record<string, string>;
  oauthRef?: string;
}

/**
 * Localhost reverse proxy for authenticated HTTP MCP servers.
 * Upstream OAuth tokens and secret headers remain inside the host
 * process; callers receive only an executor-scoped HMAC bearer for 127.0.0.1.
 */
export class McpOAuthProxy {
  private readonly secret = randomBytes(32);
  private server?: Server;
  private port?: number;

  constructor(
    private readonly resolveTarget: (routeKey: string) => Promise<ProxyTarget | undefined>,
    private readonly oauth: McpOAuthManager,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  routeKeyFor(serverId: string, accountKey: string): string {
    return createHash('sha256').update(`${serverId}\0${accountKey}`).digest('hex').slice(0, 24);
  }

  private signBearer(routeKey: string, executorKey: string): string {
    return createHmac('sha256', this.secret).update(`${routeKey}\0${executorKey}`).digest('base64url');
  }

  async endpointFor(
    serverId: string,
    accountKey: string,
    executorKey = 'host',
  ): Promise<{ url: string; bearer: string }> {
    const port = await this.ensureStarted();
    const routeKey = this.routeKeyFor(serverId, accountKey);
    const execHash = createHash('sha256').update(executorKey).digest('hex').slice(0, 16);
    return {
      url: `http://127.0.0.1:${port}/mcp/${routeKey}/${execHash}`,
      bearer: this.signBearer(routeKey, execHash),
    };
  }

  private async ensureStarted(): Promise<number> {
    if (this.port) return this.port;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 65_000;
    server.headersTimeout = 15_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new HostError('MCP_PROXY_UNAVAILABLE');
    }
    this.server = server;
    this.port = addr.port;
    return this.port;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (hostHeader !== `127.0.0.1:${this.port}` && hostHeader !== `localhost:${this.port}`) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'FORBIDDEN_HOST' }));
      return;
    }
    const match = /^\/mcp\/([a-f0-9]{24})\/([a-f0-9]{16})$/.exec(req.url ?? '');
    if (!match) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'UNKNOWN_ROUTE' }));
      return;
    }
    const [, routeKey, execHash] = match;
    const authHeader = req.headers.authorization ?? '';
    const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const expected = this.signBearer(routeKey!, execHash!);
    if (!presented || !safeEqual(presented, expected)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'INVALID_BEARER' }));
      return;
    }

    const target = await this.resolveTarget(routeKey!);
    if (!target) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'ROUTE_REVOKED' }));
      return;
    }

    const method = (req.method ?? 'POST').toUpperCase();
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
      return;
    }

    let body: Buffer | undefined;
    let rpcId: unknown = null;
    if (method === 'POST') {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > MAX_PROXY_BODY) {
          res
            .writeHead(413, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }));
          return;
        }
        chunks.push(buf);
      }
      body = Buffer.concat(chunks, total);
      try {
        const parsed = JSON.parse(body.toString('utf8')) as Data;
        if (parsed && typeof parsed === 'object') rpcId = parsed.id ?? null;
      } catch {
        // Forward raw body if not JSON.
      }
    }

    const forwardOnce = async (forceRefresh: boolean): Promise<Response> => {
      const headers: Record<string, string> = {
        accept: (req.headers.accept as string | undefined) ?? 'application/json, text/event-stream',
        'user-agent': 'TideHand/0.1',
        ...target.headers,
      };
      if (method === 'POST') {
        headers['content-type'] = (req.headers['content-type'] as string | undefined) ?? 'application/json';
      }
      if (typeof req.headers['mcp-session-id'] === 'string') {
        headers['mcp-session-id'] = req.headers['mcp-session-id'];
      }
      if (typeof req.headers['mcp-protocol-version'] === 'string') {
        headers['mcp-protocol-version'] = req.headers['mcp-protocol-version'];
      }
      if (typeof req.headers['last-event-id'] === 'string') {
        headers['last-event-id'] = req.headers['last-event-id'];
      }
      if (target.authKind === 'oauth') {
        const token = await this.oauth.getValidAccessToken(target.serverId, target.oauthRef, forceRefresh);
        headers.Authorization = `Bearer ${token}`;
      }
      return fetchSameOriginSafe(
        target.upstreamUrl,
        { method, headers, ...(body !== undefined ? { body: new Uint8Array(body) } : {}) },
        this.fetchImpl,
      );
    };

    try {
      let upstream = await forwardOnce(false);
      if (upstream.status === 401 && target.authKind === 'oauth') {
        await upstream.body?.cancel().catch(() => {});
        try {
          upstream = await forwardOnce(true);
        } catch (refreshError) {
          if (refreshError instanceof HostError) {
            res
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32001, message: refreshError.code } }));
            return;
          }
          throw refreshError;
        }
      }
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => {});
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32001, message: 'MCP_AUTH_REQUIRED' } }));
        return;
      }
      const outHeaders: Record<string, string> = {};
      const upstreamContentType = upstream.headers.get('content-type');
      if (upstreamContentType) outHeaders['content-type'] = upstreamContentType;
      else if (upstream.status !== 204 && upstream.status !== 202) outHeaders['content-type'] = 'application/json';
      const session = upstream.headers.get('mcp-session-id');
      if (session) outHeaders['mcp-session-id'] = session;
      const protocolVersion = upstream.headers.get('mcp-protocol-version');
      if (protocolVersion) outHeaders['mcp-protocol-version'] = protocolVersion;
      const cacheControl = upstream.headers.get('cache-control');
      if (cacheControl) outHeaders['cache-control'] = cacheControl;

      if (upstream.status === 204) {
        await upstream.body?.cancel().catch(() => {});
        res.writeHead(204, outHeaders).end();
        return;
      }

      // Stream text/event-stream responses incrementally so open SSE streams do not stall in the proxy.
      if ((upstreamContentType ?? '').toLowerCase().includes('text/event-stream') && upstream.body) {
        res.writeHead(upstream.status, outHeaders);
        const reader = upstream.body.getReader();
        const abortUpstream = () => {
          void reader.cancel().catch(() => {});
        };
        res.once('close', abortUpstream);
        let streamed = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            streamed += value.byteLength;
            if (streamed > MAX_PROXY_BODY) {
              await reader.cancel().catch(() => {});
              res.destroy();
              return;
            }
            if (!res.writableEnded) res.write(value);
          }
          if (!res.writableEnded) res.end();
        } finally {
          res.off('close', abortUpstream);
          reader.releaseLock();
        }
        return;
      }

      const responseText = await readBoundedText(upstream, MAX_PROXY_BODY);
      res.writeHead(upstream.status, outHeaders).end(responseText);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HostError && (error.code === 'MCP_AUTH_REQUIRED' || error.code === 'MCP_AUTH_EXPIRED')) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32001, message: error.code } }));
        return;
      }
      res
        .writeHead(502, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32603, message: 'MCP_UPSTREAM_UNAVAILABLE' } }),
        );
    }
  }

  close(): void {
    this.server?.closeAllConnections?.();
    this.server?.close();
    this.server = undefined;
    this.port = undefined;
  }
}
