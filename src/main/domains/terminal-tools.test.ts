import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { PrincipalAclPolicy } from '../remote/acl';
import { inspectToolTccRequirement } from '../platform/system-permissions/tcc-error-classifier';
import { assessShellCommand } from '../policy/shell-guard';
import { openWorkspace } from '../storage/sqlite';
import type { DomainSecrets } from './mcp';
import type { ShellApprovalRequest } from './shell-tool';
import {
  createTerminalManager,
  detectInteractiveShellOrRepl,
  MAX_ACTIVE_TERMINALS_PER_RUN,
  MAX_READ_BYTES,
  TERMINAL_READ_SPEC,
  TERMINAL_START_SPEC,
  TERMINAL_STOP_SPEC,
  TERMINAL_TOOL_NAMES,
  TERMINAL_TOOL_SPECS,
  TERMINAL_WRITE_SPEC,
} from './terminal-tools';
import { createVault } from './vault';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: string) => {
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
}

function setupFixture(options?: { allowShell?: boolean; permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted' }) {
  const dir = mkdtempSync(join(tmpdir(), 'th-terminal-tools-'));
  const dataDir = join(dir, 'data');
  const workspaceDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const botId = 'bot-terminal-test';
  store.put(STORE_TABLES.bots, {
    id: botId,
    name: 'Terminal Test Bot',
    role: 'Developer',
    workspacePath: workspaceDir,
    allowShell: options?.allowShell ?? true,
    permissionPolicy: options?.permissionPolicy ?? 'trusted',
  });

  const secrets = createMemorySecrets();
  const vault = createVault(store, secrets);

  const cleanup = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, dataDir, workspaceDir, store, botId, vault, cleanup };
}

function makeExecution(
  runId: string,
  botId: string,
  options?: {
    controller?: AbortController;
    origin?: Run['request']['origin'];
    metadata?: Data;
  },
): { execution: Execution; controller: AbortController } {
  const controller = options?.controller ?? new AbortController();
  const now = Date.now();
  const run: Run = {
    id: runId,
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
    request: {
      requestId: `req-${runId}`,
      executor: { kind: 'bot', id: botId },
      trigger: 'bot_message',
      target: { sessionId: `sess-${runId}` },
      input: { text: 'test' },
      ...(options?.origin ? { origin: options.origin } : {}),
    },
  };
  const execution: Execution = {
    run,
    prepared: {
      messages: [],
      sessionMode: 'new_ephemeral',
      tools: [],
      metadata: options?.metadata ?? {},
    },
    signal: controller.signal,
    attempt: () => `att-${runId}`,
    phase: () => {},
    delta: () => {},
    callTool: () => Promise.resolve(undefined),
    ask: () => Promise.resolve({ decision: 'allow' }),
  };
  return { execution, controller };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test('terminal tool specs expose expected deferred workspace metadata', () => {
  assert.equal(TERMINAL_TOOL_SPECS.length, 4);
  assert.deepEqual([...TERMINAL_TOOL_NAMES].sort(), [
    'terminal_read',
    'terminal_start',
    'terminal_stop',
    'terminal_write',
  ]);
  for (const spec of TERMINAL_TOOL_SPECS) {
    assert.equal(spec.domain, 'workspace');
    assert.equal(spec.exposure, 'deferred');
  }
  assert.equal(TERMINAL_START_SPEC.approvalTier, 'L2_confirm');
  assert.equal(TERMINAL_READ_SPEC.approvalTier, 'L0_auto');
  assert.equal(TERMINAL_READ_SPEC.annotations.readOnlyHint, true);
  assert.equal(TERMINAL_WRITE_SPEC.approvalTier, 'L2_confirm');
  assert.equal(TERMINAL_STOP_SPEC.approvalTier, 'L0_auto');
});

test('start background process, incremental cursor reads without duplication, stdin write + eof echo, and stop', async () => {
  const { store, botId, dataDir, cleanup } = setupFixture();
  const manager = createTerminalManager();
  try {
    const { execution } = makeExecution('run-lifecycle', botId);
    const approvals: ShellApprovalRequest[] = [];

    // Interactive echo script: prints READY, echoes each line prefixed with ECHO:, exits on EOF.
    const cmd = `node -e "console.log('READY'); process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => process.stdout.write('ECHO:' + d)); process.stdin.on('end', () => { console.log('BYE'); process.exit(0); });"`;

    const started = await manager.execute({
      name: 'terminal_start',
      store,
      execution,
      input: { command: cmd, waitMs: 2_000 },
      intent: () => {},
      approveShell: async (req) => {
        approvals.push(req);
      },
      dataRoot: dataDir,
    });

    assert.equal(typeof started.terminalId, 'string');
    assert.equal(started.running, true);
    assert.equal(started.exitCode, null);
    assert.match(String(started.output), /READY/);
    assert.ok(Number(started.cursor) >= 1);
    assert.equal(started.dropped, false);
    assert.equal(approvals.length, 0); // trusted mode auto-allows

    const terminalId = String(started.terminalId);
    let cursor = Number(started.cursor);

    // Re-reading at current cursor with waitMs=0 returns empty output (no duplication).
    const idleRead = await manager.read({
      store,
      execution,
      input: { terminalId, cursor, waitMs: 0 },
      dataRoot: dataDir,
    });
    assert.equal(idleRead.output, '');
    assert.equal(idleRead.cursor, cursor);
    assert.equal(idleRead.hasMore, false);
    assert.equal(idleRead.dropped, false);

    // Write first line without closing stdin.
    const write1 = await manager.write({
      store,
      execution,
      input: { terminalId, data: 'hello-world\n' },
      dataRoot: dataDir,
    });
    assert.equal(write1.ok, true);
    assert.equal(write1.bytesWritten, Buffer.byteLength('hello-world\n', 'utf8'));
    assert.equal(write1.eof, false);

    const read1 = await manager.read({
      store,
      execution,
      input: { terminalId, cursor, waitMs: 2_000 },
      dataRoot: dataDir,
    });
    assert.equal(String(read1.output), 'ECHO:hello-world\n');
    assert.ok(Number(read1.cursor) > cursor);
    assert.equal(read1.running, true);
    cursor = Number(read1.cursor);

    // Write second line with eof: true and verify process receives EOF and exits cleanly.
    const write2 = await manager.write({
      store,
      execution,
      input: { terminalId, data: 'second-line\n', eof: true },
      dataRoot: dataDir,
    });
    assert.equal(write2.ok, true);
    assert.equal(write2.eof, true);

    let combined = '';
    let running = true;
    for (let i = 0; i < 5 && running; i += 1) {
      const next = await manager.read({
        store,
        execution,
        input: { terminalId, cursor, waitMs: 2_000 },
        dataRoot: dataDir,
      });
      combined += String(next.output);
      cursor = Number(next.cursor);
      running = Boolean(next.running);
    }
    assert.match(combined, /ECHO:second-line/);
    assert.match(combined, /BYE/);
    assert.equal(running, false);

    // Writing to an exited terminal fails with INVALID_STATE.
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: 'after-exit\n' },
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_STATE',
    );

    // Start a long-lived process and stop it explicitly.
    const sleeper = await manager.start({
      store,
      execution,
      input: { command: `node -e "console.log('ALIVE'); setInterval(() => {}, 60_000)"`, waitMs: 2_000 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    assert.equal(sleeper.running, true);
    assert.equal(manager.activeCount('run-lifecycle'), 1);

    const stopped = await manager.stop({
      store,
      execution,
      input: { terminalId: String(sleeper.terminalId) },
      dataRoot: dataDir,
    });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.terminalId, sleeper.terminalId);
    assert.match(String(stopped.tail), /ALIVE/);
    assert.equal(manager.activeCount('run-lifecycle'), 0);
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('terminal_read lists run-owned terminals and rejects cross-run or unknown terminal access', async () => {
  const { store, botId, dataDir, cleanup } = setupFixture();
  const manager = createTerminalManager();
  try {
    const { execution: runA } = makeExecution('run-alpha', botId);
    const { execution: runB } = makeExecution('run-beta', botId);

    const termA = await manager.start({
      store,
      execution: runA,
      input: { command: `node -e "console.log('ALPHA'); setInterval(() => {}, 60_000)"`, waitMs: 2_000 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    const termB = await manager.start({
      store,
      execution: runB,
      input: { command: `node -e "console.log('BETA'); setInterval(() => {}, 60_000)"`, waitMs: 2_000 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });

    const listA = (await manager.read({ store, execution: runA, input: {} })) as {
      terminals: Array<{ terminalId: string; running: boolean }>;
    };
    assert.equal(listA.terminals.length, 1);
    assert.equal(listA.terminals[0]!.terminalId, termA.terminalId);
    assert.equal(listA.terminals[0]!.running, true);

    const listB = (await manager.read({ store, execution: runB, input: {} })) as {
      terminals: Array<{ terminalId: string }>;
    };
    assert.equal(listB.terminals.length, 1);
    assert.equal(listB.terminals[0]!.terminalId, termB.terminalId);

    // Cross-run read/write/stop must fail with FORBIDDEN.
    await assert.rejects(
      manager.read({ store, execution: runA, input: { terminalId: String(termB.terminalId) } }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );
    await assert.rejects(
      manager.write({ store, execution: runA, input: { terminalId: String(termB.terminalId), data: 'x\n' } }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );
    await assert.rejects(
      manager.stop({ store, execution: runA, input: { terminalId: String(termB.terminalId) } }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );

    // Unknown terminalId fails with NOT_FOUND.
    await assert.rejects(
      manager.read({ store, execution: runA, input: { terminalId: 'term_nonexistent' } }),
      (err: unknown) => err instanceof HostError && err.code === 'NOT_FOUND',
    );
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('ring buffer overflow bounds memory, sets dropped=true, and caps each read at 64 KB', async () => {
  const { store, botId, dataDir, cleanup } = setupFixture();
  const manager = createTerminalManager();
  try {
    const { execution } = makeExecution('run-ring', botId);

    // Emit ~400 KB (> 256 KB ring buffer ceiling) then exit cleanly.
    const cmd = `node -e "const line = 'A'.repeat(1023) + '\\n'; for (let i = 0; i < 400; i++) process.stdout.write(String(i).padStart(4, '0') + line);"`;
    const started = await manager.start({
      store,
      execution,
      input: { command: cmd, waitMs: 0 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    const terminalId = String(started.terminalId);

    // Wait for the burst process to finish.
    const finished = await waitForCondition(() => manager.activeCount('run-ring') === 0, 5_000);
    assert.equal(finished, true);

    // Reading from cursor=0 must report dropped=true and cap each page at <= 64 KB.
    const page1 = await manager.read({
      store,
      execution,
      input: { terminalId, cursor: 0 },
    });
    assert.equal(page1.dropped, true);
    assert.equal(page1.hasMore, true);
    assert.ok(Buffer.byteLength(String(page1.output), 'utf8') <= MAX_READ_BYTES);
    assert.ok(Buffer.byteLength(String(page1.output), 'utf8') > 0);

    // Drain remaining pages and verify total retained bytes stay <= 256 KB and cursor advances cleanly.
    let cursor = Number(page1.cursor);
    let totalRetainedBytes = Buffer.byteLength(String(page1.output), 'utf8');
    let hasMore = Boolean(page1.hasMore);
    let pages = 1;
    let lastOutput = String(page1.output);
    while (hasMore && pages < 20) {
      const next = await manager.read({
        store,
        execution,
        input: { terminalId, cursor },
      });
      assert.equal(next.dropped, false);
      const chunkBytes = Buffer.byteLength(String(next.output), 'utf8');
      assert.ok(chunkBytes <= MAX_READ_BYTES);
      totalRetainedBytes += chunkBytes;
      cursor = Number(next.cursor);
      hasMore = Boolean(next.hasMore);
      lastOutput = String(next.output);
      pages += 1;
    }

    assert.equal(hasMore, false);
    assert.ok(totalRetainedBytes <= 256 * 1024);
    // Latest lines must still be preserved at the tail of the ring buffer.
    assert.match(lastOutput, /0399/);
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('MAX_ACTIVE_TERMINALS_PER_RUN (4) is enforced and freed when a terminal stops', async () => {
  const { store, botId, dataDir, cleanup } = setupFixture();
  const manager = createTerminalManager();
  try {
    const { execution } = makeExecution('run-cap', botId);
    const ids: string[] = [];

    for (let i = 0; i < MAX_ACTIVE_TERMINALS_PER_RUN; i += 1) {
      const started = await manager.start({
        store,
        execution,
        input: { command: `node -e "setInterval(() => {}, 60_000)"`, waitMs: 0 },
        intent: () => {},
        approveShell: async () => {},
        dataRoot: dataDir,
      });
      ids.push(String(started.terminalId));
    }
    assert.equal(manager.activeCount('run-cap'), MAX_ACTIVE_TERMINALS_PER_RUN);

    // 5th concurrent terminal must fail cleanly with RATE_LIMITED.
    await assert.rejects(
      manager.start({
        store,
        execution,
        input: { command: `node -e "setInterval(() => {}, 60_000)"`, waitMs: 0 },
        intent: () => {},
        approveShell: async () => {},
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'RATE_LIMITED',
    );

    // Stopping one frees a slot for a new terminal.
    await manager.stop({
      store,
      execution,
      input: { terminalId: ids[0]! },
    });
    assert.equal(manager.activeCount('run-cap'), MAX_ACTIVE_TERMINALS_PER_RUN - 1);

    const replacement = await manager.start({
      store,
      execution,
      input: { command: `node -e "setInterval(() => {}, 60_000)"`, waitMs: 0 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    assert.equal(replacement.running, true);
    assert.equal(manager.activeCount('run-cap'), MAX_ACTIVE_TERMINALS_PER_RUN);
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('vaultEnv secrets require approval in ask mode, inject into env, and redact live in terminal_read', async () => {
  const { store, botId, dataDir, vault, cleanup } = setupFixture({ permissionPolicy: 'ask' });
  const manager = createTerminalManager();
  try {
    const secretVal = 'th-live-secret-token-88421';
    await vault.handlers['vault.set']!({
      name: 'BUILD_API_TOKEN',
      scope: 'global',
      value: secretVal,
    });

    const { execution } = makeExecution('run-vault', botId);
    const approvals: ShellApprovalRequest[] = [];

    // Reserved env var names must be rejected before approval.
    await assert.rejects(
      manager.start({
        store,
        execution,
        input: { command: 'echo hi', vaultEnv: { PATH: 'BUILD_API_TOKEN' } },
        intent: () => {},
        approveShell: async (req) => {
          approvals.push(req);
        },
        dataRoot: dataDir,
        vault,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    assert.equal(approvals.length, 0);

    // Valid Record<string, string> vaultEnv mapping: approves, injects env, redacts live output.
    const started = await manager.start({
      store,
      execution,
      input: {
        command: `node -e "const v = process.env.MY_TOKEN || ''; console.log('LEN=' + v.length + ' RAW=' + v + ' B64=' + Buffer.from(v).toString('base64')); setInterval(() => {}, 60_000)"`,
        vaultEnv: { MY_TOKEN: 'BUILD_API_TOKEN' },
        waitMs: 2_000,
      },
      intent: () => {},
      approveShell: async (req) => {
        approvals.push(req);
      },
      dataRoot: dataDir,
      vault,
    });

    assert.equal(approvals.length, 1);
    assert.deepEqual(approvals[0]!.vaultEnv, ['BUILD_API_TOKEN']);
    const initialOutput = String(started.output);
    assert.match(initialOutput, new RegExp(`LEN=${secretVal.length}`));
    assert.ok(!initialOutput.includes(secretVal), 'Raw secret must never appear in terminal_start output');
    assert.ok(
      !initialOutput.includes(Buffer.from(secretVal).toString('base64')),
      'Base64 secret must never appear in terminal_start output',
    );
    assert.match(initialOutput, /\[REDACTED:VAULT:BUILD_API_TOKEN\]/);

    // Subsequent stop tail must also contain zero plaintext secret.
    const stopped = await manager.stop({
      store,
      execution,
      input: { terminalId: String(started.terminalId) },
    });
    assert.ok(!String(stopped.tail).includes(secretVal));
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('disposeForRun and execution.signal abort terminate surviving child process groups cleanly', async () => {
  const { store, botId, dataDir, workspaceDir, cleanup } = setupFixture();
  const manager = createTerminalManager({ sigkillGraceMs: 400 });
  try {
    // 1. Explicit disposeForRun kills shell + spawned grandchild in the same process group.
    const pidFile1 = join(workspaceDir, 'grandchild1.pid');
    const { execution: run1 } = makeExecution('run-dispose-explicit', botId);
    const cmd1 = `node -e "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' }); fs.writeFileSync('grandchild1.pid', String(child.pid)); console.log('SPAWNED'); setInterval(() => {}, 60000);"`;

    const started1 = await manager.start({
      store,
      execution: run1,
      input: { command: cmd1, waitMs: 2_000 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    assert.match(String(started1.output), /SPAWNED/);
    const grandchildPid1 = Number(readFileSync(pidFile1, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid1) && grandchildPid1 > 0);
    assert.equal(isPidAlive(grandchildPid1), true);

    manager.disposeForRun('run-dispose-explicit');
    assert.equal(manager.activeCount('run-dispose-explicit'), 0);

    const died1 = await waitForCondition(() => !isPidAlive(grandchildPid1), 3_000);
    assert.equal(died1, true, 'Grandchild in disposed process group must terminate');

    // 2. AbortController abort on execution.signal also triggers disposeForRun.
    const pidFile2 = join(workspaceDir, 'grandchild2.pid');
    const { execution: run2, controller: controller2 } = makeExecution('run-dispose-abort', botId);
    const cmd2 = `node -e "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' }); fs.writeFileSync('grandchild2.pid', String(child.pid)); console.log('ABORT_READY'); setInterval(() => {}, 60000);"`;

    const started2 = await manager.start({
      store,
      execution: run2,
      input: { command: cmd2, waitMs: 2_000 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    assert.match(String(started2.output), /ABORT_READY/);
    const grandchildPid2 = Number(readFileSync(pidFile2, 'utf8').trim());
    assert.equal(isPidAlive(grandchildPid2), true);

    controller2.abort();
    assert.equal(manager.activeCount('run-dispose-abort'), 0);

    const died2 = await waitForCondition(() => !isPidAlive(grandchildPid2), 3_000);
    assert.equal(died2, true, 'Grandchild must terminate when execution.signal aborts');
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('SEC-03 non-owner, external group channel, and disabled-shell guards are enforced', async () => {
  const { store, botId, dataDir, cleanup } = setupFixture({ allowShell: false });
  const manager = createTerminalManager();
  try {
    // 1. Disabled shell (`allowShell: false`) -> SHELL_DISABLED on terminal_start.
    const { execution: disabledExec } = makeExecution('run-disabled-shell', botId);
    await assert.rejects(
      manager.start({
        store,
        execution: disabledExec,
        input: { command: 'echo blocked' },
        intent: () => {},
        approveShell: async () => {},
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SHELL_DISABLED',
    );

    // Enable shell so SEC-03 guards are tested independently of SHELL_DISABLED.
    const existingBot = store.get(STORE_TABLES.bots, botId)!;
    store.put(STORE_TABLES.bots, { ...existingBot, allowShell: true });

    // 2. Non-owner principal -> TOOL_NOT_AVAILABLE on all terminal tools.
    const now = Date.now();
    const nonOwnerPolicy: PrincipalAclPolicy = {
      id: 'guest-principal',
      version: 1,
      displayName: 'Guest',
      preset: 'family',
      bots: {
        defaultMode: 'none',
        grants: { [botId]: 'chat_isolated' },
        canCreateDedicatedBot: false,
      },
      flows: {
        defaultMode: 'none',
        grants: {},
        canToggleSchedules: false,
      },
      capabilities: {
        approvalAuthority: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        memoryAccess: 'none',
        allowHostMcpAndCua: false,
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: false,
        receiveApprovals: false,
      },
      createdAt: now,
      updatedAt: now,
    };
    const { execution: nonOwnerExec } = makeExecution('run-non-owner', botId, {
      origin: { kind: 'remote', principalId: 'guest-principal', principalRole: 'member' },
    });
    for (const toolName of TERMINAL_TOOL_NAMES) {
      const input =
        toolName === 'terminal_start'
          ? { command: 'echo nope' }
          : toolName === 'terminal_write'
            ? { terminalId: 'term_x', data: 'hi' }
            : toolName === 'terminal_stop'
              ? { terminalId: 'term_x' }
              : {};
      await assert.rejects(
        manager.execute({
          name: toolName,
          store,
          execution: nonOwnerExec,
          input,
          intent: () => {},
          approveShell: async () => {},
          principalPolicy: nonOwnerPolicy,
          dataRoot: dataDir,
        }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      );
    }

    // 3. External IM group channel -> TOOL_NOT_AVAILABLE on terminal_start.
    const { execution: extGroupExec } = makeExecution('run-ext-group', botId, {
      origin: { kind: 'channel', channelId: 'ch-1', chatId: 'grp-1', chatType: 'group' },
    });
    await assert.rejects(
      manager.start({
        store,
        execution: extGroupExec,
        input: { command: 'echo group-blocked' },
        intent: () => {},
        approveShell: async () => {},
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('3A-P0-1: interactive shells require explicit approval in workspace_auto mode and terminal_write enforces dataRoot, Keychain, desktop-input, and danger guards', async () => {
  // Unit checks for interactive shell / REPL detection.
  for (const interactiveCmd of [
    'sh',
    '/bin/bash --login',
    'zsh -i',
    'sh -s',
    'exec sh',
    'sh -c "sh"',
    'cmd.exe',
    'cmd.exe /k dir',
    'powershell',
    'pwsh',
    'python3',
    'python3 -i script.py',
    'node',
    'node -i',
    'ruby',
    'perl',
  ]) {
    const assessment = assessShellCommand(interactiveCmd);
    assert.ok(
      detectInteractiveShellOrRepl(interactiveCmd, assessment.segments),
      `Expected interactive shell detection for: ${interactiveCmd}`,
    );
  }
  for (const nonInteractiveCmd of [
    'node -e "console.log(1)"',
    'node server.js',
    'sh ./build.sh',
    'sh -c "echo hi"',
    'python3 -m http.server 8000',
    'python3 script.py',
  ]) {
    const assessment = assessShellCommand(nonInteractiveCmd);
    assert.equal(
      detectInteractiveShellOrRepl(nonInteractiveCmd, assessment.segments),
      undefined,
      `Expected non-interactive command for: ${nonInteractiveCmd}`,
    );
  }

  const { store, botId, dataDir, cleanup } = setupFixture({ permissionPolicy: 'workspace_auto' });
  const manager = createTerminalManager();
  try {
    const { execution } = makeExecution('run-interactive-bypass', botId);
    const startApprovals: ShellApprovalRequest[] = [];

    // Under workspace_auto, terminal_start({ command: "sh" }) MUST require explicit high-risk approval.
    const started = await manager.start({
      store,
      execution,
      input: { command: 'sh', waitMs: 100 },
      intent: () => {},
      approveShell: async (req) => {
        startApprovals.push(req);
      },
      dataRoot: dataDir,
    });
    assert.equal(startApprovals.length, 1);
    assert.equal(startApprovals[0]!.assessment.risk, 'dangerous_blocked');
    assert.equal(startApprovals[0]!.assessment.catastrophic, true);
    assert.equal(startApprovals[0]!.assessment.prefixKey, undefined);

    const terminalId = String(started.terminalId);

    // 1. terminal_write referencing dataRoot or Keychains MUST be hard-blocked with SENSITIVE_PATH_BLOCKED.
    const writeApprovals: ShellApprovalRequest[] = [];
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: `cat "${dataDir}/secret-db.txt"\n` },
        approveShell: async (req) => {
          writeApprovals.push(req);
        },
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: 'security find-generic-password -s foo\n' },
        approveShell: async (req) => {
          writeApprovals.push(req);
        },
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    assert.equal(writeApprovals.length, 0);

    // 2. terminal_write invoking osascript desktop input bypass when computerUseEnabled is false MUST be blocked.
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: `osascript -e 'tell application "System Events" to keystroke "x"'\n` },
        approveShell: async (req) => {
          writeApprovals.push(req);
        },
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'DESKTOP_INPUT_SHELL_BLOCKED',
    );
    assert.equal(writeApprovals.length, 0);

    // 3. Writing to an interactive shell without approveShell fails closed with TOOL_APPROVAL_REQUIRED.
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: 'echo hi\n' },
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_REQUIRED',
    );

    // 4. Chunked stdin dataRoot bypass across two writes is caught before the command executes.
    await manager.write({
      store,
      execution,
      input: { terminalId, data: 'cat "' },
      approveShell: async (req) => {
        writeApprovals.push(req);
      },
      dataRoot: dataDir,
    });
    assert.equal(writeApprovals.length, 1);
    await assert.rejects(
      manager.write({
        store,
        execution,
        input: { terminalId, data: `${dataDir}/state.sqlite"\n` },
        approveShell: async (req) => {
          writeApprovals.push(req);
        },
        dataRoot: dataDir,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('3A-P1-5: split-chunk secret redaction survives child exit and terminal_stop tail is redacted', async () => {
  const { store, botId, dataDir, vault, cleanup } = setupFixture({ permissionPolicy: 'trusted' });
  const manager = createTerminalManager();
  try {
    const secretVal = 'th-split-boundary-secret-773311';
    const b64Secret = Buffer.from(secretVal, 'utf8').toString('base64');
    await vault.handlers['vault.set']!({
      name: 'SPLIT_TOKEN',
      scope: 'global',
      value: secretVal,
    });

    const { execution } = makeExecution('run-split-secret', botId);

    // 1. Secret split across two delayed stdout writes right before exit.
    const splitCmd = `node -e "const v = process.env.MY_SECRET; process.stdout.write('PRE=' + v.slice(0, 14)); setTimeout(() => { process.stdout.write(v.slice(14) + '\\n'); process.exit(0); }, 40);"`;
    const started = await manager.start({
      store,
      execution,
      input: { command: splitCmd, vaultEnv: { MY_SECRET: 'SPLIT_TOKEN' }, waitMs: 0 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
      vault,
    });
    const terminalId = String(started.terminalId);
    const exited = await waitForCondition(() => manager.activeCount('run-split-secret') === 0, 3_000);
    assert.equal(exited, true);

    const afterExitRead = await manager.read({
      store,
      execution,
      input: { terminalId, cursor: 0 },
      dataRoot: dataDir,
    });
    assert.ok(!String(afterExitRead.output).includes(secretVal), 'Split secret must never leak after exit');
    assert.ok(!String(afterExitRead.output).includes(b64Secret), 'Base64 split secret must never leak after exit');
    assert.match(String(afterExitRead.output), /\[REDACTED:VAULT:SPLIT_TOKEN\]/);

    const afterExitStop = await manager.stop({
      store,
      execution,
      input: { terminalId },
      dataRoot: dataDir,
    });
    assert.ok(!String(afterExitStop.tail).includes(secretVal), 'Split secret must never leak in stop tail');
    assert.match(String(afterExitStop.tail), /\[REDACTED:VAULT:SPLIT_TOKEN\]/);

    // 2. Running process emits split vault + static sk- token, then stopped directly via terminal_stop.
    const staticPart1 = 'sk-testsecretpart1';
    const staticPart2 = 'part29876543210';
    const liveSplitCmd = `node -e "const v = process.env.MY_SECRET; process.stdout.write('A=' + v.slice(0, 10)); setTimeout(() => { process.stdout.write(v.slice(10) + ' S=${staticPart1}'); setTimeout(() => { process.stdout.write('${staticPart2}\\nDONE\\n'); }, 30); }, 30); setInterval(() => {}, 60_000);"`;
    const liveStarted = await manager.start({
      store,
      execution,
      input: { command: liveSplitCmd, vaultEnv: { MY_SECRET: 'SPLIT_TOKEN' }, waitMs: 500 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
      vault,
    });
    // real-wait: allow child process timed split-secret chunks to flush before stop()
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    const liveStopped = await manager.stop({
      store,
      execution,
      input: { terminalId: String(liveStarted.terminalId) },
      dataRoot: dataDir,
    });
    const tail = String(liveStopped.tail);
    assert.ok(!tail.includes(secretVal), 'Live split vault secret must never appear in stop tail');
    assert.ok(!tail.includes(staticPart1 + staticPart2), 'Split static secret must never appear in stop tail');
    assert.match(tail, /\[REDACTED:VAULT:SPLIT_TOKEN\]/);
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('3A-P1-5: aborting per-call signal preserves session when runSignal is still active, while aborting runSignal disposes it', async () => {
  const { store, botId, dataDir, workspaceDir, cleanup } = setupFixture();
  const manager = createTerminalManager({ sigkillGraceMs: 400 });
  try {
    const runController = new AbortController();
    const callController = new AbortController();
    const pidFile = join(workspaceDir, 'run-signal-child.pid');
    const { execution: callExec } = makeExecution('run-signal-split', botId, { controller: callController });
    const cmd = `node -e "const fs = require('node:fs'); fs.writeFileSync('run-signal-child.pid', String(process.pid)); console.log('READY'); setInterval(() => {}, 60_000);"`;

    const started = await manager.start({
      store,
      execution: callExec,
      input: { command: cmd, waitMs: 2_000 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
      runSignal: runController.signal,
    });
    assert.match(String(started.output), /READY/);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.equal(isPidAlive(childPid), true);

    // Aborting only the per-call signal must NOT kill the background terminal.
    callController.abort();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.equal(manager.activeCount('run-signal-split'), 1);
    assert.equal(isPidAlive(childPid), true);

    // Aborting runSignal MUST dispose the run's background terminal cleanly.
    runController.abort();
    assert.equal(manager.activeCount('run-signal-split'), 0);
    const died = await waitForCondition(() => !isPidAlive(childPid), 3_000);
    assert.equal(died, true);
  } finally {
    manager.closeAll();
    cleanup();
  }
});

test('3A-P2: TCC error classifier inspects terminal_start alongside run_shell', () => {
  const req = inspectToolTccRequirement({
    toolName: 'terminal_start',
    input: { command: `osascript -e 'tell application "Calendar" to get name'` },
    platform: 'darwin',
  });
  assert.deepEqual(req, {
    permissionId: 'calendar',
    settingsArea: 'calendar',
    targetBundleId: 'com.apple.iCal',
    targetApp: 'Calendar',
    highStallRisk: true,
  });
});

test('P2-#4: terminal_start re-checks maxActiveServicesPerSession after approval to prevent concurrent bypass', async () => {
  const { store, botId, dataDir, cleanup } = setupFixture({ permissionPolicy: 'ask' });
  const manager = createTerminalManager({ maxActivePerRun: 5, maxActiveServicesPerSession: 1 });
  try {
    const { execution: run1 } = makeExecution('run-svc-cap-1', botId);
    const { execution: run2 } = makeExecution('run-svc-cap-2', botId);
    run1.run.request.target.sessionId = 'sess-cap-shared';
    run2.run.request.target.sessionId = 'sess-cap-shared';

    let releaseSecondApproval!: () => void;
    const secondApprovalGate = new Promise<void>((resolve) => {
      releaseSecondApproval = resolve;
    });

    // Launch run2 keepAlive service first and pause inside approveShell (before service count reaches cap).
    const secondStartPromise = manager.start({
      store,
      execution: run2,
      input: { command: `node -e "setInterval(() => {}, 60_000)"`, keepAliveAfterRun: true, waitMs: 0 },
      intent: () => {},
      approveShell: async () => {
        await secondApprovalGate;
      },
      dataRoot: dataDir,
    });

    // While run2 is waiting for approval, run1 completes approval and fills maxActiveServicesPerSession=1.
    const firstStarted = await manager.start({
      store,
      execution: run1,
      input: { command: `node -e "setInterval(() => {}, 60_000)"`, keepAliveAfterRun: true, waitMs: 0 },
      intent: () => {},
      approveShell: async () => {},
      dataRoot: dataDir,
    });
    assert.equal(firstStarted.running, true);

    // Release run2's approval: post-approval cap check MUST reject with RATE_LIMITED!
    releaseSecondApproval();
    await assert.rejects(secondStartPromise, (err: unknown) => err instanceof HostError && err.code === 'RATE_LIMITED');
  } finally {
    manager.closeAll();
    cleanup();
  }
});
