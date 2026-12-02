import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import { HostError, type Data, type Handlers, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { bool, id, optionalText, terminal, text, version } from '../domains/common';
import {
  ALL_LOCAL_API_SCOPES,
  type LocalApiClientPublic,
  type LocalApiClientRecord,
  type LocalApiDiscoveryDocument,
  type LocalApiPendingRequestView,
  type LocalApiScope,
  type LocalApiSettings,
} from './types';

const SETTINGS_ID = 'local-agent-api';
const SETTINGS_TABLE = 'local_api_settings';
const CLIENTS_TABLE = 'local_api_clients';
const MAX_BODY_BYTES = 1024 * 1024;
const PENDING_TTL_MS = 120_000;
const MAX_PENDING_REQUESTS = 8;
const MAX_ACTIVE_CLIENTS = 32;

interface PendingAuthRequest {
  requestId: string;
  appName: string;
  bundleId?: string;
  scopes: LocalApiScope[];
  pollTokenHash: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  createdAt: number;
  expiresAt: number;
  clientId?: string;
  tokenPrefix?: string;
  oneTimeToken?: string;
}

export interface LocalAgentApiHooks {
  submitBotMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string };
  startFlow(input: Data, origin: Data): { runId: string };
  dispatchWebhook?(input: Data): Promise<Data> | Data;
  wakeWait?(input: Data): Data;
  onChange?(): void;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function generateBearerToken(): { token: string; prefix: string; hash: string } {
  const secret = randomBytes(24).toString('base64url');
  const token = `th_app_${secret}`;
  return {
    token,
    prefix: token.slice(0, 14),
    hash: sha256Hex(token),
  };
}

function normalizeScopes(raw: unknown): LocalApiScope[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new HostError('INVALID_FIELD', { field: 'scopes' });
  const out: LocalApiScope[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !(ALL_LOCAL_API_SCOPES as readonly string[]).includes(item)) {
      throw new HostError('INVALID_FIELD', { field: 'scopes' });
    }
    const scope = item as LocalApiScope;
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  return /^127\.0\.0\.1(:\d+)?$/.test(trimmed) || /^localhost(:\d+)?$/.test(trimmed);
}

function writeJson(res: ServerResponse, status: number, body: Data): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

const BODY_READ_TIMEOUT_MS = 10_000;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

async function readRawBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs: number = BODY_READ_TIMEOUT_MS,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy(new HostError('REQUEST_TIMEOUT'));
  }, timeoutMs);
  timer.unref();
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) throw new HostError('PAYLOAD_TOO_LARGE');
      chunks.push(buf);
    }
  } catch (error) {
    if (timedOut) throw new HostError('REQUEST_TIMEOUT');
    if (error instanceof HostError) throw error;
    throw new HostError('INVALID_INPUT');
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw new HostError('REQUEST_TIMEOUT');
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: IncomingMessage, timeoutMs: number = BODY_READ_TIMEOUT_MS): Promise<Data> {
  const raw = await readRawBody(req, MAX_BODY_BYTES, timeoutMs);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HostError('INVALID_INPUT');
    return parsed as Data;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('INVALID_INPUT');
  }
}

function publicClient(row: LocalApiClientRecord): LocalApiClientPublic {
  return {
    id: row.id,
    version: row.version,
    appName: row.appName,
    bundleId: row.bundleId,
    scopes: row.scopes,
    tokenPrefix: row.tokenPrefix,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/**
 * Pure-local loopback Local Agent API v1 server (F26).
 * Binds strictly to 127.0.0.1 with an atomic 0o600 discovery file, desktop-approved
 * app authorization, SHA-256 hashed per-app bearer tokens, and strict run isolation.
 */
export function createLocalAgentApi(store: Store, runs: Runs, profileRoot: string, hooks: LocalAgentApiHooks) {
  const discoveryDir = join(profileRoot, 'local-agent');
  const discoveryPath = join(discoveryDir, 'discovery.json');
  const pendingRequests = new Map<string, PendingAuthRequest>();
  const activeStreams = new Map<string, Set<ServerResponse>>();
  const lastUsedWriteAt = new Map<string, number>();

  let server: Server | undefined;
  let port = 0;
  let instance = '';
  let startedAt = 0;

  function settings(): LocalApiSettings {
    return (
      store.get<LocalApiSettings>(SETTINGS_TABLE, SETTINGS_ID) ?? {
        id: SETTINGS_ID,
        version: 0,
        enabled: false,
        updatedAt: 0,
      }
    );
  }

  function pruneExpiredPending(now = Date.now()): void {
    for (const [reqId, item] of pendingRequests) {
      if (item.status === 'pending' && now >= item.expiresAt) {
        item.status = 'expired';
      }
      if (now >= item.expiresAt + 60_000) {
        pendingRequests.delete(reqId);
      }
    }
  }

  function listActiveClients(): LocalApiClientRecord[] {
    return store
      .list<LocalApiClientRecord>(CLIENTS_TABLE)
      .filter((row) => !row.revoked)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  function writeDiscoveryFile(): void {
    mkdirSync(discoveryDir, { recursive: true, mode: 0o700 });
    const doc: LocalApiDiscoveryDocument = {
      protocol: 1,
      product: 'TideHand',
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      instance,
      pid: process.pid,
      startedAt,
    };
    const tmpPath = `${discoveryPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(doc, null, 2), { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, discoveryPath);
  }

  function removeDiscoveryFile(): void {
    try {
      rmSync(discoveryPath, { force: true });
    } catch {
      // Ignore cleanup errors if already removed.
    }
  }

  function closeStreamsForClient(clientId?: string): void {
    if (clientId) {
      const streams = activeStreams.get(clientId);
      if (!streams) return;
      for (const stream of streams) {
        try {
          stream.end();
        } catch {
          /* ignore */
        }
      }
      activeStreams.delete(clientId);
      return;
    }
    for (const streams of activeStreams.values()) {
      for (const stream of streams) {
        try {
          stream.end();
        } catch {
          /* ignore */
        }
      }
    }
    activeStreams.clear();
  }

  function authenticate(req: IncomingMessage, requiredScopes: readonly LocalApiScope[]): LocalApiClientRecord {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) throw new HostError('UNAUTHORIZED');
    const rawToken = auth.slice('Bearer '.length).trim();
    if (!rawToken || !rawToken.startsWith('th_app_')) throw new HostError('UNAUTHORIZED');
    const hash = sha256Hex(rawToken);
    const match = store
      .list<LocalApiClientRecord>(CLIENTS_TABLE)
      .find((row) => !row.revoked && safeEqualHex(row.tokenHash, hash));
    if (!match) throw new HostError('UNAUTHORIZED');
    const hasScope = requiredScopes.some((scope) => match.scopes.includes(scope));
    if (!hasScope) throw new HostError('FORBIDDEN_SCOPE');
    const now = Date.now();
    const prevWrite = lastUsedWriteAt.get(match.id) ?? match.lastUsedAt ?? 0;
    if (now - prevWrite >= LAST_USED_TOUCH_INTERVAL_MS) {
      lastUsedWriteAt.set(match.id, now);
      store.put<LocalApiClientRecord>(CLIENTS_TABLE, { ...match, lastUsedAt: now });
    }
    return match;
  }

  function getOwnedRun(clientId: string, runId: string): Run {
    const run = runs.get(runId);
    if (!run || run.request.origin?.kind !== 'local_api' || run.request.origin?.clientId !== clientId) {
      throw new HostError('RUN_NOT_FOUND');
    }
    return run;
  }

  function serializeRun(run: Run): Data {
    return {
      id: run.id,
      status: run.status,
      text: run.text,
      error: run.error,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      executor: run.request.executor,
    };
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      writeJson(res, 403, { error: 'HOST_NOT_ALLOWED' });
      return;
    }
    if (req.headers.origin) {
      writeJson(res, 403, { error: 'ORIGIN_NOT_ALLOWED' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port || 80}`);
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (method === 'GET' && pathname === '/v1/health') {
        writeJson(res, 200, { ok: true, protocol: 1, product: 'TideHand', instance });
        return;
      }

      const webhookMatch = /^\/webhooks\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (method === 'POST' && webhookMatch) {
        if (!hooks.dispatchWebhook) {
          writeJson(res, 501, { error: 'WEBHOOKS_UNAVAILABLE' });
          return;
        }
        const rawBody = await readRawBody(req, 524_288);
        const signature =
          (typeof req.headers['x-tidehand-signature'] === 'string' ? req.headers['x-tidehand-signature'] : undefined) ??
          (typeof req.headers['webhook-signature'] === 'string' ? req.headers['webhook-signature'] : undefined) ??
          (typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : undefined);
        const timestamp =
          (typeof req.headers['x-tidehand-timestamp'] === 'string' ? req.headers['x-tidehand-timestamp'] : undefined) ??
          (typeof req.headers['webhook-timestamp'] === 'string' ? req.headers['webhook-timestamp'] : undefined);
        const webhookIdHeader = typeof req.headers['webhook-id'] === 'string' ? req.headers['webhook-id'] : undefined;
        const deliveryId =
          (typeof req.headers['x-tidehand-delivery-id'] === 'string'
            ? req.headers['x-tidehand-delivery-id']
            : undefined) ??
          webhookIdHeader ??
          (typeof req.headers['x-github-delivery'] === 'string' ? req.headers['x-github-delivery'] : undefined);
        const eventType =
          (typeof req.headers['x-tidehand-event'] === 'string' ? req.headers['x-tidehand-event'] : undefined) ??
          (typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'] : undefined);
        const waitId = url.searchParams.get('waitId') ?? undefined;
        const result = await hooks.dispatchWebhook({
          id: webhookMatch[1]!,
          rawBody,
          signature,
          timestamp,
          webhookIdHeader,
          deliveryId,
          eventType,
          waitId,
          enqueue: true,
        });
        const status = result.deduplicated === true || result.filtered === true ? 200 : 202;
        writeJson(res, status, result);
        return;
      }

      const waitWakeMatch = /^\/v1\/waits\/([A-Za-z0-9_-]+)\/wake$/.exec(pathname);
      if (method === 'POST' && waitWakeMatch) {
        authenticate(req, ['runs:write']);
        if (!hooks.wakeWait) {
          writeJson(res, 501, { error: 'WAITS_UNAVAILABLE' });
          return;
        }
        const body = await readJsonBody(req);
        const result = hooks.wakeWait({
          waitId: waitWakeMatch[1]!,
          summary: body.summary,
          payload: body.payload,
          exitCode: body.exitCode,
          sourceLabel: body.sourceLabel,
        });
        writeJson(res, result.woken ? 202 : 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/v1/authorize') {
        pruneExpiredPending();
        const pendingCount = [...pendingRequests.values()].filter((r) => r.status === 'pending').length;
        if (pendingCount >= MAX_PENDING_REQUESTS) {
          writeJson(res, 429, { error: 'AUTHORIZE_QUEUE_FULL' });
          return;
        }
        const body = await readJsonBody(req);
        const appName = text(body.appName, 'appName', 100);
        const bundleId = optionalText(body.bundleId, 'bundleId', 160);
        const scopes = normalizeScopes(body.scopes ?? ALL_LOCAL_API_SCOPES);
        const requestId = id();
        const pollToken = randomBytes(24).toString('base64url');
        const now = Date.now();
        const expiresAt = now + PENDING_TTL_MS;
        pendingRequests.set(requestId, {
          requestId,
          appName,
          bundleId,
          scopes,
          pollTokenHash: sha256Hex(pollToken),
          status: 'pending',
          createdAt: now,
          expiresAt,
        });
        hooks.onChange?.();
        writeJson(res, 202, { requestId, pollToken, status: 'pending', expiresAt });
        return;
      }

      const authPollMatch = /^\/v1\/authorize\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (method === 'GET' && authPollMatch) {
        pruneExpiredPending();
        const reqId = authPollMatch[1]!;
        const pollHeader = typeof req.headers['x-poll-token'] === 'string' ? req.headers['x-poll-token'].trim() : '';
        const pending = pendingRequests.get(reqId);
        if (!pending || !pollHeader || !safeEqualHex(pending.pollTokenHash, sha256Hex(pollHeader))) {
          writeJson(res, 404, { error: 'AUTHORIZE_REQUEST_NOT_FOUND' });
          return;
        }
        if (pending.status === 'approved') {
          const token = pending.oneTimeToken;
          // Erase plaintext token immediately after first successful retrieval.
          pending.oneTimeToken = undefined;
          writeJson(res, 200, {
            status: 'approved',
            clientId: pending.clientId,
            tokenPrefix: pending.tokenPrefix,
            scopes: pending.scopes,
            ...(token ? { token } : {}),
          });
          return;
        }
        writeJson(res, 200, { status: pending.status, expiresAt: pending.expiresAt });
        return;
      }

      if (method === 'GET' && pathname === '/v1/bots') {
        authenticate(req, ['bots:read']);
        const items = store
          .list<Item & { name: string; role: string; archived?: boolean; updatedAt?: number }>('bots')
          .filter((bot) => !bot.archived)
          .map((bot) => ({ id: bot.id, name: bot.name, role: bot.role, updatedAt: bot.updatedAt }));
        writeJson(res, 200, { items });
        return;
      }

      if (method === 'GET' && pathname === '/v1/flows') {
        authenticate(req, ['flows:read']);
        const items = store
          .list<Item & { name: string; goal: string; inputFields?: unknown[]; archived?: boolean; updatedAt?: number }>(
            'flows',
          )
          .filter((flow) => !flow.archived)
          .map((flow) => ({
            id: flow.id,
            name: flow.name,
            goal: flow.goal,
            inputFields: flow.inputFields ?? [],
            updatedAt: flow.updatedAt,
          }));
        writeJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/v1/runs') {
        const client = authenticate(req, ['runs:write']);
        const body = await readJsonBody(req);
        const kind = body.kind === 'flow' ? 'flow' : 'bot';
        const reqId = optionalText(body.requestId, 'requestId', 160) ?? id();
        const origin: Data = {
          kind: 'local_api',
          clientId: client.id,
          appName: client.appName,
        };
        if (kind === 'bot') {
          const botId = text(body.botId, 'botId', 200);
          const prompt = text(body.text, 'text', 32_000);
          const sessionSuffix = optionalText(body.sessionKey, 'sessionKey', 120) ?? 'default';
          const result = hooks.submitBotMessage({
            botId,
            sessionKey: `local_api:${client.id}:${sessionSuffix}`,
            sessionTitle: `${client.appName} · ${sessionSuffix}`,
            requestId: `local_api:${client.id}:${reqId}`,
            text: prompt,
            origin,
          });
          const run = runs.get(result.runId);
          writeJson(res, 202, {
            runId: result.runId,
            sessionId: result.sessionId,
            status: run?.status ?? 'queued',
          });
          return;
        }
        const flowId = text(body.flowId, 'flowId', 200);
        const flowInput = body.input === undefined ? {} : body.input;
        const result = hooks.startFlow(
          { flowId, input: flowInput, requestId: `local_api:${client.id}:${reqId}` },
          origin,
        );
        const run = runs.get(result.runId);
        writeJson(res, 202, { runId: result.runId, status: run?.status ?? 'queued' });
        return;
      }

      const runMatch = /^\/v1\/runs\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (method === 'GET' && runMatch) {
        const client = authenticate(req, ['bots:read', 'runs:write']);
        const run = getOwnedRun(client.id, runMatch[1]!);
        writeJson(res, 200, serializeRun(run));
        return;
      }

      const cancelMatch = /^\/v1\/runs\/([A-Za-z0-9_-]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && cancelMatch) {
        const client = authenticate(req, ['runs:write']);
        const run = getOwnedRun(client.id, cancelMatch[1]!);
        const updated = runs.cancel(run.id);
        writeJson(res, 200, serializeRun(updated));
        return;
      }

      const eventsMatch = /^\/v1\/runs\/([A-Za-z0-9_-]+)\/events$/.exec(pathname);
      if (method === 'GET' && eventsMatch) {
        const client = authenticate(req, ['bots:read', 'runs:write']);
        const run = getOwnedRun(client.id, eventsMatch[1]!);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        let clientStreams = activeStreams.get(client.id);
        if (!clientStreams) {
          clientStreams = new Set();
          activeStreams.set(client.id, clientStreams);
        }
        clientStreams.add(res);

        let lastSeq = 0;
        const sendEvent = (event: string, data: Data) => {
          if (res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const flush = (): boolean => {
          const latest = runs.get(run.id);
          if (!latest) {
            sendEvent('done', { id: run.id, status: 'interrupted' });
            return true;
          }
          const batch = runs.events(run.id, lastSeq, 100);
          for (const ev of batch) {
            lastSeq = Math.max(lastSeq, ev.seq);
            sendEvent(ev.type, { seq: ev.seq, ...ev.payload });
          }
          if (terminal.has(latest.status)) {
            sendEvent('done', serializeRun(latest));
            return true;
          }
          return false;
        };

        sendEvent('run', serializeRun(run));
        if (flush()) {
          clientStreams.delete(res);
          res.end();
          return;
        }

        const timer = setInterval(() => {
          if (res.writableEnded || flush()) {
            clearInterval(timer);
            clientStreams?.delete(res);
            if (!res.writableEnded) res.end();
          }
        }, 80);
        timer.unref();
        req.once('close', () => {
          clearInterval(timer);
          clientStreams?.delete(res);
        });
        return;
      }

      writeJson(res, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      if (error instanceof HostError) {
        const status =
          error.code === 'UNAUTHORIZED' || error.code === 'WEBHOOK_SIGNATURE_INVALID'
            ? 401
            : error.code === 'FORBIDDEN_SCOPE' || error.code === 'WEBHOOK_DISABLED'
              ? 403
              : error.code === 'WEBHOOK_NOT_FOUND' ||
                  error.code === 'WAIT_NOT_FOUND' ||
                  error.code === 'RUN_NOT_FOUND' ||
                  error.code === 'BOT_NOT_FOUND' ||
                  error.code === 'FLOW_NOT_FOUND'
                ? 404
                : error.code === 'REQUEST_TIMEOUT'
                  ? 408
                  : error.code === 'PAYLOAD_TOO_LARGE'
                    ? 413
                    : 400;
        writeJson(res, status, { error: error.code, ...(error.details ? { details: error.details } : {}) });
        return;
      }
      writeJson(res, 500, { error: 'INTERNAL_ERROR' });
    }
  }

  async function startServer(): Promise<void> {
    if (server) return;
    const srv = createServer((req, res) => {
      void handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', reject);
        resolve();
      });
    });
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new HostError('LOCAL_API_START_FAILED');
    }
    server = srv;
    port = addr.port;
    instance = randomBytes(32).toString('base64url');
    startedAt = Date.now();
    writeDiscoveryFile();
  }

  async function stopServer(): Promise<void> {
    closeStreamsForClient();
    removeDiscoveryFile();
    pendingRequests.clear();
    const srv = server;
    server = undefined;
    port = 0;
    instance = '';
    startedAt = 0;
    if (!srv) return;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  function createClientRecord(appName: string, scopes: LocalApiScope[], bundleId?: string) {
    if (listActiveClients().length >= MAX_ACTIVE_CLIENTS) {
      throw new HostError('LOCAL_API_CLIENT_LIMIT');
    }
    const generated = generateBearerToken();
    const record = store.put<LocalApiClientRecord>(CLIENTS_TABLE, {
      id: id(),
      version: 1,
      appName,
      bundleId,
      scopes,
      tokenPrefix: generated.prefix,
      tokenHash: generated.hash,
      revoked: false,
      createdAt: Date.now(),
    });
    return { record, token: generated.token };
  }

  function statusView() {
    pruneExpiredPending();
    const current = settings();
    const pending: LocalApiPendingRequestView[] = [...pendingRequests.values()]
      .filter((item) => item.status === 'pending')
      .map((item) => ({
        requestId: item.requestId,
        appName: item.appName,
        bundleId: item.bundleId,
        scopes: item.scopes,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
      }));
    return {
      enabled: current.enabled,
      version: current.version,
      running: Boolean(server),
      port: server ? port : undefined,
      baseUrl: server ? `http://127.0.0.1:${port}` : undefined,
      discoveryPath,
      instance: server ? instance : undefined,
      pendingRequests: pending,
      clients: listActiveClients().map(publicClient),
    };
  }

  const handlers: Handlers = {
    'localApi.status': () => statusView(),

    'localApi.health': async () => {
      if (!server || !port) {
        return { ok: false, running: false };
      }
      const startedAt = Date.now();
      const baseUrl = `http://127.0.0.1:${port}`;
      const statusCode = await new Promise<number | undefined>((resolve) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/v1/health',
            method: 'GET',
            timeout: 2_000,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.once('timeout', () => {
          req.destroy();
          resolve(undefined);
        });
        req.once('error', () => resolve(undefined));
        req.end();
      });
      return {
        ok: statusCode === 200,
        running: true,
        ...(statusCode !== undefined ? { statusCode } : {}),
        latencyMs: Math.max(1, Date.now() - startedAt),
        baseUrl,
      };
    },

    'localApi.setEnabled': async (input) => {
      const enabled = bool(input.enabled, 'enabled');
      const current = settings();
      store.put<LocalApiSettings>(SETTINGS_TABLE, {
        ...current,
        enabled,
        version: current.version + 1,
        updatedAt: Date.now(),
      });
      if (enabled) await startServer();
      else await stopServer();
      return statusView();
    },

    'localApi.decideRequest': (input) => {
      pruneExpiredPending();
      const requestId = text(input.requestId, 'requestId', 200);
      const decision = input.decision === 'allow' || input.decision === 'deny' ? input.decision : undefined;
      if (!decision) throw new HostError('INVALID_FIELD', { field: 'decision' });
      const pending = pendingRequests.get(requestId);
      if (!pending || pending.status !== 'pending') throw new HostError('AUTHORIZE_REQUEST_NOT_FOUND');

      if (decision === 'deny') {
        pending.status = 'denied';
        return { requestId, status: 'denied' };
      }
      const { record, token } = createClientRecord(pending.appName, pending.scopes, pending.bundleId);
      pending.status = 'approved';
      pending.clientId = record.id;
      pending.tokenPrefix = record.tokenPrefix;
      pending.oneTimeToken = token;
      return { requestId, status: 'approved', client: publicClient(record) };
    },

    'localApi.createToken': (input) => {
      const appName = text(input.appName, 'appName', 100);
      const scopes = normalizeScopes(input.scopes ?? ALL_LOCAL_API_SCOPES);
      const bundleId = optionalText(input.bundleId, 'bundleId', 160);
      const { record, token } = createClientRecord(appName, scopes, bundleId);
      return {
        client: publicClient(record),
        token,
        baseUrl: server ? `http://127.0.0.1:${port}` : undefined,
      };
    },

    'localApi.revokeClient': (input) => {
      const clientId = text(input.clientId ?? input.id, 'clientId', 200);
      const row = store.get<LocalApiClientRecord>(CLIENTS_TABLE, clientId);
      if (!row || row.revoked) throw new HostError('LOCAL_API_CLIENT_NOT_FOUND');
      if (input.expectedVersion !== undefined) version(row, input.expectedVersion);
      store.put<LocalApiClientRecord>(CLIENTS_TABLE, {
        ...row,
        revoked: true,
        revokedAt: Date.now(),
        version: row.version + 1,
      });
      closeStreamsForClient(row.id);
      return { id: row.id, revoked: true };
    },

    'localApi.revokeAll': () => {
      const active = listActiveClients();
      const now = Date.now();
      for (const row of active) {
        store.put<LocalApiClientRecord>(CLIENTS_TABLE, {
          ...row,
          revoked: true,
          revokedAt: now,
          version: row.version + 1,
        });
      }
      closeStreamsForClient();
      return { revoked: active.length };
    },
  };

  async function startIfEnabled(): Promise<void> {
    if (settings().enabled) {
      await startServer().catch(() => {});
    }
  }

  return {
    handlers,
    startIfEnabled,
    close: stopServer,
    statusView,
  };
}
