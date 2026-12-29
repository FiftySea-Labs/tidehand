import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeBase64Url, openPushNotification } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { Data, Item, Run, Runs } from '../../shared/host';
import { DEFAULT_DESKTOP_NOTIFICATIONS } from '../../shared/settings-places';
import { createCoreSettings } from '../core/settings';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { compareSemverDesc, deriveRegistryDisplayName, searchMcpRegistry } from './registry';
import { registerRuntimeFetch, resolveRuntimeFetch } from '../platform/runtime-fetch';
import { buildGitHubSkillCandidateUrls, fetchRemoteSkillPreview, searchSkillRegistry } from './skill-registry';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteDeviceStore } from '../remote/devices';
import { createRemotePushService, type OutboundPushDispatch } from '../remote/push';

function makeDomainHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-1130-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  let createdAt = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'queued',
          lastSeq: 0,
          createdAt: ++createdAt,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      return store.put<Run>('runs', { ...store.get<Run>('runs', id)!, status: 'cancelled' });
    },
  };
  const scheduleChanges: string[] = [];
  const domains = createDomains(store, runs, undefined, undefined, { root: dir, aclStore });
  domains.bindRuntimePorts({
    scheduleChangeHook: (scheduleId) => {
      scheduleChanges.push(scheduleId);
    },
  });
  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const fn = domains.handlers[action];
    if (!fn) throw new Error(`Missing handler: ${action}`);
    return (await fn(input)) as T;
  };
  return { dir, store, aclStore, runs, domains, scheduleChanges, invoke };
}

test('M5: bots.deletePreview & bots.delete enforce active-run guard, cascade cleanup, detach group chats, and protect external workspaces', async () => {
  const h = makeDomainHarness();
  const externalDir = mkdtempSync(join(tmpdir(), 'tidehand-1130-ext-'));
  writeFileSync(join(externalDir, 'keep-me.txt'), 'precious-user-file', 'utf8');
  try {
    // 1. BOT with default isolated workspace.
    const defaultBot = await h.invoke<{ id: string; workspacePath?: string; version: number }>('bots.save', {
      name: 'Default Workspace Bot',
      role: 'Helper',
    });
    assert.ok(defaultBot.workspacePath && existsSync(defaultBot.workspacePath));
    const defaultWsPath = defaultBot.workspacePath!;

    // Second BOT for group chat & external workspace protection tests.
    const externalBot = await h.invoke<{ id: string; workspacePath?: string; version: number }>('bots.save', {
      name: 'External Workspace Bot',
      role: 'Coder',
      workspacePath: externalDir,
    });
    assert.equal(externalBot.workspacePath, realpathSync(externalDir));

    // Create conversation, message, schedule, and group chat involving both BOTs.
    const sent = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: defaultBot.id,
      text: 'Hello world',
      requestId: 'req-m5-1',
    });
    h.store.put('schedules', {
      id: 'sched-m5-1',
      version: 1,
      owner: { kind: 'bot', id: defaultBot.id },
      title: 'Daily ping',
      enabled: true,
    });
    h.store.put('schedule_occurrences', {
      id: 'occ-m5-1',
      scheduleId: 'sched-m5-1',
      status: 'pending',
    });
    const gc = await h.invoke<{ id: string; leadBotId: string; memberBotIds: string[] }>('groupChats.save', {
      name: 'Pair Room',
      memberBotIds: [defaultBot.id, externalBot.id],
      leadBotId: defaultBot.id,
    });

    // Preview while run is still queued -> activeRunCount === 1.
    const previewBusy = await h.invoke<{
      activeRunCount: number;
      sessionCount: number;
      scheduleCount: number;
      groupChatCount: number;
      hasDefaultWorkspace: boolean;
      isExternalWorkspace: boolean;
    }>('bots.deletePreview', { id: defaultBot.id });
    assert.equal(previewBusy.activeRunCount, 1);
    assert.equal(previewBusy.sessionCount, 1);
    assert.equal(previewBusy.scheduleCount, 1);
    assert.equal(previewBusy.groupChatCount, 1);
    assert.equal(previewBusy.hasDefaultWorkspace, true);
    assert.equal(previewBusy.isExternalWorkspace, false);

    // Attempting delete while run is active must fail with BOT_BUSY.
    await assert.rejects(
      () => h.invoke('bots.delete', { id: defaultBot.id }),
      (err: unknown) => (err as { code?: string })?.code === 'BOT_BUSY',
    );

    // Mark run terminal and delete WITHOUT deleting default workspace -> folder preserved.
    const run = h.store.get<Run>('runs', sent.runId)!;
    h.store.put<Run>('runs', { ...run, status: 'succeeded' });

    const deleted1 = await h.invoke<{ deleted: boolean; deletedDefaultWorkspace: boolean }>('bots.delete', {
      id: defaultBot.id,
      deleteDefaultWorkspace: false,
    });
    assert.equal(deleted1.deleted, true);
    assert.equal(deleted1.deletedDefaultWorkspace, false);
    assert.equal(existsSync(defaultWsPath), true, 'Default workspace must be preserved when unchecked');
    assert.equal(h.store.get('bots', defaultBot.id), undefined);
    assert.equal(h.store.list('bot_sessions').filter((s) => (s as Data).botId === defaultBot.id).length, 0);
    assert.equal(h.store.list('schedules').length, 0);
    assert.equal(h.store.list('schedule_occurrences').length, 0);
    assert.deepEqual(h.scheduleChanges, ['sched-m5-1']);

    // Group chat must have detached deleted BOT and reassigned leadBotId to remaining member.
    const updatedGc = h.store.get<Item & { memberBotIds: string[]; leadBotId: string; archived: boolean }>(
      'group_chats',
      gc.id,
    )!;
    assert.deepEqual(updatedGc.memberBotIds, [externalBot.id]);
    assert.equal(updatedGc.leadBotId, externalBot.id);
    assert.equal(updatedGc.archived, false);

    // 2. Deleting a BOT bound to an external folder with deleteDefaultWorkspace: true MUST NEVER touch disk.
    const previewExt = await h.invoke<{ hasDefaultWorkspace: boolean; isExternalWorkspace: boolean }>(
      'bots.deletePreview',
      {
        id: externalBot.id,
      },
    );
    assert.equal(previewExt.hasDefaultWorkspace, false);
    assert.equal(previewExt.isExternalWorkspace, true);

    const deletedExt = await h.invoke<{ deleted: boolean; deletedDefaultWorkspace: boolean }>('bots.delete', {
      id: externalBot.id,
      deleteDefaultWorkspace: true,
    });
    assert.equal(deletedExt.deleted, true);
    assert.equal(deletedExt.deletedDefaultWorkspace, false);
    assert.equal(existsSync(join(externalDir, 'keep-me.txt')), true, 'External user folder must never be deleted');

    // Group chat with 0 remaining members gets auto-archived, and can be permanently deleted.
    const emptyGc = h.store.get<Item & { memberBotIds: string[]; archived: boolean }>('group_chats', gc.id)!;
    assert.equal(emptyGc.memberBotIds.length, 0);
    assert.equal(emptyGc.archived, true);

    const gcPreview = await h.invoke<{ groupChatId: string; archived: boolean; activeRunCount: number }>(
      'groupChats.deletePreview',
      {
        groupChatId: gc.id,
      },
    );
    assert.equal(gcPreview.groupChatId, gc.id);
    assert.equal(gcPreview.archived, true);
    assert.equal(gcPreview.activeRunCount, 0);

    const gcDeleted = await h.invoke<{ deleted: boolean }>('groupChats.delete', { groupChatId: gc.id });
    assert.equal(gcDeleted.deleted, true);
    assert.equal(h.store.get('group_chats', gc.id), undefined);

    // 3. Deleting a BOT with default isolated workspace when deleteDefaultWorkspace: true removes its default dir.
    const disposableBot = await h.invoke<{ id: string; workspacePath?: string }>('bots.save', {
      name: 'Disposable Bot',
      role: 'Temp',
    });
    assert.ok(disposableBot.workspacePath && existsSync(disposableBot.workspacePath));
    const disposableRes = await h.invoke<{ deleted: boolean; deletedDefaultWorkspace: boolean }>('bots.delete', {
      id: disposableBot.id,
      deleteDefaultWorkspace: true,
    });
    assert.equal(disposableRes.deleted, true);
    assert.equal(disposableRes.deletedDefaultWorkspace, true);
    assert.equal(existsSync(disposableBot.workspacePath!), false);
  } finally {
    await h.domains.close();
    rmSync(h.dir, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('M8: MCP registry derives human-readable display names and deduplicates multi-version servers preferring isLatest / highest SemVer', async () => {
  assert.equal(deriveRegistryDisplayName('com.longbridge/mcp', null), 'Longbridge MCP');
  assert.equal(deriveRegistryDisplayName('io.github.acme/mcp-server', undefined), 'Acme MCP');
  assert.equal(deriveRegistryDisplayName('com.longbridge/mcp', 'Longbridge Official'), 'Longbridge Official');
  assert.ok(compareSemverDesc('0.2.2', '0.1.8') < 0);
  assert.ok(compareSemverDesc('1.0.0', '0.9.9') < 0);

  const requestedUrls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    return new Response(
      JSON.stringify({
        servers: [
          {
            server: {
              name: 'com.longbridge/mcp',
              title: null,
              description: 'Old version',
              version: '0.1.0',
              remotes: [{ type: 'streamable-http', url: 'https://mcp.longbridge.com/v1' }],
            },
            _meta: {
              'io.modelcontextprotocol.registry/official': { isLatest: false, publishedAt: '2026-01-01T00:00:00Z' },
            },
          },
          {
            server: {
              name: 'com.longbridge/mcp',
              title: null,
              description: 'Latest version',
              version: '0.2.2',
              remotes: [{ type: 'streamable-http', url: 'https://mcp.longbridge.com/v2' }],
            },
            _meta: {
              'io.modelcontextprotocol.registry/official': { isLatest: true, publishedAt: '2026-10-01T00:00:00Z' },
            },
          },
          {
            server: {
              name: 'com.longbridge/mcp',
              title: null,
              description: 'Middle version',
              version: '0.2.0',
              remotes: [{ type: 'streamable-http', url: 'https://mcp.longbridge.com/v15' }],
            },
            _meta: {
              'io.modelcontextprotocol.registry/official': { isLatest: false, publishedAt: '2026-06-01T00:00:00Z' },
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const result = await searchMcpRegistry({ query: 'longbridge', limit: 20, fetchImpl: mockFetch });
  assert.equal(result.source, 'online');
  assert.equal(
    requestedUrls.some((u) => u.includes('version=latest')),
    true,
  );
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.id, 'com.longbridge/mcp');
  assert.equal(result.entries[0]?.name, 'Longbridge MCP');
  assert.equal(result.entries[0]?.version, '0.2.2');
  assert.equal(result.entries[0]?.url, 'https://mcp.longbridge.com/v2');
});

test('M7: online skill registry searches skills.sh + clawhub, previews SKILL.md via multi-path discovery, and installs to local disk', async () => {
  const candidates = buildGitHubSkillCandidateUrls('anthropics/skills', 'pdf');
  assert.equal(
    candidates.some((u) => u.endsWith('/main/skills/pdf/SKILL.md')),
    true,
  );
  assert.equal(
    candidates.some((u) => u.endsWith('/main/pdf/SKILL.md')),
    true,
  );
  assert.equal(
    candidates.some((u) => u.endsWith('/main/SKILL.md')),
    true,
  );

  const mockSkillMd = `---\nname: pdf-pro\ndescription: Extract text and merge PDF documents cleanly.\n---\n# PDF Pro\nFollow steps carefully.`;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://skills.sh/api/search')) {
      return new Response(
        JSON.stringify({
          skills: [
            { id: 'anthropics/skills/pdf', skillId: 'pdf', name: 'pdf', source: 'anthropics/skills', installs: 42000 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://clawhub.ai/api/v1/search')) {
      return new Response(
        JSON.stringify({
          results: [{ slug: 'pdf-tools', displayName: 'PDF Tools', summary: 'ClawHub PDF utility', score: 0.9 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md') {
      return new Response(mockSkillMd, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    return new Response('Not Found', { status: 404 });
  };

  const searchRes = await searchSkillRegistry({ query: 'pdf', source: 'all', limit: 20, fetchImpl: mockFetch });
  assert.equal(searchRes.source, 'online');
  assert.equal(searchRes.entries.length, 2);
  assert.equal(searchRes.entries[0]?.sourceKind, 'skills.sh');
  assert.equal(searchRes.entries[0]?.installCount, 42000);
  assert.equal(searchRes.entries[1]?.sourceKind, 'clawhub');

  const preview = await fetchRemoteSkillPreview({
    sourceKind: 'skills.sh',
    source: 'anthropics/skills',
    skillId: 'pdf',
    fetchImpl: mockFetch,
  });
  assert.equal(preview.name, 'pdf-pro');
  assert.equal(preview.resolvedUrl, 'https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md');
  assert.ok(preview.content.includes('# PDF Pro'));

  // Offline fallback returns curated entries when both upstreams fail.
  const failingFetch: typeof fetch = async () => {
    throw new Error('network down');
  };
  const fallbackRes = await searchSkillRegistry({ query: 'pdf', source: 'all', limit: 10, fetchImpl: failingFetch });
  assert.equal(fallbackRes.source, 'fallback');
  assert.ok(fallbackRes.entries.length >= 1);
  assert.equal(fallbackRes.entries[0]?.skillId, 'pdf');

  // Install from registry via skills domain handler.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-1130-skill-'));
  const store = openWorkspace(dir);
  try {
    const { createSkills } = await import('./skills');
    const skills = createSkills(
      store,
      {
        list: () => [],
      } as never,
      { dataRoot: dir, fetchImpl: mockFetch, watchEnabled: false },
    );
    const installed = (await skills.handlers['skills.installFromRegistry']!({
      sourceKind: 'skills.sh',
      source: 'anthropics/skills',
      skillId: 'pdf',
    })) as { name: string; path: string; status: string };
    assert.equal(installed.name, 'pdf-pro');
    assert.equal(installed.status, 'ready');
    assert.equal(existsSync(installed.path), true);
    skills.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A: desktop notification defaults enable failure, carry entity/tool details, respect summarize=false, and support testNotification', async () => {
  assert.equal(DEFAULT_DESKTOP_NOTIFICATIONS.approval, true);
  assert.equal(DEFAULT_DESKTOP_NOTIFICATIONS.failure, true);
  assert.equal(DEFAULT_DESKTOP_NOTIFICATIONS.completion, false);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-1130-notify-'));
  const store = openWorkspace(dir);
  const shown: Array<{ title: string; subtitle?: string; body: string; silent: boolean }> = [];
  const navigated: string[] = [];
  try {
    const settings = createCoreSettings(
      dir,
      store,
      () => true,
      (path) => navigated.push(path),
      {
        notify: {
          isSupported: () => true,
          show(opts) {
            shown.push({ title: opts.title, subtitle: opts.subtitle, body: opts.body, silent: opts.silent });
            opts.onShow();
            return () => {};
          },
        },
      },
    );
    settings.setLanguage('zh-CN');
    store.put('bots', { id: 'bot-1', version: 1, name: '研发助手' });
    store.put<Run>('runs', {
      id: 'run-1',
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'run build' },
      },
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
    });
    // Prime with empty attention set first, then add attention_requests.
    settings.deliver();

    store.put('attention_requests', {
      id: 'att-1',
      runId: 'run-1',
      kind: 'approval',
      status: 'pending',
      details: { tool: 'shell_exec', summary: 'npm run build with sk-1234567890abcdefghij' },
      createdAt: Date.now(),
    });
    settings.deliver();
    assert.equal(shown.length, 1);
    assert.equal(shown[0]?.title, '研发助手');
    assert.equal(shown[0]?.subtitle, '需要授权 · shell_exec');
    assert.ok(shown[0]?.body.includes('npm run build'));
    assert.equal(shown[0]?.body.includes('sk-1234567890abcdefghij'), false, 'Sensitive token must be redacted');

    // Test summarize = false hides entity/prompt details for privacy.
    const snap = settings.snapshot();
    await settings.handlers['settings.updateNotifications']!({
      expectedVersion: snap.version,
      notifications: { ...snap.notifications, summarize: false },
    });
    store.put('attention_requests', {
      id: 'att-2',
      runId: 'run-1',
      kind: 'input',
      status: 'pending',
      details: { question: 'Top secret prompt?' },
      createdAt: Date.now(),
    });
    settings.deliver();
    assert.equal(shown.length, 2);
    assert.equal(shown[1]?.title, '搭把手');
    assert.equal(shown[1]?.subtitle, undefined);
    assert.equal(shown[1]?.body.includes('Top secret prompt?'), false);

    // Test manual testNotification handler.
    const testRes = (await settings.handlers['settings.testNotification']!({})) as {
      supported: boolean;
      shown: boolean;
    };
    assert.equal(testRes.supported, true);
    assert.equal(testRes.shown, true);
    assert.equal(shown.length, 3);
    assert.ok(shown[2]?.title.includes('搭把手') || shown[2]?.body.includes('测试通知'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-B: mobile push respects pushNotificationLevel (needs_me / all / off), desktop-focused suppression, group coalescing, and sendTestPush', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-1130-push-'));
  const store = openWorkspace(dir);
  const vault = new Map<string, string>();
  const secrets = {
    async get(k: string) {
      return vault.get(k);
    },
    async set(k: string, v: string) {
      vault.set(k, v);
    },
    async remove(k: string) {
      vault.delete(k);
    },
  };
  const dispatched: OutboundPushDispatch[] = [];
  let level: 'needs_me' | 'all' | 'off' = 'needs_me';
  let desktopFocused = false;
  try {
    const devices = createRemoteDeviceStore(store);
    assert.equal(devices.getSettings().pushNotificationLevel, 'needs_me');

    // Register an active owner mobile device + push token.
    const pushSecret = randomBytes(32);
    store.put('remote_devices', {
      id: 'mob-1',
      version: 1,
      name: 'iPhone',
      platform: 'ios',
      publicKey: 'pk-1',
      principalId: 'owner',
      status: 'active',
      createdAt: Date.now(),
    });
    const push = createRemotePushService({
      store,
      secrets,
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
      isDesktopFocusedAndActive: () => desktopFocused,
      getPushNotificationLevel: () => level,
      attentionSuppressDelayMs: 1,
      deliverToGateway: async (payload) => {
        dispatched.push(payload);
        return { forwarded: true, outcome: 'sent' };
      },
    });
    await push.register('mob-1', {
      platform: 'ios',
      pushToken: 'apns-token-1',
      apnsEnvironment: 'production',
      pushSealSecret: encodeBase64Url(pushSecret),
    });

    const seedRun = (id: string, status: 'succeeded' | 'failed', extraTarget: Data = {}, extraOrigin: Data = {}): Run =>
      store.put<Run>('runs', {
        id,
        request: {
          requestId: `req-${id}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1', ...extraTarget },
          input: { text: 'hi' },
          origin: extraOrigin,
        },
        status,
        lastSeq: 1,
        createdAt: Date.now(),
        text: 'Done',
      });

    // 1. In 'needs_me' mode, normal succeeded runs are suppressed, failed runs are delivered.
    seedRun('r1', 'succeeded');
    await push.onRunSettled({ runId: 'r1', sessionId: 'sess-1', entityName: 'Alpha', status: 'succeeded' });
    assert.equal(dispatched.length, 0, 'needs_me must suppress succeeded run push');

    seedRun('r2', 'failed');
    await push.onRunSettled({ runId: 'r2', sessionId: 'sess-1', entityName: 'Alpha', status: 'failed' });
    assert.equal(dispatched.length, 1, 'needs_me must deliver failed run push');

    // 2. When desktop is focused and active, run push is suppressed even in 'all' mode.
    level = 'all';
    desktopFocused = true;
    seedRun('r3', 'succeeded');
    await push.onRunSettled({ runId: 'r3', sessionId: 'sess-1', entityName: 'Alpha', status: 'succeeded' });
    assert.equal(dispatched.length, 1, 'Desktop-focused must suppress run push');

    // 3. Unfocused + 'all' mode delivers group chat run with group deep link and coalesces same round!
    desktopFocused = false;
    seedRun('r4', 'succeeded', { groupChatId: 'gc-1', groupSessionId: 'gs-1', groupRoundId: 'round-99' });
    await push.onRunSettled({
      runId: 'r4',
      entityName: '产品讨论组',
      status: 'succeeded',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      groupRoundId: 'round-99',
    });
    seedRun('r5', 'succeeded', { groupChatId: 'gc-1', groupSessionId: 'gs-1', groupRoundId: 'round-99' });
    await push.onRunSettled({
      runId: 'r5',
      entityName: '产品讨论组',
      status: 'succeeded',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      groupRoundId: 'round-99',
    });
    assert.equal(dispatched.length, 2, 'Same group round should coalesce to 1 push');
    const openedGroup = openPushNotification(nodeCryptoProvider, pushSecret, dispatched[1]!.sealedPayload);
    assert.equal(openedGroup.deepLink, 'tidehand://host/host-1/groups/gc-1/gs-1');
    assert.ok(openedGroup.title.includes('产品讨论组'));

    // 4. 'off' suppresses all automatic notifications, while explicit sendTestPush still succeeds!
    level = 'off';
    seedRun('r6', 'failed');
    await push.onRunSettled({ runId: 'r6', sessionId: 'sess-1', entityName: 'Alpha', status: 'failed' });
    assert.equal(dispatched.length, 2, 'off mode must suppress failed run push');

    const testPush = await push.sendTestPush();
    assert.equal(testPush.attempted, 1);
    assert.equal(testPush.forwarded, 1);
    assert.equal(dispatched.length, 3);
    const openedTest = openPushNotification(nodeCryptoProvider, pushSecret, dispatched[2]!.sealedPayload);
    assert.equal(openedTest.kind, 'run.completed');
    assert.equal(openedTest.deepLink, 'tidehand://host/host-1/settings/notifications');
    assert.ok(openedTest.title.includes('Test') || openedTest.title.includes('TideHand'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill-registry: registerRuntimeFetch injects host fetch without static electron imports', async () => {
  const hostFetch = (async () => new Response('ok')) as unknown as typeof fetch;
  const overrideFetch = (async () => new Response('override')) as unknown as typeof fetch;
  try {
    registerRuntimeFetch(hostFetch);
    assert.equal(await resolveRuntimeFetch(), hostFetch);
    assert.equal(await resolveRuntimeFetch(overrideFetch), overrideFetch);
    registerRuntimeFetch(null);
    assert.equal(await resolveRuntimeFetch(), fetch);
  } finally {
    registerRuntimeFetch(null);
  }
});
