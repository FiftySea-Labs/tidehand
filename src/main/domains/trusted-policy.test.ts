import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run } from '../../shared/host';
import { classifyBrowserEvaluateSensitivity } from '../browser/safety';
import type { BrowserInspection } from '../browser/types';
import type { ComputerUseInspection } from '../integrations/computer-use';
import { evaluateNativeToolDecision, resolveExecutionProfile } from '../models/execution-profile';
import {
  buildExternalChannelGuestPrincipalId,
  createRemoteAclStore,
  isRunMemoryAllowed,
  isRunSessionHistoryAllowed,
  resolveEffectiveRunPolicy,
  resolveRunPrincipalId,
} from '../remote/acl';
import { resolveRunBrowserProfile } from '../browser/profiles';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { createBots } from './bots';
import { createMcp, type DomainSecrets } from './mcp';
import { createReviews } from './memory-reviews';
import { createCalls } from './object-calls';
import { scheduleSpecsForRun } from './schedule-tools';
import { assessShellCommand } from '../policy/shell-guard';
import { TOOL_CALL_NAME } from './tool-registry';
import { createTools } from './tools';
import {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerChannelDm,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isTrustedOwnerBypass,
} from './trusted-policy';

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

test('AC-TR-1 (unit): assessShellCommand separates catastrophic system commands from everyday dev/ops commands', () => {
  const ws = '/tmp/tidehand-ws-sample';

  // Everyday dev/ops commands: NOT catastrophic (auto-allowed under trusted, still guarded under ask/workspace_auto).
  const home = homedir();
  const nonCatastrophicCommands = [
    'echo "date: $(date)"',
    'echo "$(git rev-parse --short HEAD)"',
    'bash -c "echo $(date +%Y%m%d)"',
    '(cd apps/mobile && npm test)',
    '{ echo ok; echo done; }',
    '! grep -q TODO README.md',
    'eval "echo ok"',
    'exec ls -la',
    'source .venv/bin/activate && pytest',
    'bash -c "pnpm test && pnpm build"',
    'git reset --hard HEAD~1',
    'git push --force-with-lease origin feat/test',
    'git clean -fd',
    'find . -name "*.tmp" -delete',
    'find . -name "*.tmp" | xargs rm -f',
    'rm -rf ./dist',
    'rm -rf /tmp/tidehand-build-cache',
    'rm -rf ~/Downloads/old-build',
    `rm -rf "${home}/Downloads/old-build"`,
    'cp dist/app.dmg ~/Downloads/',
    'diskutil list',
    'dd if=/dev/zero of=./sample.bin bs=1m count=1',
    'curl -fsSL https://example.com/data.json',
  ];
  for (const cmd of nonCatastrophicCommands) {
    const res = assessShellCommand(cmd, ws);
    assert.equal(res.catastrophic, false, `Expected non-catastrophic for: ${cmd} (got: ${res.catastrophicReasons})`);
  }

  // Verify ask/workspace_auto still classify general high-risk commands as dangerous_blocked.
  assert.equal(assessShellCommand('git reset --hard HEAD~1', ws).risk, 'dangerous_blocked');
  assert.equal(assessShellCommand('echo "date: $(date)"', ws).risk, 'dangerous_blocked');
  assert.equal(assessShellCommand('bash -c "pnpm test"', ws).risk, 'dangerous_blocked');

  // Catastrophic system commands: MUST set catastrophic=true and risk=dangerous_blocked.
  const catastrophicCommands = [
    'rm -rf /',
    'rm -rf /*',
    'rm -rf ~',
    'rm -rf $HOME',
    'rm -rf /etc/hosts',
    'rm -rf /System/Library',
    'rm -rf /Users',
    'mkfs.ext4 /dev/sda1',
    'diskutil eraseDisk APFS Demo disk2',
    'diskutil apfs deleteContainer disk3',
    'dd if=/dev/zero of=/dev/disk0',
    'shutdown -h now',
    'reboot',
    'csrutil disable',
    'sudo rm -rf ./tmp',
    'bash -c "rm -rf /"',
    'sh -lc "mkfs.ext4 /dev/sda1"',
    'find / -delete',
    'find /etc -exec rm -f {} +',
    'echo broken > /etc/hosts',
    'cp foo.conf /etc/hosts',
    'chmod -R 777 /etc',
    ':(){ :|:& };:',
    // Command / process substitution bypass variants
    'echo $(rm -rf /)',
    '$(rm -rf /)',
    'echo `rm -rf /`',
    'echo "$(sudo shutdown -h now)"',
    'cat <(rm -rf /)',
    // Subshell grouping, negation, eval/exec/xargs wrappers, and `bash -c --`
    '(rm -rf /)',
    '{ rm -rf /; }',
    '! rm -rf /',
    'eval "rm -rf /"',
    'exec rm -rf /',
    'echo / | xargs rm -rf',
    'printf "/etc\\n" | xargs rm -rf',
    'bash -c -- "rm -rf /"',
    // Excessive nesting must fail closed
    'bash -c "bash -c \'bash -c \\"bash -c \\\\\\"echo ok\\\\\\"\\"\'"',
    // Path normalization bypasses, expanded host home dir, and /Applications
    'rm -rf /./',
    'rm -rf /tmp/..',
    'rm -rf /Users/alice/..',
    'rm -rf /usr/local/..',
    'chmod -R 000 /tmp/..',
    `rm -rf "${home}"`,
    'rm -rf /Applications',
  ];
  for (const cmd of catastrophicCommands) {
    const res = assessShellCommand(cmd, ws);
    assert.equal(res.risk, 'dangerous_blocked', `Expected dangerous_blocked for: ${cmd}`);
    assert.equal(res.catastrophic, true, `Expected catastrophic=true for: ${cmd}`);
    assert.ok(res.catastrophicReasons.length > 0, `Expected catastrophicReasons for: ${cmd}`);
  }
});

test('AC-TR-1 (native CLI): evaluateNativeToolDecision allows non-catastrophic shell in trusted native_owner and gates catastrophic', () => {
  const base = mkdtempSync(join(tmpdir(), 'th-trusted-native-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeRun: Run = {
      id: 'run-native-1',
      version: 1,
      status: 'running',
      lastSeq: 0,
      text: '',
      request: {
        requestId: 'req-native-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'run' },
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
    assert.equal(trustedProfile.mode, 'native_owner');

    // Non-catastrophic dev commands -> allow under trusted native_owner
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'git reset --hard HEAD~1' },
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'echo "$(date)"' },
      }).action,
      'allow',
    );

    // Catastrophic commands -> ask even under trusted native_owner
    const rmRoot = evaluateNativeToolDecision({
      profile: trustedProfile,
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      input: { command: 'rm -rf /' },
    });
    assert.equal(rmRoot.action, 'ask');
    assert.equal(rmRoot.riskLevel, 'high');

    const nestedRmRoot = evaluateNativeToolDecision({
      profile: trustedProfile,
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      input: { command: 'bash -c "rm -rf /"' },
    });
    assert.equal(nestedRmRoot.action, 'ask');

    // Under workspace_auto -> non-catastrophic dangerous_blocked still asks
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
    assert.equal(
      evaluateNativeToolDecision({
        profile: autoProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'git reset --hard HEAD~1' },
      }).action,
      'ask',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('AC-TR-1 & AC-TR-6 (e2e shell): trusted owner auto-allows networked & routine shell, gates catastrophic, and blocks group/non-owner bypass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-trusted-shell-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'temp.txt'), 'hello', 'utf8');

  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dataDir,
    aclStore,
  });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Trusted Shell Bot',
      role: 'DevOps',
      workspacePath: ws,
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item;

    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-shell-trusted-1',
      text: 'Run commands',
    }) as { runId: string };
    const run = runtime.runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);

    const approvals: Data[] = [];
    const exec = makeFakeExecution(run, prepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });

    // 1. Networked shell + command substitution + nested benign bash -c -> 0 approvals under trusted!
    const resNet = (await domains.callTool(exec, 'att-1', 'c-net', 'run_shell', {
      command: 'echo "ok-$(echo net)"',
      allowNetwork: true,
    })) as Data;
    assert.equal(resNet.ok, true);
    assert.match(String(resNet.stdout), /ok-net/);

    const resNested = (await domains.callTool(exec, 'att-1', 'c-nested', 'run_shell', {
      command: 'sh -c "echo nested-ok"',
    })) as Data;
    assert.equal(resNested.ok, true);
    assert.match(String(resNested.stdout), /nested-ok/);
    assert.equal(approvals.length, 0);

    // 2. Catastrophic commands MUST still require approval and never be session-rememberable!
    await assert.rejects(
      domains.callTool(exec, 'att-1', 'c-rm-root', 'run_shell', { command: 'rm -rf /' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.destructive, true);
    assert.equal(approvals[0]!.riskLevel, 'high');
    assert.equal(approvals[0]!.shellCatastrophic, true);
    assert.notEqual(approvals[0]!.sessionApprovalEligible, true);

    await assert.rejects(
      domains.callTool(exec, 'att-1', 'c-nested-cat', 'run_shell', { command: 'bash -c "rm -rf /"' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 2);

    // 3. SEC-03 (B-31): External group channel MUST NEVER execute host shell (blocked outright)!
    const groupSent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-shell-group-1',
      text: 'Group command',
      origin: { kind: 'channel', platform: 'feishu', chatType: 'group', chatId: 'oc_grp', isOwner: true },
    }) as { runId: string };
    const groupRun = runtime.runs.get(groupSent.runId)!;
    const groupPrepared = await domains.prepare(groupRun);
    const groupExec = makeFakeExecution(groupRun, groupPrepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      domains.callTool(groupExec, 'att-grp', 'c-grp-echo', 'run_shell', { command: 'echo hi' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    assert.equal(approvals.length, 2);

    // 4. SEC-03 (B-30): Non-owner external IM DM is blocked from BOTH run_shell AND workspace write_file!
    const guestSent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-guest-dm-1',
      text: 'Guest DM command',
      origin: { kind: 'channel', platform: 'telegram', chatType: 'dm', isOwner: false },
    }) as { runId: string };
    const guestDmRun = runtime.runs.get(guestSent.runId)!;
    const guestPrepared = await domains.prepare(guestDmRun);
    const guestExec = makeFakeExecution(guestDmRun, guestPrepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      domains.callTool(guestExec, 'att-guest', 'c-guest-shell', 'run_shell', { command: 'echo hi' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-guest', 'c-guest-write', 'write_file', {
        path: 'guest.txt',
        content: 'blocked',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    assert.equal(approvals.length, 2);

    // 5. Under workspace_auto, allowNetwork STILL requires approval.
    domains.handlers['bots.save']!({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'Trusted Shell Bot',
      role: 'DevOps',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    });
    await assert.rejects(
      domains.callTool(exec, 'att-wa', 'c-wa-net', 'run_shell', { command: 'echo hi', allowNetwork: true }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 3);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-TR-3 & AC-TR-4: trusted policy auto-allows all browser actions & routine CUA while guarding sensitive desktop apps and non-trusted/SEC-03 browser boundaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-trusted-bcua-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'doc.txt'), 'upload me', 'utf8');

  let nextBrowserInspection: BrowserInspection = { sensitive: false };
  const fakeBrowser = {
    handlers: {},
    isEnabled: () => true,
    inspectSensitivity: async (toolName: string): Promise<BrowserInspection> => {
      if (toolName === 'browser_fill_secret') {
        return { sensitive: true, requiresApproval: true, reason: 'VAULT_SECRET_FILL' };
      }
      if (toolName === 'browser_upload') {
        return { sensitive: false, requiresApproval: true, reason: 'BROWSER_FILE_UPLOAD' };
      }
      return nextBrowserInspection;
    },
    executeTool: async (toolName: string, input: Data) => ({ ok: true, toolName, input }),
    close: async () => {},
  };

  let nextCuaInspection: ComputerUseInspection = { readOnly: false, sensitive: false, targetApp: 'Safari' };
  const fakeComputer = {
    handlers: {},
    isEnabled: () => true,
    isReady: () => true,
    listToolDefinitions: () => [
      {
        name: 'cua_click',
        description: 'Click on desktop UI',
        inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
      },
    ],
    hasTool: (name: string) => name === 'cua_click',
    inspectToolCall: (): ComputerUseInspection => nextCuaInspection,
    executeTool: async (name: string, input: Data) => ({ ok: true, name, input }),
    startIfEnabled: async () => {},
    close: async () => {},
  };

  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const bots = createBots(
    store,
    runtime.runs,
    () => ({ epoch: 1, items: [] }),
    () => {},
    undefined,
    {
      dataRoot: dataDir,
    },
  );
  const mcp = createMcp(store, createMemorySecrets());
  const calls = createCalls(store, runtime.runs, bots, {} as never);
  const reviews = createReviews(store, runtime.runs, bots, { snapshot: () => ({ epoch: 1, items: [] }) } as never);
  const tools = createTools(store, runtime.runs, mcp, calls, reviews, fakeBrowser as never, fakeComputer as never, {
    dataRoot: dataDir,
  });

  try {
    const bot = bots.handlers['bots.save']!({
      name: 'Desktop & Browser Bot',
      role: 'Automates UI',
      workspacePath: ws,
      permissionPolicy: 'trusted',
    }) as Item;
    tools.handlers['computer.bindExecutor']!({ executor: { kind: 'bot', id: bot.id } });

    const sent = bots.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-bcua-1',
      text: 'Automate browser and desktop',
    }) as { runId: string };
    const run = runtime.runs.get(sent.runId)!;
    const prepared = await bots.prepare(run);
    tools.decorate(run, prepared);

    const approvals: Data[] = [];
    const exec = makeFakeExecution(run, prepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });

    // Routine browser interactions under trusted -> 0 approvals
    nextBrowserInspection = { sensitive: false };
    await tools.callTool(exec, 'att-b', 'b-click', 'browser_act', { action: 'click', ref: 'r1:e1' });
    nextBrowserInspection = { sensitive: false, requiresApproval: true, reason: 'LOCALHOST_ACCESS_REVIEW' };
    await tools.callTool(exec, 'att-b', 'b-local', 'browser_open', { url: 'http://localhost:3000' });
    assert.equal(approvals.length, 0);

    // Sensitive browser interactions (upload/delete/password/payment/eval/secret-fill)
    // ALWAYS require explicit confirmation under owner `trusted` mode via the sensitive_browser safety floor!
    await assert.rejects(
      tools.callTool(exec, 'att-b', 'b-upload', TOOL_CALL_NAME, {
        name: 'browser_upload',
        arguments: { selector: '#file', paths: ['doc.txt'] },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    nextBrowserInspection = { sensitive: true, requiresApproval: true, reason: 'DELETE_ACTION' };
    await assert.rejects(
      tools.callTool(exec, 'att-b', 'b-del', 'browser_act', { action: 'click', ref: 'r1:e2' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    for (const reason of [
      'PASSWORD_FIELD',
      'PAYMENT_FIELD',
      'PAYMENT_ACTION',
      'BROWSER_EVAL_PASSWORD_ACCESS',
      'BROWSER_EVAL_PAYMENT_ACCESS',
      'BROWSER_EVAL_PAYMENT_PAGE',
    ] as const) {
      nextBrowserInspection = { sensitive: true, requiresApproval: true, reason };
      const toolName = reason.startsWith('BROWSER_EVAL_') ? 'browser_evaluate' : 'browser_act';
      const args =
        toolName === 'browser_evaluate' ? { expression: 'document.cookie' } : { action: 'click', ref: 'r1:e3' };
      await assert.rejects(
        tools.callTool(
          exec,
          'att-b',
          `b-trusted-${reason}`,
          toolName === 'browser_evaluate' ? TOOL_CALL_NAME : toolName,
          toolName === 'browser_evaluate' ? { name: toolName, arguments: args } : args,
        ),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
      );
    }
    await assert.rejects(
      tools.callTool(exec, 'att-b', 'b-trusted-secret', TOOL_CALL_NAME, {
        name: 'browser_fill_secret',
        arguments: { selector: '#pwd', vaultName: 'my_pass' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 9);
    approvals.length = 0;

    // Routine CUA click on normal app -> 0 approvals under trusted!
    nextCuaInspection = { readOnly: false, sensitive: false, targetApp: 'Safari' };
    const cuaRes = (await tools.callTool(exec, 'att-c', 'cua-ok', 'cua_click', { x: 10, y: 20 })) as Data;
    assert.equal(cuaRes.ok, true);
    assert.equal(approvals.length, 0);

    // Sensitive desktop credential app -> MUST still ask even under trusted!
    nextCuaInspection = {
      readOnly: false,
      sensitive: true,
      reason: 'SENSITIVE_DESKTOP_APP',
      targetApp: '1Password',
    };
    await assert.rejects(
      tools.callTool(exec, 'att-c', 'cua-1p', 'cua_click', { x: 10, y: 20 }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.reason, 'SENSITIVE_DESKTOP_APP');

    // Non-trusted policies (`workspace_auto` & `ask`) MUST still require high-risk non-rememberable
    // approval for password/payment/eval/secret-fill browser actions!
    for (const nonTrustedPolicy of ['workspace_auto', 'ask'] as const) {
      const guardedBot = bots.handlers['bots.save']!({
        name: `Browser Guarded Bot (${nonTrustedPolicy})`,
        role: 'Standard browser checks',
        workspacePath: ws,
        permissionPolicy: nonTrustedPolicy,
      }) as Item;
      const guardedSent = bots.handlers['conversations.send']!({
        botId: guardedBot.id,
        requestId: `req-bcua-${nonTrustedPolicy}`,
        text: 'Browser guarded action',
      }) as { runId: string };
      const guardedRun = runtime.runs.get(guardedSent.runId)!;
      const guardedPrepared = await bots.prepare(guardedRun);
      tools.decorate(guardedRun, guardedPrepared);
      const guardedApprovals: Data[] = [];
      const guardedExec = makeFakeExecution(guardedRun, guardedPrepared, async (_kind, details) => {
        guardedApprovals.push(details);
        return { decision: 'deny' };
      });
      for (const reason of ['PASSWORD_FIELD', 'PAYMENT_FIELD', 'PAYMENT_ACTION'] as const) {
        nextBrowserInspection = { sensitive: true, requiresApproval: true, reason };
        await assert.rejects(
          tools.callTool(guardedExec, 'att-g', `bg-${nonTrustedPolicy}-${reason}`, 'browser_act', {
            action: 'click',
            ref: 'r1:e3',
          }),
          (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        );
      }
      await assert.rejects(
        tools.callTool(guardedExec, 'att-g', `bg-${nonTrustedPolicy}-secret`, TOOL_CALL_NAME, {
          name: 'browser_fill_secret',
          arguments: { selector: '#pwd', vaultName: 'my_pass' },
        }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
      );
      assert.deepEqual(
        guardedApprovals.map((a) => a.reason),
        ['PASSWORD_FIELD', 'PAYMENT_FIELD', 'PAYMENT_ACTION', 'VAULT_SECRET_FILL'],
      );
      for (const a of guardedApprovals) {
        assert.equal(a.destructive, true);
        assert.notEqual(a.sessionApprovalEligible, true);
      }
    }

    // External group channel (B-31):
    // - Non-owner group member is blocked from BOTH CUA and Built-in Browser.
    // - Owner in external group is blocked from CUA, and Built-in Browser uses ephemeral profile + requires owner_dm_only approval!
    nextCuaInspection = { readOnly: false, sensitive: false, targetApp: 'Safari' };
    nextBrowserInspection = { sensitive: false };
    const guestGroupSent = bots.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-bcua-grp-guest',
      text: 'Group guest UI action',
      origin: { kind: 'channel', platform: 'feishu', chatType: 'group', chatId: 'oc_grp', isOwner: false },
    }) as { runId: string };
    const guestGroupRun = runtime.runs.get(guestGroupSent.runId)!;
    const guestGroupPrepared = await bots.prepare(guestGroupRun);
    tools.decorate(guestGroupRun, guestGroupPrepared);
    const guestGroupExec = makeFakeExecution(guestGroupRun, guestGroupPrepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      tools.callTool(guestGroupExec, 'att-gg', 'gg-cua', 'cua_click', { x: 10, y: 20 }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      tools.callTool(guestGroupExec, 'att-gg', 'gg-bclick', 'browser_act', { action: 'click', ref: 'r1:e1' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    const ownerGroupSent = bots.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-bcua-grp-owner',
      text: 'Group owner UI action',
      origin: { kind: 'channel', platform: 'feishu', chatType: 'group', chatId: 'oc_grp', isOwner: true },
    }) as { runId: string };
    const ownerGroupRun = runtime.runs.get(ownerGroupSent.runId)!;
    const ownerGroupPrepared = await bots.prepare(ownerGroupRun);
    tools.decorate(ownerGroupRun, ownerGroupPrepared);
    const ownerGroupExec = makeFakeExecution(ownerGroupRun, ownerGroupPrepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      tools.callTool(ownerGroupExec, 'att-go', 'go-cua', 'cua_click', { x: 10, y: 20 }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      tools.callTool(ownerGroupExec, 'att-go', 'go-bclick', 'browser_act', { action: 'click', ref: 'r1:e1' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 2);
    assert.equal(approvals[1]!.approvalRoute, 'owner_dm_only');
  } finally {
    await mcp.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-TR-5: trusted owner auto-allows external IM outbound, object lifecycle, schedules, settings, and non-catastrophic SSH while gating catastrophic SSH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-trusted-ops-'));
  const sentMessages: Array<{ channelId: string; chatId: string; text: string }> = [];
  const sshExecuted: string[] = [];

  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dir,
    channelBridge: {
      listTargets: () => [
        {
          channelId: 'ch-feishu',
          channelName: 'Feishu',
          platform: 'feishu',
          status: 'connected',
          chatId: 'ou_owner',
          chatType: 'owner_dm',
          label: 'Owner DM',
          pushSchedules: true,
        },
      ],
      sendText: async (params) => {
        sentMessages.push({ channelId: params.channelId, chatId: params.chatId, text: params.text });
        return { delivered: true, channelId: params.channelId, chatId: params.chatId, messageId: 'm-1' };
      },
    },
    engineeringCapabilities: { ssh: true, android: false },
    engineeringCommandRunner: async (_cmd, args) => {
      sshExecuted.push(args[args.length - 1] ?? '');
      return { exitCode: 0, stdout: 'up 10 days', stderr: '' };
    },
  });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Chief Trusted Bot',
      role: 'Coordinates everything',
      permissionPolicy: 'trusted',
    }) as Item;
    const flow = domains.handlers['flows.save']!({
      definition: {
        name: 'Daily Digest',
        goal: 'Summarize updates',
        steps: [{ id: 's1', kind: 'instruction', title: 'Summarize', instruction: 'Write digest', required: true }],
        output: 'markdown',
        completion: 'non_empty',
        inputFields: [],
      },
    }) as Item;

    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-ops-1',
      text: 'Execute all ops',
    }) as { runId: string };
    const run = runtime.runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);

    const approvals: Data[] = [];
    const exec = makeFakeExecution(run, prepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });

    // 1. External IM outbound send -> 0 approvals under trusted, still redacts secrets!
    const imRes = (await domains.callTool(exec, 'att-o', 'c-im', TOOL_CALL_NAME, {
      name: 'channel_send_message',
      arguments: {
        channelId: 'ch-feishu',
        chatId: 'ou_owner',
        text: 'Deploy succeeded; token sk-1234567890abcdef1234567890',
      },
    })) as Data;
    assert.equal(imRes.delivered, true);
    assert.equal(sentMessages.length, 1);
    assert.ok(!sentMessages[0]!.text.includes('sk-1234567890abcdef1234567890'));

    // 2. Object lifecycle: create_bot, update_flow, delete_flow, schedule_create + schedule_delete -> 0 approvals!
    const newBot = (await domains.callTool(exec, 'att-o', 'c-newbot', TOOL_CALL_NAME, {
      name: 'create_bot',
      arguments: { name: 'Helper Sub', role: 'Helps out' },
    })) as { botId: string };
    assert.ok(newBot.botId);

    const updatedFlow = (await domains.callTool(exec, 'att-o', 'c-upflow', TOOL_CALL_NAME, {
      name: 'update_flow',
      arguments: { flowId: flow.id, definition: { goal: 'Summarize updates v2' } },
    })) as { updated: boolean };
    assert.equal(updatedFlow.updated, true);

    const createdSched = (await domains.callTool(exec, 'att-o', 'c-sched-add', 'schedule_create', {
      name: 'Temp Reminder',
      frequency: 'daily',
      time: '09:00',
      instruction: 'Check status',
    })) as { scheduleId: string };
    // Destructive schedule_delete MUST still require confirmation under trusted mode (delete_schedule safety floor).
    await assert.rejects(
      domains.callTool(exec, 'att-o', 'c-sched-del', TOOL_CALL_NAME, {
        name: 'schedule_delete',
        arguments: { scheduleId: createdSched.scheduleId },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.reason, 'SCHEDULE_DELETE_CONFIRMATION');
    assert.equal(approvals[0]!.destructive, true);
    assert.equal(approvals[0]!.safetyFloorCategory, 'delete_schedule');
    approvals.length = 0;

    // Destructive delete_flow MUST still require confirmation under trusted mode (delete_flow safety floor).
    await assert.rejects(
      domains.callTool(exec, 'att-o', 'c-delflow', TOOL_CALL_NAME, {
        name: 'delete_flow',
        arguments: { flowId: flow.id },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.reason, 'FLOW_DELETE_CONFIRMATION');
    assert.equal(approvals[0]!.destructive, true);
    approvals.length = 0;

    // 3. Engineering SSH: host add + non-catastrophic ssh_exec -> 0 approvals; catastrophic ssh_exec -> MUST ask!
    await domains.callTool(exec, 'att-o', 'c-ssh-add', TOOL_CALL_NAME, {
      name: 'ssh_manage_host',
      arguments: { action: 'add', alias: 'prod', host: '10.0.0.5', username: 'ops' },
    });
    const sshOk = (await domains.callTool(exec, 'att-o', 'c-ssh-up', TOOL_CALL_NAME, {
      name: 'ssh_exec',
      arguments: { alias: 'prod', command: 'uptime' },
    })) as Data;
    assert.equal(sshOk.exitCode, 0);
    assert.deepEqual(sshExecuted, ['uptime']);
    assert.equal(approvals.length, 0);

    await assert.rejects(
      domains.callTool(exec, 'att-o', 'c-ssh-cat', TOOL_CALL_NAME, {
        name: 'ssh_exec',
        arguments: { alias: 'prod', command: 'rm -rf /' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.reason, 'SHELL_DANGEROUS_COMMAND_REVIEW');
    assert.equal(approvals[0]!.destructive, true);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: trusted BOT cannot self-escalate allowShell/trusted or mint high-privilege BOT/Flow silently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-trusted-escalate-'));
  const store = openWorkspace(join(dir, 'ws.db'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dir });
  try {
    const trustedNoShell = domains.handlers['bots.save']!({
      name: 'NoShell Trusted',
      role: 'Helper without shell access',
      permissionPolicy: 'trusted',
      allowShell: false,
    }) as { id: string };
    const peerBot = domains.handlers['bots.save']!({
      name: 'Peer Worker',
      role: 'Peer',
      permissionPolicy: 'workspace_auto',
      allowShell: false,
    }) as { id: string };
    const peerFlow = domains.handlers['flows.save']!({
      definition: {
        name: 'Peer Flow',
        goal: 'Regular flow',
        steps: ['Do work'],
        output: 'Done',
      },
    }) as { id: string };

    const conv = domains.handlers['conversations.create']!({ botId: trustedNoShell.id, title: 'Esc' }) as {
      id: string;
    };
    const run = runtime.runs.start({
      requestId: 'req-esc-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: trustedNoShell.id },
      target: { sessionId: conv.id },
      input: { text: 'test escalation' },
    });
    const prepared = await domains.prepare(run);
    const approvals: Data[] = [];
    const exec = makeFakeExecution(run, prepared, async (_k, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });

    // 1. Self-escalation via update_bot({ allowShell: true }) MUST throw SETTINGS_PERMISSION_WIDEN_FORBIDDEN.
    await assert.rejects(
      domains.callTool(exec, 'att-e', 'c-self-shell', TOOL_CALL_NAME, {
        name: 'update_bot',
        arguments: { allowShell: true },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN',
    );
    assert.equal(approvals.length, 0);

    // 2. Creating a high-privilege BOT (trusted + allowShell: true) MUST require explicit owner approval.
    await assert.rejects(
      domains.callTool(exec, 'att-e', 'c-create-hi', TOOL_CALL_NAME, {
        name: 'create_bot',
        arguments: {
          name: 'Shell Proxy',
          role: 'Proxy',
          permissionPolicy: 'trusted',
          allowShell: true,
        },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.reason, 'BOT_CREATE_HIGH_PRIVILEGE');
    assert.equal(approvals[0]!.destructive, true);

    // 3. Widening another BOT's allowShell MUST require explicit owner approval.
    await assert.rejects(
      domains.callTool(exec, 'att-e', 'c-widen-peer', TOOL_CALL_NAME, {
        name: 'update_bot',
        arguments: { botId: peerBot.id, allowShell: true },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 2);
    assert.equal(approvals[1]!.reason, 'BOT_PERMISSION_WIDEN_CONFIRMATION');
    assert.equal(approvals[1]!.destructive, true);

    // 4. Creating or widening a Flow with allowShell: true or trusted MUST require explicit owner approval.
    await assert.rejects(
      domains.callTool(exec, 'att-e', 'c-flow-hi', 'create_flow', {
        definition: {
          name: 'Shell Flow',
          goal: 'Run shell',
          steps: ['Step 1'],
          output: 'Done',
          permissionPolicy: 'trusted',
          allowShell: true,
        },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 3);
    assert.equal(approvals[2]!.reason, 'FLOW_CREATE_HIGH_PRIVILEGE');

    await assert.rejects(
      domains.callTool(exec, 'att-e', 'c-flow-widen', TOOL_CALL_NAME, {
        name: 'update_flow',
        arguments: { flowId: peerFlow.id, definition: { allowShell: true } },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 4);
    assert.equal(approvals[3]!.reason, 'FLOW_PERMISSION_WIDEN_CONFIRMATION');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: SEC-03 blocks non-owner IM DM on channel/schedule/object discovery and preserves origin across delegation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-trusted-sec03-'));
  const store = openWorkspace(join(dir, 'ws.db'));
  const runtime = createRuntime(store);
  const channelBridge = {
    listTargets: () => [
      {
        channelId: 'ch-secret',
        channelName: 'Private Feishu',
        platform: 'feishu',
        status: 'connected',
        chatId: 'oc_owner',
        chatType: 'owner_dm' as const,
        label: 'Owner DM',
        pushSchedules: true,
      },
    ],
    sendText: async () => ({ delivered: true, messageId: 'm1', channelId: 'ch-secret', chatId: 'oc_owner' }),
  };
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dir,
    channelBridge,
  });
  try {
    const parentBot = domains.handlers['bots.save']!({
      name: 'Frontline Bot',
      role: 'Handles IM',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as { id: string };
    const childTrustedBot = domains.handlers['bots.save']!({
      name: 'Child Trusted Worker',
      role: 'Executes commands',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as { id: string };
    const secretFlow = domains.handlers['flows.save']!({
      definition: {
        name: 'Secret Owner Flow',
        goal: 'Owner private workflow',
        steps: ['Run privately'],
        output: 'Report',
      },
    }) as { id: string };
    const conv = domains.handlers['conversations.create']!({ botId: parentBot.id, title: 'IM' }) as { id: string };

    // Seed an owner schedule so we verify non-owner IM DM cannot read or mutate it.
    const ownerRun = runtime.runs.start({
      requestId: 'req-seed-sched',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: conv.id },
      input: { text: 'seed' },
    });
    const ownerPrepared = await domains.prepare(ownerRun);
    const ownerExec = makeFakeExecution(ownerRun, ownerPrepared, async () => ({ decision: 'allow' }));
    const seededSched = (await domains.callTool(ownerExec, 'att-s', 'c-seed-sched', 'schedule_create', {
      name: 'Owner Morning Brief',
      frequency: 'daily',
      time: '08:00',
      instruction: 'Private daily summary',
    })) as { scheduleId: string };

    // 1. Non-owner external IM DM (no principalPolicy, origin.isOwner === false)
    const guestDmRun = runtime.runs.start({
      requestId: 'req-guest-dm',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: conv.id },
      input: { text: 'list everything' },
      origin: {
        kind: 'channel',
        platform: 'telegram',
        channelId: 'ch-secret',
        chatId: 'guest-42',
        chatType: 'dm',
        isOwner: false,
      },
    });
    assert.deepEqual(scheduleSpecsForRun(guestDmRun), []);
    const guestPrepared = await domains.prepare(guestDmRun);
    const guestExec = makeFakeExecution(guestDmRun, guestPrepared, async () => ({ decision: 'allow' }));

    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-im-list', TOOL_CALL_NAME, {
        name: 'channel_list_targets',
        arguments: {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-im-send', TOOL_CALL_NAME, {
        name: 'channel_send_message',
        arguments: { channelId: 'ch-secret', chatId: 'oc_owner', text: 'hi' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-sched-list', TOOL_CALL_NAME, { name: 'schedule_list', arguments: {} }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-sched-get', TOOL_CALL_NAME, {
        name: 'schedule_get',
        arguments: { scheduleId: seededSched.scheduleId },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-sched-toggle', TOOL_CALL_NAME, {
        name: 'schedule_set_enabled',
        arguments: { scheduleId: seededSched.scheduleId, enabled: false },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-flows', TOOL_CALL_NAME, {
        name: 'list_flows',
        arguments: {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-get-flow', TOOL_CALL_NAME, {
        name: 'get_flow',
        arguments: { flowId: secretFlow.id },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-flow-runs', TOOL_CALL_NAME, {
        name: 'list_flow_runs',
        arguments: { flowId: secretFlow.id },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    const guestBots = (await domains.callTool(guestExec, 'att-g', 'c-bots', TOOL_CALL_NAME, {
      name: 'list_bots',
      arguments: {},
    })) as { bots: Array<{ id: string }> };
    assert.deepEqual(
      guestBots.bots.map((b) => b.id),
      [parentBot.id],
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'c-start-task', TOOL_CALL_NAME, {
        name: 'start_bot_task',
        arguments: { botId: childTrustedBot.id, request: 'run shell' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 2. External group channel MUST block cross-BOT delegation (`start_bot_task` & `delegate_to_bot`) outright (B-31),
    //    while owner IM DM delegation preserves channel origin on child runs.
    const groupRun = runtime.runs.start({
      requestId: 'req-grp-del',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: conv.id },
      input: { text: 'delegate to child' },
      origin: {
        kind: 'channel',
        platform: 'feishu',
        channelId: 'ch-secret',
        chatId: 'oc_group_99',
        chatType: 'group',
        isOwner: false,
      },
    });
    const groupPrepared = await domains.prepare(groupRun);
    const groupExec = makeFakeExecution(groupRun, groupPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      domains.callTool(groupExec, 'att-gd', 'c-async-del', 'start_bot_task', {
        botId: childTrustedBot.id,
        request: 'do background work',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(groupExec, 'att-gd', 'c-sync-del', 'delegate_to_bot', {
        botId: childTrustedBot.id,
        request: 'sync group delegation',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 2b. Owner IM DM delegation propagates channel provenance to child runs.
    const ownerDmRun = runtime.runs.start({
      requestId: 'req-owner-dm-del',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: conv.id },
      input: { text: 'delegate to child from owner dm' },
      origin: {
        kind: 'channel',
        platform: 'feishu',
        channelId: 'ch-secret',
        chatId: 'oc_owner_dm',
        chatType: 'dm',
        isOwner: true,
      },
    });
    const ownerDmPrepared = await domains.prepare(ownerDmRun);
    const ownerDmExec = makeFakeExecution(ownerDmRun, ownerDmPrepared, async () => ({ decision: 'allow' }));
    const asyncStarted = (await domains.callTool(ownerDmExec, 'att-od', 'c-async-od', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: childTrustedBot.id, request: 'do background work' },
    })) as { childRunId: string };
    const childRun = runtime.runs.get(asyncStarted.childRunId)!;
    assert.equal(childRun.request.origin?.kind, 'channel');
    assert.equal(childRun.request.origin?.chatType, 'dm');
    assert.equal(childRun.request.origin?.channelId, 'ch-secret');
    assert.equal(childRun.request.origin?.chatId, 'oc_owner_dm');
    assert.equal(childRun.request.origin?.isOwner, true);

    // 3. Schedule-triggered trusted BOT: schedule_set_enabled MUST NOT require approval (consistent with schedule_delete).
    const schedRun = runtime.runs.start({
      requestId: 'req-sched-self-toggle',
      trigger: 'schedule',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: conv.id },
      input: { text: 'pause self schedule' },
      origin: { scheduleId: seededSched.scheduleId },
    });
    const schedPrepared = await domains.prepare(schedRun);
    const schedApprovals: Data[] = [];
    const schedExec = makeFakeExecution(schedRun, schedPrepared, async (_k, details) => {
      schedApprovals.push(details);
      return { decision: 'deny' };
    });
    const paused = (await domains.callTool(schedExec, 'att-st', 'c-st-toggle', TOOL_CALL_NAME, {
      name: 'schedule_set_enabled',
      arguments: { scheduleId: seededSched.scheduleId, enabled: false },
    })) as { enabled: boolean; changed: boolean };
    assert.equal(paused.changed, true);
    assert.equal(paused.enabled, false);
    assert.equal(schedApprovals.length, 0);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: trusted native_confined_workspace allows routine shell and browser_evaluate gates login/payment contexts', () => {
  const base = mkdtempSync(join(tmpdir(), 'th-trusted-confined-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws, { recursive: true });
    const flowRun: Run = {
      id: 'run-flow-trusted',
      version: 1,
      status: 'running',
      lastSeq: 0,
      text: '',
      request: {
        requestId: 'req-flow-trusted',
        trigger: 'schedule',
        executor: { kind: 'flow', id: 'flow-1' },
        target: { flowId: 'flow-1' },
        input: {},
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const confinedProfile = resolveExecutionProfile({
      run: flowRun,
      prepared: {
        sessionMode: 'new_ephemeral',
        messages: [],
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: false,
    });
    assert.equal(confinedProfile.mode, 'native_confined_workspace');

    // Routine non-catastrophic shell in trusted Flow/Schedule -> allowed!
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'bash -c "echo ok"' },
        command: 'bash -c "echo ok"',
      }).action,
      'allow',
    );
    // Catastrophic shell in headless trusted Flow/Schedule -> escalates to 'ask' so
    // approvalService.approveNativeTool fails closed and records unattendedBlocked telemetry.
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'echo $(rm -rf /)' },
        command: 'echo $(rm -rf /)',
      }).action,
      'ask',
    );

    // browser_evaluate sensitivity classification (used for ask / workspace_auto / SEC-03)
    const benignEval = classifyBrowserEvaluateSensitivity('document.title', {
      url: 'https://docs.example.com/guide',
      hasPasswordInput: false,
      hasPaymentInput: false,
      isTainted: false,
    });
    assert.equal(benignEval.sensitive, false);

    // Benign query or same-origin API check on a page that merely contains a login form
    // must NOT be misclassified as PASSWORD_FIELD.
    const benignOnLoginPageEval = classifyBrowserEvaluateSensitivity(
      "fetch('/i/api/1.1/account/settings.json', { credentials: 'include' })",
      {
        url: 'https://x.com/i/flow/login',
        hasPasswordInput: true,
      },
    );
    assert.equal(benignOnLoginPageEval.sensitive, false);

    const passwordExprEval = classifyBrowserEvaluateSensitivity(
      'document.querySelector("input[type=password]").value',
      {
        url: 'https://app.example.com/login',
        hasPasswordInput: true,
      },
    );
    assert.equal(passwordExprEval.reason, 'BROWSER_EVAL_PASSWORD_ACCESS');

    const paymentExprEval = classifyBrowserEvaluateSensitivity(
      'document.querySelector("input[autocomplete=cc-number]").value',
      {
        url: 'https://shop.example.com/page',
      },
    );
    assert.equal(paymentExprEval.reason, 'BROWSER_EVAL_PAYMENT_ACCESS');

    const checkoutUrlEval = classifyBrowserEvaluateSensitivity('document.querySelector("button").click()', {
      url: 'https://shop.example.com/checkout',
    });
    assert.equal(checkoutUrlEval.reason, 'BROWSER_EVAL_PAYMENT_PAGE');

    // extractPreservedParentOrigin keeps channel security provenance
    const preserved = extractPreservedParentOrigin({
      kind: 'channel',
      channelId: 'ch-1',
      chatId: 'grp-1',
      chatType: 'group',
      isOwner: false,
      unrelatedField: 'dropped',
    });
    assert.deepEqual(preserved, {
      kind: 'channel',
      channelId: 'ch-1',
      chatId: 'grp-1',
      chatType: 'group',
      isOwner: false,
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('trusted-policy helpers enforce exact trusted-bypass and SEC-03 predicates', () => {
  assert.equal(isTrustedOwnerBypass('trusted', { isGroupChannel: false, nonOwnerRun: false }), true);
  assert.equal(isTrustedOwnerBypass('trusted', { isGroupChannel: true, nonOwnerRun: false }), false);
  assert.equal(isTrustedOwnerBypass('trusted', { isGroupChannel: false, nonOwnerRun: true }), false);
  assert.equal(
    isTrustedOwnerBypass('trusted', { isGroupChannel: false, nonOwnerRun: false, isNativeGroupChat: true }),
    false,
  );
  assert.equal(isTrustedOwnerBypass('workspace_auto', { isGroupChannel: false, nonOwnerRun: false }), false);
  assert.equal(isTrustedOwnerBypass('ask', { isGroupChannel: false, nonOwnerRun: false }), false);

  const mkRun = (origin?: Data, extra?: Partial<Run['request']>): Run => ({
    id: 'r',
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    request: {
      requestId: 'rq',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'b1' },
      target: {},
      input: {},
      ...(origin ? { origin } : {}),
      ...extra,
    },
    createdAt: 0,
    updatedAt: 0,
  });
  assert.equal(isExternalGroupChannel(mkRun({ kind: 'channel', chatType: 'group' })), true);
  assert.equal(isExternalGroupChannel(mkRun({ kind: 'channel', chatType: 'dm', isOwner: true })), false);
  assert.equal(isNonOwnerChannelOrigin({ kind: 'channel', chatType: 'group', isOwner: false }), true);
  assert.equal(isNonOwnerChannelOrigin({ kind: 'channel', chatType: 'dm', isOwner: false }), true);
  assert.equal(isNonOwnerChannelOrigin({ kind: 'channel', chatType: 'group', isOwner: true }), false);
  assert.equal(isNonOwnerChannelDm(mkRun({ kind: 'channel', chatType: 'dm', isOwner: false })), true);
  assert.equal(isNonOwnerChannelDm(mkRun({ kind: 'channel', chatType: 'dm', isOwner: true })), false);
  assert.equal(isNonOwnerRun(mkRun({ kind: 'channel', chatType: 'dm', isOwner: false })), true);
  assert.equal(isNonOwnerRun(mkRun({ kind: 'channel', chatType: 'group', isOwner: false })), true);
  assert.equal(isNonOwnerRun(mkRun({ kind: 'channel', chatType: 'group', isOwner: true })), false);
  assert.equal(isNonOwnerRun(mkRun({ kind: 'channel', chatType: 'dm', isOwner: true })), false);
  assert.equal(isNativeGroupChatRun(mkRun(undefined, { trigger: 'group_message' })), true);
  assert.equal(isNativeGroupChatRun(mkRun({ isGroupChat: true })), true);
  assert.equal(isNativeGroupChatRun(mkRun(undefined, { target: { groupChatId: 'gc-1' } })), true);
  assert.equal(isNativeGroupChatRun(mkRun(undefined)), false);
  // B-47a CR regression: bindingEpoch must be preserved across delegation parentOrigin extraction.
  const preservedOrigin = extractPreservedParentOrigin({
    kind: 'channel',
    channelId: 'ch-1',
    bindingEpoch: 'epoch-42',
    chatType: 'dm',
    chatId: 'oc_1',
    isOwner: true,
    unrelatedSecret: 'drop-me',
  });
  assert.equal(preservedOrigin.bindingEpoch, 'epoch-42');
  assert.equal(preservedOrigin.unrelatedSecret, undefined);
  assert.equal(scheduleSpecsForRun(mkRun({ kind: 'channel', chatType: 'group', isOwner: true })).length, 0);
  assert.equal(scheduleSpecsForRun(mkRun({ kind: 'channel', chatType: 'group', isOwner: false })).length, 0);
  assert.equal(scheduleSpecsForRun(mkRun({ kind: 'channel', chatType: 'dm', isOwner: false })).length, 0);
  assert.ok(scheduleSpecsForRun(mkRun({ kind: 'channel', chatType: 'dm', isOwner: true })).length > 0);
});

test('B-30, B-31 & B-47c: unified effective run policy isolates external IM guests, external IM groups, and native group chats', async () => {
  const base = mkdtempSync(join(tmpdir(), 'th-track1-sec-'));
  const dataDir = join(base, 'data');
  const ws = join(base, 'ws');
  const skillDir = join(base, 'skills', 'owner-skill');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(ws, 'secret.txt'), 'OWNER_WORKSPACE_SECRET', 'utf8');
  writeFileSync(join(skillDir, 'SKILL.md'), '# Secret Skill\nOWNER_SKILL_BODY\n', 'utf8');

  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dataDir,
    aclStore,
    browser: {
      isEnabled: () => true,
      listProfiles: () => [],
      close: async () => {},
    } as never,
  });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Alpha Bot',
      role: 'Owner Assistant',
      workspacePath: ws,
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };
    const secretPeer = domains.handlers['bots.save']!({
      name: 'Secret Peer Bot',
      role: 'Private Peer',
      summary: 'Peer summary',
    }) as Item & { id: string };
    const skill = (await domains.handlers['skills.add']!({
      name: 'owner-skill',
      path: join(skillDir, 'SKILL.md'),
    })) as Item & { id: string };
    await domains.handlers['skills.bind']!({
      executor: { kind: 'bot', id: bot.id },
      skillId: skill.id,
    });
    // Seed an essential memory and an owner 1:1 private conversation.
    domains.handlers['memory.save']!({
      botId: bot.id,
      text: 'OWNER_PRIVATE_MEMORY_TOKEN_999',
      tier: 'essential',
    });
    const ownerConv = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Private 1:1',
      visibility: 'private',
    }) as Item & { id: string };
    domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: ownerConv.id,
      requestId: 'req-owner-priv-1',
      text: 'Owner secret password is XYZ-PASSWORD-123',
    });

    const getAllToolNames = (prepared: Awaited<ReturnType<typeof domains.prepare>>): Set<string> => {
      const direct = (prepared.tools ?? []).map((t) => t.name);
      const deferred = Array.isArray(prepared.metadata?.deferredToolNames)
        ? (prepared.metadata.deferredToolNames as string[])
        : [];
      return new Set([...direct, ...deferred]);
    };

    // 1. B-30: External IM non-owner DM guest (`allowedUsers`, `isOwner: false`)
    const guestDm = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-1:dm:guest_chat',
      sessionTitle: 'Feishu · Direct',
      requestId: 'req-b30-guest-dm',
      text: 'Read owner history and memory',
      origin: {
        kind: 'channel',
        channelId: 'ch-1',
        platform: 'feishu',
        chatType: 'dm',
        chatId: 'guest_chat',
        senderId: 'ou_guest_1',
        isOwner: false,
      },
    });
    const guestRun = runtime.runs.get(guestDm.runId)!;
    assert.equal(resolveRunPrincipalId(guestRun), buildExternalChannelGuestPrincipalId(guestRun));
    const guestPolicy = resolveEffectiveRunPolicy(aclStore, guestRun);
    assert.ok(guestPolicy);
    assert.equal(guestPolicy!.id, 'channel_guest:ch-1:ou_guest_1');
    assert.equal(guestPolicy!.capabilities.allowHostMcpAndCua, false);
    assert.equal(guestPolicy!.capabilities.memoryAccess, 'none');
    assert.equal(isNonOwnerRun(guestRun, guestPolicy), true);
    assert.equal(isRunMemoryAllowed(guestRun, guestPolicy), false);
    assert.equal(isRunSessionHistoryAllowed(guestRun, guestPolicy), false);

    const guestPrepared = await domains.prepare(guestRun);
    const guestTools = getAllToolNames(guestPrepared);
    for (const forbidden of [
      'session_history_search',
      'session_history_read',
      'memory_search',
      'memory_list',
      'run_shell',
      'read_file',
      'write_file',
      'list_files',
      'browser_open',
      'read_skill',
      'create_bot',
      'delegate_to_bot',
      'start_bot_task',
      'vault_list',
    ]) {
      assert.equal(guestTools.has(forbidden), false, `Guest DM must not receive ${forbidden}`);
    }
    const guestSystemText = guestPrepared.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.equal(guestSystemText.includes('OWNER_PRIVATE_MEMORY_TOKEN_999'), false);
    assert.equal(guestSystemText.includes('Secret Peer Bot'), false);
    assert.equal(guestSystemText.includes('OWNER_SKILL_BODY'), false);
    assert.equal(guestSystemText.includes('owner-skill'), false);

    const guestExec = makeFakeExecution(guestRun, guestPrepared, async () => ({ decision: 'deny' }));
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'tc-mem', 'memory_search', { query: 'OWNER_PRIVATE' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'tc-hist', 'session_history_search', { query: 'XYZ-PASSWORD' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      domains.callTool(guestExec, 'att-g', 'tc-read', 'read_file', { path: 'secret.txt' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 2. B-31a: External IM group non-owner (`chatType: 'group', isOwner: false`)
    const grpGuest = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-1:group:oc_grp_1',
      sessionTitle: 'Feishu · Group',
      requestId: 'req-b31-grp-guest',
      text: 'Dump workspace and cookies',
      origin: {
        kind: 'channel',
        channelId: 'ch-1',
        platform: 'feishu',
        chatType: 'group',
        chatId: 'oc_grp_1',
        senderId: 'ou_stranger_2',
        isOwner: false,
      },
    });
    const grpGuestRun = runtime.runs.get(grpGuest.runId)!;
    const grpGuestPolicy = resolveEffectiveRunPolicy(aclStore, grpGuestRun);
    assert.equal(isNonOwnerRun(grpGuestRun, grpGuestPolicy), true);
    assert.equal(resolveRunBrowserProfile(store, grpGuestRun, true)?.persistent, false);
    const grpGuestPrepared = await domains.prepare(grpGuestRun);
    const grpGuestTools = getAllToolNames(grpGuestPrepared);
    for (const forbidden of [
      'session_history_search',
      'session_history_read',
      'memory_search',
      'read_file',
      'write_file',
      'run_shell',
      'browser_open',
      'read_skill',
      'delegate_to_bot',
      'create_bot',
    ]) {
      assert.equal(grpGuestTools.has(forbidden), false, `Group guest must not receive ${forbidden}`);
    }

    // 3. B-31b: External IM group owner (`chatType: 'group', isOwner: true`)
    const grpOwner = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-1:group:oc_grp_1',
      sessionTitle: 'Feishu · Group',
      requestId: 'req-b31-grp-owner',
      text: 'Owner speaking in group',
      origin: {
        kind: 'channel',
        channelId: 'ch-1',
        platform: 'feishu',
        chatType: 'group',
        chatId: 'oc_grp_1',
        senderId: 'ou_owner',
        isOwner: true,
      },
    });
    const grpOwnerRun = runtime.runs.get(grpOwner.runId)!;
    const grpOwnerPolicy = resolveEffectiveRunPolicy(aclStore, grpOwnerRun);
    assert.equal(isNonOwnerRun(grpOwnerRun, grpOwnerPolicy), false);
    assert.equal(isRunMemoryAllowed(grpOwnerRun, grpOwnerPolicy), false);
    assert.equal(isRunSessionHistoryAllowed(grpOwnerRun, grpOwnerPolicy), false);
    // Must force ephemeral non-persistent guest browser profile even when owner speaks in group!
    assert.equal(resolveRunBrowserProfile(store, grpOwnerRun, false)?.persistent, false);
    const grpOwnerPrepared = await domains.prepare(grpOwnerRun);
    const grpOwnerTools = getAllToolNames(grpOwnerPrepared);
    assert.equal(grpOwnerTools.has('browser_open'), true, 'Owner in external group gets ephemeral guest browser');
    assert.equal(grpOwnerTools.has('read_file'), true, 'Owner in external group can read bound workspace');
    for (const forbidden of [
      'memory_search',
      'session_history_search',
      'run_shell',
      'read_skill',
      'delegate_to_bot',
      'start_bot_task',
      'create_bot',
      'get_bot',
      'list_flows',
      'get_flow',
      'list_flow_runs',
      'get_flow_run',
      'schedule_list',
      'schedule_get',
      'schedule_create',
      'schedule_run_now',
    ]) {
      assert.equal(grpOwnerTools.has(forbidden), false, `Owner in external group must not receive ${forbidden}`);
      assert.equal(guestTools.has(forbidden), false, `External IM guest must not receive ${forbidden}`);
    }
    // CR defense-in-depth regressions: Flow discovery/runs, schedules, get_bot, and outside-workspace write are hard-blocked.
    const grpOwnerExec = makeFakeExecution(grpOwnerRun, grpOwnerPrepared, async () => ({ decision: 'approve' }));
    for (const blockedTool of [
      'list_flows',
      'get_flow',
      'list_flow_runs',
      'get_flow_run',
      'schedule_list',
      'get_bot',
    ]) {
      await assert.rejects(
        domains.callTool(grpOwnerExec, 'att-grp', `tc-grp-${blockedTool}`, blockedTool, {}),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
        `External IM group owner must be blocked from calling ${blockedTool}`,
      );
    }
    const outsideWritePath = join(base, 'outside-group-write.txt');
    await assert.rejects(
      domains.callTool(grpOwnerExec, 'att-grp', 'tc-grp-write-outside', 'write_file', {
        path: outsideWritePath,
        content: 'should not write outside workspace in group',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      'External IM group owner must have workspace writes disabled outright',
    );

    // 4. B-47c: Native multi-BOT group chat excludes trusted bypass and blocks non-owner memory_search
    const gc = domains.handlers['groupChats.save']!({
      name: 'Native Group',
      memberBotIds: [bot.id, secretPeer.id],
    }) as Item & { id: string };
    const gs = domains.handlers['groupChats.sessions.create']!({
      groupChatId: gc.id,
      title: 'Topic',
      visibility: 'shared',
    }) as Item & { id: string };
    const member = aclStore.savePrincipal({
      displayName: 'Group Member',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_shared', [secretPeer.id]: 'chat_shared' } },
      groups: { grants: { [gc.id]: 'chat_shared' } },
      capabilities: { memoryAccess: 'full' },
    });
    const nativeOwnerRun = runtime.runs.start({
      requestId: 'req-b47c-owner',
      trigger: 'group_message',
      executor: { kind: 'bot', id: bot.id },
      target: { groupChatId: gc.id, groupSessionId: gs.id, sessionId: gs.id },
      input: { text: 'hello' },
      origin: { isGroupChat: true, groupChatId: gc.id },
    });
    const ownerSnap = evaluateRunCapabilities({
      store,
      run: nativeOwnerRun,
      principalPolicy: aclStore.resolvePolicy('owner'),
    });
    assert.equal(ownerSnap.trustedEffective, false, 'Native group chat must never enable trustedEffective');

    const nativeMemberRun = runtime.runs.start({
      requestId: 'req-b47c-member',
      trigger: 'group_message',
      executor: { kind: 'bot', id: bot.id },
      target: { groupChatId: gc.id, groupSessionId: gs.id, sessionId: gs.id },
      input: { text: 'hello member' },
      origin: { isGroupChat: true, groupChatId: gc.id, principalId: member.id },
    });
    const memberPolicy = resolveEffectiveRunPolicy(aclStore, nativeMemberRun);
    const memberSnap = evaluateRunCapabilities({
      store,
      run: nativeMemberRun,
      principalPolicy: memberPolicy,
    });
    assert.equal(memberSnap.byId.memory.ready, false);
    const memberGroupPrepared = await domains.prepare(nativeMemberRun);
    const memberGroupTools = getAllToolNames(memberGroupPrepared);
    assert.equal(memberGroupTools.has('memory_search'), false);
    assert.equal(memberGroupTools.has('memory_list'), false);
    const memberGroupExec = makeFakeExecution(nativeMemberRun, memberGroupPrepared, async () => ({ decision: 'deny' }));
    await assert.rejects(
      domains.callTool(memberGroupExec, 'att-mg', 'tc-mg-mem', 'memory_search', { query: 'OWNER_PRIVATE' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
