import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRelayServer } from '@tidehand/remote-relay';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  createHostIdentityService,
  createRemoteAclStore,
  createRemoteEventBus,
  createRemoteGateway,
  createRemoteService,
  projectRemoteResult,
  type SecretVault,
} from '../remote';
import {
  createDesktopRemoteClientPool,
  createDesktopRemoteClientStorage,
  createMemoryRemoteClientSecretVault,
} from '../remote-client';
import { createHostRouter } from './host-router';

function makeVault(): SecretVault {
  const m = new Map<string, string>();
  return {
    async get(k) {
      return m.get(k);
    },
    async set(k, v) {
      m.set(k, v);
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(await predicate(), `waitFor timed out after ${timeoutMs}ms`);
}

test('AC-M19-12/13/14: Desktop-to-Desktop over Relay bridges attachments.read/export, bot/flow/schedule writes, workspace.readFile, exports, usage.dashboard, dictation local routing, and blocks queryRunLogs leak', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const hostRoot = mkdtempSync(join(tmpdir(), 'tidehand-parity-host-'));
  const hostWorkspace = mkdtempSync(join(tmpdir(), 'tidehand-parity-ws-'));
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-parity-client-'));
  const clientExportDir = mkdtempSync(join(tmpdir(), 'tidehand-parity-export-'));

  writeFileSync(join(hostWorkspace, 'README.md'), '# Remote Workspace\nHello from host Mac!\n', 'utf8');

  const store = openWorkspace(hostRoot);
  const runtime = createRuntime(store);
  const secrets = makeVault();
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: hostRoot, aclStore });

  const allHandlers: Record<string, (input: Data) => unknown> = {
    ...runtime.handlers,
    ...domains.handlers,
    'usage.dashboard': () => ({
      range: '30d',
      metric: 'tokens',
      groupBy: 'model',
      totals: { tokens: 1234, estimatedUsd: 0.05, runCount: 2 },
      quotas: [],
      breakdowns: { model: [], bot: [], flow: [], harness: [] },
      preferences: { currency: 'USD', retentionDays: 90 },
      pricingStatus: { source: 'bundled', modelCount: 10 },
      integrity: {
        pricingSourceLabel: 'bundled',
        overrideCount: 0,
        unpricedCount: 0,
        incompleteCount: 0,
        backfilledCount: 0,
      },
    }),
    'schedules.save': (input) => ({
      id: 'sched-remote-1',
      version: 1,
      name: String(input.name ?? 'Daily Check'),
      owner: input.owner,
      enabled: true,
    }),
    'schedules.delete': (input) => ({ deleted: true, id: input.id }),
  };

  async function invokeHostAction(action: string, input: Data = {}): Promise<HostResponse> {
    const fn = allHandlers[action];
    if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    try {
      return { ok: true, value: await fn(input) };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, ...(error.details ? { details: error.details } : {}) } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  const identity = createHostIdentityService(store, secrets);
  const ensured = await identity.ensure();
  const eventBus = createRemoteEventBus({ store, aclStore });
  const gateway = createRemoteGateway({
    store,
    aclStore,
    eventBus,
    hostVersion: '0.2.0',
    stagingRoot: hostRoot,
    getHostIdentity: async () => ({ hostId: ensured.hostId, hostName: ensured.hostName }),
    isEnabled: () => true,
    invokeHostAction,
    readAttachmentBytes: (attachmentId, owner) => domains.readAttachmentBytes(attachmentId, owner),
  });
  const hostService = createRemoteService({
    store,
    secrets,
    aclStore,
    getIdentity: () => identity.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
  });

  const seededBot = domains.handlers['bots.save']!({
    name: 'Host Bot',
    role: 'Workspace host assistant',
    workspacePath: hostWorkspace,
    permissionPolicy: 'workspace_auto',
  }) as { id: string; version: number };

  const seededConv = domains.handlers['conversations.create']!({
    botId: seededBot.id,
    title: 'Parity Session',
  }) as { id: string };

  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8l8AAAAASUVORK5CYII=',
    'base64',
  );
  const stagedAtt = domains.handlers['attachments.stageFromData']!({
    owner: { kind: 'bot', id: seededBot.id },
    name: 'pixel.png',
    mimeType: 'image/png',
    base64: pngBytes.toString('base64'),
  }) as { id: string };

  await hostService.handlers['remote.setRelayMode']!({ relayMode: 'custom', customRelayUrl: relay.httpUrl });
  await hostService.handlers['remote.setEnabled']!({ enabled: true });
  await waitFor(async () => (await hostService.getState()).relay.status === 'online');

  const clientStorage = createDesktopRemoteClientStorage({
    userDataDir: clientUserData,
    secrets: createMemoryRemoteClientSecretVault(),
  });
  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 120,
    deviceName: 'Operator Mac',
    platform: 'macos',
  });

  const localCalls: string[] = [];
  const exportedPath = join(clientExportDir, 'saved-pixel.png');
  const router = createHostRouter({
    localInvoke: async (action) => {
      localCalls.push(String(action));
      if (action === 'dictation.getState') return { ok: true, value: { localClientMic: true } };
      return { ok: true, value: { local: true } };
    },
    remoteClients: clientPool,
    pickSaveFile: async () => exportedPath,
  });
  clientPool.start();

  try {
    const started = (await hostService.handlers['remote.startPairing']!({})) as { pairUri: string };
    const relayOnlyUri = new URL(started.pairUri);
    relayOnlyUri.searchParams.set('l', '127.0.0.1:1');

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: relayOnlyUri.toString(),
      alias: 'Host Mac',
    });
    await waitFor(async () => (await hostService.getState()).pendingPairings.length === 1);
    const req = (await hostService.getState()).pendingPairings[0]!;
    await hostService.handlers['remote.decidePairing']!({ requestId: req.requestId, approve: true });
    assert.equal((await pairPromise).ok, true);
    await waitFor(() => clientPool.getPublicState().hosts[0]?.connectionState.kind === 'online');

    // 1. bots.list exposes hasWorkspace + workspaceLabel while scrubbing raw workspacePath.
    const botsRes = await router.invoke('bots.list', { includeArchived: true });
    assert.equal(botsRes.ok, true);
    const listedBot = (botsRes.value as Array<Record<string, unknown>>).find((b) => b.id === seededBot.id)!;
    assert.equal(listedBot.hasWorkspace, true);
    assert.ok(typeof listedBot.workspaceLabel === 'string' && listedBot.workspaceLabel.length > 0);
    assert.equal(listedBot.workspacePath, undefined);

    // 2. attachments.read & attachments.export bridge via E2EE attachment-download-v1.
    const attRead = await router.invoke('attachments.read', {
      owner: { kind: 'bot', id: seededBot.id },
      attachmentId: stagedAtt.id,
    });
    assert.equal(attRead.ok, true);
    const attPayload = attRead.value as { dataUrl?: string; meta?: { name: string } };
    assert.ok(attPayload.dataUrl?.startsWith('data:image/png;base64,'));
    assert.equal(attPayload.meta?.name, 'pixel.png');

    const attExport = await router.invoke('attachments.export', {
      owner: { kind: 'bot', id: seededBot.id },
      attachmentId: stagedAtt.id,
    });
    assert.equal(attExport.ok, true);
    assert.equal(attExport.value, true);
    assert.deepEqual(readFileSync(exportedPath), pngBytes);

    // 3. workspace.tree & bridged workspace.readFile allow read-only host workspace inspection.
    const treeRes = await router.invoke('workspace.tree', { botId: seededBot.id });
    assert.equal(treeRes.ok, true);
    const treeItems = (treeRes.value as { items: Array<{ displayPath: string; name: string }> }).items;
    const readme = treeItems.find((i) => i.name === 'README.md');
    assert.ok(readme, 'README.md should appear in remote workspace.tree');

    const fileRes = await router.invoke('workspace.readFile', {
      botId: seededBot.id,
      relativePath: readme.displayPath,
    });
    assert.equal(fileRes.ok, true);
    assert.match((fileRes.value as { text: string }).text, /Hello from host Mac!/);
    assert.equal((fileRes.value as { writable: boolean }).writable, false);

    // 4. bots.save (create + update), flows.save, schedules.save bridge to remote.* safely.
    const createdBotRes = await router.invoke('bots.save', {
      name: 'Created Over Relay',
      role: 'Remote helper',
      workspacePath: '/client/mac/should-be-stripped',
    });
    assert.equal(createdBotRes.ok, true);
    const createdBot = createdBotRes.value as { id: string; version: number; name: string };
    assert.equal(createdBot.name, 'Created Over Relay');

    const updatedBotRes = await router.invoke('bots.save', {
      id: createdBot.id,
      expectedVersion: createdBot.version,
      name: 'Renamed Over Relay',
      role: 'Remote helper',
      permissionPolicy: 'ask',
    });
    assert.equal(updatedBotRes.ok, true);
    assert.equal((updatedBotRes.value as { name: string }).name, 'Renamed Over Relay');

    const flowRes = await router.invoke('flows.save', {
      name: 'Relay Flow',
      goal: 'Test bridged flow save',
      steps: [{ id: 's1', instruction: 'Check status', required: true, kind: 'instruction' }],
      inputFields: [],
      output: 'Markdown',
      completion: 'Done',
      workspacePath: '/client/mac/should-be-stripped',
    });
    assert.equal(flowRes.ok, true);

    const schedRes = await router.invoke('schedules.save', {
      name: 'Morning Digest',
      owner: { kind: 'bot', id: seededBot.id },
    });
    assert.equal(schedRes.ok, true);

    // 5. search.global, usage.dashboard, conversations.exportMarkdown, conversations.deletePreview work over Relay.
    const [searchRes, usageRes, exportMdRes, previewRes] = await Promise.all([
      router.invoke('search.global', { query: 'Renamed' }),
      router.invoke('usage.dashboard', { range: '30d' }),
      router.invoke('conversations.exportMarkdown', { botId: seededBot.id, sessionId: seededConv.id }),
      router.invoke('conversations.deletePreview', { botId: seededBot.id, sessionId: seededConv.id }),
    ]);
    assert.equal(searchRes.ok, true);
    assert.equal(usageRes.ok, true);
    assert.equal((usageRes.value as { totals: { tokens: number } }).totals.tokens, 1234);
    assert.equal(exportMdRes.ok, true);
    assert.ok(typeof (exportMdRes.value as { markdown: string }).markdown === 'string');
    assert.equal(previewRes.ok, true);

    // 6. dictation.* routes to Client Mac locally; diagnostics.queryRunLogs MUST NOT leak to Client Mac logs.
    const dictRes = await router.invoke('dictation.getState', {});
    assert.equal(dictRes.ok, true);
    assert.deepEqual(dictRes.value, { localClientMic: true });
    assert.ok(localCalls.includes('dictation.getState'));

    const runLogsRes = await router.invoke('diagnostics.queryRunLogs', { runId: 'run-remote-1' });
    assert.equal(runLogsRes.ok, false);
    assert.equal(runLogsRes.error.code, 'REMOTE_HOST_ACTION_LOCAL_ONLY');
    assert.equal(localCalls.includes('diagnostics.queryRunLogs'), false);
  } finally {
    clientPool.stop();
    await hostService.close();
    gateway.close();
    store.close();
    await relay.close();
    rmSync(hostRoot, { recursive: true, force: true });
    rmSync(hostWorkspace, { recursive: true, force: true });
    rmSync(clientUserData, { recursive: true, force: true });
    rmSync(clientExportDir, { recursive: true, force: true });
  }
});

test('AC-M19-11: models.list projection preserves safe connection display status while scrubbing secrets', () => {
  const projected = projectRemoteResult('models.list', {
    connections: [
      {
        id: 'conn-1',
        name: 'OpenAI',
        kind: 'codex',
        presetId: 'openai-codex',
        protocol: 'openai-responses',
        providerKey: 'openai',
        enabled: true,
        disconnected: false,
        hasCredential: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        poolMode: 'pooled',
        secretId: 'secret-must-strip',
        apiKey: 'sk-live-secret-must-strip',
        headers: { Authorization: 'Bearer nope' },
      },
    ],
    models: [],
    routes: [],
  }) as { connections: Array<Record<string, unknown>> };

  const conn = projected.connections[0]!;
  assert.equal(conn.enabled, true);
  assert.equal(conn.hasCredential, true);
  assert.equal(conn.configStatus, 'passed');
  assert.equal(conn.catalogStatus, 'passed');
  assert.equal(conn.authStatus, 'passed');
  assert.equal(conn.poolMode, 'pooled');
  assert.equal(conn.secretId, undefined);
  assert.equal(conn.apiKey, undefined);
  assert.equal(conn.headers, undefined);
});
