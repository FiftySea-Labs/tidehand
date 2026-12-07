import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { createDomains } from '../domains';
import { PROACTIVE_STAY_SILENT_SPEC } from '../domains/proactive-tools';
import { toToolDefinition } from '../domains/tool-registry';
import { openWorkspace } from '../storage/sqlite';
import { FLOW_NO_UPDATE_SPEC, SCHEDULE_NO_UPDATE_SPEC } from '../domains/tools/flow-runtime-tools';
import { formatToolStepLabel } from './step-labels';

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase2-tools-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-phase2-ws-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  let onExecute: ((execution: Execution, attemptId: string) => Promise<void>) | undefined;

  runtime.configure(domains, {
    handlers: {},
    async execute(execution: Execution) {
      const attemptId = execution.attempt({ source: 'test' });
      if (onExecute) {
        await onExecute(execution, attemptId);
      }
      return { text: 'phase2-ok' };
    },
  });
  runtime.resume();

  return {
    dir,
    wsDir,
    store,
    runtime,
    domains,
    setOnExecute(fn: typeof onExecute) {
      onExecute = fn;
    },
    async waitRun(runId: string) {
      return Promise.race([
        runtime.runs.wait(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${runId}`)), 5000)),
      ]);
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

test('Phase 2: declarative step-label registry formats built-in, deferred tool_call, invoke_flow_tool, and MCP labels', () => {
  assert.equal(formatToolStepLabel('read_file', { path: '/tmp/foo/report.md' }), 'Read report.md');
  assert.equal(formatToolStepLabel('web_fetch', { url: 'https://docs.example.com/guide' }), 'Read docs.example.com');
  assert.equal(
    formatToolStepLabel('tool_call', { name: 'bind_skill', arguments: { skillId: 's1', bound: false } }),
    'Unbind skill',
  );
  assert.equal(
    formatToolStepLabel('invoke_flow_tool', {
      stepId: 's1',
      toolName: 'http_request',
      arguments: { method: 'post', url: 'https://api.example.com/v1' },
    }),
    'POST api.example.com',
  );
  assert.equal(formatToolStepLabel('mcp_linear_list', {}, 'Linear', 'list_issues'), 'Linear · list_issues');
});

test('Phase 2: terminalHint metadata propagates through toToolDefinition for turn-terminating hooks', () => {
  assert.equal(toToolDefinition(SCHEDULE_NO_UPDATE_SPEC).terminalHint, true);
  assert.equal(toToolDefinition(FLOW_NO_UPDATE_SPEC).terminalHint, true);
  assert.equal(toToolDefinition(PROACTIVE_STAY_SILENT_SPEC).terminalHint, true);
});

test('Phase 2: CapabilitySnapshot gates run_shell visibility cleanly in Plan Mode', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Plan Mode Shell Bot',
      role: 'Assistant',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    }) as { id: string };

    const normalSent = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-normal-shell',
      text: 'normal mode',
    }) as { sessionId: string; runId: string };
    let normalTools: string[] = [];
    h.setOnExecute(async (execution) => {
      normalTools = (execution.prepared.tools ?? []).map((t) => t.name);
    });
    const normalRun = await h.waitRun(normalSent.runId);
    assert.equal(normalRun.status, 'succeeded');
    assert.ok(normalTools.includes('run_shell'), 'run_shell should be advertised when Plan Mode is off');

    // Enable Plan Mode -> CapabilitySnapshot hides run_shell at decorate() time
    h.domains.handlers['conversations.setPlanMode']!({
      botId: bot.id,
      sessionId: normalSent.sessionId,
      enabled: true,
    });
    let planTools: string[] = [];
    let planDeferred: string[] = [];
    h.setOnExecute(async (execution) => {
      planTools = (execution.prepared.tools ?? []).map((t) => t.name);
      planDeferred = Array.isArray(execution.prepared.metadata?.deferredToolNames)
        ? (execution.prepared.metadata.deferredToolNames as string[])
        : [];
    });
    const planSent = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: normalSent.sessionId,
      requestId: 'req-plan-shell',
      text: 'plan mode',
    }) as { runId: string };
    const planRun = await h.waitRun(planSent.runId);
    assert.equal(planRun.status, 'succeeded');
    assert.equal(planTools.includes('run_shell'), false, 'run_shell must not be advertised in Plan Mode');
    assert.equal(planDeferred.includes('run_shell'), false, 'run_shell must not be deferred in Plan Mode');
  } finally {
    await h.cleanup();
  }
});

test('Phase 2: converged control-plane rejects removed duplicate sections and routes BOT tuning & skill binding through canonical tools', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Converged Bot',
      role: 'Assistant',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
      allowShell: false,
    }) as { id: string };

    const errors: Record<string, { code: string; details?: Data }> = {};
    let botUpdateRes: Data | undefined;
    let skillUnbindRes: Data | undefined;

    h.setOnExecute(async (execution, attemptId) => {
      const capture = async (key: string, toolName: string, args: Data) => {
        try {
          await execution.callTool(attemptId, `call-${key}`, toolName, args);
          errors[key] = { code: 'OK' };
        } catch (err) {
          errors[key] = err instanceof HostError ? { code: err.code, details: err.details } : { code: String(err) };
        }
      };

      // Legacy sections must fail loudly with guidance to canonical tools
      await capture('legacyBot', 'app_settings_update', { section: 'bot', patch: { name: 'X' } });
      await capture('legacyBotModel', 'app_settings_update', {
        section: 'bot_model',
        patch: { selection: null },
      });
      await capture('legacySkillBind', 'app_settings_update', {
        section: 'skills',
        patch: { skillId: 'system:tidehand-skill-manager', action: 'bind' },
      });
      await capture('legacySkillUnbind', 'app_settings_update', {
        section: 'skills',
        patch: { skillId: 'system:tidehand-skill-manager', action: 'unbind' },
      });

      // Fail-Guided self-escalation check on update_bot
      await capture('selfWidenShell', 'update_bot', { allowShell: true });

      // Canonical update_bot handles compaction + memory review tuning with direct-apply + Undo
      botUpdateRes = (await execution.callTool(attemptId, 'call-bot-tune', 'update_bot', {
        autoCompactThreshold: 0.72,
        memoryReviewEnabled: true,
        memoryReviewCadence: 'biweekly',
      })) as Data;

      // Canonical bind_skill works with target omitted (defaults to current BOT)
      skillUnbindRes = (await execution.callTool(attemptId, 'call-skill-unbind', 'bind_skill', {
        skillId: 'system:tidehand-skill-manager',
        bound: false,
      })) as Data;
    });

    const sent = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-converged-1',
      text: 'Verify converged control plane',
    }) as { runId: string };
    const settled = await h.waitRun(sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);

    assert.equal(errors.legacyBot?.code, 'INVALID_FIELD');
    assert.match(String(errors.legacyBot?.details?.reason ?? ''), /update_bot/);
    assert.equal(errors.legacyBotModel?.code, 'INVALID_FIELD');
    assert.match(String(errors.legacyBotModel?.details?.reason ?? ''), /update_bot/);
    assert.equal(errors.legacySkillBind?.code, 'INVALID_FIELD');
    assert.match(String(errors.legacySkillBind?.details?.reason ?? ''), /bind_skill/);
    assert.equal(errors.legacySkillUnbind?.code, 'INVALID_FIELD');
    assert.match(String(errors.legacySkillUnbind?.details?.reason ?? ''), /bind_skill/);

    assert.equal(errors.selfWidenShell?.code, 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN');
    assert.equal((errors.selfWidenShell?.details?.suggestedLink as Data | undefined)?.section, 'shell');

    assert.equal(botUpdateRes?.updated, true);
    assert.equal(botUpdateRes?.directApplied, true);
    assert.equal(botUpdateRes?.autoCompactThreshold, 0.72);
    assert.equal(botUpdateRes?.memoryReviewEnabled, true);
    assert.equal(botUpdateRes?.memoryReviewCadence, 'biweekly');

    assert.equal(skillUnbindRes?.ok, true);
    assert.equal(skillUnbindRes?.bound, false);
    assert.equal((skillUnbindRes?.target as Data | undefined)?.id, bot.id);

    // Undo both actions cleanly
    h.domains.handlers['controlActions.undo']!({ actionId: String(botUpdateRes?.controlActionId) });
    assert.equal(
      h.store.get<{ id: string; autoCompactThreshold?: number }>('bots', bot.id)?.autoCompactThreshold,
      undefined,
    );
    h.domains.handlers['controlActions.undo']!({ actionId: String(skillUnbindRes?.controlActionId) });
    assert.equal(h.store.get('skill_optouts', `bot:${bot.id}:system:tidehand-skill-manager`), undefined);
  } finally {
    await h.cleanup();
  }
});
