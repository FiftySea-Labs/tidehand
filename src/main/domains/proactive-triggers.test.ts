import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  isInQuietHours,
  nextQuietWindowEndMs,
  type ProactiveFeedbackUiBlock,
  type QuietHoursConfig,
} from '@tidehand/remote-protocol';
import { computeEntityAvatarStates } from '../../renderer/shared/avatar/live-state';
import type { Data, Item, Models, Run } from '../../shared/host';
import { evaluateRunNotification, isProactiveRun } from '../desktop/notification-policy';
import { createLocalAgentApi } from '../local-agent';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';
import { signStandardWebhookPayload, signWebhookPayload } from './webhooks';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      map.set(key, value);
    },
    async remove(key: string) {
      map.delete(key);
    },
  };
}

type ModelHandler = (
  run: Run,
  callTool: (name: string, input: Data) => Promise<Data>,
) => Promise<string | { text: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }>;

function setupHarness(options?: { quietHours?: QuietHoursConfig; now?: () => number }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-proactive-'));
  const workspaceDir = join(root, 'work');
  mkdirSync(workspaceDir, { recursive: true });
  const store = openWorkspace(root);
  const secrets = createMemorySecrets();
  let currentQuietHours: QuietHoursConfig = options?.quietHours ?? {
    enabled: false,
    start: '22:30',
    end: '08:00',
    timeZone: 'UTC',
    allowUrgent: true,
  };

  const executedRuns: Run[] = [];
  let nextModelHandler: ModelHandler | undefined;

  const runtime = createRuntime(store, options?.now);
  const domains = createDomains(store, runtime.runs, secrets, undefined, { root, now: options?.now });
  domains.setGetGlobalQuietHours?.(() => currentQuietHours);

  const models: Models = {
    handlers: {},
    async execute(execution) {
      executedRuns.push(execution.run);
      const attemptId = execution.attempt({ kind: 'fake' });
      execution.phase(attemptId, 'accepted');
      let callSeq = 0;
      const callTool = async (name: string, input: Data) =>
        (await execution.callTool(attemptId, `call-${++callSeq}`, name, input)) as Data;
      const out = nextModelHandler
        ? await nextModelHandler(execution.run, callTool)
        : { text: 'Proactive update ready.', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } };
      const text = typeof out === 'string' ? out : out.text;
      if (text) execution.delta(text);
      return {
        text,
        usage:
          typeof out === 'string'
            ? { inputTokens: 100, outputTokens: 50, totalTokens: 150 }
            : (out.usage ?? { inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
      };
    },
  };

  runtime.configure(domains, models);
  runtime.resume();

  const scheduler = createScheduler(store, runtime, domains, options?.now);

  const bot = domains.handlers['bots.save']({
    name: 'Ops Assistant',
    role: 'Monitor workspace and report important updates.',
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
    selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-1' },
  }) as { id: string; version: number };

  const session = domains.handlers['conversations.create']({
    botId: bot.id,
    title: 'Main chat',
  }) as { id: string };

  const cleanup = async () => {
    scheduler.pause();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    workspaceDir,
    store,
    secrets,
    runtime,
    domains,
    scheduler,
    bot,
    session,
    executedRuns,
    cleanup,
    setQuietHours(next: QuietHoursConfig) {
      currentQuietHours = next;
    },
    setModelHandler(fn: ModelHandler | undefined) {
      nextModelHandler = fn;
    },
  };
}

test('Quiet Hours evaluates overnight windows and next window end accurately', () => {
  const overnight: QuietHoursConfig = {
    enabled: true,
    start: '22:30',
    end: '08:00',
    timeZone: 'UTC',
    allowUrgent: true,
  };
  const at2300 = Date.UTC(2026, 11, 2, 23, 0, 0);
  const at0730 = Date.UTC(2026, 11, 3, 7, 30, 0);
  const at0800 = Date.UTC(2026, 11, 3, 8, 0, 0);
  const at1400 = Date.UTC(2026, 11, 3, 14, 0, 0);

  assert.equal(isInQuietHours(at2300, overnight), true);
  assert.equal(isInQuietHours(at0730, overnight), true);
  assert.equal(isInQuietHours(at0800, overnight), false);
  assert.equal(isInQuietHours(at1400, overnight), false);

  const endMs = nextQuietWindowEndMs(at2300, overnight);
  assert.equal(endMs, Date.UTC(2026, 11, 3, 8, 0, 0));
});

test('Phase 0: updates lastAssistantMessageAt and bots.list unreadCount on proactive/scheduled chat writes and keeps Avatar done persistently', async () => {
  const h = setupHarness();
  try {
    h.setModelHandler(async () => 'Morning digest: 2 PRs ready for review.');

    const rule = h.scheduler.handlers['schedules.save']({
      name: 'Morning Digest',
      mode: 'bot',
      targetId: h.bot.id,
      sessionId: h.session.id,
      instruction: 'Summarize open PRs.',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
    }) as { id: string; version: number };

    const started = h.scheduler.handlers['schedules.runNow']({
      id: rule.id,
      expectedVersion: rule.version,
      requestId: 'req-phase0-unread',
    }) as Run;
    await h.runtime.runs.wait(started.id);

    const updatedSession = h.store.get<Item & { lastAssistantMessageAt?: number }>('bot_sessions', h.session.id);
    assert.equal(typeof updatedSession?.lastAssistantMessageAt, 'number');

    const listedBots = h.domains.handlers['bots.list']({}) as Array<{ id: string; unreadCount?: number }>;
    const listedBot = listedBots.find((b) => b.id === h.bot.id);
    assert.equal(listedBot?.unreadCount, 1);

    // Avatar live state stays `done` persistently even when no run finished within the last 10 minutes.
    const avatarStates = computeEntityAvatarStates({
      runs: [],
      waitingKeys: new Set(),
      bots: [{ id: h.bot.id, unreadCount: listedBot?.unreadCount }],
      flows: [],
      selectedKey: undefined,
    });
    assert.equal(avatarStates.get(`bot:${h.bot.id}`), 'done');
  } finally {
    await h.cleanup();
  }
});

test('Phase 1: defaults Proactive Check-in OFF, enforces Read-Only-First, audits silent checks, and emits actionable proposal cards with ignore-decay', async () => {
  const h = setupHarness();
  try {
    const initialCfg = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as {
      enabled: boolean;
      version: number;
    };
    assert.equal(initialCfg.enabled, false);

    // Enable proactive check-in with one checklist item
    h.domains.handlers['proactive.saveConfig']({
      botId: h.bot.id,
      expectedVersion: initialCfg.version,
      enabled: true,
      cadence: '1h',
      checklistItems: [{ id: 'chk-1', text: 'Check workspace status for release blockers', enabled: true }],
    });

    // 1. Silent heartbeat: write_file must be blocked in read-only mode, and proactive_stay_silent leaves zero chat messages but writes transparent audit log.
    let writeBlockedCode: string | undefined;
    h.setModelHandler(async (_run, callTool) => {
      try {
        await callTool('write_file', { path: 'bad.txt', content: 'nope' });
      } catch (err) {
        writeBlockedCode = err instanceof Error ? err.message : String(err);
      }
      await callTool('proactive_stay_silent', {
        reason: 'No blockers found.',
        nextDigest: 'All checks clean at T1.',
      });
      return 'Should be suppressed.';
    });

    const silentCheck = h.domains.handlers['proactive.runCheckNow']({ botId: h.bot.id }) as { runId: string };
    await h.runtime.runs.wait(silentCheck.runId);
    assert.ok(writeBlockedCode, 'write_file must be rejected in read-only heartbeat mode');

    const msgsAfterSilent = h.store
      .list<Item & { sessionId?: string; role?: string }>('messages')
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');
    assert.equal(msgsAfterSilent.length, 0);

    const auditLogs = h.domains.handlers['proactive.listAuditLogs']({ botId: h.bot.id }) as Array<{
      outcome: string;
      reason?: string;
    }>;
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0]?.outcome, 'silent');
    assert.equal(auditLogs[0]?.reason, 'No blockers found.');

    // 2. Active proactive emission with proposal action card
    h.setModelHandler(async (_run, callTool) => {
      await callTool('proactive_emit_feedback', {
        title: 'Release blocker detected',
        summary: 'CHANGELOG.md is missing the v0.2 entry.',
        reason: 'Upcoming release check',
        dataSources: ['Workspace'],
        sourceKey: 'heartbeat:blocker',
        actions: [
          {
            id: 'fix_changelog',
            label: 'Draft changelog entry',
            prompt: 'Draft v0.2 changelog entry',
            style: 'primary',
          },
        ],
      });
      return 'CHANGELOG.md is missing the v0.2 entry.';
    });

    const activeCheck = h.domains.handlers['proactive.runCheckNow']({ botId: h.bot.id }) as { runId: string };
    await h.runtime.runs.wait(activeCheck.runId);

    const msgsAfterEmit = h.store
      .list<Item & { sessionId?: string; role?: string; uiBlocks?: ProactiveFeedbackUiBlock[] }>('messages')
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');
    assert.equal(msgsAfterEmit.length, 1);
    const block = msgsAfterEmit[0]!.uiBlocks?.find((b) => b.kind === 'proactive_feedback');
    assert.equal(block?.sourceKind, 'heartbeat');
    assert.deepEqual(block?.dataSources, ['Workspace']);
    assert.equal(block?.actions[0]?.id, 'fix_changelog');

    // 3. Consecutive dismissals trigger automatic cadence step-down (anti-harassment decay)
    for (let i = 0; i < 3; i++) {
      h.domains.handlers['proactive.feedbackAction']({
        botId: h.bot.id,
        sessionId: h.session.id,
        messageId: msgsAfterEmit[0]!.id,
        blockId: block!.id,
        action: 'dismiss',
      });
    }
    const afterDecay = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as { cadence: string };
    assert.equal(afterDecay.cadence, '2h');
  } finally {
    await h.cleanup();
  }
});

test('Phase 1: defers non-urgent proactive feedback during Quiet Hours and flushes merged morning briefing once active', async () => {
  let fakeNow = Date.UTC(2026, 11, 2, 23, 15, 0);
  const h = setupHarness({
    quietHours: { enabled: true, start: '22:30', end: '08:00', timeZone: 'UTC', allowUrgent: true },
    now: () => fakeNow,
  });

  try {
    h.domains.handlers['proactive.saveConfig']({
      botId: h.bot.id,
      enabled: true,
      cadence: '2h',
      checklistItems: [{ id: 'chk-q', text: 'Watch build alerts', enabled: true }],
    });

    h.setModelHandler(async (_run, callTool) => {
      await callTool('proactive_emit_feedback', {
        title: 'Nightly build summary',
        summary: 'All 420 tests passed.',
        dataSources: ['CI'],
      });
      return 'All 420 tests passed.';
    });

    const check = h.domains.handlers['proactive.runCheckNow']({ botId: h.bot.id }) as { runId: string };
    await h.runtime.runs.wait(check.runId);

    const msgsNight = h.store
      .list<Item & { sessionId?: string; role?: string }>('messages')
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');
    assert.equal(msgsNight.length, 0);

    const briefings = h.domains.handlers['proactive.listBriefings']({ botId: h.bot.id }) as Array<{ id: string }>;
    assert.equal(briefings.length, 1);

    // Advance past quiet hours end (08:05 UTC next day) -> tick flushes briefing into main chat
    fakeNow = Date.UTC(2026, 11, 3, 8, 5, 0);
    h.domains.tick?.(fakeNow);

    const msgsMorning = h.store
      .list<Item & { sessionId?: string; role?: string; text: string; uiBlocks?: ProactiveFeedbackUiBlock[] }>(
        'messages',
      )
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');
    assert.equal(msgsMorning.length, 1);
    assert.match(msgsMorning[0]!.text, /Nightly build summary/);
    assert.equal(msgsMorning[0]!.uiBlocks?.[0]?.sourceKind, 'briefing');
  } finally {
    await h.cleanup();
  }
});

test('Phase 1: skips BOT schedule with zero tokens when preRunGuard finds no change', async () => {
  let fakeNow = Date.UTC(2026, 11, 2, 9, 0, 0);
  const h = setupHarness({ now: () => fakeNow });

  try {
    const rule = h.scheduler.handlers['schedules.save']({
      name: 'Release file watch',
      mode: 'bot',
      targetId: h.bot.id,
      sessionId: h.session.id,
      instruction: 'Inspect RELEASE_READY.txt',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      preRunGuard: { mode: 'file_exists', path: 'RELEASE_READY.txt' },
    }) as { id: string };

    const storedRule = h.store.get<Item & { nextAt?: number }>('schedules', rule.id)!;
    fakeNow = storedRule.nextAt!;
    h.scheduler.reconcile(false);

    assert.equal(h.executedRuns.length, 0);
    const occs = h.scheduler.handlers['schedules.occurrences']({ scheduleId: rule.id }) as Array<{
      status: string;
      reason?: string;
    }>;
    assert.equal(occs[0]?.status, 'skipped');
    assert.equal(occs[0]?.reason, 'PRE_GUARD_NO_CHANGE');
  } finally {
    await h.cleanup();
  }
});

test('Phase 2: supports Standard Webhooks signature, 7-day Delivery ID dedup, >32KB payload spill, real HTTP webhook & waitId wakeup', async () => {
  const h = setupHarness();
  const localApi = createLocalAgentApi(h.store, h.runtime.runs, h.root, {
    submitBotMessage: () => {
      throw new Error('not used in this test');
    },
    startFlow: () => {
      throw new Error('not used in this test');
    },
    dispatchWebhook: (input) => h.domains.handlers['webhooks.dispatchInbound']!(input) as Promise<Data>,
    wakeWait: (input) => h.domains.handlers['waits.wake']!(input) as Data,
  });

  try {
    await localApi.handlers['localApi.setEnabled']!({ enabled: true });
    const status = localApi.statusView();
    assert.ok(status.port && status.port > 0, 'Local API must listen on an ephemeral localhost port');

    const created = (await h.domains.handlers['webhooks.create']({
      name: 'CI Hook',
      target: { kind: 'bot', id: h.bot.id },
      enabled: true,
    })) as { webhook: { id: string }; signingSecret: string };

    // 1. Real HTTP POST with invalid signature returns 401
    const badResp = await fetch(`http://127.0.0.1:${status.port}/webhooks/${created.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tidehand-signature': 'v1=invalid',
        'x-tidehand-timestamp': String(Math.floor(Date.now() / 1000)),
      },
      body: JSON.stringify({ event: 'forged' }),
    });
    assert.equal(badResp.status, 401);

    // 2. Real HTTP POST with Standard Webhooks signature + >32KB spill + 7-day deduplication
    const hugeBody = JSON.stringify({ event: 'deploy', blob: 'x'.repeat(40_000) });
    const ts = Math.floor(Date.now() / 1000);
    const stdSig = signStandardWebhookPayload(hugeBody, created.signingSecret, 'msg_dup_1', ts);

    const firstHttp = await fetch(`http://127.0.0.1:${status.port}/webhooks/${created.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'msg_dup_1',
        'webhook-timestamp': String(ts),
        'webhook-signature': stdSig,
      },
      body: hugeBody,
    });
    assert.equal(firstHttp.status, 202);
    const first = (await firstHttp.json()) as {
      accepted: boolean;
      queued?: boolean;
      payloadFilePath?: string;
      runId?: string;
    };
    assert.equal(first.accepted, true);
    assert.equal(first.payloadFilePath, undefined, 'HTTP response must not leak local host file paths');
    const queuedEvents = h.store.list<Item & { webhookId: string; payloadFilePath?: string }>('webhook_event_queue');
    const spilled = queuedEvents.find((ev) => ev.webhookId === created.webhook.id);
    assert.ok(spilled?.payloadFilePath, '>32KB payload must spill to disk in webhook_event_queue');
    assert.equal(existsSync(spilled!.payloadFilePath!), true);
    if (first.runId) await h.runtime.runs.wait(first.runId);

    const dupHttp = await fetch(`http://127.0.0.1:${status.port}/webhooks/${created.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'msg_dup_1',
        'webhook-timestamp': String(ts),
        'webhook-signature': stdSig,
      },
      body: hugeBody,
    });
    assert.equal(dupHttp.status, 200);
    const dup = (await dupHttp.json()) as { accepted: boolean; deduplicated?: boolean };
    assert.equal(dup.deduplicated, true);

    // 3. Register async wait via BOT tool and wake it via webhook with waitId
    let registeredWaitId = '';
    h.setModelHandler(async (_run, callTool) => {
      const res = await callTool('await_event', {
        label: 'Wait for deploy callback',
        note: 'Verify deploy status and summarize for owner.',
        sourceKind: 'webhook',
      });
      registeredWaitId = String(res.waitId);
      return 'Waiting for deploy callback.';
    });
    const initSend = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: h.session.id,
      requestId: 'req-register-wait',
      text: 'Start waiting for deploy',
    }) as { runId: string };
    const initDone = await h.runtime.runs.wait(initSend.runId);
    assert.equal(initDone.status, 'succeeded', `await_event run failed: ${initDone.error ?? 'unknown'}`);
    assert.ok(registeredWaitId);

    h.setModelHandler(async () => 'Deploy callback received and verified.');
    const wakeBody = JSON.stringify({ waitId: registeredWaitId, status: 'green' });
    const nativeSig = signWebhookPayload(wakeBody, created.signingSecret, ts);
    const wakeHttp = await fetch(`http://127.0.0.1:${status.port}/webhooks/${created.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tidehand-signature': nativeSig,
        'x-tidehand-timestamp': String(ts),
        'x-tidehand-delivery-id': 'msg_wake_1',
      },
      body: wakeBody,
    });
    assert.equal(wakeHttp.status, 202);
    const wakeRes = (await wakeHttp.json()) as { accepted: boolean; wokenWaitId?: string; runId?: string };
    assert.equal(wakeRes.wokenWaitId, registeredWaitId);
    assert.ok(wakeRes.runId);
    await h.runtime.runs.wait(wakeRes.runId!);
  } finally {
    await localApi.close();
    await h.cleanup();
  }
});

test('Phase 2: enforces workspace path containment, owner-only M18 ACL, and BOT notification policy', async () => {
  const h = setupHarness();
  try {
    // Reject path traversal outside workspace
    assert.throws(
      () =>
        h.domains.handlers['watchers.save']({
          botId: h.bot.id,
          name: 'Bad watcher',
          kind: 'file_changed',
          relativePath: '../../etc',
          instruction: 'Read files',
        }),
      (err: unknown) => err instanceof Error && err.message.includes('WATCHER_PATH_OUTSIDE_WORKSPACE'),
    );

    // Valid watcher inside workspace
    writeFileSync(join(h.workspaceDir, 'notes.md'), '# hello', 'utf8');
    const saved = h.domains.handlers['watchers.save']({
      botId: h.bot.id,
      name: 'Notes watcher',
      kind: 'file_changed',
      relativePath: '.',
      glob: '*.md',
      instruction: 'Summarize markdown edits',
      maxRuns: 10,
    }) as { id: string; enabled: boolean };
    assert.equal(saved.enabled, true);

    // Owner-only M18 ACL enforcement for proactive-v1 actions
    const acl = createRemoteAclStore(h.store);
    const enforcer = createRemoteAclEnforcer({ store: h.store, aclStore: acl });
    const guestPolicy = acl.savePrincipal({ displayName: 'Family Member', preset: 'family' });
    const check = enforcer.authorizeRpc(guestPolicy, 'proactive.saveConfig', { botId: h.bot.id });
    assert.equal(check.allowed, false);

    // Notification policy marks proactive runs and respects bot muted level
    const fakeProactiveRun = {
      id: 'run-p1',
      status: 'succeeded',
      request: {
        requestId: 'r1',
        trigger: 'proactive',
        executor: { kind: 'bot', id: h.bot.id },
        target: { sessionId: h.session.id },
      },
      text: 'Important update',
      lastSeq: 1,
      createdAt: Date.now(),
    } as Run;
    const dec = evaluateRunNotification(fakeProactiveRun, { botNotificationLevel: 'needs_me' });
    assert.equal(dec.deliver, true);
    assert.equal(isProactiveRun(fakeProactiveRun), true);

    const mutedDec = evaluateRunNotification(fakeProactiveRun, { botNotificationLevel: 'muted' });
    assert.equal(mutedDec.deliver, false);
    assert.equal(mutedDec.reason, 'bot_muted');
  } finally {
    await h.cleanup();
  }
});
