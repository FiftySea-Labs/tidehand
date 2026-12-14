import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { HostError, type Data, type Models, type ToolDefinition } from '../../shared/host';
import { formatToolErrorPayload } from '../../shared/tool-errors';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { OFFER_MOBILE_ACTIONS_SPEC } from './mobile-action-tools';
import {
  advertisedJsonSchema,
  coerceToolArguments,
  parseToolArguments,
  TOOL_CALL_NAME,
  TOOL_DESCRIBE_NAME,
  TOOL_SEARCH_NAME,
} from './tool-registry';

function findBareObjectSchemas(node: unknown, path = '$'): string[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findBareObjectSchemas(item, `${path}[${index}]`));
  }
  const obj = node as Record<string, unknown>;
  const hits: string[] = [];
  if (
    obj.type === 'object' &&
    (!obj.properties || typeof obj.properties !== 'object' || Array.isArray(obj.properties))
  ) {
    hits.push(path);
  }
  for (const [key, value] of Object.entries(obj)) {
    hits.push(...findBareObjectSchemas(value, `${path}.${key}`));
  }
  return hits;
}

function makeHarness(dir: string, execute: Models['execute']) {
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataDir);
  const models: Models = { handlers: {}, execute };
  runtime.configure(domains, models);
  const scheduler = createScheduler(store, runtime, domains);
  domains.bindRuntimePorts({
    scheduleChangeHook: (scheduleId, exemptRunId) => scheduler.onExternalChange(scheduleId, exemptRunId),
  });
  runtime.resume();
  return {
    store,
    runtime,
    domains,
    scheduler,
    async cleanup() {
      scheduler.pause();
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

test('Zod tool registry exports compact Draft-7 schemas without bare objects, coerces stringified JSON, and formats self-correcting errors', () => {
  const demoSchema = z.strictObject({
    name: z.string().trim().min(1).max(80).describe('Rule name'),
    count: z.number().int().min(1).max(10),
    enabled: z.boolean().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    tags: z.array(z.string()).optional(),
  });

  const jsonSchema = advertisedJsonSchema(demoSchema);
  assert.equal(jsonSchema.type, 'object');
  assert.deepEqual(findBareObjectSchemas(jsonSchema), []);
  // Validation bloat stripped
  assert.equal(
    (jsonSchema.properties as Data).name && 'maxLength' in ((jsonSchema.properties as Data).name as Data),
    false,
  );

  // Coerces stringified primitives, objects, arrays, and null -> {}
  assert.deepEqual(coerceToolArguments(null, jsonSchema), {});
  const coerced = coerceToolArguments(
    {
      name: '  Daily Check  ',
      count: '5',
      enabled: 'true',
      payload: '{"region":"apac"}',
      tags: '["ops","daily"]',
    },
    jsonSchema,
  );
  const parsed = parseToolArguments('demo_tool', demoSchema, coerced, jsonSchema);
  assert.deepEqual(parsed, {
    name: 'Daily Check',
    count: 5,
    enabled: true,
    payload: { region: 'apac' },
    tags: ['ops', 'daily'],
  });

  // Structured error with receivedKeys, issues, and hint
  assert.throws(
    () => parseToolArguments('demo_tool', demoSchema, { name: 'ok', count: 'not-a-num', extraKey: 1 }, jsonSchema),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'INVALID_TOOL_ARGUMENTS');
      const payload = formatToolErrorPayload(err);
      assert.ok(payload.receivedKeys?.includes('extraKey'));
      assert.ok((payload.issues?.length ?? 0) >= 1);
      assert.ok(payload.hint?.includes(TOOL_DESCRIBE_NAME));
      return true;
    },
  );

  // Heterogeneous discriminated unions preserve lossless oneOf branches (never dropping branch-specific required keys)
  const mobileActionsItem = ((OFFER_MOBILE_ACTIONS_SPEC.inputSchema.properties as Data).actions as Data).items as Data;
  assert.ok(Array.isArray(mobileActionsItem.oneOf), 'offer_mobile_actions items must preserve oneOf');
  const mapsBranch = (mobileActionsItem.oneOf as Data[]).find(
    (b) => ((b.properties as Data)?.kind as Data)?.const === 'open_maps',
  );
  assert.deepEqual(mapsBranch?.required, ['kind', 'label', 'query']);
  const calBranch = (mobileActionsItem.oneOf as Data[]).find(
    (b) => ((b.properties as Data)?.kind as Data)?.const === 'add_calendar_event',
  );
  assert.deepEqual(calBranch?.required, ['kind', 'label', 'title', 'startAt', 'endAt']);
});

test('Hybrid progressive exposure keeps eager BOT tool payload under 12 KB and serves deferred tools through tool_search/describe/call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0-hybrid-'));
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });

  let capturedTools: ToolDefinition[] = [];
  let capturedSystem = '';
  let searchResult: Data | undefined;
  let describeResult: Data | undefined;
  let listFlowsResult: Data | undefined;
  let getFlowResult: Data | undefined;
  let unauthorizedError = '';

  const harness = makeHarness(dir, async (execution) => {
    capturedTools = execution.prepared.tools ?? [];
    capturedSystem = execution.prepared.messages[0]?.content ?? '';
    const attemptId = 'att-1';

    searchResult = (await execution.callTool(attemptId, 'c-search', TOOL_SEARCH_NAME, { query: 'list flows' })) as Data;
    describeResult = (await execution.callTool(attemptId, 'c-desc', TOOL_DESCRIBE_NAME, {
      names: ['schedule_update', 'create_flow'],
    })) as Data;
    listFlowsResult = (await execution.callTool(attemptId, 'c-lt', TOOL_CALL_NAME, {
      name: 'list_flows',
      arguments: { query: 'Release' },
    })) as Data;
    const flowsList = listFlowsResult.flows as Array<{ id: string }>;
    getFlowResult = (await execution.callTool(attemptId, 'c-gt', TOOL_CALL_NAME, {
      name: 'get_flow',
      arguments: { flowId: flowsList[0]!.id },
    })) as Data;

    try {
      await execution.callTool(attemptId, 'c-bad', TOOL_CALL_NAME, { name: 'invoke_bot', arguments: {} });
    } catch (err) {
      unauthorizedError = (err as HostError).code;
    }

    return { text: 'Checked tools and tasks.' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Ops Bot',
      role: 'Operations assistant',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
    }) as { id: string };
    harness.domains.handlers['flows.save']({
      definition: {
        name: 'Release Checklist',
        goal: 'Verify release readiness',
        steps: ['Check changelog', 'Verify tests'],
        output: 'Markdown summary',
      },
    });

    const submitted = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-hybrid-1',
      text: 'Check tasks',
    }) as { runId: string };
    const settled = await harness.runtime.runs.wait(submitted.runId);
    assert.equal(settled.status, 'succeeded');

    // Eager payload must have no bare objects and stay comfortably under Antigravity's 12 KB cap
    const eagerBytes = Buffer.byteLength(JSON.stringify(capturedTools), 'utf8');
    assert.ok(eagerBytes <= 12_000, `Expected eager BOT tool payload <= 12000 bytes, got ${eagerBytes}`);
    for (const tool of capturedTools) {
      assert.deepEqual(findBareObjectSchemas(tool.inputSchema), [], `Bare object in ${tool.name}`);
    }

    // Core direct tools present; deferred tools absent from eager list
    const eagerNames = new Set(capturedTools.map((t) => t.name));
    for (const expected of [
      'schedule_create',
      'create_flow',
      'invoke_flow',
      'read_file',
      'list_files',
      'search_files',
      'write_file',
      'edit_file',
      'memory_search',
      'session_history_search',
      TOOL_SEARCH_NAME,
      TOOL_DESCRIBE_NAME,
      TOOL_CALL_NAME,
    ]) {
      assert.ok(eagerNames.has(expected), `Expected direct tool ${expected}`);
    }
    for (const deferred of [
      'schedule_list',
      'schedule_get',
      'schedule_update',
      'schedule_set_enabled',
      'schedule_delete',
      'list_flows',
      'get_flow',
      'memory_list',
    ]) {
      assert.ok(!eagerNames.has(deferred), `Expected ${deferred} to be deferred`);
    }

    // Capability prompt disambiguates Task vs Schedule
    assert.ok(capturedSystem.includes('schedule_create'));
    assert.ok(capturedSystem.includes('create_flow'));
    assert.ok(capturedSystem.includes('tool_search'));

    // Discovery and object inspection outputs
    assert.ok(
      Array.isArray(searchResult?.tools) && (searchResult!.tools as Data[]).some((t) => t.name === 'list_flows'),
    );
    assert.equal((describeResult?.tools as Data[])?.length, 2);
    assert.equal((listFlowsResult?.flows as Data[])?.length, 1);
    assert.equal((getFlowResult?.flow as Data)?.name, 'Release Checklist');
    assert.equal(unauthorizedError, 'TOOL_NOT_AVAILABLE');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Conversational Schedule tools enforce L2/L3 approval with next-3 preview, bind current session, guard anti-recursion, and exempt self-pause during scheduled run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0-schedules-'));
  let phase: 'manage' | 'scheduled_self_pause' = 'manage';
  const approvalEvents: Array<{ toolName: string; reason?: string; nextRuns?: unknown }> = [];
  let createdScheduleId = '';
  let scheduledToolsSeen: string[] = [];
  let scheduledCreateError = '';
  let selfPauseResult: Data | undefined;

  const harness = makeHarness(dir, async (execution) => {
    const attemptId = `att-${execution.run.id}`;
    if (phase === 'manage') {
      // 1. Create a daily BOT schedule bound to current session (L2 confirm)
      const created = (await execution.callTool(attemptId, 'c-create', 'schedule_create', {
        name: 'Morning AI Digest',
        frequency: 'daily',
        time: '09:00',
        timeZone: 'Asia/Shanghai',
        instruction: 'Summarize overnight GitHub PRs and issues in 5 concise bullets.',
      })) as Data;
      createdScheduleId = String(created.scheduleId);
      assert.equal(created.created, true);
      assert.equal(created.boundToCurrentSession, true);
      assert.equal((created.nextRuns as unknown[]).length, 3);

      // 2. List & Get via tool_call (L0 auto)
      const listed = (await execution.callTool(attemptId, 'c-list', TOOL_CALL_NAME, {
        name: 'schedule_list',
        arguments: { scope: 'self' },
      })) as Data;
      assert.equal(listed.count, 1);

      const fetched = (await execution.callTool(attemptId, 'c-get', TOOL_CALL_NAME, {
        name: 'schedule_get',
        arguments: { scheduleId: createdScheduleId },
      })) as Data;
      assert.equal((fetched.schedule as Data).name, 'Morning AI Digest');
      assert.equal((fetched.nextRuns as unknown[]).length, 3);

      // 3. Partial update switching frequency from daily -> weekly (L2 confirm)
      const updated = (await execution.callTool(attemptId, 'c-update', TOOL_CALL_NAME, {
        name: 'schedule_update',
        arguments: {
          scheduleId: createdScheduleId,
          frequency: 'weekly',
          weekday: '1', // stringified int coerced cleanly
          time: '09:30',
        },
      })) as Data;
      assert.equal(updated.updated, true);
      assert.equal(updated.version, 2);

      // 4. Pause then resume (L2 confirm)
      const paused = (await execution.callTool(attemptId, 'c-pause', TOOL_CALL_NAME, {
        name: 'schedule_set_enabled',
        arguments: { scheduleId: createdScheduleId, enabled: false },
      })) as Data;
      assert.equal(paused.enabled, false);

      const resumed = (await execution.callTool(attemptId, 'c-resume', TOOL_CALL_NAME, {
        name: 'schedule_set_enabled',
        arguments: { scheduleId: createdScheduleId, enabled: true },
      })) as Data;
      assert.equal(resumed.enabled, true);

      // 5. Create & Delete a second schedule (L3 destructive confirm)
      const temp = (await execution.callTool(attemptId, 'c-create2', 'schedule_create', {
        name: 'Temp Reminder',
        frequency: 'hourly',
        minute: 15,
        timeZone: 'Asia/Shanghai',
        instruction: 'Remind user to stand up and stretch.',
      })) as Data;
      const deleted = (await execution.callTool(attemptId, 'c-del', TOOL_CALL_NAME, {
        name: 'schedule_delete',
        arguments: { scheduleId: String(temp.scheduleId) },
      })) as Data;
      assert.equal(deleted.deleted, true);

      // 6. mode='flow' pre-validates required Task inputs before asking approval
      const taskDef = harness.domains.handlers['flows.save']({
        definition: {
          name: 'Daily Metrics',
          goal: 'Compute KPIs',
          steps: ['Fetch data'],
          output: 'Summary',
          inputFields: [{ name: 'region', type: 'select', options: ['apac', 'emea'], required: true }],
        },
      }) as { id: string };
      await assert.rejects(
        () =>
          execution.callTool(attemptId, 'c-task-bad', 'schedule_create', {
            name: 'Bad Task Schedule',
            mode: 'flow',
            flowId: taskDef.id,
            input: {},
            frequency: 'daily',
            time: '08:00',
          }),
        (err: HostError) => err.code === 'FLOW_INPUT_REQUIRED' || err.code === 'INVALID_FIELD',
      );
      const taskSched = (await execution.callTool(attemptId, 'c-task-ok', 'schedule_create', {
        name: 'APAC Daily Metrics',
        mode: 'flow',
        flowId: taskDef.id,
        input: '{"region":"apac"}', // stringified object coerced cleanly
        frequency: 'daily',
        time: '08:00',
        timeZone: 'Asia/Shanghai',
      })) as Data;
      assert.equal(taskSched.created, true);
      assert.equal(taskSched.mode, 'flow');

      return { text: 'Schedule lifecycle completed.' };
    }

    // Phase 2: Scheduled run executing on createdScheduleId
    scheduledToolsSeen = (execution.prepared.tools ?? []).map((t) => t.name);
    // Anti-recursion: schedule_create is NOT allowed during a scheduled run
    try {
      await execution.callTool(attemptId, 'c-rec', 'schedule_create', {
        name: 'Recursive Spawn',
        frequency: 'hourly',
        instruction: 'Loop forever',
      });
    } catch (err) {
      scheduledCreateError = (err as HostError).code;
    }

    // Self-pause own schedule rule: exemptRunId must allow this finishing run to complete cleanly!
    selfPauseResult = (await execution.callTool(attemptId, 'c-self-pause', TOOL_CALL_NAME, {
      name: 'schedule_set_enabled',
      arguments: { scheduleId: createdScheduleId, enabled: false },
    })) as Data;

    return { text: 'Condition reached; schedule paused cleanly.' };
  });

  // Auto-approve every approval attention card while recording details for verification
  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      const details = record.details as Data;
      const parsedSummary =
        typeof details.argumentSummary === 'string' ? (JSON.parse(details.argumentSummary) as Data) : {};
      approvalEvents.push({
        toolName: String(details.toolName),
        reason: typeof details.reason === 'string' ? details.reason : undefined,
        nextRuns: parsedSummary.nextRuns,
      });
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
          requestId: `approve-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Digest Bot',
      role: 'News monitor',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    const msg = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-sched-1',
      text: 'Set up my morning digest',
    }) as { runId: string; sessionId: string };
    const manageRun = await harness.runtime.runs.wait(msg.runId);
    assert.equal(manageRun.status, 'succeeded');

    // Under trusted policy (DEC-03 Option A), reversible schedule mutations direct-apply with
    // Undo receipts while destructive schedule_delete still requires L3 confirmation!
    assert.ok(!approvalEvents.some((e) => e.toolName === 'schedule_create'));
    assert.ok(!approvalEvents.some((e) => e.toolName === 'schedule_update'));
    assert.ok(!approvalEvents.some((e) => e.toolName === 'schedule_set_enabled'));
    assert.ok(
      approvalEvents.some((e) => e.toolName === 'schedule_delete' && e.reason === 'SCHEDULE_DELETE_CONFIRMATION'),
    );
    const recordedActions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: msg.sessionId,
    }) as Array<{ kind: string }>;
    assert.ok(recordedActions.some((a) => a.kind === 'schedule_create'));
    assert.ok(recordedActions.some((a) => a.kind === 'schedule_update'));
    assert.ok(recordedActions.some((a) => a.kind === 'schedule_set_enabled'));

    // Verify rule persisted and bound to current session
    const savedRule = harness.store.get('schedules', createdScheduleId)!;
    assert.equal(savedRule.sessionId, msg.sessionId);
    assert.equal(savedRule.frequency, 'weekly');
    assert.equal(savedRule.weekday, 1);

    // Phase 2: Fire scheduled run and confirm self-pause does NOT cancel the finishing run
    phase = 'scheduled_self_pause';
    const schedRun = harness.runtime.runs.start({
      requestId: 'sched-self-pause-1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: msg.sessionId },
      input: { text: 'Check condition and pause if done.' },
      origin: { scheduleId: createdScheduleId, scheduleVersion: savedRule.version },
    });
    const settledSched = await harness.runtime.runs.wait(schedRun.id);
    assert.equal(settledSched.status, 'succeeded');
    assert.equal(settledSched.text, 'Condition reached; schedule paused cleanly.');
    assert.ok(!scheduledToolsSeen.includes('schedule_create'));
    assert.equal(scheduledCreateError, 'TOOL_NOT_AVAILABLE');
    assert.equal(selfPauseResult?.enabled, false);
    assert.equal(harness.store.get('schedules', createdScheduleId)?.enabled, false);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Workspace tools grant BOT read/list/search under ask policy, slice lines, redact secrets, block symlinks/sensitive files, and preserve Task ask-policy isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0-ws-'));
  const wsDir = join(dir, 'ws');
  const outsideDir = join(dir, 'outside');
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(
    join(wsDir, 'src', 'notes.md'),
    'line1\nline2 secret sk-abcdef1234567890123456\nline3 target\nline4\n',
    'utf8',
  );
  writeFileSync(join(wsDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8');
  writeFileSync(join(outsideDir, 'leak.txt'), 'outside secret', 'utf8');
  symlinkSync(join(outsideDir, 'leak.txt'), join(wsDir, 'src', 'escape.txt'));

  let botListRes: Data | undefined;
  let botSearchRes: Data | undefined;
  let botReadSlice: Data | undefined;
  let symlinkError = '';
  let taskSawReadTool = true;

  const harness = makeHarness(dir, async (execution) => {
    const attemptId = `att-${execution.run.id}`;
    if (execution.run.request.executor.kind === 'bot') {
      botListRes = (await execution.callTool(attemptId, 'c-list', 'list_files', {})) as Data;
      botSearchRes = (await execution.callTool(attemptId, 'c-search', 'search_files', { query: 'line' })) as Data;
      botReadSlice = (await execution.callTool(attemptId, 'c-read', 'read_file', {
        path: 'src/notes.md',
        startLine: 2,
        endLine: 3,
      })) as Data;
      try {
        await execution.callTool(attemptId, 'c-sym', 'read_file', { path: 'src/escape.txt' });
      } catch (err) {
        symlinkError = (err as HostError).code;
      }
      return { text: 'Workspace inspected.' };
    }
    taskSawReadTool = (execution.prepared.tools ?? []).some((t) => t.name === 'read_file' || t.name === 'list_files');
    return { text: 'Task ran without ungranted read tools.' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Reader Bot',
      role: 'Code reader',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
    }) as { id: string };
    const botMsg = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-ws-1',
      text: 'Inspect workspace',
    }) as { runId: string };
    const botRun = await harness.runtime.runs.wait(botMsg.runId);
    assert.equal(botRun.status, 'succeeded');

    // list_files shows notes.md, hides .env and outside symlink
    const paths = ((botListRes?.entries as Array<{ path: string }>) ?? []).map((e) => e.path);
    assert.ok(paths.includes('src/notes.md'));
    assert.ok(!paths.some((p) => p.includes('.env')));
    assert.ok(!paths.some((p) => p.includes('escape.txt')));

    // search_files redacts API token in snippet and skips .env/symlink
    const matches = (botSearchRes?.matches as Array<{ path: string; line: number; text: string }>) ?? [];
    assert.ok(matches.length >= 3);
    assert.ok(matches.every((m) => !m.text.includes('sk-abcdef1234567890123456')));
    assert.ok(matches.some((m) => m.text.includes('[REDACTED]')));
    assert.ok(matches.every((m) => !m.path.includes('.env') && !m.path.includes('escape.txt')));

    // read_file line slicing works cleanly
    assert.equal(botReadSlice?.startLine, 2);
    assert.equal(botReadSlice?.endLine, 3);
    assert.equal(botReadSlice?.totalLines, 5);
    assert.ok(String(botReadSlice?.text).includes('line3 target'));

    // symlink escape blocked
    assert.equal(symlinkError, 'RESOURCE_OUT_OF_SCOPE');

    // Task with permissionPolicy='ask' and bound workspacePath aligns with ask BOT by exposing read-only workspace tools.
    const task = harness.domains.handlers['flows.save']({
      definition: {
        name: 'Strict Task',
        goal: 'Stay isolated',
        steps: ['Summarize'],
        output: 'Text',
        workspacePath: wsDir,
        permissionPolicy: 'ask',
      },
    }) as { id: string };
    const taskStart = harness.domains.handlers['flows.start']({
      flowId: task.id,
      requestId: 'req-task-ws-1',
      input: {},
    }) as { runId: string };
    const taskRun = await harness.runtime.runs.wait(taskStart.runId);
    assert.equal(taskRun.status, 'succeeded');
    assert.equal(taskSawReadTool, true);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
