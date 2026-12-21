import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createOutboundMcpServer } from '../src/main/mcp-server';
import { isUnattendedFailClosedRun, shouldFailClosedOnApproval } from '../src/main/policy/run-origin';
import { openWorkspace } from '../src/main/storage/sqlite';
import { HostError, type Data, type Run, type Runs } from '../src/shared/host';

function rawHttpPost(opts: {
  port: number;
  path?: string;
  headers?: Record<string, string>;
  body: string;
}): Promise<{ status: number; contentType: string; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: opts.port,
        path: opts.path ?? '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(opts.body, 'utf8'),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.write(opts.body);
    req.end();
  });
}

describe('Wave 2C: Outbound MCP Server security, 8 tools, Direct JSON vs SSE & Stdio Shim', () => {
  it('enforces default-off, owner-only RPCs, Host/Origin/Bearer checks, Direct JSON vs SSE, 8 tools, zero Vault, and Stdio Shim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2c-mcp-'));
    const store = openWorkspace(dir);
    const runsMap = new Map<string, Run>();
    const fakeRuns: Runs = {
      get: (id: string) => runsMap.get(id),
      start: () => {
        throw new Error('unused');
      },
      cancel: () => {},
      events: () => [],
    } as unknown as Runs;

    const secretToken = 'vlt_SuperHiddenVaultValue_99';
    store.put('bots', {
      id: 'bot-1',
      name: 'Researcher',
      role: `Analyzes docs (${secretToken})`,
      permissionPolicy: 'trusted',
      updatedAt: 100,
    });
    store.put('bots', { id: 'bot-2', name: 'PrivateBot', role: 'Secret', updatedAt: 90 });
    store.put('memories', {
      id: 'mem-1',
      botId: 'bot-1',
      text: `Quarterly revenue target is 42M and key is ${secretToken}`,
      status: 'active',
      updatedAt: 200,
    });
    store.put('projects', {
      id: 'prj-1',
      name: 'Docs Hub',
      rootPath: '/Users/owner/SecretLocalPath/DocsHub',
      description: 'Architecture specs',
      updatedAt: 300,
    });
    store.upsertProjectFileFts?.({
      projectId: 'prj-1',
      relPath: 'guides/setup.md',
      title: 'Setup Guide',
      frontmatterText: '',
      body: 'Install TideHand outbound MCP server cleanly.',
    });
    store.upsertProjectFileFts?.({
      projectId: 'prj-1',
      relPath: 'private/payroll.md',
      title: 'Payroll',
      frontmatterText: '',
      body: 'Install TideHand payroll secret.',
    });
    store.put('flows', {
      id: 'flow-1',
      name: 'Daily Digest',
      definition: { name: 'Daily Digest', goal: 'Summarize updates', inputFields: [{ key: 'topic', type: 'string' }] },
      updatedAt: 400,
    });

    const server = createOutboundMcpServer(store, fakeRuns, dir, {
      submitBotMessage: ({ botId, sessionKey, requestId, text, origin }) => {
        const runId = `run-bot-${requestId.slice(-6)}`;
        const run: Run = {
          id: runId,
          status: 'succeeded',
          createdAt: Date.now(),
          endedAt: Date.now(),
          text: `Answered ${text} with ${secretToken}`,
          request: {
            requestId,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: botId },
            target: { sessionId: sessionKey },
            origin,
          },
        };
        runsMap.set(runId, run);
        store.put('runs', run);
        return { runId, sessionId: sessionKey, messageId: `msg-${runId}` };
      },
      startFlow: (input: Data, origin: Data) => {
        const runId = `run-flow-${String(input.flowId)}`;
        const run: Run = {
          id: runId,
          status: 'succeeded',
          createdAt: Date.now(),
          endedAt: Date.now(),
          text: `Flow done for ${JSON.stringify(input.input)}`,
          request: {
            requestId: String(input.requestId),
            trigger: 'flow_manual',
            executor: { kind: 'flow', id: String(input.flowId) },
            target: { flowId: String(input.flowId) },
            origin,
          },
        };
        runsMap.set(runId, run);
        store.put('runs', run);
        return { runId };
      },
      maskText: (s) => s.split(secretToken).join('[REDACTED]'),
    });

    try {
      // 1. Default OFF + Owner-only RPC guard.
      assert.equal(server.getState().enabled, false);
      assert.equal(server.getState().running, false);
      assert.throws(
        () => server.handlers['outboundMcp.getState']!({ origin: { principalId: 'member-1' } }),
        (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
      );

      // 2. Enable on ephemeral port and verify 0o600 discovery.json.
      const enabledState = (await server.handlers['outboundMcp.setEnabled']!({
        enabled: true,
        preferredPort: 0,
      })) as { running: boolean; port: number; discoveryPath: string };
      assert.equal(enabledState.running, true);
      assert.ok(enabledState.port > 0);
      assert.equal(existsSync(enabledState.discoveryPath), true);
      if (process.platform !== 'win32') {
        assert.equal(statSync(enabledState.discoveryPath).mode & 0o777, 0o600);
      }
      const discovery = JSON.parse(readFileSync(enabledState.discoveryPath, 'utf8')) as { url: string; port: number };
      assert.equal(discovery.port, enabledState.port);

      // 3. Create scoped grant (bot-1 only, prj-1 with excludedSubdirs=['private'], flow-1).
      const created = server.handlers['outboundMcp.createGrant']!({
        name: 'Test Agent',
        scopes: ['bots:read', 'bots:ask', 'memory:read', 'projects:read', 'flows:read', 'flows:run'],
        allBots: false,
        botIds: ['bot-1'],
        allProjects: false,
        projectIds: ['prj-1'],
        projectExcludedSubdirs: { 'prj-1': ['private'] },
        allFlows: false,
        flowIds: ['flow-1'],
      }) as { grant: { id: string }; token: string };
      assert.ok(created.token.startsWith('th_mcp_'));
      const authHeader = { authorization: `Bearer ${created.token}` };

      // 4. Security checks: bad Host, browser Origin, invalid Bearer.
      const badHost = await rawHttpPost({
        port: enabledState.port,
        headers: { host: 'evil.example.com', ...authHeader },
        body: '{}',
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await rawHttpPost({
        port: enabledState.port,
        headers: { origin: 'https://evil.example.com', ...authHeader },
        body: '{}',
      });
      assert.equal(badOrigin.status, 403);

      const badAuth = await rawHttpPost({
        port: enabledState.port,
        headers: { authorization: 'Bearer th_app_wrong_namespace' },
        body: '{}',
      });
      assert.equal(badAuth.status, 401);

      // 5. initialize & tools/list return Direct JSON (NOT SSE) even if Accept includes text/event-stream!
      const initRes = await rawHttpPost({
        port: enabledState.port,
        headers: { ...authHeader, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(initRes.status, 200);
      assert.ok(initRes.contentType.includes('application/json'));

      const listRes = await rawHttpPost({
        port: enabledState.port,
        headers: { ...authHeader, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.ok(listRes.contentType.includes('application/json'));
      const listJson = JSON.parse(listRes.body) as { result: { tools: Array<{ name: string }> } };
      const names = listJson.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'ask_bot',
        'get_run_status',
        'list_bots',
        'list_flows',
        'list_projects',
        'run_flow',
        'search_bot_memory',
        'search_project',
      ]);

      // 6. Verify list_bots (includes trusted bot-1, excludes bot-2, masks secrets).
      const callTool = async (
        name: string,
        args: Record<string, unknown>,
        extra?: { meta?: Record<string, unknown>; accept?: string },
      ) =>
        rawHttpPost({
          port: enabledState.port,
          headers: { ...authHeader, accept: extra?.accept ?? 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name, arguments: args, ...(extra?.meta ? { _meta: extra.meta } : {}) },
          }),
        });

      const botsRes = JSON.parse((await callTool('list_bots', {})).body).result.structuredContent as {
        bots: Array<{ id: string; role: string; permissionTier: string }>;
      };
      assert.equal(botsRes.bots.length, 1);
      assert.equal(botsRes.bots[0]?.id, 'bot-1');
      assert.equal(botsRes.bots[0]?.permissionTier, 'trusted');
      assert.ok(!botsRes.bots[0]?.role.includes(secretToken));

      // 7. list_projects NEVER leaks rootPath; search_project filters excludedSubdirs=['private'].
      const projectsRes = JSON.parse((await callTool('list_projects', {})).body).result.structuredContent;
      assert.ok(!JSON.stringify(projectsRes).includes('SecretLocalPath'));
      const projSearch = JSON.parse(
        (await callTool('search_project', { projectId: 'prj-1', query: 'Install TideHand' })).body,
      ).result.structuredContent as { hits: Array<{ relPath: string }> };
      assert.deepEqual(
        projSearch.hits.map((h) => h.relPath),
        ['guides/setup.md'],
      );

      // 8. search_bot_memory masks Vault secret; ask_bot + get_run_status enforce fail-closed origin & masking.
      const memRes = JSON.parse((await callTool('search_bot_memory', { botId: 'bot-1', query: 'revenue' })).body).result
        .structuredContent as { memories: Array<{ text: string }> };
      assert.equal(memRes.memories.length, 1);
      assert.ok(!memRes.memories[0]?.text.includes(secretToken));

      const askRes = JSON.parse(
        (await callTool('ask_bot', { botId: 'bot-1', prompt: 'hello', requestId: 'r1', wait: true })).body,
      ).result.structuredContent as { runId: string; text: string };
      assert.ok(!askRes.text.includes(secretToken));
      assert.ok(askRes.text.includes('[REDACTED]'));
      const launchedRun = runsMap.get(askRes.runId)!;
      assert.equal(isUnattendedFailClosedRun(launchedRun), true);
      assert.equal(shouldFailClosedOnApproval(launchedRun), true);

      // 9. SSE mode activates ONLY when _meta.progressToken AND Accept: text/event-stream are both set!
      const sseRes = await callTool(
        'run_flow',
        { flowId: 'flow-1', input: { topic: 'ai' }, requestId: 'rf1', wait: true },
        { meta: { progressToken: 'pt-1' }, accept: 'text/event-stream' },
      );
      assert.ok(sseRes.contentType.includes('text/event-stream'));
      assert.ok(sseRes.body.includes('event: message'));

      // 10. Zero-dependency Stdio Shim (`resources/cli/tidehand-mcp.mjs`) E2E round-trip.
      const shimPath = resolve(process.cwd(), 'resources/cli/tidehand-mcp.mjs');
      const shimOutput = await new Promise<string>((resolveOut, rejectOut) => {
        const child = spawn(process.execPath, [shimPath, '--discovery', enabledState.discoveryPath], {
          env: { ...process.env, TIDEHAND_MCP_TOKEN: created.token },
        });
        let out = '';
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
          if (out.includes('\n')) {
            child.kill();
            resolveOut(out.trim());
          }
        });
        child.on('error', rejectOut);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: {} })}\n`);
      });
      assert.deepEqual(JSON.parse(shimOutput), { jsonrpc: '2.0', id: 99, result: {} });
    } finally {
      await server.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
