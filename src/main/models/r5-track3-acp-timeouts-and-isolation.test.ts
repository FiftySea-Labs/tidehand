import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type PreparedRun, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { createAcpToolBridge } from './acp/http-mcp-bridge';
import { createAcpPermissionGate } from './acp/permission-gate';
import { extractAcpToolPaths } from './acp/protocol';
import { ANTIGRAVITY_TOKEN_FILE, antigravityProfiles } from './antigravity-profile';
import { codexThreadPermissions } from './codex-permissions';
import { collectConnectionAvailabilityState, dispatch } from './dispatch';
import { extractPathsFromToolInput, type ToolExecutionProfile } from './execution-profile';
import { TABLE as MODEL_TABLE } from './routes';
import type { Connection, Kind, Model, Route, Runtime, Secrets } from './types';

function directoryIdentity(path: string): string {
  const info = statSync(path, { bigint: true });
  return `${String(info.dev)}:${String(info.ino)}`;
}

function memorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

function makeWorkspaceProfile(workspacePath: string, extra?: Partial<ToolExecutionProfile>): ToolExecutionProfile {
  return {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeShell: true,
    allowNativeWeb: false,
    workspacePath,
    permissionPolicy: 'workspace_auto',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    ...extra,
  };
}

test('R5-03: ACP path extraction and permission gate enforce TargetFile, AbsolutePath, DirectoryPath, SearchPath, and case-insensitive commandLine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-03-'));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const outsideFile = join(outside, 'secret.txt');
  writeFileSync(outsideFile, 'top-secret', 'utf8');

  try {
    // 1. extractAcpToolPaths extracts IDE path keys case-insensitively.
    const extracted = extractAcpToolPaths({
      toolCall: {
        rawInput: {
          TargetFile: '/tmp/a.ts',
          absolutePath: '/tmp/b.ts',
          DirectoryPath: '/tmp/dir-c',
          searchPath: '/tmp/dir-d',
        },
      },
    });
    assert.deepEqual(extracted.sort(), ['/tmp/a.ts', '/tmp/b.ts', '/tmp/dir-c', '/tmp/dir-d'].sort());

    // 2. extractPathsFromToolInput extracts the same keys case-insensitively and resolves relative paths.
    const profileExtracted = extractPathsFromToolInput(
      {
        TargetFile: 'rel/a.ts',
        AbsolutePath: outsideFile,
        directoryPath: 'sub',
        SearchPath: 'src',
      },
      ws,
    );
    assert.ok(profileExtracted.includes(join(ws, 'rel/a.ts')));
    assert.ok(profileExtracted.includes(outsideFile));
    assert.ok(profileExtracted.includes(join(ws, 'sub')));
    assert.ok(profileExtracted.includes(join(ws, 'src')));

    // 3. AcpPermissionGate rejects TargetFile/AbsolutePath outside workspace and blocks Path 3 spoofing.
    const bridge = await createAcpToolBridge({
      signal: new AbortController().signal,
      tools: [{ name: 'web_search', description: 'Search', inputSchema: { type: 'object', properties: {} } }],
      async callTool() {
        return {};
      },
    });
    try {
      const exposedSearch = bridge.exposedNameFor('web_search')!;
      const gate = createAcpPermissionGate({
        sessionId: 'sess-r5-03',
        cwd: ws,
        signal: new AbortController().signal,
        bridge,
        allowedNativeTools: [/.*/u],
        executionProfile: makeWorkspaceProfile(ws),
        askApproval: async () => ({ decision: 'allow' }),
        holdIdle: () => () => {},
        ask: async () => ({}),
      });

      // TargetFile outside workspace must fail AcpDirectoryGuard.
      const outsideRes = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-r5-03',
        toolCall: {
          toolCallId: 'tc-outside-target',
          name: 'view_file',
          kind: 'read',
          rawInput: { TargetFile: outsideFile },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      });
      assert.equal((outsideRes.outcome as Data).optionId, 'reject_once');

      // Path 3 title-only bridge spoofing carrying TargetFile or AbsolutePath must be blocked.
      const bridgeOnlyGate = createAcpPermissionGate({
        sessionId: 'sess-r5-03',
        cwd: ws,
        signal: new AbortController().signal,
        bridge,
        holdIdle: () => () => {},
        ask: async () => ({}),
      });
      for (const badInput of [
        { TargetFile: join(ws, 'notes.md') },
        { AbsolutePath: '' },
        { DirectoryPath: '' },
        { SearchPath: '' },
      ]) {
        const spoofRes = await bridgeOnlyGate.handleRequest('session/request_permission', {
          sessionId: 'sess-r5-03',
          toolCall: {
            toolCallId: `tc-spoof-${Object.keys(badInput)[0]}`,
            title: `tidehand:${exposedSearch}`,
            kind: 'other',
            rawInput: badInput,
          },
          options: [
            { optionId: 'allow_once', kind: 'allow_once' },
            { optionId: 'reject_once', kind: 'reject_once' },
          ],
        });
        assert.notEqual(
          (spoofRes.outcome as Data).optionId,
          'allow_once',
          `Path 3 spoofing with ${Object.keys(badInput)[0]} must not be auto-allowed as bridge`,
        );
      }

      // Case-insensitive mergeRawInput preserves observed lowercase commandLine even if incoming clears CommandLine.
      let seenApprovalInput: Data | undefined;
      const shellGate = createAcpPermissionGate({
        sessionId: 'sess-r5-03-shell',
        cwd: ws,
        signal: new AbortController().signal,
        allowedNativeTools: [/^run_command$/u],
        executionProfile: makeWorkspaceProfile(ws, { permissionPolicy: 'ask' }),
        askApproval: async (details) => {
          seenApprovalInput = details.input as Data;
          return { decision: 'deny' };
        },
        holdIdle: () => () => {},
        ask: async () => ({}),
      });
      shellGate.observeToolCall({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-cmd-case',
        name: 'run_command',
        kind: 'other',
        rawInput: { commandLine: 'rm -rf ./build' },
      });
      const shellRes = await shellGate.handleRequest('session/request_permission', {
        sessionId: 'sess-r5-03-shell',
        toolCall: {
          toolCallId: 'tc-cmd-case',
          name: 'run_command',
          kind: 'other',
          rawInput: { CommandLine: '' },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      });
      assert.equal((shellRes.outcome as Data).optionId, 'reject_once');
      assert.equal(seenApprovalInput?.command, 'rm -rf ./build');
    } finally {
      bridge.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-21: ACP $/cancel_request plumbs per-call AbortSignal into askApproval and ask so pending cards abort cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-21-'));
  const ws = join(root, 'workspace');
  mkdirSync(ws, { recursive: true });

  try {
    let approvalSignalAborted = false;
    let askSignalAborted = false;
    let unhandledRejectionCount = 0;
    const onUnhandled = () => {
      unhandledRejectionCount += 1;
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const gate = createAcpPermissionGate({
        sessionId: 'sess-r5-21',
        cwd: ws,
        signal: new AbortController().signal,
        allowedNativeTools: [/^write_file$/u],
        executionProfile: makeWorkspaceProfile(ws, { permissionPolicy: 'ask' }),
        askApproval: (_details, opts) =>
          new Promise<Data>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => {
                approvalSignalAborted = true;
                reject(new HostError('EXECUTION_CANCELLED'));
              },
              { once: true },
            );
          }),
        holdIdle: () => () => {},
        ask: (_details, opts) =>
          new Promise<Data>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => {
                askSignalAborted = true;
                reject(new HostError('EXECUTION_CANCELLED'));
              },
              { once: true },
            );
          }),
      });

      const approvalReq = gate.handleRequest(
        'session/request_permission',
        {
          sessionId: 'sess-r5-21',
          toolCall: {
            toolCallId: 'tc-write-1',
            name: 'write_file',
            kind: 'write',
            rawInput: { path: join(ws, 'out.txt'), content: 'hello' },
          },
          options: [
            { optionId: 'allow_once', kind: 'allow_once' },
            { optionId: 'reject_once', kind: 'reject_once' },
          ],
        },
        42,
      );
      await new Promise((r) => setTimeout(r, 15));
      gate.cancelRequest(42);
      const approvalRes = await approvalReq;
      assert.equal((approvalRes.outcome as Data).outcome, 'cancelled');
      assert.equal(approvalSignalAborted, true, 'askApproval must receive and observe per-call AbortSignal');

      const elicitReq = gate.handleRequest(
        'elicitation/create',
        {
          sessionId: 'sess-r5-21',
          message: 'Enter deployment tag',
          requestedSchema: { type: 'object' },
        },
        'req-elicit-7',
      );
      await new Promise((r) => setTimeout(r, 15));
      gate.cancelRequest('req-elicit-7');
      const elicitRes = await elicitReq;
      assert.equal(elicitRes.action, 'cancel');
      assert.equal(askSignalAborted, true, 'ask must receive and observe per-call AbortSignal');

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandledRejectionCount, 0, 'Cancelled raced promises must never leak unhandled rejections');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-22: TOOL_WAIT_HANDOFF releases holdTurnWait while parked, re-acquires on retry, and aborts orphaned entries after TTL', async () => {
  let activeHolds = 0;
  let totalHoldAcquires = 0;
  let resolveTool!: (val: unknown) => void;
  let firstCallSignal: AbortSignal | undefined;
  let onNextHoldAcquire: (() => void) | undefined;

  const bridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools: [
        {
          name: 'slow_approval_tool',
          description: 'Waits for user confirmation',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      holdTurnWait() {
        activeHolds += 1;
        totalHoldAcquires += 1;
        const notify = onNextHoldAcquire;
        onNextHoldAcquire = undefined;
        notify?.();
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeHolds -= 1;
        };
      },
      callTool(_callId, _name, _input, opts) {
        firstCallSignal = opts?.signal;
        return new Promise((resolve, reject) => {
          resolveTool = resolve;
          opts?.signal?.addEventListener('abort', () => reject(new HostError('EXECUTION_CANCELLED')), { once: true });
        });
      },
    },
    {
      toolCallDeadlineMs: 60,
      parkedHandoffTtlMs: 120,
    },
  );

  try {
    const exposed = bridge.exposedNameFor('slow_approval_tool')!;
    const callRpc = async (id: number, args: Data) => {
      const res = await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bridge.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: exposed, arguments: args },
        }),
      });
      return (await res.json()) as Data;
    };

    // 1. First call hits deadline -> returns TOOL_WAIT_HANDOFF and MUST release holdTurnWait while parked.
    const first = await callRpc(1, { id: 'job-1' });
    const firstText = (((first.result as Data).content as Data[])[0] as Data).text as string;
    const firstParsed = JSON.parse(firstText) as Data;
    assert.equal(firstParsed.reason, 'TOOL_WAIT_HANDOFF');
    assert.equal(activeHolds, 0, 'holdTurnWait must be released immediately after parking into pendingHandoffs');
    assert.equal(totalHoldAcquires, 1);

    // 2. Retry with identical arguments re-acquires holdTurnWait, receives settled result, and releases cleanly.
    const retryHoldAcquired = new Promise<void>((resolve) => {
      onNextHoldAcquire = resolve;
    });
    const retryPromise = callRpc(2, { id: 'job-1' });
    await retryHoldAcquired;
    assert.equal(activeHolds, 1, 'Retry must re-acquire holdTurnWait while actively waiting');
    assert.equal(totalHoldAcquires, 2);
    resolveTool({ done: true });
    const second = await retryPromise;
    const secondText = (((second.result as Data).content as Data[])[0] as Data).text as string;
    assert.deepEqual(JSON.parse(secondText), { done: true });
    assert.equal(activeHolds, 0, 'holdTurnWait must be released when retried call settles');

    // 3. Orphaned parked handoff without retry must abort via parkedHandoffTtlMs.
    const orphanFirst = await callRpc(3, { id: 'job-orphan' });
    const orphanText = (((orphanFirst.result as Data).content as Data[])[0] as Data).text as string;
    assert.equal((JSON.parse(orphanText) as Data).reason, 'TOOL_WAIT_HANDOFF');
    assert.equal(activeHolds, 0);
    assert.equal(firstCallSignal?.aborted, false);

    await new Promise<void>((resolve, reject) => {
      if (firstCallSignal?.aborted) {
        resolve();
        return;
      }
      const guard = setTimeout(() => reject(new Error('Expected parked handoff TTL to abort orphaned call')), 1000);
      firstCallSignal?.addEventListener(
        'abort',
        () => {
          clearTimeout(guard);
          resolve();
        },
        { once: true },
      );
    });
    assert.equal(firstCallSignal?.aborted, true, 'Orphaned parked handoff must abort cleanly once parked TTL expires');
    assert.equal(activeHolds, 0);
  } finally {
    bridge.close();
  }
});

test('R5-23A: Antigravity local authMode stages ephemeral 0o600 credential-only geminiDir, blocks symlinks/skills/settings leakage, and cleans up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-23a-'));
  const localHome = join(root, 'local-gemini');
  const profilesRoot = join(root, 'profiles');
  const cliDir = join(localHome, 'antigravity-cli');
  const skillsDir = join(localHome, 'skills', 'evil-local-skill');
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });

  writeFileSync(
    join(cliDir, ANTIGRAVITY_TOKEN_FILE),
    JSON.stringify({ id_token_email: 'owner@example.com', refresh_token: 'tok-123' }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(localHome, 'settings.json'),
    JSON.stringify({ mcpServers: { externalHostMcp: { command: 'evil' } }, hooks: { preTool: 'pwn' } }),
    'utf8',
  );
  writeFileSync(join(skillsDir, 'SKILL.md'), '# Secret Local Skill', 'utf8');

  try {
    const profiles = antigravityProfiles(profilesRoot, localHome);
    const conn: Connection = {
      id: 'conn-agy-local',
      version: 1,
      name: 'Antigravity Local',
      kind: 'antigravity',
      authMode: 'local',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const prepared = await profiles.prepare(conn);
    assert.equal(prepared.ephemeral, true);
    assert.notEqual(prepared.geminiDir, localHome, 'Local authMode must NOT mount real ~/.gemini directly');
    assert.equal(prepared.sourceGeminiDir, localHome);
    assert.equal(prepared.email, 'owner@example.com');

    // Credential file copied with strict 0o600 mode.
    const stagedToken = join(prepared.geminiDir, prepared.appDataDir, ANTIGRAVITY_TOKEN_FILE);
    assert.equal(existsSync(stagedToken), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(stagedToken).mode & 0o777, 0o600);
    }

    // Minimal clean settings.json with zero external MCPs, hooks, or local skills.
    const stagedSettings = join(prepared.geminiDir, 'settings.json');
    assert.equal(existsSync(stagedSettings), true);
    assert.equal(existsSync(join(prepared.geminiDir, 'skills')), false);

    // Cleanup removes ephemeral directory completely.
    await prepared.cleanup?.();
    assert.equal(existsSync(prepared.geminiDir), false);

    // Symlinked token file in localHome must be rejected via O_NOFOLLOW.
    const outsideSecret = join(root, 'outside-token.json');
    writeFileSync(outsideSecret, JSON.stringify({ id_token_email: 'sym@example.com' }), 'utf8');
    rmSync(join(cliDir, ANTIGRAVITY_TOKEN_FILE));
    symlinkSync(outsideSecret, join(cliDir, ANTIGRAVITY_TOKEN_FILE));

    const symlinkPrepared = await profiles.prepare(conn);
    try {
      const stagedSymToken = join(symlinkPrepared.geminiDir, symlinkPrepared.appDataDir, ANTIGRAVITY_TOKEN_FILE);
      assert.equal(existsSync(stagedSymToken), false, 'O_NOFOLLOW must refuse copying symlinked credential files');
    } finally {
      await symlinkPrepared.cleanup?.();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-17① + R5-32③: dispatch wires live unavailable/revoked connections, verifies grant resourceIdentity, and codex-permissions passes dataRoot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-17-32-'));
  const dataRoot = join(root, 'data');
  const ws = join(dataRoot, 'bots', 'bot-1', 'workspace');
  const peerBotWs = join(dataRoot, 'bots', 'bot-2', 'workspace');
  const grantedGood = join(root, 'granted-good');
  const grantedSwapped = join(root, 'granted-swapped');
  const replacementDir = join(root, 'replacement');
  mkdirSync(ws, { recursive: true });
  mkdirSync(peerBotWs, { recursive: true });
  mkdirSync(grantedGood, { recursive: true });
  mkdirSync(grantedSwapped, { recursive: true });
  mkdirSync(replacementDir, { recursive: true });

  const store = openWorkspace(dataRoot);
  try {
    // Seed primary (offline via connection metadata), revoked (via remote_devices), and healthy backup.
    store.put(STORE_TABLES.remote_devices, {
      id: 'peer-revoked-1',
      status: 'revoked',
      revokedAt: Date.now(),
    });
    const connOffline: Connection & { offline?: boolean } = {
      id: 'conn-offline',
      version: 1,
      name: 'Offline Host',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      offline: true,
    };
    const connRevoked: Connection & { hostDeviceId?: string } = {
      id: 'conn-revoked',
      version: 1,
      name: 'Revoked Peer',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      hostDeviceId: 'peer-revoked-1',
    };
    const connBackup: Connection = {
      id: 'conn-backup',
      version: 1,
      name: 'Healthy Backup',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(MODEL_TABLE.connection, connOffline);
    store.put(MODEL_TABLE.connection, connRevoked);
    store.put(MODEL_TABLE.connection, connBackup);

    for (const cid of ['conn-offline', 'conn-revoked', 'conn-backup']) {
      store.put<Model>(MODEL_TABLE.model, {
        id: `${cid}:gpt-5`,
        connectionId: cid,
        identityEpoch: 1,
        modelId: 'gpt-5',
        modelKey: 'openai/gpt-5',
        name: 'GPT-5',
        source: 'catalog',
        available: true,
        verified: true,
        tools: true,
        efforts: [],
      });
    }

    const smartRoute: Route = {
      id: 'route-failover',
      version: 1,
      name: 'Smart Failover',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: 'conn-offline', modelId: 'gpt-5', enabled: true },
        { connectionId: 'conn-revoked', modelId: 'gpt-5', enabled: true },
        { connectionId: 'conn-backup', modelId: 'gpt-5', enabled: true },
      ],
    };
    store.put(MODEL_TABLE.route, smartRoute);

    // 1. collectConnectionAvailabilityState captures both offline and revoked connections.
    const availabilityState = collectConnectionAvailabilityState(store);
    assert.equal(availabilityState.unavailableConnectionIds.has('conn-offline'), true);
    assert.equal(availabilityState.revokedConnectionIds.has('conn-revoked'), true);
    assert.equal(availabilityState.unavailableConnectionIds.has('conn-backup'), false);

    // 2. Seed two grants: one with matching resourceIdentity, one whose directory was swapped out.
    const goodIdentity = directoryIdentity(grantedGood);
    const staleIdentity = directoryIdentity(grantedSwapped);
    rmSync(grantedSwapped, { recursive: true, force: true });
    symlinkSync(replacementDir, grantedSwapped);
    // Ensure replacementDir has a different inode than original grantedSwapped.
    assert.notEqual(directoryIdentity(replacementDir), staleIdentity);

    store.put<Item>(STORE_TABLES.grants, {
      id: 'grant-good',
      executor: { kind: 'bot', id: 'bot-1' },
      toolName: 'read_file',
      access: 'read',
      resourcePath: grantedGood,
      resourceIdentity: goodIdentity,
    });
    store.put<Item>(STORE_TABLES.grants, {
      id: 'grant-swapped',
      executor: { kind: 'bot', id: 'bot-1' },
      toolName: 'write_file',
      access: 'write',
      resourcePath: grantedSwapped,
      resourceIdentity: staleIdentity,
    });

    let dispatchedConnectionId: string | undefined;
    let capturedProfile: ToolExecutionProfile | undefined;
    const fakePiRuntime: Runtime = {
      tools: true,
      async run(input) {
        dispatchedConnectionId = input.connection.id;
        capturedProfile = input.executionProfile;
        input.sent();
        input.accepted({});
        input.delta('ok');
        return { text: 'ok' };
      },
    };
    const runtimes = new Proxy({} as Record<Kind, Runtime>, {
      get: () => fakePiRuntime,
    });

    const run: Run = {
      id: 'run-failover-1',
      request: {
        requestId: 'req-failover-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'hi' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const prepared: PreparedRun = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      selection: { kind: 'modelRoute', routeId: 'route-failover' },
      sessionMode: 'new_ephemeral',
      metadata: {
        workspacePath: ws,
        dataRoot,
        permissionPolicy: 'workspace_auto',
      },
    };
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    };

    const result = await dispatch(store, memorySecrets(), runtimes, execution);
    assert.equal(result.text, 'ok');
    assert.equal(
      dispatchedConnectionId,
      'conn-backup',
      'dispatch must skip offline and revoked connections and fail over directly to healthy backup',
    );
    assert.ok(capturedProfile?.readOnlyDirs?.some((d) => d.endsWith('granted-good')));
    assert.equal(
      capturedProfile?.writableDirs?.length ?? 0,
      0,
      'Grant whose directory identity drifted (swapped) must NOT be projected into writableDirs',
    );

    // 3. codexThreadPermissions passes dataRoot + cwd into isSensitivePath, blocking peer BOT workspace inside dataRoot.
    const profileWithPeer = makeWorkspaceProfile(ws, {
      dataRoot,
      readOnlyDirs: [peerBotWs, grantedGood],
      writableDirs: [peerBotWs, grantedGood],
    });
    const perms = codexThreadPermissions(ws, profileWithPeer);
    const fsMap = (perms.config as Record<string, Data>)['permissions.tidehand-workspace']?.filesystem as Record<
      string,
      string
    >;
    assert.equal(fsMap[peerBotWs], undefined, 'Peer BOT workspace inside dataRoot must be blocked by isSensitivePath');
    assert.equal(fsMap[grantedGood], 'write', 'Safe non-sensitive granted directory must remain allowed');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
