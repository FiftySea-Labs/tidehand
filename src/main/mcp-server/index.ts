import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { HostError, type Data, type Handlers, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createLocalAgentApi, type LocalAgentApiHooks } from '../local-agent';
import { OWNER_PRINCIPAL_ID, resolveOriginPrincipalId } from '../remote/acl';
import { executeOutboundMcpTool, listToolsForGrant, type OutboundMcpServerHooks } from './tools';
import {
  ALL_OUTBOUND_MCP_SCOPES,
  type OutboundMcpDiscoveryDocument,
  type OutboundMcpGrantPublic,
  type OutboundMcpGrantRecord,
  type OutboundMcpScope,
  type OutboundMcpSettings,
  type OutboundMcpStateView,
} from './types';

const SETTINGS_TABLE = STORE_TABLES.mcp_outbound_settings;
const GRANTS_TABLE = STORE_TABLES.mcp_outbound_grants;
const SETTINGS_ID = 'outbound-mcp-server';
const DEFAULT_PREFERRED_PORT = 28_420;
const MAX_BODY_BYTES = 512 * 1024;
const BODY_READ_TIMEOUT_MS = 10_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';
const LAST_USED_TOUCH_MS = 60_000;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function generateMcpToken(): { token: string; prefix: string; hash: string } {
  const secret = randomBytes(24).toString('base64url');
  const token = `th_mcp_${secret}`;
  return { token, prefix: token.slice(0, 14), hash: sha256Hex(token) };
}

function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  return /^127\.0\.0\.1(:\d+)?$/.test(trimmed) || /^localhost(:\d+)?$/.test(trimmed);
}

function assertOwnerCaller(input: Data | undefined): void {
  const origin =
    input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const principalId = resolveOriginPrincipalId(origin);
  if (principalId !== OWNER_PRINCIPAL_ID) {
    throw new HostError('FORBIDDEN', { resource: 'outbound_mcp' });
  }
}

function toPublicGrant(record: OutboundMcpGrantRecord): OutboundMcpGrantPublic {
  const { tokenHash: _hidden, ...pub } = record;
  return pub;
}

function normalizeScopes(raw: unknown): OutboundMcpScope[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HostError('INVALID_FIELD', { field: 'scopes' });
  }
  const out: OutboundMcpScope[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !(ALL_OUTBOUND_MCP_SCOPES as readonly string[]).includes(item)) {
      throw new HostError('INVALID_FIELD', { field: 'scopes' });
    }
    const scope = item as OutboundMcpScope;
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

function normalizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() && item.trim().length <= 180) {
      const clean = item.trim();
      if (!out.includes(clean)) out.push(clean);
    }
  }
  return out;
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

async function readBoundedBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy(new HostError('REQUEST_TIMEOUT'));
  }, BODY_READ_TIMEOUT_MS);
  timer.unref();
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > MAX_BODY_BYTES) throw new HostError('PAYLOAD_TOO_LARGE');
      chunks.push(buf);
    }
  } catch (err) {
    if (timedOut) throw new HostError('REQUEST_TIMEOUT');
    if (err instanceof HostError) throw err;
    throw new HostError('INVALID_INPUT');
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createOutboundMcpServer(
  store: Store,
  runs: Runs,
  root: string,
  hooks: OutboundMcpServerHooks,
  options?: { appVersion?: string; now?: () => number },
) {
  const now = options?.now ?? Date.now;
  const appVersion = options?.appVersion ?? '0.1.27';
  const discoveryDir = join(root, 'mcp-server');
  const discoveryPath = join(discoveryDir, 'discovery.json');
  const rateWindows = new Map<string, number[]>();

  let server: Server | null = null;
  let boundPort: number | undefined;

  function readSettings(): OutboundMcpSettings {
    const existing = store.get<OutboundMcpSettings>(SETTINGS_TABLE, SETTINGS_ID);
    if (existing) return existing;
    return {
      id: SETTINGS_ID,
      enabled: false,
      preferredPort: DEFAULT_PREFERRED_PORT,
      version: 1,
      updatedAt: now(),
    };
  }

  function writeDiscovery(port: number): void {
    mkdirSync(discoveryDir, { recursive: true, mode: 0o700 });
    const doc: OutboundMcpDiscoveryDocument = {
      version: 1,
      pid: process.pid,
      url: `http://127.0.0.1:${port}/mcp`,
      port,
      startedAt: now(),
    };
    const tmp = `${discoveryPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, discoveryPath);
    try {
      chmodSync(discoveryPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  }

  function removeDiscovery(): void {
    try {
      rmSync(discoveryPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }

  function authenticateRequest(req: IncomingMessage): OutboundMcpGrantRecord | null {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
    const token = auth.slice('Bearer '.length).trim();
    if (!token.startsWith('th_mcp_')) return null;
    const hashed = sha256Hex(token);
    const ts = now();
    const grants = store.list<OutboundMcpGrantRecord>(GRANTS_TABLE);
    for (const grant of grants) {
      if (grant.revoked) continue;
      if (grant.expiresAt !== null && grant.expiresAt <= ts) continue;
      if (safeEqualHex(grant.tokenHash, hashed)) {
        if (!grant.lastUsedAt || ts - grant.lastUsedAt >= LAST_USED_TOUCH_MS) {
          store.put<OutboundMcpGrantRecord>(GRANTS_TABLE, { ...grant, lastUsedAt: ts });
        }
        return grant;
      }
    }
    return null;
  }

  function checkRateLimit(grant: OutboundMcpGrantRecord): boolean {
    const ts = now();
    const windowStart = ts - 60_000;
    const stamps = (rateWindows.get(grant.id) ?? []).filter((t) => t > windowStart);
    if (stamps.length >= grant.rateLimitPerMinute) {
      rateWindows.set(grant.id, stamps);
      return false;
    }
    stamps.push(ts);
    rateWindows.set(grant.id, stamps);
    return true;
  }

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      writeJson(res, 403, { error: 'HOST_NOT_ALLOWED' });
      return;
    }
    if (req.headers.origin !== undefined) {
      writeJson(res, 403, { error: 'ORIGIN_NOT_ALLOWED' });
      return;
    }
    const urlPath = (req.url ?? '/').split('?')[0];
    if (urlPath !== '/mcp') {
      writeJson(res, 404, { error: 'NOT_FOUND' });
      return;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }

    const grant = authenticateRequest(req);
    if (!grant) {
      writeJson(res, 401, { error: 'UNAUTHORIZED' });
      return;
    }
    if (!checkRateLimit(grant)) {
      writeJson(res, 429, { error: 'RATE_LIMITED' });
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBoundedBody(req);
    } catch (err) {
      if (err instanceof HostError && err.code === 'PAYLOAD_TOO_LARGE') {
        writeJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      if (err instanceof HostError && err.code === 'REQUEST_TIMEOUT') {
        writeJson(res, 408, { error: 'REQUEST_TIMEOUT' });
        return;
      }
      writeJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    let rpc: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Data };
    try {
      rpc = JSON.parse(bodyText) as typeof rpc;
    } catch {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!rpc || typeof rpc !== 'object' || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      writeJson(res, 400, { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const id = rpc.id ?? null;

    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202, { 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (rpc.method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (rpc.method === 'initialize') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'tidehand', version: appVersion },
        },
      });
      return;
    }

    if (rpc.method === 'tools/list') {
      const tools = listToolsForGrant(grant).map((spec) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations,
      }));
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools } });
      return;
    }

    if (rpc.method === 'tools/call') {
      const params = rpc.params && typeof rpc.params === 'object' ? rpc.params : {};
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      const rawArgs = params.arguments;
      const meta = params._meta && typeof params._meta === 'object' ? (params._meta as Data) : undefined;
      const progressToken = meta?.progressToken;
      const acceptHeader = String(req.headers.accept ?? '').toLowerCase();
      // Streamable HTTP compatibility rule: ONLY open SSE stream when progressToken is provided
      // AND Accept includes text/event-stream; otherwise return direct application/json.
      const useSse = progressToken !== undefined && acceptHeader.includes('text/event-stream');

      const controller = new AbortController();
      const onClose = () => controller.abort();
      req.once('close', onClose);
      res.once('close', onClose);

      let sseStarted = false;
      const writeSseEvent = (payload: unknown) => {
        if (res.writableEnded) return;
        if (!sseStarted) {
          sseStarted = true;
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-content-type-options': 'nosniff',
          });
        }
        res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      };

      try {
        const resultData = await executeOutboundMcpTool({
          store,
          runs,
          hooks,
          grant,
          toolName,
          rawArgs,
          signal: controller.signal,
          onProgress: useSse
            ? ({ message }) => {
                writeSseEvent({
                  jsonrpc: '2.0',
                  method: 'notifications/progress',
                  params: { progressToken, progress: 0, message },
                });
              }
            : undefined,
        });
        const responseEnvelope = {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(resultData) }],
            structuredContent: resultData,
          },
        };
        if (useSse) {
          writeSseEvent(responseEnvelope);
          res.end();
        } else {
          writeJson(res, 200, responseEnvelope);
        }
      } catch (err) {
        const code =
          err instanceof HostError && err.code === 'FORBIDDEN_SCOPE'
            ? -32003
            : err instanceof HostError && err.code === 'FORBIDDEN'
              ? -32003
              : -32000;
        const message = err instanceof HostError ? err.code : err instanceof Error ? err.message : 'TOOL_CALL_FAILED';
        const errEnvelope = { jsonrpc: '2.0', id, error: { code, message } };
        if (useSse) {
          writeSseEvent(errEnvelope);
          res.end();
        } else {
          writeJson(res, 200, errEnvelope);
        }
      } finally {
        req.off('close', onClose);
        res.off('close', onClose);
      }
      return;
    }

    writeJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }

  async function startListening(preferredPort: number): Promise<number> {
    if (server && boundPort !== undefined) return boundPort;
    const srv = createServer((req, res) => {
      void handleHttpRequest(req, res).catch(() => {
        writeJson(res, 500, { error: 'INTERNAL_ERROR' });
      });
    });

    const listenOn = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          srv.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          srv.off('error', onError);
          const addr = srv.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        };
        srv.once('error', onError);
        srv.once('listening', onListening);
        srv.listen(port, '127.0.0.1');
      });

    let actualPort: number;
    try {
      actualPort = await listenOn(preferredPort);
    } catch {
      actualPort = await listenOn(0);
    }
    server = srv;
    boundPort = actualPort;
    writeDiscovery(actualPort);
    return actualPort;
  }

  async function stopListening(): Promise<void> {
    const srv = server;
    server = null;
    boundPort = undefined;
    removeDiscovery();
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  function resolveOutboundMcpShimPath(): string {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (typeof resourcesPath === 'string' && resourcesPath.trim()) {
      const packaged = join(resourcesPath, 'cli', 'tidehand-mcp.mjs');
      if (existsSync(packaged)) return packaged;
    }
    const devCandidate = resolve(process.cwd(), 'resources', 'cli', 'tidehand-mcp.mjs');
    if (existsSync(devCandidate)) return devCandidate;
    return resourcesPath ? join(resourcesPath, 'cli', 'tidehand-mcp.mjs') : devCandidate;
  }

  function getState(): OutboundMcpStateView {
    const settings = readSettings();
    const grants = store
      .list<OutboundMcpGrantRecord>(GRANTS_TABLE)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(toPublicGrant);
    return {
      enabled: settings.enabled,
      running: Boolean(server && boundPort !== undefined),
      ...(boundPort !== undefined ? { port: boundPort, url: `http://127.0.0.1:${boundPort}/mcp` } : {}),
      preferredPort: settings.preferredPort,
      discoveryPath,
      shimPath: resolveOutboundMcpShimPath(),
      version: settings.version,
      grants,
    };
  }

  const handlers: Handlers = {
    'outboundMcp.getState': (input) => {
      assertOwnerCaller(input);
      return getState();
    },
    'outboundMcp.setEnabled': async (input) => {
      assertOwnerCaller(input);
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_FIELD', { field: 'enabled' });
      const prev = readSettings();
      const preferredPort =
        typeof input.preferredPort === 'number' &&
        Number.isInteger(input.preferredPort) &&
        input.preferredPort >= 0 &&
        input.preferredPort <= 65_535
          ? input.preferredPort
          : prev.preferredPort;
      const next: OutboundMcpSettings = {
        ...prev,
        enabled: input.enabled,
        preferredPort,
        version: prev.version + 1,
        updatedAt: now(),
      };
      store.put(SETTINGS_TABLE, next);
      if (next.enabled) {
        await startListening(next.preferredPort);
      } else {
        await stopListening();
      }
      hooks.onChange?.();
      return getState();
    },
    'outboundMcp.createGrant': (input) => {
      assertOwnerCaller(input);
      const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : '';
      if (!name) throw new HostError('INVALID_FIELD', { field: 'name' });
      const scopes = normalizeScopes(input.scopes);
      const maxConcurrentRuns =
        typeof input.maxConcurrentRuns === 'number' && Number.isInteger(input.maxConcurrentRuns)
          ? Math.max(1, Math.min(8, input.maxConcurrentRuns))
          : 2;
      const rateLimitPerMinute =
        typeof input.rateLimitPerMinute === 'number' && Number.isInteger(input.rateLimitPerMinute)
          ? Math.max(1, Math.min(300, input.rateLimitPerMinute))
          : 30;
      const expiresAt =
        input.expiresAt === null || input.expiresAt === undefined
          ? null
          : typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) && input.expiresAt > now()
            ? Math.floor(input.expiresAt)
            : (() => {
                throw new HostError('INVALID_FIELD', { field: 'expiresAt' });
              })();

      const projectExcludedSubdirs: Record<string, string[]> = {};
      if (input.projectExcludedSubdirs && typeof input.projectExcludedSubdirs === 'object') {
        for (const [pid, subs] of Object.entries(input.projectExcludedSubdirs as Record<string, unknown>)) {
          if (Array.isArray(subs)) {
            projectExcludedSubdirs[pid] = subs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
          }
        }
      }

      const { token, prefix, hash } = generateMcpToken();
      const ts = now();
      const record: OutboundMcpGrantRecord = {
        id: randomUUID(),
        name,
        tokenPrefix: prefix,
        tokenHash: hash,
        scopes,
        allBots: input.allBots === true,
        botIds: normalizeIdList(input.botIds),
        allProjects: input.allProjects === true,
        projectIds: normalizeIdList(input.projectIds),
        projectExcludedSubdirs,
        allFlows: input.allFlows === true,
        flowIds: normalizeIdList(input.flowIds),
        maxConcurrentRuns,
        rateLimitPerMinute,
        ...(typeof input.dailyTokenLimit === 'number' && input.dailyTokenLimit > 0
          ? { dailyTokenLimit: Math.floor(input.dailyTokenLimit) }
          : {}),
        ...(typeof input.monthlyUsdCap === 'number' && input.monthlyUsdCap > 0
          ? { monthlyUsdCap: input.monthlyUsdCap }
          : {}),
        expiresAt,
        revoked: false,
        createdAt: ts,
        updatedAt: ts,
      };
      store.put(GRANTS_TABLE, record);
      hooks.onChange?.();
      return {
        grant: toPublicGrant(record),
        token,
        ...(boundPort !== undefined ? { url: `http://127.0.0.1:${boundPort}/mcp` } : {}),
      };
    },
    'outboundMcp.revokeGrant': (input) => {
      assertOwnerCaller(input);
      const grantId = typeof input.grantId === 'string' ? input.grantId.trim() : '';
      const existing = grantId ? store.get<OutboundMcpGrantRecord>(GRANTS_TABLE, grantId) : undefined;
      if (!existing) throw new HostError('NOT_FOUND', { grantId });
      const updated: OutboundMcpGrantRecord = { ...existing, revoked: true, updatedAt: now() };
      store.put(GRANTS_TABLE, updated);
      hooks.onChange?.();
      return toPublicGrant(updated);
    },
    'outboundMcp.deleteGrant': (input) => {
      assertOwnerCaller(input);
      const grantId = typeof input.grantId === 'string' ? input.grantId.trim() : '';
      const existing = grantId ? store.get<OutboundMcpGrantRecord>(GRANTS_TABLE, grantId) : undefined;
      if (!existing) throw new HostError('NOT_FOUND', { grantId });
      store.remove(GRANTS_TABLE, grantId);
      rateWindows.delete(grantId);
      hooks.onChange?.();
      return { deleted: true, grantId };
    },
  };

  return {
    handlers,
    getState,
    async startIfEnabled(): Promise<void> {
      const settings = readSettings();
      if (settings.enabled) {
        await startListening(settings.preferredPort);
      }
    },
    async close(): Promise<void> {
      await stopListening();
    },
  };
}

export function createHostLocalAndMcpServers(
  store: Store,
  runs: Runs,
  root: string,
  domains: {
    submitChannelMessage?: LocalAgentApiHooks['submitBotMessage'];
    startFlowWithOrigin?: LocalAgentApiHooks['startFlow'];
    dispatchWebhook?: LocalAgentApiHooks['dispatchWebhook'];
    wakeWait?: LocalAgentApiHooks['wakeWait'];
    searchProjectForMcp?: OutboundMcpServerHooks['searchProject'];
  },
  maskText: (s: string) => string,
  onChange: () => void,
) {
  const localApi = createLocalAgentApi(store, runs, root, {
    submitBotMessage: (p) => {
      if (!domains.submitChannelMessage) throw new HostError('ACTION_UNSUPPORTED');
      return domains.submitChannelMessage(p);
    },
    startFlow: (input, origin) => {
      if (!domains.startFlowWithOrigin) throw new HostError('ACTION_UNSUPPORTED');
      return domains.startFlowWithOrigin(input, origin);
    },
    dispatchWebhook: (input) => {
      if (!domains.dispatchWebhook) throw new HostError('ACTION_UNSUPPORTED');
      return domains.dispatchWebhook(input);
    },
    wakeWait: (input) => {
      if (!domains.wakeWait) throw new HostError('ACTION_UNSUPPORTED');
      return domains.wakeWait(input);
    },
    onChange,
  });
  const outboundMcp = createOutboundMcpServer(store, runs, root, {
    submitBotMessage: (p) => {
      if (!domains.submitChannelMessage) throw new HostError('ACTION_UNSUPPORTED');
      return domains.submitChannelMessage(p);
    },
    startFlow: (input, origin) => {
      if (!domains.startFlowWithOrigin) throw new HostError('ACTION_UNSUPPORTED');
      return domains.startFlowWithOrigin(input, origin);
    },
    ...(domains.searchProjectForMcp ? { searchProject: domains.searchProjectForMcp } : {}),
    maskText,
    onChange,
  });
  return {
    handlers: { ...localApi.handlers, ...outboundMcp.handlers },
    startIfEnabled: () => Promise.all([localApi.startIfEnabled(), outboundMcp.startIfEnabled()]).then(() => undefined),
    close: () => Promise.allSettled([localApi.close(), outboundMcp.close()]).then(() => undefined),
  };
}
