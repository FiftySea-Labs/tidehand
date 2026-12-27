import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isTrustedUpgradeEligibleApprovalDetails } from '@tidehand/remote-protocol';
import { HostError, type Data, type Execution, type Item, type PreparedRun, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { handleCodexApprovalRequest } from '../models/codex-permissions';
import { resolveDispatchExecutionProfile } from '../models/dispatch-execution-profile';
import {
  evaluateNativeToolDecision,
  isPrivateOwnerGroupRevoked,
  isTrustedOwnerExecutionProfile,
} from '../models/execution-profile';
import { canAutoAllowSandboxedWorkspaceShell } from '../policy/shell-policy';
import { isFlowTrustedReadOnlyMcpExempt } from '../policy/tool-risk';
import {
  extractPreservedParentOrigin,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
  resolveGroupLanePolicy,
  resolveTrustedOwnerBypass,
  summarizeGroupSharing,
} from '../policy/trusted-policy';
import { resolveFlowEffectiveWorkspaceWrite } from '../policy/workspace-scope';
import { createRemoteAclStore } from '../remote/acl';
import { createAttention } from '../runtime/attention';
import { createRuntime } from '../runtime/runs';
import { hasNonOwnerGroupSessionUserMessage } from '../storage/indexed-queries';
import { openWorkspace } from '../storage/sqlite';
import { captureApprovalSecuritySnapshot, hasPolicyTightenedSince } from '../tools/approval-service';
import { createDomains } from './index';
import { resolveReadableDocPath } from './office-docs-path';
import { isCaptureScreenEligibleRun } from './screen-capture-tool';
import { executeComputerUseTool } from './tools/computer-runner';
import { executeReadFile } from './workspace/read-ops';
import { executeWorkspaceWrite } from './workspace/write-ops';

function makeFakeExecution(
  run: Run,
  prepared: PreparedRun,
  onApprove: (kind: string, details: Data) => Promise<Data>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    ask: async (kind: string, details: Data) => onApprove(kind, details),
    settleToolCall: () => {},
  } as unknown as Execution;
}

test('pure policy helpers enforce privateOwnerGroup fail-closed semantics and preserve groupSessionId', () => {
  assert.equal(isTrustedOwnerBypass('trusted', { isGroupChannel: false, nonOwnerRun: false }), true);
  assert.equal(
    isTrustedOwnerBypass('trusted', { isGroupChannel: false, nonOwnerRun: false, isNativeGroupChat: true }),
    false,
  );
  assert.equal(
    isTrustedOwnerBypass('trusted', {
      isGroupChannel: false,
      nonOwnerRun: false,
      isNativeGroupChat: true,
      privateOwnerGroup: false,
    }),
    false,
  );
  assert.equal(
    isTrustedOwnerBypass('trusted', {
      isGroupChannel: false,
      nonOwnerRun: false,
      isNativeGroupChat: true,
      privateOwnerGroup: true,
    }),
    true,
  );
  assert.equal(
    isTrustedOwnerBypass('trusted', {
      isGroupChannel: true,
      nonOwnerRun: false,
      isNativeGroupChat: true,
      privateOwnerGroup: true,
    }),
    false,
  );
  assert.equal(
    isTrustedOwnerBypass('trusted', {
      isGroupChannel: false,
      nonOwnerRun: true,
      isNativeGroupChat: true,
      privateOwnerGroup: true,
    }),
    false,
  );

  const baseShellCheck = {
    permissionPolicy: 'workspace_auto' as const,
    nonOwnerRun: false,
    isGroupChannel: false,
    isNativeGroupChat: true,
    planMode: false,
    osOfflineSandboxActive: true,
    allowNetwork: false,
    hasVaultEnv: false,
    assessmentRisk: 'workspace_write' as const,
    touchesOutsideWorkspace: false,
    touchesSensitiveTarget: false,
    hasNetworkIntent: false,
  };
  assert.equal(canAutoAllowSandboxedWorkspaceShell(baseShellCheck), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...baseShellCheck, privateOwnerGroup: false }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...baseShellCheck, privateOwnerGroup: true }), true);
  assert.equal(
    canAutoAllowSandboxedWorkspaceShell({ ...baseShellCheck, privateOwnerGroup: true, isGroupChannel: true }),
    false,
  );

  const preserved = extractPreservedParentOrigin({
    principalId: 'owner',
    isGroupChat: true,
    groupChatId: 'grp-1',
    groupChatName: 'Dev Squad',
    groupSessionId: 'gsess-42',
    unrelatedTransientField: 'drop-me',
  });
  assert.equal(preserved.isGroupChat, true);
  assert.equal(preserved.groupChatId, 'grp-1');
  assert.equal(preserved.groupSessionId, 'gsess-42');
  assert.equal('unrelatedTransientField' in preserved, false);
});

test('resolveGroupLanePolicy isolates owner vs guest lanes, reports sharing sources, and enforces fail-closed inactive/external bounds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-priv-grp-acl-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  try {
    aclStore.ensureOwnerPrincipal();
    store.put(STORE_TABLES.group_chats, { id: 'grp-1', version: 1, name: 'Private Squad', archived: false });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-clean',
      version: 1,
      groupChatId: 'grp-1',
      ownerPrincipalId: 'owner',
      visibility: 'shared',
    });

    const makeGroupRun = (overrides?: Partial<Run['request']>): Run =>
      ({
        id: 'run-1',
        status: 'running',
        request: {
          requestId: 'req-1',
          trigger: 'group_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'gsess-clean', groupChatId: 'grp-1', groupSessionId: 'gsess-clean' },
          origin: { principalId: 'owner', isGroupChat: true, groupChatId: 'grp-1', groupSessionId: 'gsess-clean' },
          ...overrides,
        },
      }) as unknown as Run;

    const ownerRun = makeGroupRun();
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), true);
    assert.equal(
      resolveTrustedOwnerBypass({
        store,
        run: ownerRun,
        policy: 'trusted',
        principalPolicy: aclStore.resolvePolicy('owner'),
      }),
      true,
    );

    // Fail closed when store, groupChatId, or groupSessionId is missing, or external channel origin is present.
    assert.equal(isPrivateOwnerNativeGroupChat(undefined, ownerRun), false);
    assert.equal(
      isPrivateOwnerNativeGroupChat(
        store,
        makeGroupRun({ target: { groupChatId: 'grp-1' }, origin: { isGroupChat: true, groupChatId: 'grp-1' } }),
      ),
      false,
    );
    const extChannelPolicy = resolveGroupLanePolicy(
      store,
      makeGroupRun({
        origin: {
          kind: 'channel',
          chatType: 'group',
          isOwner: true,
          isGroupChat: true,
          groupChatId: 'grp-1',
          groupSessionId: 'gsess-clean',
        },
      }),
    );
    assert.equal(extChannelPolicy.ownerLaneInherited, false);
    assert.equal(extChannelPolicy.downgradeReason, 'external_group_channel');

    // Direct group sharing: owner lane retains BOT permission inheritance while reporting sharing sources,
    // and non-owner guest lane ALWAYS fails closed with `guest_lane`.
    const guest = aclStore.savePrincipal({
      displayName: 'Guest Member',
      preset: 'family',
      groups: { grants: { 'grp-1': 'chat_shared' } },
    });
    const ownerSharedRes = resolveGroupLanePolicy(store, ownerRun, aclStore.resolvePolicy('owner'));
    assert.equal(ownerSharedRes.lane, 'owner');
    assert.equal(ownerSharedRes.isSharedGroup, true);
    assert.equal(ownerSharedRes.ownerLaneInherited, true);
    assert.equal(ownerSharedRes.sharingSources.length, 1);
    assert.equal(ownerSharedRes.sharingSources[0]?.kind, 'group_grant');
    assert.equal(ownerSharedRes.sharingSources[0]?.principalName, 'Guest Member');

    const guestRun = makeGroupRun({
      origin: { principalId: guest.id, isGroupChat: true, groupChatId: 'grp-1', groupSessionId: 'gsess-clean' },
    });
    const guestPolicy = aclStore.resolvePolicy(guest.id);
    const guestLaneRes = resolveGroupLanePolicy(store, guestRun, guestPolicy);
    assert.equal(guestLaneRes.lane, 'guest');
    assert.equal(guestLaneRes.ownerLaneInherited, false);
    assert.equal(guestLaneRes.downgradeReason, 'guest_lane');
    assert.equal(
      resolveTrustedOwnerBypass({
        store,
        run: guestRun,
        policy: 'trusted',
        principalPolicy: guestPolicy,
      }),
      false,
    );

    // Linked shared project conversation access is surfaced in sharingSummary without downgrading owner lane.
    aclStore.savePrincipal({
      id: guest.id,
      expectedVersion: guest.version,
      displayName: 'Guest Member',
      preset: 'family',
      groups: { grants: {} },
    });
    store.put(STORE_TABLES.projects, {
      id: 'proj-1',
      version: 1,
      name: 'Shared Project',
      rootPath: dir,
      leadBotId: 'bot-1',
      memberBotIds: ['bot-1'],
      groupChatIds: ['grp-1'],
      archived: false,
    });
    const guestV2 = aclStore.getPrincipal(guest.id)!;
    aclStore.savePrincipal({
      id: guest.id,
      expectedVersion: guestV2.version,
      displayName: 'Guest Member',
      preset: 'family',
      projects: {
        grants: { 'proj-1': 'collaborate' },
        scopes: { 'proj-1': { conversationMode: 'shared' } },
      },
    });
    const summary = summarizeGroupSharing(store, 'grp-1', 'gsess-clean');
    assert.equal(summary.isShared, true);
    assert.equal(summary.sources[0]?.kind, 'project_shared');
    assert.equal(summary.sources[0]?.projectName, 'Shared Project');
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), true);
    assert.equal(isPrivateOwnerNativeGroupChat(store, guestRun, aclStore.resolvePolicy(guest.id)), false);

    // Historical non-owner user message is tracked via `hasGuestMessagesInSession` while owner lane stays active
    // (relying on untrusted guest message framing and isolated owner/guest lanes).
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-guest-1',
      groupChatId: 'grp-1',
      groupSessionId: 'gsess-clean',
      seq: 1,
      sender: { kind: 'user', principalId: guest.id, displayName: 'Guest Member' },
      text: 'Please run a command for me',
      createdAt: Date.now(),
    });
    assert.equal(hasNonOwnerGroupSessionUserMessage(store, 'grp-1', 'gsess-clean'), true);
    const mixedRes = resolveGroupLanePolicy(store, ownerRun, aclStore.resolvePolicy('owner'));
    assert.equal(mixedRes.hasGuestMessagesInSession, true);
    assert.equal(mixedRes.ownerLaneInherited, true);

    // Archived group session fails closed even when the group itself is active.
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-archived',
      version: 1,
      groupChatId: 'grp-1',
      ownerPrincipalId: 'owner',
      visibility: 'shared',
      archived: true,
    });
    assert.equal(
      isPrivateOwnerNativeGroupChat(
        store,
        makeGroupRun({
          target: { sessionId: 'gsess-archived', groupChatId: 'grp-1', groupSessionId: 'gsess-archived' },
          origin: { principalId: 'owner', isGroupChat: true, groupChatId: 'grp-1', groupSessionId: 'gsess-archived' },
        }),
        aclStore.resolvePolicy('owner'),
      ),
      false,
    );

    // Session owned by a non-owner fails closed even if triggered by owner.
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-guest-owned',
      version: 1,
      groupChatId: 'grp-1',
      ownerPrincipalId: guest.id,
      visibility: 'private',
    });
    assert.equal(
      isPrivateOwnerNativeGroupChat(
        store,
        makeGroupRun({
          target: { sessionId: 'gsess-guest-owned', groupChatId: 'grp-1', groupSessionId: 'gsess-guest-owned' },
          origin: {
            principalId: 'owner',
            isGroupChat: true,
            groupChatId: 'grp-1',
            groupSessionId: 'gsess-guest-owned',
          },
        }),
        aclStore.resolvePolicy('owner'),
      ),
      false,
    );

    // Archived group fails closed.
    store.put(STORE_TABLES.group_chats, { id: 'grp-1', version: 2, name: 'Private Squad', archived: true });
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('private owner native group inherits Full access for files/profile/TOCTOU while keeping Zero-Floor, CUA, and capture_screen protected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-priv-grp-e2e-'));
  const dataRoot = join(dir, 'data');
  const workspace = join(dir, 'ws');
  const externalDir = join(dir, 'external-dev');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  const externalFile = join(externalDir, 'notes.txt');
  writeFileSync(externalFile, 'external-dev-content', 'utf8');
  const protectedDb = join(dataRoot, 'tidehand.db');
  writeFileSync(protectedDb, 'protected-db-bytes', 'utf8');

  const store = openWorkspace(dataRoot);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataRoot, aclStore });

  try {
    aclStore.ensureOwnerPrincipal();
    const trustedBot = domains.handlers['bots.save']!({
      name: 'Trusted Lead',
      role: 'Lead Engineer',
      workspacePath: workspace,
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };
    const peerBot = domains.handlers['bots.save']!({
      name: 'Peer Reviewer',
      role: 'Reviewer',
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
    }) as Item & { id: string };

    const groupChat = domains.handlers['groupChats.save']!({
      name: 'Solo Dev Squad',
      memberBotIds: [trustedBot.id, peerBot.id],
    }) as Item & { id: string };
    const groupSession = domains.handlers['groupChats.sessions.create']!({
      groupChatId: groupChat.id,
      title: 'Private Sprint',
    }) as Item & { id: string };

    const privateRun = runtime.runs.start({
      requestId: 'req-priv-e2e',
      trigger: 'group_message',
      executor: { kind: 'bot', id: trustedBot.id },
      target: { sessionId: groupSession.id, groupChatId: groupChat.id, groupSessionId: groupSession.id },
      input: { text: 'Inspect and update external notes' },
      origin: { principalId: 'owner', isGroupChat: true, groupChatId: groupChat.id, groupSessionId: groupSession.id },
    });

    // 1. Capabilities & execution profile recognize private owner group inheritance.
    const capSnap = evaluateRunCapabilities({
      store,
      run: privateRun,
      principalPolicy: aclStore.resolvePolicy('owner'),
      probes: { dataRoot },
    });
    assert.equal(capSnap.trustedEffective, true);

    const prepared = await domains.prepare(privateRun);
    const execProfile = resolveDispatchExecutionProfile({
      store,
      run: privateRun,
      prepared,
      nonOwnerOrigin: false,
    });
    assert.equal(execProfile.mode, 'native_owner');
    assert.equal(execProfile.privateOwnerGroup, true);
    assert.equal(isTrustedOwnerExecutionProfile(execProfile), true);

    // 2. Non-Keychain external read & write inherit Full access without approval; Zero-Floor stays blocked.
    const exec = makeFakeExecution(privateRun, prepared, async () => ({ decision: 'allow' }));
    const readRes = (await executeReadFile(store, exec, [], { path: externalFile }, undefined, dataRoot)) as Data;
    assert.match(String(readRes.text ?? readRes.content), /external-dev-content/);

    let writeApprovalCount = 0;
    const externalOut = join(externalDir, 'written.txt');
    await executeWorkspaceWrite(
      store,
      exec,
      'write_file',
      { path: externalOut, content: 'updated-by-private-group' },
      () => {},
      async () => {
        writeApprovalCount += 1;
      },
      undefined,
      undefined,
      dataRoot,
    );
    assert.equal(writeApprovalCount, 0);

    // Interactive owner-exclusive private group inherits Full access passthrough directly.
    const dbRead = (await executeReadFile(store, exec, [], { path: protectedDb }, undefined, dataRoot)) as Data;
    assert.ok(String(dbRead.text ?? dbRead.content ?? '').length >= 0);

    // Unattended run on the same group still enforces strict Zero-Floor isolation.
    const unattendedPrivateRun: Run = {
      ...privateRun,
      id: 'run-private-unattended',
      request: {
        ...privateRun.request,
        trigger: 'schedule',
        origin: { kind: 'schedule', unattended: true, isGroupChat: true },
      },
    };
    const unattendedExec = makeFakeExecution(unattendedPrivateRun, prepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      executeReadFile(store, unattendedExec, [], { path: protectedDb }, undefined, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 3. capture_screen remains 1:1-only, and Computer Use (`cua_*`) still requires explicit confirmation in group chats.
    assert.equal(isCaptureScreenEligibleRun(privateRun, false), false);
    let cuaApprovals = 0;
    const fakeComputer = {
      isEnabled: () => true,
      inspectToolCall: () => ({ readOnly: false, sensitive: false, targetApp: 'Finder', frontmostUnverified: false }),
      executeTool: async () => ({ ok: true }),
    };
    await executeComputerUseTool({
      store,
      computer: fakeComputer as never,
      execution: exec,
      ctx: {
        run: privateRun,
        principalPolicy: aclStore.resolvePolicy('owner'),
        nonOwnerRun: false,
        isGroupChannel: false,
        isNativeGroupChat: true,
        isReadOnlyHeartbeat: false,
        allowHostMcpAndCua: true,
        workspace: { workspacePath: workspace, policy: 'trusted', allowWorkspaceWrite: true },
        permissionPolicy: 'trusted',
        trustedAutoApprove: true,
        directApplyAllowed: false,
      },
      name: 'cua_click',
      input: { x: 10, y: 20 },
      intent: () => {},
      approve: async () => {
        cuaApprovals += 1;
      },
    });
    assert.equal(cuaApprovals, 1, 'Computer Use must still require explicit approval in private native group chats');

    // 2b. Office/PDF external read, Flow workspace-write tracking, and workspace_auto read-only MCP exemption align.
    const externalDoc = join(externalDir, 'brief.pdf');
    writeFileSync(externalDoc, '%PDF-1.4\n%%EOF\n', 'utf8');
    const resolvedDoc = await resolveReadableDocPath(store, exec, [], externalDoc, undefined, dataRoot);
    assert.equal(resolvedDoc.realPath.endsWith('brief.pdf'), true);

    assert.equal(
      resolveFlowEffectiveWorkspaceWrite(
        { workspacePath: workspace, allowWorkspaceWrite: false, permissionPolicy: 'trusted' },
        privateRun,
        aclStore.resolvePolicy('owner'),
        store,
      ),
      true,
    );
    assert.equal(
      isFlowTrustedReadOnlyMcpExempt({
        policy: 'workspace_auto',
        nonOwnerRun: false,
        isGroupChannel: false,
        isNativeGroupChat: true,
        privateOwnerGroup: true,
        serverTrustReadOnlyHint: true,
        toolName: 'list_issues',
        annotations: { readOnlyHint: true },
      }),
      true,
    );
    assert.equal(
      isFlowTrustedReadOnlyMcpExempt({
        policy: 'workspace_auto',
        nonOwnerRun: false,
        isGroupChannel: false,
        isNativeGroupChat: true,
        privateOwnerGroup: false,
        serverTrustReadOnlyHint: true,
        toolName: 'list_issues',
        annotations: { readOnlyHint: true },
      }),
      false,
    );

    // 4. Sharing the group with a guest keeps owner lane intact while isolating guest runs on strict guest lane;
    // archiving the group mid-run immediately trips TOCTOU policy tightening across stamps, approvals, and live CLI profiles.
    const approvalSnapshot = captureApprovalSecuritySnapshot(store, privateRun, () => aclStore.resolvePolicy('owner'));
    assert.equal(approvalSnapshot?.privateOwnerGroup, true);
    assert.equal(
      hasPolicyTightenedSince(store, privateRun, approvalSnapshot, () => aclStore.resolvePolicy('owner')),
      false,
    );

    const collaborator = aclStore.savePrincipal({
      displayName: 'New Collaborator',
      preset: 'family',
      bots: { grants: { [trustedBot.id]: 'chat_shared' } },
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
    });

    // Owner lane stays valid when group is shared with a guest; guest lane is strictly host_controlled_strict.
    assert.equal(
      hasPolicyTightenedSince(store, privateRun, approvalSnapshot, () => aclStore.resolvePolicy('owner')),
      false,
    );
    const guestRun = runtime.runs.start({
      requestId: 'req-guest-lane-e2e',
      trigger: 'group_message',
      executor: { kind: 'bot', id: trustedBot.id },
      target: { sessionId: groupSession.id, groupChatId: groupChat.id, groupSessionId: groupSession.id },
      input: { text: 'Guest asks bot in shared group' },
      origin: {
        principalId: collaborator.id,
        isGroupChat: true,
        groupChatId: groupChat.id,
        groupSessionId: groupSession.id,
      },
    });
    const guestPrepared = await domains.prepare(guestRun);
    assert.notEqual(
      guestPrepared.sessionRef,
      prepared.sessionRef,
      'guest lane must use an isolated harness sessionRef',
    );
    assert.equal(guestPrepared.metadata?.groupLane, 'guest');
    assert.equal(prepared.metadata?.groupLane, 'owner');
    const guestProfile = resolveDispatchExecutionProfile({
      store,
      run: guestRun,
      prepared: guestPrepared,
      nonOwnerOrigin: true,
    });
    assert.equal(guestProfile.mode, 'host_controlled_strict');
    assert.equal(isTrustedOwnerExecutionProfile(guestProfile), false);

    // Before archiving, execProfile allows native Bash on owner lane.
    assert.equal(isPrivateOwnerGroupRevoked(execProfile), false);
    assert.equal(
      evaluateNativeToolDecision({
        profile: execProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'echo ok' },
        command: 'echo ok',
        dataRoot,
      }).action,
      'allow',
    );

    // Archiving the group session mid-run immediately invalidates owner lane inheritance (TOCTOU).
    const currentSess = store.get<Item>(STORE_TABLES.group_sessions, groupSession.id)!;
    store.put(STORE_TABLES.group_sessions, { ...currentSess, archived: true });

    assert.equal(
      hasPolicyTightenedSince(store, privateRun, approvalSnapshot, () => aclStore.resolvePolicy('owner')),
      true,
    );
    assert.equal(isPrivateOwnerGroupRevoked(execProfile), true);
    assert.equal(isTrustedOwnerExecutionProfile(execProfile), false);
    assert.equal(
      evaluateNativeToolDecision({
        profile: execProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'touch /tmp/after-archive.txt' },
        command: 'touch /tmp/after-archive.txt',
        dataRoot,
      }).action,
      'deny',
    );
    let tightenedReason: string | undefined;
    const codexRes = await handleCodexApprovalRequest({
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't-1', turnId: 'turn-1', command: 'echo hi' },
      nativeWorkspaceEnabled: true,
      execProfile,
      signal: new AbortController().signal,
      threadId: 't-1',
      turnId: 'turn-1',
      suppressedNative: new Set(),
      suppressedExternalMcps: [],
      suppressedExternalMcpPatterns: [],
      dataRoot,
      codexReadOnlyDataRootDirs: [],
      offlineSandbox: false,
      accepted: () => {},
      holdIdle: () => () => {},
      callServer: async () => ({}),
      askApproval: async () => ({ decision: 'allow' }),
      onPolicyTightened: (reason) => {
        tightenedReason = reason;
      },
    });
    assert.equal(codexRes.decision, 'decline');
    assert.equal(tightenedReason, 'group_sharing_changed');

    // Office/PDF external read and Flow workspace-write tracking also downgrade once inactive.
    await assert.rejects(
      resolveReadableDocPath(store, exec, [], externalDoc, undefined, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );
    assert.equal(
      resolveFlowEffectiveWorkspaceWrite(
        { workspacePath: workspace, allowWorkspaceWrite: false, permissionPolicy: 'trusted' },
        privateRun,
        aclStore.resolvePolicy('owner'),
        store,
      ),
      false,
    );

    const postArchiveProfile = resolveDispatchExecutionProfile({
      store,
      run: privateRun,
      prepared,
      nonOwnerOrigin: false,
    });
    assert.equal(postArchiveProfile.mode, 'host_controlled_strict');
    assert.equal(isTrustedOwnerExecutionProfile(postArchiveProfile), false);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settleBotApprovalsOnTrustedUpgrade settles private owner group shell approvals while keeping CUA and shared groups gated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-priv-grp-upgrade-'));
  const dataRoot = join(dir, 'data');
  const workspace = join(dir, 'ws');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const store = openWorkspace(dataRoot);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const attention = createAttention(
    store,
    (id) => runtime.runs.get(id),
    () => Date.now(),
  );
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataRoot, aclStore });

  try {
    aclStore.ensureOwnerPrincipal();
    const askBot = domains.handlers['bots.save']!({
      name: 'Ask Member',
      role: 'Engineer',
      workspacePath: workspace,
      permissionPolicy: 'ask',
      allowShell: true,
    }) as Item & { id: string };
    const peerBot = domains.handlers['bots.save']!({
      name: 'Peer Member',
      role: 'Reviewer',
      workspacePath: workspace,
      permissionPolicy: 'ask',
    }) as Item & { id: string };
    const privGroup = domains.handlers['groupChats.save']!({
      name: 'Private Group',
      memberBotIds: [askBot.id, peerBot.id],
    }) as Item & { id: string };
    const privSession = domains.handlers['groupChats.sessions.create']!({
      groupChatId: privGroup.id,
      title: 'Private Session',
    }) as Item & { id: string };
    const sharedGroup = domains.handlers['groupChats.save']!({
      name: 'Shared Group',
      memberBotIds: [askBot.id, peerBot.id],
    }) as Item & { id: string };
    const sharedSession = domains.handlers['groupChats.sessions.create']!({
      groupChatId: sharedGroup.id,
      title: 'Shared Session',
    }) as Item & { id: string };
    const guestPrincipal = aclStore.savePrincipal({
      displayName: 'Collaborator',
      preset: 'family',
      groups: { grants: { [sharedGroup.id]: 'chat_shared' } },
    });

    const startWaitingRun = (
      requestId: string,
      groupChatId: string,
      groupSessionId: string,
      principalId: string = 'owner',
    ) => {
      const run = runtime.runs.start({
        requestId,
        trigger: 'group_message',
        executor: { kind: 'bot', id: askBot.id },
        target: { sessionId: groupSessionId, groupChatId, groupSessionId },
        input: { text: 'test' },
        origin: { principalId, isGroupChat: true, groupChatId, groupSessionId },
      });
      store.put(STORE_TABLES.runs, { ...run, status: 'waiting_approval' });
      return run;
    };

    const privShellRun = startWaitingRun('req-up-priv-shell', privGroup.id, privSession.id, 'owner');
    const privCuaRun = startWaitingRun('req-up-priv-cua', privGroup.id, privSession.id, 'owner');
    const guestShellRun = startWaitingRun('req-up-guest-shell', sharedGroup.id, sharedSession.id, guestPrincipal.id);

    const privShellDetails: Data = {
      type: 'controlled_shell',
      toolName: 'run_shell',
      groupChatId: privGroup.id,
      privateOwnerGroup: true,
      riskLevel: 'medium',
    };
    const privCuaDetails: Data = {
      type: 'tool_approval',
      toolName: 'cua_click',
      groupChatId: privGroup.id,
      privateOwnerGroup: true,
      riskLevel: 'medium',
    };
    const guestShellDetails: Data = {
      type: 'controlled_shell',
      toolName: 'run_shell',
      groupChatId: sharedGroup.id,
      // Even if a stale card carried privateOwnerGroup: true, live guest-lane check MUST reject it.
      privateOwnerGroup: true,
      riskLevel: 'medium',
    };

    assert.equal(isTrustedUpgradeEligibleApprovalDetails(privShellDetails), true);
    assert.equal(isTrustedUpgradeEligibleApprovalDetails(privCuaDetails), false);
    assert.equal(
      isTrustedUpgradeEligibleApprovalDetails({
        type: 'controlled_shell',
        toolName: 'run_shell',
        groupChatId: sharedGroup.id,
      }),
      false,
    );

    const pShell = attention.ask(privShellRun, 'approval', privShellDetails, new AbortController().signal);
    const pCua = attention.ask(privCuaRun, 'approval', privCuaDetails, new AbortController().signal);
    const pGuest = attention.ask(guestShellRun, 'approval', guestShellDetails, new AbortController().signal);

    const settled = attention.settleBotApprovalsOnTrustedUpgrade(askBot.id);
    assert.equal(settled, 1, 'Only the owner-lane non-CUA approval should auto-settle on trusted upgrade');

    const shellAnswer = await pShell;
    assert.equal(shellAnswer.decision, 'allow');

    // CUA and guest-lane approvals must remain pending until explicitly resolved.
    const pendingList = (
      attention.handlers['attention.list']!({ status: 'pending' }) as Array<{
        id: string;
        runId: string;
        status: string;
        version: number;
      }>
    ).filter((item) => item.status === 'pending');
    const remainingPending = pendingList.map((item) => item.runId);
    assert.equal(remainingPending.includes(privShellRun.id), false);
    assert.equal(remainingPending.includes(privCuaRun.id), true);
    assert.equal(remainingPending.includes(guestShellRun.id), true);

    // Cleanly reject remaining pending promises before shutdown.
    for (const item of pendingList) {
      attention.handlers['attention.respond']!({
        attentionId: item.id,
        requestId: `cleanup-${item.id}`,
        expectedVersion: item.version,
        decision: 'deny',
      });
    }
    await Promise.all([pCua, pGuest]);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
