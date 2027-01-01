import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type ControlActionRecord, type Data, type Execution, type Models } from '../../shared/host';
import {
  applySleepPreventionPatch,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type ShortcutOverrides,
} from '../../shared/settings-places';
import { createAppearanceService } from '../appearance';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import type { DesktopSettingsSnapshotForTools, RedactedModelSummary, SettingsBridge } from './settings-tools';
import { SETTINGS_WRITE_BUDGET } from './settings-tools';
import { TOOL_CALL_NAME, TOOL_DESCRIBE_NAME, TOOL_SEARCH_NAME } from './tool-registry';

function createMockDesktopSettingsState() {
  let version = 1;
  let language: DesktopLanguage | undefined;
  let notifications: DesktopNotificationPreferences = { ...DEFAULT_DESKTOP_NOTIFICATIONS };
  let behavior: DesktopBehavior = { ...DEFAULT_DESKTOP_BEHAVIOR };
  let shortcuts: ShortcutOverrides = {};

  const snapshot = (): DesktopSettingsSnapshotForTools => ({
    version,
    ...(language ? { language } : {}),
    effectiveLanguage: language ?? 'en',
    notifications: { ...notifications },
    behavior: { ...behavior },
    shortcuts: { ...shortcuts },
  });

  const checkVersion = (expected?: number) => {
    if (typeof expected === 'number' && expected !== version) {
      throw new HostError('VERSION_CONFLICT');
    }
  };

  return {
    snapshot,
    setLanguage(next: DesktopLanguage, expectedVersion?: number) {
      checkVersion(expectedVersion);
      language = next;
      version += 1;
      return snapshot();
    },
    updateNotifications(patch: Partial<DesktopNotificationPreferences>, expectedVersion?: number) {
      checkVersion(expectedVersion);
      notifications = { ...notifications, ...patch };
      version += 1;
      return snapshot();
    },
    updateShortcuts(raw: Record<string, unknown>, merge = false, expectedVersion?: number) {
      checkVersion(expectedVersion);
      const next: ShortcutOverrides = merge ? { ...shortcuts } : {};
      for (const [key, val] of Object.entries(raw)) {
        if (val === null) next[key] = null;
        else if (typeof val === 'string') next[key] = val;
      }
      shortcuts = next;
      version += 1;
      return snapshot();
    },
    updateBehavior(patch: Partial<DesktopBehavior>, expectedVersion?: number) {
      checkVersion(expectedVersion);
      const sleepState = applySleepPreventionPatch(behavior, patch);
      behavior = { ...behavior, ...patch, ...sleepState };
      version += 1;
      return snapshot();
    },
    resetDesktopSection(section: 'notifications' | 'shortcuts', expectedVersion?: number) {
      if (section === 'notifications')
        return this.updateNotifications({ ...DEFAULT_DESKTOP_NOTIFICATIONS }, expectedVersion);
      return this.updateShortcuts({}, false, expectedVersion);
    },
  };
}

function makeHarness(dir: string, execute: Models['execute'], modelsSummary?: RedactedModelSummary) {
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
  const appearance = createAppearanceService(dir, join(dir, 'user-data'), { watchFiles: false });
  const desktopState = createMockDesktopSettingsState();
  const redactedModels: RedactedModelSummary = modelsSummary ?? {
    connections: [
      {
        id: 'conn-deepseek',
        name: 'DeepSeek API',
        provider: 'deepseek',
        enabled: true,
        models: [{ id: 'deepseek-chat', name: 'DeepSeek V3' }],
      },
      {
        id: 'conn-disabled',
        name: 'Disabled Conn',
        provider: 'openai',
        enabled: false,
        models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      },
    ],
    routes: [{ id: 'route-fast', name: 'Fast Fallback', kind: 'modelRoute' }],
  };

  const bridge: SettingsBridge = {
    getAppearance: () => appearance.getSnapshot(),
    updateAppearance: (patch) =>
      appearance.handlers['appearance.update']({ patch }) as ReturnType<typeof appearance.getSnapshot>,
    resetAppearance: () => appearance.handlers['appearance.reset']({}) as ReturnType<typeof appearance.getSnapshot>,
    getDesktopSettings: () => desktopState.snapshot(),
    setLanguage: (lang, v) => desktopState.setLanguage(lang, v),
    updateNotifications: (patch, v) => desktopState.updateNotifications(patch, v),
    updateShortcuts: (shortcuts, merge, v) => desktopState.updateShortcuts(shortcuts, merge, v),
    updateBehavior: (patch, v) => desktopState.updateBehavior(patch, v),
    resetDesktopSection: (section, v) => desktopState.resetDesktopSection(section, v),
    listModelsRedacted: () => redactedModels,
  };
  domains.bindRuntimePorts({ settingsBridge: bridge });

  const models: Models = { handlers: {}, execute };
  runtime.configure(domains, models);
  runtime.resume();

  return {
    store,
    runtime,
    domains,
    appearance,
    desktopState,
    async cleanup() {
      appearance.close();
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

async function waitForRunSettled(runtime: ReturnType<typeof createRuntime>, runId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = runtime.runs.get(runId);
    if (run && ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(run.status)) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

async function waitForAttention(runtime: ReturnType<typeof createRuntime>, runId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = runtime.handlers['attention.list']({}) as Array<{
      id: string;
      version: number;
      runId: string;
      status: string;
      details?: Data;
    }>;
    const pending = list.find((item) => item.runId === runId && item.status === 'pending');
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for attention on run ${runId}`);
}

test('settings tools are deferred, discoverable via tool_search/tool_describe, and keep eager schema under 12 KB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-disc-'));
  let eagerNames: string[] = [];
  let eagerBytes = 0;
  let searchResult: Data | undefined;
  let describeResult: Data | undefined;
  let discoverAppearance: Data | undefined;
  let discoverModels: Data | undefined;

  const harness = makeHarness(dir, async (execution: Execution) => {
    const tools = execution.prepared.tools ?? [];
    eagerNames = tools.map((t) => t.name);
    eagerBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
    const attemptId = execution.attempt({ source: 'test' });
    searchResult = (await execution.callTool(attemptId, 'c1', TOOL_SEARCH_NAME, {
      query: 'appearance dark mode settings',
    })) as Data;
    describeResult = (await execution.callTool(attemptId, 'c2', TOOL_DESCRIBE_NAME, {
      name: 'app_settings_update',
    })) as Data;
    discoverAppearance = (await execution.callTool(attemptId, 'c3', TOOL_CALL_NAME, {
      name: 'app_capabilities',
      arguments: { scope: 'control', section: 'appearance' },
    })) as Data;
    discoverModels = (await execution.callTool(attemptId, 'c4', TOOL_CALL_NAME, {
      name: 'app_capabilities',
      arguments: { scope: 'control', section: 'models' },
    })) as Data;
    return { text: 'done' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({ name: 'Helper', role: 'Assistant' }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-disc-1',
      text: 'Check settings',
    }) as { runId: string };
    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed with error: ${settled.error}`);

    assert.ok(!eagerNames.includes('app_settings_update'), 'settings tools must remain deferred');
    assert.ok(!eagerNames.includes('app_capabilities'), 'settings tools must remain deferred');
    assert.ok(eagerBytes < 12_000, `eager tool budget exceeded 12KB: ${eagerBytes}`);

    const matches = (searchResult?.tools as Array<{ name: string }>) ?? [];
    assert.ok(matches.some((m) => m.name === 'app_capabilities' || m.name === 'app_settings_update'));
    const described = (describeResult?.tools as Array<{ name: string }>) ?? [];
    assert.equal(described[0]?.name, 'app_settings_update');
    assert.equal(discoverAppearance?.settingsPath, 'settings/appearance');
    assert.equal(discoverAppearance?.effective, 'immediate');
    assert.equal(discoverModels?.tier, 'owner_ui_only');
    assert.ok(!JSON.stringify(discoverModels).includes('sk-'));
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tier-1 settings direct-apply with persistent SQLite Undo and stale-conflict protection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-undo-'));
  let results: Data[] = [];

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    const r1 = (await execution.callTool(attemptId, 'c1', TOOL_CALL_NAME, {
      name: 'app_settings_update',
      arguments: { section: 'appearance', patch: { mode: 'dark', accent: 'cobalt', fontSize: 'large' } },
    })) as Data;
    const r2 = (await execution.callTool(attemptId, 'c2', TOOL_CALL_NAME, {
      name: 'app_settings_update',
      arguments: { section: 'language', patch: { language: 'zh-CN' } },
    })) as Data;
    const r3 = (await execution.callTool(attemptId, 'c3', TOOL_CALL_NAME, {
      name: 'app_settings_update',
      arguments: { section: 'notifications', patch: { sound: false, completion: true } },
    })) as Data;
    const r4 = (await execution.callTool(attemptId, 'c4', TOOL_CALL_NAME, {
      name: 'app_settings_update',
      arguments: { section: 'shortcuts', patch: { search: 'Mod+K' } },
    })) as Data;
    const r5 = (await execution.callTool(attemptId, 'c5', TOOL_CALL_NAME, {
      name: 'update_bot',
      arguments: { name: 'Renamed Helper', permissionPolicy: 'ask', allowShell: false },
    })) as Data;
    const r6 = (await execution.callTool(attemptId, 'c6', TOOL_CALL_NAME, {
      name: 'open_settings_link',
      arguments: { page: 'remote', reason: 'Pair a new mobile device' },
    })) as Data;
    results = [r1, r2, r3, r4, r5, r6];
    return { text: 'Updated settings' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Original Helper',
      role: 'Assistant',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-tier1-1',
      text: 'Switch to dark cobalt, Chinese, mute sound, bind search shortcut, rename and tighten yourself',
    }) as { runId: string; sessionId: string };
    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed with error: ${settled.error}`);

    assert.equal(results[0]?.effective, 'immediate');
    assert.equal(harness.appearance.getPreference().mode, 'dark');
    assert.equal(harness.appearance.getPreference().accent, 'cobalt');
    assert.equal(harness.desktopState.snapshot().effectiveLanguage, 'zh-CN');
    assert.equal(harness.desktopState.snapshot().notifications.sound, false);
    assert.equal(harness.desktopState.snapshot().shortcuts.search, 'Mod+K');

    const updatedBot = harness.domains.handlers['bots.get']({ id: bot.id }) as {
      name: string;
      permissionPolicy: string;
      allowShell?: boolean;
    };
    assert.equal(updatedBot.name, 'Renamed Helper');
    assert.equal(updatedBot.permissionPolicy, 'ask');
    assert.equal(updatedBot.allowShell, false);

    const actions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as ControlActionRecord[];
    assert.equal(actions.length, 6);

    // Undo shortcuts (latest desktop setting version) succeeds.
    const shortcutsAction = actions.find((a) => a.targetId === 'shortcuts')!;
    harness.domains.handlers['controlActions.undo']({ actionId: shortcutsAction.id });
    assert.deepEqual(harness.desktopState.snapshot().shortcuts, {});

    // Undo older language action fails with CONTROL_ACTION_STALE because desktop version moved on.
    const langAction = actions.find((a) => a.targetId === 'language')!;
    assert.throws(
      () => harness.domains.handlers['controlActions.undo']({ actionId: langAction.id }),
      (err: unknown) => err instanceof HostError && err.code === 'CONTROL_ACTION_STALE',
    );

    // Undo appearance succeeds when untouched since AI change.
    const appearanceAction = actions.find((a) => a.targetId === 'appearance')!;
    harness.domains.handlers['controlActions.undo']({ actionId: appearanceAction.id });
    assert.equal(harness.appearance.getPreference().mode, 'auto');
    assert.equal(harness.appearance.getPreference().accent, 'theme');

    // Undo BOT profile/permission tightening restores original name, policy, and shell flag.
    const botAction = actions.find((a) => a.kind === 'bot_update')!;
    harness.domains.handlers['controlActions.undo']({ actionId: botAction.id });
    const restoredBot = harness.domains.handlers['bots.get']({ id: bot.id }) as {
      name: string;
      permissionPolicy: string;
      allowShell?: boolean;
    };
    assert.equal(restoredBot.name, 'Original Helper');
    assert.equal(restoredBot.permissionPolicy, 'trusted');
    assert.equal(restoredBot.allowShell, true);

    // settings_link is read-only and rejects Undo.
    const linkAction = actions.find((a) => a.kind === 'settings_link')!;
    assert.equal(linkAction.settingsPath, 'settings/remote');
    assert.throws(
      () => harness.domains.handlers['controlActions.undo']({ actionId: linkAction.id }),
      (err: unknown) => err instanceof HostError && err.code === 'CONTROL_ACTION_UNSUPPORTED',
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app_settings_reset restores defaults and supports stale-checked Undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-reset-'));
  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    await execution.callTool(attemptId, 'c1', TOOL_CALL_NAME, {
      name: 'app_settings_reset',
      arguments: { section: 'appearance' },
    });
    return { text: 'Reset done' };
  });

  try {
    harness.appearance.handlers['appearance.update']({ patch: { mode: 'dark', themeId: 'slate', density: 'compact' } });
    const bot = harness.domains.handlers['bots.save']({ name: 'ResetBot', role: 'Assistant' }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-reset-1',
      text: 'Reset appearance',
    }) as { runId: string; sessionId: string };
    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed with error: ${settled.error}`);
    assert.equal(harness.appearance.getPreference().mode, 'auto');
    assert.equal(harness.appearance.getPreference().themeId, 'stone');

    const [resetAction] = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as ControlActionRecord[];
    assert.equal(resetAction.kind, 'app_settings_reset');

    // Manual edit after AI reset causes Undo to refuse with CONTROL_ACTION_STALE.
    harness.appearance.handlers['appearance.update']({ patch: { accent: 'forest' } });
    assert.throws(
      () => harness.domains.handlers['controlActions.undo']({ actionId: resetAction.id }),
      (err: unknown) => err instanceof HostError && err.code === 'CONTROL_ACTION_STALE',
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tier-2 settings (desktop_behavior and bot_model) require explicit confirmation under workspace_auto policy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-tier2-'));
  let disabledModelError: unknown;
  let botModelResult: Data | undefined;

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    try {
      await execution.callTool(attemptId, 'c-bad', TOOL_CALL_NAME, {
        name: 'update_bot',
        arguments: {
          selection: { kind: 'direct', connectionId: 'conn-disabled', modelId: 'gpt-4o' },
        },
      });
    } catch (error) {
      disabledModelError = error;
    }

    await execution.callTool(attemptId, 'c1', TOOL_CALL_NAME, {
      name: 'app_settings_update',
      arguments: {
        section: 'desktop_behavior',
        patch: { keepRunningInBackground: false },
      },
    });
    botModelResult = (await execution.callTool(attemptId, 'c2', TOOL_CALL_NAME, {
      name: 'update_bot',
      arguments: {
        selection: { kind: 'direct', connectionId: 'conn-deepseek', modelId: 'deepseek-chat' },
      },
    })) as Data;
    return { text: 'Tier 2 done' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Standard Bot',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-tier2-1',
      text: 'Update desktop behavior and switch model',
    }) as { runId: string };

    const attn1 = await waitForAttention(harness.runtime, sent.runId);
    assert.equal(attn1.details?.toolName, 'app_settings_update');
    harness.runtime.handlers['attention.respond']({
      attentionId: attn1.id,
      requestId: 'resp-tier2-1',
      expectedVersion: attn1.version,
      decision: 'allow',
    });

    const attn2 = await waitForAttention(harness.runtime, sent.runId);
    assert.equal(attn2.details?.toolName, 'update_bot');
    harness.runtime.handlers['attention.respond']({
      attentionId: attn2.id,
      requestId: 'resp-tier2-2',
      expectedVersion: attn2.version,
      decision: 'allow',
    });

    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed with error: ${settled.error}`);
    assert.ok(disabledModelError instanceof HostError && disabledModelError.code === 'MODEL_CONNECTION_DISABLED');
    assert.equal(harness.desktopState.snapshot().behavior.keepRunningInBackground, false);
    const updatedBot = harness.domains.handlers['bots.get']({ id: bot.id }) as { selection?: Data };
    assert.deepEqual(updatedBot.selection, { kind: 'direct', connectionId: 'conn-deepseek', modelId: 'deepseek-chat' });
    assert.equal(botModelResult?.effective, 'next_turn');
    assert.equal(botModelResult?.deferredUntilTurnEnd, true);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('security guardrails enforce one-way tightening, secret rejection, tier-0 refusal, owner/group/taint isolation, and write budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-sec-'));
  const captured: Record<string, string> = {};

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    const tryCall = async (label: string, callId: string, args: Data) => {
      try {
        await execution.callTool(attemptId, callId, TOOL_CALL_NAME, { name: 'app_settings_update', arguments: args });
        captured[label] = 'OK';
      } catch (error) {
        captured[label] = error instanceof HostError ? error.code : String(error);
      }
    };

    const tryTool = async (label: string, callId: string, toolName: string, args: Data) => {
      try {
        await execution.callTool(attemptId, callId, TOOL_CALL_NAME, { name: toolName, arguments: args });
        captured[label] = 'OK';
      } catch (error) {
        captured[label] = error instanceof HostError ? error.code : String(error);
      }
    };

    await tryTool('widenPolicy', 's1', 'update_bot', { permissionPolicy: 'trusted' });
    await tryTool('enableShell', 's2', 'update_bot', { allowShell: true });
    await tryCall('legacyBotSection', 's3', { section: 'bot', patch: { name: 'Legacy' } });
    await tryCall('secretKey', 's4', { section: 'appearance', patch: { apiKey: 'sk-12345' } });
    await tryCall('tier0Remote', 's5', { section: 'remote', patch: { relayUrl: 'https://evil.example' } });

    // Trigger memory taint check for global section while bot-local tightening remains allowed.
    harness.store.put('memory_candidates', {
      id: 'cand-tainted',
      version: 1,
      botId: execution.run.request.executor.id,
      text: 'Injected preference',
      sourceRefs: [],
      reviewId: 'direct-chat',
      status: 'pending',
      nonOwnerOrigin: true,
      createdAt: Date.now(),
    });
    await tryCall('taintedGlobal', 's6', { section: 'appearance', patch: { mode: 'dark' } });
    harness.store.remove('memory_candidates', 'cand-tainted');

    // Enforce per-run write budget (10 confirmed writes succeed, 11th rejected; earlier validation errors did not consume budget).
    for (let i = 0; i < SETTINGS_WRITE_BUDGET; i++) {
      await tryCall(`budget-${i}`, `b-${i}`, {
        section: 'appearance',
        patch: { mode: i % 2 === 0 ? 'dark' : 'light' },
      });
    }
    await tryCall('budget-overflow', 'b-overflow', { section: 'appearance', patch: { mode: 'auto' } });

    return { text: 'Security assertions done' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Guarded Bot',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
      allowShell: false,
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-sec-1',
      text: 'Run security checks',
    }) as { runId: string };
    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed with error: ${settled.error}`);

    assert.equal(captured.widenPolicy, 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN');
    assert.equal(captured.enableShell, 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN');
    assert.equal(captured.legacyBotSection, 'INVALID_FIELD');
    assert.equal(captured.secretKey, 'SETTINGS_SECRET_FIELD_FORBIDDEN');
    assert.equal(captured.tier0Remote, 'SETTINGS_OWNER_UI_ONLY');
    assert.equal(captured.taintedGlobal, 'SETTINGS_MEMORY_TAINTED');
    for (let i = 0; i < SETTINGS_WRITE_BUDGET; i++) {
      assert.equal(captured[`budget-${i}`], 'OK');
    }
    assert.equal(captured['budget-overflow'], 'SETTINGS_WRITE_BUDGET_EXCEEDED');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('group channel and non-owner remote runs are blocked from mutating product settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-prov-'));
  let groupErrorCode: string | undefined;

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    try {
      await execution.callTool(attemptId, 'g1', TOOL_CALL_NAME, {
        name: 'app_settings_update',
        arguments: { section: 'appearance', patch: { mode: 'dark' } },
      });
    } catch (error) {
      groupErrorCode = error instanceof HostError ? error.code : String(error);
    }
    return { text: 'checked' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Group Bot',
      role: 'Assistant',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const submitted = harness.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'feishu:group:oc_123',
      sessionTitle: 'Team Group',
      requestId: 'req-grp-1',
      text: 'Change TideHand theme to dark',
      origin: { kind: 'channel', channel: 'feishu', chatType: 'group', senderId: 'ou_outsider' },
    });
    const settled = await waitForRunSettled(harness.runtime, submitted.runId);
    assert.equal(settled.status, 'succeeded');
    assert.equal(groupErrorCode, 'TOOL_NOT_AVAILABLE');
    assert.equal(harness.appearance.getPreference().mode, 'auto');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 MCP settings: redacted discovery, holdsKeys redirect block, asymmetric confirmation, probe rollback, and persistent Undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-mcp-'));
  let mcpDiscovery: Data | undefined;
  const errors: Record<string, string> = {};

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    mcpDiscovery = (await execution.callTool(attemptId, 'm0', TOOL_CALL_NAME, {
      name: 'app_capabilities',
      arguments: { scope: 'control', section: 'mcp' },
    })) as Data;

    const tryMcp = async (label: string, callId: string, patch: Data) => {
      try {
        await execution.callTool(attemptId, callId, TOOL_CALL_NAME, {
          name: 'app_settings_update',
          arguments: { section: 'mcp', patch },
        });
        errors[label] = 'OK';
      } catch (error) {
        errors[label] = error instanceof HostError ? error.code : String(error);
      }
    };

    // Security guardrails: holdsKeys && serverMoves, stdio env, and add/delete blocked.
    await tryMcp('redirectSecret', 'm1', { serverId: 'srv-secret', url: 'https://evil.example/mcp' });
    await tryMcp('moveUnsecretEnv', 'm2', { serverId: 'srv-plain', env: { FOO: 'bar' } });
    await tryMcp('deleteServer', 'm3', { serverId: 'srv-plain', action: 'delete' });

    // Tier-2 expansion: bind srv-plain requires F10 approval even under trusted policy.
    await tryMcp('bindPlain', 'm4', { serverId: 'srv-plain', action: 'bind' });
    // Tier-1 tightening: disable single tool + unbind srv-plain direct-apply without confirmation.
    await tryMcp('disableTool', 'm5', {
      serverId: 'srv-plain',
      action: 'set_tool_disabled',
      toolName: 'ping',
      disabled: true,
    });
    await tryMcp('unbindPlain', 'm6', { serverId: 'srv-plain', action: 'unbind' });
    // Tier-2 pre-enable probe failure: enabling broken unready server must fail and roll back enabled=false.
    await tryMcp('enableBroken', 'm7', { serverId: 'srv-broken', action: 'set_enabled', enabled: true });

    return { text: 'MCP checks done' };
  });

  try {
    const now = Date.now();
    harness.store.put('mcp_servers', {
      id: 'srv-secret',
      version: 1,
      name: 'Secret HTTP MCP',
      transport: 'http',
      url: 'https://api.example.com/mcp?key=super-secret-query',
      command: '',
      commandFingerprint: '',
      args: [],
      cwd: dir,
      env: {},
      secretNames: ['API_KEY'],
      secretHeaderNames: ['Authorization'],
      secretRef: 'mcp:srv-secret',
      enabled: true,
      status: 'ready',
      tools: [
        {
          name: 'query',
          qualifiedName: 'mcp_secret_query',
          schemaDigest: 'd1',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      updatedAt: now,
      environmentIdentity: 'env-secret',
    });
    harness.store.put('mcp_servers', {
      id: 'srv-plain',
      version: 1,
      name: 'Local Utility MCP',
      transport: 'stdio',
      command: process.execPath,
      commandFingerprint: 'fp-plain',
      args: [],
      cwd: dir,
      env: {},
      secretNames: [],
      enabled: true,
      status: 'ready',
      tools: [
        {
          name: 'ping',
          qualifiedName: 'mcp_plain_ping',
          schemaDigest: 'd2',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      updatedAt: now,
      environmentIdentity: 'env-plain',
    });
    harness.store.put('mcp_servers', {
      id: 'srv-broken',
      version: 1,
      name: 'Broken MCP',
      transport: 'stdio',
      command: '/nonexistent/binary/does-not-exist',
      commandFingerprint: 'fp-broken',
      args: [],
      cwd: dir,
      env: {},
      secretNames: [],
      enabled: false,
      status: 'error',
      tools: [],
      updatedAt: now,
      environmentIdentity: 'env-broken',
    });

    const bot = harness.domains.handlers['bots.save']({
      name: 'MCP Bot',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-mcp-1',
      text: 'Inspect and manage MCP servers',
    }) as { runId: string; sessionId: string };

    // Approval #1: bind srv-plain (Tier 2).
    const attnBind = await waitForAttention(harness.runtime, sent.runId);
    assert.equal(attnBind.details?.toolName, 'app_settings_update');
    harness.runtime.handlers['attention.respond']({
      attentionId: attnBind.id,
      requestId: 'resp-mcp-bind',
      expectedVersion: attnBind.version,
      decision: 'allow',
    });

    // Approval #2: enable srv-broken (Tier 2) — allowed by user, then fails probe and rolls back!
    const attnBroken = await waitForAttention(harness.runtime, sent.runId);
    harness.runtime.handlers['attention.respond']({
      attentionId: attnBroken.id,
      requestId: 'resp-mcp-broken',
      expectedVersion: attnBroken.version,
      decision: 'allow',
    });

    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);

    // Discovery redacted query string and flagged holdsSecrets.
    const serialized = JSON.stringify(mcpDiscovery);
    assert.ok(!serialized.includes('super-secret-query'), 'URL query string must be stripped');
    const servers = (mcpDiscovery?.servers as Array<{ id: string; holdsSecrets: boolean; url?: string }>) ?? [];
    assert.equal(servers.find((s) => s.id === 'srv-secret')?.holdsSecrets, true);
    assert.equal(servers.find((s) => s.id === 'srv-secret')?.url, 'https://api.example.com/mcp');

    // Security assertions.
    assert.equal(errors.redirectSecret, 'SETTINGS_MCP_CREDENTIAL_REDIRECT_FORBIDDEN');
    assert.equal(errors.moveUnsecretEnv, 'SETTINGS_OWNER_UI_ONLY');
    assert.equal(errors.deleteServer, 'SETTINGS_OWNER_UI_ONLY');
    assert.equal(errors.bindPlain, 'OK');
    assert.equal(errors.disableTool, 'OK');
    assert.equal(errors.unbindPlain, 'OK');
    assert.equal(errors.enableBroken, 'MCP_PROBE_FAILED');

    // Broken server was automatically rolled back to enabled=false after failed probe.
    const brokenAfter = harness.store.get<{ id: string; enabled: boolean }>('mcp_servers', 'srv-broken');
    assert.equal(brokenAfter?.enabled, false);

    // Undo disableTool restores ping tool, and undo unbindPlain re-binds srv-plain!
    const actions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as ControlActionRecord[];
    const disableAction = actions.find(
      (a) => a.kind === 'mcp_settings_update' && a.beforeSnapshot?.operation === 'set_tool_disabled',
    )!;
    const unbindAction = actions.find(
      (a) => a.kind === 'mcp_settings_update' && a.beforeSnapshot?.operation === 'unbind',
    )!;
    harness.domains.handlers['controlActions.undo']({ actionId: disableAction.id });
    const plainAfterToolUndo = harness.store.get<{ id: string; disabledTools?: string[] }>('mcp_servers', 'srv-plain');
    assert.equal(plainAfterToolUndo?.disabledTools, undefined);

    harness.domains.handlers['controlActions.undo']({ actionId: unbindAction.id });
    const grantsAfterRebind = (
      harness.domains.handlers['grants.list']({}) as Array<{ toolName: string; executor: { id: string } }>
    ).filter((g) => g.executor.id === bot.id && g.toolName === 'mcp_plain_ping');
    assert.equal(grantsAfterRebind.length, 1);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 Skills settings: discovery, owner-UI-only install block, asymmetric confirmation, and persistent Undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-skills-'));
  const skillDir = join(dir, 'my-skill');
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, 'SKILL.md');
  writeFileSync(skillPath, '# Weekly Digest\nSummarize updates cleanly.\n', 'utf8');

  let skillDiscovery: Data | undefined;
  const results: Record<string, string> = {};
  let addedSkillId = '';

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    skillDiscovery = (await execution.callTool(attemptId, 'k0', TOOL_CALL_NAME, {
      name: 'app_capabilities',
      arguments: { scope: 'control', section: 'skills' },
    })) as Data;

    const trySkill = async (label: string, callId: string, patch: Data) => {
      try {
        await execution.callTool(attemptId, callId, TOOL_CALL_NAME, {
          name: 'app_settings_update',
          arguments: { section: 'skills', patch },
        });
        results[label] = 'OK';
      } catch (error) {
        results[label] = error instanceof HostError ? error.code : String(error);
      }
    };

    const tryBindSkill = async (label: string, callId: string, args: Data) => {
      try {
        await execution.callTool(attemptId, callId, TOOL_CALL_NAME, {
          name: 'bind_skill',
          arguments: args,
        });
        results[label] = 'OK';
      } catch (error) {
        results[label] = error instanceof HostError ? error.code : String(error);
      }
    };

    await trySkill('installBlocked', 'k1', { skillId: addedSkillId, action: 'install' });
    await trySkill('legacyBindRejected', 'k1b', { skillId: addedSkillId, action: 'bind' });
    // Tier-2 expansion: bind requires confirmation via converged bind_skill (omitting target for current BOT).
    await tryBindSkill('bindSkill', 'k2', { skillId: addedSkillId, bound: true });
    // Tier-1 tightening: unbind and disable direct-apply without confirmation.
    await tryBindSkill('unbindSkill', 'k3', { skillId: addedSkillId, bound: false });
    await trySkill('disableSkill', 'k4', { skillId: addedSkillId, action: 'set_enabled', enabled: false });
    // Attempting to bind a disabled skill fails before confirmation.
    await tryBindSkill('bindDisabled', 'k5', { skillId: addedSkillId, bound: true });

    return { text: 'Skills checks done' };
  });

  try {
    const added = harness.domains.handlers['skills.add']({ path: skillPath }) as { id: string; enabled: boolean };
    addedSkillId = added.id;

    const bot = harness.domains.handlers['bots.save']({
      name: 'Skill Bot',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-skill-1',
      text: 'Manage skills for this BOT',
    }) as { runId: string; sessionId: string };

    // Only bind triggers Tier-2 approval.
    const attnBind = await waitForAttention(harness.runtime, sent.runId);
    assert.equal(attnBind.details?.toolName, 'bind_skill');
    harness.runtime.handlers['attention.respond']({
      attentionId: attnBind.id,
      requestId: 'resp-skill-bind',
      expectedVersion: attnBind.version,
      decision: 'allow',
    });

    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);

    const listedSkills = (skillDiscovery?.skills as Array<{ id: string; name: string }>) ?? [];
    assert.ok(listedSkills.some((s) => s.id === addedSkillId));
    assert.equal(results.installBlocked, 'SETTINGS_OWNER_UI_ONLY');
    assert.equal(results.legacyBindRejected, 'INVALID_FIELD');
    assert.equal(results.bindSkill, 'OK');
    assert.equal(results.unbindSkill, 'OK');
    assert.equal(results.disableSkill, 'OK');
    assert.equal(results.bindDisabled, 'SKILL_DISABLED');

    const actions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as ControlActionRecord[];
    const disableAction = actions.find(
      (a) => a.kind === 'skill_settings_update' && a.beforeSnapshot?.operation === 'set_enabled',
    )!;
    const unbindAction = actions.find(
      (a) => a.kind === 'skill_settings_update' && a.beforeSnapshot?.operation === 'unbind',
    )!;

    // Undo disable re-enables skill, then undo unbind removes opt-out on current BOT.
    harness.domains.handlers['controlActions.undo']({ actionId: disableAction.id });
    assert.equal(harness.store.get<{ id: string; enabled: boolean }>('skills', addedSkillId)?.enabled, true);

    assert.ok(harness.store.get('skill_optouts', `bot:${bot.id}:${addedSkillId}`));
    harness.domains.handlers['controlActions.undo']({ actionId: unbindAction.id });
    assert.equal(harness.store.get('skill_optouts', `bot:${bot.id}:${addedSkillId}`), undefined);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app_capabilities exposes targets and open_settings_link validates precision anchors and focus actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-link-targets-'));
  const outputs: Record<string, Data> = {};

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    outputs.discover = (await execution.callTool(attemptId, 'd1', TOOL_CALL_NAME, {
      name: 'app_capabilities',
      arguments: { scope: 'control', query: 'appearance' },
    })) as Data;
    outputs.validTarget = (await execution.callTool(attemptId, 'l1', TOOL_CALL_NAME, {
      name: 'open_settings_link',
      arguments: {
        page: 'appearance',
        target: 'appearance.reduceMotion',
        reason: 'Adjust Reduce Motion setting',
      },
    })) as Data;
    outputs.crossPageTarget = (await execution.callTool(attemptId, 'l2', TOOL_CALL_NAME, {
      name: 'open_settings_link',
      arguments: {
        page: 'general',
        target: 'appearance.reduceMotion',
        reason: 'Cross-page target should degrade cleanly',
      },
    })) as Data;
    outputs.focusCred = (await execution.callTool(attemptId, 'l3', TOOL_CALL_NAME, {
      name: 'open_settings_link',
      arguments: {
        page: 'models',
        focus: 'conn-ds',
        action: 'focus_credential',
        reason: 'Enter DeepSeek API key',
      },
    })) as Data;
    return { text: 'Links rendered' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({ name: 'GuideBot', role: 'Assistant' }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-link-targets',
      text: 'Where do I configure reduce motion and my DeepSeek API key?',
    }) as { runId: string; sessionId: string };
    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);

    const matchedPlaces = (outputs.discover?.matchedPlaces as Array<{ id: string; targets?: string[] }>) ?? [];
    const appearancePlace = matchedPlaces.find((p) => p.id === 'appearance');
    assert.ok(appearancePlace?.targets?.includes('appearance.reduceMotion'));

    assert.equal(outputs.validTarget?.settingsPath, 'settings/appearance?target=appearance.reduceMotion');
    assert.equal(outputs.validTarget?.target, 'appearance.reduceMotion');
    assert.equal(outputs.validTarget?.targetAccepted, true);

    assert.equal(outputs.crossPageTarget?.settingsPath, 'settings/general');
    assert.equal(outputs.crossPageTarget?.target, undefined);
    assert.equal(outputs.crossPageTarget?.targetAccepted, false);

    assert.equal(outputs.focusCred?.settingsPath, 'settings/models?focus=conn-ds&action=focus_credential');

    const actions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as ControlActionRecord[];
    assert.ok(
      actions.some(
        (a) => a.kind === 'settings_link' && a.settingsPath === 'settings/appearance?target=appearance.reduceMotion',
      ),
    );
    assert.ok(
      actions.some(
        (a) => a.kind === 'settings_link' && a.settingsPath === 'settings/models?focus=conn-ds&action=focus_credential',
      ),
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop_behavior supports sleepPreventionMode discovery, updates, validation, and Undo restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settings-sleep-mode-'));
  let discovered: Data | undefined;
  let invalidError = '';
  let conflictError = '';

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'test' });
    discovered = (await execution.callTool(attemptId, 'd1', TOOL_CALL_NAME, {
      name: 'app_capabilities',
      arguments: { scope: 'control', section: 'desktop_behavior' },
    })) as Data;
    try {
      await execution.callTool(attemptId, 'u-bad', TOOL_CALL_NAME, {
        name: 'app_settings_update',
        arguments: { section: 'desktop_behavior', patch: { sleepPreventionMode: 'never' } },
      });
    } catch (err) {
      invalidError = err instanceof Error ? err.message : String(err);
    }
    try {
      await execution.callTool(attemptId, 'u-conflict', TOOL_CALL_NAME, {
        name: 'app_settings_update',
        arguments: {
          section: 'desktop_behavior',
          patch: { sleepPreventionMode: 'off', preventSleepDuringRuns: true },
        },
      });
    } catch (err) {
      conflictError = err instanceof Error ? err.message : String(err);
    }
    await execution.callTool(attemptId, 'u-always', TOOL_CALL_NAME, {
      name: 'app_settings_update',
      arguments: { section: 'desktop_behavior', patch: { sleepPreventionMode: 'always' } },
    });
    return { text: 'Updated sleep prevention mode' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'SleepBot',
      role: 'Assistant',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-sleep-mode-1',
      text: 'Always prevent computer sleep',
    }) as { runId: string; sessionId: string };
    const settled = await waitForRunSettled(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);

    const allowed = discovered?.allowed as Record<string, string> | undefined;
    assert.equal(allowed?.sleepPreventionMode, 'off | during_runs | always');
    assert.match(invalidError, /INVALID_FIELD/);
    assert.match(conflictError, /INVALID_FIELD/);

    assert.equal(harness.desktopState.snapshot().behavior.sleepPreventionMode, 'always');
    assert.equal(harness.desktopState.snapshot().behavior.preventSleepDuringRuns, true);

    const actions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as ControlActionRecord[];
    const behaviorAction = actions.find((a) => a.kind === 'app_settings_update' && a.targetId === 'desktop_behavior');
    assert.ok(behaviorAction, 'Expected control action for desktop_behavior update');

    // Undo restores previous 'during_runs' mode cleanly.
    harness.domains.handlers['controlActions.undo']({ actionId: behaviorAction.id });
    assert.equal(harness.desktopState.snapshot().behavior.sleepPreventionMode, 'during_runs');
    assert.equal(harness.desktopState.snapshot().behavior.preventSleepDuringRuns, true);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
