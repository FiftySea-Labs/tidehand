import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { HostError, type Data } from '../../shared/host';
import {
  dispatchSafeMcpFetch,
  fetchSameOriginSafe,
  isLoopbackHostname,
  MCP_PREVALIDATED_FETCH,
  normalizeRemoteMcpUrl,
  readBoundedText,
  type PreValidatedMcpFetch,
  type SafeMcpEndpointOptions,
} from './mcp-http';
import { isIP } from 'node:net';
import {
  isCloudMetadataIp,
  isLocalHostname,
  isLoopbackIp,
  isPrivateOrReservedIp,
  type DnsLookupFn,
  type ValidatedPublicUrl,
} from './net-guard';

export interface OAuthSecrets {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export type OAuthTokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export interface StoredOAuthGrant {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: OAuthTokenEndpointAuthMethod;
  issuer: string;
  scope?: string;
  allowLoopback?: boolean;
}

export interface StoredOAuthDcrClient {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
  requestedAuthMethod?: OAuthTokenEndpointAuthMethod;
  issuer: string;
  redirectUri: string;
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
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
  issuer: string;
  resourceUrl: string;
  allowLoopback: boolean;
  oauthRef: string;
  listener: Server;
  timer: NodeJS.Timeout;
  done: Promise<void>;
}

const DEFAULT_CALLBACK_PORT = 28417;
const FLOW_TTL_MS = 10 * 60_000;
const TOKEN_SKEW_MS = 60_000;
const MAX_OAUTH_BODY = 256 * 1024;
const dcrClientSecretKey = (serverId: string) => `mcp-oauth-client:${serverId}`;

/**
 * Negotiates the OAuth token endpoint authentication method from Authorization
 * Server metadata: prefers public PKCE (`none`) when supported or unspecified,
 * otherwise selects `client_secret_post` before `client_secret_basic`.
 */
export function selectTokenEndpointAuthMethod(supported?: readonly string[]): OAuthTokenEndpointAuthMethod {
  if (!supported || supported.length === 0 || supported.includes('none')) return 'none';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  return 'none';
}

/**
 * Encodes an OAuth Basic credential component strictly per RFC 6749 §2.3.1
 * (`application/x-www-form-urlencoded`: spaces as `+`, `!()*'` percent-encoded).
 */
function encodeOAuthFormComponent(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Builds headers and x-www-form-urlencoded body for OAuth token exchange/refresh
 * supporting `client_secret_basic`, `client_secret_post`, and public `none` clients.
 */
export function buildTokenRequest(
  method: OAuthTokenEndpointAuthMethod | undefined,
  params: {
    clientId: string;
    clientSecret?: string;
    formFields: Record<string, string>;
  },
): { headers: Record<string, string>; body: string } {
  const form = new URLSearchParams(params.formFields);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (method === 'client_secret_basic' && params.clientSecret) {
    const encodedId = encodeOAuthFormComponent(params.clientId);
    const encodedSecret = encodeOAuthFormComponent(params.clientSecret);
    headers.Authorization = `Basic ${Buffer.from(`${encodedId}:${encodedSecret}`, 'utf8').toString('base64')}`;
  } else {
    form.set('client_id', params.clientId);
    if (params.clientSecret) {
      form.set('client_secret', params.clientSecret);
    }
  }
  return { headers, body: form.toString() };
}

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

function validateOAuthEndpoint(raw: unknown, allowLoopback: boolean): string {
  if (typeof raw !== 'string') throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HostError('MCP_OAUTH_DISCOVERY_FAILED');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  const loopback = isLoopbackHostname(parsed.hostname);
  if (loopback && !allowLoopback) {
    throw new HostError('MCP_OAUTH_DISCOVERY_FAILED', { reason: 'LOOPBACK_NOT_ALLOWED' });
  }
  if (isIP(host)) {
    if (isCloudMetadataIp(host)) {
      throw new HostError('MCP_OAUTH_DISCOVERY_FAILED', { reason: 'CLOUD_METADATA_IP' });
    }
    if (isPrivateOrReservedIp(host) && !(allowLoopback && isLoopbackIp(host))) {
      throw new HostError('MCP_OAUTH_DISCOVERY_FAILED', { reason: 'PRIVATE_IP' });
    }
  } else if (isLocalHostname(host) && !(allowLoopback && (host === 'localhost' || host.endsWith('.localhost')))) {
    throw new HostError('MCP_OAUTH_DISCOVERY_FAILED', { reason: 'LOCAL_HOSTNAME' });
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback && allowLoopback)) {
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
  fetchImpl?: typeof fetch,
  options?: SafeMcpEndpointOptions,
): Promise<{ ok: boolean; status: number; data?: Data }> {
  const response = await fetchSameOriginSafe(url, init, fetchImpl, options);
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
  tokenEndpointAuthMethodsSupported?: string[];
}

export async function discoverMcpOAuth(
  mcpUrl: string,
  fetchImpl?: typeof fetch,
  options?: { lookupImpl?: DnsLookupFn },
): Promise<OAuthDiscoveryResult> {
  const { upstreamUrl } = normalizeRemoteMcpUrl(mcpUrl);
  const parsedMcp = new URL(upstreamUrl);
  const allowLoopback = isLoopbackHostname(parsedMcp.hostname);
  const endpointOptions: SafeMcpEndpointOptions = {
    allowLoopback,
    ...(options?.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
  };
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
      endpointOptions,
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
      const validCandidate = validateOAuthEndpoint(candidate, allowLoopback);
      const res = await fetchJson(
        validCandidate,
        { method: 'GET', headers: { accept: 'application/json' } },
        fetchImpl,
        endpointOptions,
      );
      if (
        res.ok &&
        res.data &&
        Array.isArray(res.data.authorization_servers) &&
        typeof res.data.authorization_servers[0] === 'string'
      ) {
        authServerBase = validateOAuthEndpoint(res.data.authorization_servers[0], allowLoopback);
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
      const res = await fetchJson(
        candidate,
        { method: 'GET', headers: { accept: 'application/json' } },
        fetchImpl,
        endpointOptions,
      );
      if (!res.ok || !res.data) continue;
      const authorizationEndpoint = validateOAuthEndpoint(res.data.authorization_endpoint, allowLoopback);
      const tokenEndpoint = validateOAuthEndpoint(res.data.token_endpoint, allowLoopback);
      if (
        Array.isArray(res.data.code_challenge_methods_supported) &&
        !res.data.code_challenge_methods_supported.includes('S256')
      ) {
        throw new HostError('MCP_OAUTH_PKCE_UNSUPPORTED');
      }
      const registrationEndpoint =
        typeof res.data.registration_endpoint === 'string'
          ? validateOAuthEndpoint(res.data.registration_endpoint, allowLoopback)
          : undefined;
      const issuer = typeof res.data.issuer === 'string' ? res.data.issuer : authServerBase;
      const scopesSupported =
        resourceScopes ??
        (Array.isArray(res.data.scopes_supported)
          ? res.data.scopes_supported.filter((s): s is string => typeof s === 'string')
          : undefined);
      const tokenEndpointAuthMethodsSupported = Array.isArray(res.data.token_endpoint_auth_methods_supported)
        ? res.data.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === 'string')
        : undefined;
      return {
        issuer,
        authorizationEndpoint,
        tokenEndpoint,
        registrationEndpoint,
        scopesSupported,
        ...(tokenEndpointAuthMethodsSupported ? { tokenEndpointAuthMethodsSupported } : {}),
      };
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
    private readonly fetchImpl?: typeof fetch,
    private readonly preferredPort = DEFAULT_CALLBACK_PORT,
    private readonly lookupImpl?: DnsLookupFn,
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
    const allowLoopback = isLoopbackHostname(new URL(upstreamUrl).hostname);
    const endpointOptions: SafeMcpEndpointOptions = {
      allowLoopback,
      ...(this.lookupImpl ? { lookupImpl: this.lookupImpl } : {}),
    };
    const discovered = await discoverMcpOAuth(
      upstreamUrl,
      this.fetchImpl,
      this.lookupImpl ? { lookupImpl: this.lookupImpl } : undefined,
    );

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
      const negotiatedAuthMethod = selectTokenEndpointAuthMethod(discovered.tokenEndpointAuthMethodsSupported);
      let tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod = negotiatedAuthMethod;

      if (clientId) {
        if (clientSecret && tokenEndpointAuthMethod === 'none') {
          const supported = discovered.tokenEndpointAuthMethodsSupported;
          tokenEndpointAuthMethod =
            supported?.includes('client_secret_basic') && !supported.includes('client_secret_post')
              ? 'client_secret_basic'
              : 'client_secret_post';
        }
      } else {
        const cachedRaw = await this.secrets.get(dcrClientSecretKey(params.serverId)).catch(() => undefined);
        if (cachedRaw) {
          try {
            const cached = JSON.parse(cachedRaw) as Partial<StoredOAuthDcrClient>;
            const cachedMethod = cached.tokenEndpointAuthMethod;
            const validCachedMethod =
              cachedMethod === 'none' ||
              cachedMethod === 'client_secret_post' ||
              cachedMethod === 'client_secret_basic';
            const cachedSecret =
              typeof cached.clientSecret === 'string' && cached.clientSecret ? cached.clientSecret : undefined;
            const supportedMethods = discovered.tokenEndpointAuthMethodsSupported;
            const methodAllowedByAs =
              !supportedMethods ||
              supportedMethods.length === 0 ||
              (validCachedMethod && supportedMethods.includes(cachedMethod));
            const hasRequiredSecret = cachedMethod === 'none' || Boolean(cachedSecret);
            const methodReusable =
              validCachedMethod &&
              hasRequiredSecret &&
              (cachedMethod === negotiatedAuthMethod ||
                (cached.requestedAuthMethod === negotiatedAuthMethod && methodAllowedByAs));
            if (
              typeof cached.clientId === 'string' &&
              cached.clientId &&
              cached.issuer === discovered.issuer &&
              cached.redirectUri === redirectUri &&
              methodReusable
            ) {
              clientId = cached.clientId;
              clientSecret = cachedSecret;
              tokenEndpointAuthMethod = cachedMethod;
            }
          } catch {
            // Ignore malformed cached DCR client metadata and re-register cleanly.
          }
        }
      }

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
              token_endpoint_auth_method: negotiatedAuthMethod,
            }),
          },
          this.fetchImpl,
          endpointOptions,
        );
        if (!registered.ok || typeof registered.data?.client_id !== 'string') {
          throw new HostError('MCP_OAUTH_CLIENT_REQUIRED');
        }
        clientId = registered.data.client_id;
        if (typeof registered.data.client_secret === 'string' && registered.data.client_secret) {
          clientSecret = registered.data.client_secret;
        }
        const returnedMethod = registered.data.token_endpoint_auth_method;
        tokenEndpointAuthMethod =
          returnedMethod === 'none' ||
          returnedMethod === 'client_secret_post' ||
          returnedMethod === 'client_secret_basic'
            ? returnedMethod
            : negotiatedAuthMethod;
        const dcrRecord: StoredOAuthDcrClient = {
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          tokenEndpointAuthMethod,
          requestedAuthMethod: negotiatedAuthMethod,
          issuer: discovered.issuer,
          redirectUri,
        };
        await this.secrets.set(dcrClientSecretKey(params.serverId), JSON.stringify(dcrRecord));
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
        tokenEndpointAuthMethod,
        issuer: discovered.issuer,
        resourceUrl: upstreamUrl,
        allowLoopback,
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
    if (flow?.state.status !== 'pending') {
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
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        .end(renderResultHtml(false, 'Authorization was cancelled or denied.'));
      this.flows.delete(flow.state.serverId);
      resolveDone();
      return;
    }

    try {
      const tokenReq = buildTokenRequest(flow.tokenEndpointAuthMethod, {
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        formFields: {
          grant_type: 'authorization_code',
          code,
          redirect_uri: flow.state.redirectUri,
          code_verifier: flow.verifier,
          resource: flow.resourceUrl,
        },
      });
      const tokenRes = await fetchJson(
        flow.tokenEndpoint,
        {
          method: 'POST',
          headers: tokenReq.headers,
          body: tokenReq.body,
        },
        this.fetchImpl,
        {
          allowLoopback: flow.allowLoopback,
          ...(this.lookupImpl ? { lookupImpl: this.lookupImpl } : {}),
        },
      );
      if (!tokenRes.ok || typeof tokenRes.data?.access_token !== 'string') {
        if (tokenRes.data?.error === 'invalid_client') {
          await this.secrets!.remove(dcrClientSecretKey(flow.state.serverId)).catch(() => {
            // Best-effort eviction of stale dynamically registered client.
          });
        }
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
        tokenEndpointAuthMethod: flow.tokenEndpointAuthMethod,
        issuer: flow.issuer,
        scope: typeof tokenRes.data.scope === 'string' ? tokenRes.data.scope : undefined,
        allowLoopback: flow.allowLoopback,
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
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        .end(renderResultHtml(true, 'Authorization succeeded. You can return to TideHand.'));
    } catch {
      flow.state.status = 'error';
      flow.state.error = 'MCP_OAUTH_TOKEN_FAILED';
      this.onStateChange?.(flow.state.serverId, { oauthStatus: 'error', oauthLastError: 'MCP_OAUTH_TOKEN_FAILED' });
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        .end(renderResultHtml(false, 'Could not complete token exchange. Please retry from TideHand.'));
    } finally {
      this.flows.delete(flow.state.serverId);
      resolveDone();
    }
  }

  async getValidAccessToken(
    serverId: string,
    oauthRef: string | undefined,
    forceRefresh = false,
    allowLoopbackOverride?: boolean,
    failedAccessToken?: string,
  ): Promise<string> {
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
    // Skip redundant refresh when another concurrent request already rotated the stored token
    // past the stale `failedAccessToken` that triggered this 401 retry.
    if (forceRefresh && failedAccessToken && grant.accessToken && grant.accessToken !== failedAccessToken && isFresh) {
      return grant.accessToken;
    }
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
      const tokenReq = buildTokenRequest(grant.tokenEndpointAuthMethod, {
        clientId: grant.clientId,
        clientSecret: grant.clientSecret,
        formFields: {
          grant_type: 'refresh_token',
          refresh_token: grant.refreshToken!,
        },
      });
      const res = await fetchJson(
        grant.tokenEndpoint,
        {
          method: 'POST',
          headers: tokenReq.headers,
          body: tokenReq.body,
        },
        this.fetchImpl,
        {
          allowLoopback: allowLoopbackOverride ?? grant.allowLoopback ?? false,
          ...(this.lookupImpl ? { lookupImpl: this.lookupImpl } : {}),
        },
      );
      if (!res.ok || typeof res.data?.access_token !== 'string') {
        const errCode = typeof res.data?.error === 'string' ? res.data.error : '';
        if (errCode === 'invalid_client') {
          await this.secrets!.remove(dcrClientSecretKey(serverId)).catch(() => {
            // Best-effort eviction of stale dynamically registered client.
          });
        }
        if (errCode === 'invalid_grant' || errCode === 'invalid_client' || res.status === 400 || res.status === 401) {
          await this.secrets!.remove(oauthRef).catch(() => {
            // Best-effort cleanup of expired OAuth grant.
          });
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

  async clearDcrClient(serverId: string): Promise<void> {
    if (!this.secrets) return;
    await this.secrets.remove(dcrClientSecretKey(serverId)).catch(() => {
      // Best-effort cleanup of cached DCR client on server removal.
    });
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

export interface AuthorizedMcpTarget {
  serverId: string;
  upstreamUrl: string;
  authKind: 'none' | 'headers' | 'oauth';
  headers: Record<string, string>;
  oauthRef?: string;
}

/**
 * Zero-hop in-process authenticated fetch wrapper for HTTP MCP servers.
 * Injects secret headers and OAuth bearer tokens strictly inside the host
 * process with case-insensitive header merging, validates same-origin against
 * the configured upstream URL before dispatching, retries once with a forced
 * OAuth token refresh on HTTP 401, and enforces same-origin redirect safety
 * without spinning up a localhost proxy.
 */
export function createAuthorizedMcpFetch(
  resolveTarget: () => Promise<AuthorizedMcpTarget | undefined>,
  oauth: McpOAuthManager,
  fetchImpl?: typeof fetch,
  options?: { lookupImpl?: DnsLookupFn },
): typeof fetch {
  const execute = async (
    input: string | URL | Request,
    init?: RequestInit,
    preValidated?: ValidatedPublicUrl,
  ): Promise<Response> => {
    const target = await resolveTarget();
    if (!target) {
      throw new HostError('MCP_SERVER_CHANGED');
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let requestOrigin: string;
    let upstreamUrlParsed: URL;
    try {
      requestOrigin = new URL(url).origin;
      upstreamUrlParsed = new URL(target.upstreamUrl);
    } catch {
      throw new HostError('MCP_SERVER_CHANGED');
    }
    if (requestOrigin !== upstreamUrlParsed.origin) {
      throw new HostError('MCP_SERVER_CHANGED');
    }
    const allowLoopback = isLoopbackHostname(upstreamUrlParsed.hostname);
    const endpointOptions: SafeMcpEndpointOptions = {
      allowLoopback,
      ...(options?.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
    };
    const callerHandlesRedirects = init?.redirect === 'manual';
    const initialPreValidated =
      preValidated &&
      preValidated.url.origin === upstreamUrlParsed.origin &&
      (allowLoopback || !isLoopbackHostname(preValidated.url.hostname))
        ? preValidated
        : undefined;

    let lastAccessToken: string | undefined;
    const sendOnce = async (forceRefresh: boolean, failedAccessToken?: string): Promise<Response> => {
      const mergedHeaders = new Headers(input instanceof Request ? input.headers : undefined);
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          mergedHeaders.set(key, value);
        });
      }
      for (const [key, value] of Object.entries(target.headers)) {
        mergedHeaders.set(key, value);
      }
      if (target.authKind === 'oauth') {
        const token = await oauth.getValidAccessToken(
          target.serverId,
          target.oauthRef,
          forceRefresh,
          allowLoopback,
          failedAccessToken,
        );
        lastAccessToken = token;
        mergedHeaders.set('Authorization', `Bearer ${token}`);
      }
      const nextInit: RequestInit = {
        ...init,
        headers: mergedHeaders,
      };
      if (callerHandlesRedirects) {
        // Reuse the caller's validated endpoint on the initial attempt to avoid double DNS lookup,
        // while forcing a fresh DNS-aware SSRF check on 401 token-refresh retries.
        return dispatchSafeMcpFetch(
          url,
          nextInit,
          fetchImpl,
          endpointOptions,
          forceRefresh ? undefined : initialPreValidated,
        );
      }
      return fetchSameOriginSafe(url, nextInit, fetchImpl, endpointOptions);
    };

    let response = await sendOnce(false);
    if (response.status === 401 && target.authKind === 'oauth') {
      const failedToken = lastAccessToken;
      await response.body?.cancel().catch(() => {});
      response = await sendOnce(true, failedToken);
    }
    return response;
  };

  const wrapped: PreValidatedMcpFetch = (input, init) => execute(input, init);
  wrapped[MCP_PREVALIDATED_FETCH] = (url, init, preValidated) => execute(url, init, preValidated);
  return wrapped;
}
