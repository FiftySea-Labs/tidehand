import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Models, PromptMessage, ToolDefinition } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';

interface CapturedTurn {
  runId: string;
  systemMessages: string[];
  systemJoined: string;
  userText: string;
  messages: PromptMessage[];
  toolsJson: string;
  contextFingerprint: string;
  sessionMode: string;
  sessionRef?: string;
}

function commonPrefixBytes(a: string, b: string): number {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const limit = Math.min(bufA.length, bufB.length);
  let i = 0;
  while (i < limit && bufA[i] === bufB[i]) i += 1;
  return i;
}

function commonPrefixRatio(a: string, b: string): number {
  const maxLen = Math.max(Buffer.byteLength(a, 'utf8'), Buffer.byteLength(b, 'utf8'));
  if (maxLen === 0) return 1;
  return commonPrefixBytes(a, b) / maxLen;
}

function capturePrepared(execution: Execution): CapturedTurn {
  const msgs = execution.prepared.messages;
  const systemMessages = msgs.filter((m) => m.role === 'system').map((m) => m.content);
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const tools: ToolDefinition[] = execution.prepared.tools ?? [];
  return {
    runId: execution.run.id,
    systemMessages,
    systemJoined: systemMessages.join('\n---SYS---\n'),
    userText: lastUser?.content ?? '',
    messages: msgs.map((m) => ({ role: m.role, content: m.content })),
    toolsJson: JSON.stringify(tools),
    contextFingerprint: execution.prepared.contextFingerprint ?? '',
    sessionMode: execution.prepared.sessionMode,
    sessionRef: execution.prepared.sessionRef,
  };
}

test('KV Cache Stability · BOT 1:1: multi-turn, mid-session memory/profile updates, and capability toggle preserve prefix cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cache-bot-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'AGENTS.md'), 'Always respond concisely.\n', 'utf8');

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const captured: CapturedTurn[] = [];

  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      captured.push(capturePrepared(execution));
      return { text: `Reply #${captured.length}` };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']({
      name: 'CacheBot',
      role: 'Stable assistant for cache tests.',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number; name: string; role: string };

    // Turn 1: baseline
    const t1 = domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'bot-t1',
      text: 'Hello turn 1',
    }) as { runId: string; sessionId: string };
    assert.equal((await runtime.runs.wait(t1.runId)).status, 'succeeded');

    // Turn 2: ordinary follow-up turn (no config changes)
    const t2 = domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'bot-t2',
      text: 'Hello turn 2',
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(t2.runId)).status, 'succeeded');

    // Mutate confirmed memory & global user profile between Turn 2 and Turn 3
    domains.handlers['memory.save']({
      botId: bot.id,
      text: 'User prefers concise bullet summaries.',
    });
    domains.handlers['profile.save']({
      text: 'Timezone UTC+8, prefers TypeScript.',
    });

    // Turn 3: after mid-session memory & user profile updates
    const t3 = domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'bot-t3',
      text: 'Hello turn 3',
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(t3.runId)).status, 'succeeded');

    // Mutate capability switch (disable allowShell) between Turn 3 and Turn 4
    domains.handlers['bots.setAllowShell']({ botId: bot.id, allowShell: false });
    const t4 = domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'bot-t4',
      text: 'Hello turn 4',
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(t4.runId)).status, 'succeeded');

    assert.equal(captured.length, 4);
    const [c1, c2, c3, c4] = captured as [CapturedTurn, CapturedTurn, CapturedTurn, CapturedTurn];

    // 1. Ordinary multi-turn (Turn 1 -> Turn 2): 100% byte-identical system prompt, tools, and fingerprint
    assert.equal(c2.systemJoined, c1.systemJoined, 'BOT Turn 1 -> Turn 2 system prompt must be 100% byte-identical');
    assert.equal(c2.toolsJson, c1.toolsJson, 'BOT Turn 1 -> Turn 2 tools schema must be 100% byte-identical');
    assert.equal(c2.contextFingerprint, c1.contextFingerprint, 'BOT Turn 1 -> Turn 2 contextFingerprint must match');
    assert.equal(c2.sessionMode, 'resume_owned');
    // Append-only transcript prefix for stateless HTTP prompt caches
    assert.deepEqual(c2.messages.slice(0, 2), c1.messages.slice(0, 2));

    // 2. Mid-session memory + profile updates (Turn 2 -> Turn 3): system prompt STILL 100% byte-identical,
    //    changes stream via <turn-context> inside user message!
    assert.equal(c3.systemJoined, c1.systemJoined, 'Mid-session memory/profile updates must NOT mutate system prefix');
    assert.equal(c3.toolsJson, c1.toolsJson, 'Mid-session memory/profile updates must NOT mutate tools schema');
    assert.equal(
      c3.contextFingerprint,
      c1.contextFingerprint,
      'Mid-session memory/profile updates must keep fingerprint',
    );
    assert.match(c3.userText, /<turn-context>/);
    assert.match(c3.userText, /concise bullet summaries/);
    assert.match(c3.userText, /prefers TypeScript/);

    // 3. Mid-session capability change (Turn 3 -> Turn 4): Stable core anchor stays byte-identical at prefix start,
    //    and <turn-context> delivers capability state delta for resumed stateful harnesses.
    assert.ok(
      commonPrefixBytes(c3.systemJoined, c4.systemJoined) >=
        Buffer.byteLength(
          'You are CacheBot.\nStable assistant for cache tests.\nCore TideHand operating principles:',
          'utf8',
        ),
      'Stable anchor prefix must remain intact across capability toggle',
    );
    assert.match(c4.userText, /Capability & permission state updated:.*allowShell=false/);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KV Cache Stability · Multi-BOT Group Chat: multi-round and mid-session memory preserve 100% system & tool prefix', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cache-group-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const capturedByBot = new Map<string, CapturedTurn[]>();

  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      const botId = execution.run.request.executor.id;
      const list = capturedByBot.get(botId) ?? [];
      list.push(capturePrepared(execution));
      capturedByBot.set(botId, list);
      return { text: `Group reply #${list.length} from ${botId}` };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const botA = domains.handlers['bots.save']({
      name: 'Architect',
      role: 'Designs systems.',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const botB = domains.handlers['bots.save']({
      name: 'Reviewer',
      role: 'Reviews code.',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    const group = domains.handlers['groupChats.save']({
      name: 'Core Engineering',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
      defaultResponder: 'lead',
      instructions: 'Stay factual and concise.',
    }) as { id: string };

    // Round 1: address Architect
    const r1 = domains.handlers['groupChats.send']({
      groupChatId: group.id,
      requestId: 'grp-r1',
      text: 'Round 1 architecture question',
    }) as { groupSessionId: string; runIds: string[] };
    for (const rid of r1.runIds) assert.equal((await runtime.runs.wait(rid)).status, 'succeeded');

    // Round 2: another round with no config changes
    const r2 = domains.handlers['groupChats.send']({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'grp-r2',
      text: 'Round 2 follow-up question',
    }) as { runIds: string[] };
    for (const rid of r2.runIds) assert.equal((await runtime.runs.wait(rid)).status, 'succeeded');

    // Add a new confirmed memory for Architect between Round 2 and Round 3
    domains.handlers['memory.save']({
      botId: botA.id,
      text: 'Team standardizes on SQLite WAL mode.',
    });

    // Round 3: after mid-session memory mutation
    const r3 = domains.handlers['groupChats.send']({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'grp-r3',
      text: 'Round 3 storage decision',
    }) as { runIds: string[] };
    for (const rid of r3.runIds) assert.equal((await runtime.runs.wait(rid)).status, 'succeeded');

    const turnsA = capturedByBot.get(botA.id) ?? [];
    assert.equal(turnsA.length, 3);
    const [g1, g2, g3] = turnsA as [CapturedTurn, CapturedTurn, CapturedTurn];

    // 100% byte-identical system prompt, tools, fingerprint, and sessionRef across all 3 rounds
    assert.equal(
      g2.systemJoined,
      g1.systemJoined,
      'Group Round 1 -> Round 2 system prompt must be 100% byte-identical',
    );
    assert.equal(g3.systemJoined, g1.systemJoined, 'Group mid-session memory must NOT mutate system prompt prefix');
    assert.equal(g2.toolsJson, g1.toolsJson, 'Group Round 1 -> Round 2 tools must be 100% byte-identical');
    assert.equal(g3.toolsJson, g1.toolsJson, 'Group Round 2 -> Round 3 tools must be 100% byte-identical');
    assert.equal(g2.contextFingerprint, g1.contextFingerprint);
    assert.equal(g3.contextFingerprint, g1.contextFingerprint);
    assert.equal(g3.sessionRef, g1.sessionRef);
    assert.match(g3.userText, /<turn-context>/);
    assert.match(g3.userText, /SQLite WAL mode/);

    // Verify Stable -> Context -> Volatile ordering in group system prompt
    const sys = g1.systemJoined;
    assert.ok(
      sys.indexOf('Core TideHand operating principles:') < sys.indexOf('Group participants:'),
      'Group stable capability anchor must precede group context',
    );
    assert.ok(
      sys.indexOf('Group chat boundary:') < sys.indexOf('<group_instructions'),
      'Group boundary note must precede mutable group instructions',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KV Cache Stability · Flow: DAG multi-step 100% prefix match and consecutive Flow runs >=90% prefix match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cache-flow-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const captured: CapturedTurn[] = [];

  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      captured.push(capturePrepared(execution));
      return { text: `Step result #${captured.length}` };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    // 1. Multi-step DAG Flow with bound workspace
    const dagFlow = domains.handlers['flows.save']({
      name: 'Cache DAG Flow',
      goal: 'Verify multi-step DAG prefix stability.',
      workspacePath: wsDir,
      steps: [
        {
          id: 'step_1',
          kind: 'instruction',
          title: 'Collect',
          instruction: 'Collect data from workspace.',
          required: true,
        },
        { id: 'step_2', kind: 'instruction', title: 'Analyze', instruction: 'Analyze collected data.', required: true },
        { id: 'step_3', kind: 'instruction', title: 'Summarize', instruction: 'Write final summary.', required: true },
      ],
      edges: [
        { id: 'e1', from: 'step_1', to: 'step_2' },
        { id: 'e2', from: 'step_2', to: 'step_3' },
      ],
      output: 'Concise Markdown report.',
      completion: 'All three steps completed.',
    }) as { id: string };

    const dagRun1 = domains.handlers['flows.start']({
      flowId: dagFlow.id,
      requestId: 'dag-run-1',
      input: {},
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(dagRun1.runId)).status, 'succeeded');

    const dagRun1Turns = captured.filter((c) => c.runId === dagRun1.runId);
    assert.equal(dagRun1Turns.length, 3, 'Expected 3 DAG step executions');

    // Within a single DAG run: Step 1 -> Step 2 -> Step 3 MUST have 100% byte-identical system prompt & tools!
    assert.equal(
      dagRun1Turns[1]!.systemJoined,
      dagRun1Turns[0]!.systemJoined,
      'DAG Step 1 -> Step 2 system must be 100% identical',
    );
    assert.equal(
      dagRun1Turns[2]!.systemJoined,
      dagRun1Turns[0]!.systemJoined,
      'DAG Step 2 -> Step 3 system must be 100% identical',
    );
    assert.equal(
      dagRun1Turns[1]!.toolsJson,
      dagRun1Turns[0]!.toolsJson,
      'DAG Step 1 -> Step 2 tools must be 100% identical',
    );
    assert.equal(
      dagRun1Turns[2]!.toolsJson,
      dagRun1Turns[0]!.toolsJson,
      'DAG Step 2 -> Step 3 tools must be 100% identical',
    );

    // Second consecutive run of the same DAG Flow
    const dagRun2 = domains.handlers['flows.start']({
      flowId: dagFlow.id,
      requestId: 'dag-run-2',
      input: {},
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(dagRun2.runId)).status, 'succeeded');
    const dagRun2First = captured.find((c) => c.runId === dagRun2.runId)!;

    const wsFlowPrefixRatio = commonPrefixRatio(dagRun1Turns[0]!.systemJoined, dagRun2First.systemJoined);
    assert.ok(
      wsFlowPrefixRatio >= 0.93,
      `Expected consecutive workspace Flow runs to share >=93% system prefix, got ${(wsFlowPrefixRatio * 100).toFixed(1)}%`,
    );
    assert.equal(
      dagRun2First.toolsJson,
      dagRun1Turns[0]!.toolsJson,
      'Consecutive Flow runs must keep identical tools schema',
    );

    // 2. Workspace-less Flow (allocates unique per-run isolated output dir with random runId)
    const isolatedFlow = domains.handlers['flows.save']({
      name: 'Stateless Digest Flow',
      goal: 'Produce a daily summary without a bound workspace.',
      steps: [
        { id: 's1', kind: 'instruction', title: 'Draft', instruction: 'Draft the daily summary.', required: true },
      ],
      output: 'Markdown summary.',
      completion: 'Summary generated.',
    }) as { id: string };

    const isoRun1 = domains.handlers['flows.start']({
      flowId: isolatedFlow.id,
      requestId: 'iso-run-1',
      input: {},
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(isoRun1.runId)).status, 'succeeded');

    const isoRun2 = domains.handlers['flows.start']({
      flowId: isolatedFlow.id,
      requestId: 'iso-run-2',
      input: {},
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(isoRun2.runId)).status, 'succeeded');

    const isoTurn1 = captured.find((c) => c.runId === isoRun1.runId)!;
    const isoTurn2 = captured.find((c) => c.runId === isoRun2.runId)!;
    const isolatedPrefixRatio = commonPrefixRatio(isoTurn1.systemJoined, isoTurn2.systemJoined);

    // Even with a unique random runId in runOutputDir, Stable + Flow Definition + Steps + Runtime State stay in prefix!
    assert.ok(
      isolatedPrefixRatio >= 0.85,
      `Expected workspace-less Flow runs to share >=85% system prefix despite per-run output dir, got ${(isolatedPrefixRatio * 100).toFixed(1)}%`,
    );
    assert.ok(
      isoTurn1.systemJoined.indexOf('Completion condition:') <
        isoTurn1.systemJoined.indexOf('Isolated run output directory:'),
      'Isolated run output directory (containing random runId) must sit in Volatile tail after Completion condition',
    );
    assert.equal(isoTurn2.toolsJson, isoTurn1.toolsJson);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
