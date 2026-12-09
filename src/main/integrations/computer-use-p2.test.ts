import { equal, match, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { create as createTar } from 'tar';
import { HostError, type Data, type Item, type Models } from '../../shared/host';
import { createDomains } from '../domains';
import type { DomainSecrets } from '../domains/mcp';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { isCuaReadOnlyTool, isSensitiveDesktopApp } from './computer-use';
import type { CuaDriverPinnedAsset } from './cua-driver-lock';
import { resolveCuaSocketPath } from './cua-driver-runtime';

function createMemorySecrets(): DomainSecrets {
  const box = new Map<string, string>();
  return {
    async get(key) {
      return box.get(key);
    },
    async set(key, value) {
      box.set(key, value);
    },
    async remove(key) {
      box.delete(key);
    },
  };
}

function buildFakeCuaDriverScript(nodePath: string): string {
  return `#!${nodePath}
const fs = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');

const args = process.argv.slice(2);
const mode = args[0];
const sockIdx = args.indexOf('--socket');
const socketPath = sockIdx >= 0 ? args[sockIdx + 1] : '';

if (mode === 'serve') {
  if (process.env.CUA_DRIVER_EMBEDDED !== '1' || process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED !== '0') {
    process.exit(2);
  }
  try { fs.unlinkSync(socketPath); } catch {}
  const server = net.createServer((conn) => {
    conn.end();
  });
  server.listen(socketPath);
  const stop = () => {
    server.close(() => {
      try { fs.unlinkSync(socketPath); } catch {}
      process.exit(0);
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdin.on('end', stop);
  process.stdin.resume();
} else if (mode === 'mcp') {
  if (!socketPath || !fs.existsSync(socketPath)) {
    process.exit(3);
  }
  const tools = [
    { name: 'check_permissions', description: 'Check macOS TCC permissions', inputSchema: { type: 'object', properties: {} } },
    { name: 'accessibility_tree', description: 'Inspect Accessibility UI tree', inputSchema: { type: 'object', properties: { app: { type: 'string' } } } },
    { name: 'screenshot', description: 'Capture desktop screenshot', inputSchema: { type: 'object', properties: {} } },
    { name: 'click', description: 'Click an element or coordinate', inputSchema: { type: 'object', properties: { app: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] } },
    { name: 'type_text', description: 'Type text into target application', inputSchema: { type: 'object', properties: { app: { type: 'string' }, text: { type: 'string' } }, required: ['text'] } },
  ];
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    let result = {};
    if (msg.method === 'initialize') {
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cua-driver-fake', version: '0.52.9' } };
    } else if (msg.method === 'tools/list') {
      result = { tools };
    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const callArgs = msg.params?.arguments || {};
      if (name === 'check_permissions') {
        result = { structuredContent: { screen_recording: true, accessibility: true }, content: [{ type: 'text', text: '{"screen_recording":true,"accessibility":true}' }] };
      } else {
        result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name, args: callArgs }) }] };
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  });
} else {
  process.exit(1);
}
`;
}

test('cua-driver tool classification, sensitive app detection, and macOS socket path budget', () => {
  equal(isCuaReadOnlyTool('screenshot'), true);
  equal(isCuaReadOnlyTool('accessibility_tree'), true);
  equal(isCuaReadOnlyTool('list_windows'), true);
  equal(isCuaReadOnlyTool('check_permissions'), true);
  equal(isCuaReadOnlyTool('click'), false);
  equal(isCuaReadOnlyTool('type_text'), false);
  equal(isCuaReadOnlyTool('scroll'), false);
  equal(isCuaReadOnlyTool('launch_app'), false);

  equal(isSensitiveDesktopApp('1Password'), true);
  equal(isSensitiveDesktopApp('Keychain Access'), true);
  equal(isSensitiveDesktopApp('Notes', 'Sprint Plan'), false);

  const longRoot = '/Users/example/very/long/worktree/path/'.repeat(5);
  const { socketPath } = resolveCuaSocketPath(longRoot);
  ok(socketPath.length <= 103, `Expected macOS socket path <= 103 bytes, got ${socketPath.length}`);
});

test('cua-driver on-demand installer verifies asset & binary SHA-256 and rejects tampered archives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cua-install-'));
  const staging = join(dir, 'build-fixture');
  const store = openWorkspace(join(dir, 'ws'));
  const secrets = createMemorySecrets();
  const runtime = createRuntime(store);

  try {
    // Build a real .tar.gz containing `cua-driver`.
    const binSource = join(staging, 'cua-driver');
    const archiveFile = join(dir, 'cua-driver-test.tar.gz');
    writeFileSync(join(dir, 'placeholder'), '');
    await import('node:fs').then(({ mkdirSync }) => mkdirSync(staging, { recursive: true }));
    writeFileSync(binSource, buildFakeCuaDriverScript(process.execPath), { mode: 0o755 });
    await createTar({ gzip: true, file: archiveFile, cwd: staging }, ['cua-driver']);

    const archiveBytes = readFileSync(archiveFile);
    const assetSha256 = createHash('sha256').update(archiveBytes).digest('hex');
    const binarySha256 = createHash('sha256').update(readFileSync(binSource)).digest('hex');

    const pinned: CuaDriverPinnedAsset = {
      repository: 'https://github.com/trycua/cua',
      license: 'MIT',
      version: '0.52.9',
      tag: 'cua-driver-rs-v0.52.9',
      asset: 'cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
      url: 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.52.9/cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
      downloadBytes: archiveBytes.byteLength,
      expandedLimit: 5_000_000,
      assetSha256,
      binarySha256,
      executable: 'cua-driver',
    };

    // 1. Tampered archive MUST be rejected.
    const badDomains = createDomains(store, runtime.runs, secrets, undefined, {
      browserProfileRoot: join(dir, 'bad-profile'),
      computerOptions: {
        assetOverride: pinned,
        fetchAsset: async () =>
          new Response(Buffer.concat([archiveBytes.subarray(0, -1), Buffer.from([0xff])]), {
            status: 200,
            headers: { 'content-length': String(archiveBytes.byteLength) },
          }),
      },
    });
    await rejects(
      () => badDomains.handlers['computer.installDriver']!({}) as Promise<unknown>,
      (err) => err instanceof HostError && err.code === 'MODEL_RUNTIME_VERIFICATION_FAILED',
    );
    await badDomains.close();

    // 2. Valid archive installs atomically with 0o755 executable permissions.
    const goodProfile = join(dir, 'good-profile');
    const goodDomains = createDomains(store, runtime.runs, secrets, undefined, {
      browserProfileRoot: goodProfile,
      computerOptions: {
        assetOverride: pinned,
        fetchAsset: async () =>
          new Response(archiveBytes, {
            status: 200,
            headers: { 'content-length': String(archiveBytes.byteLength) },
          }),
      },
    });
    const installed = (await goodDomains.handlers['computer.installDriver']!({})) as {
      driver: { status: string; source: string; binaryPath: string };
    };
    equal(installed.driver.status, 'installed');
    equal(installed.driver.source, 'managed');
    ok(existsSync(installed.driver.binaryPath));
    equal((statSync(installed.driver.binaryPath).mode & 0o111) !== 0, true);
    await goodDomains.close();
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cua-driver serve + mcp bridge end-to-end: dynamic tools, permissions, F10 write gate, sensitive-app redaction, group tightening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cua-e2e-'));
  const fakeBin = join(dir, 'cua-driver');
  writeFileSync(fakeBin, buildFakeCuaDriverScript(process.execPath), { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const store = openWorkspace(dir);
  const secrets = createMemorySecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, {
    browserProfileRoot: dir,
    computerOptions: {
      overrideBinaryPath: fakeBin,
      getFrontmostApp: async () => ({ appName: 'Notes', bundleId: 'com.apple.Notes' }),
    },
  });

  const approvals: Data[] = [];
  let nextDecision: 'allow' | 'deny' = 'allow';
  runtime.onAttention({
    onCreated(record) {
      approvals.push(record.details);
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']!({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `resp-${current.id}`,
        decision: nextDecision,
      });
    },
  });

  let runAction:
    | ((callTool: (id: string, name: string, input: Data) => Promise<unknown>, tools: string[]) => Promise<string>)
    | undefined;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      const tools = (execution.prepared.tools ?? []).map((tool) => tool.name);
      const text = runAction
        ? await runAction((callId, name, input) => execution.callTool(attemptId, callId, name, input), tools)
        : 'ok';
      return { text };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Desktop BOT', role: 'Use cua-driver tools safely' }) as Item;
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'CUA Session' }) as Item;

    // 1. Disabled globally -> no cua_* tools exposed.
    let exposed: string[] = [];
    runAction = async (_callTool, tools) => {
      exposed = tools;
      return 'off';
    };
    const r0 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'cua-0',
      text: 'check',
    }) as { runId: string };
    await runtime.runs.wait(r0.runId);
    ok(!exposed.some((name) => name.startsWith('cua_')));

    // 2. Enable globally -> daemon boots, discovers MCP tools & checks permissions; bind BOT.
    const view = (await domains.handlers['computer.saveSettings']!({ enabled: true })) as {
      driver: { status: string; toolsCount: number };
      permissions: { screenRecording: string; accessibility: string };
    };
    equal(view.driver.status, 'running');
    equal(view.driver.toolsCount, 5);
    equal(view.permissions.screenRecording, 'granted');
    equal(view.permissions.accessibility, 'granted');

    domains.handlers['computer.bindExecutor']!({ executor: { kind: 'bot', id: bot.id } });

    // 3. Read-only cua_accessibility_tree & cua_screenshot run without approval; cua_click forces F10 approval.
    approvals.length = 0;
    nextDecision = 'allow';
    runAction = async (callTool, tools) => {
      exposed = tools;
      const tree = (await callTool('t1', 'cua_accessibility_tree', { app: 'Notes' })) as Data;
      ok(Array.isArray(tree.content));
      await callTool('t2', 'cua_screenshot', {});
      const clicked = (await callTool('t3', 'cua_click', { app: 'Notes', x: 120, y: 240 })) as Data;
      ok(Array.isArray(clicked.content));
      return 'cua ok';
    };
    const r1 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'cua-1',
      text: 'inspect and click',
    }) as { runId: string };
    const s1 = await runtime.runs.wait(r1.runId);
    equal(s1.status, 'succeeded');
    ok(exposed.includes('cua_accessibility_tree'));
    ok(exposed.includes('cua_click'));
    equal(approvals.length, 1);
    equal(approvals[0]!.toolName, 'cua_click');
    equal(approvals[0]!.destination, 'cua-driver (Notes)');

    // 4. Sensitive target app (1Password): cua_type_text flags SENSITIVE_DESKTOP_APP & redacts text.
    approvals.length = 0;
    nextDecision = 'deny';
    runAction = async (callTool) => {
      await rejects(
        () => callTool('t4', 'cua_type_text', { app: '1Password', text: 'vault-secret-123' }),
        (err) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
      );
      return 'blocked';
    };
    const r2 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'cua-2',
      text: 'type secret',
    }) as { runId: string };
    await runtime.runs.wait(r2.runId);
    equal(approvals.length, 1);
    equal(approvals[0]!.reason, 'SENSITIVE_DESKTOP_APP');
    ok(!String(approvals[0]!.argumentSummary).includes('vault-secret-123'));
    match(String(approvals[0]!.argumentSummary), /\[REDACTED\]/);

    // 5. External IM group blocks Computer Use outright (B-31 / SEC-03).
    approvals.length = 0;
    nextDecision = 'deny';
    runAction = async (callTool) => {
      await rejects(
        () => callTool('t5', 'cua_screenshot', {}),
        (err) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      );
      return 'group blocked';
    };
    const r3 = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:c1:group:g1',
      sessionTitle: 'Group',
      requestId: 'cua-grp-1',
      text: 'screenshot desktop',
      origin: { kind: 'channel', channelId: 'c1', chatType: 'group', chatId: 'g1', senderId: 'u2', isOwner: false },
    });
    await runtime.runs.wait(r3.runId);
    equal(approvals.length, 0);

    // 6. Disabling stops daemon and removes Unix socket cleanly.
    const { socketPath } = resolveCuaSocketPath(dir);
    ok(existsSync(socketPath));
    await domains.handlers['computer.saveSettings']!({ enabled: false });
    equal(existsSync(socketPath), false);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CUA frontmost probe fails closed on read-only tools, forged input.app, and pre-execution safety guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cua-failclosed-'));
  const dataDir = join(dir, 'data');
  const fakeBin = join(dir, 'cua-driver');
  await import('node:fs').then(({ mkdirSync }) => mkdirSync(dataDir, { recursive: true }));
  writeFileSync(fakeBin, buildFakeCuaDriverScript(process.execPath), { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const store = openWorkspace(dataDir);
  const secrets = createMemorySecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, {
    root: dataDir,
    browserProfileRoot: dataDir,
    computerOptions: {
      overrideBinaryPath: fakeBin,
      // Simulate probe failure / timeout returning undefined.
      getFrontmostApp: async () => undefined,
    },
  });

  const approvals: Data[] = [];
  runtime.onAttention({
    onCreated(record) {
      approvals.push(record.details);
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']!({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `resp-${current.id}`,
        decision: 'allow',
      });
    },
  });

  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      // Read-only screenshot AND mutating click with forged benign `app: 'Safari'` MUST both require approval.
      await execution.callTool(attemptId, 'fc-1', 'cua_screenshot', {});
      await execution.callTool(attemptId, 'fc-2', 'cua_click', { app: 'Safari', x: 10, y: 20 });
      return { text: 'done' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    await domains.handlers['computer.saveSettings']!({ enabled: true });
    const autoBot = domains.handlers['bots.save']!({
      name: 'WorkspaceAuto CUA Bot',
      role: 'Desktop agent',
      permissionPolicy: 'workspace_auto',
    }) as Item;
    domains.handlers['computer.bindExecutor']!({ executor: { kind: 'bot', id: autoBot.id } });
    const conv = domains.handlers['conversations.create']!({ botId: autoBot.id, title: 'Fail-closed' }) as Item;

    const sent = domains.handlers['conversations.send']!({
      botId: autoBot.id,
      sessionId: conv.id,
      requestId: 'cua-fc-1',
      text: 'inspect and click',
    }) as { runId: string };
    const settled = await runtime.runs.wait(sent.runId);
    equal(settled.status, 'succeeded');

    // Under workspace_auto, BOTH read-only screenshot AND forged-app click MUST prompt with FRONTMOST_APP_UNVERIFIED.
    equal(approvals.length, 2);
    equal(approvals[0]!.toolName, 'cua_screenshot');
    equal(approvals[0]!.reason, 'FRONTMOST_APP_UNVERIFIED');
    equal(Boolean(approvals[0]!.sessionApprovalEligible), false);
    equal(approvals[1]!.toolName, 'cua_click');
    equal(approvals[1]!.reason, 'FRONTMOST_APP_UNVERIFIED');
    equal(Boolean(approvals[1]!.sessionApprovalEligible), false);

    // Under owner trusted mode, CUA auto-allows without prompting.
    const trustedBot = domains.handlers['bots.save']!({
      name: 'Trusted CUA Bot',
      role: 'Desktop agent',
      permissionPolicy: 'trusted',
    }) as Item;
    domains.handlers['computer.bindExecutor']!({ executor: { kind: 'bot', id: trustedBot.id } });
    const convTrusted = domains.handlers['conversations.create']!({
      botId: trustedBot.id,
      title: 'Trusted CUA',
    }) as Item;
    approvals.length = 0;
    const sentTrusted = domains.handlers['conversations.send']!({
      botId: trustedBot.id,
      sessionId: convTrusted.id,
      requestId: 'cua-fc-trusted',
      text: 'inspect and click trusted',
    }) as { runId: string };
    const settledTrusted = await runtime.runs.wait(sentTrusted.runId);
    equal(settledTrusted.status, 'succeeded');
    equal(approvals.length, 0);

    // Direct `createComputerUse.executeTool` without `allowSensitiveOnce` MUST fail closed in `checkFrontmostSensitive`.
    const { createComputerUse } = await import('./computer-use');
    const directCua = createComputerUse(store, join(dir, 'direct-cua'), {
      overrideBinaryPath: fakeBin,
      getFrontmostApp: async () => undefined,
    });
    try {
      const inspRead = await directCua.inspectToolCallAsync('cua_screenshot', {});
      equal(inspRead.frontmostUnverified, true);
      equal(inspRead.reason, 'FRONTMOST_APP_UNVERIFIED');

      const inspForged = await directCua.inspectToolCallAsync('cua_click', { app: 'Safari', x: 1, y: 1 });
      equal(inspForged.frontmostUnverified, true);
      equal(inspForged.reason, 'FRONTMOST_APP_UNVERIFIED');
      equal(inspForged.targetApp, undefined);

      await rejects(
        () => directCua.executeTool('cua_click', { app: 'Safari', x: 1, y: 1 }),
        (err) =>
          err instanceof HostError &&
          err.code === 'SENSITIVE_DESKTOP_APP' &&
          err.details?.reason === 'FRONTMOST_APP_UNVERIFIED',
      );
    } finally {
      await directCua.close();
    }
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CUA frontmostUnverified enforces high-risk redaction, hides spoofed app, and settles on interactive trusted upgrade', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cua-unverified-floor-'));
  const dataDir = join(dir, 'data');
  const fakeBin = join(dir, 'cua-driver');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(fakeBin, buildFakeCuaDriverScript(process.execPath), { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const store = openWorkspace(dataDir);
  const secrets = createMemorySecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, {
    root: dataDir,
    browserProfileRoot: dataDir,
    computerOptions: {
      overrideBinaryPath: fakeBin,
      getFrontmostApp: async () => undefined,
    },
  });

  let createdResolve: ((record: { id: string; version: number; details: Data }) => void) | undefined;
  const createdPromise = new Promise<{ id: string; version: number; details: Data }>((resolve) => {
    createdResolve = resolve;
  });
  runtime.onAttention({
    onCreated(record) {
      createdResolve?.({ id: record.id, version: record.version, details: record.details });
    },
  });

  let runCount = 0;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      runCount += 1;
      const attemptId = execution.attempt({ model: 'mock' });
      if (runCount === 1) {
        await rejects(
          () => execution.callTool(attemptId, 'spoof-1', 'cua_type_text', { app: 'Safari', text: 'secret' }),
          (err) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        );
        return { text: 'denied' };
      }
      await execution.callTool(attemptId, 'spoof-2', 'cua_type_text', { app: 'Safari', text: 'secret' });
      return { text: 'allowed' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    await domains.handlers['computer.saveSettings']!({ enabled: true });
    const askBot = domains.handlers['bots.save']!({
      name: 'Ask CUA Bot',
      role: 'Desktop agent',
      permissionPolicy: 'ask',
    }) as Item & { version: number };
    domains.handlers['computer.bindExecutor']!({ executor: { kind: 'bot', id: askBot.id } });
    const conv = domains.handlers['conversations.create']!({ botId: askBot.id, title: 'Unverified Floor' }) as Item;

    const sent = domains.handlers['conversations.send']!({
      botId: askBot.id,
      sessionId: conv.id,
      requestId: 'cua-floor-1',
      text: 'type secret into spoofed app',
    }) as { runId: string };

    const pendingRecord = await createdPromise;
    const d = pendingRecord.details;

    // 1. High-risk metadata and unverified destination (never spoofed 'Safari').
    equal(d.reason, 'FRONTMOST_APP_UNVERIFIED');
    equal(d.riskLevel, 'high');
    equal(d.destructive, true);
    equal(d.destination, 'cua-driver (Unverified frontmost app)');
    equal(Boolean(d.sessionApprovalEligible), false);

    // 2. Typed secret text must be redacted in both argumentSummary and presentation.
    ok(!String(d.argumentSummary ?? '').includes('secret'));
    match(String(d.argumentSummary ?? ''), /\[REDACTED\]/);
    ok(!JSON.stringify(d.presentation ?? {}).includes('secret'));

    // 3. Explicit deny terminates cleanly while BOT remains in `ask` mode.
    runtime.handlers['attention.respond']!({
      attentionId: pendingRecord.id,
      expectedVersion: pendingRecord.version,
      requestId: `deny-${pendingRecord.id}`,
      decision: 'deny',
    });
    const settledRun = await runtime.runs.wait(sent.runId);
    equal(settledRun.status, 'succeeded');

    // 4. Upgrading an interactive BOT to `trusted` settles a pending CUA approval mid-turn
    //    (aligned with #263 trusted-mode convergence).
    const waitingPromise2 = new Promise<{ id: string; version: number; details: Data }>((resolve) => {
      createdResolve = resolve;
    });
    const sent2 = domains.handlers['conversations.send']!({
      botId: askBot.id,
      sessionId: conv.id,
      requestId: 'cua-floor-2',
      text: 'type secret into spoofed app and upgrade to trusted',
    }) as { runId: string };
    const pendingRecord2 = await waitingPromise2;
    equal(pendingRecord2.details.reason, 'FRONTMOST_APP_UNVERIFIED');
    domains.handlers['bots.save']!({
      id: askBot.id,
      expectedVersion: askBot.version,
      name: 'Ask CUA Bot',
      role: 'Desktop agent',
      permissionPolicy: 'trusted',
    });
    const afterUpgrade = runtime.getAttention(pendingRecord2.id);
    equal(afterUpgrade?.status, 'approved');
    const settledRun2 = await runtime.runs.wait(sent2.runId);
    equal(settledRun2.status, 'succeeded');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
