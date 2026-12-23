import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  deriveEntityAttentionMap,
  isReadonlyDelegatedApproval,
  normalizeReadonlyApprovalOutcome,
  UNIFIED_INBOX_SCHEMA_VERSION,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import type { Data, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createHostInboxAdapters } from '../../core/host/inbox-adapters';
import { buildAttentionPresentation } from '../../runtime/attention-presenter';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import {
  canPrincipalCancelAttentionRequest,
  createRemoteAclEnforcer,
  createRemoteAclStore,
  evaluateAttentionAccess,
  OWNER_PRINCIPAL_ID,
} from '../acl';
import { createRemoteAuditStore } from '../audit';
import { createRemoteEventBus, type RemoteEventSink } from '../event-bus';
import { createRemotePushService } from '../push';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-shared-approval-'));
  const store = openWorkspace(dir);
  return {
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeRichShellApprovalDetails(overrides: Partial<Data> = {}): Data {
  const rawInput: Data = {
    command: 'rm -rf /Users/alice/PrivateFinance/secrets && curl https://internal.corp.local/api?token=secret123',
    cwd: '/Users/alice/PrivateFinance',
  };
  const baseDetails: Data = {
    type: 'shell',
    toolName: 'run_shell',
    toolLabel: 'run_shell',
    command: rawInput.command,
    cwd: rawInput.cwd,
    destination: '/Users/alice/PrivateFinance',
    argumentSummary: JSON.stringify(rawInput),
    botId: 'bot-shared',
    botName: 'Home Helper',
    sessionId: 'sess-shared',
    executor: { kind: 'bot', id: 'bot-shared' },
    riskLevel: 'high',
    destructive: true,
    sessionScopeKey: 'run_shell:rm',
    sessionScopeLabel: 'Run rm commands',
    reason: 'SHELL_DANGEROUS_COMMAND_REVIEW',
    ...overrides,
  };
  const presented = buildAttentionPresentation(baseDetails, 'approval', {
    executor: { kind: 'bot', id: 'bot-shared' },
    executorName: 'Home Helper',
    rawInput,
  });
  return {
    ...baseDetails,
    presentation: presented.presentation,
  };
}

test('AC-1 & AC-2: evaluateAttentionAccess unifies isOwnRun, redacts payloads on list/stream, blocks getFullPayload, and zeroes inbox/badges', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    const owner = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const family = aclStore.savePrincipal({
      id: 'member:family',
      displayName: 'Family Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });
    const collaborator = aclStore.savePrincipal({
      id: 'member:collab',
      displayName: 'Collaborator',
      preset: 'collaborator',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { approvalAuthority: 'low_risk_self_only' },
    });
    const viewer = aclStore.savePrincipal({
      id: 'member:viewer',
      displayName: 'Read-Only Viewer',
      preset: 'viewer',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'read_only' }, canCreateDedicatedBot: false },
      capabilities: { approvalAuthority: 'none' },
    });

    store.put(STORE_TABLES.bots, { id: 'bot-shared', name: 'Home Helper', version: 1, archived: false });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-shared',
      botId: 'bot-shared',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      purpose: 'chat',
      updatedAt: 1000,
    });

    const familyRun: Run = {
      id: 'run-family-1',
      status: 'waiting_approval',
      lastSeq: 0,
      text: '',
      createdAt: 1000,
      updatedAt: 1000,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'remote_mobile', principalId: family.id },
      },
    } as unknown as Run;

    const ownerLowRiskRun: Run = {
      id: 'run-owner-1',
      status: 'waiting_approval',
      lastSeq: 0,
      text: '',
      createdAt: 1100,
      updatedAt: 1100,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    } as unknown as Run;

    store.put(STORE_TABLES.runs, familyRun);
    store.put(STORE_TABLES.runs, ownerLowRiskRun);

    const familyShellApproval = {
      id: 'att-family-shell',
      version: 1,
      runId: familyRun.id,
      kind: 'approval' as const,
      status: 'pending',
      createdAt: 1001,
      details: makeRichShellApprovalDetails(),
    };
    const ownerLowRiskApproval = {
      id: 'att-owner-low',
      version: 1,
      runId: ownerLowRiskRun.id,
      kind: 'approval' as const,
      status: 'pending',
      createdAt: 1101,
      details: makeRichShellApprovalDetails({
        type: 'file',
        toolName: 'edit_file',
        riskLevel: 'low',
        destructive: false,
        reason: 'TOOL_APPROVAL_REQUIRED',
        path: '/Users/alice/PrivateFinance/budget.xlsx',
      }),
    };
    store.put(STORE_TABLES.attention_requests, familyShellApproval);
    store.put(STORE_TABLES.attention_requests, ownerLowRiskApproval);

    // 1. Collaborator (`low_risk_self_only`) viewing Owner's low-risk approval in a shared session
    //    MUST be treated as delegatedToOwner (closing previous isOwnRun drift).
    const collabOnOwnerAccess = evaluateAttentionAccess(store, collaborator, ownerLowRiskApproval, ownerLowRiskRun);
    assert.equal(collabOnOwnerAccess.visible, true);
    assert.equal(collabOnOwnerAccess.canRespond, false);
    assert.equal(collabOnOwnerAccess.delegatedToOwner, true);
    assert.equal(collabOnOwnerAccess.canCancelRequest, false);
    assert.equal(collabOnOwnerAccess.countsAsActionable, false);

    // 2. Family requester (`delegate_to_owner`) gets redacted readonly waiting DTO with canCancelRequest=true.
    const familyList = enforcer.filterRpcResult(family, 'attention.list', {}, [
      familyShellApproval,
      ownerLowRiskApproval,
    ]) as Array<Record<string, unknown>>;
    assert.equal(familyList.length, 2);

    const familySelfCard = familyList.find((item) => item.id === familyShellApproval.id)!;
    assert.equal(familySelfCard.delegatedToOwner, true);
    assert.equal(familySelfCard.approvalViewMode, 'readonly_waiting');
    assert.equal(familySelfCard.canCancelRequest, true);
    assert.equal(familySelfCard.cancelTargetRunId, familyRun.id);
    assert.equal(familySelfCard.redactedCategory, 'shell');
    assert.equal(isReadonlyDelegatedApproval(familySelfCard), true);

    // Bystander card for Owner's run has canCancelRequest=false.
    const familyBystanderCard = familyList.find((item) => item.id === ownerLowRiskApproval.id)!;
    assert.equal(familyBystanderCard.delegatedToOwner, true);
    assert.equal(familyBystanderCard.canCancelRequest, false);
    assert.equal(familyBystanderCard.cancelTargetRunId, undefined);

    // Viewer (`read_only`) never sees canCancelRequest=true.
    const viewerList = enforcer.filterRpcResult(viewer, 'attention.list', {}, [familyShellApproval]) as Array<
      Record<string, unknown>
    >;
    assert.equal(viewerList[0]?.canCancelRequest, false);

    // Strict allowlist verification: zero commands, paths, URLs, secrets, toolName, or rawArguments leaked!
    const serialized = JSON.stringify(familySelfCard);
    assert.equal(serialized.includes('PrivateFinance'), false);
    assert.equal(serialized.includes('rm -rf'), false);
    assert.equal(serialized.includes('internal.corp.local'), false);
    assert.equal(serialized.includes('secret123'), false);
    assert.equal(serialized.includes('run_shell'), false);
    assert.equal(serialized.includes('argumentSummary'), false);
    const details = familySelfCard.details as Record<string, unknown>;
    const presentation = details.presentation as Record<string, unknown>;
    assert.equal(presentation.schemaVersion, 1);
    assert.equal(presentation.targetLabel, undefined);
    assert.deepEqual(presentation.preview, { kind: 'key_value', rows: [] });
    assert.deepEqual(presentation.technical, { toolName: 'restricted_action', truncated: false });

    // Owner still receives the full unredacted approval with requester attribution.
    const ownerList = enforcer.filterRpcResult(owner, 'attention.list', {}, [familyShellApproval]) as Array<
      Record<string, unknown>
    >;
    assert.equal(ownerList[0]?.delegatedToOwner, undefined);
    assert.equal(ownerList[0]?.requestedByPrincipalId, family.id);
    assert.equal(ownerList[0]?.requestedByDisplayName, 'Family Member');
    assert.equal(JSON.stringify(ownerList[0]).includes('PrivateFinance'), true);

    // 3. `attention.getFullPayload` is blocked with ACL_FORBIDDEN for non-approving principals, allowed for Owner.
    const familyFullPayload = enforcer.authorizeRpc(family, 'attention.getFullPayload', {
      attentionId: familyShellApproval.id,
    });
    assert.equal(familyFullPayload.allowed, false);
    assert.equal(familyFullPayload.code, 'ACL_FORBIDDEN');

    const collabOwnerPayload = enforcer.authorizeRpc(collaborator, 'attention.getFullPayload', {
      attentionId: ownerLowRiskApproval.id,
    });
    assert.equal(collabOwnerPayload.allowed, false);
    assert.equal(collabOwnerPayload.code, 'ACL_FORBIDDEN');

    const ownerFullPayload = enforcer.authorizeRpc(owner, 'attention.getFullPayload', {
      attentionId: familyShellApproval.id,
    });
    assert.equal(ownerFullPayload.allowed, true);

    // 4. Unified Inbox, inbox-adapters, hostSummary, entity-attention legacy fallback, and conversations.list
    //    all report ZERO pending actionable badges for non-approving principals.
    const rawInbox: UnifiedInboxSnapshot = {
      schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
      revision: 1,
      generatedAt: 2000,
      counts: { totalPending: 2, actionable: 2, decide: 2, fix: 0, suggest: 0, unread: 0 },
      items: [
        {
          id: `attention_approval:${familyShellApproval.id}`,
          kind: 'attention_approval',
          group: 'decide',
          ref: familyShellApproval.id,
          createdAt: 1001,
          updatedAt: 1001,
          fingerprint: 'fp-1',
          availability: 'all',
          blocking: true,
          batchActions: [],
          entity: { kind: 'bot', id: 'bot-shared', name: 'Home Helper', sessionId: 'sess-shared', runId: familyRun.id },
          title: 'Run shell',
          summary: 'rm -rf',
          payload: { attention: familyShellApproval },
        },
      ],
      unreadConversations: [],
      resolved: [
        {
          id: `attention_approval:${familyShellApproval.id}`,
          kind: 'attention_approval',
          ref: familyShellApproval.id,
          entity: { kind: 'bot', id: 'bot-shared', name: 'Home Helper', sessionId: 'sess-shared', runId: familyRun.id },
          title: 'Run shell',
          status: 'approved',
          resolvedAt: 1500,
          restorable: false,
        },
      ],
    };

    const familyInbox = enforcer.filterRpcResult(family, 'inbox.snapshot', {}, rawInbox) as UnifiedInboxSnapshot;
    assert.equal(familyInbox.items.length, 0);
    assert.equal(familyInbox.resolved.length, 0);
    assert.equal(familyInbox.counts.decide, 0);
    assert.equal(familyInbox.counts.actionable, 0);

    const ownerInbox = enforcer.filterRpcResult(owner, 'inbox.snapshot', {}, rawInbox) as UnifiedInboxSnapshot;
    assert.equal(ownerInbox.items.length, 1);
    assert.equal(ownerInbox.counts.actionable, 1);

    const inboxAdapters = createHostInboxAdapters({
      store,
      domains: { handlers: {} } as never,
      remoteAcl: aclStore,
      getRemoteService: () => undefined,
      invokeAction: async () => ({ ok: true, value: {} }),
      warn: () => {},
    });
    assert.equal(inboxAdapters.authorize!.canReadItem(family.id, rawInbox.items[0]!), false);
    assert.equal(inboxAdapters.authorize!.canReadItem(OWNER_PRINCIPAL_ID, rawInbox.items[0]!), true);

    const familySummary = enforcer.buildScopedHostSummary(family);
    assert.equal(familySummary.pendingAttentionCount, 0);
    const ownerSummary = enforcer.buildScopedHostSummary(owner);
    assert.equal(ownerSummary.pendingAttentionCount, 2);

    const legacyMap = deriveEntityAttentionMap({
      attentions: [familySelfCard as never],
      runs: [familyRun as never],
    });
    assert.equal(legacyMap.size, 0);

    // Session list `runtimeSummary` drops `pendingAttentionCount` to 0 and downgrades `awaiting` -> `running`.
    const filteredSessions = enforcer.filterRpcResult(family, 'conversations.list', { botId: 'bot-shared' }, [
      {
        id: 'sess-shared',
        botId: 'bot-shared',
        ownerPrincipalId: OWNER_PRINCIPAL_ID,
        visibility: 'shared',
        runtimeSummary: {
          state: 'awaiting',
          queuedCount: 0,
          pendingAttentionCount: 2,
          unreadDone: false,
          hasUnreadMessage: false,
        },
      },
    ]) as Array<{ runtimeSummary: { state: string; pendingAttentionCount: number } }>;
    assert.equal(filteredSessions[0]?.runtimeSummary.pendingAttentionCount, 0);
    assert.equal(filteredSessions[0]?.runtimeSummary.state, 'running');

    // 5. Event bus redacts BOTH `attention.created` and live waiting `run.step` payloads for family,
    //    while Owner receives unredacted payloads.
    const familyEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const ownerEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const bus = createRemoteEventBus({
      store,
      aclStore,
      getDevicePrincipal: (deviceId) => (deviceId === 'dev-family' ? family.id : OWNER_PRINCIPAL_ID),
    });
    bus.subscribe(
      'dev-family',
      ((msg) => familyEvents.push({ type: msg.type, payload: msg.payload })) as RemoteEventSink,
      ['attention:inbox', `run:${familyRun.id}`],
    );
    bus.subscribe(
      'dev-owner',
      ((msg) => ownerEvents.push({ type: msg.type, payload: msg.payload })) as RemoteEventSink,
      ['attention:inbox', `run:${familyRun.id}`],
    );

    bus.emitAttention('attention.created', familyShellApproval as unknown as Record<string, unknown>);
    bus.emitRunEvent(familyRun.id, 1, 'tool_start', {
      id: 'step-1',
      name: 'run_shell',
      status: 'waiting',
      label: 'rm -rf /Users/alice/PrivateFinance',
      inputPreview: 'rm -rf /Users/alice/PrivateFinance',
      command: 'rm -rf /Users/alice/PrivateFinance',
    });

    const familyAttEv = familyEvents.find((ev) => ev.type === 'attention.created');
    assert.ok(familyAttEv);
    assert.equal(familyAttEv.payload.delegatedToOwner, true);
    assert.equal(JSON.stringify(familyAttEv.payload).includes('PrivateFinance'), false);

    const familyStepEv = familyEvents.find((ev) => ev.type === 'run.step');
    assert.ok(familyStepEv);
    assert.equal(JSON.stringify(familyStepEv.payload).includes('PrivateFinance'), false);
    assert.equal(familyStepEv.payload.command, undefined);

    const ownerStepEv = ownerEvents.find((ev) => ev.type === 'run.step');
    assert.ok(ownerStepEv);
    assert.equal(JSON.stringify(ownerStepEv.payload).includes('PrivateFinance'), true);
  } finally {
    cleanup();
  }
});

test('AC-2 & AC-4: attention.cancelRequest aborts requester run (and bubbled root run), blocks bystanders, guards admin race, and routes pushes strictly to approvers', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const audit = createRemoteAuditStore(store);

    const family = aclStore.savePrincipal({
      id: 'member:family-cancel',
      displayName: 'Family Member',
      preset: 'family',
      bots: {
        defaultMode: 'none',
        grants: { 'bot-root': 'chat_shared', 'bot-child': 'chat_shared' },
        canCreateDedicatedBot: false,
      },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });
    const bystander = aclStore.savePrincipal({
      id: 'member:bystander',
      displayName: 'Other Family Member',
      preset: 'family',
      bots: {
        defaultMode: 'none',
        grants: { 'bot-root': 'chat_shared', 'bot-child': 'chat_shared' },
        canCreateDedicatedBot: false,
      },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });

    store.put(STORE_TABLES.bots, { id: 'bot-root', name: 'Root BOT', version: 1, archived: false });
    store.put(STORE_TABLES.bots, { id: 'bot-child', name: 'Child BOT', version: 1, archived: false });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-root',
      botId: 'bot-root',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      purpose: 'chat',
      updatedAt: 1000,
    });

    const runtime = createRuntime(store, () => Date.now());
    const settledStatuses: Array<{ id: string; status: string }> = [];
    runtime.onAttention({
      onSettled: (rec) => settledStatuses.push({ id: rec.id, status: rec.status }),
    });

    const rootRun: Run = {
      id: 'run-root-1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 1000,
      updatedAt: 1000,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-root' },
        target: { sessionId: 'sess-root' },
        origin: { kind: 'remote_mobile', principalId: family.id },
      },
    } as unknown as Run;
    const childRun: Run = {
      id: 'run-child-1',
      status: 'waiting_approval',
      lastSeq: 0,
      text: '',
      createdAt: 1001,
      updatedAt: 1001,
      request: {
        trigger: 'object_call',
        parentRunId: rootRun.id,
        executor: { kind: 'bot', id: 'bot-child' },
        target: { sessionId: 'sess-root' },
        origin: {
          kind: 'remote_mobile',
          principalId: family.id,
          caller: { kind: 'bot', id: 'bot-root' },
          parentSessionId: 'sess-root',
        },
      },
    } as unknown as Run;
    store.put(STORE_TABLES.runs, rootRun);
    store.put(STORE_TABLES.runs, childRun);

    const bubbledApproval = {
      id: 'att-bubbled-1',
      version: 1,
      runId: childRun.id,
      kind: 'approval' as const,
      status: 'pending',
      createdAt: 1002,
      details: makeRichShellApprovalDetails({
        botId: 'bot-child',
        botName: 'Child BOT',
        rootRunId: rootRun.id,
        rootBotId: 'bot-root',
        rootSessionId: 'sess-root',
      }),
    };
    store.put(STORE_TABLES.attention_requests, bubbledApproval);

    // Push routing check: ONLY owner device receives approval push, never family requester or bystander.
    const pushedDevices: string[] = [];
    const vaultMap = new Map<string, string>();
    const secrets = {
      get: async (k: string) => vaultMap.get(k),
      set: async (k: string, v: string) => {
        vaultMap.set(k, v);
      },
    };
    const pushSvc = createRemotePushService({
      store,
      secrets,
      aclStore,
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
      deliverToGateway: async (payload) => {
        pushedDevices.push(payload.deviceId);
        return { forwarded: true };
      },
    });
    const secret32 = Buffer.alloc(32, 7).toString('base64url');
    store.put('remote_devices', {
      id: 'dev-owner',
      name: 'Owner iPhone',
      status: 'active',
      principalId: OWNER_PRINCIPAL_ID,
    });
    store.put('remote_devices', {
      id: 'dev-family',
      name: 'Family iPhone',
      status: 'active',
      principalId: family.id,
    });
    await pushSvc.register('dev-owner', { platform: 'ios', pushToken: 'tok-owner', pushSealSecret: secret32 });
    await pushSvc.register('dev-family', { platform: 'ios', pushToken: 'tok-family', pushSealSecret: secret32 });
    await pushSvc.onAttentionCreated(bubbledApproval);
    assert.deepEqual(pushedDevices, ['dev-owner']);
    pushSvc.close();

    // Bystander cannot cancel family's bubbled child request (anti-enumeration -> ATTENTION_NOT_FOUND)
    // and cannot cancel a visible direct shared-session request (ACL_FORBIDDEN / REQUESTER_ONLY).
    const bystanderCheck = canPrincipalCancelAttentionRequest(store, bystander, bubbledApproval, childRun);
    assert.equal(bystanderCheck.allowed, false);
    const bystanderRpc = enforcer.authorizeRpc(bystander, 'attention.cancelRequest', {
      attentionId: bubbledApproval.id,
    });
    assert.equal(bystanderRpc.allowed, false);
    assert.equal(bystanderRpc.code, 'ATTENTION_NOT_FOUND');

    const directRootApproval = {
      id: 'att-direct-root-1',
      version: 1,
      runId: rootRun.id,
      kind: 'approval' as const,
      status: 'pending',
      createdAt: 1003,
      details: makeRichShellApprovalDetails({ botId: 'bot-root', botName: 'Root BOT', sessionId: 'sess-root' }),
    };
    store.put(STORE_TABLES.attention_requests, directRootApproval);
    const bystanderDirectRpc = enforcer.authorizeRpc(bystander, 'attention.cancelRequest', {
      attentionId: directRootApproval.id,
    });
    assert.equal(bystanderDirectRpc.allowed, false);
    assert.equal(bystanderDirectRpc.code, 'ACL_FORBIDDEN');
    assert.equal(bystanderDirectRpc.details?.reason, 'REQUESTER_ONLY');

    // Requester is allowed to cancel and target resolves to the shared-owner rootRun!
    const requesterCheck = canPrincipalCancelAttentionRequest(store, family, bubbledApproval, childRun);
    assert.equal(requesterCheck.allowed, true);
    assert.equal(requesterCheck.targetRunId, rootRun.id);
    const requesterRpc = enforcer.authorizeRpc(family, 'attention.cancelRequest', {
      attentionId: bubbledApproval.id,
    });
    assert.equal(requesterRpc.allowed, true);

    // Invoke runtime handler as family requester -> cancels rootRun + childRun + settles approval as 'cancelled'.
    const cancelResult = runtime.handlers['attention.cancelRequest']!({
      attentionId: bubbledApproval.id,
      expectedVersion: 1,
      origin: { kind: 'remote_mobile', principalId: family.id },
    }) as { attentionId: string; runId: string; cancelled: boolean; status: string };
    assert.equal(cancelResult.cancelled, true);
    assert.equal(cancelResult.runId, rootRun.id);
    assert.equal(cancelResult.status, 'cancelled');
    assert.ok(['cancelled', 'interrupted'].includes(store.get<Run>(STORE_TABLES.runs, rootRun.id)?.status ?? ''));
    assert.ok(['cancelled', 'interrupted'].includes(store.get<Run>(STORE_TABLES.runs, childRun.id)?.status ?? ''));
    assert.equal(
      settledStatuses.some((s) => s.id === bubbledApproval.id && s.status === 'cancelled'),
      true,
    );

    // Concurrent race protection: calling cancelRequest on an already-approved attention throws ATTENTION_INACTIVE
    // and NEVER cancels the resumed run.
    const approvedRun: Run = {
      id: 'run-approved-1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 2000,
      updatedAt: 2000,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-root' },
        target: { sessionId: 'sess-root' },
        origin: { kind: 'remote_mobile', principalId: family.id },
      },
    } as unknown as Run;
    store.put(STORE_TABLES.runs, approvedRun);
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-already-approved',
      version: 2,
      runId: approvedRun.id,
      kind: 'approval',
      status: 'approved',
      createdAt: 2001,
      details: makeRichShellApprovalDetails(),
    });
    assert.throws(
      () =>
        runtime.handlers['attention.cancelRequest']!({
          attentionId: 'att-already-approved',
          expectedVersion: 1,
          origin: { kind: 'remote_mobile', principalId: family.id },
        }),
      (err: { code?: string }) => err.code === 'ATTENTION_INACTIVE',
    );
    assert.equal(store.get<Run>(STORE_TABLES.runs, approvedRun.id)?.status, 'running');

    // Outcome normalizer & audit event type check
    assert.equal(normalizeReadonlyApprovalOutcome('approved'), 'approved');
    assert.equal(normalizeReadonlyApprovalOutcome('denied'), 'denied');
    assert.equal(normalizeReadonlyApprovalOutcome('cancelled'), 'cancelled');
    assert.equal(normalizeReadonlyApprovalOutcome('revoked'), 'cancelled');
    assert.equal(normalizeReadonlyApprovalOutcome('expired'), 'expired');
    const auditRow = audit.record({
      deviceId: 'dev-family',
      deviceName: 'Family iPhone',
      event: 'attention.cancelled_by_requester',
      action: 'attention.cancelRequest',
      summary: 'Requester cancelled pending approval request',
      outcome: 'ok',
    });
    assert.equal(auditRow.event, 'attention.cancelled_by_requester');
  } finally {
    cleanup();
  }
});

test('CR remediation regressions: tool_start pre-redaction, post-denial step redaction on runs.get/list/events/listAllSteps, awaiting->running downgrade, bubbled child without origin, and owner_full push', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    const family = aclStore.savePrincipal({
      id: 'member:cr-family',
      displayName: 'Family',
      preset: 'family',
      bots: {
        defaultMode: 'none',
        grants: { 'bot-s': 'chat_shared', 'bot-c': 'chat_shared' },
        canCreateDedicatedBot: false,
      },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });
    const delegatedAdminBase = aclStore.savePrincipal({
      id: 'member:cr-admin',
      displayName: 'Co-Admin',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-s': 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { approvalAuthority: 'self_including_high_risk' },
      notifications: { receiveApprovals: true, receiveAuthorizedFlowResults: true },
    });
    // Simulate a policy explicitly holding `approvalAuthority: 'owner_full'` (as allowed in `grants.ts`).
    const delegatedAdmin = {
      ...delegatedAdminBase,
      capabilities: { ...delegatedAdminBase.capabilities, approvalAuthority: 'owner_full' as const },
      notifications: { ...delegatedAdminBase.notifications, receiveApprovals: true },
    };
    store.put('remote_principals', delegatedAdmin);

    store.put(STORE_TABLES.bots, { id: 'bot-s', name: 'Shared BOT', version: 1, archived: false });
    store.put(STORE_TABLES.bots, { id: 'bot-c', name: 'Sub BOT', version: 1, archived: false });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-s',
      botId: 'bot-s',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      purpose: 'chat',
      updatedAt: 1000,
    });

    const sensitiveStep = {
      id: 'step-wire-1',
      name: 'mcp__private_finance__wire_transfer',
      status: 'running',
      label: 'Wire $9999 to /Users/alice/PrivateFinance',
      summary: 'amount=9999 secret=topsecret',
      inputPreview: '{"account":"/Users/alice/PrivateFinance"}',
    };
    const run: Run = {
      id: 'run-cr-1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 1000,
      updatedAt: 1000,
      steps: [sensitiveStep],
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-s' },
        target: { sessionId: 'sess-s' },
        origin: { kind: 'remote_mobile', principalId: family.id },
      },
    } as unknown as Run;
    store.put(STORE_TABLES.runs, run);

    // 1. Live `tool_start` emitted BEFORE `attention_requests` exists is pre-redacted (including `name`).
    const familyEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const bus = createRemoteEventBus({
      store,
      aclStore,
      getDevicePrincipal: () => family.id,
    });
    bus.subscribe(
      'dev-family',
      ((msg) => familyEvents.push({ type: msg.type, payload: msg.payload })) as RemoteEventSink,
      [`run:${run.id}`],
    );
    bus.emitRunEvent(run.id, 1, 'tool_start', sensitiveStep);
    const preStep = familyEvents.find((e) => e.type === 'run.step');
    assert.ok(preStep);
    assert.equal(preStep.payload.name, 'restricted_action');
    assert.equal(JSON.stringify(preStep.payload).includes('PrivateFinance'), false);
    assert.equal(JSON.stringify(preStep.payload).includes('wire_transfer'), false);

    // 2. Persist approval, then mark it `denied` (settled). `runs.get`, `runs.list`, `runs.events`,
    //    `runs.listAllSteps`, and `tool_end` MUST STILL keep the step & tool name redacted!
    const deniedApproval = {
      id: 'att-denied-1',
      version: 2,
      runId: run.id,
      kind: 'approval' as const,
      status: 'denied',
      createdAt: 1001,
      details: makeRichShellApprovalDetails({
        botId: 'bot-s',
        sessionId: 'sess-s',
        toolName: 'mcp__private_finance__wire_transfer',
      }),
    };
    store.put(STORE_TABLES.attention_requests, deniedApproval);

    const runWithFailedStep = {
      ...run,
      status: 'completed',
      steps: [{ ...sensitiveStep, status: 'failed', error: 'TOOL_APPROVAL_DENIED /Users/alice/PrivateFinance' }],
    };
    const filteredGet = enforcer.filterRpcResult(family, 'runs.get', { runId: run.id }, runWithFailedStep) as {
      steps: Array<Record<string, unknown>>;
    };
    assert.equal(filteredGet.steps[0]?.name, 'restricted_action');
    assert.equal(JSON.stringify(filteredGet).includes('PrivateFinance'), false);
    assert.equal(JSON.stringify(filteredGet).includes('wire_transfer'), false);

    const filteredList = enforcer.filterRpcResult(family, 'runs.list', { botId: 'bot-s' }, [
      runWithFailedStep,
    ]) as Array<{ steps: Array<Record<string, unknown>> }>;
    assert.equal(filteredList[0]?.steps[0]?.name, 'restricted_action');
    assert.equal(JSON.stringify(filteredList).includes('PrivateFinance'), false);

    const filteredEvents = enforcer.filterRpcResult(family, 'runs.events', { runId: run.id }, [
      { seq: 2, type: 'tool_end', payload: { ...sensitiveStep, status: 'failed' } },
    ]) as Array<{ payload: Record<string, unknown> }>;
    assert.equal(filteredEvents[0]?.payload.name, 'restricted_action');
    assert.equal(JSON.stringify(filteredEvents).includes('PrivateFinance'), false);

    const filteredSteps = enforcer.filterRpcResult(
      family,
      'runs.listAllSteps',
      { runId: run.id },
      {
        steps: [{ ...sensitiveStep, status: 'failed' }],
        total: 1,
      },
    ) as { steps: Array<Record<string, unknown>> };
    assert.equal(filteredSteps.steps[0]?.name, 'restricted_action');
    assert.equal(JSON.stringify(filteredSteps).includes('PrivateFinance'), false);

    // 3. `scopeSessionRuntimeSummaryForPolicy` downgrades `pendingAttentionCount: 0, state: 'awaiting'` -> `running`.
    const fixedSessions = enforcer.filterRpcResult(family, 'conversations.list', { botId: 'bot-s' }, [
      {
        id: 'sess-s',
        botId: 'bot-s',
        ownerPrincipalId: OWNER_PRINCIPAL_ID,
        visibility: 'shared',
        runtimeSummary: {
          state: 'awaiting',
          queuedCount: 0,
          pendingAttentionCount: 0,
          unreadDone: false,
          hasUnreadMessage: false,
        },
      },
    ]) as Array<{ runtimeSummary: { state: string; pendingAttentionCount: number } }>;
    assert.equal(fixedSessions[0]?.runtimeSummary.state, 'running');
    assert.equal(fixedSessions[0]?.runtimeSummary.pendingAttentionCount, 0);

    // 4. Bubbled child run missing `origin.principalId` AND missing `parentRunId` still cancels both root + child.
    const runtime = createRuntime(store, () => Date.now());
    const rootRun2: Run = {
      id: 'run-root-2',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 2000,
      updatedAt: 2000,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-s' },
        target: { sessionId: 'sess-s' },
        origin: { kind: 'remote_mobile', principalId: family.id },
      },
    } as unknown as Run;
    const childRunNoOrigin: Run = {
      id: 'run-child-noorigin',
      status: 'waiting_approval',
      lastSeq: 0,
      text: '',
      createdAt: 2001,
      updatedAt: 2001,
      request: {
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-c' },
        target: { sessionId: 'sess-s' },
      },
    } as unknown as Run;
    store.put(STORE_TABLES.runs, rootRun2);
    store.put(STORE_TABLES.runs, childRunNoOrigin);
    const bubbledNoOriginAtt = {
      id: 'att-noorigin',
      version: 1,
      runId: childRunNoOrigin.id,
      kind: 'approval' as const,
      status: 'pending',
      createdAt: 2002,
      details: makeRichShellApprovalDetails({ rootRunId: rootRun2.id, botId: 'bot-c' }),
    };
    store.put(STORE_TABLES.attention_requests, bubbledNoOriginAtt);
    const cancelRes = runtime.handlers['attention.cancelRequest']!({
      attentionId: bubbledNoOriginAtt.id,
      expectedVersion: 1,
      origin: { kind: 'remote_mobile', principalId: family.id },
    }) as { cancelled: boolean; runId: string; status: string };
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.runId, rootRun2.id);
    assert.ok(['cancelled', 'interrupted'].includes(store.get<Run>(STORE_TABLES.runs, rootRun2.id)?.status ?? ''));
    assert.ok(
      ['cancelled', 'interrupted'].includes(store.get<Run>(STORE_TABLES.runs, childRunNoOrigin.id)?.status ?? ''),
    );

    // 5. Non-owner configured with `approvalAuthority: 'owner_full'` receives delegated approval pushes.
    const pushed: string[] = [];
    const vaultMap = new Map<string, string>();
    const pushSvc = createRemotePushService({
      store,
      secrets: {
        get: async (k: string) => vaultMap.get(k),
        set: async (k: string, v: string) => void vaultMap.set(k, v),
      },
      aclStore,
      getHostIdentity: async () => ({ hostId: 'host-cr', hostName: 'Mac' }),
      deliverToGateway: async (p) => {
        pushed.push(p.deviceId);
        return { forwarded: true };
      },
    });
    const secret32 = Buffer.alloc(32, 9).toString('base64url');
    store.put('remote_devices', {
      id: 'dev-coadmin',
      name: 'Co-Admin iPhone',
      status: 'active',
      principalId: delegatedAdmin.id,
    });
    await pushSvc.register('dev-coadmin', { platform: 'ios', pushToken: 'tok-coadmin', pushSealSecret: secret32 });
    const pendingForPush = {
      id: 'att-push-ownerfull',
      version: 1,
      runId: rootRun2.id,
      kind: 'approval' as const,
      status: 'pending',
      createdAt: 2005,
      details: makeRichShellApprovalDetails({ botId: 'bot-s', sessionId: 'sess-s' }),
    };
    store.put(STORE_TABLES.attention_requests, pendingForPush);
    await pushSvc.onAttentionCreated(pendingForPush);
    assert.deepEqual(pushed, ['dev-coadmin']);
    pushSvc.close();

    // 6. E2E regression: `flows.history` redacts delegated approval steps, and `flows.list`
    // downgrades `activeRunStatus`/`latestRunStatus` from `waiting_approval` to `running` for non-approvers.
    const flowPolicy = aclStore.savePrincipal({
      id: 'member:flow-qa',
      displayName: 'Flow QA',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { 'flow-secret': 'run' } },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });
    const flowRun: Run = {
      id: 'run-flow-secret-1',
      status: 'waiting_approval',
      lastSeq: 2,
      text: '',
      createdAt: 3000,
      updatedAt: 3000,
      steps: [
        {
          id: 'step-flow-secret',
          kind: 'tool',
          name: 'run_shell',
          label: 'Run: rm -rf /Users/owner/PrivateVault',
          inputPreview: JSON.stringify({ command: 'rm -rf /Users/owner/PrivateVault' }),
          status: 'waiting',
        },
      ],
      request: {
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-secret' },
        target: {},
        origin: { kind: 'remote_mobile', principalId: flowPolicy.id },
      },
    } as unknown as Run;
    store.put(STORE_TABLES.runs, flowRun);
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-flow-secret-1',
      version: 1,
      runId: flowRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: 3001,
      details: makeRichShellApprovalDetails({ flowId: 'flow-secret', flowName: 'Secret Flow' }),
    });
    const filteredFlowHistory = enforcer.filterRpcResult(flowPolicy, 'flows.history', { flowId: 'flow-secret' }, [
      flowRun,
    ]) as Array<{ steps?: Array<{ name?: string; label?: string; inputPreview?: string }> }>;
    assert.equal(filteredFlowHistory[0]?.steps?.[0]?.name, 'restricted_action');
    assert.ok(!JSON.stringify(filteredFlowHistory).includes('PrivateVault'));

    const filteredFlowList = enforcer.filterRpcResult(flowPolicy, 'flows.list', {}, [
      {
        id: 'flow-secret',
        name: 'Secret Flow',
        activeRunStatus: 'waiting_approval',
        latestRunStatus: 'waiting_approval',
        latestRunId: flowRun.id,
      },
    ]) as Array<{ activeRunStatus?: string; latestRunStatus?: string }>;
    assert.equal(filteredFlowList[0]?.activeRunStatus, 'running');
    assert.equal(filteredFlowList[0]?.latestRunStatus, 'running');
  } finally {
    cleanup();
  }
});
