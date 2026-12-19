import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { getRemoteActionKind, isRemoteActionAllowed } from '@tidehand/remote-protocol';
import { BUILTIN_BOT_TEMPLATES, defaultBotFallbackRole, localizeBotTemplates } from '../../shared/bot-templates';
import { blueprintFromBotTemplate, blueprintFromFlowTemplate, buildHeuristicBlueprint } from '../../shared/onboarding';
import { openWorkspace } from '../storage/sqlite';
import { createColdStartProbe, buildModelReadinessSummary } from '../models/cold-start-probe';
import { discoverLocalModelServers } from '../models/local-servers';
import { createOnboardingDomain } from './onboarding';
import { createControlActions } from './control-actions';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { projectRemoteResult } from '../remote/projector';
import { buildRedactedStartupSummary, checkRecoveryLatestRelease } from '../desktop/recovery-window';
import { DESKTOP_REMOTE_CAPABILITIES } from '../desktop/remote-action-bridge';
import { createCodex } from '../models/codex';
import { ChildProcesses } from '../models/process';
import { evaluateRemoteGuardrail } from '../remote/guardrails';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { createDomains } from './index';
import type { Data, Item, Models } from '../../shared/host';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Cold-Start Onboarding Phase 1 — Templates & Heuristic Blueprint', () => {
  it('ships 6 bilingual zero-token BOT templates with safe defaults and starter prompts', () => {
    assert.equal(BUILTIN_BOT_TEMPLATES.length, 6);
    const enList = localizeBotTemplates('en');
    const zhList = localizeBotTemplates('zh-CN');
    assert.equal(enList.length, 6);
    assert.equal(zhList.length, 6);

    for (const tpl of [...enList, ...zhList]) {
      assert.ok(tpl.name.length > 0);
      assert.ok(tpl.role.length > 20);
      assert.equal(tpl.permissionPolicy, 'workspace_auto');
      assert.equal(tpl.allowShell, true);
      assert.ok(tpl.starterPrompts.length >= 3 && tpl.starterPrompts.length <= 4);
      const bp = blueprintFromBotTemplate(tpl, 'en');
      assert.equal(bp.source, 'template');
      assert.equal(bp.bot.allowShell, true);
    }

    assert.ok(defaultBotFallbackRole('en').length > 20);
    assert.ok(defaultBotFallbackRole('zh-CN').length > 20);
  });

  it('infers BOT vs Flow deterministically with optional schedule and safe permissions', () => {
    const flowBp = buildHeuristicBlueprint('每周五自动汇总我工作区里的开发周报', 'zh-CN');
    assert.equal(flowBp.recommendedKind, 'flow');
    assert.equal(flowBp.source, 'heuristic_fallback');
    assert.equal(flowBp.bot.allowShell, true);
    assert.equal(flowBp.bot.permissionPolicy, 'workspace_auto');
    assert.ok(flowBp.flow && flowBp.flow.steps.length >= 3);
    assert.ok(flowBp.flow?.optionalSchedule?.cron === '0 16 * * 5');
    assert.equal(flowBp.flow?.optionalSchedule?.enabled, false);

    const botBp = buildHeuristicBlueprint('Help me review React pull requests and explain trade-offs', 'en');
    assert.equal(botBp.recommendedKind, 'bot');
    assert.equal(botBp.bot.allowShell, true);
    assert.ok(botBp.bot.starterPrompts.length >= 3);
  });
});

describe('Cold-Start Onboarding Phase 1 — Three-Tier Read-Only Probe', () => {
  it('promotes only signed-in local CLIs and running local servers with models', async () => {
    const dir = makeTempDir('th-probe-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const fakeHome = join(dir, 'home');
      mkdirSync(join(fakeHome, '.codex'), { recursive: true });
      writeFileSync(join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5"\n', 'utf8');

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith(':11434/api/tags')) {
          return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }), { status: 200 });
        }
        if (url.endsWith(':8000/v1/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'deepseek-r1-local' }] }), { status: 200 });
        }
        return new Response('nope', { status: 404 });
      };

      // Extended local server discovery includes Magpie, Ollama, LM Studio, vLLM, and llama.cpp
      const extended = await discoverLocalModelServers({ fetchImpl: mockFetch, includeExtended: true });
      assert.equal(extended.length, 5);
      assert.equal(
        extended.some((s) => s.id === 'magpie'),
        true,
      );
      assert.equal(extended.find((s) => s.id === 'vllm')?.reachable, true);

      const probe = createColdStartProbe({
        store,
        runtimes: {
          codex: {
            tools: true,
            async inspectLocal() {
              return { available: true };
            },
            async catalog() {
              return [];
            },
            async run() {
              return { text: '' };
            },
          },
          claude: {
            tools: true,
            async inspectLocal() {
              return { available: false };
            },
            async catalog() {
              return [];
            },
            async run() {
              return { text: '' };
            },
          },
        },
        fetchImpl: mockFetch,
        homeDir: fakeHome,
        env: {},
      });

      const zhResult = await probe.run({ language: 'zh-CN', refresh: true });
      const readyLocal = zhResult.candidates.filter((c) => c.tier === 'ready_local');
      assert.ok(readyLocal.some((c) => c.id === 'local-cli:codex'));
      assert.ok(!readyLocal.some((c) => c.id === 'local-cli:claude'));
      assert.ok(readyLocal.some((c) => c.id === 'local-server:ollama'));
      assert.ok(readyLocal.some((c) => c.id === 'local-server:vllm'));
      assert.equal(zhResult.detectedLocalReadyCount, 3);
      assert.equal(zhResult.localImportCount, 1);
      assert.deepEqual(zhResult.localImportSources, ['Codex']);

      // Region-aware direct sign-in ordering
      const firstZhDirect = zhResult.candidates.find((c) => c.tier === 'direct_signin');
      assert.equal(firstZhDirect?.presetId, 'deepseek');

      const enResult = await probe.run({ language: 'en', refresh: true });
      const firstEnDirect = enResult.candidates.find((c) => c.tier === 'direct_signin');
      assert.equal(firstEnDirect?.presetId, 'openai-chatgpt');

      const readiness = buildModelReadinessSummary(store, enResult.detectedLocalReadyCount, 'TestMac');
      assert.equal(readiness.readyCount, 0);
      assert.equal(readiness.detectedLocalReadyCount, 3);
      assert.equal(readiness.hostName, 'TestMac');

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Cold-Start Onboarding Phase 1 — Domain Planner, Safety & Commit Undo', () => {
  it('plans with zero tools, strips unsafe paths/privileges, falls back cleanly, and commits with Undo', async () => {
    const dir = makeTempDir('th-onb-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const savedBots: Data[] = [];
      const savedFlows: Data[] = [];
      const savedSchedules: Data[] = [];

      const controlActions = createControlActions(store);

      let executedToolsCount = -1;
      const fakeModels: Models = {
        handlers: {},
        async execute(execution) {
          executedToolsCount = execution.prepared.tools?.length ?? 0;
          return {
            text: JSON.stringify({
              recommendedKind: 'bot',
              kindReason: 'Best suited for interactive code reviews.',
              bot: {
                name: 'PR Guardian',
                summary: 'Reviews pull requests',
                role: 'Review pull requests carefully for bugs and security issues.',
                starterPrompts: ['Review my latest diff', 'Check for regressions', 'List edge cases'],
                suggestedWorkspaceHint: '/Users/someone/secret/repo',
                permissionPolicy: 'workspace_auto',
                allowShell: true,
                optionalSchedule: {
                  enabled: true,
                  label: 'Weekdays 09:00',
                  cron: '0 9 * * 1-5',
                  prompt: 'Check open PRs',
                },
              },
            }),
          };
        },
      };

      const onboarding = createOnboardingDomain({
        store,
        models: fakeModels,
        probeColdStart: async () => ({
          candidates: [],
          detectedLocalReadyCount: 0,
          localImportCount: 0,
          localImportSources: [],
          probedAt: Date.now(),
        }),
        saveBot: (input) => {
          const bot = { id: `bot-${savedBots.length + 1}`, version: 1, ...input };
          savedBots.push(bot);
          store.put('bots', bot as never);
          return bot;
        },
        saveFlow: (input) => {
          const flow = { id: `flow-${savedFlows.length + 1}`, version: 1, ...input };
          savedFlows.push(flow);
          store.put('flows', flow as never);
          return flow;
        },
        saveSchedule: (input) => {
          const sched = { id: `sched-${savedSchedules.length + 1}`, version: 1, ...input };
          savedSchedules.push(sched);
          return sched;
        },
        controlActions,
      });

      // With 0 models configured, planBlueprint returns deterministic fallback without calling execute
      const noModelPlan = await onboarding.planBlueprint({ prompt: 'Build a PR reviewer', language: 'en' });
      assert.equal(noModelPlan.fallbackReason, 'no_model');
      assert.equal(executedToolsCount, -1);

      // Seed one ready connection + model so LLM planner executes
      store.put('model_connections', {
        id: 'conn-1',
        version: 1,
        name: 'TestConn',
        kind: 'pi',
        enabled: true,
        identityEpoch: 1,
      } as never);
      store.put('models', {
        id: 'conn-1:gpt-test',
        version: 1,
        connectionId: 'conn-1',
        modelId: 'gpt-test',
        name: 'GPT Test',
        identityEpoch: 1,
        available: true,
        disabled: false,
      } as never);

      const llmPlan = await onboarding.planBlueprint({ prompt: 'Build a PR reviewer', language: 'en' });
      assert.equal(executedToolsCount, 0);
      assert.equal(llmPlan.blueprint.source, 'llm');
      // Safety invariants enforced: raw absolute path stripped & allowShell defaults ON (opt-out) for owner
      assert.equal(llmPlan.blueprint.bot.suggestedWorkspaceHint, undefined);
      assert.equal(llmPlan.blueprint.bot.allowShell, true);

      const committed = onboarding.commitBlueprint({ blueprint: llmPlan.blueprint, runInitialTask: false });
      assert.equal(committed.kind, 'bot');
      assert.equal(committed.targetRoute, 'bots/bot-1');
      assert.ok(committed.controlActionId);
      assert.equal(committed.scheduleId, 'sched-1');
      assert.equal(savedBots.length, 1);
      assert.equal(savedSchedules.length, 1);

      const afterProbe = await onboarding.probe({ language: 'en' });
      assert.equal(afterProbe.workspaceEmpty, false);
      assert.equal(afterProbe.activeBotCount, 1);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Cold-Start Onboarding Phase 1 — Remote Allowlist, ACL, Projection & Recovery', () => {
  it('enforces onboarding-v1 capability and Owner-only ACL while sanitizing remote probe', () => {
    const caps = new Set(['onboarding-v1']);
    assert.equal(isRemoteActionAllowed('models.readinessSummary', new Set()), true);
    assert.equal(isRemoteActionAllowed('onboarding.probe', new Set()), true);
    assert.equal(isRemoteActionAllowed('onboarding.templates', new Set()), true);
    assert.equal(isRemoteActionAllowed('onboarding.planBlueprint', new Set()), false);
    assert.equal(getRemoteActionKind('onboarding.planBlueprint', caps), 'write');
    assert.equal(getRemoteActionKind('onboarding.commitBlueprint', caps), 'write');
    assert.equal(getRemoteActionKind('models.connectFreeOpenCode', caps), 'write');
    assert.equal(getRemoteActionKind('remote.openDesktopSettings', caps), 'write');

    const dir = makeTempDir('th-acl-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const aclStore = createRemoteAclStore(store);
      const enforcer = createRemoteAclEnforcer({ store, aclStore });
      const nonOwner = aclStore.savePrincipal({
        displayName: 'Guest',
        preset: 'viewer',
      });

      assert.equal(enforcer.authorizeRpc(nonOwner, 'onboarding.planBlueprint', {}).allowed, false);
      assert.equal(enforcer.authorizeRpc(nonOwner, 'onboarding.commitBlueprint', {}).allowed, false);
      assert.equal(enforcer.authorizeRpc(nonOwner, 'models.connectFreeOpenCode', {}).allowed, false);
      assert.equal(enforcer.authorizeRpc(nonOwner, 'remote.openDesktopSettings', {}).allowed, false);
      assert.equal(enforcer.authorizeRpc(nonOwner, 'models.readinessSummary', {}).allowed, true);

      const projected = projectRemoteResult('onboarding.probe', {
        workspaceEmpty: true,
        activeBotCount: 0,
        activeFlowCount: 0,
        activeGroupChatCount: 0,
        modelReadiness: { readyCount: 0, isFreeDefault: false, detectedLocalReadyCount: 2 },
        candidates: [{ id: 'local-server:ollama', detail: { baseUrl: 'http://127.0.0.1:11434/v1' } }],
        localImportCount: 1,
        localImportSources: ['Codex'],
        probedAt: 123,
      }) as Record<string, unknown>;
      assert.deepEqual(projected.candidates, []);
      assert.deepEqual(projected.localImportSources, []);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds redacted startup summary and checks newer release cleanly in recovery window', async () => {
    const dir = makeTempDir('th-rec-');
    try {
      const logsDir = join(dir, 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'main.log'),
        'boot failed with Authorization: Bearer sk-secret-1234567890abcdef123456\n',
        'utf8',
      );
      const summary = buildRedactedStartupSummary({
        root: dir,
        logsDir,
        appVersion: '0.1.0',
        language: 'en',
        errorCode: 'STORAGE_OPEN_FAILED',
        errorMessage: 'Failed with api_key=sk-1234567890abcdef1234567890',
        consecutiveFailures: 3,
      });
      assert.ok(summary.includes('STORAGE_OPEN_FAILED'));
      assert.ok(!summary.includes('sk-secret-1234567890abcdef123456'));
      assert.ok(!summary.includes('sk-1234567890abcdef1234567890'));

      const available = await checkRecoveryLatestRelease(
        '0.1.0',
        async () =>
          new Response(
            JSON.stringify({
              tag_name: 'v0.2.0',
              html_url: 'https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.2.0',
            }),
            { status: 200 },
          ),
      );
      assert.equal(available.status, 'available');
      assert.equal(available.latestVersion, '0.2.0');

      const upToDate = await checkRecoveryLatestRelease(
        '0.2.0',
        async () => new Response(JSON.stringify({ tag_name: 'v0.2.0' }), { status: 200 }),
      );
      assert.equal(upToDate.status, 'up_to_date');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks nested privilege escalations on remote onboarding.commitBlueprint and enforces remote allowShell=false', () => {
    const dir = makeTempDir('th-onb-guard-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const device = {
        deviceId: 'dev-owner',
        deviceName: 'Owner iPhone',
        platform: 'ios',
        principalId: 'owner',
        clientKind: 'mobile' as const,
      };
      const guestDevice = {
        deviceId: 'dev-guest',
        deviceName: 'Guest Phone',
        platform: 'ios',
        principalId: 'family-1',
        clientKind: 'mobile' as const,
      };
      const baseBp = buildHeuristicBlueprint('Code reviewer', 'en', 'bot');

      const guestShellAttempt = evaluateRemoteGuardrail(
        store,
        'onboarding.commitBlueprint',
        { blueprint: { ...baseBp, bot: { ...baseBp.bot, allowShell: true } } },
        guestDevice,
        { id: 'family-1', preset: 'family' } as never,
      );
      assert.equal(guestShellAttempt.allowed, false);
      if (!guestShellAttempt.allowed) assert.equal(guestShellAttempt.code, 'REMOTE_PRIVILEGE_REQUIRED');

      const trustedAttempt = evaluateRemoteGuardrail(
        store,
        'onboarding.commitBlueprint',
        { blueprint: { ...baseBp, bot: { ...baseBp.bot, permissionPolicy: 'trusted' } } },
        device,
        { id: 'owner', preset: 'owner' } as never,
      );
      assert.equal(trustedAttempt.allowed, false);
      if (!trustedAttempt.allowed) assert.equal(trustedAttempt.code, 'REMOTE_PRIVILEGE_REQUIRED');

      const wsAttempt = evaluateRemoteGuardrail(
        store,
        'onboarding.commitBlueprint',
        { blueprint: { ...baseBp, bot: { ...baseBp.bot, workspacePath: '/etc' } } },
        device,
        { id: 'owner', preset: 'owner' } as never,
      );
      assert.equal(wsAttempt.allowed, false);
      if (!wsAttempt.allowed) assert.equal(wsAttempt.code, 'REMOTE_PRIVILEGE_REQUIRED');

      const safeAttempt = evaluateRemoteGuardrail(store, 'onboarding.commitBlueprint', { blueprint: baseBp }, device, {
        id: 'owner',
        preset: 'owner',
      } as never);
      assert.equal(safeAttempt.allowed, true);

      // Defense-in-depth inside onboarding domain: remote origin always clamps allowShell=false
      let capturedBotInput: Data | undefined;
      const domain = createOnboardingDomain({
        store,
        models: {} as Models,
        probeColdStart: async () => ({
          candidates: [],
          detectedLocalReadyCount: 0,
          localImportCount: 0,
          localImportSources: [],
          probedAt: Date.now(),
        }),
        saveBot: (botInput) => {
          capturedBotInput = botInput;
          return { id: 'b-safe', name: botInput.name, version: 1 };
        },
        saveFlow: () => ({ id: 'f-1', name: 'F', version: 1 }),
      });
      domain.handlers['onboarding.commitBlueprint']!({
        blueprint: { ...baseBp, bot: { ...baseBp.bot, allowShell: true } },
        origin: { kind: 'remote', deviceId: 'dev-owner' },
      });
      assert.equal(capturedBotInput?.allowShell, false);

      assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('onboarding-v1'), true);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists optional weekly schedules with real createScheduler and compensates on schedule failure', () => {
    const dir = makeTempDir('th-onb-sched-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const runtime = createRuntime(store);
      const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
      const scheduler = createScheduler(store, runtime, domains);

      const domain = createOnboardingDomain({
        store,
        models: {} as Models,
        probeColdStart: async () => ({
          candidates: [],
          detectedLocalReadyCount: 0,
          localImportCount: 0,
          localImportSources: [],
          probedAt: Date.now(),
        }),
        saveBot: (botInput) => {
          const rec = { id: 'bot-sched-1', name: String(botInput.name), version: 1, archived: false };
          store.put('bots', rec);
          return rec;
        },
        saveFlow: (flowInput) => {
          const rec = { id: 'flow-sched-1', name: String(flowInput.name), version: 1, archived: false };
          store.put('flows', rec);
          return rec;
        },
        saveSchedule: (schedInput) => scheduler.handlers['schedules.save']!(schedInput) as Data,
      });

      store.put('model_connections', {
        id: 'conn-sched',
        version: 1,
        name: 'TestConn',
        kind: 'pi',
        enabled: true,
        identityEpoch: 1,
      } as never);
      store.put('models', {
        id: 'conn-sched:gpt-test',
        version: 1,
        connectionId: 'conn-sched',
        modelId: 'gpt-test',
        name: 'GPT Test',
        identityEpoch: 1,
        available: true,
        configured: true,
      } as never);

      const bp = buildHeuristicBlueprint('Weekly Friday digest', 'en', 'bot');
      bp.bot.optionalSchedule = {
        enabled: true,
        label: 'Friday digest',
        cron: '0 17 * * 5',
        prompt: 'Compile weekly summary',
      };

      const committed = domain.handlers['onboarding.commitBlueprint']!({ blueprint: bp }) as Data;
      assert.ok(typeof committed.scheduleId === 'string' && committed.scheduleId.length > 0);
      const savedSchedule = store.get<Item>('schedules', String(committed.scheduleId));
      assert.equal(savedSchedule?.mode, 'bot');
      assert.equal(savedSchedule?.targetId, 'bot-sched-1');
      assert.equal(savedSchedule?.frequency, 'weekly');
      assert.equal(savedSchedule?.weekday, 5);
      assert.ok(typeof savedSchedule?.timeZone === 'string' && savedSchedule.timeZone.length > 0);

      // Failure compensation: if saveSchedule throws, archiveBot is invoked so no orphan BOT remains.
      let archivedId: string | undefined;
      const failingDomain = createOnboardingDomain({
        store,
        models: {} as Models,
        probeColdStart: async () => ({
          candidates: [],
          detectedLocalReadyCount: 0,
          localImportCount: 0,
          localImportSources: [],
          probedAt: Date.now(),
        }),
        saveBot: (botInput) => ({ id: 'bot-orphan-1', name: String(botInput.name), version: 1 }),
        saveFlow: () => ({ id: 'f-1', name: 'F', version: 1 }),
        archiveBot: (input) => {
          archivedId = String(input.id);
        },
        saveSchedule: () => {
          throw new Error('SIMULATED_SCHEDULE_ERROR');
        },
      });
      assert.throws(() => failingDomain.handlers['onboarding.commitBlueprint']!({ blueprint: bp }));
      assert.equal(archivedId, 'bot-orphan-1');

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects signed-in local Codex CLI via real createCodex().inspectLocal() in Tier A', async () => {
    const dir = makeTempDir('th-onb-codex-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const codexHome = join(dir, 'codex-home');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ access_token: 'dummy' }), 'utf8');

      const codexRuntime = createCodex(new ChildProcesses(), join(dir, 'profiles'), codexHome);
      assert.equal(typeof codexRuntime.inspectLocal, 'function');
      const localCheck = await codexRuntime.inspectLocal!();
      assert.equal(localCheck.available, true);

      const probe = createColdStartProbe({
        store,
        runtimes: { codex: codexRuntime },
        homeDir: dir,
        env: {},
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
      });
      const res = await probe.run({ language: 'en' });
      assert.ok(res.candidates.some((item) => item.id === 'local-cli:codex' && item.tier === 'ready_local'));
      assert.equal(res.detectedLocalReadyCount, 1);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('commits all built-in Flow templates including file/image/json input fields and aligns kindReason on preferredKind override', async () => {
    const dir = makeTempDir('th-onb-flow-tpl-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const savedFlows: Data[] = [];
      const fakeModels: Models = {
        handlers: {},
        execute: async () => ({
          text: JSON.stringify({
            recommendedKind: 'bot',
            kindReason: 'Best suited for ongoing chat as a BOT.',
            bot: {
              name: 'Doc Watcher',
              summary: 'Watch docs',
              role: 'Review documentation updates.',
              starterPrompts: ['Check docs'],
              permissionPolicy: 'workspace_auto',
              allowShell: false,
            },
            flow: {
              name: 'Doc Audit Flow',
              goal: 'Audit workspace docs',
              steps: [{ id: 's1', title: 'Inspect', instruction: 'Inspect docs', kind: 'instruction', required: true }],
              inputFields: [
                { name: 'attachment', type: 'file', required: false },
                { name: 'screenshot', type: 'image', required: false },
                { name: 'meta', type: 'json', required: false },
              ],
              output: 'Audit report',
              outputMode: 'markdown',
              completion: 'Report generated',
            },
          }),
        }),
      };

      store.put('model_connections', {
        id: 'conn-1',
        version: 1,
        name: 'TestConn',
        kind: 'pi',
        enabled: true,
        identityEpoch: 1,
      } as never);
      store.put('models', {
        id: 'conn-1:gpt-test',
        version: 1,
        connectionId: 'conn-1',
        modelId: 'gpt-test',
        name: 'GPT Test',
        identityEpoch: 1,
        available: true,
        disabled: false,
      } as never);

      const onboarding = createOnboardingDomain({
        store,
        models: fakeModels,
        probeColdStart: async () => ({
          candidates: [],
          detectedLocalReadyCount: 0,
          localImportCount: 0,
          localImportSources: [],
          probedAt: Date.now(),
        }),
        saveBot: (input) => ({ id: 'bot-1', version: 1, ...input }),
        saveFlow: (input) => {
          const flow = { id: `flow-${savedFlows.length + 1}`, version: 1, ...input };
          savedFlows.push(flow);
          return flow;
        },
      });

      const tplCatalog = onboarding.templates({ language: 'zh-CN' });
      assert.equal(tplCatalog.flows.length, 4);
      for (const flowTpl of tplCatalog.flows) {
        assert.ok(flowTpl.name.length > 0);
        const bp = blueprintFromFlowTemplate(flowTpl, 'zh-CN');
        assert.equal(bp.recommendedKind, 'flow');
        const committed = onboarding.commitBlueprint({ blueprint: bp, runInitialTask: false });
        assert.equal(committed.kind, 'flow');
        assert.ok(committed.targetRoute.startsWith('flows/'));
      }
      assert.equal(savedFlows.length, 4);
      const radarSaved = savedFlows[3]!;
      const radarFields = radarSaved.inputFields as Array<{ name: string; type: string }>;
      assert.ok(radarFields.some((f) => f.name === 'referenceFile' && f.type === 'file'));

      // Explicit preferredKind='flow' overrides LLM recommendedKind='bot' and aligns kindReason to Flow.
      const overridden = await onboarding.planBlueprint({
        prompt: 'Inspect docs',
        preferredKind: 'flow',
        language: 'en',
      });
      assert.equal(overridden.blueprint.recommendedKind, 'flow');
      assert.notEqual(overridden.blueprint.kindReason, 'Best suited for ongoing chat as a BOT.');
      const committedOverridden = onboarding.commitBlueprint({
        blueprint: overridden.blueprint,
        runInitialTask: false,
      });
      assert.equal(committedOverridden.kind, 'flow');

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes unsafe or mistyped LLM inputField defaultValues and enforces L0 remote directory-binding ban', async () => {
    const dir = makeTempDir('th-onb-dir-l0-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const runtime = createRuntime(store);
      const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

      store.put('model_connections', {
        id: 'conn-1',
        version: 1,
        name: 'TestConn',
        kind: 'pi',
        enabled: true,
        identityEpoch: 1,
      } as never);
      store.put('models', {
        id: 'conn-1:gpt-test',
        version: 1,
        connectionId: 'conn-1',
        modelId: 'gpt-test',
        name: 'GPT Test',
        identityEpoch: 1,
        available: true,
        disabled: false,
      } as never);

      const fakeModels: Models = {
        handlers: {},
        execute: async () => ({
          text: JSON.stringify({
            recommendedKind: 'flow',
            kindReason: 'Structured pipeline',
            bot: {
              name: 'Audit Bot',
              summary: 'Audit',
              role: 'Audit docs',
              starterPrompts: ['Run audit'],
              permissionPolicy: 'workspace_auto',
              allowShell: false,
            },
            flow: {
              name: 'Sanitized Flow',
              goal: 'Audit docs cleanly',
              steps: [{ id: 's1', title: 'Scan', instruction: 'Scan files', kind: 'instruction', required: true }],
              inputFields: [
                { name: 'targetDir', type: 'directory', required: false, defaultValue: dir },
                { name: 'maxItems', type: 'number', required: false, defaultValue: '20' },
                { name: 'depth', type: 'select', required: false, options: ['brief', 'detailed'], defaultValue: 'bad' },
                { name: 'validCount', type: 'number', required: false, defaultValue: 10 },
              ],
              output: 'Summary',
              outputMode: 'markdown',
              completion: 'Done',
            },
          }),
        }),
      };

      const onboarding = createOnboardingDomain({
        store,
        models: fakeModels,
        probeColdStart: async () => ({
          candidates: [],
          detectedLocalReadyCount: 0,
          localImportCount: 0,
          localImportSources: [],
          probedAt: Date.now(),
        }),
        saveBot: (input) => domains.handlers['bots.save']!(input) as Data,
        saveFlow: (input) => domains.handlers['flows.save']!(input) as Data,
      });

      // 1. planBlueprint strips directory defaultValue and mistyped number/select defaults so real flows.save succeeds.
      const planned = await onboarding.planBlueprint({ prompt: 'Audit docs', preferredKind: 'flow', language: 'en' });
      const plannedFields = planned.blueprint.flow?.inputFields ?? [];
      assert.equal(plannedFields.find((f) => f.name === 'targetDir')?.defaultValue, undefined);
      assert.equal(plannedFields.find((f) => f.name === 'maxItems')?.defaultValue, undefined);
      assert.equal(plannedFields.find((f) => f.name === 'depth')?.defaultValue, undefined);
      assert.equal(plannedFields.find((f) => f.name === 'validCount')?.defaultValue, 10);

      const committed = onboarding.commitBlueprint({ blueprint: planned.blueprint, runInitialTask: false });
      assert.equal(committed.kind, 'flow');

      // 2. Remote guardrail & domain defense-in-depth both block directory.defaultValue smuggling on commitBlueprint.
      const maliciousPayload = {
        blueprint: {
          ...planned.blueprint,
          flow: {
            ...planned.blueprint.flow!,
            inputFields: [{ name: 'targetDir', type: 'directory', required: false, defaultValue: dir }],
          },
        },
      };
      const ownerDevice = {
        deviceId: 'dev-owner',
        deviceName: 'Owner iPhone',
        platform: 'ios',
        principalId: 'owner',
        clientKind: 'mobile' as const,
      };
      const guardrailRes = evaluateRemoteGuardrail(store, 'onboarding.commitBlueprint', maliciousPayload, ownerDevice, {
        id: 'owner',
        preset: 'owner',
      } as never);
      assert.equal(guardrailRes.allowed, false);
      if (!guardrailRes.allowed) {
        assert.equal(guardrailRes.code, 'REMOTE_PRIVILEGE_REQUIRED');
        assert.equal(guardrailRes.details?.field, 'workspacePath');
      }

      assert.throws(
        () =>
          onboarding.commitBlueprint({
            ...maliciousPayload,
            origin: { principalId: 'owner', deviceId: 'dev-owner' },
          }),
        (err: unknown) => (err as { code?: string })?.code === 'REMOTE_PRIVILEGE_REQUIRED',
      );

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
