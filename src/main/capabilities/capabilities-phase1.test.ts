import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Models } from '../../shared/host';
import {
  buildExecutorInspectorRoutePath,
  isValidExecutorInspectorRoutePath,
  parseExecutorInspectorRoutePath,
} from '../../shared/settings-places';
import { formatToolErrorPayload, formatToolErrorText } from '../../shared/tool-errors';
import { createDomains } from '../domains';
import { TOOL_CALL_NAME } from '../domains/tool-registry';
import { evaluateNativeToolDecision, resolveExecutionProfile } from '../models/execution-profile';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  assembleBotSystemContext,
  assembleFlowSystemContext,
  buildGroupBotCapabilityBlocks,
  formatCapabilityTurnDelta,
} from '../context/assemblers';
import { searchControlCatalog } from './control-search';
import { detectDesktopInputShellBypass } from './desktop-input-guard';
import { evaluateRunCapabilities } from './evaluate-run';
import { CAPABILITY_SPECS, evaluateCapabilities, type CapabilityEvaluationContext } from './registry';

function baseCapabilityCtx(overrides?: Partial<CapabilityEvaluationContext>): CapabilityEvaluationContext {
  return {
    executorKind: 'bot',
    executorId: 'bot-1',
    trigger: 'bot_message',
    permissionPolicy: 'workspace_auto',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: true,
    hasWorkspaceRead: true,
    hasWorkspaceWrite: true,
    hasRunOutputDir: false,
    allowShell: true,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: true,
    browserProfileAvailable: true,
    computerUse: {
      enabled: false,
      installed: false,
      running: false,
      optedOutForExecutor: false,
      platform: 'darwin',
    },
    engineeringCapabilities: { ssh: false, android: false },
    platform: 'darwin',
    ...overrides,
  };
}

test('CapabilityRegistry evaluates all 15 capabilities, fixLinks, and deterministic fingerprint', () => {
  const snapDisabled = evaluateCapabilities(baseCapabilityCtx());
  assert.equal(snapDisabled.capabilities.length, CAPABILITY_SPECS.length);
  assert.equal(snapDisabled.byId.computer_use.status, 'disabled_globally');
  assert.deepEqual(snapDisabled.byId.computer_use.fixLink, {
    scope: 'settings',
    page: 'browser',
    target: 'local.computerUse',
  });
  assert.equal(snapDisabled.byId.ssh.status, 'disabled_globally');
  assert.deepEqual(snapDisabled.byId.ssh.fixLink, {
    scope: 'settings',
    page: 'permissions',
    target: 'permissions.sshTools',
  });

  const snapMissingPerm = evaluateCapabilities(
    baseCapabilityCtx({
      computerUse: {
        enabled: true,
        installed: true,
        running: true,
        optedOutForExecutor: false,
        platform: 'darwin',
        permissions: { screenRecording: 'denied', accessibility: 'granted' },
      },
    }),
  );
  assert.equal(snapMissingPerm.byId.computer_use.status, 'missing_os_permission');
  assert.deepEqual(snapMissingPerm.byId.computer_use.missingOsPermissions, ['screenRecording']);
  assert.notEqual(snapMissingPerm.fingerprint, snapDisabled.fingerprint);

  const snapReady = evaluateCapabilities(
    baseCapabilityCtx({
      computerUse: {
        enabled: true,
        installed: true,
        running: true,
        optedOutForExecutor: false,
        platform: 'darwin',
        permissions: { screenRecording: 'granted', accessibility: 'granted' },
      },
    }),
  );
  assert.equal(snapReady.byId.computer_use.ready, true);
  assert.equal(snapReady.byId.computer_use.status, 'ready');
  assert.equal(snapReady.byId.computer_use.systemSkillId, 'tidehand-computer-use');
});

test('assembleBotSystemContext enforces signal-gated blocks, workspace-less state visibility, and turn delta', () => {
  const snapNoWs = evaluateCapabilities(
    baseCapabilityCtx({
      workspaceBound: false,
      hasWorkspaceRead: false,
      hasWorkspaceWrite: false,
      allowShell: false,
      browserEnabled: false,
      browserProfileAvailable: false,
    }),
  );
  const assembled = assembleBotSystemContext({
    botName: 'Atlas',
    botRole: 'General assistant.',
    trigger: 'bot_message',
    planMode: false,
    snapshot: snapNoWs,
    runtimeEnvLines: ['Current date: 2026-12-06'],
    memoryAllowed: true,
    searchableMemoryCount: 0,
  });
  const full = assembled.allBlocks.join('\n');
  assert.match(full, /Executor state: permissionPolicy=workspace_auto, allowShell=false, workspaceBound=false/);
  assert.match(full, /Unavailable host capabilities:/);
  assert.doesNotMatch(full, /- Built-in Browser: persistent-profile Chromium is active/);
  assert.doesNotMatch(full, /- Computer Use: macOS desktop automation/);

  const snapReadyCua = evaluateCapabilities(
    baseCapabilityCtx({
      permissionPolicy: 'trusted',
      trustedEffective: true,
      computerUse: {
        enabled: true,
        installed: true,
        running: true,
        optedOutForExecutor: false,
        platform: 'darwin',
        permissions: { screenRecording: 'granted', accessibility: 'granted' },
      },
    }),
  );
  const assembledReady = assembleBotSystemContext({
    botName: 'Atlas',
    botRole: 'General assistant.',
    trigger: 'bot_message',
    planMode: false,
    snapshot: snapReadyCua,
    workspacePath: '/tmp/ws',
    runtimeEnvLines: ['Current date: 2026-12-06'],
    memoryAllowed: true,
    searchableMemoryCount: 0,
  });
  const fullReady = assembledReady.allBlocks.join('\n');
  assert.match(fullReady, /- Computer Use: macOS desktop automation/);
  assert.match(fullReady, /permissionPolicy=trusted \(high-trust active\)/);

  assert.equal(formatCapabilityTurnDelta(snapNoWs, snapNoWs.fingerprint), undefined);
  const delta = formatCapabilityTurnDelta(snapReadyCua, snapNoWs.fingerprint);
  assert.ok(delta?.includes('permissionPolicy=trusted'));
});

test('searchControlCatalog ranks English and Chinese queries and distinguishes owner_ui_only vs not_exposed', () => {
  const trustedZh = searchControlCatalog('高信任 权限', 5);
  assert.ok(trustedZh.some((hit) => hit.key.includes('permission') && hit.availability === 'owner_ui_only'));

  const cuaEn = searchControlCatalog('computer use screen click', 5);
  assert.ok(
    cuaEn.some(
      (hit) =>
        hit.key === 'capabilities.computer_use' &&
        hit.availability === 'owner_ui_only' &&
        hit.fixLink?.scope === 'settings' &&
        hit.fixLink.target === 'local.computerUse',
    ),
  );

  const notExposed = searchControlCatalog('update release channel', 5);
  assert.ok(notExposed.some((hit) => hit.availability === 'not_exposed'));
});

test('desktop-input-guard blocks shell GUI bypasses when Computer Use is disabled and allows benign commands', () => {
  assert.ok(detectDesktopInputShellBypass(`osascript -e 'tell application "System Events" to keystroke "hi"'`));
  assert.ok(detectDesktopInputShellBypass(`osascript -l JavaScript -e 'Application("System Events").keystroke("x")'`));
  assert.ok(detectDesktopInputShellBypass('cliclick c:100,200'));
  assert.ok(detectDesktopInputShellBypass('/opt/homebrew/bin/cliclick c:100,200'));
  assert.ok(detectDesktopInputShellBypass('"/opt/homebrew/bin/cliclick" c:100,200'));
  assert.ok(detectDesktopInputShellBypass('./cua-driver click 10 20'));
  assert.ok(detectDesktopInputShellBypass('xdotool mousemove 50 50 click 1'));
  assert.ok(detectDesktopInputShellBypass('python3 -c "import pyautogui; pyautogui.click()"'));
  assert.equal(detectDesktopInputShellBypass('git status && pnpm test'), undefined);
  assert.equal(
    detectDesktopInputShellBypass(`osascript -e 'display notification "Done" with title "TideHand"'`),
    undefined,
  );

  const makeProfile = (computerUseEnabled: boolean) =>
    resolveExecutionProfile({
      run: {
        id: 'run-1',
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        request: {
          requestId: 'req-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
          input: {},
        },
      },
      prepared: {
        messages: [],
        sessionMode: 'resume_owned',
        sessionRef: 'sess-1',
        contextFingerprint: 'fp',
        metadata: {
          workspacePath: '/tmp/ws',
          permissionPolicy: 'trusted',
          allowShell: true,
          computerUseEnabled,
        },
      },
      nonOwner: false,
    });

  const denied = evaluateNativeToolDecision({
    profile: makeProfile(false),
    toolName: 'Bash',
    isWrite: false,
    isShell: true,
    input: { command: 'cliclick c:200,300' },
  });
  assert.equal(denied.action, 'deny');
  assert.match(denied.reason ?? '', /DESKTOP_INPUT_SHELL_BLOCKED/);

  const allowedWhenEnabled = evaluateNativeToolDecision({
    profile: makeProfile(true),
    toolName: 'Bash',
    isWrite: false,
    isShell: true,
    input: { command: 'cliclick c:200,300' },
  });
  assert.equal(allowedWhenEnabled.action, 'allow');
});

test('executor inspector deep-link route helpers validate and parse safely', () => {
  const route = buildExecutorInspectorRoutePath({ kind: 'bot', id: 'bot_123' }, 'permissions');
  assert.equal(route, 'bots/bot_123?inspector=permissions');
  assert.equal(isValidExecutorInspectorRoutePath(route), true);
  assert.deepEqual(parseExecutorInspectorRoutePath(route), {
    kind: 'bot',
    id: 'bot_123',
    section: 'permissions',
  });
  assert.equal(isValidExecutorInspectorRoutePath('bots/bot_123?inspector=invalid'), false);
  assert.equal(isValidExecutorInspectorRoutePath('bots/../etc?inspector=permissions'), false);
});

test('assembleFlowSystemContext & buildGroupBotCapabilityBlocks enforce 3-tier order, signal gating, and unattended/group boundaries', () => {
  const flowDisabledSnap = evaluateCapabilities(
    baseCapabilityCtx({
      executorKind: 'flow',
      executorId: 'flow-1',
      trigger: 'flow_manual',
      allowShell: false,
      browserEnabled: false,
      browserProfileAvailable: false,
      workspaceBound: false,
      hasWorkspaceRead: false,
      hasWorkspaceWrite: false,
      hasRunOutputDir: true,
    }),
  );
  const assembledDisabled = assembleFlowSystemContext({
    flowName: 'Daily Digest',
    flowGoal: 'Summarize updates.',
    stepLines: ['1. [id=s1] [Required] Fetch updates'],
    flowOutput: 'Markdown summary',
    flowCompletion: 'Summary delivered',
    snapshot: flowDisabledSnap,
    hostClockLine: 'Current host local time: 2026-12-06 01:45 (Asia/Shanghai)',
    runOutputDir: '/tmp/run-out',
    allowWorkspaceWrite: false,
  });
  const disabledText = assembledDisabled.allBlocks.join('\n');
  assert.doesNotMatch(disabledText, /- Built-in Browser: persistent-profile Chromium/);
  assert.doesNotMatch(disabledText, /- Controlled shell: run_shell is explicitly enabled/);
  assert.match(
    disabledText,
    /Flow runtime state: permissionPolicy=workspace_auto, allowShell=false, workspaceBound=false, allowWorkspaceWrite=false, isolatedRunOutputDir=true, unattended=true\./,
  );
  assert.match(disabledText, /Unavailable capabilities for this Flow: .*browser/);
  // Volatile host clock must appear AFTER Flow steps for prefix-cache stability across DAG steps.
  assert.ok(
    disabledText.indexOf('1. [id=s1]') < disabledText.indexOf('Current host local time:'),
    'Host clock line must be in Volatile tier after Flow steps',
  );

  const flowEnabledSnap = evaluateCapabilities(
    baseCapabilityCtx({
      executorKind: 'flow',
      executorId: 'flow-2',
      trigger: 'flow_manual',
      allowShell: true,
      browserEnabled: true,
      browserProfileAvailable: true,
      workspaceBound: true,
      hasWorkspaceRead: true,
      hasWorkspaceWrite: true,
    }),
  );
  const assembledEnabled = assembleFlowSystemContext({
    flowName: 'Repo Check',
    flowGoal: 'Run checks.',
    stepLines: ['1. [id=s1] [Required] Run test'],
    flowOutput: 'Report',
    flowCompletion: 'Done',
    snapshot: flowEnabledSnap,
    hostClockLine: 'Current host local time: 2026-12-06 01:45 (Asia/Shanghai)',
    workspacePath: '/tmp/repo',
    allowWorkspaceWrite: true,
    hasChannelBridge: true,
  });
  const enabledText = assembledEnabled.allBlocks.join('\n');
  assert.match(enabledText, /Unattended Flow runs cannot pause for interactive browser_handoff/);
  assert.match(enabledText, /- Controlled shell: run_shell is explicitly enabled/);
  assert.match(enabledText, /- External IM push:/);

  const groupSnap = evaluateCapabilities(
    baseCapabilityCtx({
      isNativeGroupChat: true,
      trustedEffective: false,
      browserEnabled: false,
      browserProfileAvailable: false,
    }),
  );
  const groupText = buildGroupBotCapabilityBlocks(groupSnap).join('\n');
  assert.match(groupText, /Group chat boundary:/);
  assert.doesNotMatch(groupText, /- Built-in Browser: persistent-profile Chromium/);
  assert.match(groupText, /Executor state: permissionPolicy=workspace_auto/);
});

test('End-to-end Phase 1: app_capabilities 4 scopes, dual-scope open_settings_link, Fail-Guided errors, shell anti-bypass, and trusted auto-settle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase1-cap-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const outsideSkill = join(dir, 'outside-skill.md');
  writeFileSync(outsideSkill, '# Demo Skill\n', 'utf8');

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });

  const results: Record<string, Data> = {};
  const errorPayloads: Record<string, Data> = {};
  let pendingNormalRunId = '';

  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      const textInput = String(execution.run.request.input?.text ?? '');
      if (textInput.includes('trigger-approval')) {
        // Trigger a cross-platform low-risk workspace write approval under ask mode
        // (unlike run_shell which escalates to unsandboxed high-risk on Linux CI).
        await execution.callTool(attemptId, 'wr-1', 'write_file', {
          path: 'trusted-auto-settle.txt',
          content: 'hello-trusted',
        });
        return { text: 'approved-and-done' };
      }

      results.runtime = (await execution.callTool(attemptId, 'c-rt', TOOL_CALL_NAME, {
        name: 'app_capabilities',
        arguments: { scope: 'runtime', onlyUnavailable: true },
      })) as Data;
      results.control = (await execution.callTool(attemptId, 'c-ctrl', TOOL_CALL_NAME, {
        name: 'app_capabilities',
        arguments: { scope: 'control', query: '高信任' },
      })) as Data;
      results.product = (await execution.callTool(attemptId, 'c-prod', TOOL_CALL_NAME, {
        name: 'app_capabilities',
        arguments: { scope: 'product', query: 'computer' },
      })) as Data;
      results.help = (await execution.callTool(attemptId, 'c-help', TOOL_CALL_NAME, {
        name: 'app_capabilities',
        arguments: { scope: 'help', query: 'skill' },
      })) as Data;
      results.inspectorLink = (await execution.callTool(attemptId, 'c-link-1', TOOL_CALL_NAME, {
        name: 'open_settings_link',
        arguments: {
          scope: 'executor_inspector',
          section: 'permissions',
          reason: 'Switch permission policy to Trusted',
        },
      })) as Data;
      results.cuaLink = (await execution.callTool(attemptId, 'c-link-2', TOOL_CALL_NAME, {
        name: 'open_settings_link',
        arguments: {
          scope: 'settings',
          page: 'browser',
          target: 'local.computerUse',
          reason: 'Enable Computer Use',
        },
      })) as Data;

      try {
        await execution.callTool(attemptId, 'c-err-cua', TOOL_CALL_NAME, {
          name: 'app_settings_update',
          arguments: { section: 'computer_use', patch: { enabled: true } },
        });
      } catch (err) {
        errorPayloads.ownerUiOnly = formatToolErrorPayload(err) as unknown as Data;
      }

      try {
        await execution.callTool(attemptId, 'c-err-widen', TOOL_CALL_NAME, {
          name: 'update_bot',
          arguments: { permissionPolicy: 'trusted' },
        });
      } catch (err) {
        errorPayloads.widen = formatToolErrorPayload(err) as unknown as Data;
      }

      try {
        await execution.callTool(attemptId, 'c-err-bypass', 'run_shell', {
          command: 'cliclick c:10,20',
        });
      } catch (err) {
        errorPayloads.shellBypass = formatToolErrorPayload(err) as unknown as Data;
      }

      return { text: 'phase1-complete' };
    },
  };

  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']({
      name: 'CapabilityBot',
      role: 'Helps verify Phase 1 capabilities.',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
    }) as { id: string; version: number; name: string; role: string };

    const sent = domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p1-all',
      text: 'Inspect capabilities and deep links',
    }) as { runId: string; sessionId: string };
    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);

    // 1. 4-scope app_capabilities verification
    assert.equal(results.runtime.scope, 'runtime');
    assert.ok(Array.isArray(results.runtime.capabilities));
    assert.equal(results.control.scope, 'control');
    assert.ok(Array.isArray(results.control.matchedControls));
    assert.equal(results.product.scope, 'product');
    assert.ok((results.product.features as unknown[]).length >= 1);
    assert.equal(results.help.scope, 'help');
    assert.ok((results.help.guides as unknown[]).length >= 1);

    // 2. Dual-scope open_settings_link + watchCondition recorded in controlActions
    assert.equal(results.inspectorLink.scope, 'executor_inspector');
    assert.equal(results.inspectorLink.settingsPath, `bots/${bot.id}?inspector=permissions`);
    assert.equal(results.cuaLink.settingsPath, 'settings/mcp/local?target=local.computerUse');

    const actions = domains.handlers['controlActions.list']({ runId: sent.runId }) as Array<{
      kind: string;
      settingsPath?: string;
      afterSnapshot?: Data;
    }>;
    const inspectorAction = actions.find((a) => a.settingsPath === `bots/${bot.id}?inspector=permissions`);
    assert.ok(inspectorAction, 'Expected executor_inspector control action');
    assert.equal(
      (inspectorAction.afterSnapshot?.watchCondition as Data | undefined)?.kind,
      'permission_policy_upgraded',
    );

    const cuaAction = actions.find((a) => a.settingsPath === 'settings/mcp/local?target=local.computerUse');
    assert.ok(cuaAction, 'Expected local.computerUse control action');
    assert.equal((cuaAction.afterSnapshot?.watchCondition as Data | undefined)?.capabilityId, 'computer_use');

    // 3. Fail-Guided structured error payloads
    assert.equal(errorPayloads.ownerUiOnly.error, 'SETTINGS_OWNER_UI_ONLY');
    assert.equal((errorPayloads.ownerUiOnly.suggestedLink as Data | undefined)?.target, 'local.computerUse');
    assert.equal(errorPayloads.widen.error, 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN');
    assert.equal((errorPayloads.widen.suggestedLink as Data | undefined)?.scope, 'executor_inspector');
    assert.equal((errorPayloads.widen.suggestedLink as Data | undefined)?.section, 'permissions');
    assert.equal(errorPayloads.shellBypass.error, 'DESKTOP_INPUT_SHELL_BLOCKED');
    assert.equal((errorPayloads.shellBypass.suggestedLink as Data | undefined)?.target, 'local.computerUse');

    // 4. Upgrading BOT to trusted auto-settles pending non-high-risk owner 1:1 approval
    const approvalSend = domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-p1-approval',
      text: 'trigger-approval',
    }) as { runId: string };
    pendingNormalRunId = approvalSend.runId;

    // Wait until run enters waiting_approval
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = runtime.runs.get(pendingNormalRunId);
      if (current?.status === 'waiting_approval') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(runtime.runs.get(pendingNormalRunId)?.status, 'waiting_approval');

    const freshBot = domains.handlers['bots.get']({ botId: bot.id }) as {
      id: string;
      version: number;
      name: string;
      role: string;
    };
    domains.handlers['bots.save']({
      id: freshBot.id,
      expectedVersion: freshBot.version,
      name: freshBot.name,
      role: freshBot.role,
      permissionPolicy: 'trusted',
    });

    // Wait with bounded timeout so regressions fail fast instead of hanging CI.
    const settledApprovalRun = await Promise.race([
      runtime.runs.wait(pendingNormalRunId),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for trusted-upgrade auto-settle')), 10_000),
      ),
    ]);
    assert.equal(
      settledApprovalRun.status,
      'succeeded',
      'Expected pending non-high-risk approval to auto-settle on trusted upgrade',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: trusted upgrade settles external writes while preserving handoffs, CUA probe reads driver.status, and error text keeps structured guidance up to 1200 chars', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1-cr-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  const outsideFile = join(dir, 'outside-secret.txt');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(outsideFile, 'before', 'utf8');

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });

  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      execution.attempt({ model: 'mock' });
      const textInput = String(execution.run.request.input?.text ?? '');
      if (textInput === 'ext-write') {
        await execution.ask('approval', {
          type: 'object_action',
          riskLevel: 'medium',
          reason: 'EXTERNAL_FILE_WRITE_REVIEW',
          external: true,
        });
        return { text: 'ext-done' };
      }
      if (textInput === 'browser-handoff') {
        await execution.ask('approval', {
          type: 'browser_handoff',
          reason: 'BROWSER_HANDOFF_REQUEST',
        });
        return { text: 'bh-done' };
      }
      if (textInput === 'model-handoff') {
        await execution.ask('approval', {
          type: 'model_handoff',
          riskLevel: 'low',
        });
        return { text: 'mh-done' };
      }
      return { text: 'ok' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']({
      name: 'SafetyBot',
      role: 'Verifies trusted upgrade safety.',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
    }) as { id: string; version: number; name: string; role: string };

    // 1. Real CUA probe reads driver.status (not nonexistent driver.state) so installed-but-missing-TCC reports missing_os_permission.
    const snap = evaluateRunCapabilities({
      store,
      run: {
        id: 'run-cua-probe',
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        request: {
          requestId: 'req-cua-probe',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: 'sess-cua' },
          input: {},
        },
      },
      probes: {
        computer: {
          isEnabled: () => true,
          isReady: () => false,
          handlers: {
            'computer.settings': () => ({
              enabled: true,
              platform: 'darwin',
              driver: { status: 'installed' },
              permissions: { screenRecording: 'denied', accessibility: 'denied' },
            }),
          },
        },
      },
    });
    assert.equal(snap.byId.computer_use.status, 'missing_os_permission');
    assert.deepEqual(snap.byId.computer_use.missingOsPermissions, ['accessibility', 'screenRecording']);

    // 2. Trusted upgrade settles eligible external write approvals mid-turn while preserving
    //    explicit human handoffs (browser_handoff, model_handoff).
    const runsByKind: Record<string, string> = {};
    for (const kind of ['ext-write', 'browser-handoff', 'model-handoff']) {
      const sent = domains.handlers['conversations.send']({
        botId: bot.id,
        requestId: `req-${kind}`,
        text: kind,
      }) as { runId: string };
      runsByKind[kind] = sent.runId;
    }
    const allRunIds = Object.values(runsByKind);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (allRunIds.every((id) => runtime.runs.get(id)?.status === 'waiting_approval')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(allRunIds.every((id) => runtime.runs.get(id)?.status === 'waiting_approval'));

    const freshBot = domains.handlers['bots.get']({ botId: bot.id }) as {
      id: string;
      version: number;
      name: string;
      role: string;
    };
    domains.handlers['bots.save']({
      id: freshBot.id,
      expectedVersion: freshBot.version,
      name: freshBot.name,
      role: freshBot.role,
      permissionPolicy: 'trusted',
    });

    const settledExt = await runtime.runs.wait(runsByKind['ext-write']!);
    assert.equal(
      settledExt.status,
      'succeeded',
      'Eligible external write approval settles mid-turn on trusted upgrade',
    );

    // Give any rogue settlement a tick, then verify handoffs remain strictly waiting_approval.
    await new Promise((r) => setTimeout(r, 60));
    for (const kind of ['browser-handoff', 'model-handoff']) {
      const id = runsByKind[kind]!;
      assert.equal(
        runtime.runs.get(id)?.status,
        'waiting_approval',
        `Run ${id} (${kind}) must NOT be auto-settled on trusted upgrade`,
      );
    }

    // 3. Serialized tool error keeps structured Fail-Guided fields within the 1200-char budget.
    const serialized = formatToolErrorText(
      new HostError('TOOL_PERMISSION_REQUIRED', {
        reason: 'External skill install requires confirmation or owner action.',
        currentState: { permissionPolicy: 'workspace_auto', workspaceBound: true },
        requiredState: 'trusted_or_f10_confirmation',
        suggestedLink: { scope: 'executor_inspector', section: 'permissions' },
        next: 'Explain the required permission and call open_settings_link({ scope: "executor_inspector", section: "permissions" }).',
      }),
    );
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    assert.ok(serialized.length <= 1200);
    assert.ok(parsed.currentState);
    assert.ok(parsed.requiredState);
    assert.ok(parsed.reason);
    assert.ok(parsed.suggestedLink);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
