import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type HostResponse, type Item, type Run } from '../../shared/host';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { createDomains } from '../domains';
import { isNonOwnerRun } from '../domains/trusted-policy';
import {
  createRemoteAclStore,
  defaultReadUsageFromStore,
  isRunMemoryAllowed,
  localDayKey,
  resolveEffectiveRunPolicy,
  resolveRunPrincipalId,
} from '../remote/acl';
import { createRemoteGateway } from '../remote/gateway';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createUsageService } from '../usage';
import { createScheduler } from './index';

test('B-33: schedules.runNow preserves caller origin, isolates non-owner schedule sessions, blocks owner-private rule.sessionId, and meters quota to caller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b33-sched-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });
  const scheduler = createScheduler(store, runtime, domains);
  const usage = createUsageService(store, { root: dataDir });

  const handlers: Record<string, (input: Data) => unknown> = {
    ...domains.handlers,
    ...scheduler.handlers,
  };
  const gateway = createRemoteGateway({
    store,
    aclStore,
    hostVersion: '0.1.3',
    isEnabled: () => true,
    getHostIdentity: async () => ({ hostId: 'host-b33', hostName: 'Test Host' }),
    invokeHostAction: async (action: string, input?: Data): Promise<HostResponse> => {
      const fn = handlers[action];
      if (!fn) return { ok: false, error: { code: 'UNKNOWN_ACTION', details: { action } } };
      try {
        return { ok: true, value: await fn(input ?? {}) };
      } catch (err) {
        if (err instanceof HostError) {
          return { ok: false, error: { code: err.code, details: err.details } };
        }
        throw err;
      }
    },
  });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Ops Trusted Bot',
      role: 'Automated Ops',
      workspacePath: ws,
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };

    domains.handlers['memory.save']!({
      botId: bot.id,
      text: 'OWNER_CONFIDENTIAL_MEMORY_B33',
      tier: 'essential',
    });

    const ownerPrivateSession = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Owner Private Session',
      visibility: 'private',
    }) as Item & { id: string };

    // Rule 1: BOT schedule with no explicit sessionId (auto-creates schedule session).
    const ruleAutoSession = scheduler.handlers['schedules.save']!({
      name: 'Daily Digest',
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Summarize daily status',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number };

    // Rule 2: BOT schedule explicitly bound to Owner's private session.
    const rulePrivateSession = scheduler.handlers['schedules.save']!({
      name: 'Private Digest',
      mode: 'bot',
      targetId: bot.id,
      sessionId: ownerPrivateSession.id,
      instruction: 'Summarize owner private items',
      frequency: 'daily',
      time: '10:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number };

    const member = aclStore.savePrincipal({
      displayName: 'Schedule Operator',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
      flows: { canToggleSchedules: true },
      capabilities: { memoryAccess: 'none', allowHostMcpAndCua: false },
      quota: { dailyTokenLimit: 1000 },
    });
    const memberDevice = {
      deviceId: 'dev-sched-member',
      deviceName: 'Operator Phone',
      platform: 'ios',
      principalId: member.id,
      capabilities: new Set(['remote-acl-v1']),
    };

    // 1. Owner runs ruleAutoSession -> uses owner schedule session (`purposeRef: rule.id`).
    const ownerRun = scheduler.handlers['schedules.runNow']!({
      id: ruleAutoSession.id,
      expectedVersion: ruleAutoSession.version,
      requestId: 'req-sched-owner-1',
    }) as Run;
    assert.equal(resolveRunPrincipalId(ownerRun), 'owner');
    const ownerSchedSession = store.get<Item & { purposeRef?: string; ownerPrincipalId?: string }>(
      'bot_sessions',
      String(ownerRun.request.target.sessionId),
    );
    assert.equal(ownerSchedSession?.purposeRef, ruleAutoSession.id);
    assert.equal(ownerSchedSession?.ownerPrincipalId, 'owner');

    // 2. Non-owner invokes schedules.runNow via Remote Gateway -> preserves principalId, isolated session, no trusted/shell/memory!
    const memberRes = await gateway.dispatchInvoke(memberDevice, 'schedules.runNow', {
      id: ruleAutoSession.id,
      expectedVersion: ruleAutoSession.version,
      requestId: 'req-sched-member-1',
    });
    assert.equal(memberRes.ok, true);
    const memberRun = (memberRes as { ok: true; value: Run }).value;
    assert.equal(memberRun.request.trigger, 'schedule_trial');
    assert.equal(memberRun.request.origin?.principalId, member.id);
    assert.equal(resolveRunPrincipalId(memberRun), member.id);

    const effectivePolicy = resolveEffectiveRunPolicy(aclStore, memberRun);
    assert.equal(isNonOwnerRun(memberRun, effectivePolicy), true);
    assert.equal(isRunMemoryAllowed(memberRun, effectivePolicy), false);

    const caps = evaluateRunCapabilities({
      store,
      run: memberRun,
      principalPolicy: effectivePolicy,
      probes: { dataRoot: dataDir },
    });
    assert.equal(caps.trustedEffective, false);
    assert.equal(caps.byId.shell.ready, false);
    assert.equal(caps.byId.memory.ready, false);

    // Session must be distinct from owner's schedule session and privately owned by member.
    assert.notEqual(memberRun.request.target.sessionId, ownerRun.request.target.sessionId);
    const memberSchedSession = store.get<
      Item & { purposeRef?: string; ownerPrincipalId?: string; visibility?: string }
    >('bot_sessions', String(memberRun.request.target.sessionId));
    assert.equal(memberSchedSession?.purposeRef, `${ruleAutoSession.id}:p:${member.id}`);
    assert.equal(memberSchedSession?.ownerPrincipalId, member.id);
    assert.equal(memberSchedSession?.visibility, 'private');

    // 3. Settling the member's schedule_trial run MUST attribute usage to member.id (NOT 'owner') and enforce dailyTokenLimit.
    const settledMemberRun: Run = {
      ...memberRun,
      status: 'succeeded',
      endedAt: Date.now(),
      usage: { inputTokens: 700, outputTokens: 500, totalTokens: 1200 },
    };
    store.put<Run>('runs', settledMemberRun);
    usage.onRunSettled(settledMemberRun);

    const localDay = localDayKey(Date.now());
    const monthPrefix = localDay.slice(0, 7);
    const memberUsage = defaultReadUsageFromStore(store, member.id, localDay, monthPrefix);
    const ownerUsage = defaultReadUsageFromStore(store, 'owner', localDay, monthPrefix);
    assert.equal(memberUsage.dailyTokens, 1200);
    assert.equal(ownerUsage.dailyTokens, 0);

    // Over dailyTokenLimit (1000) -> next schedules.runNow MUST be rejected with QUOTA_EXCEEDED!
    const overQuotaRes = await gateway.dispatchInvoke(memberDevice, 'schedules.runNow', {
      id: ruleAutoSession.id,
      expectedVersion: ruleAutoSession.version,
      requestId: 'req-sched-member-2',
    });
    assert.equal(overQuotaRes.ok, false);
    assert.equal((overQuotaRes as { ok: false; error: { code: string } }).error.code, 'QUOTA_EXCEEDED');

    // 4. Non-owner attempting schedules.runNow on a rule targeting Owner's private session MUST be rejected!
    aclStore.savePrincipal({
      id: member.id,
      expectedVersion: member.version,
      displayName: member.displayName,
      preset: member.preset,
      bots: member.bots,
      flows: member.flows,
      capabilities: member.capabilities,
      quota: { dailyTokenLimit: 100_000 },
    });
    const privRes = await gateway.dispatchInvoke(memberDevice, 'schedules.runNow', {
      id: rulePrivateSession.id,
      expectedVersion: rulePrivateSession.version,
      requestId: 'req-sched-member-priv',
    });
    assert.equal(privRes.ok, false);
    const privCode = (privRes as { ok: false; error: { code: string } }).error.code;
    assert.ok(privCode === 'SCHEDULE_NOT_FOUND' || privCode === 'ACL_FORBIDDEN', `Unexpected error code: ${privCode}`);
  } finally {
    scheduler.pause();
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
