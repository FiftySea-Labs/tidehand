import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createAcpPermissionGate } from '../models/acp/permission-gate';
import { evaluateNativeToolDecision, resolveExecutionProfile } from '../models/execution-profile';
import { shellReferencesHostStateDir } from '../policy/host-state-guard';
import { shellReferencesKeychain } from '../policy/keychain-shell-guard';
import { isSensitivePath, isZeroFloorProtectedPath } from '../policy/sensitive-paths';
import { prepareShellExecution } from './shell-tool';
import { createTerminalManager } from './terminal-tools';
import { isProtectedExternalPath } from './workspace/path-policy';
import { executeReadFile } from './workspace/read-ops';
import { executeSearchFiles } from './workspace/search-ops';
import { executeWorkspaceWrite } from './workspace/write-ops';

function makeMemoryStore(initial: Record<string, Record<string, Record<string, unknown>>> = {}): Store {
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [table, rows] of Object.entries(initial)) {
    tables.set(table, new Map(Object.entries(rows)));
  }
  const ensure = (table: string) => {
    let bucket = tables.get(table);
    if (!bucket) {
      bucket = new Map();
      tables.set(table, bucket);
    }
    return bucket;
  };
  return {
    get: <T>(table: string, id: string) => ensure(table).get(id) as T | undefined,
    list: <T>(table: string) => [...ensure(table).values()] as T[],
    put: <T extends { id: string }>(table: string, value: T) => {
      ensure(table).set(value.id, value as unknown as Record<string, unknown>);
      return value;
    },
    remove: (table: string, id: string) => ensure(table).delete(id),
    close: () => {},
  } as unknown as Store;
}

function makeRun(
  botId: string,
  overrides?: { trigger?: Run['request']['trigger']; origin?: Record<string, unknown>; groupChatId?: string },
): Run {
  return {
    id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    status: 'running',
    request: {
      executor: { kind: 'bot', id: botId },
      trigger: overrides?.trigger ?? 'bot_message',
      target: {
        sessionId: 'sess-1',
        ...(overrides?.groupChatId ? { groupChatId: overrides.groupChatId } : {}),
      },
      input: { text: 'test' },
      ...(overrides?.origin ? { origin: overrides.origin } : {}),
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as Run;
}

function makeExecution(run: Run, metadata: Record<string, unknown> = {}): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared: {
      sessionMode: 'new_owned',
      messages: [],
      contextFingerprint: 'fp',
      metadata,
    },
    signal: controller.signal,
    ask: async () => ({ decision: 'deny' }),
    emit: () => {},
    emitStream: () => {},
    checkpoint: async () => {},
  } as unknown as Execution;
}

test('zero-floor path protections hold across all tiers while owner Full access allows non-Keychain host dev paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-full-access-paths-'));
  try {
    const dataRoot = join(root, 'data');
    const ownWs = join(dataRoot, 'workspaces', 'bot-self');
    const siblingWs = join(dataRoot, 'workspaces', 'bot-other');
    const vaultDir = join(dataRoot, 'vault');
    const attachmentsDir = join(dataRoot, 'attachments');
    const fakeHome = join(root, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const awsDir = join(fakeHome, '.aws');
    const kubeDir = join(fakeHome, '.kube');
    const keychainsDir = join(fakeHome, 'Library', 'Keychains');
    const hooksDir = join(ownWs, '.git', 'hooks');

    for (const dir of [ownWs, siblingWs, vaultDir, attachmentsDir, sshDir, awsDir, kubeDir, keychainsDir, hooksDir]) {
      mkdirSync(dir, { recursive: true });
    }

    const dbFile = join(dataRoot, 'tidehand.db');
    const vaultFile = join(vaultDir, 'secrets.enc');
    const siblingFile = join(siblingWs, 'notes.md');
    const allowedAttachment = join(attachmentsDir, 'generated.png');
    const oauthTokenFile = join(fakeHome, 'antigravity-oauth-token');
    const acpTokenFile = join(fakeHome, 'acp_token.json');
    const keychainFile = join(keychainsDir, 'login.keychain-db');
    const envFile = join(ownWs, '.env');
    const hookFile = join(hooksDir, 'pre-commit');
    const sshKeyFile = join(sshDir, 'id_ed25519');
    const awsCredsFile = join(awsDir, 'credentials');
    const kubeConfigFile = join(kubeDir, 'config');

    for (const f of [
      dbFile,
      vaultFile,
      siblingFile,
      allowedAttachment,
      oauthTokenFile,
      acpTokenFile,
      keychainFile,
      envFile,
      hookFile,
      sshKeyFile,
      awsCredsFile,
      kubeConfigFile,
    ]) {
      writeFileSync(f, 'SAMPLE_CONTENT=1\n', 'utf8');
    }

    const dbSymlink = join(ownWs, 'escape-db.txt');
    const keychainSymlink = join(ownWs, 'escape-keychain.txt');
    symlinkSync(dbFile, dbSymlink);
    symlinkSync(keychainFile, keychainSymlink);

    // Zero-floor targets MUST always be blocked (including trustedOwnerBypass: true)
    for (const zeroFloorTarget of [
      dbFile,
      vaultFile,
      siblingFile,
      oauthTokenFile,
      acpTokenFile,
      keychainFile,
      dbSymlink,
      keychainSymlink,
    ]) {
      assert.equal(
        isZeroFloorProtectedPath(zeroFloorTarget, dataRoot, ownWs, [allowedAttachment]),
        true,
        `isZeroFloorProtectedPath must block ${zeroFloorTarget}`,
      );
      assert.equal(
        isSensitivePath(zeroFloorTarget, dataRoot, ownWs, [allowedAttachment], { trustedOwnerBypass: true }),
        true,
        `isSensitivePath(trustedOwnerBypass: true) must block ${zeroFloorTarget}`,
      );
      assert.equal(
        await isProtectedExternalPath(zeroFloorTarget, dataRoot, ownWs, [allowedAttachment], undefined, {
          trustedOwnerBypass: true,
        }),
        true,
        `isProtectedExternalPath(trustedOwnerBypass: true) must block ${zeroFloorTarget}`,
      );
    }

    // Explicitly authorized run attachment inside dataRoot is allowed
    assert.equal(isZeroFloorProtectedPath(allowedAttachment, dataRoot, ownWs, [allowedAttachment]), false);

    // Non-Keychain host dev paths are allowed ONLY when trustedOwnerBypass is true
    for (const devPath of [envFile, hookFile, sshKeyFile, awsCredsFile, kubeConfigFile]) {
      assert.equal(
        isSensitivePath(devPath, dataRoot, ownWs, [], { trustedOwnerBypass: true }),
        false,
        `trustedOwnerBypass must allow ${devPath}`,
      );
      assert.equal(
        isSensitivePath(devPath, dataRoot, ownWs, [], { trustedOwnerBypass: false }),
        true,
        `non-trusted must block ${devPath}`,
      );
      assert.equal(
        await isProtectedExternalPath(devPath, dataRoot, ownWs, [], undefined, { trustedOwnerBypass: true }),
        false,
        `isProtectedExternalPath(trustedOwnerBypass: true) must allow ${devPath}`,
      );
      assert.equal(
        await isProtectedExternalPath(devPath, dataRoot, ownWs, [], undefined, { trustedOwnerBypass: false }),
        true,
        `isProtectedExternalPath(trustedOwnerBypass: false) must block ${devPath}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace read/write/search allow non-Keychain paths under owner Full access and stay blocked in workspace_auto & native group chats', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-full-access-ws-'));
  try {
    const dataRoot = join(root, 'data');
    const ws = join(dataRoot, 'workspaces', 'bot-1');
    const fakeHome = join(root, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const keychainsDir = join(fakeHome, 'Library', 'Keychains');
    mkdirSync(ws, { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(keychainsDir, { recursive: true });

    const envFile = join(ws, '.env');
    const sshKey = join(sshDir, 'id_ed25519');
    const dbFile = join(dataRoot, 'tidehand.db');
    const keychainFile = join(keychainsDir, 'login.keychain-db');
    writeFileSync(envFile, 'API_MODE=local_dev\n', 'utf8');
    writeFileSync(sshKey, 'PRIVATE_KEY_DEV_MARKER\n', 'utf8');
    writeFileSync(dbFile, 'SQLITE_HEADER\n', 'utf8');
    writeFileSync(keychainFile, 'KEYCHAIN_BLOB\n', 'utf8');

    const store = makeMemoryStore({
      [STORE_TABLES.bots]: {
        'bot-trusted': { id: 'bot-trusted', workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
        'bot-auto': { id: 'bot-auto', workspacePath: ws, permissionPolicy: 'workspace_auto', allowShell: true },
      },
    });

    const ownerTrustedExec = makeExecution(makeRun('bot-trusted'));
    const envRead = (await executeReadFile(store, ownerTrustedExec, [], { path: '.env' }, undefined, dataRoot)) as {
      text: string;
    };
    assert.match(envRead.text, /API_MODE=local_dev/);

    const sshRead = (await executeReadFile(store, ownerTrustedExec, [], { path: sshKey }, undefined, dataRoot)) as {
      text: string;
    };
    assert.match(sshRead.text, /PRIVATE_KEY_DEV_MARKER/);

    // Writing workspace .env succeeds under owner trusted
    const writeRes = await executeWorkspaceWrite(
      store,
      ownerTrustedExec,
      'write_file',
      { path: '.env', content: 'API_MODE=updated\n' },
      () => {},
      async () => {
        throw new Error('should not prompt under owner trusted');
      },
      undefined,
      undefined,
      dataRoot,
    );
    assert.equal(writeRes.ok, true);

    // Search inside external .ssh works under owner trusted
    const searchRes = (await executeSearchFiles(
      store,
      ownerTrustedExec,
      [],
      { query: 'PRIVATE_KEY_DEV_MARKER', path: sshDir },
      dataRoot,
    )) as { matches: Array<{ path: string }> };
    assert.equal(searchRes.matches.length, 1);

    // Interactive Owner Full access passes straight through without application-layer path blacklists;
    // unattended `schedule` (`trusted`) & `workspace_auto` & native group chats MUST keep Zero-Floor hard-blocked.
    const unattendedTrustedExec = makeExecution(
      makeRun('bot-trusted', { trigger: 'schedule', origin: { kind: 'schedule', unattended: true } }),
    );
    for (const blocked of [dbFile, keychainFile]) {
      await assert.rejects(
        executeReadFile(store, unattendedTrustedExec, [], { path: blocked }, undefined, dataRoot),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
      await assert.rejects(
        executeWorkspaceWrite(
          store,
          unattendedTrustedExec,
          'write_file',
          { path: blocked, content: 'overwrite' },
          () => {},
          async () => {},
          undefined,
          undefined,
          dataRoot,
        ),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
    }

    // Native multi-BOT group chat & workspace_auto MUST continue blocking .env & ~/.ssh
    const nativeGroupExec = makeExecution(
      makeRun('bot-trusted', { trigger: 'group_message', groupChatId: 'grp-1', origin: { isGroupChat: true } }),
    );
    const autoExec = makeExecution(makeRun('bot-auto'));

    for (const restrictedExec of [nativeGroupExec, autoExec]) {
      await assert.rejects(
        executeReadFile(store, restrictedExec, [], { path: '.env' }, undefined, dataRoot),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
      await assert.rejects(
        executeReadFile(store, restrictedExec, [], { path: sshKey }, undefined, dataRoot),
        (err: unknown) =>
          err instanceof HostError &&
          (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run_shell, execution-profile, and ACP enforce zero-floor Keychain/dataRoot guards while allowing authorized run attachment archiving', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-full-access-runtime-'));
  try {
    const dataRoot = join(root, 'data');
    const ws = join(dataRoot, 'workspaces', 'bot-1');
    const attachmentsDir = join(dataRoot, 'attachments');
    const fakeHome = join(root, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const keychainsDir = join(fakeHome, 'Library', 'Keychains');
    mkdirSync(ws, { recursive: true });
    mkdirSync(attachmentsDir, { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(keychainsDir, { recursive: true });

    const generatedImage = join(attachmentsDir, 'sprite.png');
    const dbFile = join(dataRoot, 'tidehand.db');
    const sshKey = join(sshDir, 'id_ed25519');
    const keychainFile = join(keychainsDir, 'login.keychain-db');
    writeFileSync(generatedImage, 'PNG', 'utf8');
    writeFileSync(dbFile, 'DB', 'utf8');
    writeFileSync(sshKey, 'KEY', 'utf8');
    writeFileSync(keychainFile, 'KC', 'utf8');

    const store = makeMemoryStore({
      [STORE_TABLES.bots]: {
        'bot-trusted': { id: 'bot-trusted', workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
    });
    const run = makeRun('bot-trusted');
    const exec = makeExecution(run, { runReadFilePaths: [generatedImage] });

    // 1. Interactive Owner `trusted` `run_shell` passes straight through; unattended `schedule` (`trusted`)
    // hard-blocks Keychain CLI, runtime token, and tidehand.db while allowing authorized run attachment archiving.
    const prepOk = await prepareShellExecution({
      store,
      execution: exec,
      toolName: 'run_shell',
      command: `cp "${generatedImage}" ./sprite.png`,
      dataRoot,
    });
    assert.equal(prepOk.mustApprove, false);

    const unattendedRun = makeRun('bot-trusted', {
      trigger: 'schedule',
      origin: { kind: 'schedule', unattended: true },
    });
    const unattendedExec = makeExecution(unattendedRun, { runReadFilePaths: [generatedImage] });
    for (const blockedCmd of [
      'security find-generic-password -s MySecret',
      `cat "${keychainFile}"`,
      'cat ~/antigravity-oauth-token',
      `sqlite3 "${dbFile}" ".tables"`,
    ]) {
      await assert.rejects(
        prepareShellExecution({
          store,
          execution: unattendedExec,
          toolName: 'run_shell',
          command: blockedCmd,
          dataRoot,
        }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
        `unattended run_shell must hard-block: ${blockedCmd}`,
      );
    }

    // 2. Native CLI execution-profile: interactive Owner `trusted` passes straight through (including unknown tools),
    // while unattended `trusted` (`failClosedOnApproval: true`) blocks Keychain & tidehand.db.
    const trustedProfile = {
      ...resolveExecutionProfile({
        run,
        prepared: {
          sessionMode: 'new_owned',
          messages: [],
          contextFingerprint: 'fp',
          metadata: {
            workspacePath: ws,
            permissionPolicy: 'trusted',
            allowShell: true,
            runReadFilePaths: [generatedImage],
          },
        },
        nonOwner: false,
      }),
      dataRoot,
    };
    const unattendedProfile = {
      ...trustedProfile,
      mode: 'native_confined_workspace' as const,
      failClosedOnApproval: true,
    };

    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: `cp "${generatedImage}" ./sprite.png` },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'security dump-keychain' },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'FutureBrandNewTool',
        isWrite: false,
        isShell: false,
        isUnknownTool: true,
        input: {},
        dataRoot,
      }).action,
      'allow',
    );

    // 3. ACP permission gate: interactive Owner `trusted` passes straight through; unattended `trusted` enforces zero-floor
    const acpGate = createAcpPermissionGate({
      sessionId: 'acp-sess-1',
      cwd: ws,
      signal: new AbortController().signal,
      executionProfile: trustedProfile,
      allowedNativeTools: [/^read$/i],
      holdIdle: () => () => {},
      ask: async () => ({ decision: 'deny' }),
    });
    const allowOption = [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow' }];

    const sshOutcome = (await acpGate.handleRequest('session/request_permission', {
      sessionId: 'acp-sess-1',
      toolCall: { toolCallId: 'tc-1', name: 'read', kind: 'read', title: 'Read', rawInput: { path: sshKey } },
      options: allowOption,
    })) as { outcome: { outcome: string } };
    assert.equal(sshOutcome.outcome.outcome, 'selected');

    const unattendedAcpGate = createAcpPermissionGate({
      sessionId: 'acp-sess-unattended',
      cwd: ws,
      signal: new AbortController().signal,
      executionProfile: unattendedProfile,
      allowedNativeTools: [/^read$/i],
      holdIdle: () => () => {},
      ask: async () => ({ decision: 'deny' }),
    });
    for (const [idx, blockedPath] of [dbFile, keychainFile].entries()) {
      const blockedOutcome = (await unattendedAcpGate.handleRequest('session/request_permission', {
        sessionId: 'acp-sess-unattended',
        toolCall: {
          toolCallId: `tc-block-${idx}`,
          name: 'read',
          kind: 'read',
          title: 'Read',
          rawInput: { path: blockedPath },
        },
        options: allowOption,
      })) as { outcome: { outcome: string } };
      assert.equal(
        blockedOutcome.outcome.outcome,
        'cancelled',
        `Unattended ACP must cancel zero-floor path ${blockedPath}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('terminal_start & terminal_write auto-allow interactive shells in owner Full access and re-gate immediately on mid-run downgrade (TOCTOU)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-full-access-term-'));
  const manager = createTerminalManager();
  try {
    const dataRoot = join(root, 'data');
    const ws = join(dataRoot, 'workspaces', 'bot-1');
    mkdirSync(ws, { recursive: true });

    const store = makeMemoryStore({
      [STORE_TABLES.bots]: {
        'bot-1': { id: 'bot-1', workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
    });
    const execution = makeExecution(makeRun('bot-1'));

    // Owner Full access starts interactive `sh` with 0 approvals
    let startApprovals = 0;
    const started = await manager.start({
      store,
      execution,
      input: { command: 'sh', waitMs: 100 },
      intent: () => {},
      approveShell: async () => {
        startApprovals += 1;
      },
      dataRoot,
    });
    assert.equal(startApprovals, 0);
    const terminalId = String(started.terminalId);

    // Owner Full access writes commands without approval
    await manager.write({
      store,
      execution,
      input: { terminalId, data: 'echo trusted_ok\n' },
      dataRoot,
    });

    // Interactive Owner Full access writes commands directly without stdin blacklists;
    // mid-run downgrade TOCTOU test immediately re-gates and enforces zero-floor stdin guards!
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    });
    for (const blockedStdin of [
      'security find-generic-password -s secret\n',
      'cat ~/antigravity-oauth-token\n',
      `cat "${join(dataRoot, 'tidehand.db')}"\n`,
    ]) {
      await assert.rejects(
        manager.write({
          store,
          execution,
          input: { terminalId, data: blockedStdin },
          dataRoot,
        }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
    }
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: 'echo after_downgrade\n' },
        dataRoot,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_REQUIRED',
    );
  } finally {
    manager.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR adversarial hardening: case-insensitive APFS dataRoot variants, Keychain CLI/quoted/cd evasions, unknown-tool zero-floor, and dangling/circular symlinks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr-hardening-'));
  const manager = createTerminalManager();
  try {
    // Uppercase dataRoot mimicking macOS `~/Library/Application Support/TideHand`
    const dataRoot = join(root, 'TideHand');
    const lowerDataRoot = join(root, 'tidehand');
    const ownWs = join(dataRoot, 'workspaces', 'bot-self');
    const siblingWs = join(dataRoot, 'workspaces', 'bot-other');
    const vaultDir = join(dataRoot, 'vault');
    const fakeHome = join(root, 'home');
    const fakeKeychains = join(fakeHome, 'Library', 'Keychains');
    mkdirSync(ownWs, { recursive: true });
    mkdirSync(siblingWs, { recursive: true });
    mkdirSync(vaultDir, { recursive: true });
    mkdirSync(fakeKeychains, { recursive: true });

    const vaultFile = join(vaultDir, 'secrets.enc');
    const siblingFile = join(siblingWs, 'private.md');
    writeFileSync(vaultFile, 'VAULT_CIPHERTEXT', 'utf8');
    writeFileSync(siblingFile, 'SIBLING_SECRET', 'utf8');

    const store = makeMemoryStore({
      [STORE_TABLES.bots]: {
        'bot-trusted': { id: 'bot-trusted', workspacePath: ownWs, permissionPolicy: 'trusted', allowShell: true },
        'bot-auto': { id: 'bot-auto', workspacePath: ownWs, permissionPolicy: 'workspace_auto', allowShell: true },
      },
    });
    const trustedRun = makeRun('bot-trusted');
    const unattendedTrustedRun = makeRun('bot-trusted', {
      trigger: 'schedule',
      origin: { kind: 'schedule', unattended: true },
    });
    const unattendedTrustedExec = makeExecution(unattendedTrustedRun);
    const autoExec = makeExecution(makeRun('bot-auto'));

    // 1. macOS APFS case-insensitive dataRoot bypass prevention (P0-1) on unattended/confined runs
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const lowerVaultPath = join(lowerDataRoot, 'vault', 'secrets.enc');
      const lowerSiblingPath = join(lowerDataRoot, 'workspaces', 'bot-other', 'private.md');
      assert.equal(isZeroFloorProtectedPath(lowerVaultPath, dataRoot, ownWs), true);
      assert.equal(isSensitivePath(lowerVaultPath, dataRoot, ownWs, [], { trustedOwnerBypass: true }), true);
      assert.equal(
        await isProtectedExternalPath(lowerVaultPath, dataRoot, ownWs, [], undefined, { trustedOwnerBypass: true }),
        true,
      );
      assert.equal(shellReferencesHostStateDir(`cat "${lowerVaultPath}"`, dataRoot, ownWs, ownWs), true);
      assert.equal(shellReferencesHostStateDir(`cat "${lowerSiblingPath}"`, dataRoot, ownWs, ownWs), true);

      await assert.rejects(
        prepareShellExecution({
          store,
          execution: unattendedTrustedExec,
          toolName: 'run_shell',
          command: `cat "${lowerVaultPath}"`,
          dataRoot,
        }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );

      const unattendedTrustedProfile = {
        ...resolveExecutionProfile({
          run: unattendedTrustedRun,
          prepared: {
            sessionMode: 'new_owned',
            messages: [],
            contextFingerprint: 'fp',
            metadata: { workspacePath: ownWs, permissionPolicy: 'trusted', allowShell: true },
          },
          nonOwner: false,
        }),
        dataRoot,
      };
      assert.equal(
        evaluateNativeToolDecision({
          profile: unattendedTrustedProfile,
          toolName: 'Read',
          isWrite: false,
          isShell: false,
          input: { file_path: lowerVaultPath },
          dataRoot,
        }).action,
        'deny',
      );

      const acpGate = createAcpPermissionGate({
        sessionId: 'acp-case-1',
        cwd: ownWs,
        signal: new AbortController().signal,
        executionProfile: unattendedTrustedProfile,
        allowedNativeTools: [/^read$/i],
        holdIdle: () => () => {},
        ask: async () => ({ decision: 'deny' }),
      });
      const acpRes = (await acpGate.handleRequest('session/request_permission', {
        sessionId: 'acp-case-1',
        toolCall: {
          toolCallId: 'tc-case',
          name: 'read',
          kind: 'read',
          title: 'Read',
          rawInput: { path: lowerVaultPath },
        },
        options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow' }],
      })) as { outcome: { outcome: string } };
      assert.equal(acpRes.outcome.outcome, 'cancelled');
    }

    // 2. Unclassified native CLI tool MUST still enforce zero-floor protections on unattended trusted & read-only Flow guards (P0-2)
    const trustedProfile = {
      ...resolveExecutionProfile({
        run: trustedRun,
        prepared: {
          sessionMode: 'new_owned',
          messages: [],
          contextFingerprint: 'fp',
          metadata: { workspacePath: ownWs, permissionPolicy: 'trusted', allowShell: true },
        },
        nonOwner: false,
      }),
      dataRoot,
    };
    const unattendedProfile = {
      ...trustedProfile,
      mode: 'native_confined_workspace' as const,
      failClosedOnApproval: true,
    };
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'FutureTool',
        isWrite: false,
        isShell: false,
        isUnknownTool: true,
        input: { file_path: join(dataRoot, 'tidehand.db') },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'FutureTool',
        isWrite: false,
        isShell: false,
        isUnknownTool: true,
        input: { file_path: join(fakeKeychains, 'login.keychain-db') },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'FutureTool',
        isWrite: false,
        isShell: false,
        isUnknownTool: true,
        input: { command: 'security -q find-generic-password -w -s MySecret' },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: { ...trustedProfile, allowNativeFileWrites: false },
        toolName: 'FutureTool',
        isWrite: false,
        isShell: false,
        isUnknownTool: true,
        input: { file_path: join(ownWs, 'out.txt') },
        dataRoot,
      }).action,
      'deny',
    );

    // 3. Lexical Keychain shell guard catches all 8 adversarial CLI / quoting / cd evasion variants (P0-3)
    const keychainEvasions = [
      'security -q find-generic-password -w -s MySecret',
      'security -v dump-keychain',
      'echo find-generic-password -w -s MySecret | security -i',
      '"/usr/bin/security" find-generic-password -w -s MySecret',
      'cat ~/Library/"Keychains"/login.keychain-db',
      `cd "${join(fakeHome, 'Library')}" && cat Keychains/login.keychain-db`,
      'security find-key -a',
      'security find-certificate -p',
      'security find-identity -v',
      'env security list-keychains',
    ];
    for (const evasion of keychainEvasions) {
      assert.equal(shellReferencesKeychain(evasion, ownWs), true, `shellReferencesKeychain must block: ${evasion}`);
    }

    // Multi-write stateful terminal `cd ~/Library` followed by `cat Keychains/login.keychain-db` is caught on non-interactive/downgraded runs
    const started = await manager.start({
      store,
      execution: unattendedTrustedExec,
      input: { command: 'sh', waitMs: 100 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot,
    });
    const termId = String(started.terminalId);
    await manager.write({
      store,
      execution: unattendedTrustedExec,
      input: { terminalId: termId, data: `cd "${join(fakeHome, 'Library')}"\n` },
      dataRoot,
    });
    await assert.rejects(
      manager.write({
        store,
        execution: unattendedTrustedExec,
        input: { terminalId: termId, data: 'cat Keychains/login.keychain-db\n' },
        dataRoot,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 4. Dangling & circular symlinks inside workspace are hard-denied under workspace_auto and unattended trusted (P1-2 & P1-5)
    const danglingToVault = join(ownWs, 'dangling-vault.txt');
    const danglingToKeychain = join(ownWs, 'dangling-kc.txt');
    const loopA = join(ownWs, 'loop-a.txt');
    const loopB = join(ownWs, 'loop-b.txt');
    symlinkSync(join(vaultDir, 'not-yet-created.enc'), danglingToVault);
    symlinkSync(join(fakeKeychains, 'not-yet-created.keychain-db'), danglingToKeychain);
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);

    assert.equal(isZeroFloorProtectedPath(loopA, dataRoot, ownWs), true);
    for (const targetName of ['dangling-vault.txt', 'dangling-kc.txt', 'loop-a.txt']) {
      for (const execCase of [autoExec, unattendedTrustedExec]) {
        await assert.rejects(
          executeWorkspaceWrite(
            store,
            execCase,
            'write_file',
            { path: targetName, content: 'pwn' },
            () => {},
            async () => {},
            undefined,
            undefined,
            dataRoot,
          ),
          (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
          `write_file must block ${targetName}`,
        );
      }
    }
  } finally {
    manager.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
