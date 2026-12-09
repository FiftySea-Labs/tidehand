import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { HostError, type Domains, type Execution, type Models, type RunRequest } from '../src/shared/host';
import { openWorkspace } from '../src/main/storage/sqlite';
import { createArtifacts } from '../src/main/storage/artifacts';
import { createDomains } from '../src/main/domains';
import { createProcessRegistry } from '../src/main/runtime/process-registry';
import { createRuntime } from '../src/main/runtime/runs';
import { createActions } from '../src/main/desktop/actions';
import { nextPoint, readTiming } from '../src/main/schedules/calendar';
import { createScheduler } from '../src/main/schedules';

const prepare: Domains['prepare'] = () => ({ sessionMode: 'new_ephemeral', messages: [] });
const request = (requestId = 'request'): RunRequest => ({
  requestId,
  trigger: 'flow_manual',
  executor: { kind: 'flow', id: 'flow' },
  target: { flowId: 'flow' },
});

function fixture(t: TestContext, execute: Models['execute'], now = Date.now, parallelism = 2) {
  const directory = mkdtempSync(join(tmpdir(), 'tidehand-test-'));
  const store = openWorkspace(directory);
  const runtime = createRuntime(store, now, parallelism);
  const domains: Domains = {
    handlers: {},
    prepare,
    settle: () => {},
    callTool: async () => undefined,
    ensureSession(botId, purpose, purposeRef) {
      const id = `${botId}:${purpose}:${purposeRef}`;
      store.put('bot_sessions', { id, botId });
      return id;
    },
  };
  runtime.configure(domains, { handlers: {}, execute });
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { runtime, store, domains, directory };
}

function accept(execution: Execution) {
  const attempt = execution.attempt({ modelId: 'fixture' });
  execution.phase(attempt, 'send_intent');
  execution.phase(attempt, 'accepted');
  return attempt;
}
const successful: Models['execute'] = async (execution) => {
  const attempt = accept(execution);
  execution.delta('result');
  execution.phase(attempt, 'terminal');
  return {};
};

test('persists rollback, ordered events and checked artifact indexes', async (t) => {
  const { directory, store, runtime } = fixture(t, successful);
  const artifacts = createArtifacts(directory, store);
  assert.throws(
    () =>
      store.transaction(() => {
        store.put('bots', { id: 'bot' });
        store.transaction(() => store.put('flows', { id: 'flow' }));
        throw new Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.list('bots').length, 0);
  assert.equal(store.list('flows').length, 0);
  const run = runtime.runs.start(request());
  assert.equal(runtime.runs.start(request()).id, run.id);
  assert.throws(() => runtime.runs.start({ ...request(), input: { text: 'changed' } }), /REQUEST_CONFLICT/);
  runtime.resume();
  const result = await runtime.runs.wait(run.id);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'result');
  const events = runtime.runs.events(run.id, 1);
  assert.deepEqual(
    events.map((row) => row.seq),
    Array.from({ length: result.lastSeq - 1 }, (_, i) => i + 2),
  );
  assert.equal(events.at(-1)?.type, 'settled');
  const artifact = artifacts.publish(run.id, 'results.txt', Buffer.from('Example'));
  assert.equal(artifacts.read(artifact.id, run.id).bytes.toString(), 'Example');
  assert.throws(() => artifacts.read(artifact.id, 'foreign'), /NOT_FOUND/);
  writeFileSync(join(directory, 'artifacts', artifact.id), 'Changed');
  assert.throws(() => artifacts.read(artifact.id, run.id), /ARTIFACT_CHANGED/);
  const reopened = openWorkspace(directory);
  assert.equal(reopened.get('runs', run.id)?.status, 'succeeded');
  reopened.close();
});

test('queues atomically and never repeats a potentially dispatched attempt on startup', async (t) => {
  const { store, runtime } = fixture(t, successful);
  assert.throws(
    () =>
      store.transaction(() => {
        runtime.runs.start(request('rollback'));
        throw new Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.list('runs').length, 0);
  const run = runtime.runs.start(request('unknown'));
  store.put('runs', { ...run, status: 'dispatching' });
  store.put('run_attempts', { id: 'lost', runId: run.id, phase: 'send_intent', sent: true, accepted: false });
  runtime.recover();
  runtime.resume();
  const result = await runtime.runs.wait(run.id);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.needsVerification, true);
  assert.equal(store.list('run_attempts').length, 1);
});

test('an approval updates exactly once and cancellation freezes outstanding approvals', async (t) => {
  let requestReady!: () => void;
  let whenReady = new Promise<void>((resolve) => {
    requestReady = resolve;
  });
  const { runtime, store } = fixture(t, async (execution) => {
    const pending = execution.ask('approval', { type: 'test' });
    requestReady();
    const answer = await pending;
    assert.equal(answer.decision, 'allow');
    return { text: 'approved' };
  });
  const invoke = createActions(runtime.handlers);
  runtime.resume();
  const first = runtime.runs.start(request('approval'));
  await whenReady;
  const attention = store.list('attention_requests')[0];
  const input = {
    attentionId: attention.id,
    expectedVersion: attention.version,
    decision: 'allow',
    requestId: 'answer',
  };
  assert.equal((await invoke('attention.respond', input)).ok, true);
  assert.equal((await invoke('attention.respond', input)).ok, true);
  assert.equal((await runtime.runs.wait(first.id)).status, 'succeeded');
  whenReady = new Promise<void>((resolve) => {
    requestReady = resolve;
  });
  const second = runtime.runs.start(request('cancel'));
  await whenReady;
  runtime.runs.cancel(second.id);
  assert.equal((await runtime.runs.wait(second.id)).status, 'cancelled');
  const secondAttention = store.list('attention_requests').find((item) => item.runId === second.id)!;
  assert.equal(secondAttention.status, 'cancelled');
  assert.equal(
    (
      await invoke('attention.respond', {
        ...input,
        requestId: 'stale',
        attentionId: secondAttention.id,
        expectedVersion: 1,
      })
    ).ok,
    false,
  );
  assert.equal((await invoke('constructor', {})).ok, false);
  assert.equal((await invoke('runs.list', [])).ok, false);
});

test('a parent waiting on a child releases the global slot', async (t) => {
  let host: ReturnType<typeof createRuntime>;
  const { runtime } = fixture(
    t,
    async (execution) => {
      if (execution.run.request.executor.id === 'parent') {
        const child = host.runs.start({ ...request('child'), trigger: 'object_call', parentRunId: execution.run.id });
        const result = await host.runs.wait(child.id, execution.signal);
        assert.equal(result.status, 'succeeded');
      }
      return successful(execution);
    },
    Date.now,
    1,
  );
  host = runtime;
  runtime.resume();
  const parent = runtime.runs.start({ ...request('parent'), executor: { kind: 'flow', id: 'parent' } });
  const result = await runtime.runs.wait(parent.id, AbortSignal.timeout(2000));
  assert.equal(result.status, 'succeeded');
});

test('calendar resolves fractional offsets, DST folds and gaps using the stored timezone', () => {
  const zone = 'America/New_York';
  const gap = readTiming({ timeZone: zone, frequency: 'once', date: '2025-03-09', time: '02:30' });
  assert.equal(nextPoint(gap, Date.UTC(2025, 2, 8))?.scheduledForUtc, undefined);
  const fold = readTiming({ timeZone: zone, frequency: 'once', date: '2025-11-02', time: '01:30' });
  assert.equal(nextPoint(fold, Date.UTC(2025, 10, 1))?.scheduledForUtc, Date.UTC(2025, 10, 2, 5, 30));
  assert.equal(nextPoint(fold, Date.UTC(2025, 10, 2, 5, 30)), undefined);
  const quarter = readTiming({ timeZone: 'Asia/Kathmandu', frequency: 'daily', time: '08:45' });
  assert.equal(nextPoint(quarter, Date.UTC(2026, 2, 3))?.scheduledForUtc, Date.UTC(2026, 2, 3, 3));
});

test('recognizes each planned rule once and keeps manual trials independent', async (t) => {
  let time = Date.UTC(2026, 10, 27, 7, 10);
  const { runtime, store, domains } = fixture(t, successful, () => time);
  const scheduler = createScheduler(store, runtime, domains, () => time);
  const actions = scheduler.handlers;
  store.put('flows', { id: 'flow', name: 'Check' });
  store.put('bots', { id: 'bot', name: 'Review' });
  const schedule = (await actions['schedules.save']({
    name: 'Daily',
    owner: { kind: 'bot', id: 'bot' },
    mode: 'flow',
    targetId: 'flow',
    timeZone: 'UTC',
    frequency: 'daily',
    time: '07:11',
    input: { text: 'marker' },
  })) as { id: string; version: number };
  const testRun = await actions['schedules.runNow']({
    id: schedule.id,
    expectedVersion: schedule.version,
    requestId: 'trial',
  });
  const afterTrial = store.list<Item & { trigger?: string; status?: string; runId?: string }>('schedule_occurrences');
  assert.equal(afterTrial.length, 1);
  assert.equal(afterTrial[0].trigger, 'schedule_trial');
  assert.equal(afterTrial[0].status, 'claimed');
  assert.equal(afterTrial[0].runId, (testRun as { id: string }).id);
  runtime.resume();
  time += 60_000;
  scheduler.reconcile();
  scheduler.reconcile();
  const scheduledOccurrences = store
    .list<Item & { trigger?: string; status?: string; runId?: string }>('schedule_occurrences')
    .filter((item) => item.trigger !== 'schedule_trial');
  assert.equal(scheduledOccurrences.length, 1);
  assert.equal(scheduledOccurrences[0].status, 'skipped');
  await runtime.runs.wait((testRun as { id: string }).id);
  time += 86_400_000;
  scheduler.reconcile();
  scheduler.reconcile();
  const claims = store
    .list<Item & { trigger?: string; status?: string; runId?: string }>('schedule_occurrences')
    .filter((item) => item.trigger !== 'schedule_trial' && item.status === 'claimed');
  assert.equal(claims.length, 1);
  const result = await runtime.runs.wait(String(claims[0].runId));
  assert.equal(result.request.executor.kind, 'flow');
  assert.equal(result.request.input?.text, 'marker');
  assert.equal(result.request.origin?.scheduleId, schedule.id);
});

test('scheduled BOTs bind the owned session and reject use of another BOT session', async (t) => {
  const time = Date.UTC(2026, 10, 27);
  const { runtime, store, domains } = fixture(t, successful, () => time);
  const scheduler = createScheduler(store, runtime, domains, () => time);
  const actions = scheduler.handlers;
  store.put('bots', { id: 'bot' });
  store.put('bots', { id: 'other' });
  store.put('bot_sessions', { id: 'external', botId: 'other' });
  const draft = {
    name: 'Check',
    owner: { kind: 'bot', id: 'bot' },
    mode: 'bot',
    targetId: 'bot',
    timeZone: 'UTC',
    frequency: 'daily',
    time: '12:00',
    instruction: 'Check status',
  };
  assert.throws(() => actions['schedules.save']({ ...draft, sessionId: 'external' }), /SCHEDULE_SESSION_UNAVAILABLE/);
  const rule = (await actions['schedules.save'](draft)) as { id: string; version: number };
  const run = (await actions['schedules.runNow']({
    id: rule.id,
    expectedVersion: rule.version,
    requestId: 'trial',
  })) as { id: string };
  runtime.resume();
  const result = await runtime.runs.wait(run.id);
  assert.equal(result.request.target.sessionId, `bot:schedule:${rule.id}`);
  assert.equal(result.request.input?.instruction, 'Check status');
});

test('indexes Chinese within the requested BOT and retracts deleted or replaced text', (t) => {
  const { store } = fixture(t, successful);
  store.put('messages', { id: 'm1', botId: 'a', text: '工作区定期归档' });
  store.put('messages', { id: 'm2', botId: 'b', text: '工作区定期归档' });
  assert.deepEqual(
    store.search?.('messages', 'a', '定期归档').map((row) => row.id),
    ['m1'],
  );
  assert.deepEqual(
    store.search?.('messages', 'a', '归档').map((row) => row.id),
    ['m1'],
  );
  store.put('messages', { id: 'm1', botId: 'a', text: '已改内容' });
  assert.deepEqual(store.search?.('messages', 'a', '归档'), []);
  assert.deepEqual(
    store.search?.('messages', 'a', '已改内容').map((row) => row.id),
    ['m1'],
  );
  store.remove('messages', 'm1');
  assert.deepEqual(store.search?.('messages', 'a', '已改内容'), []);
});

test('preserves an explicit required or optional step failure when the model sends normal text', async (t) => {
  const { runtime } = fixture(t, async (execution) => {
    execution.prepared.metadata = {
      stepOutcome: { status: execution.run.request.input?.required ? 'failed' : 'partial', error: 'STEP_FAILED' },
    };
    return { text: 'I have finished.' };
  });
  runtime.resume();
  for (const required of [true, false]) {
    const run = runtime.runs.start({ ...request(String(required)), input: { required } });
    const result = await runtime.runs.wait(run.id);
    assert.equal(result.status, required ? 'failed' : 'partial');
    assert.equal(result.error, 'STEP_FAILED');
  }
});

test('makes one opt-in missed occurrence read-only and leaves unverified destinations missed', async (t) => {
  let time = Date.UTC(2026, 10, 27, 7, 10);
  const { runtime, store, domains } = fixture(t, successful, () => time);
  store.put('bots', { id: 'bot' });
  domains.prepare = () => ({
    sessionMode: 'new_ephemeral',
    messages: [],
    tools: [
      { name: 'read_file', inputSchema: {} },
      { name: 'invoke_flow', inputSchema: {} },
    ],
  });
  const seen: string[][] = [];
  let trusted = true;
  runtime.configure(domains, {
    handlers: {},
    supportsReadOnly: () => trusted,
    execute: async (execution) => {
      seen.push(execution.prepared.tools?.map((tool) => tool.name) ?? []);
      return successful(execution);
    },
  });
  const scheduler = createScheduler(store, runtime, domains, () => time);
  const config = {
    name: 'Missed',
    owner: { kind: 'bot', id: 'bot' },
    mode: 'bot',
    targetId: 'bot',
    instruction: 'Check status.',
    timeZone: 'UTC',
    frequency: 'once',
    date: '2026-11-27',
    time: '07:11',
    catchUp: true,
  };
  const first = (await scheduler.handlers['schedules.save'](config)) as { id: string };
  time += 120_000;
  scheduler.reconcile(true);
  scheduler.reconcile(true);
  runtime.resume();
  const occurrence = store.list('schedule_occurrences').find((item) => item.scheduleId === first.id)!;
  const result = await runtime.runs.wait(String(occurrence.runId));
  assert.deepEqual(seen, [['read_file']]);
  assert.equal(result.request.origin?.readOnlyCatchUp, true);
  assert.equal(store.list('schedule_occurrences').length, 1);

  const second = (await scheduler.handlers['schedules.save']({ ...config, time: '07:13' })) as { id: string };
  trusted = false;
  time += 120_000;
  scheduler.reconcile(true);
  const missed = store.list('schedule_occurrences').find((item) => item.scheduleId === second.id);
  assert.equal(missed?.status, 'missed');
  assert.equal(missed?.reason, 'READ_ONLY_UNVERIFIED');
  assert.deepEqual(seen, [['read_file']]);
});

test('withholds dispatch recovery while a registered previous process group is alive', async (t) => {
  const { store } = fixture(t, successful);
  const previous = createProcessRegistry(store);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true });
  await once(child, 'spawn');
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  previous.track('model', child);
  previous.close();
  const next = createProcessRegistry(store);
  assert.equal(next.blocksRecovery(), true);
  const stopped = once(child, 'close');
  child.kill();
  await stopped;
  assert.equal(next.blocksRecovery(), false);
  assert.deepEqual(store.list('managed_processes'), []);
});

test('round-trips a BOT-created Task and a BOT child with distinct scopes and rejects a cycle', async (t) => {
  const { runtime, store } = fixture(t, successful, Date.now, 1);
  const domains = createDomains(store, runtime.runs);
  const a = (await domains.handlers['bots.save']({ name: 'BOT A', role: 'A-PRIVATE-CONTEXT' })) as { id: string };
  const b = (await domains.handlers['bots.save']({ name: 'BOT B', role: 'B-PRIVATE-CONTEXT' })) as { id: string };
  t.after(() => domains.close?.());
  const invocations: string[] = [];
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const attempt = accept(execution);
      const source = execution.run.request.executor;
      const context = JSON.stringify(execution.prepared.messages);
      if (source.kind === 'bot' && source.id === a.id) {
        assert.match(context, /A-PRIVATE-CONTEXT/);
        assert.doesNotMatch(context, /B-PRIVATE-CONTEXT/);
        const { flowId } = (await execution.callTool(attempt, 'create', 'create_flow', {
          definition: {
            name: 'Child Task',
            goal: 'Get scoped response',
            output: 'A result',
            steps: [
              { id: 'call-b', instruction: 'Call BOT B', kind: 'object_call', targetBotId: b.id },
              {
                id: 'cycle',
                instruction: 'Attempt the cycle',
                kind: 'object_call',
                targetBotId: a.id,
                required: false,
              },
            ],
          },
        })) as { flowId: string };
        const value = await execution.callTool(attempt, 'invoke', 'invoke_flow', {
          flowId,
          input: { marker: 'TASK-EXPLICIT' },
        });
        assert.doesNotMatch(JSON.stringify(value), /B-PRIVATE-CONTEXT/);
        invocations.push('root-bot');
      } else if (source.kind === 'flow') {
        assert.match(context, /TASK-EXPLICIT/);
        assert.doesNotMatch(context, /A-PRIVATE-CONTEXT|B-PRIVATE-CONTEXT/);
        const value = await execution.callTool(attempt, 'call-b', 'invoke_bot', {
          stepId: 'call-b',
          botId: b.id,
          request: 'BOT-EXPLICIT',
        });
        assert.match(JSON.stringify(value), /scoped response/);
        await assert.rejects(
          execution.callTool(attempt, 'cycle', 'invoke_bot', {
            stepId: 'cycle',
            botId: a.id,
            request: 'forbidden cycle',
          }),
          (error: unknown) => error instanceof HostError && error.code === 'OBJECT_CALL_CYCLE',
        );
        invocations.push('flow');
      } else {
        assert.equal(source.id, b.id);
        assert.match(context, /BOT-EXPLICIT|B-PRIVATE-CONTEXT/);
        assert.doesNotMatch(context, /A-PRIVATE-CONTEXT|TASK-EXPLICIT/);
        invocations.push('child-bot');
      }
      execution.phase(attempt, 'terminal');
      return { text: 'scoped response' };
    },
  });
  runtime.resume();
  const { runId } = (await domains.handlers['conversations.send']({
    botId: a.id,
    text: 'Start the work',
    requestId: 'parent',
  })) as { runId: string };
  const end = Date.now() + 3000;
  let approvals = 0;
  while (Date.now() < end && !['succeeded', 'failed', 'interrupted'].includes(runtime.runs.get(runId)?.status ?? '')) {
    const waiting = store.list('attention_requests').filter((item) => item.status === 'pending');
    for (const item of waiting) {
      await runtime.handlers['attention.respond']({
        attentionId: item.id,
        decision: 'allow',
        expectedVersion: item.version,
        requestId: 'approve-' + item.id,
      });
      approvals++;
    }
    await sleep(3);
  }
  assert.equal(runtime.runs.get(runId)?.status, 'succeeded', JSON.stringify(runtime.runs.get(runId)));
  assert.deepEqual(invocations, ['child-bot', 'flow', 'root-bot']);
  // create_flow pinning another BOT requires explicit approval (1) and dynamic BOT -> Flow invoke_flow
  // requires explicit approval (1), while the Flow's statically pinned object_call step auto-allows
  // under workspace_auto (2 approvals total).
  assert.equal(approvals, 2);
  assert.equal(store.list('control_actions').filter((item) => item.kind === 'create_flow').length, 1);
  assert.equal(store.list('object_calls').length, 2);
  assert(store.list('tool_receipts').some((item) => item.error === 'OBJECT_CALL_CYCLE'));
});

test('backfills a pre-search workspace and retains a matching database and artifact snapshot', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'tidehand-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial = openWorkspace(directory);
  initial.put('messages', { id: 'old', botId: 'bot', text: '升级前记录' });
  const file = createArtifacts(directory, initial).publish(
    'run',
    'old-note.txt',
    Buffer.from('pre-migration artifact'),
  );
  initial.close();

  const previous = new DatabaseSync(join(directory, 'workspace.sqlite'));
  previous.exec(
    'DROP TRIGGER records_search_insert; DROP TRIGGER records_search_update; DROP TRIGGER records_search_delete; DROP TABLE records_fts; PRAGMA user_version=1;',
  );
  previous.close();
  const upgraded = openWorkspace(directory);
  assert.deepEqual(
    upgraded.search?.('messages', 'bot', '升级前').map((row) => row.id),
    ['old'],
  );
  upgraded.close();

  const [snapshot] = readdirSync(join(directory, 'backups'));
  const backup = join(directory, 'backups', snapshot);
  assert.equal(readFileSync(join(backup, 'artifacts', file.id), 'utf8'), 'pre-migration artifact');
  const restored = new DatabaseSync(join(backup, 'workspace.sqlite'), { readOnly: true });
  try {
    assert.equal(restored.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(restored.prepare("SELECT count(*) AS n FROM records WHERE scope='messages'").get()?.n, 1);
  } finally {
    restored.close();
  }
});

test('expires a scheduled approval at the next planned time without dispatching the action', async (t) => {
  let time = 123_000;
  let onRequest!: () => void;
  const requestReady = new Promise<void>((resolve) => {
    onRequest = resolve;
  });
  let happened = false;
  const { store, runtime } = fixture(
    t,
    async (execution) => {
      const answer = execution.ask('approval', { type: 'test' });
      onRequest();
      await answer;
      happened = true;
      return {};
    },
    () => time,
  );
  store.put('schedules', { id: 'r', version: 1, enabled: true, nextAt: time + 1000 });
  runtime.resume();
  const run = runtime.runs.start({
    ...request(),
    trigger: 'schedule',
    origin: { scheduleId: 'r', scheduleVersion: 1 },
  });
  await requestReady;
  const approval = store.list('attention_requests')[0];
  assert.equal(approval.expiresAt, time + 1000);
  time += 1001;
  const reply = await createActions(runtime.handlers)('attention.respond', {
    attentionId: approval.id,
    expectedVersion: approval.version,
    requestId: 'late',
    decision: 'allow',
  });
  assert.equal(reply.ok, false);
  if (!reply.ok) assert.equal(reply.error.code, 'ATTENTION_EXPIRED');
  assert.equal((await runtime.runs.wait(run.id)).status, 'failed');
  assert.equal(happened, false);
});

test('preserves underlying timeout code and window in errorDetail when EXECUTION_UNKNOWN interrupts a run', async (t) => {
  const { runtime } = fixture(t, async () => {
    throw new HostError('EXECUTION_UNKNOWN', {
      code: 'MODEL_PROTOCOL_TIMEOUT',
      timeoutKind: 'idle',
      timeoutMs: 120_000,
    });
  });
  runtime.resume();
  const run = runtime.runs.start(request());
  const settled = await runtime.runs.wait(run.id);
  assert.equal(settled.status, 'interrupted');
  assert.equal(settled.error, 'EXECUTION_UNKNOWN');
  assert.equal(settled.errorDetail?.reason, 'MODEL_PROTOCOL_TIMEOUT (idle 120s)');
});

test('preserves redacted reason and protocolMessage in errorDetail when EXECUTION_UNKNOWN interrupts mid-stream', async (t) => {
  const canarySecret = 'sk-proj-secretcanary1234567890abcdef';
  const { runtime } = fixture(t, async () => {
    throw new HostError('EXECUTION_UNKNOWN', {
      code: 'EXECUTION_UNKNOWN',
      reason: `UPSTREAM_STREAM_INTERRUPTED (ECONNRESET) ${canarySecret}`,
      protocolMessage: `Upstream stream interrupted before completion: terminated (Bearer ${canarySecret})`,
    });
  });
  runtime.resume();
  const run = runtime.runs.start(request());
  const settled = await runtime.runs.wait(run.id);
  assert.equal(settled.status, 'interrupted');
  assert.equal(settled.error, 'EXECUTION_UNKNOWN');
  assert.equal(settled.needsVerification, true);
  assert.equal(settled.switchOffer, undefined);
  assert.match(settled.errorDetail?.reason ?? '', /^UPSTREAM_STREAM_INTERRUPTED \(ECONNRESET\)/u);
  assert.match(settled.errorDetail?.protocolMessage ?? '', /Upstream stream interrupted before completion/u);
  assert.equal(settled.errorDetail?.reason?.includes(canarySecret), false);
  assert.equal(settled.errorDetail?.protocolMessage?.includes(canarySecret), false);
});
