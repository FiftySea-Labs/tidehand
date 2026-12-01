import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, PromptPart } from '../../shared/host';
import { formatScheduleHuman } from '../../shared/schedule-human';
import { evaluateRunNotification } from '../desktop/notification-policy';
import { createRuntime } from '../runtime/runs';
import { nextPoint, parseCron, readTiming } from '../schedules/calendar';
import { createScheduler } from '../schedules/index';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { extractStructuredJson } from './flow-templates';

function createTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupHarness(replyFn: (execution: Parameters<Models['execute']>[0]) => Promise<Data>) {
  const root = createTempDir('tidehand-task-p1-host-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  runtime.configure(domains, { handlers: {}, execute: replyFn });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('P1 input field types: select, boolean, file/image multimodal resolution, and run-scoped directory read_file isolation', async () => {
  const dirA = createTempDir('tidehand-p1-dirA-');
  const dirOutside = createTempDir('tidehand-p1-outside-');
  writeFileSync(join(dirA, 'metrics.txt'), 'CPU=32% MEM=48%');
  writeFileSync(join(dirOutside, 'secret.txt'), 'OUTSIDE_SECRET');
  symlinkSync(join(dirOutside, 'secret.txt'), join(dirA, 'escape.txt'));

  let readTarget = join(dirA, 'metrics.txt');
  let observedToolResult: unknown;
  let observedToolError: unknown;
  let observedHasImages = false;
  let observedUserParts: PromptPart[] | undefined;

  const { cleanup, invoke, runtime } = setupHarness(async (execution) => {
    const attemptId = execution.attempt({ kind: 'fake' });
    execution.phase(attemptId, 'accepted');
    observedHasImages = execution.prepared.metadata?.hasImages === true;
    observedUserParts = execution.prepared.messages.find((m) => m.role === 'user')?.parts;

    if (execution.prepared.tools?.some((t) => t.name === 'read_file')) {
      try {
        observedToolResult = await execution.callTool(attemptId, 'call-read', 'read_file', { path: readTarget });
        observedToolError = undefined;
      } catch (err) {
        observedToolResult = undefined;
        observedToolError = err;
      }
    } else {
      observedToolResult = 'NO_READ_TOOL';
      observedToolError = undefined;
    }
    return { text: 'Checked inputs.' };
  });

  try {
    const task = await invoke<{
      id: string;
      version: number;
      inputPresets?: Array<{ id: string; name: string; values: Data }>;
    }>('flows.save', {
      name: 'Multimodal Inspector',
      goal: 'Inspect files, screenshots, and target directories.',
      steps: [{ id: 's1', instruction: 'Inspect all provided inputs', required: true, kind: 'instruction' }],
      inputFields: [
        { name: 'env', type: 'select', required: true, options: ['prod', 'staging'], defaultValue: 'prod' },
        { name: 'tags', type: 'select', required: false, options: ['slo', 'security', 'cost'], multiple: true },
        { name: 'notes', type: 'textarea', required: false },
        { name: 'dryRun', type: 'boolean', required: false, defaultValue: true },
        { name: 'threshold', type: 'number', required: false, defaultValue: 95 },
        { name: 'meta', type: 'json', required: false },
        { name: 'screenshot', type: 'image', required: false },
        { name: 'attachment', type: 'file', required: false },
        { name: 'targetDir', type: 'directory', required: false },
      ],
      inputPresets: [
        { name: 'Prod SLO', values: { env: 'prod', tags: ['slo', 'security'], dryRun: false, threshold: 99 } },
      ],
      output: 'Audit report',
      permissionPolicy: 'ask',
    });

    assert.equal(task.inputPresets?.length, 1);
    assert.equal(task.inputPresets?.[0].name, 'Prod SLO');
    assert.deepEqual(task.inputPresets?.[0].values, {
      env: 'prod',
      tags: ['slo', 'security'],
      dryRun: false,
      threshold: 99,
    });

    // Reject invalid select option & invalid multi-select option
    await assert.rejects(
      () => invoke('flows.start', { flowId: task.id, requestId: 'bad-sel', input: { env: 'invalid' } }),
      /INVALID_FLOW_INPUT/,
    );
    await assert.rejects(
      () =>
        invoke('flows.start', {
          flowId: task.id,
          requestId: 'bad-msel',
          input: { env: 'prod', tags: ['slo', 'unknown'] },
        }),
      /INVALID_FLOW_INPUT/,
    );

    // Stage 1x1 PNG image and text attachment owned by this Task
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64',
    );
    const imgAtt = await invoke<{ id: string }>('attachments.stageFromData', {
      owner: { kind: 'flow', id: task.id },
      name: 'dash.png',
      mimeType: 'image/png',
      base64: tinyPng.toString('base64'),
    });
    const txtAtt = await invoke<{ id: string }>('attachments.stageFromData', {
      owner: { kind: 'flow', id: task.id },
      name: 'summary.txt',
      mimeType: 'text/plain',
      base64: Buffer.from('Latency stayed under 40ms.').toString('base64'),
    });

    // Run 1: provides image + file + directory under `ask` policy -> run-scoped directory allows bounded read_file!
    const r1 = await invoke<{ runId: string }>('flows.start', {
      flowId: task.id,
      requestId: 'p1-run-1',
      input: {
        env: 'prod',
        tags: ['slo'],
        notes: 'Line 1\nLine 2',
        dryRun: false,
        threshold: 98.5,
        meta: { region: 'us-east' },
        screenshot: imgAtt.id,
        attachment: txtAtt.id,
        targetDir: dirA,
      },
    });
    const run1 = await runtime.runs.wait(r1.runId);
    assert.equal(run1.status, 'succeeded');
    assert.equal(observedHasImages, true);
    assert.ok(
      observedUserParts?.some((p) => p.type === 'image'),
      'Image attachment must be injected into multimodal parts',
    );
    assert.deepEqual(observedToolResult, { text: 'CPU=32% MEM=48%' });

    // Run 2: symlink escape inside run-scoped directory must be blocked
    readTarget = join(dirA, 'escape.txt');
    const r2 = await invoke<{ runId: string }>('flows.start', {
      flowId: task.id,
      requestId: 'p1-run-2',
      input: { env: 'prod', targetDir: dirA },
    });
    await runtime.runs.wait(r2.runId);
    assert.equal(observedToolResult, undefined);
    assert.ok(observedToolError instanceof Error);
    assert.equal((observedToolError as Error).message, 'TOOL_PERMISSION_REQUIRED');

    // Run 3: without targetDir, previous run's directory authorization MUST NOT leak!
    readTarget = join(dirA, 'metrics.txt');
    const r3 = await invoke<{ runId: string }>('flows.start', {
      flowId: task.id,
      requestId: 'p1-run-3',
      input: { env: 'staging' },
    });
    await runtime.runs.wait(r3.runId);
    assert.equal(observedToolResult, 'NO_READ_TOOL');
  } finally {
    await cleanup();
  }
});

test('P1 built-in templates, tolerant structured JSON extraction, quiet skip, and notification policy', async () => {
  // Unit checks for extractStructuredJson
  assert.deepEqual(extractStructuredJson('Here is the table:\n```json\n[{"service":"api","p95":42}]\n```'), [
    { service: 'api', p95: 42 },
  ]);
  assert.deepEqual(extractStructuredJson('Summary follows: {"status":"ok","items":[1,2,3]} — end.'), {
    status: 'ok',
    items: [1, 2, 3],
  });
  assert.equal(extractStructuredJson('Plain markdown prose with no JSON payload.'), undefined);

  let mode: 'table' | 'tool_quiet' | 'marker_quiet' = 'table';
  const { cleanup, invoke, runtime } = setupHarness(async (execution) => {
    const attemptId = execution.attempt({ kind: 'fake' });
    execution.phase(attemptId, 'accepted');
    if (mode === 'table') {
      return {
        text: '```json\n[{"service":"gateway","p95Ms":38,"status":"healthy"},{"service":"billing","p95Ms":91,"status":"warn"}]\n```',
      };
    }
    if (mode === 'tool_quiet') {
      assert.ok(execution.prepared.tools?.some((t) => t.name === 'flow_report_no_update'));
      await execution.callTool(attemptId, 'call-quiet', 'flow_report_no_update', {
        reason: 'Zero new alerts since last hour',
      });
      return { text: 'No new alerts observed.' };
    }
    return { text: '[[no-update]]' };
  });

  try {
    // Verify built-in templates endpoint
    const templates =
      await invoke<Array<{ id: string; nameKey: string; descriptionKey: string; outputMode: string }>>(
        'flows.templates',
      );
    assert.ok(templates.length >= 4);
    assert.ok(templates.every((t) => t.id && t.nameKey && t.descriptionKey));

    const task = await invoke<{ id: string; outputMode: string; notifyPolicy: string; silentWhenNoUpdate: boolean }>(
      'flows.save',
      {
        name: 'SLO Table Watch',
        goal: 'Produce structured SLO table or stay quiet when clean.',
        steps: [{ id: 's1', instruction: 'Collect SLO rows', required: true, kind: 'instruction' }],
        inputFields: [],
        output: 'JSON array of SLO metrics',
        outputMode: 'table',
        notifyPolicy: 'on_error_only',
        silentWhenNoUpdate: true,
      },
    );
    assert.equal(task.outputMode, 'table');
    assert.equal(task.notifyPolicy, 'on_error_only');
    assert.equal(task.silentWhenNoUpdate, true);

    // 1. Structured table run
    mode = 'table';
    const r1 = await invoke<{ runId: string }>('flows.start', { flowId: task.id, requestId: 'struct-1', input: {} });
    const run1 = await runtime.runs.wait(r1.runId);
    assert.equal(run1.status, 'succeeded');
    assert.equal(run1.result?.noUpdate, undefined);
    assert.deepEqual(run1.result?.structured, [
      { service: 'gateway', p95Ms: 38, status: 'healthy' },
      { service: 'billing', p95Ms: 91, status: 'warn' },
    ]);

    // Notification policy checks against run1
    assert.deepEqual(evaluateRunNotification(run1, 'always'), { deliver: true, kind: 'completion' });
    assert.deepEqual(evaluateRunNotification(run1, 'on_error_only'), {
      deliver: false,
      reason: 'policy_on_error_only',
    });
    assert.deepEqual(evaluateRunNotification(run1, 'never'), { deliver: false, reason: 'policy_never' });
    assert.deepEqual(evaluateRunNotification({ ...run1, status: 'failed' }, 'on_error_only'), {
      deliver: true,
      kind: 'failure',
    });

    // 2. Quiet skip via controlled tool `flow_report_no_update`
    mode = 'tool_quiet';
    const r2 = await invoke<{ runId: string }>('flows.start', { flowId: task.id, requestId: 'quiet-tool', input: {} });
    const run2 = await runtime.runs.wait(r2.runId);
    assert.equal(run2.status, 'succeeded');
    assert.equal(run2.result?.noUpdate, true);
    assert.equal(run2.result?.noUpdateReason, 'Zero new alerts since last hour');
    assert.deepEqual(evaluateRunNotification(run2, 'always'), { deliver: false, reason: 'no_update' });

    // 3. Quiet skip via fallback marker `[[no-update]]`
    mode = 'marker_quiet';
    const r3 = await invoke<{ runId: string }>('flows.start', {
      flowId: task.id,
      requestId: 'quiet-marker',
      input: {},
    });
    const run3 = await runtime.runs.wait(r3.runId);
    assert.equal(run3.status, 'succeeded');
    assert.equal(run3.result?.noUpdate, true);
    assert.deepEqual(evaluateRunNotification(run3, 'always'), { deliver: false, reason: 'no_update' });
  } finally {
    await cleanup();
  }
});

test('P1 schedule engine: 8 frequencies, monthly clamping, 5-field cron, F15 DST gap/fold, occurrences, and bilingual formatting', async () => {
  // Cron parser & validation
  assert.deepEqual(parseCron('0 9 * * 1-5').dayOfWeek, [1, 2, 3, 4, 5]);
  assert.deepEqual(parseCron('*/15 * * * *').minute, [0, 15, 30, 45]);
  assert.deepEqual(parseCron('0 0 * * 7').dayOfWeek, [0]);
  assert.throws(() => readTiming({ frequency: 'cron', cronExpr: 'not a cron', timeZone: 'UTC' }), /INVALID_CRON/);
  assert.throws(() => readTiming({ frequency: 'interval', intervalMinutes: 2, timeZone: 'UTC' }), /INVALID_INTERVAL/);

  // Hourly
  const hourly = readTiming({ frequency: 'hourly', minute: 15, timeZone: 'UTC' });
  const hNext = nextPoint(hourly, Date.UTC(2025, 0, 1, 10, 10));
  assert.equal(hNext?.nominalLocal, '2025-01-01T10:15');

  // Weekdays skips Saturday & Sunday (2025-01-03 is Friday)
  const weekdays = readTiming({ frequency: 'weekdays', time: '09:00', timeZone: 'UTC' });
  const wNext = nextPoint(weekdays, Date.UTC(2025, 0, 3, 9, 5));
  assert.equal(wNext?.nominalLocal, '2025-01-06T09:00');

  // Monthly day=31 clamps to Feb 28 (non-leap 2025) and Feb 29 (leap 2024)
  const monthly31 = readTiming({ frequency: 'monthly', dayOfMonth: 31, time: '08:30', timeZone: 'UTC' });
  const febNonLeap = nextPoint(monthly31, Date.UTC(2025, 1, 1, 0, 0));
  assert.equal(febNonLeap?.nominalLocal, '2025-02-28T08:30');
  const febLeap = nextPoint(monthly31, Date.UTC(2024, 1, 1, 0, 0));
  assert.equal(febLeap?.nominalLocal, '2024-02-29T08:30');

  // Interval every 30 min
  const interval30 = readTiming({ frequency: 'interval', intervalMinutes: 30, timeZone: 'UTC' });
  const iNext = nextPoint(interval30, Date.UTC(2025, 0, 1, 10, 12));
  assert.equal(iNext?.scheduledForUtc, Date.UTC(2025, 0, 1, 10, 30));

  // Cron F15 DST Spring Gap: America/New_York 2025-03-09 02:30 does not exist -> scheduledForUtc omitted
  const dstGapCron = readTiming({ frequency: 'cron', cronExpr: '30 2 9 3 *', timeZone: 'America/New_York' });
  const gapPoint = nextPoint(dstGapCron, Date.UTC(2025, 2, 9, 6, 0)); // 01:00 EST
  assert.equal(gapPoint?.nominalLocal, '2025-03-09T02:30');
  assert.equal(gapPoint?.scheduledForUtc, undefined);

  // Cron F15 DST Fall-Back Fold: America/New_York 2025-11-02 01:30 occurs twice -> picks earlier EDT instant (05:30Z) once
  const dstFoldCron = readTiming({ frequency: 'cron', cronExpr: '30 1 2 11 *', timeZone: 'America/New_York' });
  const foldPoint = nextPoint(dstFoldCron, Date.UTC(2025, 10, 2, 5, 0)); // 01:00 EDT
  assert.equal(foldPoint?.nominalLocal, '2025-11-02T01:30');
  assert.equal(foldPoint?.scheduledForUtc, Date.UTC(2025, 10, 2, 5, 30));
  const afterFold = nextPoint(dstFoldCron, foldPoint!.scheduledForUtc!);
  assert.equal(afterFold?.nominalLocal, '2026-11-02T01:30');

  // Bilingual human-readable summary checks
  assert.equal(formatScheduleHuman({ frequency: 'weekdays', time: '09:00' }, 'zh-CN'), '工作日（周一至周五）09:00');
  assert.equal(formatScheduleHuman({ frequency: 'weekdays', time: '09:00' }, 'en'), 'Weekdays at 09:00');
  assert.equal(formatScheduleHuman({ frequency: 'cron', cronExpr: '0 9 * * 1-5' }, 'zh-CN'), '工作日 09:00');
  assert.equal(formatScheduleHuman({ frequency: 'interval', intervalMinutes: 15 }, 'en'), 'Every 15 minutes');

  // Scheduler `schedules.occurrences` returns recent occurrences + runStatus
  let fakeNow = Date.UTC(2025, 2, 9, 6, 0); // 01:00 EST before spring DST gap
  const root = createTempDir('tidehand-p1-sched-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  runtime.configure(domains, { handlers: {}, execute: async () => ({ text: 'ok' }) });
  const scheduler = createScheduler(store, runtime, domains, () => fakeNow);
  try {
    const task = (await domains.handlers['flows.save']({
      name: 'DST Watch',
      goal: 'Check DST',
      steps: ['Check'],
      inputFields: [],
      output: 'Done',
    })) as { id: string };
    const saved = scheduler.handlers['schedules.save']({
      name: 'DST Gap Cron',
      owner: { kind: 'flow', id: task.id },
      mode: 'flow',
      targetId: task.id,
      frequency: 'cron',
      cronExpr: '30 2 9 3 *',
      timeZone: 'America/New_York',
      enabled: true,
    }) as { id: string };

    fakeNow = Date.UTC(2025, 2, 9, 8, 0); // after DST gap
    scheduler.reconcile();

    const occurrences = scheduler.handlers['schedules.occurrences']({ scheduleId: saved.id, limit: 5 }) as Array<{
      scheduleId: string;
      status: string;
      reason?: string;
      nominalLocal: string;
    }>;
    assert.equal(occurrences.length, 1);
    assert.equal(occurrences[0].status, 'skipped');
    assert.equal(occurrences[0].reason, 'DST_GAP');
    assert.equal(occurrences[0].nominalLocal, '2025-03-09T02:30');
  } finally {
    scheduler.pause();
    await runtime.shutdown();
    await domains.close();
    store.close();
  }
});
