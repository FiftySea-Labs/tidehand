import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatMentionToken, type MentionCandidate } from '@tidehand/composer-kit';
import { HostError, type Data, type HostResponse, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteGateway } from '../remote/gateway';
import { createDomains } from './index';
import { parseGroupMentions } from './group-mentions';

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-composer-mentions-'));
  const dataDir = join(dir, 'data');
  const workspaceDir = join(dir, 'ws');
  const skillDir = join(dir, 'skills', 'code-review');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(skillDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(join(workspaceDir, '.env'), 'SECRET_KEY=super-secret-value\n', 'utf8');
  writeFileSync(join(skillDir, 'SKILL.md'), '# Code Review Skill\nAlways check edge cases.\n', 'utf8');

  let records = new Map<string, Map<string, Item>>();
  const store: Store = {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };
  let seqTs = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'running',
          lastSeq: 0,
          createdAt: ++seqTs,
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
      const prev = store.get<Run>('runs', id);
      if (!prev) throw new HostError('RUN_NOT_FOUND');
      return store.put<Run>('runs', { ...prev, status: 'cancelled' });
    },
  };

  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runs, undefined, undefined, { root: dataDir, aclStore });

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-test-1', hostName: 'Test Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action: string, input?: Data): Promise<HostResponse> => {
      const handler = domains.handlers[action];
      if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
      try {
        const value = await handler(input ?? {});
        return { ok: true, value };
      } catch (err) {
        if (err instanceof HostError) {
          return { ok: false, error: { code: err.code, details: err.details } };
        }
        return { ok: false, error: { code: 'APPLICATION_ERROR' } };
      }
    },
  });

  const cleanup = async () => {
    await domains.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, workspaceDir, skillDir, store, runs, aclStore, domains, gateway, cleanup };
}

test('composer.mentionCatalog returns all 7 entity kinds with sandboxed relative paths and resolves context into prepared runs', async () => {
  const h = makeHarness();
  try {
    const mainBot = (await h.domains.handlers['bots.save']({
      name: '产研搭档',
      role: 'Product Engineer',
      workspacePath: h.workspaceDir,
    })) as { id: string };
    const peerBot = (await h.domains.handlers['bots.save']({
      name: '架构师',
      role: 'System Architect',
    })) as { id: string };
    const skill = (await h.domains.handlers['skills.add']({
      name: 'review-code',
      path: join(h.skillDir, 'SKILL.md'),
    })) as { id: string };
    const flow = (await h.domains.handlers['flows.save']({
      name: '每日巡检',
      goal: 'Check daily service health',
      output: 'Health report',
      steps: [{ id: 's1', title: 'Inspect', instruction: 'Check status' }],
    })) as { id: string };
    const prevSession = (await h.domains.handlers['conversations.create']({
      botId: mainBot.id,
      title: '昨天接口排查',
    })) as { id: string };

    const catalog = (await h.domains.handlers['composer.mentionCatalog']({
      botId: mainBot.id,
    })) as { hasWorkspace: boolean; truncatedFiles: boolean; items: MentionCandidate[] };

    assert.equal(catalog.hasWorkspace, true);
    const kinds = new Set(catalog.items.map((i) => i.kind));
    assert.ok(kinds.has('file'));
    assert.ok(kinds.has('dir'));
    assert.ok(kinds.has('bot'));
    assert.ok(kinds.has('skill'));
    assert.ok(kinds.has('flow'));
    assert.ok(kinds.has('session'));
    // Sensitive .env must never appear in catalog, and file IDs must be relative paths (never host absolute paths).
    assert.equal(
      catalog.items.some((i) => i.id.includes('.env') || i.id.startsWith('/')),
      false,
    );

    const msgText = [
      '请参考',
      formatMentionToken('file', 'src/app.ts', 'app.ts'),
      formatMentionToken('dir', 'src', 'src/'),
      formatMentionToken('skill', skill.id, 'review-code'),
      formatMentionToken('flow', flow.id, '每日巡检'),
      formatMentionToken('session', prevSession.id, '昨天接口排查'),
      '并请',
      formatMentionToken('bot', peerBot.id, '架构师'),
      '协助评审',
    ].join(' ');

    const sent = (await h.domains.handlers['conversations.send']({
      botId: mainBot.id,
      requestId: 'req-ctx-1',
      text: msgText,
      contextRefs: [{ kind: 'file', id: '.env', label: '.env' }],
    })) as { runId: string; sessionId: string };

    const run = h.store.get<Run>('runs', sent.runId)!;
    const prepared = await h.domains.prepare(run);
    const userPrompt = [...prepared.messages].reverse().find((m) => m.role === 'user')?.content ?? '';

    assert.ok(userPrompt.includes('<referenced-context>'));
    assert.ok(userPrompt.includes('<mentioned-file path="src/app.ts"'));
    assert.ok(userPrompt.includes('export const answer = 42;'));
    assert.ok(userPrompt.includes('<mentioned-dir path="src"'));
    assert.ok(userPrompt.includes('<mentioned-skill name="review-code">'));
    assert.ok(userPrompt.includes('Always check edge cases.'));
    assert.ok(userPrompt.includes('<mentioned-flow id="' + flow.id + '"'));
    assert.ok(userPrompt.includes('<mentioned-session id="' + prevSession.id + '"'));
    assert.ok(userPrompt.includes('<mentioned-bots>'));
    assert.ok(userPrompt.includes(peerBot.id));
    // Sensitive .env ref must be blocked silently.
    assert.equal(userPrompt.includes('super-secret-value'), false);
  } finally {
    await h.cleanup();
  }
});

test('group chat mention parser ignores non-bot context tokens and sessions support 6-state summary + pin/rename/archive/delete', async () => {
  const h = makeHarness();
  try {
    const b1 = (await h.domains.handlers['bots.save']({
      name: '架构师',
      role: 'Architect',
      workspacePath: h.workspaceDir,
    })) as { id: string };
    const b2 = (await h.domains.handlers['bots.save']({
      name: '前端',
      role: 'Frontend',
    })) as { id: string };

    // Non-bot structured tokens must NOT produce false bot mentions or ambiguity.
    const parsed = parseGroupMentions(
      `请 ${formatMentionToken('bot', b1.id, '架构师')} 看 ${formatMentionToken('file', 'src/app.ts', 'app.ts')} 用 ${formatMentionToken('skill', 'sk1', 'review-code')}`,
      [
        { id: b1.id, name: '架构师' },
        { id: b2.id, name: '前端' },
      ],
    );
    assert.deepEqual(parsed.mentionedBotIds, [b1.id]);
    assert.equal(parsed.ambiguousNames.length, 0);

    // 1:1 conversation runtimeSummary, setPinned, and markRead
    const sess = (await h.domains.handlers['conversations.create']({
      botId: b1.id,
      title: '测试对话',
    })) as { id: string; version: number };

    await h.domains.handlers['conversations.setPinned']({
      botId: b1.id,
      sessionId: sess.id,
      pinned: true,
    });
    const sent = (await h.domains.handlers['conversations.send']({
      botId: b1.id,
      sessionId: sess.id,
      requestId: 'req-status-1',
      text: 'hello',
    })) as { runId: string };

    const listRunning = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; pinned?: boolean; runtimeSummary?: { state: string; pinned?: boolean } }>;
    const rowRunning = listRunning.find((s) => s.id === sess.id);
    assert.equal(rowRunning?.pinned, true);
    assert.equal(rowRunning?.runtimeSummary?.state, 'running');

    // Simulate settled reply -> unread_done -> markRead -> idle
    const run = h.store.get<Run>('runs', sent.runId)!;
    h.store.put<Run>('runs', { ...run, status: 'succeeded', text: 'Done!', endedAt: Date.now() });
    h.domains.settle(h.store.get<Run>('runs', sent.runId)!, undefined);

    const listUnread = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; unreadDone: boolean; hasUnreadMessage?: boolean } }>;
    assert.equal(listUnread.find((s) => s.id === sess.id)?.runtimeSummary?.state, 'unread_done');
    assert.equal(listUnread.find((s) => s.id === sess.id)?.runtimeSummary?.hasUnreadMessage, true);

    // Even when a new run starts while an earlier assistant reply is unread, hasUnreadMessage stays true
    // so Desktop/Mobile can still mark the viewed session read while state remains 'running'.
    const secondSent = (await h.domains.handlers['conversations.send']({
      botId: b1.id,
      sessionId: sess.id,
      requestId: 'req-status-2',
      text: 'follow up while unread',
    })) as { runId: string };
    const listRunningUnread = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; unreadDone: boolean; hasUnreadMessage?: boolean } }>;
    const rowRunningUnread = listRunningUnread.find((s) => s.id === sess.id);
    assert.equal(rowRunningUnread?.runtimeSummary?.state, 'running');
    assert.equal(rowRunningUnread?.runtimeSummary?.unreadDone, false);
    assert.equal(rowRunningUnread?.runtimeSummary?.hasUnreadMessage, true);

    await h.domains.handlers['conversations.markRead']({ botId: b1.id, sessionId: sess.id });
    const listRunningRead = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; unreadDone: boolean; hasUnreadMessage?: boolean } }>;
    assert.equal(listRunningRead.find((s) => s.id === sess.id)?.runtimeSummary?.hasUnreadMessage, false);

    // Settle the second run and clear unread so subsequent assertions observe idle state.
    const secondRun = h.store.get<Run>('runs', secondSent.runId)!;
    h.store.put<Run>('runs', { ...secondRun, status: 'succeeded', text: 'Done 2!', endedAt: Date.now() });
    h.domains.settle(h.store.get<Run>('runs', secondSent.runId)!, undefined);
    await h.domains.handlers['conversations.markRead']({ botId: b1.id, sessionId: sess.id });

    const listIdle = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; unreadDone: boolean; hasUnreadMessage?: boolean } }>;
    assert.equal(listIdle.find((s) => s.id === sess.id)?.runtimeSummary?.state, 'idle');
    assert.equal(listIdle.find((s) => s.id === sess.id)?.runtimeSummary?.hasUnreadMessage, false);

    // Failed run with no new assistant reply enters state='error' with lastErrorAt and clears on markRead
    // directly (even when failedEndedAt is slightly ahead of wall clock due to NTP rollback).
    const failedSent = (await h.domains.handlers['conversations.send']({
      botId: b1.id,
      sessionId: sess.id,
      requestId: 'req-status-fail-1',
      text: 'continue after error',
    })) as { runId: string };
    const failedRun = h.store.get<Run>('runs', failedSent.runId)!;
    const failedEndedAt = Date.now() + 50;
    h.store.put<Run>('runs', {
      ...failedRun,
      status: 'failed',
      error: 'MODEL_TOOL_DENIED',
      endedAt: failedEndedAt,
    });
    const listError = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{
      id: string;
      runtimeSummary?: { state: string; hasUnreadMessage?: boolean; lastError?: string; lastErrorAt?: number };
    }>;
    const rowError = listError.find((s) => s.id === sess.id);
    assert.equal(rowError?.runtimeSummary?.state, 'error');
    assert.equal(rowError?.runtimeSummary?.hasUnreadMessage, false);
    assert.equal(rowError?.runtimeSummary?.lastError, 'MODEL_TOOL_DENIED');
    assert.equal(rowError?.runtimeSummary?.lastErrorAt, failedEndedAt);

    // markRead itself advances lastReadAt >= failedEndedAt without manual DB mutation.
    const markReadAfterErr = (await h.domains.handlers['conversations.markRead']({
      botId: b1.id,
      sessionId: sess.id,
    })) as { lastReadAt?: number };
    assert.ok((markReadAfterErr.lastReadAt ?? 0) >= failedEndedAt);
    const listCleared = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{
      id: string;
      runtimeSummary?: { state: string; lastError?: string; lastErrorAt?: number };
    }>;
    const rowCleared = listCleared.find((s) => s.id === sess.id);
    assert.equal(rowCleared?.runtimeSummary?.state, 'idle');
    assert.equal(rowCleared?.runtimeSummary?.lastError, undefined);
    assert.equal(rowCleared?.runtimeSummary?.lastErrorAt, undefined);

    // Manual markUnread surfaces latestActivityAt >= failedEndedAt so foreground suppression holds.
    const markUnreadAfterErr = (await h.domains.handlers['conversations.markUnread']({
      botId: b1.id,
      sessionId: sess.id,
    })) as { latestActivityAt?: number };
    assert.ok((markUnreadAfterErr.latestActivityAt ?? 0) >= failedEndedAt);
    await h.domains.handlers['conversations.markRead']({ botId: b1.id, sessionId: sess.id });

    // markRead must remain strictly monotonic even if existing read cursor is ahead of wall clock (NTP rollback).
    const futureCursor = Date.now() + 60_000;
    const rawSess = h.store.get<{
      id: string;
      version: number;
      lastReadAt?: number;
      readByPrincipal?: Record<string, number>;
    }>('bot_sessions', sess.id)!;
    h.store.put('bot_sessions', {
      ...rawSess,
      lastReadAt: futureCursor,
      readByPrincipal: { ...(rawSess.readByPrincipal ?? {}), owner: futureCursor },
    });
    const monotonicRes = (await h.domains.handlers['conversations.markRead']({
      botId: b1.id,
      sessionId: sess.id,
    })) as { lastReadAt?: number };
    assert.ok((monotonicRes.lastReadAt ?? 0) >= futureCursor);

    // Group chat session pin / rename / archive / restore / delete
    const gc = (await h.domains.handlers['groupChats.save']({
      name: '产研群',
      memberBotIds: [b1.id, b2.id],
      leadBotId: b1.id,
    })) as { id: string };
    const gs = (await h.domains.handlers['groupChats.sessions.create']({
      groupChatId: gc.id,
      title: '初始话题',
    })) as { id: string };

    await h.domains.handlers['groupChats.sessions.rename']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
      title: '架构评审',
    });
    await h.domains.handlers['groupChats.sessions.setPinned']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
      pinned: true,
    });
    const gsList = (await h.domains.handlers['groupChats.sessions.list']({
      groupChatId: gc.id,
    })) as Array<{ id: string; title: string; pinned?: boolean; runtimeSummary?: { state: string } }>;
    assert.equal(gsList[0]?.title, '架构评审');
    assert.equal(gsList[0]?.pinned, true);
    assert.equal(gsList[0]?.runtimeSummary?.state, 'idle');

    // Multi-member group round failures report the max endedAt across failed members and clear via markRead
    // even when endedAt is ahead of wall clock (NTP rollback).
    const roundBase = Date.now() + 100;
    h.store.put<Run>('runs', {
      id: 'grp-fail-bot-a',
      version: 1,
      status: 'failed',
      error: 'LATE_ERROR_A',
      createdAt: roundBase,
      endedAt: roundBase + 5_000,
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: b1.id },
        target: { groupChatId: gc.id, groupSessionId: gs.id, groupRoundId: 'round-max-err' },
      },
    } as unknown as Run);
    h.store.put<Run>('runs', {
      id: 'grp-fail-bot-b',
      version: 1,
      status: 'failed',
      error: 'EARLY_ERROR_B',
      createdAt: roundBase + 10,
      endedAt: roundBase + 500,
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: b2.id },
        target: { groupChatId: gc.id, groupSessionId: gs.id, groupRoundId: 'round-max-err' },
      },
    } as unknown as Run);
    const gsErrList = (await h.domains.handlers['groupChats.sessions.list']({
      groupChatId: gc.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; lastError?: string; lastErrorAt?: number } }>;
    const gsErrRow = gsErrList.find((s) => s.id === gs.id);
    assert.equal(gsErrRow?.runtimeSummary?.state, 'error');
    assert.equal(gsErrRow?.runtimeSummary?.lastError, 'LATE_ERROR_A');
    assert.equal(gsErrRow?.runtimeSummary?.lastErrorAt, roundBase + 5_000);

    await h.domains.handlers['groupChats.sessions.markRead']({ groupChatId: gc.id, groupSessionId: gs.id });
    const gsClearedList = (await h.domains.handlers['groupChats.sessions.list']({
      groupChatId: gc.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; lastError?: string; lastErrorAt?: number } }>;
    assert.equal(gsClearedList.find((s) => s.id === gs.id)?.runtimeSummary?.state, 'idle');
    assert.equal(gsClearedList.find((s) => s.id === gs.id)?.runtimeSummary?.lastErrorAt, undefined);

    const gsUnreadRes = (await h.domains.handlers['groupChats.sessions.markUnread']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
    })) as { latestActivityAt?: number } | undefined;
    assert.equal(gsUnreadRes?.latestActivityAt, roundBase + 5_000);
    await h.domains.handlers['groupChats.sessions.markRead']({ groupChatId: gc.id, groupSessionId: gs.id });

    await h.domains.handlers['groupChats.sessions.archive']({ groupChatId: gc.id, groupSessionId: gs.id });
    const archivedList = (await h.domains.handlers['groupChats.sessions.list']({
      groupChatId: gc.id,
      includeArchived: true,
    })) as Array<{ id: string; archived: boolean }>;
    assert.equal(
      archivedList.some((s) => s.id === gs.id && s.archived === true),
      true,
    );

    await h.domains.handlers['groupChats.sessions.restore']({ groupChatId: gc.id, groupSessionId: gs.id });
    const del = (await h.domains.handlers['groupChats.sessions.delete']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
      confirmed: true,
    })) as { deleted: boolean };
    assert.equal(del.deleted, true);
  } finally {
    await h.cleanup();
  }
});

test('remote gateway enforces M18 ACL on composer.mentionCatalog, skill binding, per-principal markRead, and L1 delete guardrails', async () => {
  const h = makeHarness();
  try {
    const secondSkillDir = join(h.dir, 'skills', 'owner-secret-skill');
    mkdirSync(secondSkillDir, { recursive: true });
    writeFileSync(join(secondSkillDir, 'SKILL.md'), '# Owner Private Skill\nTOP_SECRET_SKILL_BODY\n', 'utf8');

    const sharedBot = (await h.domains.handlers['bots.save']({
      name: 'Shared Bot',
      role: 'Shared Assistant',
      workspacePath: h.workspaceDir,
    })) as { id: string };
    const privateBot = (await h.domains.handlers['bots.save']({
      name: 'Private Owner Bot',
      role: 'Private',
    })) as { id: string };
    const memberOnlyBot = (await h.domains.handlers['bots.save']({
      name: 'Member No-WS Bot',
      role: 'Analyst',
    })) as { id: string };

    const boundSkill = (await h.domains.handlers['skills.add']({
      name: 'bound-skill',
      path: join(h.skillDir, 'SKILL.md'),
    })) as { id: string };
    const unboundOwnerSkill = (await h.domains.handlers['skills.add']({
      name: 'owner-secret-skill',
      path: join(secondSkillDir, 'SKILL.md'),
    })) as { id: string };
    await h.domains.handlers['skills.bind']({
      executor: { kind: 'bot', id: sharedBot.id },
      skillId: boundSkill.id,
    });

    const privateFlow = (await h.domains.handlers['flows.save']({
      name: 'Private Owner Flow',
      goal: 'Private goal',
      output: 'Out',
      steps: [{ id: 's1', title: 'Step', instruction: 'Run' }],
    })) as { id: string };

    const ownerPrivateSession = (await h.domains.handlers['conversations.create']({
      botId: sharedBot.id,
      title: 'Owner Private Chat',
      visibility: 'private',
    })) as { id: string; version: number };

    const sharedSession = (await h.domains.handlers['conversations.create']({
      botId: sharedBot.id,
      title: 'Shared Team Chat',
      visibility: 'shared',
    })) as { id: string; version: number };

    const groupChat = (await h.domains.handlers['groupChats.save']({
      name: 'Shared Group',
      memberBotIds: [sharedBot.id, memberOnlyBot.id],
      leadBotId: sharedBot.id,
    })) as { id: string };
    const groupSession = (await h.domains.handlers['groupChats.sessions.create']({
      groupChatId: groupChat.id,
      title: 'Group Topic',
      visibility: 'shared',
    })) as { id: string };

    // Create restricted viewer principal with read_only access to sharedBot + shared group, workspaceBrowseAndDiff = false.
    const viewer = h.aclStore.savePrincipal({
      displayName: 'Viewer Guest',
      preset: 'viewer',
      bots: { grants: { [sharedBot.id]: 'read_only' } },
      groups: { grants: { [groupChat.id]: 'read_only' } },
      capabilities: { workspaceBrowseAndDiff: false },
    });

    const viewerDevice = {
      deviceId: 'dev-viewer-1',
      deviceName: 'Guest Phone',
      platform: 'ios',
      principalId: viewer.id,
      capabilities: new Set(['composer-ux-v1', 'mobile-manage-v1']),
    };
    const ownerDevice = {
      deviceId: 'dev-owner-1',
      deviceName: 'Owner Phone',
      platform: 'ios',
      principalId: 'owner',
      capabilities: new Set(['composer-ux-v1', 'mobile-manage-v1']),
    };

    // 1. Remote viewer calling composer.mentionCatalog — even when attempting to spoof principalId: 'owner' — must stay locked down.
    const viewerCatalogRes = await h.gateway.dispatchInvoke(viewerDevice, 'composer.mentionCatalog', {
      botId: sharedBot.id,
      principalId: 'owner',
    });
    assert.equal(viewerCatalogRes.ok, true);
    const viewerItems = (viewerCatalogRes as { ok: true; value: { items: MentionCandidate[] } }).value.items;
    assert.equal(
      viewerItems.some((i) => i.kind === 'bot' && i.id === privateBot.id),
      false,
    );
    assert.equal(
      viewerItems.some((i) => i.kind === 'flow' && i.id === privateFlow.id),
      false,
    );
    assert.equal(
      viewerItems.some((i) => i.kind === 'session' && i.id === ownerPrivateSession.id),
      false,
    );
    assert.equal(
      viewerItems.some((i) => i.kind === 'file' || i.kind === 'dir'),
      false,
    );
    assert.equal(
      viewerItems.some((i) => i.kind === 'skill' && i.id === unboundOwnerSkill.id),
      false,
    );
    // SEC-03 (B-27): non-owner principals must NEVER see any host/workspace skills in mentionCatalog (even bound ones).
    assert.equal(
      viewerItems.some((i) => i.kind === 'skill'),
      false,
    );

    // 2. Non-owner cannot inject unbound host SKILL.md content via @mention or contextRefs.
    const memberWriter = h.aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { grants: { [sharedBot.id]: 'chat_shared' } },
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
      capabilities: { workspaceBrowseAndDiff: true },
    });
    const memberSend = (await h.domains.handlers['conversations.send']({
      botId: sharedBot.id,
      sessionId: sharedSession.id,
      requestId: 'req-acl-skill-1',
      text: `Try ${formatMentionToken('skill', unboundOwnerSkill.id, 'owner-secret-skill')}`,
      contextRefs: [{ kind: 'skill', id: unboundOwnerSkill.id, label: 'owner-secret-skill' }],
      origin: { channel: 'remote', principalId: memberWriter.id },
    })) as { runId: string };
    const preparedMember = await h.domains.prepare(h.store.get<Run>('runs', memberSend.runId)!);
    const memberPrompt = [...preparedMember.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.equal(memberPrompt.includes('TOP_SECRET_SKILL_BODY'), false);
    const memberRunRec = h.store.get<Run>('runs', memberSend.runId)!;
    h.store.put<Run>('runs', { ...memberRunRec, status: 'succeeded', endedAt: Date.now() });

    // 3. Group chat @file resolution uses the authorized catalog workspace bot even when executing member has no workspace.
    const groupSend = (await h.domains.handlers['groupChats.send']({
      groupChatId: groupChat.id,
      groupSessionId: groupSession.id,
      requestId: 'req-grp-file-1',
      text: `${formatMentionToken('bot', memberOnlyBot.id, 'Member No-WS Bot')} inspect ${formatMentionToken('file', 'src/app.ts', 'app.ts')}`,
      contextRefs: [{ kind: 'file', id: 'src/app.ts', label: 'app.ts' }],
    })) as { runIds: string[] };
    const memberRun = h.store.get<Run>('runs', groupSend.runIds[0]!)!;
    assert.equal(memberRun.request.executor.id, memberOnlyBot.id);
    const preparedGroupMember = await h.domains.prepare(memberRun);
    const groupMemberPrompt = [...preparedGroupMember.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.ok(groupMemberPrompt.includes('export const answer = 42;'));

    // 4. Real `attention_requests` table triggers highest-priority `awaiting` state in both 1:1 and Group session lists.
    const waitingRun = h.store.put<Run>('runs', {
      id: randomUUID(),
      request: {
        requestId: 'req-wait-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: sharedBot.id },
        target: { sessionId: sharedSession.id },
      },
      status: 'waiting_approval',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    });
    h.store.put('attention_requests', {
      id: randomUUID(),
      runId: waitingRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
    });
    const listWithAttention = (await h.domains.handlers['conversations.list']({
      botId: sharedBot.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; pendingAttentionCount: number } }>;
    const sharedRow = listWithAttention.find((s) => s.id === sharedSession.id);
    assert.equal(sharedRow?.runtimeSummary?.state, 'awaiting');
    assert.ok((sharedRow?.runtimeSummary?.pendingAttentionCount ?? 0) >= 1);

    // Also verify group session awaiting state from real `attention_requests` table.
    const groupWaitingRun = h.store.get<Run>('runs', groupSend.runIds[0]!)!;
    h.store.put<Run>('runs', { ...groupWaitingRun, status: 'waiting_approval' });
    h.store.put('attention_requests', {
      id: randomUUID(),
      runId: groupWaitingRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
    });
    const groupListWithAttention = (await h.domains.handlers['groupChats.sessions.list']({
      groupChatId: groupChat.id,
      includeArchived: true,
    })) as Array<{ id: string; runtimeSummary?: { state: string; pendingAttentionCount: number } }>;
    const grpRow = groupListWithAttention.find((s) => s.id === groupSession.id);
    assert.equal(grpRow?.runtimeSummary?.state, 'awaiting');
    assert.ok((grpRow?.runtimeSummary?.pendingAttentionCount ?? 0) >= 1);

    // Clear waiting run and test per-principal markRead isolation (viewer markRead must NOT clear owner's unread_done).
    h.store.put<Run>('runs', { ...waitingRun, status: 'succeeded', text: 'Reply', endedAt: Date.now() });
    h.store.put('bot_sessions', {
      ...h.store.get('bot_sessions', sharedSession.id)!,
      lastAssistantMessageAt: Date.now() + 1000,
      lastReadAt: 0,
    });
    const viewerMarkRes = await h.gateway.dispatchInvoke(viewerDevice, 'conversations.markRead', {
      botId: sharedBot.id,
      sessionId: sharedSession.id,
    });
    assert.equal(viewerMarkRes.ok, true);

    const viewerListAfter = await h.gateway.dispatchInvoke(viewerDevice, 'conversations.list', {
      botId: sharedBot.id,
    });
    assert.equal(viewerListAfter.ok, true);
    const viewerSharedAfter = (
      viewerListAfter as { ok: true; value: Array<{ id: string; runtimeSummary?: { state: string } }> }
    ).value.find((s) => s.id === sharedSession.id);
    assert.equal(viewerSharedAfter?.runtimeSummary?.state, 'idle');

    const ownerListAfter = await h.gateway.dispatchInvoke(ownerDevice, 'conversations.list', {
      botId: sharedBot.id,
    });
    assert.equal(ownerListAfter.ok, true);
    const ownerSharedAfter = (
      ownerListAfter as { ok: true; value: Array<{ id: string; runtimeSummary?: { state: string } }> }
    ).value.find((s) => s.id === sharedSession.id);
    assert.equal(ownerSharedAfter?.runtimeSummary?.state, 'unread_done');

    // 5. Remote L1 guardrails enforce confirmedHighRisk + confirmed on both conversations.delete & groupChats.sessions.delete.
    const failGroupGuardrail = await h.gateway.dispatchInvoke(ownerDevice, 'groupChats.sessions.delete', {
      groupChatId: groupChat.id,
      groupSessionId: groupSession.id,
      confirmed: true,
    });
    assert.equal(failGroupGuardrail.ok, false);
    assert.equal(
      (failGroupGuardrail as { ok: false; error: { code: string } }).error.code,
      'HIGH_RISK_CONFIRMATION_REQUIRED',
    );

    // Settle group run so session is not busy before deleting.
    for (const rid of groupSend.runIds) {
      const gr = h.store.get<Run>('runs', rid)!;
      h.store.put<Run>('runs', { ...gr, status: 'succeeded', endedAt: Date.now() });
    }
    const okGroupDelete = await h.gateway.dispatchInvoke(ownerDevice, 'groupChats.sessions.delete', {
      groupChatId: groupChat.id,
      groupSessionId: groupSession.id,
      confirmed: true,
      confirmedHighRisk: true,
    });
    assert.equal(okGroupDelete.ok, true);

    const preview = await h.gateway.dispatchInvoke(ownerDevice, 'conversations.deletePreview', {
      botId: sharedBot.id,
      sessionId: ownerPrivateSession.id,
    });
    assert.equal(preview.ok, true);
    const expectedVersion = (preview as { ok: true; value: { version: number } }).value.version;

    const failConvGuardrail = await h.gateway.dispatchInvoke(ownerDevice, 'conversations.delete', {
      botId: sharedBot.id,
      sessionId: ownerPrivateSession.id,
      expectedVersion,
      confirmed: true,
    });
    assert.equal(failConvGuardrail.ok, false);
    assert.equal(
      (failConvGuardrail as { ok: false; error: { code: string } }).error.code,
      'HIGH_RISK_CONFIRMATION_REQUIRED',
    );

    const okConvDelete = await h.gateway.dispatchInvoke(ownerDevice, 'conversations.delete', {
      botId: sharedBot.id,
      sessionId: ownerPrivateSession.id,
      expectedVersion,
      confirmed: true,
      confirmedHighRisk: true,
    });
    assert.equal(okConvDelete.ok, true);
  } finally {
    await h.cleanup();
  }
});

test('B-47b & B-27 SEC-03: @bot never falls back to private bot.role and non-owner/external-group @skill is fully blocked', async () => {
  const h = makeHarness();
  try {
    const targetBot = (await h.domains.handlers['bots.save']({
      name: 'Main Bot',
      role: 'MAIN_ROLE',
      workspacePath: h.workspaceDir,
    })) as { id: string };
    const secretPeerBot = (await h.domains.handlers['bots.save']({
      name: 'Secret Ops Bot',
      summary: '',
      role: 'TOP_SECRET_SYSTEM_PROMPT_NEVER_EXPOSE',
    })) as { id: string };
    const publicPeerBot = (await h.domains.handlers['bots.save']({
      name: 'Public Helper Bot',
      summary: 'Public helper summary\nwith newline',
      role: 'HIDDEN_INTERNAL_ROLE_BODY',
    })) as { id: string };

    const boundSkill = (await h.domains.handlers['skills.add']({
      name: 'deploy-checklist',
      path: join(h.skillDir, 'SKILL.md'),
    })) as { id: string };
    await h.domains.handlers['skills.bind']({
      executor: { kind: 'bot', id: targetBot.id },
      skillId: boundSkill.id,
    });

    // 1. B-47b: composer.mentionCatalog must never expose bot.role as subtitle when summary is empty.
    const ownerCatalog = (await h.domains.handlers['composer.mentionCatalog']({
      botId: targetBot.id,
    })) as { items: MentionCandidate[] };
    const secretCandidate = ownerCatalog.items.find((i) => i.kind === 'bot' && i.id === secretPeerBot.id);
    assert.ok(secretCandidate);
    assert.equal(secretCandidate!.subtitle, '');
    const publicCandidate = ownerCatalog.items.find((i) => i.kind === 'bot' && i.id === publicPeerBot.id);
    assert.ok(publicCandidate);
    assert.equal(publicCandidate!.subtitle, 'Public helper summary with newline');
    assert.equal(JSON.stringify(ownerCatalog.items).includes('TOP_SECRET_SYSTEM_PROMPT_NEVER_EXPOSE'), false);
    assert.equal(JSON.stringify(ownerCatalog.items).includes('HIDDEN_INTERNAL_ROLE_BODY'), false);

    // 2. B-47b: resolveContextMentions for @[Bot](bot:id) must never fall back to bot.role.
    const ownerSess = (await h.domains.handlers['conversations.create']({
      botId: targetBot.id,
      title: 'Shared Chat',
      visibility: 'shared',
    })) as { id: string };
    const mentionBotSend = (await h.domains.handlers['conversations.send']({
      botId: targetBot.id,
      sessionId: ownerSess.id,
      requestId: 'req-b47b-1',
      text: `Ask ${formatMentionToken('bot', secretPeerBot.id, 'Secret Ops Bot')} and ${formatMentionToken('bot', publicPeerBot.id, 'Public Helper Bot')}`,
    })) as { runId: string };
    const preparedBotMention = await h.domains.prepare(h.store.get<Run>('runs', mentionBotSend.runId)!);
    const botMentionPrompt = [...preparedBotMention.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.equal(botMentionPrompt.includes('TOP_SECRET_SYSTEM_PROMPT_NEVER_EXPOSE'), false);
    assert.equal(botMentionPrompt.includes('HIDDEN_INTERNAL_ROLE_BODY'), false);
    assert.ok(botMentionPrompt.includes('Public helper summary with newline'));
    h.store.put<Run>('runs', { ...h.store.get<Run>('runs', mentionBotSend.runId)!, status: 'succeeded' });

    // 3. B-27 SEC-03: Non-owner with chat_shared + bound Skill sees 0 skills in mentionCatalog and cannot inline @skill.
    const member = h.aclStore.savePrincipal({
      displayName: 'Remote Colleague',
      preset: 'family',
      bots: { grants: { [targetBot.id]: 'chat_shared', [secretPeerBot.id]: 'chat_shared' } },
      capabilities: { workspaceBrowseAndDiff: true },
    });
    const memberDevice = {
      deviceId: 'dev-member-sec03',
      deviceName: 'Member Phone',
      platform: 'ios',
      principalId: member.id,
      capabilities: new Set(['composer-ux-v1']),
    };
    const memberCatalogRes = await h.gateway.dispatchInvoke(memberDevice, 'composer.mentionCatalog', {
      botId: targetBot.id,
    });
    assert.equal(memberCatalogRes.ok, true);
    const memberItems = (memberCatalogRes as { ok: true; value: { items: MentionCandidate[] } }).value.items;
    assert.equal(memberItems.filter((i) => i.kind === 'skill').length, 0);

    const memberSkillSend = (await h.domains.handlers['conversations.send']({
      botId: targetBot.id,
      sessionId: ownerSess.id,
      requestId: 'req-b27-member-skill',
      text: `Run ${formatMentionToken('skill', boundSkill.id, 'deploy-checklist')} and ${formatMentionToken('skill', 'ws:local-ws', 'local-ws')}`,
      contextRefs: [
        { kind: 'skill', id: boundSkill.id, label: 'deploy-checklist' },
        { kind: 'skill', id: 'ws:local-ws', label: 'local-ws' },
      ],
      origin: { kind: 'remote', principalId: member.id },
    })) as { runId: string };
    const preparedMemberSkill = await h.domains.prepare(h.store.get<Run>('runs', memberSkillSend.runId)!);
    const memberSkillPrompt = [...preparedMemberSkill.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.equal(memberSkillPrompt.includes('<mentioned-skill'), false);
    assert.equal(memberSkillPrompt.includes('read_skill'), false);
    assert.equal(memberSkillPrompt.includes('deploy-checklist'), true); // raw display text only, no inline body
    h.store.put<Run>('runs', { ...h.store.get<Run>('runs', memberSkillSend.runId)!, status: 'succeeded' });

    // 4. External IM group (even owner!) must never inline @skill, @bot, @flow, or @file/@dir (including external readGrants).
    const externalGrantDir = join(h.dir, 'external_grant');
    mkdirSync(externalGrantDir, { recursive: true });
    writeFileSync(join(externalGrantDir, 'q4-board-deck.md'), 'CONFIDENTIAL_BOARD_NUMBERS_2026_Q4', 'utf8');
    h.store.put('grants', {
      id: 'grant-ext-read-1',
      executor: { kind: 'bot', id: targetBot.id },
      toolName: 'read_file',
      target: externalGrantDir,
      label: 'external_grant',
      createdAt: Date.now(),
    });
    const imGroupSend = (await h.domains.handlers['conversations.send']({
      botId: targetBot.id,
      sessionId: ownerSess.id,
      requestId: 'req-b27-im-group',
      text: [
        `Check ${formatMentionToken('skill', boundSkill.id, 'deploy-checklist')}`,
        `and ${formatMentionToken('bot', publicPeerBot.id, 'Public Helper Bot')}`,
        `[Quoted message] ${formatMentionToken('file', 'external_grant/q4-board-deck.md', 'doc')}`,
        formatMentionToken('dir', 'external_grant', 'dir'),
      ].join(' '),
      origin: { kind: 'channel', platform: 'feishu', chatType: 'group', chatId: 'oc_grp_1', isOwner: true },
    })) as { runId: string };
    const preparedImGroup = await h.domains.prepare(h.store.get<Run>('runs', imGroupSend.runId)!);
    const imGroupPrompt = [...preparedImGroup.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.equal(imGroupPrompt.includes('<mentioned-skill'), false);
    assert.equal(imGroupPrompt.includes('<mentioned-bots'), false);
    assert.equal(imGroupPrompt.includes('<mentioned-file'), false);
    assert.equal(imGroupPrompt.includes('<mentioned-dir'), false);
    assert.equal(imGroupPrompt.includes('CONFIDENTIAL_BOARD_NUMBERS_2026_Q4'), false);
    h.store.put<Run>('runs', { ...h.store.get<Run>('runs', imGroupSend.runId)!, status: 'succeeded' });

    // 5. Owner 1:1 @skill continues to inline normally.
    const ownerSkillSend = (await h.domains.handlers['conversations.send']({
      botId: targetBot.id,
      sessionId: ownerSess.id,
      requestId: 'req-b27-owner-ok',
      text: `Apply ${formatMentionToken('skill', boundSkill.id, 'deploy-checklist')}`,
    })) as { runId: string };
    const preparedOwnerSkill = await h.domains.prepare(h.store.get<Run>('runs', ownerSkillSend.runId)!);
    const ownerSkillPrompt = [...preparedOwnerSkill.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.ok(ownerSkillPrompt.includes('<mentioned-skill'));
  } finally {
    await h.cleanup();
  }
});

test('composer.mentionCatalog and resolveContextMentions scope files to projectId root and enforce excludedSubdirs & ACL', async () => {
  const h = makeHarness();
  try {
    const projectDir = join(h.dir, 'project-vault');
    mkdirSync(join(projectDir, '01-Public'), { recursive: true });
    mkdirSync(join(projectDir, '99-Secret'), { recursive: true });
    mkdirSync(join(projectDir, '.tidehand'), { recursive: true });
    writeFileSync(join(projectDir, '01-Public/thesis.md'), 'PUBLIC_THESIS_CONTENT', 'utf8');
    writeFileSync(join(projectDir, '99-Secret/private.md'), 'TOP_SECRET_ALPHA', 'utf8');
    writeFileSync(join(projectDir, '.tidehand/project.json'), '{"name":"Vault"}', 'utf8');

    // Create a BOT with NO workspacePath of its own, bound to the project.
    const projBot = (await h.domains.handlers['bots.save']({
      name: 'Project Analyst',
      role: 'Analyze project docs',
      provider: 'openai',
      model: 'gpt-5',
    })) as { id: string };
    const unboundBot = (await h.domains.handlers['bots.save']({
      name: 'Unbound Helper',
      role: 'Other bot',
      provider: 'openai',
      model: 'gpt-5',
    })) as { id: string };

    const project = (
      (await h.domains.handlers['projects.create']({
        name: 'Research Vault',
        rootPath: projectDir,
        leadBotId: projBot.id,
      })) as { project: { id: string } }
    ).project;

    // 1. Owner requesting mentionCatalog with explicit projectId lists project files (excluding .tidehand).
    const ownerCatalog = (await h.domains.handlers['composer.mentionCatalog']({
      botId: projBot.id,
      projectId: project.id,
      fileLimit: 200,
    })) as { hasWorkspace: boolean; items: Array<{ kind: string; relPath?: string }> };
    assert.equal(ownerCatalog.hasWorkspace, true);
    const ownerPaths = ownerCatalog.items.filter((i) => i.kind === 'file').map((i) => i.relPath);
    assert.ok(ownerPaths.includes('01-Public/thesis.md'));
    assert.ok(ownerPaths.includes('99-Secret/private.md'));
    assert.equal(
      ownerPaths.some((p) => p?.includes('.tidehand')),
      false,
      '.tidehand metadata must never appear in mention catalog',
    );

    // 2. Unbound BOT passing projectId fails closed for workspace files.
    const unboundCatalog = (await h.domains.handlers['composer.mentionCatalog']({
      botId: unboundBot.id,
      projectId: project.id,
      fileLimit: 200,
    })) as { hasWorkspace: boolean; items: Array<{ kind: string; relPath?: string }> };
    assert.equal(unboundCatalog.hasWorkspace, false);
    assert.equal(unboundCatalog.items.filter((i) => i.kind === 'file').length, 0);

    // 3. Remote collaborator with workspaceBrowseAndDiff=false (default for shared guests!) and excludedSubdirs=['99-Secret']
    //    STILL sees 01-Public inside the authorized project but never sees 99-Secret (P1-2).
    const collab = h.aclStore.savePrincipal({
      displayName: 'Collab Guest',
      preset: 'family',
      bots: { grants: { [projBot.id]: 'chat_isolated' } },
      groups: { grants: {} },
      flows: { grants: {}, canToggleSchedules: false },
      projects: {
        grants: { [project.id]: 'collaborate' },
        scopes: { [project.id]: { conversationMode: 'isolated', excludedSubdirs: ['99-Secret'] } },
      },
      capabilities: {
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        attachmentUpload: true,
        memoryAccess: 'none',
      },
    });
    const collabDevice = {
      deviceId: 'dev-proj-collab',
      deviceName: 'Collab Phone',
      platform: 'ios',
      principalId: collab.id,
      capabilities: new Set(['composer-ux-v1', 'projects-v1', 'projects-v2']),
    };
    const collabRes = await h.gateway.dispatchInvoke(collabDevice, 'composer.mentionCatalog', {
      botId: projBot.id,
      projectId: project.id,
      fileLimit: 200,
    });
    assert.equal(collabRes.ok, true);
    const collabItems = (collabRes as { ok: true; value: { items: Array<{ kind: string; relPath?: string }> } }).value
      .items;
    const collabPaths = collabItems.filter((i) => i.kind === 'file').map((i) => i.relPath);
    assert.ok(collabPaths.includes('01-Public/thesis.md'));
    assert.equal(collabPaths.includes('99-Secret/private.md'), false);

    // 4. Remote principal with project grant 'none' is denied at gateway ACL layer (anti-oracle).
    const outsider = h.aclStore.savePrincipal({
      displayName: 'Outsider',
      preset: 'viewer',
      bots: { grants: { [projBot.id]: 'read_only' } },
      groups: { grants: {} },
      flows: { grants: {}, canToggleSchedules: false },
      projects: { grants: {} },
      capabilities: {
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: false,
        attachmentUpload: false,
        memoryAccess: 'none',
      },
    });
    const outsiderDevice = {
      deviceId: 'dev-proj-outsider',
      deviceName: 'Outsider Phone',
      platform: 'ios',
      principalId: outsider.id,
      capabilities: new Set(['composer-ux-v1', 'projects-v1', 'projects-v2']),
    };
    const outsiderRes = await h.gateway.dispatchInvoke(outsiderDevice, 'composer.mentionCatalog', {
      botId: projBot.id,
      projectId: project.id,
      fileLimit: 200,
    });
    assert.equal(outsiderRes.ok, false);
    assert.equal((outsiderRes as { ok: false; error: { code: string } }).error.code, 'PROJECT_NOT_FOUND');

    // 5. Project session send resolves @file directly from project.rootPath and blocks excludedSubdirs.
    const projSess = (await h.domains.handlers['conversations.create']({
      botId: projBot.id,
      projectId: project.id,
      origin: { kind: 'remote', principalId: collab.id },
    })) as { id: string };
    const sendRes = (await h.domains.handlers['conversations.send']({
      botId: projBot.id,
      sessionId: projSess.id,
      requestId: 'req-proj-mention-1',
      text: `Read ${formatMentionToken('file', '01-Public/thesis.md', 'thesis.md')} and ${formatMentionToken('file', '99-Secret/private.md', 'private.md')}`,
      contextRefs: [
        { kind: 'dir', id: '01-Public', label: '01-Public' },
        { kind: 'dir', id: '99-Secret', label: '99-Secret' },
      ],
      origin: { kind: 'remote', principalId: collab.id },
    })) as { runId: string };
    const prepared = await h.domains.prepare(h.store.get<Run>('runs', sendRes.runId)!);
    const userPrompt = [...prepared.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    assert.ok(userPrompt.includes('PUBLIC_THESIS_CONTENT'));
    assert.match(userPrompt, /<mentioned-dir path="01-Public"[^>]*>[^<]*thesis.md/);
    assert.doesNotMatch(userPrompt, /<mentioned-dir path="99-Secret"/);
    assert.equal(userPrompt.includes('TOP_SECRET_ALPHA'), false);
  } finally {
    await h.cleanup();
  }
});
