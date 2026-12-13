import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createMcp } from '../domains/mcp';
import { createSecurityStampValidator } from '../domains/tools/security-stamps';
import { OWNER_PRINCIPAL_ID, buildPresetPrincipalPolicy } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createAttention } from './attention';
import { resolveAttentionRunLineage } from './attention-lineage';
import { createRuntime } from './runs';

function setupRuntimeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-cap-policy-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const attention = createAttention(
    store,
    (id) => store.get<Run>('runs', id),
    () => Date.now(),
  );
  return {
    dir,
    store,
    runtime,
    attention,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('A7: settleExecutorApprovalsOnTrustedUpgrade skips child BOT and Flow runs capped by origin.maxPermissionPolicyRank', async () => {
  const ctx = setupRuntimeStore();
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const ac3 = new AbortController();
  const ac4 = new AbortController();
  try {
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-parent',
      version: 1,
      name: 'Strict Ask Flow',
      permissionPolicy: 'ask',
    });
    ctx.store.put(STORE_TABLES.bots, {
      id: 'bot-child',
      version: 1,
      name: 'Child Bot',
      permissionPolicy: 'workspace_auto',
    });
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-child',
      version: 1,
      name: 'Child Flow',
      permissionPolicy: 'workspace_auto',
    });

    const parentRun = ctx.runtime.runs.start({
      requestId: 'req-parent-flow',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'flow-parent' },
      target: { flowId: 'flow-parent' },
      input: {},
      origin: { kind: 'desktop', isOwner: true },
    });

    // 1. Capped child BOT run (maxPermissionPolicyRank: 0 -> ask)
    const cappedBotRunAsk = ctx.runtime.runs.start({
      requestId: 'req-child-bot-ask',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-child' },
      target: { sessionId: 'sess-child-1' },
      input: {},
      parentRunId: parentRun.id,
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 0 },
    });
    ctx.store.put<Run>('runs', { ...ctx.runtime.runs.get(cappedBotRunAsk.id)!, status: 'waiting_approval' });

    // 2. Capped child BOT run (maxPermissionPolicyRank: 1 -> workspace_auto)
    const cappedBotRunAuto = ctx.runtime.runs.start({
      requestId: 'req-child-bot-auto',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-child' },
      target: { sessionId: 'sess-child-2' },
      input: {},
      parentRunId: parentRun.id,
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 1 },
    });
    ctx.store.put<Run>('runs', { ...ctx.runtime.runs.get(cappedBotRunAuto.id)!, status: 'waiting_approval' });

    // 3. Uncapped child BOT run (control case: should auto-settle on trusted upgrade)
    const uncappedBotRun = ctx.runtime.runs.start({
      requestId: 'req-child-bot-uncapped',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-child' },
      target: { sessionId: 'sess-child-3' },
      input: {},
      parentRunId: parentRun.id,
      origin: { kind: 'desktop', isOwner: true },
    });
    ctx.store.put<Run>('runs', { ...ctx.runtime.runs.get(uncappedBotRun.id)!, status: 'waiting_approval' });

    // 4. Capped child Flow run (maxPermissionPolicyRank: 0 -> ask)
    const cappedFlowRun = ctx.runtime.runs.start({
      requestId: 'req-child-flow-ask',
      trigger: 'object_call',
      executor: { kind: 'flow', id: 'flow-child' },
      target: { flowId: 'flow-child' },
      input: {},
      parentRunId: parentRun.id,
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 0 },
    });
    ctx.store.put<Run>('runs', { ...ctx.runtime.runs.get(cappedFlowRun.id)!, status: 'waiting_approval' });

    const p1 = ctx.attention.ask(
      ctx.runtime.runs.get(cappedBotRunAsk.id)!,
      'approval',
      { type: 'shell_command', toolName: 'run_shell', riskLevel: 'medium', reason: 'TOOL_APPROVAL_REQUIRED' },
      ac1.signal,
    );
    const p2 = ctx.attention.ask(
      ctx.runtime.runs.get(cappedBotRunAuto.id)!,
      'approval',
      { type: 'shell_command', toolName: 'run_shell', riskLevel: 'medium', reason: 'TOOL_APPROVAL_REQUIRED' },
      ac2.signal,
    );
    const p3 = ctx.attention.ask(
      ctx.runtime.runs.get(uncappedBotRun.id)!,
      'approval',
      { type: 'shell_command', toolName: 'run_shell', riskLevel: 'medium', reason: 'TOOL_APPROVAL_REQUIRED' },
      ac3.signal,
    );
    const p4 = ctx.attention.ask(
      ctx.runtime.runs.get(cappedFlowRun.id)!,
      'approval',
      { type: 'shell_command', toolName: 'run_shell', riskLevel: 'medium', reason: 'TOOL_APPROVAL_REQUIRED' },
      ac4.signal,
    );
    p1.catch(() => {});
    p2.catch(() => {});
    p3.catch(() => {});
    p4.catch(() => {});

    // Upgrade child BOT to trusted and trigger trusted-upgrade settlement.
    ctx.store.put(STORE_TABLES.bots, {
      id: 'bot-child',
      version: 2,
      name: 'Child Bot',
      permissionPolicy: 'trusted',
    });
    const botSettled = ctx.attention.settleBotApprovalsOnTrustedUpgrade('bot-child');
    assert.equal(botSettled, 1, 'only the uncapped child BOT approval may auto-settle');

    // Uncapped run approval resolves cleanly.
    const uncappedDecision = await p3;
    assert.equal((uncappedDecision as Data).decision, 'allow');

    // Both capped child BOT approvals must remain pending.
    const allAttentions = ctx.attention.handlers['attention.list']!({}) as Array<{ runId: string; status: string }>;
    assert.equal(
      allAttentions.find((a) => a.runId === cappedBotRunAsk.id)?.status,
      'pending',
      'maxPermissionPolicyRank=0 child BOT approval must stay pending on trusted upgrade',
    );
    assert.equal(
      allAttentions.find((a) => a.runId === cappedBotRunAuto.id)?.status,
      'pending',
      'maxPermissionPolicyRank=1 child BOT approval must stay pending on trusted upgrade',
    );

    // Upgrade child Flow to trusted and trigger trusted-upgrade settlement.
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-child',
      version: 2,
      name: 'Child Flow',
      permissionPolicy: 'trusted',
    });
    const flowSettled = ctx.attention.settleFlowApprovalsOnTrustedUpgrade('flow-child');
    assert.equal(flowSettled, 0, 'capped child Flow approval must NOT auto-settle on trusted upgrade');
    const refreshed = ctx.attention.handlers['attention.list']!({}) as Array<{ runId: string; status: string }>;
    assert.equal(refreshed.find((a) => a.runId === cappedFlowRun.id)?.status, 'pending');
  } finally {
    ac1.abort();
    ac2.abort();
    ac3.abort();
    ac4.abort();
    ctx.cleanup();
  }
});

test('A7: attention-lineage reports clamped effective executorPermissionPolicy under origin.maxPermissionPolicyRank', () => {
  const ctx = setupRuntimeStore();
  try {
    ctx.store.put(STORE_TABLES.bots, {
      id: 'bot-trusted',
      version: 1,
      name: 'Trusted Bot',
      permissionPolicy: 'trusted',
    });
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-trusted',
      version: 1,
      name: 'Trusted Flow',
      permissionPolicy: 'trusted',
    });

    const getRun = (id: string) => ctx.store.get<Run>('runs', id);

    const botCappedAsk = ctx.runtime.runs.start({
      requestId: 'req-lineage-bot-0',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-trusted' },
      target: { sessionId: 's1' },
      input: {},
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 0 },
    });
    assert.equal(
      resolveAttentionRunLineage(ctx.store, botCappedAsk, getRun).executorPermissionPolicy,
      'ask',
      'trusted BOT under maxPermissionPolicyRank=0 must report ask in attention lineage',
    );

    const botCappedAuto = ctx.runtime.runs.start({
      requestId: 'req-lineage-bot-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-trusted' },
      target: { sessionId: 's2' },
      input: {},
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 1 },
    });
    assert.equal(
      resolveAttentionRunLineage(ctx.store, botCappedAuto, getRun).executorPermissionPolicy,
      'workspace_auto',
      'trusted BOT under maxPermissionPolicyRank=1 must report workspace_auto in attention lineage',
    );

    const flowCappedAsk = ctx.runtime.runs.start({
      requestId: 'req-lineage-flow-0',
      trigger: 'object_call',
      executor: { kind: 'flow', id: 'flow-trusted' },
      target: { flowId: 'flow-trusted' },
      input: {},
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 0 },
    });
    assert.equal(
      resolveAttentionRunLineage(ctx.store, flowCappedAsk, getRun).executorPermissionPolicy,
      'ask',
      'trusted Flow under maxPermissionPolicyRank=0 must report ask in attention lineage',
    );

    const botUncapped = ctx.runtime.runs.start({
      requestId: 'req-lineage-bot-uncapped',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-trusted' },
      target: { sessionId: 's3' },
      input: {},
      origin: { kind: 'desktop', isOwner: true },
    });
    assert.equal(resolveAttentionRunLineage(ctx.store, botUncapped, getRun).executorPermissionPolicy, 'trusted');
  } finally {
    ctx.cleanup();
  }
});

test('A7: capabilitySecurityStamps clamps permissionPolicy and trustedOwnerFlow under origin.maxPermissionPolicyRank while preserving principal digest', () => {
  const ctx = setupRuntimeStore();
  try {
    ctx.store.put(STORE_TABLES.bots, {
      id: 'bot-trusted',
      version: 1,
      name: 'Trusted Bot',
      permissionPolicy: 'trusted',
      workspacePath: '/tmp/ws-bot',
    });
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-trusted-ro',
      version: 1,
      name: 'Trusted Read-Only Flow',
      permissionPolicy: 'trusted',
      allowWorkspaceWrite: false,
      workspacePath: '/tmp/ws-flow',
    });

    const ownerPolicy = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 1, 1);
    const familyPolicy = buildPresetPrincipalPolicy('family', 'member:alice', 'Alice', 1, 1);
    const mcp = createMcp(ctx.store);
    const validator = createSecurityStampValidator({
      store: ctx.store,
      mcp,
      resolveRunPolicy: (run) => (run.request.origin?.principalId === 'member:alice' ? familyPolicy : ownerPolicy),
    });

    const cappedBotRun = ctx.runtime.runs.start({
      requestId: 'req-stamp-bot-0',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-trusted' },
      target: { sessionId: 's-stamp-1' },
      input: {},
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 0 },
    });
    const botMeta = validator.buildAuthorizationMetadata(cappedBotRun);
    assert.equal(
      botMeta.capabilityStamps.permissionPolicy,
      'ask',
      'trusted BOT under maxPermissionPolicyRank=0 must stamp permissionPolicy as ask',
    );

    const cappedFlowRun = ctx.runtime.runs.start({
      requestId: 'req-stamp-flow-1',
      trigger: 'object_call',
      executor: { kind: 'flow', id: 'flow-trusted-ro' },
      target: { flowId: 'flow-trusted-ro' },
      input: {},
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 1 },
    });
    const cappedFlowMeta = validator.buildAuthorizationMetadata(cappedFlowRun);
    assert.equal(
      cappedFlowMeta.capabilityStamps.permissionPolicy,
      'workspace_auto',
      'trusted Flow under maxPermissionPolicyRank=1 must stamp permissionPolicy as workspace_auto',
    );
    assert.equal(
      cappedFlowMeta.capabilityStamps.allowWorkspaceWrite,
      false,
      'capped trusted Flow with allowWorkspaceWrite:false must NOT inherit trustedOwnerFlow write bypass',
    );

    const uncappedFlowRun = ctx.runtime.runs.start({
      requestId: 'req-stamp-flow-uncapped',
      trigger: 'object_call',
      executor: { kind: 'flow', id: 'flow-trusted-ro' },
      target: { flowId: 'flow-trusted-ro' },
      input: {},
      origin: { kind: 'desktop', isOwner: true },
    });
    const uncappedFlowMeta = validator.buildAuthorizationMetadata(uncappedFlowRun);
    assert.equal(uncappedFlowMeta.capabilityStamps.permissionPolicy, 'trusted');
    assert.equal(uncappedFlowMeta.capabilityStamps.allowWorkspaceWrite, true);

    // Verify principalSecurityDigest isolation remains intact across principals.
    const familyRun = ctx.runtime.runs.start({
      requestId: 'req-stamp-family',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-trusted' },
      target: { sessionId: 's-stamp-family' },
      input: {},
      origin: { kind: 'remote', principalId: 'member:alice', maxPermissionPolicyRank: 0 },
    });
    const familyMeta = validator.buildAuthorizationMetadata(familyRun);
    assert.notEqual(
      familyMeta.authorizationStamp,
      botMeta.authorizationStamp,
      'principalSecurityDigest isolation must distinguish owner vs non-owner principals',
    );
  } finally {
    ctx.cleanup();
  }
});
