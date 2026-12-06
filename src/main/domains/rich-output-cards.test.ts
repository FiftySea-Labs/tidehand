import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type ExecutionResult,
  type Item,
  type Models,
  type PromptMessage,
  type Run,
  type ToolDefinition,
} from '../../shared/host';
import {
  buildA2uiSurface,
  formatA2uiActionMessage,
  resolveActionPayload,
  resolveBoundValue,
  setPointer,
} from '../../renderer/shared/execution/a2ui';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { estimateTokens } from './context';
import {
  compileInteractiveCard,
  MAX_CARD_ACTIONS,
  MAX_CARD_FIELDS,
  RENDER_INTERACTIVE_CARD_TOOL,
} from './interactive-card';
import {
  applyNoUiToolsFallback,
  BOT_RICH_OUTPUT_PROMPT,
  BOT_SCHEDULE_RICH_OUTPUT_PROMPT,
  HARNESS_NO_UI_TOOLS_FALLBACK_NOTE,
} from '../policy/rich-output-prompt';
import { createSideQuestion } from './side-question';
import { dispatch } from '../models/dispatch';
import { TABLE } from '../models/routes';
import type { Connection, Kind, Model, Runtime, Secrets } from '../models/types';

function makeHarness(dir: string, executor: (execution: Execution) => Promise<ExecutionResult>) {
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
  const models: Models = {
    handlers: {},
    execute: executor,
    steerCapability: () => 'queue-only',
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    store,
    runtime,
    domains,
    models,
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

async function waitRunTerminal(runtime: ReturnType<typeof createRuntime>, runId: string): Promise<Run> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const run = runtime.runs.get(runId);
    if (run && ['succeeded', 'failed', 'cancelled', 'interrupted', 'partial'].includes(run.status)) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Run ${runId} did not finish in time`);
}

test('compileInteractiveCard validates fields, blocks secret fields, and compiles into standard A2UI v0.9', () => {
  // Tool schema stays compact so it fits comfortably inside Antigravity / MCP tool budgets.
  const schemaBytes = Buffer.byteLength(JSON.stringify(RENDER_INTERACTIVE_CARD_TOOL), 'utf8');
  assert.ok(schemaBytes < 2_500, `Expected compact tool schema (<2500 bytes), got ${schemaBytes}`);

  const compiled = compileInteractiveCard({
    title: 'Release Checklist',
    description: 'Select target environment and deployment flags before proceeding.',
    fields: [
      {
        id: 'env',
        type: 'single_select',
        label: 'Environment',
        required: true,
        defaultValue: 'staging',
        options: [
          { value: 'staging', label: 'Staging' },
          { value: 'prod', label: 'Production' },
        ],
      },
      {
        id: 'regions',
        type: 'multi_select',
        label: 'Regions',
        defaultValue: ['us'],
        options: ['us', 'eu', 'ap'],
      },
      { id: 'version', type: 'text', label: 'Version', placeholder: 'v1.4.0', required: true },
      { id: 'notes', type: 'textarea', label: 'Release notes', defaultValue: 'Routine build' },
      { id: 'replicas', type: 'number', label: 'Replicas', defaultValue: 3 },
      { id: 'notify', type: 'toggle', label: 'Notify channel', defaultValue: true },
      { id: 'date', type: 'date', label: 'Target date', defaultValue: '2026-12-01' },
    ],
    actions: [
      { id: 'deploy', label: 'Deploy now', style: 'primary' },
      { id: 'rollback', label: 'Abort & rollback', style: 'danger' },
      { id: 'cancel', label: 'Cancel', style: 'secondary' },
    ],
  });

  assert.equal(compiled.fieldCount, 7);
  assert.equal(compiled.actionCount, 3);
  assert.equal(compiled.block.kind, 'a2ui');
  assert.ok(compiled.block.id.startsWith('a2ui:'));

  // Frontend A2UI parser consumes the compiled messages cleanly.
  const surface = buildA2uiSurface(compiled.block.messages, compiled.block.surfaceId);
  assert.equal(surface.title, 'Release Checklist');
  assert.equal(surface.rootId, 'root');
  assert.deepEqual(resolveBoundValue({ path: '/fields/env' }, surface.dataModel), ['staging']);
  assert.deepEqual(resolveBoundValue({ path: '/fields/regions' }, surface.dataModel), ['us']);
  assert.equal(resolveBoundValue({ path: '/fields/notify' }, surface.dataModel), true);
  assert.equal(resolveBoundValue({ path: '/fields/replicas' }, surface.dataModel), '3');

  // Mutate values and resolve primary button action payload.
  let model = setPointer(surface.dataModel, '/fields/env', ['prod']);
  model = setPointer(model, '/fields/version', 'v2.0.0');
  const deployBtn = surface.components.get('action-deploy')!;
  assert.equal(deployBtn.props.primary, true);
  assert.equal(deployBtn.props.validates, true);
  const cancelBtn = surface.components.get('action-cancel')!;
  assert.equal(cancelBtn.props.validates, false);

  const action = resolveActionPayload(deployBtn.props.action as Data, surface.surfaceId, deployBtn.id, model);
  assert.equal(action.name, 'deploy');
  assert.deepEqual(action.context.env, ['prod']);
  assert.equal(action.context.version, 'v2.0.0');
  assert.equal(action.context.notify, true);

  // Synthesizes a default Submit button when actions are omitted on a form card.
  const formDefault = compileInteractiveCard({
    title: 'Quick Input',
    fields: [{ id: 'topic', type: 'text', label: 'Topic' }],
  });
  assert.equal(formDefault.actionCount, 1);
  const formSurface = buildA2uiSurface(formDefault.block.messages);
  assert.ok(formSurface.components.has('action-submit'));

  // Confirmation card with actions only (no fields) compiles without updateDataModel.
  const confirmOnly = compileInteractiveCard({
    title: 'Confirm deletion?',
    description: 'This removes 3 temporary drafts.',
    actions: [
      { id: 'confirm_delete', label: 'Delete drafts', style: 'danger' },
      { id: 'keep', label: 'Keep', style: 'secondary' },
    ],
  });
  assert.equal(confirmOnly.fieldCount, 0);
  assert.equal(confirmOnly.actionCount, 2);
  assert.equal(confirmOnly.block.messages.length, 2);

  // Validation and security guards.
  assert.throws(
    () => compileInteractiveCard({ title: 'Empty card' }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );
  assert.throws(
    () =>
      compileInteractiveCard({
        title: 'Secret Trap',
        fields: [{ id: 'user_password', type: 'text', label: 'Password' }],
      }),
    (err: unknown) => err instanceof HostError && err.code === 'CARD_SECRET_FIELD_FORBIDDEN',
  );
  assert.throws(
    () =>
      compileInteractiveCard({
        title: 'API Key Trap',
        fields: [{ id: 'openai_api_key', type: 'text', label: 'Key' }],
      }),
    (err: unknown) => err instanceof HostError && err.code === 'CARD_SECRET_FIELD_FORBIDDEN',
  );
  assert.throws(
    () =>
      compileInteractiveCard({
        title: 'Duplicate IDs',
        fields: [
          { id: 'dup', type: 'text', label: 'One' },
          { id: 'dup', type: 'text', label: 'Two' },
        ],
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );
  assert.throws(
    () =>
      compileInteractiveCard({
        title: 'Proto Key',
        fields: [{ id: '__proto__', type: 'text', label: 'Bad' }],
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );
  assert.throws(
    () =>
      compileInteractiveCard({
        title: 'Too Many Fields',
        fields: Array.from({ length: MAX_CARD_FIELDS + 1 }, (_, i) => ({ id: `f${i}`, type: 'text', label: `F${i}` })),
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );
  assert.throws(
    () =>
      compileInteractiveCard({
        title: 'Too Many Actions',
        actions: Array.from({ length: MAX_CARD_ACTIONS + 1 }, (_, i) => ({ id: `a${i}`, label: `A${i}` })),
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );
});

test('render_interactive_card persists A2UI block on run & assistant message and records submitted action', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-card-e2e-'));
  let capturedTools: string[] = [];
  let capturedSystem = '';
  let toolReply: Data | undefined;

  const harness = makeHarness(dir, async (execution) => {
    capturedTools = (execution.prepared.tools ?? []).map((t) => t.name);
    capturedSystem = execution.prepared.messages.find((m) => m.role === 'system')?.content ?? '';
    toolReply = (await execution.callTool('attempt-1', 'call-card-1', 'render_interactive_card', {
      title: 'Choose Architecture',
      description: 'Pick your preferred deployment target.',
      fields: [
        {
          id: 'target',
          type: 'single_select',
          label: 'Target',
          required: true,
          defaultValue: 'local',
          options: [
            { value: 'local', label: 'Local SQLite' },
            { value: 'cloud', label: 'Cloud Relay' },
          ],
        },
      ],
      actions: [{ id: 'confirm', label: 'Confirm', style: 'primary' }],
    })) as Data;
    // Even with empty assistant text, settle() must persist the message because uiBlocks is present.
    return { text: '' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Architect',
      role: 'Help users plan deployments.',
    }) as { id: string };

    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-card-1',
      text: 'Help me pick a deployment setup.',
    }) as { sessionId: string; runId: string };

    const settled = await waitRunTerminal(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded');
    assert.ok(capturedTools.includes('render_interactive_card'));
    assert.ok(capturedTools.includes('render_html_preview'));
    assert.ok(capturedSystem.includes('render_interactive_card'));
    assert.ok(capturedSystem.includes('render_html_preview'));
    assert.ok(capturedSystem.includes('```mermaid'));
    assert.equal(toolReply?.ok, true);
    assert.equal(toolReply?.rendered, true);

    assert.equal(settled.uiBlocks?.length, 1);
    const runBlock = settled.uiBlocks?.[0];
    assert.equal(runBlock?.kind, 'a2ui');

    // Assistant message is persisted with the compiled A2UI block.
    const page = harness.domains.handlers['conversations.page']({
      botId: bot.id,
      sessionId: sent.sessionId,
      limit: 10,
    }) as {
      items: Array<{
        id: string;
        role: string;
        uiBlocks?: Array<{ id: string; kind: string; submittedAction?: { name: string; summary?: string } }>;
      }>;
    };
    const assistant = page.items.find((m) => m.role === 'assistant');
    assert.ok(assistant, 'expected persisted assistant message for card-only turn');
    assert.equal(assistant?.uiBlocks?.length, 1);
    const blockId = assistant!.uiBlocks![0]!.id;

    // Recording user submission persists submittedAction & submitted field values on the message.
    await harness.domains.handlers['mcpApps.recordA2uiAction']({
      botId: bot.id,
      sessionId: sent.sessionId,
      messageId: assistant!.id,
      blockId,
      actionName: 'confirm',
      summary: 'confirm (target=cloud)',
      values: { target: ['cloud'] },
    });

    const afterSubmit = harness.domains.handlers['conversations.page']({
      botId: bot.id,
      sessionId: sent.sessionId,
      limit: 10,
    }) as {
      items: Array<{
        id: string;
        uiBlocks?: Array<{
          id: string;
          submittedAction?: { name: string; summary?: string; values?: Record<string, unknown> };
        }>;
      }>;
    };
    const persisted = afterSubmit.items.find((m) => m.id === assistant!.id)?.uiBlocks?.[0];
    assert.equal(persisted?.submittedAction?.name, 'confirm');
    assert.equal(persisted?.submittedAction?.summary, 'confirm (target=cloud)');
    assert.deepEqual(persisted?.submittedAction?.values, { target: ['cloud'] });
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Prompt guidance token budget and scenario boundaries (schedule, follow_up, /side, Task)', async () => {
  // Prompts stay concise within token budgets.
  const promptTokens = estimateTokens(BOT_RICH_OUTPUT_PROMPT);
  assert.ok(promptTokens <= 180, `Expected BOT_RICH_OUTPUT_PROMPT <= 180 tokens, got ${promptTokens}`);
  const schedulePromptTokens = estimateTokens(BOT_SCHEDULE_RICH_OUTPUT_PROMPT);
  assert.ok(
    schedulePromptTokens <= 110,
    `Expected BOT_SCHEDULE_RICH_OUTPUT_PROMPT <= 110 tokens, got ${schedulePromptTokens}`,
  );

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-boundaries-'));
  let sideCapturedMessages: PromptMessage[] = [];
  let sideCapturedTools: ToolDefinition[] = [];
  const harness = makeHarness(dir, async (execution) => {
    if (execution.run.request.trigger === 'schedule_trial') {
      await execution.callTool('attempt-sched', 'call-sched-card', 'render_interactive_card', {
        title: 'Daily Audit Decisions',
        fields: [
          {
            id: 'missing_tags',
            type: 'single_select',
            label: '87 posts missing topic tag',
            options: [
              { value: 'keep_blank', label: 'Keep blank' },
              { value: 'backfill', label: 'Backfill tags' },
            ],
          },
        ],
        actions: [{ id: 'confirm', label: 'Apply choices', style: 'primary' }],
      });
      return { text: 'Daily audit complete. Pick your choices below.' };
    }
    return { text: 'ok' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'BoundaryBot',
      role: 'General helper.',
    }) as { id: string };
    const session = harness.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Check boundaries',
    }) as { id: string };

    // 1. Scheduled BOT runs (`schedule` and `schedule_trial`) expose non-blocking
    // `render_interactive_card` + compact schedule guidance while still forbidding blocking `ask_user`.
    const schedRun = harness.runtime.runs.start({
      requestId: 'sched-boundary-1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { instruction: 'Daily check' },
      origin: { scheduleId: 'sched-1' },
    });
    const schedPrepared = await harness.domains.prepare(schedRun);
    assert.ok((schedPrepared.tools ?? []).some((t) => t.name === 'render_interactive_card'));
    assert.ok((schedPrepared.tools ?? []).some((t) => t.name === 'render_html_preview'));
    assert.ok(!(schedPrepared.tools ?? []).some((t) => t.name === 'ask_user'));
    assert.ok(schedPrepared.messages[0]!.content.includes('render_interactive_card'));
    assert.ok(schedPrepared.messages[0]!.content.includes('Output capabilities (scheduled report):'));

    // 1b. Scheduled trial run can call render_interactive_card end-to-end and persist A2UI block non-blockingly.
    harness.store.put('schedules', {
      id: 'sched-trial-1',
      version: 1,
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      name: 'Daily Notion Audit',
      instruction: 'Check Notion items and present decision options.',
      frequency: 'daily',
      time: '09:30',
      enabled: true,
    });
    const trialRun = harness.runtime.runs.start({
      requestId: 'sched-trial-card-1',
      trigger: 'schedule_trial',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { instruction: 'Daily audit trial' },
      origin: { scheduleId: 'sched-trial-1', scheduleVersion: 1 },
    });
    const trialSettled = await waitRunTerminal(harness.runtime, trialRun.id);
    assert.equal(trialSettled.status, 'succeeded');
    assert.equal(trialSettled.uiBlocks?.length, 1);
    assert.equal(trialSettled.uiBlocks?.[0]?.kind, 'a2ui');
    const persistedMsg = harness.store.get<Item & { uiBlocks?: Array<{ kind: string }> }>(
      'messages',
      `run:${trialRun.id}`,
    );
    assert.equal(persistedMsg?.uiBlocks?.length, 1);
    assert.equal(persistedMsg?.uiBlocks?.[0]?.kind, 'a2ui');

    // 2. Follow-up BOT run must NOT get UI tools or rich output prompt.
    const followRun = harness.runtime.runs.start({
      requestId: 'follow-boundary-1',
      trigger: 'follow_up',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { instruction: 'Follow up on release status', historyScope: 0 },
      origin: { followUpId: 'fu-boundary-1' },
    });
    harness.store.put('follow_up_settings', { id: bot.id, version: 1, enabled: true });
    harness.store.put('follow_ups', {
      id: 'fu-boundary-1',
      botId: bot.id,
      sessionId: session.id,
      title: 'Release follow-up',
      condition: 'manual',
      status: 'queued',
      runId: followRun.id,
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const followPrepared = await harness.domains.prepare(followRun);
    assert.ok(!(followPrepared.tools ?? []).some((t) => t.name === 'render_interactive_card'));
    assert.ok(!(followPrepared.tools ?? []).some((t) => t.name === 'render_html_preview'));
    assert.ok(!followPrepared.messages[0]!.content.includes('Output capabilities:'));

    // 3. Task run allows render_html_preview (P1 visual artifact) but must NOT get render_interactive_card or BOT rich output prompt.
    const task = harness.domains.handlers['flows.save']({
      name: 'JSON Export Task',
      goal: 'Return structured metrics',
      steps: ['Compute metrics'],
      output: 'JSON array',
      outputMode: 'json',
    }) as { id: string };
    const taskRun = harness.runtime.runs.start({
      requestId: 'task-boundary-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: {},
    });
    const taskPrepared = await harness.domains.prepare(taskRun);
    assert.ok(!(taskPrepared.tools ?? []).some((t) => t.name === 'render_interactive_card'));
    assert.ok((taskPrepared.tools ?? []).some((t) => t.name === 'render_html_preview'));
    assert.ok(!taskPrepared.messages[0]!.content.includes('render_interactive_card'));

    // 4. Stateless Side Question (/side) keeps tools: [] and no interactive card prompt.
    const sideModels: Models = {
      handlers: {},
      async execute(execution) {
        sideCapturedMessages = execution.prepared.messages;
        sideCapturedTools = execution.prepared.tools ?? [];
        return { text: 'Concise side answer.' };
      },
    };
    const side = createSideQuestion(harness.store, sideModels);
    const sideRes = await side.ask({
      botId: bot.id,
      sessionId: session.id,
      question: 'What does this term mean?',
    });
    assert.equal(sideRes.answer, 'Concise side answer.');
    assert.equal(sideCapturedTools.length, 0);
    assert.ok(!sideCapturedMessages[0]!.content.includes('render_interactive_card'));
    assert.ok(!sideCapturedMessages[0]!.content.includes('render_html_preview'));
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('External tool-less harness (Codex) strips built-in UI tools and receives runtime fallback note without blocking routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-harness-fallback-'));
  const harness = makeHarness(dir, async () => ({ text: 'unused' }));
  try {
    const store = harness.store;
    const secrets: Secrets = {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    };

    const codexConn: Connection = {
      id: 'conn-codex',
      version: 1,
      kind: 'codex',
      name: 'Codex CLI',
      enabled: true,
      authMode: 'oauth',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };
    const codexModel: Model = {
      id: 'conn-codex:gpt-5-codex',
      connectionId: codexConn.id,
      identityEpoch: 1,
      modelId: 'gpt-5-codex',
      name: 'GPT-5 Codex',
      modelKey: 'openai/gpt-5-codex',
      source: 'catalog',
      available: true,
      verified: true,
      tools: false,
      efforts: [],
    };
    store.put(TABLE.connection, codexConn);
    store.put(TABLE.model, codexModel);

    let receivedMessages: PromptMessage[] = [];
    let receivedTools: ToolDefinition[] = [];
    const fakeCodexRuntime: Runtime = {
      tools: false,
      async run(input) {
        receivedMessages = input.messages;
        receivedTools = input.tools;
        input.sent();
        input.accepted();
        input.delta('```html-preview\n<div>fallback</div>\n```');
        return { text: '```html-preview\n<div>fallback</div>\n```' };
      },
    };
    const stubRuntime = (): Runtime => ({
      tools: true,
      async run() {
        throw new Error('unused');
      },
    });
    const runtimes: Record<Kind, Runtime> = {
      codex: fakeCodexRuntime,
      pi: stubRuntime(),
      opencode: stubRuntime(),
      claude: stubRuntime(),
      antigravity: stubRuntime(),
      'acp-plugin': stubRuntime(),
    };

    const bot = harness.domains.handlers['bots.save']({
      name: 'CodexBot',
      role: 'Code helper.',
      selection: { kind: 'direct', connectionId: codexConn.id, modelId: codexModel.modelId },
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-codex-fallback-1',
      text: 'Draw an interactive diagram.',
    }) as { runId: string };
    const run = harness.runtime.runs.get(sent.runId)!;
    const prepared = await harness.domains.prepare(run);
    // Built-in UI tools do NOT mark requiresTools, so routing to a tool-less harness succeeds.
    assert.equal(prepared.requiresTools, false);
    assert.ok((prepared.tools ?? []).some((t) => t.name === 'render_interactive_card'));

    const originalSystem = prepared.messages[0]!.content;
    const result = await dispatch(store, secrets, runtimes, {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-codex-1',
      phase: () => {},
      delta: () => {},
      callTool: async () => {
        throw new Error('unexpected tool call');
      },
      ask: async () => ({ decision: 'allow' }),
    });

    assert.ok(result.text?.includes('```html-preview'));
    assert.equal(receivedTools.length, 0);
    assert.ok(receivedMessages[0]!.content.includes(HARNESS_NO_UI_TOOLS_FALLBACK_NOTE));
    // Prepared messages must remain unmutated.
    assert.equal(prepared.messages[0]!.content, originalSystem);

    // Helper unit check: when tools ARE kept, no fallback note is appended.
    const unchanged = applyNoUiToolsFallback(prepared.messages, prepared.tools, prepared.tools ?? []);
    assert.strictEqual(unchanged, prepared.messages);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcpApps.recordA2uiAction bidirectionally syncs runs and linked BOT/group messages and supports task-log dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-a2ui-sync-'));
  const receivedUserTurns: string[] = [];
  const harness = makeHarness(dir, async (execution) => {
    if (execution.run.request.trigger === 'schedule') {
      await execution.callTool(
        `attempt-${execution.run.id}`,
        `call-card-${execution.run.id}`,
        'render_interactive_card',
        {
          title: 'Tracking Renewal',
          description: 'Choose whether to resume tracking.',
          fields: [
            {
              id: 'mode',
              type: 'single_select',
              label: 'Action',
              required: true,
              options: [
                { value: 'pause', label: 'Keep paused' },
                { value: 'renew', label: 'Create new tracking task' },
              ],
            },
            {
              id: 'conditions',
              type: 'textarea',
              label: 'New conditions',
            },
          ],
          actions: [
            { id: 'confirm', label: 'Apply', style: 'primary' },
            { id: 'keep_paused', label: 'Keep paused', style: 'secondary' },
          ],
        },
      );
      return { text: 'Use the card below to decide.' };
    }
    const text = typeof execution.run.request.input?.text === 'string' ? execution.run.request.input.text : '';
    receivedUserTurns.push(text);
    return { text: 'Received your card selection and created the new tracking task.' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'TrackerBot',
      role: 'Monitors items on a schedule.',
    }) as { id: string };
    const schedSessionId = harness.domains.ensureSession(bot.id, 'schedule', 'sched-tracker', 'Schedule · Tracker');
    harness.store.put('schedules', {
      id: 'sched-tracker',
      version: 1,
      mode: 'bot',
      targetId: bot.id,
      sessionId: schedSessionId,
      name: 'Tracker Schedule',
      instruction: 'Check tracking status',
      frequency: 'daily',
      time: '09:30',
      enabled: true,
    });

    // 1. Scheduled BOT run emits an A2UI card persisted to both `runs` and `messages['run:' + runId]`.
    const schedRun = harness.runtime.runs.start({
      requestId: 'sched-a2ui-sync-1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: schedSessionId },
      input: { instruction: 'Check tracking status' },
      origin: { scheduleId: 'sched-tracker', scheduleVersion: 1 },
    });
    const settled = await waitRunTerminal(harness.runtime, schedRun.id);
    assert.equal(settled.status, 'succeeded');
    const blockId = settled.uiBlocks?.[0]?.id;
    assert.ok(blockId, 'expected A2UI block on scheduled run');

    // 2. Submitting from Task Log (`RunDetailCanvas`) sends [A2UI Action] to the BOT session and calls recordA2uiAction({ runId }).
    const actionPayload = {
      name: 'confirm',
      surfaceId: 'card-test',
      sourceComponentId: 'action-confirm',
      timestamp: '2026-12-05T14:30:00.000Z',
      context: { mode: ['renew'], conditions: 'Track until next earnings' },
    };
    const formatted = formatA2uiActionMessage('confirm (mode=renew)', actionPayload);
    assert.ok(formatted.startsWith('[A2UI Action] confirm (mode=renew)\n```json\n'));

    const followUp = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: schedSessionId,
      requestId: 'task-log-a2ui-submit-1',
      text: formatted,
    }) as { sessionId: string; runId: string };
    assert.equal(followUp.sessionId, schedSessionId);
    const followUpSettled = await waitRunTerminal(harness.runtime, followUp.runId);
    assert.equal(followUpSettled.status, 'succeeded');
    assert.equal(receivedUserTurns.length, 1);
    assert.ok(receivedUserTurns[0]!.includes('[A2UI Action] confirm (mode=renew)'));

    const recorded = harness.domains.handlers['mcpApps.recordA2uiAction']({
      runId: schedRun.id,
      blockId,
      actionName: 'confirm',
      summary: 'confirm (mode=renew)',
      values: actionPayload.context,
    }) as { runId?: string; messageId?: string; botId?: string; sessionId?: string };

    assert.equal(recorded.runId, schedRun.id);
    assert.equal(recorded.messageId, `run:${schedRun.id}`);
    assert.equal(recorded.botId, bot.id);
    assert.equal(recorded.sessionId, schedSessionId);

    // Both `runs` and `messages` must reflect the submitted state immediately.
    const savedRun = harness.store.get<Item & { uiBlocks?: Array<{ submittedAction?: { name: string } }> }>(
      'runs',
      schedRun.id,
    );
    const savedMsg = harness.store.get<Item & { uiBlocks?: Array<{ submittedAction?: { name: string } }> }>(
      'messages',
      `run:${schedRun.id}`,
    );
    assert.equal(savedRun?.uiBlocks?.[0]?.submittedAction?.name, 'confirm');
    assert.equal(savedMsg?.uiBlocks?.[0]?.submittedAction?.name, 'confirm');

    // 3. Reverse direction: recording by `{ botId, sessionId, messageId }` also updates `runs[runId]`.
    const schedRun2 = harness.runtime.runs.start({
      requestId: 'sched-a2ui-sync-2',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: schedSessionId },
      input: { instruction: 'Check again' },
      origin: { scheduleId: 'sched-tracker', scheduleVersion: 1 },
    });
    const settled2 = await waitRunTerminal(harness.runtime, schedRun2.id);
    const blockId2 = settled2.uiBlocks?.[0]?.id;
    assert.ok(blockId2, 'expected A2UI block on second scheduled run');
    const revRec = harness.domains.handlers['mcpApps.recordA2uiAction']({
      botId: bot.id,
      sessionId: schedSessionId,
      messageId: `run:${schedRun2.id}`,
      blockId: blockId2,
      actionName: 'keep_paused',
      summary: 'keep_paused',
    }) as { runId?: string; messageId?: string };
    assert.equal(revRec.runId, schedRun2.id);
    assert.equal(revRec.messageId, `run:${schedRun2.id}`);
    const savedRun2 = harness.store.get<Item & { uiBlocks?: Array<{ submittedAction?: { name: string } }> }>(
      'runs',
      schedRun2.id,
    );
    assert.equal(savedRun2?.uiBlocks?.[0]?.submittedAction?.name, 'keep_paused');

    // 4. Mobile shape: `{ runId, messageId, payload }` without botId/sessionId succeeds and syncs both tables.
    const schedRun3 = harness.runtime.runs.start({
      requestId: 'sched-a2ui-sync-3',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: schedSessionId },
      input: { instruction: 'Check mobile shape' },
      origin: { scheduleId: 'sched-tracker', scheduleVersion: 1 },
    });
    const settled3 = await waitRunTerminal(harness.runtime, schedRun3.id);
    const blockId3 = settled3.uiBlocks?.[0]?.id;
    assert.ok(blockId3, 'expected A2UI block on third scheduled run');
    const mobRec = harness.domains.handlers['mcpApps.recordA2uiAction']({
      runId: schedRun3.id,
      messageId: `run:${schedRun3.id}`,
      blockId: blockId3,
      actionName: 'confirm',
      payload: { mode: ['pause'] },
      summary: 'confirm (mode=pause)',
    }) as { runId?: string; messageId?: string; botId?: string; sessionId?: string };
    assert.equal(mobRec.runId, schedRun3.id);
    assert.equal(mobRec.botId, bot.id);
    assert.equal(mobRec.sessionId, schedSessionId);
    const savedRun3 = harness.store.get<
      Item & {
        uiBlocks?: Array<{ submittedAction?: { name: string; values?: Record<string, unknown> } }>;
      }
    >('runs', schedRun3.id);
    const savedMsg3 = harness.store.get<
      Item & {
        uiBlocks?: Array<{ submittedAction?: { name: string; values?: Record<string, unknown> } }>;
      }
    >('messages', `run:${schedRun3.id}`);
    assert.deepEqual(savedRun3?.uiBlocks?.[0]?.submittedAction?.values, { mode: ['pause'] });
    assert.deepEqual(savedMsg3?.uiBlocks?.[0]?.submittedAction?.values, { mode: ['pause'] });

    // 5. Group chat run + group_messages bidirectional sync.
    harness.store.put('runs', {
      id: 'run-group-a2ui-1',
      status: 'succeeded',
      request: {
        requestId: 'req-grp-1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: 'grp-1', groupSessionId: 'gsess-1' },
      },
      uiBlocks: [{ id: 'a2ui:grp-card', kind: 'a2ui', surfaceId: 's-grp', messages: [] }],
      createdAt: Date.now(),
    });
    harness.store.put('group_messages', {
      id: 'run:run-group-a2ui-1',
      groupChatId: 'grp-1',
      groupSessionId: 'gsess-1',
      runId: 'run-group-a2ui-1',
      uiBlocks: [{ id: 'a2ui:grp-card', kind: 'a2ui', surfaceId: 's-grp', messages: [] }],
    });
    const grpRec = harness.domains.handlers['mcpApps.recordA2uiAction']({
      runId: 'run-group-a2ui-1',
      blockId: 'a2ui:grp-card',
      actionName: 'approve',
      summary: 'approve',
    }) as { runId?: string; messageId?: string; groupChatId?: string; groupSessionId?: string };
    assert.equal(grpRec.groupChatId, 'grp-1');
    assert.equal(grpRec.groupSessionId, 'gsess-1');
    const savedGrpMsg = harness.store.get<Item & { uiBlocks?: Array<{ submittedAction?: { name: string } }> }>(
      'group_messages',
      'run:run-group-a2ui-1',
    );
    assert.equal(savedGrpMsg?.uiBlocks?.[0]?.submittedAction?.name, 'approve');

    // 6. Archived BOT run rejects recordA2uiAction with BOT_ARCHIVED.
    const archivedBot = harness.domains.handlers['bots.save']({
      name: 'ArchivedBot',
      role: 'Retired helper.',
    }) as { id: string; version: number };
    harness.domains.handlers['bots.archive']({ id: archivedBot.id, expectedVersion: archivedBot.version });
    harness.store.put('runs', {
      id: 'run-archived-bot-1',
      status: 'succeeded',
      request: {
        requestId: 'req-arch-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: archivedBot.id },
        target: {},
      },
      uiBlocks: [{ id: 'a2ui:arch-card', kind: 'a2ui', surfaceId: 's-arch', messages: [] }],
      createdAt: Date.now(),
    });
    assert.throws(
      () =>
        harness.domains.handlers['mcpApps.recordA2uiAction']({
          runId: 'run-archived-bot-1',
          blockId: 'a2ui:arch-card',
          actionName: 'confirm',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BOT_ARCHIVED',
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
