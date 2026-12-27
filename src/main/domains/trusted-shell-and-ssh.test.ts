import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run } from '../../shared/host';
import { inferWatchedScopes } from '../../renderer/app/query-stabilizer';
import connectionsSearchModule from '../../renderer/features/settings/search/catalog/connections.search';
import { createCoreHost } from '../core/host';
import { assertCodexThreadPermissions, codexThreadPermissions } from '../models/codex-permissions';
import { evaluateNativeToolDecision, resolveExecutionProfile, trustedSshAgentEnv } from '../models/execution-profile';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';
import { discoverLocalSshConfigHosts } from './ssh-config-discovery';
import { TOOL_CALL_NAME } from './tool-registry';
import { isSafeSshConfigOrPublicKeyPath } from './turn-changes';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    get: async (k: string) => map.get(k),
    set: async (k: string, v: string) => {
      map.set(k, v);
    },
    remove: async (k: string) => {
      map.delete(k);
    },
  };
}

function makeFakeExecution(
  run: Run,
  prepared: Awaited<ReturnType<ReturnType<typeof createDomains>['prepare']>>,
  onAsk: (kind: 'approval' | 'input', details: Data) => Promise<Data>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => `att-${run.id}`,
    phase: () => {},
    delta: () => {},
    callTool: () => Promise.resolve(undefined),
    ask: onAsk,
  };
}

test('AC-1 & AC-2: owner trusted run_shell runs unsandboxed with SSH_AUTH_SOCK and catastrophic floor, while workspace_auto stays sandboxed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-trusted-shell-ssh-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  const fakeSshDir = join(dir, '.ssh');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeSshDir, { recursive: true });
  writeFileSync(join(fakeSshDir, 'config'), 'Host game-box\n  HostName 203.0.113.10\n  User ops\n', 'utf8');

  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const secrets = createMemorySecrets();
  const domains = createDomains(store, runtime.runs, secrets, undefined, {
    root: dataDir,
    aclStore,
  });

  const prevAuthSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/tmp/test-tidehand-agent.sock';

  try {
    await domains.handlers['vault.set']!({
      name: 'DEPLOY_TOKEN',
      scope: 'global',
      value: 'super-secret-deploy-token-9999',
    });

    const trustedBot = domains.handlers['bots.save']!({
      name: 'Trusted Ops Bot',
      role: 'Operations',
      workspacePath: ws,
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item;

    const autoBot = domains.handlers['bots.save']!({
      name: 'Auto Ops Bot',
      role: 'Operations',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    }) as Item;

    // 1. Trusted owner 1:1 run_shell -> unsandboxed, SSH_AUTH_SOCK preserved, Vault redacted, catastrophic gated.
    const sentTrusted = domains.handlers['conversations.send']!({
      botId: trustedBot.id,
      requestId: 'req-trusted-unsandboxed',
      text: 'Check ssh env',
    }) as { runId: string };
    const trustedRun = runtime.runs.get(sentTrusted.runId)!;
    const trustedPrepared = await domains.prepare(trustedRun);
    const trustedApprovals: Data[] = [];
    const trustedExec = makeFakeExecution(trustedRun, trustedPrepared, async (_kind, details) => {
      trustedApprovals.push(details);
      return { decision: 'deny' };
    });

    const resTrusted = (await domains.callTool(trustedExec, 'att-1', 'c-env', 'run_shell', {
      command: `echo "SOCK=$SSH_AUTH_SOCK"; echo "TOK=$DEPLOY_TOKEN"; cat "${join(fakeSshDir, 'config')}"`,
      vaultEnv: ['DEPLOY_TOKEN'],
    })) as Data;
    assert.equal(resTrusted.ok, true);
    assert.equal(resTrusted.sandboxed, false);
    assert.equal(resTrusted.sandboxEngine, 'none');
    assert.match(String(resTrusted.stdout), /SOCK=\/tmp\/test-tidehand-agent\.sock/);
    assert.match(String(resTrusted.stdout), /Host game-box/);
    assert.ok(!String(resTrusted.stdout).includes('super-secret-deploy-token-9999'));
    assert.equal(trustedApprovals.length, 0);

    // Host dataRoot files remain hard-blocked even under trusted.
    await assert.rejects(
      domains.callTool(trustedExec, 'att-1', 'c-dataroot', 'read_file', {
        path: join(dataDir, 'state.sqlite'),
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    assert.equal(trustedApprovals.length, 0);

    // 2. Non-trusted workspace_auto run_shell -> stays sandboxed on macOS, strips SSH_AUTH_SOCK, and gates catastrophic commands.
    const sentAuto = domains.handlers['conversations.send']!({
      botId: autoBot.id,
      requestId: 'req-auto-sandboxed',
      text: 'Check sandboxed env',
    }) as { runId: string };
    const autoRun = runtime.runs.get(sentAuto.runId)!;
    const autoPrepared = await domains.prepare(autoRun);
    const autoApprovals: Data[] = [];
    const autoExec = makeFakeExecution(autoRun, autoPrepared, async (_kind, details) => {
      autoApprovals.push(details);
      return details.shellCatastrophic === true ? { decision: 'deny' } : { decision: 'allow' };
    });
    const resAuto = (await domains.callTool(autoExec, 'att-2', 'c-auto', 'run_shell', {
      command: 'printf "SOCK=%s\\n" "$SSH_AUTH_SOCK"',
    })) as Data;
    assert.equal(resAuto.ok, true);
    assert.equal(String(resAuto.stdout).trim(), 'SOCK=');
    if (process.platform === 'darwin') {
      assert.equal(resAuto.sandboxed, true);
      assert.equal(resAuto.sandboxEngine, 'macos-seatbelt');
    }
    const approvalsBeforeCat = autoApprovals.length;
    await assert.rejects(
      domains.callTool(autoExec, 'att-2', 'c-auto-cat', 'run_shell', { command: 'rm -rf /' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(autoApprovals.length, approvalsBeforeCat + 1);

    // 3. External group channel on trusted BOT -> blocks run_shell outright (B-31).
    const groupSession = domains.handlers['conversations.create']!({
      botId: trustedBot.id,
      title: 'Group session',
    }) as { id: string };
    const groupRun = runtime.runs.start({
      requestId: 'req-group-trusted',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: trustedBot.id },
      target: { sessionId: groupSession.id },
      origin: { kind: 'channel', chatType: 'group', channelId: 'feishu-1', chatId: 'grp-1', isOwner: true },
    });
    const groupPrepared = await domains.prepare(groupRun);
    const groupExec = makeFakeExecution(groupRun, groupPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      domains.callTool(groupExec, 'att-3', 'c-grp', 'run_shell', {
        command: 'printf "SOCK=%s\\n" "$SSH_AUTH_SOCK"',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 4a. Owner-exclusive private native multi-BOT group chat on trusted BOT inherits trusted unsandboxed bypass.
    const peerBot = domains.handlers['bots.save']!({
      name: 'Peer Bot',
      role: 'Helper',
    }) as Item & { id: string };
    const nativeGroup = domains.handlers['groupChats.save']!({
      name: 'Ops Group',
      memberBotIds: [trustedBot.id, peerBot.id],
    }) as Item & { id: string };
    const nativeGroupSession = domains.handlers['groupChats.sessions.create']!({
      groupChatId: nativeGroup.id,
      title: 'Ops Topic',
    }) as Item & { id: string };
    const nativeGroupRun = runtime.runs.start({
      requestId: 'req-native-group-trusted',
      trigger: 'group_message',
      executor: { kind: 'bot', id: trustedBot.id },
      target: { groupChatId: nativeGroup.id, groupSessionId: nativeGroupSession.id, sessionId: nativeGroupSession.id },
      origin: { isGroupChat: true, groupChatId: nativeGroup.id, groupSessionId: nativeGroupSession.id },
    });
    const nativeGroupPrepared = await domains.prepare(nativeGroupRun);
    const nativeGroupApprovals: Data[] = [];
    const nativeGroupExec = makeFakeExecution(nativeGroupRun, nativeGroupPrepared, async (_kind, details) => {
      nativeGroupApprovals.push(details);
      return { decision: 'allow' };
    });
    const resPrivateNativeGroup = (await domains.callTool(nativeGroupExec, 'att-4', 'c-ngrp-priv', 'run_shell', {
      command: 'printf "SOCK=%s\\n" "$SSH_AUTH_SOCK"',
    })) as Data;
    assert.equal(String(resPrivateNativeGroup.stdout).trim(), 'SOCK=/tmp/test-tidehand-agent.sock');
    assert.equal(resPrivateNativeGroup.sandboxed, false);
    const beforePrivateMutateApprovals = nativeGroupApprovals.length;
    await domains.callTool(nativeGroupExec, 'att-4', 'c-ngrp-priv-mut', 'run_shell', {
      command: 'touch private-native-group-write.txt',
    });
    assert.equal(
      nativeGroupApprovals.length,
      beforePrivateMutateApprovals,
      'Mutating shell in owner-exclusive private native group should inherit trusted auto-allow',
    );

    // 4b. Once shared with any non-owner ACL principal, owner turns still stay on the isolated owner lane
    // (inheriting trusted SSH/shell policy), while non-owner guest turns strictly revoke trusted bypass.
    const memberOps = aclStore.savePrincipal({
      displayName: 'Shared Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [trustedBot.id]: 'chat_shared' } },
      groups: { defaultMode: 'none', grants: { [nativeGroup.id]: 'chat_shared' } },
      flows: { defaultMode: 'none', grants: {} },
      capabilities: {
        approvalAuthority: 'none',
        memoryAccess: 'none',
        shellAccess: process.platform === 'darwin' ? 'sandboxed' : 'unsandboxed',
      },
    });
    const sharedGroupOwnerRun = runtime.runs.start({
      requestId: 'req-shared-native-group-owner-trusted',
      trigger: 'group_message',
      executor: { kind: 'bot', id: trustedBot.id },
      target: { groupChatId: nativeGroup.id, groupSessionId: nativeGroupSession.id, sessionId: nativeGroupSession.id },
      origin: { isGroupChat: true, groupChatId: nativeGroup.id, groupSessionId: nativeGroupSession.id },
    });
    const sharedGroupOwnerPrepared = await domains.prepare(sharedGroupOwnerRun);
    const sharedGroupOwnerApprovals: Data[] = [];
    const sharedGroupOwnerExec = makeFakeExecution(sharedGroupOwnerRun, sharedGroupOwnerPrepared, async (_k, d) => {
      sharedGroupOwnerApprovals.push(d);
      return { decision: 'allow' };
    });
    await domains.callTool(sharedGroupOwnerExec, 'att-4b-owner', 'c-ngrp-owner-mut', 'run_shell', {
      command: 'touch native-group-owner-write.txt',
    });
    assert.equal(
      sharedGroupOwnerApprovals.length,
      0,
      'Owner lane in shared native group should retain trusted auto-allow',
    );

    const sharedGroupGuestSession = domains.handlers['groupChats.sessions.create']!({
      groupChatId: nativeGroup.id,
      title: 'Shared Ops Topic',
      visibility: 'shared',
    }) as Item & { id: string };
    const sharedGroupGuestRun = runtime.runs.start({
      requestId: 'req-shared-native-group-guest-isolated',
      trigger: 'group_message',
      executor: { kind: 'bot', id: trustedBot.id },
      target: {
        groupChatId: nativeGroup.id,
        groupSessionId: sharedGroupGuestSession.id,
        sessionId: sharedGroupGuestSession.id,
      },
      origin: {
        isGroupChat: true,
        groupChatId: nativeGroup.id,
        groupSessionId: sharedGroupGuestSession.id,
        principalId: memberOps.id,
      },
    });
    const sharedGroupPrepared = await domains.prepare(sharedGroupGuestRun);
    const sharedGroupApprovals: Data[] = [];
    const sharedGroupExec = makeFakeExecution(sharedGroupGuestRun, sharedGroupPrepared, async (_kind, details) => {
      sharedGroupApprovals.push(details);
      return { decision: 'allow' };
    });
    const resSharedNativeGroup = (await domains.callTool(sharedGroupExec, 'att-4b', 'c-ngrp', 'run_shell', {
      command: 'printf "SOCK=%s\\n" "$SSH_AUTH_SOCK"',
    })) as Data;
    assert.equal(String(resSharedNativeGroup.stdout).trim(), 'SOCK=');
    if (process.platform === 'darwin') {
      assert.equal(resSharedNativeGroup.sandboxed, true);
      assert.equal(resSharedNativeGroup.sandboxEngine, 'macos-seatbelt');
    }
    const beforeMutateApprovals = sharedGroupApprovals.length;
    await domains.callTool(sharedGroupExec, 'att-4b', 'c-ngrp-mut', 'run_shell', {
      command: 'touch native-group-write.txt',
    });
    assert.equal(
      sharedGroupApprovals.length,
      beforeMutateApprovals + 1,
      'Mutating shell on guest lane in shared native group must require approval',
    );
  } finally {
    if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevAuthSock;
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-3: isSafeSshConfigOrPublicKeyPath, trusted read_file, execution-profile, and codex-permissions align cleanly', async () => {
  // Path classification matrix
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config.d/work.conf'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/known_hosts'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/id_ed25519.pub'), true);

  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/id_ed25519'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/id_rsa'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/prod.pem'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/prod.key'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/authorized_keys'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config.d/id_rsa'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config.d/secret.pem'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config.d/credentials.json'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config.d/secrets.yaml'), false);

  const dir = mkdtempSync(join(tmpdir(), 'th-ssh-read-'));
  const ws = join(dir, 'ws');
  const dataRoot = join(dir, 'data');
  const sshDir = join(dir, '.ssh');
  mkdirSync(ws, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(join(sshDir, 'config'), 'Host game-box\n  HostName 203.0.113.20\n', 'utf8');
  writeFileSync(join(sshDir, 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest user@host\n', 'utf8');
  writeFileSync(join(sshDir, 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n', 'utf8');
  writeFileSync(join(dataRoot, 'workspace.sqlite'), 'db', 'utf8');

  const store = openWorkspace(join(dataRoot, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dataRoot });

  try {
    const trustedBot = domains.handlers['bots.save']!({
      name: 'Trusted Reader',
      role: 'Reader',
      workspacePath: ws,
      permissionPolicy: 'trusted',
    }) as Item;
    const sent = domains.handlers['conversations.send']!({
      botId: trustedBot.id,
      requestId: 'req-read-ssh',
      text: 'Inspect ssh config',
    }) as { runId: string };
    const run = runtime.runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    const exec = makeFakeExecution(run, prepared, async () => ({ decision: 'deny' }));

    // Trusted read_file allows ~/.ssh/config and *.pub
    const cfg = (await domains.callTool(exec, 'att-r', 'r1', 'read_file', {
      path: join(sshDir, 'config'),
    })) as { text: string };
    assert.match(cfg.text, /Host game-box/);

    const pub = (await domains.callTool(exec, 'att-r', 'r2', 'read_file', {
      path: join(sshDir, 'id_ed25519.pub'),
    })) as { text: string };
    assert.match(pub.text, /ssh-ed25519/);

    // Interactive Owner Full access (`trusted`) passes straight through without application-layer path blacklists,
    // while unattended `schedule` (`trusted`) keeps zero-floor DB isolation hard-blocked.
    const priv = (await domains.callTool(exec, 'att-r', 'r3', 'read_file', {
      path: join(sshDir, 'id_ed25519'),
    })) as { text: string };
    assert.ok(priv.text.length > 0);
    const schedRun = runtime.runs.start({
      ...run.request,
      requestId: 'req-read-ssh-sched',
      trigger: 'schedule',
      origin: { kind: 'schedule', unattended: true },
    });
    const schedPrepared = await domains.prepare(schedRun);
    const schedExec = makeFakeExecution(schedRun, schedPrepared, async () => ({ decision: 'deny' }));
    await assert.rejects(
      domains.callTool(schedExec, 'att-r', 'r4', 'read_file', { path: join(dataRoot, 'workspace.sqlite') }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // Cross-harness execution-profile + codex-permissions checks
    const trustedProfile = resolveExecutionProfile({
      run,
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: false,
    });
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(sshDir, 'config') },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(sshDir, 'id_ed25519') },
        dataRoot,
      }).action,
      'allow',
    );
    const autoSshKeyDecision = evaluateNativeToolDecision({
      profile: { ...trustedProfile, permissionPolicy: 'workspace_auto' },
      toolName: 'Read',
      isWrite: false,
      isShell: false,
      input: { file_path: join(sshDir, 'id_ed25519') },
      dataRoot,
    });
    assert.equal(autoSshKeyDecision.action, 'ask');
    assert.equal(autoSshKeyDecision.riskLevel, 'high');
    assert.equal(autoSshKeyDecision.sessionScopeKey, undefined);
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'ssh -F ~/.ssh/config game-box uptime' },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: { ...trustedProfile, mode: 'native_confined_workspace', failClosedOnApproval: true },
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: `cat "${join(dataRoot, 'workspace.sqlite')}"` },
        dataRoot,
      }).action,
      'deny',
    );

    // Codex permissions -> danger-full-access for trusted native_owner with shell, workspace-write for workspace_auto
    const codexTrusted = codexThreadPermissions(ws, trustedProfile);
    assert.equal(codexTrusted.sandbox, 'danger-full-access');
    assert.deepEqual(codexTrusted.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.doesNotThrow(() =>
      assertCodexThreadPermissions({ sandbox: 'danger-full-access', instructionSources: [] }, trustedProfile),
    );

    const autoProfile = resolveExecutionProfile({
      run,
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: { workspacePath: ws, permissionPolicy: 'workspace_auto', allowShell: true },
      },
      nonOwner: false,
    });
    const codexAuto = codexThreadPermissions(ws, autoProfile);
    assert.equal(codexAuto.permissions, 'tidehand-workspace');
    assert.equal('sandbox' in codexAuto ? codexAuto.sandbox : undefined, undefined);
    const autoSshShellDecision = evaluateNativeToolDecision({
      profile: autoProfile,
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      input: { command: 'cat ~/.ssh/config' },
      dataRoot,
    });
    assert.equal(autoSshShellDecision.action, 'ask');
    assert.equal(autoSshShellDecision.riskLevel, 'high');
    assert.equal(autoSshShellDecision.sessionScopeKey, undefined);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4: discoverLocalSshConfigHosts parses Host/Include/Host* safely and ssh_exec supports ~/.ssh/config aliases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-ssh-discover-'));
  const sshDir = join(dir, '.ssh');
  const confD = join(sshDir, 'config.d');
  mkdirSync(confD, { recursive: true });

  // Includes + concrete Host blocks + Host * fallback (OpenSSH first-match-wins) + ProxyJump + wildcards/negations + self-cycle include
  writeFileSync(
    join(sshDir, 'config'),
    [
      'Include config.d/*.conf',
      'Include config',
      '',
      'Host game-server *.ignored !excluded',
      '  HostName game.example.net',
      '  User mcadmin',
      '  Port 22',
      '',
      'Host *',
      '  User default-ops',
      '  Port 2222',
      '  IdentityFile ~/.ssh/id_default',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(confD, 'bastion.conf'),
    ['Host prod-app', '  HostName 10.20.30.40', '  ProxyJump jump-box', ''].join('\n'),
    'utf8',
  );

  const discovered = await discoverLocalSshConfigHosts({
    configPath: join(sshDir, 'config'),
    homeDir: dir,
    defaultUser: 'fallback',
  });
  assert.equal(discovered.length, 2);
  const game = discovered.find((h) => h.alias === 'game-server')!;
  assert.equal(game.host, 'game.example.net');
  assert.equal(game.username, 'mcadmin');
  assert.equal(game.port, 22);
  assert.equal(game.identityFile, join(dir, '.ssh', 'id_default'));
  assert.equal(game.source, 'ssh_config');

  const prod = discovered.find((h) => h.alias === 'prod-app')!;
  assert.equal(prod.host, '10.20.30.40');
  assert.equal(prod.username, 'default-ops');
  assert.equal(prod.port, 2222);
  assert.equal(prod.hasProxy, true);

  // Missing config returns [] cleanly.
  const empty = await discoverLocalSshConfigHosts({ configPath: join(dir, 'nonexistent'), homeDir: dir });
  assert.deepEqual(empty, []);

  // End-to-end ssh_list_hosts + ssh_manage_host read-only guard + ssh_exec on ssh_config alias
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const runnerCalls: Array<{ binary: string; args: string[] }> = [];
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dir,
    engineeringCapabilities: { ssh: true, android: false },
    sshConfigDiscover: async () => discovered,
    engineeringCommandRunner: async (binary, args) => {
      runnerCalls.push({ binary, args });
      if (args[args.length - 1] === 'fail-auth') {
        return { exitCode: 255, stdout: '', stderr: 'Permission denied (publickey).' };
      }
      return { exitCode: 0, stdout: 'game-server-ok\n', stderr: '' };
    },
  });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'SSH Auto Bot',
      role: 'Infra',
      permissionPolicy: 'workspace_auto',
    }) as Item;
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-ssh-cfg-1',
      text: 'Check remote game server',
    }) as { runId: string };
    const run = runtime.runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    const approvals: Data[] = [];
    const exec = makeFakeExecution(run, prepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'allow' };
    });

    const listRes = (await domains.callTool(exec, 'att-s', 's1', TOOL_CALL_NAME, {
      name: 'ssh_list_hosts',
      arguments: {},
    })) as { hosts: Array<{ alias: string; source: string }>; sshConfigCount: number; managedCount: number };
    assert.equal(listRes.sshConfigCount, 2);
    assert.equal(listRes.managedCount, 0);
    assert.ok(listRes.hosts.some((h) => h.alias === 'game-server' && h.source === 'ssh_config'));

    // Read-only guard when attempting to remove ~/.ssh/config entry via ssh_manage_host
    await assert.rejects(
      domains.callTool(exec, 'att-s', 's2', TOOL_CALL_NAME, {
        name: 'ssh_manage_host',
        arguments: { action: 'remove', alias: 'game-server' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SSH_CONFIG_HOST_READ_ONLY',
    );

    // ssh_exec on ~/.ssh/config alias passes `-- game-server <cmd>` directly to OpenSSH and requires F10 approval under workspace_auto
    const execRes = (await domains.callTool(exec, 'att-s', 's3', TOOL_CALL_NAME, {
      name: 'ssh_exec',
      arguments: { alias: 'game-server', command: 'systemctl is-active bedrock-server' },
    })) as Data;
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.source, 'ssh_config');
    assert.equal(approvals.length, 1);
    assert.equal(runnerCalls.length, 1);
    assert.equal(runnerCalls[0]!.binary, 'ssh');
    assert.deepEqual(runnerCalls[0]!.args.slice(-3), ['--', 'game-server', 'systemctl is-active bedrock-server']);

    // Deterministic stderr classification hint on Permission denied
    const failRes = (await domains.callTool(exec, 'att-s', 's4', TOOL_CALL_NAME, {
      name: 'ssh_exec',
      arguments: { alias: 'game-server', command: 'fail-auth' },
    })) as Data;
    assert.equal(failRes.exitCode, 255);
    assert.match(String(failRes.hint), /ssh-agent|IdentityFile|Vault/);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-5: createCoreHost enables SSH tools by default, syncs live via settings.updateBehavior, and blocks AI self-toggle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-host-ssh-wiring-'));
  let capturedDomains: ReturnType<typeof createDomains> | undefined;
  const host = createCoreHost(
    dir,
    {
      platform: {
        secretBackend: {
          isAvailable: async () => true,
          encrypt: async (plaintext: string) => Buffer.from(plaintext, 'utf8'),
          decrypt: async (ciphertext: Buffer) => ({ result: ciphertext.toString('utf8'), shouldReEncrypt: false }),
        },
      },
      domains: (store, runs, secrets, track, options) => {
        capturedDomains = createDomains(store, runs, secrets, track, {
          ...options,
          sshConfigDiscover: async () => [
            {
              alias: 'mc-box',
              host: '203.0.113.55',
              port: 22,
              username: 'ubuntu',
              source: 'ssh_config',
            },
          ],
        });
        return capturedDomains;
      },
      models: () => ({
        handlers: {},
        execute: async () => ({ text: 'ok' }),
        close: async () => {},
      }),
    },
    () => {},
    () => {},
  );

  try {
    // 1. Default enabled on boot
    const initialRes = (await host.invoke('settings.get', {})) as {
      ok: boolean;
      value: {
        version: number;
        behavior: { keepRunningInBackground: boolean; preventSleepDuringRuns: boolean; sshEnabled: boolean };
      };
    };
    assert.equal(initialRes.ok, true);
    assert.equal(initialRes.value.behavior.sshEnabled, true);

    const initialSshRes = (await host.invoke('ssh.listHosts', {})) as {
      ok: boolean;
      value: { enabled: boolean; sshConfigCount: number; hosts: Array<{ alias: string }> };
    };
    assert.equal(initialSshRes.ok, true);
    assert.equal(initialSshRes.value.enabled, true);
    assert.equal(initialSshRes.value.sshConfigCount, 1);
    assert.equal(initialSshRes.value.hosts[0]?.alias, 'mc-box');

    // 2. Toggle OFF via settings.updateBehavior -> live syncs to domains
    const updatedRes = (await host.invoke('settings.updateBehavior', {
      expectedVersion: initialRes.value.version,
      behavior: {
        keepRunningInBackground: initialRes.value.behavior.keepRunningInBackground,
        preventSleepDuringRuns: initialRes.value.behavior.preventSleepDuringRuns,
        sshEnabled: false,
      },
    })) as { ok: boolean; value: { behavior: { sshEnabled: boolean } } };
    assert.equal(updatedRes.ok, true);
    assert.equal(updatedRes.value.behavior.sshEnabled, false);

    const disabledSshRes = (await host.invoke('ssh.listHosts', {})) as {
      ok: boolean;
      value: { enabled: boolean };
    };
    assert.equal(disabledSshRes.ok, true);
    assert.equal(disabledSshRes.value.enabled, false);

    // 3. AI settings tool cannot modify sshEnabled (owner UI only)
    const bot = capturedDomains!.handlers['bots.save']!({
      name: 'Settings Test Bot',
      role: 'Helper',
      permissionPolicy: 'trusted',
    }) as Item;
    const sent = capturedDomains!.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-ai-ssh-toggle',
      text: 'Try enabling ssh',
    }) as { runId: string };
    const run = host.store.get<Run>('runs', sent.runId)!;
    const prepared = await capturedDomains!.prepare(run);
    const exec = makeFakeExecution(run, prepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      capturedDomains!.callTool(exec, 'att-ai', 'c-ai-ssh', TOOL_CALL_NAME, {
        name: 'app_settings_update',
        arguments: {
          section: 'desktop_behavior',
          patch: { sshEnabled: true },
        },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
  } finally {
    await host.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: symlink/dataRoot isolation, zero-nslookup canonicalize stripping, spaced Include, negated Host, host cap, home workspace read_file, query scope, and remote search visibility', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-cr-ssh-reg-'));
  const ws = join(dir, 'ws');
  const dataRoot = join(dir, 'data');
  const otherBotSsh = join(dataRoot, 'bots', 'other-bot', '.ssh');
  const realSshDir = join(dir, 'home', '.ssh');
  const wsSshDir = join(ws, '.ssh');
  mkdirSync(wsSshDir, { recursive: true });
  mkdirSync(otherBotSsh, { recursive: true });
  mkdirSync(realSshDir, { recursive: true });
  writeFileSync(join(dataRoot, 'workspace.sqlite'), 'db-secret', 'utf8');
  writeFileSync(join(otherBotSsh, 'config'), 'Host leaked\n', 'utf8');
  writeFileSync(join(realSshDir, 'config'), 'Host home-box\n  HostName 203.0.113.99\n', 'utf8');
  writeFileSync(join(realSshDir, 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n', 'utf8');
  symlinkSync(join(dataRoot, 'workspace.sqlite'), join(wsSshDir, 'config'));
  symlinkSync(join(realSshDir, 'id_ed25519'), join(wsSshDir, 'known_hosts'));

  const store = openWorkspace(join(dataRoot, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dataRoot });

  const prevPath = process.env.PATH;
  const prevAuthSock = process.env.SSH_AUTH_SOCK;

  try {
    // 1. CR Blocker #1: native CLI trusted read MUST resolve symlinks and enforce dataRoot + Keychains before SSH allowlist.
    const fakeRun: Run = {
      id: 'run-cr-1',
      version: 1,
      status: 'running',
      lastSeq: 0,
      text: '',
      request: {
        requestId: 'req-cr-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-cr' },
        target: { sessionId: 'sess-cr' },
        input: { text: 'test' },
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const trustedProfile = resolveExecutionProfile({
      run: fakeRun,
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: false,
    });
    const unattendedTrustedProfile = {
      ...trustedProfile,
      mode: 'native_confined_workspace' as const,
      failClosedOnApproval: true,
    };
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedTrustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(wsSshDir, 'config') },
        dataRoot,
      }).action,
      'deny',
      'Symlink .ssh/config -> dataRoot/workspace.sqlite must be denied for unattended trusted',
    );
    const symlinkKnownHostsDecision = evaluateNativeToolDecision({
      profile: { ...trustedProfile, permissionPolicy: 'workspace_auto' },
      toolName: 'Read',
      isWrite: false,
      isShell: false,
      input: { file_path: join(wsSshDir, 'known_hosts') },
      dataRoot,
    });
    assert.equal(
      symlinkKnownHostsDecision.action,
      'ask',
      'Symlink .ssh/known_hosts -> id_ed25519 must trigger high-risk prompt-each-time in workspace_auto mode',
    );
    assert.equal(symlinkKnownHostsDecision.riskLevel, 'high');
    assert.equal(symlinkKnownHostsDecision.sessionScopeKey, undefined);
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedTrustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(otherBotSsh, 'config') },
        dataRoot,
      }).action,
      'deny',
      'Cross-BOT dataRoot .ssh/config must be denied',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedTrustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: '/Users/alice/Library/Keychains/.ssh/config' },
        dataRoot,
      }).action,
      'deny',
      'Library/Keychains path must be denied even if ending in .ssh/config under unattended trusted',
    );

    // 2. CR Blocker #2 + Suggestion #3: CanonicalizeHostname must NEVER spawn nslookup; spaced Include + negated Host + 256 cap.
    const fakeBinDir = join(dir, 'fake-bin');
    const nslookupMarker = join(dir, 'nslookup-invoked.marker');
    mkdirSync(fakeBinDir, { recursive: true });
    if (process.platform !== 'win32') {
      const nslookupStub = join(fakeBinDir, 'nslookup');
      writeFileSync(nslookupStub, `#!/bin/sh\necho "$@" > "${nslookupMarker}"\nexit 0\n`, 'utf8');
      chmodSync(nslookupStub, 0o755);
      process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ''}`;
    }

    const spacedDir = join(realSshDir, 'my conf');
    mkdirSync(spacedDir, { recursive: true });
    writeFileSync(join(spacedDir, 'extra.conf'), 'Host spaced-box\n  HostName 198.51.100.7\n', 'utf8');

    const manyHosts = Array.from(
      { length: 270 },
      (_, i) => `Host box-${String(i).padStart(3, '0')}\n  HostName 10.0.0.${(i % 250) + 1}\n`,
    ).join('\n');
    const complexCfgPath = join(realSshDir, 'complex_config');
    writeFileSync(
      complexCfgPath,
      [
        'CanonicalizeHostname yes',
        'CanonicalDomains corp.local example.internal',
        'Include "my conf/*.conf"',
        '',
        'Host !blocked blocked',
        '  HostName 198.51.100.99',
        '',
        'Host corp-box',
        '  CanonicalizeHostname always',
        '  CanonicalDomains corp.local',
        '  HostName corp-box',
        '',
        manyHosts,
      ].join('\n'),
      'utf8',
    );

    const discoveredComplex = await discoverLocalSshConfigHosts({
      configPath: complexCfgPath,
      homeDir: join(dir, 'home'),
      defaultUser: 'tester',
    });
    assert.equal(existsSync(nslookupMarker), false, 'ssh-config discovery must never invoke nslookup');
    assert.ok(
      discoveredComplex.some((h) => h.alias === 'spaced-box' && h.host === '198.51.100.7'),
      'Quoted Include with spaces must be expanded',
    );
    assert.equal(
      discoveredComplex.some((h) => h.alias === 'blocked'),
      false,
      'Negated Host (!blocked blocked) must not emit ghost alias',
    );
    assert.equal(discoveredComplex.length, 256, 'Discovered hosts must be capped at 256');

    // 3. CR Suggestion #1: ssh.listHosts watched scopes exclude runs:delta
    assert.deepEqual(inferWatchedScopes('ssh.listHosts'), ['ssh_hosts', 'settings']);

    // 4. CR Suggestion #2: trusted BOT whose workspace covers ~ can still read ~/.ssh/config while blocking private keys
    const homeBot = domains.handlers['bots.save']!({
      name: 'Home Workspace Bot',
      role: 'Ops',
      workspacePath: join(dir, 'home'),
      permissionPolicy: 'trusted',
    }) as Item;
    const sentHome = domains.handlers['conversations.send']!({
      botId: homeBot.id,
      requestId: 'req-home-ws-ssh',
      text: 'Read config in home workspace',
    }) as { runId: string };
    const homeRun = runtime.runs.get(sentHome.runId)!;
    const homePrepared = await domains.prepare(homeRun);
    const homeExec = makeFakeExecution(homeRun, homePrepared, async () => ({ decision: 'deny' }));
    const homeCfg = (await domains.callTool(homeExec, 'att-h', 'h1', 'read_file', {
      path: join(realSshDir, 'config'),
    })) as { text: string };
    assert.match(homeCfg.text, /Host home-box/);
    const homeKey = (await domains.callTool(homeExec, 'att-h', 'h2', 'read_file', {
      path: join(realSshDir, 'id_ed25519'),
    })) as { text: string };
    assert.ok(homeKey.text.length > 0);

    // 5. CR Suggestion #4: settings search hides permissions.sshTools when connected to remote host
    const sshSearchEntry = connectionsSearchModule.entries.find((e) => e.id === 'permissions.sshTools');
    assert.ok(sshSearchEntry?.isVisible);
    assert.equal(sshSearchEntry.isVisible({ isDesktop: true, isRemoteHost: false, language: 'en' } as never), true);
    assert.equal(sshSearchEntry.isVisible({ isDesktop: true, isRemoteHost: true, language: 'en' } as never), false);

    // 6. CR Suggestion #5 + G-2 parity: trustedSshAgentEnv, allowSafeSshConfig, shellReferencesDataRoot,
    //    and Codex danger-full-access align across owner `trusted` native_owner and native_confined_workspace
    //    (owner schedules, Flows, owner IM DMs) while keeping host_controlled_strict / nonOwner / planMode /
    //    workspace_auto isolated.
    process.env.SSH_AUTH_SOCK = '/tmp/cr-agent.sock';
    assert.deepEqual(trustedSshAgentEnv(trustedProfile), { SSH_AUTH_SOCK: '/tmp/cr-agent.sock' });

    const scheduledTrustedRun: Run = {
      ...fakeRun,
      request: {
        ...fakeRun.request,
        trigger: 'schedule',
        origin: { kind: 'schedule', scheduleId: 'sched-ops-1', unattended: true },
      },
    };
    const scheduledTrustedProfile = resolveExecutionProfile({
      run: scheduledTrustedRun,
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: false,
    });
    assert.equal(scheduledTrustedProfile.mode, 'native_confined_workspace');
    assert.deepEqual(trustedSshAgentEnv(scheduledTrustedProfile), { SSH_AUTH_SOCK: '/tmp/cr-agent.sock' });
    assert.equal(
      evaluateNativeToolDecision({
        profile: scheduledTrustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(realSshDir, 'config') },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: scheduledTrustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(realSshDir, 'id_ed25519') },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: scheduledTrustedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(dir, 'home', 'Library', 'Keychains', 'login.keychain-db') },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: scheduledTrustedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'source .env && ssh -F ~/.ssh/config home-box uptime' },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: scheduledTrustedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: `cat "${join(dataRoot, 'state.sqlite')}"` },
        dataRoot,
      }).action,
      'deny',
    );
    const codexScheduledTrusted = codexThreadPermissions(ws, scheduledTrustedProfile);
    assert.equal(codexScheduledTrusted.sandbox, 'danger-full-access');
    assert.equal(codexScheduledTrusted.approvalPolicy, 'untrusted');

    // Non-owner and external group runs remain host_controlled_strict and never get SSH_AUTH_SOCK or full access.
    const strictGroupProfile = resolveExecutionProfile({
      run: {
        ...fakeRun,
        request: {
          ...fakeRun.request,
          origin: { kind: 'channel', chatType: 'group', isOwner: true },
        },
      },
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: false,
    });
    assert.equal(strictGroupProfile.mode, 'host_controlled_strict');
    assert.deepEqual(trustedSshAgentEnv(strictGroupProfile), {});

    const autoProfile = resolveExecutionProfile({
      run: fakeRun,
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: { workspacePath: ws, permissionPolicy: 'workspace_auto', allowShell: true },
      },
      nonOwner: false,
    });
    assert.deepEqual(trustedSshAgentEnv(autoProfile), {});
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevAuthSock;
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
