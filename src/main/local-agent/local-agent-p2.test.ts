import { equal, match, ok } from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Data, Item, Models } from '../../shared/host';
import { createDomains } from '../domains';
import type { DomainSecrets } from '../domains/mcp';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createLocalAgentApi } from './index';
import type { LocalApiClientRecord, LocalApiDiscoveryDocument } from './types';

function createMemorySecrets(): DomainSecrets {
  const box = new Map<string, string>();
  return {
    async get(key) {
      return box.get(key);
    },
    async set(key, value) {
      box.set(key, value);
    },
    async remove(key) {
      box.delete(key);
    },
  };
}

function rawHttpRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test('Local Agent API v1: loopback discovery, Host/Origin guards, authorize handshake, SSE, tenant isolation, and revocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-local-api-p2-'));
  const store = openWorkspace(dir);
  const secrets = createMemorySecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, { browserProfileRoot: dir });

  const models: Models = {
    handlers: {},
    async execute(execution) {
      execution.attempt({ model: 'mock' });
      execution.delta('Hello ');
      await new Promise((r) => setTimeout(r, 40));
      execution.delta('from Local API!');
      return { text: 'Hello from Local API!' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  let changeCount = 0;
  const api = createLocalAgentApi(store, runtime.runs, dir, {
    submitBotMessage: (params) => domains.submitChannelMessage(params),
    startFlow: (input, origin) => domains.startFlowWithOrigin(input, origin),
    onChange: () => {
      changeCount++;
    },
  });

  try {
    const bot = domains.handlers['bots.save']!({ name: 'API BOT', role: 'Respond to local apps' }) as Item;
    const task = domains.handlers['flows.save']!({
      name: 'Build Report',
      goal: 'Generate a status report',
      steps: ['Collect data'],
      output: 'Short report',
    }) as Item;

    // 1. Disabled by default; enabling starts loopback server & writes 0o600 discovery.json.
    equal(api.statusView().enabled, false);
    const enabled = (await api.handlers['localApi.setEnabled']!({ enabled: true })) as {
      running: boolean;
      port: number;
      baseUrl: string;
      discoveryPath: string;
      instance: string;
    };
    equal(enabled.running, true);
    ok(enabled.port > 0);
    ok(existsSync(enabled.discoveryPath));
    equal(statSync(enabled.discoveryPath).mode & 0o777, 0o600);
    const discovery = JSON.parse(readFileSync(enabled.discoveryPath, 'utf8')) as LocalApiDiscoveryDocument;
    equal(discovery.protocol, 1);
    equal(discovery.port, enabled.port);
    equal(discovery.instance, enabled.instance);

    // 2. Host & Origin security guards.
    const badHost = await rawHttpRequest(enabled.port, '/v1/health', { headers: { host: 'evil.example:9999' } });
    equal(badHost.status, 403);
    match(badHost.body, /HOST_NOT_ALLOWED/);

    const badOrigin = await rawHttpRequest(enabled.port, '/v1/health', {
      headers: { host: `127.0.0.1:${enabled.port}`, origin: 'https://evil.example' },
    });
    equal(badOrigin.status, 403);
    match(badOrigin.body, /ORIGIN_NOT_ALLOWED/);

    const healthRes = await fetch(`${enabled.baseUrl}/v1/health`);
    equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Data;
    equal(health.product, 'TideHand');

    // 3. External app POST /v1/authorize -> desktop approval -> one-time token delivery (SHA-256 only in SQLite).
    const authInit = await fetch(`${enabled.baseUrl}/v1/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appName: 'Raycast Extension', scopes: ['bots:read', 'runs:write'] }),
    });
    equal(authInit.status, 202);
    const authInitBody = (await authInit.json()) as { requestId: string; pollToken: string; status: string };
    equal(authInitBody.status, 'pending');
    ok(changeCount >= 1);

    // Polling before approval stays pending.
    const beforePoll = await fetch(`${enabled.baseUrl}/v1/authorize/${authInitBody.requestId}`, {
      headers: { 'x-poll-token': authInitBody.pollToken },
    });
    equal(((await beforePoll.json()) as Data).status, 'pending');

    // Desktop user approves.
    api.handlers['localApi.decideRequest']!({ requestId: authInitBody.requestId, decision: 'allow' });

    const firstPoll = await fetch(`${enabled.baseUrl}/v1/authorize/${authInitBody.requestId}`, {
      headers: { 'x-poll-token': authInitBody.pollToken },
    });
    const firstPollBody = (await firstPoll.json()) as { status: string; clientId: string; token?: string };
    equal(firstPollBody.status, 'approved');
    ok(firstPollBody.token?.startsWith('th_app_'));

    // Second poll MUST NOT expose plaintext token again.
    const secondPoll = await fetch(`${enabled.baseUrl}/v1/authorize/${authInitBody.requestId}`, {
      headers: { 'x-poll-token': authInitBody.pollToken },
    });
    const secondPollBody = (await secondPoll.json()) as { status: string; token?: string };
    equal(secondPollBody.status, 'approved');
    equal(secondPollBody.token, undefined);

    // SQLite client record stores only SHA-256 hash, never plaintext token.
    const storedClient = store.get<LocalApiClientRecord>('local_api_clients', firstPollBody.clientId)!;
    ok(storedClient.tokenHash.length === 64);
    ok(storedClient.tokenHash !== firstPollBody.token);
    ok(!JSON.stringify(storedClient).includes(firstPollBody.token!));

    const tokenA = firstPollBody.token!;

    // 4. Scope check: Client A lacks flows:read, has bots:read & runs:write.
    const botsRes = await fetch(`${enabled.baseUrl}/v1/bots`, { headers: { authorization: `Bearer ${tokenA}` } });
    equal(botsRes.status, 200);
    const botsJson = (await botsRes.json()) as { items: Array<{ id: string; name: string }> };
    ok(botsJson.items.some((item) => item.id === bot.id));

    const forbiddenTasks = await fetch(`${enabled.baseUrl}/v1/flows`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    equal(forbiddenTasks.status, 403);

    // 5. Client A starts BOT run & consumes SSE stream until done.
    const startA = await fetch(`${enabled.baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'bot', botId: bot.id, text: 'Ping from Raycast', sessionKey: 'quick' }),
    });
    equal(startA.status, 202);
    const runA = (await startA.json()) as { runId: string; sessionId: string };
    ok(runA.runId);

    const sseRes = await fetch(`${enabled.baseUrl}/v1/runs/${runA.runId}/events`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    match(sseText, /event: done/);
    match(sseText, /Hello from Local API!/);

    // 6. Client B created via desktop CLI token starts a Task run; strict tenant isolation enforced.
    const createdB = api.handlers['localApi.createToken']!({
      appName: 'Build CLI',
      scopes: ['flows:read', 'runs:write'],
    }) as { client: { id: string; version: number }; token: string };
    const tokenB = createdB.token;

    const tasksRes = await fetch(`${enabled.baseUrl}/v1/flows`, { headers: { authorization: `Bearer ${tokenB}` } });
    equal(tasksRes.status, 200);
    ok(((await tasksRes.json()) as { items: Array<{ id: string }> }).items.some((t) => t.id === task.id));

    const startB = await fetch(`${enabled.baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'flow', flowId: task.id, input: {} }),
    });
    equal(startB.status, 202);
    const runB = (await startB.json()) as { runId: string };
    await runtime.runs.wait(runB.runId);

    // Client A cannot read or cancel Client B's run.
    const crossRead = await fetch(`${enabled.baseUrl}/v1/runs/${runB.runId}`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    equal(crossRead.status, 404);
    const crossCancel = await fetch(`${enabled.baseUrl}/v1/runs/${runB.runId}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    equal(crossCancel.status, 404);

    // 7. Immediate revocation invalidates Client A token.
    api.handlers['localApi.revokeClient']!({ clientId: firstPollBody.clientId });
    const afterRevoke = await fetch(`${enabled.baseUrl}/v1/bots`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    equal(afterRevoke.status, 401);

    // 8. Disabling stops server and removes discovery.json.
    await api.handlers['localApi.setEnabled']!({ enabled: false });
    equal(existsSync(enabled.discoveryPath), false);
  } finally {
    await api.close();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
