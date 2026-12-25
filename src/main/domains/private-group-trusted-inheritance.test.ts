import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type PreparedRun, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { resolveDispatchExecutionProfile } from '../models/dispatch-execution-profile';
import { isTrustedOwnerExecutionProfile } from '../models/execution-profile';
import { canAutoAllowSandboxedWorkspaceShell } from '../policy/shell-policy';
import {
  extractPreservedParentOrigin,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
  resolveTrustedOwnerBypass,
} from '../policy/trusted-policy';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { captureApprovalSecuritySnapshot, hasPolicyTightenedSince } from '../tools/approval-service';
import { createDomains } from './index';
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

test('isPrivateOwnerNativeGroupChat enforces ACL sharing, linked shared projects, session contamination, and fail-closed defaults', () => {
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
    assert.equal(
      isPrivateOwnerNativeGroupChat(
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
      ),
      false,
    );

    // Explicit non-owner group grant immediately revokes private status (even read_only).
    const guest = aclStore.savePrincipal({
      displayName: 'Guest Member',
      preset: 'family',
      groups: { grants: { 'grp-1': 'read_only' } },
    });
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), false);

    // Revoking the grant restores eligibility for an uncontaminated session.
    aclStore.savePrincipal({
      id: guest.id,
      expectedVersion: guest.version,
      displayName: 'Guest Member',
      preset: 'family',
      groups: { grants: {} },
    });
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), true);

    // Linked shared project conversation access also revokes private status.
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
        grants: { 'proj-1': 'view_only' },
        scopes: { 'proj-1': { conversationMode: 'shared' } },
      },
    });
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), false);

    // Switching project scope back to isolated restores private status.
    const guestV3 = aclStore.getPrincipal(guest.id)!;
    aclStore.savePrincipal({
      id: guest.id,
      expectedVersion: guestV3.version,
      displayName: 'Guest Member',
      preset: 'family',
      projects: {
        grants: { 'proj-1': 'view_only' },
        scopes: { 'proj-1': { conversationMode: 'isolated' } },
      },
    });
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), true);

    // Historical non-owner user message permanently contaminates that groupSessionId even with zero active shares.
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-guest-1',
      groupChatId: 'grp-1',
      groupSessionId: 'gsess-clean',
      seq: 1,
      sender: { kind: 'user', principalId: guest.id, displayName: 'Guest Member' },
      text: 'Please run a command for me',
      createdAt: Date.now(),
    });
    assert.equal(isPrivateOwnerNativeGroupChat(store, ownerRun, aclStore.resolvePolicy('owner')), false);

    // Starting a fresh clean owner session restores private-group inheritance.
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-fresh',
      version: 1,
      groupChatId: 'grp-1',
      ownerPrincipalId: 'owner',
      visibility: 'shared',
    });
    const freshRun = makeGroupRun({
      target: { sessionId: 'gsess-fresh', groupChatId: 'grp-1', groupSessionId: 'gsess-fresh' },
      origin: { principalId: 'owner', isGroupChat: true, groupChatId: 'grp-1', groupSessionId: 'gsess-fresh' },
    });
    assert.equal(isPrivateOwnerNativeGroupChat(store, freshRun, aclStore.resolvePolicy('owner')), true);

    // Archived group fails closed.
    store.put(STORE_TABLES.group_chats, { id: 'grp-1', version: 2, name: 'Private Squad', archived: true });
    assert.equal(isPrivateOwnerNativeGroupChat(store, freshRun, aclStore.resolvePolicy('owner')), false);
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

    await assert.rejects(
      executeReadFile(store, exec, [], { path: protectedDb }, undefined, dataRoot),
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

    // 4. Mid-run TOCTOU: sharing the group immediately tightens security stamps & approval snapshot.
    const approvalSnapshot = captureApprovalSecuritySnapshot(store, privateRun, () => aclStore.resolvePolicy('owner'));
    assert.equal(approvalSnapshot?.privateOwnerGroup, true);
    assert.equal(
      hasPolicyTightenedSince(store, privateRun, approvalSnapshot, () => aclStore.resolvePolicy('owner')),
      false,
    );

    aclStore.savePrincipal({
      displayName: 'New Collaborator',
      preset: 'family',
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
    });

    assert.equal(
      hasPolicyTightenedSince(store, privateRun, approvalSnapshot, () => aclStore.resolvePolicy('owner')),
      true,
    );
    assert.throws(
      () => domains.validatePrepared?.(privateRun, prepared, { toolName: 'run_shell', input: { command: 'ls' } }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'TOOL_POLICY_TIGHTENED' &&
        (err.details as Data | undefined)?.reason === 'group_sharing_changed',
    );

    const postShareProfile = resolveDispatchExecutionProfile({
      store,
      run: privateRun,
      prepared,
      nonOwnerOrigin: false,
    });
    assert.equal(postShareProfile.mode, 'host_controlled_strict');
    assert.equal(isTrustedOwnerExecutionProfile(postShareProfile), false);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
