import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { HostError, type Execution, type Run } from '../src/shared/host';
import { openWorkspace } from '../src/main/storage/sqlite';
import { createRuntime } from '../src/main/runtime/runs';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../src/main/remote/acl';
import { createRemoteGateway } from '../src/main/remote/gateway';
import { buildMacosSeatbeltProfile, canUseMacosSandbox } from '../src/main/domains/process-sandbox';
import { queryPrincipalUsage, localDayKey } from '../src/main/usage/ledger';
import { parseTideHandDeepLink } from '../src/main/desktop/deep-link';
import { normalizeDesktopNavigationTarget } from '../src/renderer/app/navigation';
import { guardedFetch } from '../src/main/domains/net-guard';
import { executeOfficeDocsTool } from '../src/main/domains/office-docs-tools';
import { executeEngineeringTool, expandHomePath } from '../src/main/domains/engineering-tools';
import { createVault } from '../src/main/domains/vault';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('P0-1: detached async child runs survive parent exit and cancellation while non-detached children still cancel', async () => {
  const dir = makeTempDir('tidehand-p01-detach-');
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    let releaseParent!: () => void;
    const parentGate = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    let childStarted = false;
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });

    runtime.configure(
      {
        prepare: async (run) => ({
          executor: run.request.executor,
          prompt: String(run.request.input?.text ?? 'hi'),
          resourceKeys: [],
        }),
        settle: () => {},
        handlers: {},
      } as unknown as Parameters<typeof runtime.configure>[0],
      {
        execute: async (exec: Execution) => {
          const id = exec.run.request.requestId;
          if (id === 'parent-1') {
            await parentGate;
            return { text: 'parent done' };
          }
          if (id === 'async-child-1') {
            childStarted = true;
            await childGate;
            return { text: 'child done' };
          }
          return { text: 'ok' };
        },
      } as unknown as Parameters<typeof runtime.configure>[1],
    );

    runtime.resume();
    // Start parent first, then pause so child runs remain queued until parent exits.
    const parent = runtime.runs.start({
      requestId: 'parent-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { sessionId: 'sess-a' },
      input: { text: 'dispatch async' },
    });

    // Pause runtime so newly queued child stays queued until parent finishes.
    await new Promise((r) => setTimeout(r, 20));
    runtime.pause();

    const detachedChild = runtime.runs.start({
      requestId: 'async-child-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-b' },
      target: { sessionId: 'sess-b' },
      input: { text: 'background work' },
      parentRunId: parent.id,
      detachFromParent: true,
      origin: { asyncTask: true },
    });
    const attachedChild = runtime.runs.start({
      requestId: 'sync-child-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-c' },
      target: { sessionId: 'sess-c' },
      input: { text: 'attached work' },
      parentRunId: parent.id,
    });

    // Finish parent while both children are still queued.
    releaseParent();
    const settledParent = await runtime.runs.wait(parent.id);
    assert.equal(settledParent.status, 'succeeded');

    // Resume pump: attached child must be cancelled because parent exited; detached child must run!
    runtime.resume();
    await new Promise((r) => setTimeout(r, 40));
    const settledAttached = await runtime.runs.wait(attachedChild.id);
    assert.equal(settledAttached.status, 'cancelled');
    assert.equal(childStarted, true);

    releaseChild();
    const settledDetached = await runtime.runs.wait(detachedChild.id);
    assert.equal(settledDetached.status, 'succeeded');
    assert.equal(settledDetached.text, 'child done');

    await runtime.shutdown();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2: M18 ACL validates runs.steerCapability by botId, runs.steerActive by session, and blocks decoy runId on runs.reorderQueued', () => {
  const dir = makeTempDir('tidehand-p02-acl-');
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    store.put('bots', { id: 'bot-shared', name: 'Shared', role: 'Helper', version: 1, updatedAt: Date.now() });
    store.put('bots', { id: 'bot-private', name: 'Private', role: 'Owner Only', version: 1, updatedAt: Date.now() });

    const member = aclStore.savePrincipal({
      id: 'member-alice',
      displayName: 'Alice',
      preset: 'family',
      bots: {
        grants: { 'bot-shared': 'chat_shared' },
        canCreateDedicatedBot: false,
        maxDedicatedBots: 0,
      },
    });

    // Member's writable shared session + owner's private session on the same shared BOT.
    store.put('bot_sessions', {
      id: 'sess-shared',
      botId: 'bot-shared',
      ownerPrincipalId: 'member-alice',
      visibility: 'shared',
    });
    store.put('bot_sessions', {
      id: 'sess-owner-private',
      botId: 'bot-shared',
      ownerPrincipalId: 'owner',
      visibility: 'private',
    });

    const decoyRun: Run = {
      id: 'run-decoy',
      status: 'queued',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-decoy',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { sessionId: 'sess-shared' },
        origin: { principalId: 'member-alice' },
      },
    };
    const victimRun: Run = {
      id: 'run-victim',
      status: 'queued',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-victim',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { sessionId: 'sess-owner-private' },
        origin: { principalId: 'owner' },
      },
    };
    store.put('runs', decoyRun);
    store.put('runs', victimRun);

    // 1. runs.steerCapability uses botId (not runId)
    assert.equal(enforcer.authorizeRpc(member, 'runs.steerCapability', { botId: 'bot-shared' }).allowed, true);
    assert.equal(enforcer.authorizeRpc(member, 'runs.steerCapability', { botId: 'bot-private' }).allowed, false);

    // 2. runs.steerActive uses botId + sessionId (never requires runId)
    assert.equal(
      enforcer.authorizeRpc(member, 'runs.steerActive', {
        botId: 'bot-shared',
        sessionId: 'sess-shared',
        text: 'steer please',
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(member, 'runs.steerActive', {
        botId: 'bot-shared',
        sessionId: 'sess-owner-private',
        text: 'cannot steer owner private session',
      }).allowed,
      false,
    );

    // 3. runs.reorderQueued MUST reject decoy runId targeting victim session or victim runIds
    const decoyAttack = enforcer.authorizeRpc(member, 'runs.reorderQueued', {
      runId: 'run-decoy',
      botId: 'bot-shared',
      sessionId: 'sess-owner-private',
      runIds: ['run-victim'],
    });
    assert.equal(decoyAttack.allowed, false);

    const crossSessionRunIds = enforcer.authorizeRpc(member, 'runs.reorderQueued', {
      botId: 'bot-shared',
      sessionId: 'sess-shared',
      runIds: ['run-decoy', 'run-victim'],
    });
    assert.equal(crossSessionRunIds.allowed, false);

    // Legitimate reorder of member's own queued run in shared session succeeds.
    const legit = enforcer.authorizeRpc(member, 'runs.reorderQueued', {
      botId: 'bot-shared',
      sessionId: 'sess-shared',
      runIds: ['run-decoy'],
    });
    assert.equal(legit.allowed, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3: macOS Seatbelt denies host dataRoot and sibling BOT workspaces even when using default <dataRoot>/bots/<botId>', () => {
  const base = makeTempDir('tidehand-p03-seatbelt-');
  try {
    const dataRoot = join(base, 'data');
    const siblingPrefixDir = join(base, 'data-sibling');
    const botA = join(dataRoot, 'bots', 'bot-a');
    const botB = join(dataRoot, 'bots', 'bot-b');
    mkdirSync(botA, { recursive: true });
    mkdirSync(botB, { recursive: true });
    mkdirSync(siblingPrefixDir, { recursive: true });
    writeFileSync(join(dataRoot, 'workspace.db'), 'HOST_DB_SECRET');
    writeFileSync(join(botA, 'hello.txt'), 'BOT_A_OK');
    writeFileSync(join(botB, 'secret.txt'), 'BOT_B_SECRET');

    // Profile for sibling prefix directory must still deny dataRoot (no raw .startsWith() false positive).
    const siblingProfile = buildMacosSeatbeltProfile({ workspacePath: siblingPrefixDir, dataRoot });
    assert.match(siblingProfile, /\(deny file-read\*[^)]*workspace|\(deny file-read\*/);
    assert.ok(siblingProfile.includes(JSON.stringify(dataRoot)));

    // Profile for default BOT workspace inside dataRoot must deny dataRoot AND carve out botA only.
    const defaultWsProfile = buildMacosSeatbeltProfile({ workspacePath: botA, dataRoot, allowNetwork: false });
    assert.ok(defaultWsProfile.includes(`(deny file-read*`));
    assert.ok(defaultWsProfile.includes(`(allow file-read*`));

    if (canUseMacosSandbox()) {
      // 1. Reading own workspace file and running pwd/ls inside botA succeeds.
      const okOut = execFileSync(
        '/usr/bin/sandbox-exec',
        ['-p', defaultWsProfile, '/bin/sh', '-c', 'cat hello.txt && ls >/dev/null'],
        { cwd: botA, encoding: 'utf8' },
      );
      assert.equal(okOut.trim(), 'BOT_A_OK');

      // 2. Reading host SQLite DB in dataRoot MUST fail.
      assert.throws(() => {
        execFileSync(
          '/usr/bin/sandbox-exec',
          ['-p', defaultWsProfile, '/bin/sh', '-c', `cat ${JSON.stringify(join(dataRoot, 'workspace.db'))}`],
          { cwd: botA, stdio: 'pipe' },
        );
      });

      // 3. Reading sibling BOT workspace MUST fail.
      assert.throws(() => {
        execFileSync(
          '/usr/bin/sandbox-exec',
          ['-p', defaultWsProfile, '/bin/sh', '-c', `cat ${JSON.stringify(join(botB, 'secret.txt'))}`],
          { cwd: botA, stdio: 'pipe' },
        );
      });

      // 4. Listing dataRoot directory MUST fail.
      assert.throws(() => {
        execFileSync(
          '/usr/bin/sandbox-exec',
          ['-p', defaultWsProfile, '/bin/sh', '-c', `ls ${JSON.stringify(dataRoot)}`],
          { cwd: botA, stdio: 'pipe' },
        );
      });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('P1-1: Principal monthly USD hard cap excludes subscription_value and only sums actual_estimate', () => {
  const dir = makeTempDir('tidehand-p11-costkind-');
  const store = openWorkspace(dir);
  try {
    const today = localDayKey();
    const now = Date.now();
    const insert = store.db!.prepare(
      `INSERT INTO usage_ledger (
        run_id, device_id, principal_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        trigger_kind, status, total_tokens, cost_kind, cost_usd, cost_currency, pricing_source
      ) VALUES (?, 'dev-1', 'member-bob', ?, ?, 'bot', 'b1', 'Bot 1', 'bot_message', 'succeeded', 1000, ?, ?, 'USD', 'catalog')`,
    );
    insert.run('run-sub', now, today, 'subscription_value', 99.5);
    insert.run('run-api', now, today, 'actual_estimate', 2.25);

    const snap = queryPrincipalUsage(store.db!, 'member-bob', today, today.slice(0, 7));
    assert.equal(snap.dailyTokens, 2000);
    assert.equal(snap.monthlyUsd, 2.25);

    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    store.put('bots', { id: 'b1', name: 'Bot 1', role: 'Helper', version: 1, updatedAt: now });
    const policy = aclStore.savePrincipal({
      id: 'member-bob',
      displayName: 'Bob',
      preset: 'family',
      bots: { grants: { b1: 'chat_shared' }, canCreateDedicatedBot: false, maxDedicatedBots: 0 },
      quota: { monthlyUsdHardCap: 10 },
    });

    // $2.25 actual_estimate < $10 cap -> allowed despite $99.50 subscription_value.
    assert.equal(enforcer.authorizeRpc(policy, 'conversations.send', { botId: 'b1', text: 'hi' }).allowed, true);

    // Push actual_estimate above cap -> blocked with QUOTA_EXCEEDED.
    insert.run('run-api-2', now, today, 'actual_estimate', 8.5);
    const blocked = enforcer.authorizeRpc(policy, 'conversations.send', { botId: 'b1', text: 'hi' });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, 'QUOTA_EXCEEDED');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: Deep link parser output aligns with desktop navigation whitelist', () => {
  const validUrls = [
    ['tidehand://bots/bot-123', 'bots/bot-123'],
    ['tidehand://flows/flow-9', 'flows/flow-9'],
    ['tidehand://runs', 'runs'],
    ['tidehand://run/run-42', 'runs/run-42'],
    ['tidehand://schedules', 'schedules'],
    ['tidehand://attention', 'inbox'],
    ['tidehand://inbox', 'inbox'],
    ['tidehand://settings/voice', 'settings/voice'],
    ['tidehand://settings/notifications', 'settings/notifications'],
    ['tidehand://host/mac-1/attention/att-1', 'inbox'],
    ['tidehand://host/mac-1/runs/run-9', 'runs/run-9'],
  ] as const;

  for (const [url, expectedPath] of validUrls) {
    const parsed = parseTideHandDeepLink(url);
    assert.ok(parsed && (parsed.kind === 'navigate' || parsed.kind === 'host_navigate'), `Failed to parse ${url}`);
    assert.equal(parsed.path, expectedPath);
    assert.equal(normalizeDesktopNavigationTarget(parsed.path), expectedPath);
  }

  assert.equal(normalizeDesktopNavigationTarget('attention'), 'inbox');
  assert.equal(normalizeDesktopNavigationTarget('bots/..'), undefined);
  assert.equal(normalizeDesktopNavigationTarget('javascript:alert(1)'), undefined);
  assert.equal(normalizeDesktopNavigationTarget('settings/nonexistent'), undefined);
});

test('P1-3: Non-schedule runs re-enter wait cleanly under lease contention while schedule runs fail fast with RESOURCE_BUSY', async () => {
  const dir = makeTempDir('tidehand-p13-lease-');
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    const leasePath = join(dir, 'shared.txt');
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    runtime.configure(
      {
        prepare: async (run) => ({
          executor: run.request.executor,
          prompt: 'work',
          resourceKeys: [{ path: leasePath, write: true }],
        }),
        settle: () => {},
        handlers: {},
      } as unknown as Parameters<typeof runtime.configure>[0],
      {
        execute: async (exec: Execution) => {
          if (exec.run.request.requestId === 'lease-1') {
            await firstGate;
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          return { text: exec.run.request.requestId };
        },
      } as unknown as Parameters<typeof runtime.configure>[1],
    );

    runtime.resume();
    const r1 = runtime.runs.start({
      requestId: 'lease-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'b1' },
      target: { sessionId: 's1' },
    });
    await new Promise((r) => setTimeout(r, 25));

    const r2 = runtime.runs.start({
      requestId: 'lease-2',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'b2' },
      target: { sessionId: 's2' },
    });
    const r3 = runtime.runs.start({
      requestId: 'lease-3',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'b3' },
      target: { sessionId: 's3' },
    });
    const rSchedule = runtime.runs.start({
      requestId: 'lease-sched',
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'b4' },
      target: { sessionId: 's4' },
    });

    const schedDone = await runtime.runs.wait(rSchedule.id);
    assert.equal(schedDone.status, 'failed');
    assert.equal(schedDone.error, 'RESOURCE_BUSY');

    releaseFirst();
    const [d1, d2, d3] = await Promise.all([
      runtime.runs.wait(r1.id),
      runtime.runs.wait(r2.id),
      runtime.runs.wait(r3.id),
    ]);
    assert.equal(d1.status, 'succeeded');
    assert.equal(d2.status, 'succeeded');
    assert.equal(d3.status, 'succeeded');
    await runtime.shutdown();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5: Non-owner remote.botCreate rolls back newly created BOT when ACL grant write fails permanently', async () => {
  const dir = makeTempDir('tidehand-p15-rollback-');
  const store = openWorkspace(dir);
  try {
    const baseAcl = createRemoteAclStore(store);
    const member = baseAcl.savePrincipal({
      id: 'member-c',
      displayName: 'Carol',
      preset: 'family',
      bots: { grants: {}, canCreateDedicatedBot: true, maxDedicatedBots: 3 },
    });

    const failingAclStore = {
      ...baseAcl,
      savePrincipal: () => {
        throw new HostError('VERSION_CONFLICT');
      },
    };

    const gateway = createRemoteGateway({
      store,
      aclStore: failingAclStore,
      isEnabled: () => true,
      listDevices: () => [
        { id: 'dev-c', name: 'Phone', platform: 'ios', pairedAt: Date.now(), principalId: member.id },
      ],
      getHostIdentity: async () => ({ hostId: 'h1', hostName: 'Mac' }),
      getActiveRunCount: () => 0,
      invokeHostAction: async (action, input) => {
        if (action === 'bots.save') {
          const bot = { id: 'bot-orphan-test', name: String(input.name), role: String(input.role), version: 1 };
          store.put('bots', bot);
          return { ok: true, value: bot };
        }
        return { ok: true, value: null };
      },
    });

    const res = await gateway.dispatchInvoke(
      { deviceId: 'dev-c', deviceName: 'Phone', platform: 'ios', principalId: member.id },
      'remote.botCreate',
      { name: 'Carol Bot', role: 'Helper' },
    );
    assert.equal(res.ok, false);
    assert.equal(store.get('bots', 'bot-orphan-test'), undefined);
    gateway.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-6: guardedFetch strips sensitive headers on cross-origin redirect and XLSX reader rejects oversized zip bomb', async () => {
  const seenHeaders: Array<Record<string, string> | undefined> = [];
  const res = await guardedFetch('https://source.example.com/start', {
    headers: {
      Authorization: 'Bearer secret-token',
      Cookie: 'sid=123',
      Accept: 'text/plain',
    },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (input, init) => {
      seenHeaders.push(init?.headers as Record<string, string> | undefined);
      if (String(input).startsWith('https://source.example.com')) {
        return new Response(null, { status: 302, headers: { location: 'https://other.example.org/final' } });
      }
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(res.finalUrl, 'https://other.example.org/final');
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[0]?.Authorization, 'Bearer secret-token');
  assert.equal(seenHeaders[1]?.Authorization, undefined);
  assert.equal(seenHeaders[1]?.Cookie, undefined);
  assert.equal(seenHeaders[1]?.Accept, 'text/plain');

  // Zip bomb defense in docs_read_sheet: 40 MiB of zeros in sheet1.xml compresses to ~40 KiB.
  const dir = makeTempDir('tidehand-p16-xlsx-');
  const store = openWorkspace(dir);
  try {
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    store.put('bots', { id: 'b-doc', name: 'Doc', role: 'R', workspacePath: ws, version: 1, updatedAt: Date.now() });
    const bombSheet = new Uint8Array(35 * 1024 * 1024); // > 32 MiB single-entry limit
    bombSheet.fill(0x20);
    const zipped = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Bomb" r:id="rId1"/></sheets></workbook>'),
      'xl/worksheets/sheet1.xml': bombSheet,
    });
    const bombPath = join(ws, 'bomb.xlsx');
    writeFileSync(bombPath, zipped);

    const fakeExec = {
      run: {
        id: 'r-doc',
        request: { requestId: 'req-doc', trigger: 'bot_message', executor: { kind: 'bot', id: 'b-doc' }, target: {} },
      },
      prepared: { metadata: {} },
    } as unknown as Execution;

    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: fakeExec,
          activeGrants: [],
          name: 'docs_read_sheet',
          input: { path: 'bomb.xlsx' },
          intent: () => {},
          approve: async () => {},
          nonOwnerRun: false,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'DOCUMENT_TOO_LARGE',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2: ssh_exec expands leading tilde in identityFile and injects & cleans up ephemeral 0o600 Vault PEM key', async () => {
  assert.equal(expandHomePath('~/.ssh/id_ed25519', '/Users/demo'), '/Users/demo/.ssh/id_ed25519');
  assert.equal(expandHomePath('/abs/key', '/Users/demo'), '/abs/key');

  const dir = makeTempDir('tidehand-p22-ssh-');
  const store = openWorkspace(dir);
  try {
    const secretMap = new Map<string, string>();
    const vault = createVault(store, {
      get: async (ref) => secretMap.get(ref),
      set: async (ref, val) => {
        secretMap.set(ref, val);
      },
      remove: async (ref) => {
        secretMap.delete(ref);
      },
    });

    await vault.handlers['vault.set']({
      name: 'prod_ssh_key',
      scope: 'ssh',
      value: '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEYDATA\n-----END OPENSSH PRIVATE KEY-----',
    });
    await vault.handlers['vault.set']({
      name: 'bad_ssh_pass',
      scope: 'ssh',
      value: 'plain-password-not-pem',
    });

    const fakeExec = {
      run: {
        id: 'r-ssh',
        request: { requestId: 'req-ssh', trigger: 'bot_message', executor: { kind: 'bot', id: 'b1' }, target: {} },
      },
    } as unknown as Execution;

    // 1. Register host with vaultSecretName
    await executeEngineeringTool({
      store,
      execution: fakeExec,
      activeGrants: [],
      name: 'ssh_manage_host',
      input: {
        action: 'add',
        alias: 'prod-box',
        host: '203.0.113.10',
        username: 'deploy',
        vaultSecretName: 'prod_ssh_key',
      },
      intent: () => {},
      nonOwnerRun: false,
      capabilities: { ssh: true },
      resolveVaultSecret: (n) => vault.resolveSecret(n),
      getVaultEntryMeta: (n) => vault.getEntryMeta(n),
      approve: async () => {},
    });

    let capturedKeyPath = '';
    let capturedKeyMode = 0;
    let capturedKeyContent = '';
    const res = await executeEngineeringTool({
      store,
      execution: fakeExec,
      activeGrants: [],
      name: 'ssh_exec',
      input: { alias: 'prod-box', command: 'uptime' },
      intent: () => {},
      nonOwnerRun: false,
      capabilities: { ssh: true },
      resolveVaultSecret: (n) => vault.resolveSecret(n),
      getVaultEntryMeta: (n) => vault.getEntryMeta(n),
      approve: async () => {},
      commandRunner: async (_binary, args) => {
        const idx = args.indexOf('-i');
        assert.ok(idx >= 0 && args[idx + 1]);
        capturedKeyPath = args[idx + 1]!;
        capturedKeyMode = statSync(capturedKeyPath).mode & 0o777;
        capturedKeyContent = readFileSync(capturedKeyPath, 'utf8');
        return { stdout: 'up 10 days', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(capturedKeyMode, 0o600);
    assert.ok(capturedKeyContent.includes('BEGIN OPENSSH PRIVATE KEY'));
    assert.equal(existsSync(capturedKeyPath), false, 'Ephemeral Vault key file must be removed after ssh_exec');

    // 2. Non-PEM vault secret must fail explicitly instead of silently ignoring vaultSecretName.
    await executeEngineeringTool({
      store,
      execution: fakeExec,
      activeGrants: [],
      name: 'ssh_manage_host',
      input: {
        action: 'add',
        alias: 'bad-box',
        host: '203.0.113.11',
        username: 'deploy',
        vaultSecretName: 'bad_ssh_pass',
      },
      intent: () => {},
      nonOwnerRun: false,
      capabilities: { ssh: true },
      resolveVaultSecret: (n) => vault.resolveSecret(n),
      getVaultEntryMeta: (n) => vault.getEntryMeta(n),
      approve: async () => {},
    });
    await assert.rejects(
      () =>
        executeEngineeringTool({
          store,
          execution: fakeExec,
          activeGrants: [],
          name: 'ssh_exec',
          input: { alias: 'bad-box', command: 'uptime' },
          intent: () => {},
          nonOwnerRun: false,
          capabilities: { ssh: true },
          resolveVaultSecret: (n) => vault.resolveSecret(n),
          getVaultEntryMeta: (n) => vault.getEntryMeta(n),
          approve: async () => {},
          commandRunner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SSH_VAULT_SECRET_INVALID',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-1: runs.list supports botId/sessionId filtering directly on SQLite store', () => {
  const dir = makeTempDir('tidehand-p21-runslist-');
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    store.put('runs', {
      id: 'r1',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: 1000,
      text: 'a',
      request: {
        requestId: 'q1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 's1' },
      },
    });
    store.put('runs', {
      id: 'r2',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: 2000,
      text: 'b',
      request: {
        requestId: 'q2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-2' },
        target: { sessionId: 's2' },
      },
    });
    const list1 = runtime.handlers['runs.list']({ botId: 'bot-1' }) as Run[];
    assert.equal(list1.length, 1);
    assert.equal(list1[0]!.id, 'r1');

    const all = runtime.handlers['runs.list']({}) as Run[];
    assert.equal(all.length, 2);
    assert.equal(all[0]!.id, 'r2');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
