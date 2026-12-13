import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Item, Models, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { PrincipalAclPolicy } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import {
  evaluateCheckScriptGuard,
  evaluatePreRunGuard,
  normalizePreRunGuard,
  validateCheckScriptName,
} from './flow-guard';
import { createDomains } from './index';
import { executeScheduleTool } from './schedule-tools';
import {
  executeScheduleReportFailure,
  SCHEDULE_FAILURE_STAGE_TABLE,
  SCHEDULE_REPORT_FAILURE_SPEC,
} from './tools/flow-runtime-tools';

function makeInteractiveBotRun(overrides: Partial<Run['request']> = {}): Run {
  const now = Date.now();
  return {
    id: 'run-sched-tool-1',
    status: 'running',
    createdAt: now,
    lastSeq: 0,
    text: '',
    request: {
      requestId: 'req-sched-tool-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Set up schedule' },
      ...overrides,
    },
  };
}

function makeFakeExecution(run: Run): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared: { messages: [], sessionMode: 'new_ephemeral' },
    signal: controller.signal,
    attempt: () => 'att-1',
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({ decision: 'allow' }),
  };
}

test('validateCheckScriptName and normalizePreRunGuard enforce bare script filenames and sync/async guard modes', () => {
  assert.equal(validateCheckScriptName('check_prs.mjs'), 'check_prs.mjs');
  assert.equal(validateCheckScriptName('01-poll.sh'), '01-poll.sh');

  const invalidNames = [
    '',
    '   ',
    '.',
    '..',
    '../evil.sh',
    'sub/check.sh',
    'sub\\check.sh',
    '.hidden.sh',
    'foo..bar.sh',
    'a'.repeat(129),
    'bad name.sh',
  ];
  for (const bad of invalidNames) {
    assert.throws(() => validateCheckScriptName(bad), { code: 'INVALID_FIELD' }, `Expected rejection for "${bad}"`);
    assert.throws(
      () => normalizePreRunGuard({ mode: 'check_script', script: bad }),
      { code: 'INVALID_FIELD' },
      `Expected normalizePreRunGuard rejection for "${bad}"`,
    );
  }

  const normalized = normalizePreRunGuard({
    mode: 'check_script',
    script: 'poll.mjs',
    allowNetwork: true,
    applyOnManual: true,
  });
  assert.deepEqual(normalized, {
    mode: 'check_script',
    script: 'poll.mjs',
    allowNetwork: true,
    applyOnManual: true,
  });

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-guard-eval-'));
  const store = openWorkspace(dir);
  try {
    const syncEval = evaluatePreRunGuard(store, 'schedule:s1', dir, normalized, 'schedule');
    assert.equal(syncEval.skip, false);
    assert.equal(syncEval.shouldRun, true);
    assert.equal(syncEval.asyncRequired, true);

    const trialEval = evaluatePreRunGuard(store, 'schedule:s1', dir, normalized, 'schedule_trial');
    assert.equal(trialEval.skip, false);
    assert.equal(trialEval.asyncRequired, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateCheckScriptGuard parses last JSON line, sanitizes env, blocks symlink escapes, and fails open on errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-check-script-'));
  const workspacePath = join(root, 'workspace');
  const scriptsDir = join(workspacePath, 'scripts');
  const outsideDir = join(root, 'outside');
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const prevCanary = process.env.TIDEHAND_TEST_HOST_SECRET;
  process.env.TIDEHAND_TEST_HOST_SECRET = 'super-secret-host-value';

  try {
    // 1. Skip when last non-empty stdout line sets wakeAgent: false (ignoring earlier log lines).
    writeFileSync(
      join(scriptsDir, 'skip.mjs'),
      [
        'console.log("debug: checking feed...");',
        'console.log(JSON.stringify({ wakeAgent: false, reason: "no new PRs" }));',
        'console.log("   ");',
      ].join('\n'),
      'utf8',
    );
    const skipRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'skip.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
      scheduledFor: 1_700_000_000_000,
    });
    assert.equal(skipRes.shouldRun, false);
    assert.equal(skipRes.reason, 'no new PRs');

    // 2. Wake with bounded context and verify sanitized env + schedule metadata vars.
    writeFileSync(
      join(scriptsDir, 'wake.mjs'),
      [
        'const leaked = Boolean(process.env.TIDEHAND_TEST_HOST_SECRET);',
        'const ctx = `sched=${process.env.TIDEHAND_SCHEDULE_ID} bot=${process.env.TIDEHAND_BOT_ID} at=${process.env.TIDEHAND_SCHEDULED_FOR} leaked=${leaked}`;',
        'console.log(JSON.stringify({ wakeAgent: true, context: ctx }));',
      ].join('\n'),
      'utf8',
    );
    const wakeRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'wake.mjs',
      scheduleId: 'sched-42',
      botId: 'bot-9',
      scheduledFor: 1_700_000_123_000,
    });
    assert.equal(wakeRes.shouldRun, true);
    assert.equal(wakeRes.context, 'sched=sched-42 bot=bot-9 at=1700000123000 leaked=false');
    assert.equal(wakeRes.diagnostic, undefined);

    // 3. Executable .sh script works cleanly.
    const shPath = join(scriptsDir, 'shell_check.sh');
    writeFileSync(shPath, '#!/bin/sh\necho \'{"wakeAgent": true, "context": "shell ok"}\'\n', 'utf8');
    chmodSync(shPath, 0o755);
    const shRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'shell_check.sh',
      scheduleId: 'sched-sh',
      botId: 'bot-1',
    });
    assert.equal(shRes.shouldRun, true);
    assert.equal(shRes.context, 'shell ok');

    // 4. Symlink escape outside scripts/ MUST NOT execute target script.
    const evilMarker = join(outsideDir, 'evil-ran.txt');
    const evilScript = join(outsideDir, 'evil.mjs');
    writeFileSync(
      evilScript,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(evilMarker)}, 'pwned'); console.log('{"wakeAgent":false}');`,
      'utf8',
    );
    symlinkSync(evilScript, join(scriptsDir, 'symlink_escape.mjs'));
    const escapeRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'symlink_escape.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
    });
    assert.equal(escapeRes.shouldRun, true);
    assert.equal(escapeRes.reason, 'check_script_invalid_path');
    assert.match(escapeRes.diagnostic ?? '', /outside scripts/i);
    assert.equal(existsSync(evilMarker), false, 'Symlink escape target must NEVER execute');

    // 5. Path traversal rejected without executing.
    const traversalRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: '../outside/evil.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
    });
    assert.equal(traversalRes.shouldRun, true);
    assert.equal(traversalRes.reason, 'check_script_invalid_path');
    assert.equal(existsSync(evilMarker), false);

    // 6. Missing script, non-zero exit, invalid JSON, and timeout all fail open with diagnostic.
    const missingRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'does_not_exist.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
    });
    assert.equal(missingRes.shouldRun, true);
    assert.equal(missingRes.reason, 'check_script_not_found');
    assert.ok(missingRes.diagnostic);

    writeFileSync(join(scriptsDir, 'bad_json.mjs'), 'console.log("not json at all");\n', 'utf8');
    const badJsonRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'bad_json.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
    });
    assert.equal(badJsonRes.shouldRun, true);
    assert.equal(badJsonRes.reason, 'check_script_invalid_output');
    assert.ok(badJsonRes.diagnostic);

    writeFileSync(join(scriptsDir, 'crash.mjs'), 'console.error("boom"); process.exit(2);\n', 'utf8');
    const crashRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'crash.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
    });
    assert.equal(crashRes.shouldRun, true);
    assert.equal(crashRes.reason, 'check_script_error');
    assert.match(crashRes.diagnostic ?? '', /code 2/i);

    writeFileSync(
      join(scriptsDir, 'slow.mjs'),
      'setTimeout(() => console.log(\'{"wakeAgent":false}\'), 5000);\n',
      'utf8',
    );
    const timeoutRes = await evaluateCheckScriptGuard({
      workspacePath,
      script: 'slow.mjs',
      scheduleId: 'sched-1',
      botId: 'bot-1',
      timeoutMs: 200,
    });
    assert.equal(timeoutRes.shouldRun, true);
    assert.equal(timeoutRes.reason, 'check_script_timeout');
    assert.match(timeoutRes.diagnostic ?? '', /timed out/i);
  } finally {
    if (prevCanary === undefined) delete process.env.TIDEHAND_TEST_HOST_SECRET;
    else process.env.TIDEHAND_TEST_HOST_SECRET = prevCanary;
    rmSync(root, { recursive: true, force: true });
  }
});

test('scheduler check_script skips with 0 runs when wakeAgent is false and injects context into prompt when wakeAgent is true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-sched-check-e2e-'));
  const dataRoot = join(root, 'data');
  const workspacePath = join(root, 'bot-ws');
  const scriptsDir = join(workspacePath, 'scripts');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });

  writeFileSync(
    join(scriptsDir, 'poll_skip.mjs'),
    'console.log(JSON.stringify({ wakeAgent: false, reason: "no new PRs" }));\n',
    'utf8',
  );
  writeFileSync(
    join(scriptsDir, 'poll_wake.mjs'),
    'console.log(JSON.stringify({ wakeAgent: true, context: "2 new PRs: #101, #102" }));\n',
    'utf8',
  );
  writeFileSync(join(scriptsDir, 'poll_broken.mjs'), 'console.log("oops not json");\n', 'utf8');

  let fakeNow = Date.UTC(2026, 11, 13, 8, 55, 0);
  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const executedPrompts: Array<{ runId: string; userPrompt: string; input: Data | undefined }> = [];
  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      const userMsg = execution.prepared.messages.findLast((m) => m.role === 'user');
      executedPrompts.push({
        runId: execution.run.id,
        userPrompt: userMsg?.content ?? '',
        input: execution.run.request.input,
      });
      return { text: 'Checked successfully.' };
    },
  };
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataRoot });
  runtime.configure(domains, models);
  runtime.resume();
  const scheduler = createScheduler(store, runtime, domains, () => fakeNow, { dataRoot });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'PR Watcher',
      role: 'Monitor pull requests',
      workspacePath,
    }) as Item & { id: string };
    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'PR Watch' }) as Item & {
      id: string;
    };

    // 1. Skip rule: wakeAgent === false -> 0 runs started.
    const skipRule = scheduler.handlers['schedules.save']!({
      name: 'Skip PR Poll',
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      instruction: 'Review open pull requests.',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      preRunGuard: { mode: 'check_script', script: 'poll_skip.mjs' },
    }) as Item & { id: string; nextAt: number };

    fakeNow = skipRule.nextAt;
    scheduler.reconcile(false);
    await scheduler.flushPendingChecks();

    assert.equal(
      executedPrompts.length,
      0,
      'Zero model runs must be created when checkScript returns wakeAgent: false',
    );
    const skipOccs = scheduler.handlers['schedules.occurrences']!({ scheduleId: skipRule.id }) as Array<{
      status: string;
      reason?: string;
      runId?: string;
    }>;
    assert.equal(skipOccs[0]?.status, 'skipped');
    assert.equal(skipOccs[0]?.reason, 'PRE_GUARD_CHECK_SCRIPT: no new PRs');
    assert.equal(skipOccs[0]?.runId, undefined);

    // 2. Wake rule: wakeAgent === true with context -> starts run & injects [Pre-run check context].
    fakeNow = Date.UTC(2026, 11, 13, 9, 55, 0);
    const wakeRule = scheduler.handlers['schedules.save']!({
      name: 'Wake PR Poll',
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      instruction: 'Summarize the new pull requests.',
      frequency: 'daily',
      time: '10:00',
      timeZone: 'UTC',
      preRunGuard: { mode: 'check_script', script: 'poll_wake.mjs' },
    }) as Item & { id: string; nextAt: number };

    fakeNow = wakeRule.nextAt;
    scheduler.reconcile(false);
    await scheduler.flushPendingChecks();

    const wakeOccs = scheduler.handlers['schedules.occurrences']!({ scheduleId: wakeRule.id }) as Array<{
      status: string;
      runId?: string;
    }>;
    assert.equal(wakeOccs[0]?.status, 'claimed');
    assert.ok(wakeOccs[0]?.runId);
    await runtime.runs.wait(wakeOccs[0]!.runId!);

    assert.equal(executedPrompts.length, 1);
    assert.equal(executedPrompts[0]!.input?.checkScriptContext, '2 new PRs: #101, #102');
    assert.match(executedPrompts[0]!.userPrompt, /\[Pre-run check context\]/);
    assert.match(executedPrompts[0]!.userPrompt, /2 new PRs: #101, #102/);
    assert.match(executedPrompts[0]!.userPrompt, /Summarize the new pull requests\./);

    // 3. Broken script fails open and injects Diagnostic note.
    fakeNow = Date.UTC(2026, 11, 13, 10, 55, 0);
    const brokenRule = scheduler.handlers['schedules.save']!({
      name: 'Broken Script Poll',
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      instruction: 'Check alerts anyway.',
      frequency: 'daily',
      time: '11:00',
      timeZone: 'UTC',
      preRunGuard: { mode: 'check_script', script: 'poll_broken.mjs' },
    }) as Item & { id: string; nextAt: number };

    fakeNow = brokenRule.nextAt;
    scheduler.reconcile(false);
    await scheduler.flushPendingChecks();

    const brokenOccs = scheduler.handlers['schedules.occurrences']!({ scheduleId: brokenRule.id }) as Array<{
      status: string;
      runId?: string;
    }>;
    assert.equal(brokenOccs[0]?.status, 'claimed');
    assert.ok(brokenOccs[0]?.runId);
    await runtime.runs.wait(brokenOccs[0]!.runId!);

    assert.equal(executedPrompts.length, 2);
    assert.ok(typeof executedPrompts[1]!.input?.checkScriptDiagnostic === 'string');
    assert.match(executedPrompts[1]!.userPrompt, /\[Pre-run check context\]/);
    assert.match(executedPrompts[1]!.userPrompt, /Diagnostic:/);
  } finally {
    scheduler.pause();
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('schedule_create and schedule_update enforce non-bypassable high-risk owner approval for check_script guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-sched-tool-guard-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Ops Bot', role: 'Ops helper' }) as Item & { id: string };
    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Main' }) as Item & {
      id: string;
    };
    const ownerRun = makeInteractiveBotRun({
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
    });
    const ownerExec = makeFakeExecution(ownerRun);

    const approvalCalls: Array<{ toolName: string; preview: Data; options: Data }> = [];
    const approveAction = async (toolName: string, preview: Data, options: Data) => {
      approvalCalls.push({ toolName, preview, options });
    };

    const flowsStub = {
      active: () => {
        throw new Error('unused');
      },
      prepareInput: () => ({}),
    } as unknown as Parameters<typeof executeScheduleTool>[1];

    // 1. Traversal script is rejected before approval.
    await assert.rejects(
      () =>
        executeScheduleTool(
          store,
          flowsStub,
          ownerExec,
          'schedule_create',
          {
            name: 'Traversal Guard',
            frequency: 'hourly',
            minute: 15,
            instruction: 'Poll',
            preRunGuard: { mode: 'check_script', script: '../evil.sh' },
          },
          () => {},
          approveAction,
          undefined,
          undefined,
          true,
          true,
        ),
      { code: 'INVALID_FIELD' },
    );
    assert.equal(approvalCalls.length, 0);

    // 2. schedule_create with check_script requires high-risk non-bypassable approval even when directApply & trustedAutoApprove are true.
    const created = (await executeScheduleTool(
      store,
      flowsStub,
      ownerExec,
      'schedule_create',
      {
        name: 'PR Guarded Poll',
        frequency: 'hourly',
        minute: 10,
        instruction: 'Check PRs',
        preRunGuard: { mode: 'check_script', script: 'poll_prs.mjs', allowNetwork: false },
      },
      () => {},
      approveAction,
      undefined,
      undefined,
      true,
      true,
    )) as { scheduleId: string; preRunGuard?: Data };

    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0]!.options.riskLevel, 'high');
    assert.equal(approvalCalls[0]!.options.destructive, true);
    assert.equal(approvalCalls[0]!.options.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvalCalls[0]!.options.nonBypassableOnTrustedUpgrade, true);
    assert.deepEqual(created.preRunGuard, { mode: 'check_script', script: 'poll_prs.mjs' });

    // 3. schedule_update changing check_script also enforces high-risk non-bypassable approval.
    const updated = (await executeScheduleTool(
      store,
      flowsStub,
      ownerExec,
      'schedule_update',
      {
        scheduleId: created.scheduleId,
        preRunGuard: { mode: 'check_script', script: 'poll_prs_v2.mjs', allowNetwork: true },
      },
      () => {},
      approveAction,
      undefined,
      undefined,
      true,
      true,
    )) as { preRunGuard?: Data };

    assert.equal(approvalCalls.length, 2);
    assert.equal(approvalCalls[1]!.options.riskLevel, 'high');
    assert.equal(approvalCalls[1]!.options.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvalCalls[1]!.options.nonBypassableOnTrustedUpgrade, true);
    assert.deepEqual(updated.preRunGuard, { mode: 'check_script', script: 'poll_prs_v2.mjs', allowNetwork: true });

    // 4. Non-owner caller is blocked from schedule_create with check_script (and schedules.save RPC blocks with FORBIDDEN).
    const nonOwnerRun = makeInteractiveBotRun({
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      origin: { principalId: 'member-guest' },
    });
    const nonOwnerPolicy = {
      id: 'member-guest',
      preset: 'member',
      displayName: 'Guest',
      bots: { defaultMode: 'chat', overrides: {} },
      flows: { defaultMode: 'run', overrides: {}, canToggleSchedules: false },
      groupChats: { defaultMode: 'none', overrides: {} },
      capabilities: { workspaceBrowseAndDiff: false },
    } as unknown as PrincipalAclPolicy;
    await assert.rejects(
      () =>
        executeScheduleTool(
          store,
          flowsStub,
          makeFakeExecution(nonOwnerRun),
          'schedule_create',
          {
            name: 'Guest Check Script',
            frequency: 'hourly',
            minute: 5,
            instruction: 'Poll',
            preRunGuard: { mode: 'check_script', script: 'poll_prs.mjs' },
          },
          () => {},
          approveAction,
          undefined,
          nonOwnerPolicy,
        ),
      { code: 'TOOL_NOT_AVAILABLE' },
    );

    const scheduler = createScheduler(store, runtime, domains);
    assert.throws(
      () =>
        scheduler.handlers['schedules.save']!({
          name: 'Non-owner RPC check_script',
          mode: 'bot',
          targetId: bot.id,
          sessionId: session.id,
          instruction: 'Poll',
          frequency: 'daily',
          time: '09:00',
          timeZone: 'UTC',
          preRunGuard: { mode: 'check_script', script: 'poll_prs.mjs' },
          origin: { principalId: 'member-guest' },
        }),
      { code: 'FORBIDDEN' },
    );

    // 5. Native group chat caller is blocked from setting check_script.
    const groupChatRun = makeInteractiveBotRun({
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id, groupChatId: 'gc-1' },
      origin: { isGroupChat: true },
    });
    await assert.rejects(
      () =>
        executeScheduleTool(
          store,
          flowsStub,
          makeFakeExecution(groupChatRun),
          'schedule_create',
          {
            name: 'Group Check Script',
            frequency: 'hourly',
            minute: 5,
            instruction: 'Poll',
            preRunGuard: { mode: 'check_script', script: 'poll_prs.mjs' },
          },
          () => {},
          approveAction,
        ),
      { code: 'TOOL_PERMISSION_REQUIRED' },
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('flows.importFile strips check_script preRunGuard from imported Flows with a host-safety warning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-flow-import-check-script-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });

  try {
    const imported = domains.handlers['flows.importFile']!({
      formatVersion: 1,
      flow: {
        name: 'Imported CheckScript Flow',
        goal: 'Inspect repo state',
        steps: [{ id: '1', kind: 'instruction', instruction: 'Summarize', required: true }],
        output: 'Report',
        preRunGuard: { mode: 'check_script', script: 'poll.mjs', allowNetwork: true },
      },
    }) as { flow: Item & { preRunGuard?: Data }; warnings?: string[] };

    assert.equal(imported.flow.preRunGuard, undefined);
    assert.ok(
      imported.warnings?.some((w) => w.includes('check_script')),
      `Expected warning mentioning check_script, got: ${JSON.stringify(imported.warnings)}`,
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('schedule_report_failure settles scheduled run as failed with SCHEDULE_REPORTED_FAILURE, urgent audit, and preserved assistant message', async () => {
  assert.equal(SCHEDULE_REPORT_FAILURE_SPEC.name, 'schedule_report_failure');
  assert.equal(SCHEDULE_REPORT_FAILURE_SPEC.approvalTier, 'L0_auto');
  assert.equal(SCHEDULE_REPORT_FAILURE_SPEC.exposure, 'direct');
  assert.equal(SCHEDULE_REPORT_FAILURE_SPEC.terminalHint, false);

  const root = mkdtempSync(join(tmpdir(), 'tidehand-sched-report-fail-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);

  const settledEvents: Array<{ run: Run }> = [];
  runtime.onEvent((event, run) => {
    if (event.type === 'settled') settledEvents.push({ run: structuredClone(run) });
  });

  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      const res = executeScheduleReportFailure(store, execution, {
        reason: 'GitHub token expired (HTTP 401)',
      });
      assert.equal(res.recorded, true);
      assert.equal(res.status, 'failed');
      return { text: 'Unable to check PRs because the GitHub token returned HTTP 401.' };
    },
  };

  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  runtime.configure(domains, models);
  runtime.resume();

  try {
    // Reject non-scheduled trigger cleanly.
    const nonSchedRun = makeInteractiveBotRun();
    assert.throws(() => executeScheduleReportFailure(store, makeFakeExecution(nonSchedRun), { reason: 'broken' }), {
      code: 'TOOL_NOT_AVAILABLE',
    });

    const bot = domains.handlers['bots.save']!({ name: 'Alert Bot', role: 'Monitor upstream' }) as Item & {
      id: string;
    };
    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Alerts' }) as Item & {
      id: string;
    };
    const scheduler = createScheduler(store, runtime, domains);
    const savedRule = scheduler.handlers['schedules.save']!({
      name: 'GitHub PR Monitor',
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      instruction: 'Poll GitHub PRs',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number };

    const started = runtime.runs.start({
      requestId: `schedule:${savedRule.id}:1000`,
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      origin: {
        scheduleId: savedRule.id,
        scheduleVersion: savedRule.version,
        sourceLabel: 'GitHub PR Monitor',
        preRunGuardFingerprint: 'fp-should-not-save',
      },
      input: {
        instruction: 'Poll GitHub PRs',
      },
    });
    const settled = await runtime.runs.wait(started.id);

    assert.equal(settled.status, 'failed');
    assert.equal(settled.error, 'SCHEDULE_REPORTED_FAILURE');
    assert.equal(settled.errorDetail?.reason, 'SCHEDULE_REPORTED_FAILURE');
    assert.equal(settled.errorDetail?.protocolMessage, 'GitHub token expired (HTTP 401)');
    assert.equal(settled.result?.reportedFailureReason, 'GitHub token expired (HTTP 401)');
    assert.equal(settled.result?.proactiveUrgent, true);

    // Stage table cleaned up after settlement.
    assert.equal(store.get(SCHEDULE_FAILURE_STAGE_TABLE, started.id), undefined);

    // Guard baseline must NOT advance when scheduled run reports failure.
    assert.equal(store.get(STORE_TABLES.flow_guard_state, `schedule:${savedRule.id}`), undefined);

    // Assistant explanation message is preserved in conversation history.
    const assistantMsg = store.get<Item & { text?: string; role?: string }>(STORE_TABLES.messages, `run:${started.id}`);
    assert.equal(assistantMsg?.role, 'assistant');
    assert.match(assistantMsg?.text ?? '', /GitHub token returned HTTP 401/);

    // Proactive audit recorded failed outcome.
    const auditLogs = domains.handlers['proactive.listAuditLogs']!({ botId: bot.id, limit: 10 }) as Array<{
      runId?: string;
      outcome?: string;
      reason?: string;
    }>;
    const auditEntry = auditLogs.find((e) => e.runId === started.id);
    assert.equal(auditEntry?.outcome, 'failed');
    assert.equal(auditEntry?.reason, 'SCHEDULE_REPORTED_FAILURE');

    // Settled event matches final persisted run atomically.
    const settledEv = settledEvents.find((e) => e.run.id === started.id);
    assert.equal(settledEv?.run.status, 'failed');
    assert.equal(settledEv?.run.error, 'SCHEDULE_REPORTED_FAILURE');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
