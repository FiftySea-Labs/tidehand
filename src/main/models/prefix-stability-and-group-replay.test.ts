import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Models, PreparedRun } from '../../shared/host';
import { renderSystemSegments } from '../context/segments';
import { WORKSPACE_DOC_SNAPSHOTS_TABLE } from '../context/workspace-instructions-snapshot';
import { createDomains } from '../domains';
import { createMcp, type McpServerRecord } from '../domains/mcp';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { applyCliWorkspaceInstructionDedupe } from './dispatch';
import type { ToolExecutionProfile } from './execution-profile';

test('PR 2: Group Chat preserves full turn-framed history with byte-identical prefix for stateless pi while keeping trailing incremental user delta for stateful CLIs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-group-hist-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const capturedByBot = new Map<string, PreparedRun[]>();

  const models: Models = {
    handlers: {},
    async execute(execution) {
      const botId = execution.run.request.executor.id;
      const list = capturedByBot.get(botId) ?? [];
      list.push(execution.prepared);
      capturedByBot.set(botId, list);
      return { text: `Reply #${list.length} by ${botId}` };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'Planner',
      role: 'Plans architecture.',
      workspacePath: wsDir,
    }) as { id: string };
    const botB = domains.handlers['bots.save']!({
      name: 'Reviewer',
      role: 'Reviews proposals.',
      workspacePath: wsDir,
    }) as { id: string };
    const group = domains.handlers['groupChats.save']!({
      name: 'Wire Cache Room',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
      defaultResponder: 'lead',
    }) as { id: string };

    // Round 1
    const r1 = domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      requestId: 'p2-grp-r1',
      text: 'Round 1: choose storage engine',
    }) as { groupSessionId: string; runIds: string[] };
    for (const rid of r1.runIds) assert.equal((await runtime.runs.wait(rid)).status, 'succeeded');

    // Round 2
    const r2 = domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'p2-grp-r2',
      text: 'Round 2: refine schema indexes',
    }) as { runIds: string[] };
    for (const rid of r2.runIds) assert.equal((await runtime.runs.wait(rid)).status, 'succeeded');

    // Round 3
    const r3 = domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'p2-grp-r3',
      text: 'Round 3: finalize migration plan',
    }) as { runIds: string[] };
    for (const rid of r3.runIds) assert.equal((await runtime.runs.wait(rid)).status, 'succeeded');

    const turns = capturedByBot.get(botA.id) ?? [];
    assert.equal(turns.length, 3);
    const [p1, p2, p3] = turns as [PreparedRun, PreparedRun, PreparedRun];

    // Turn 1: [system, user(R1)]
    assert.deepEqual(
      p1.messages.map((m) => m.role),
      ['system', 'user'],
    );

    // Turn 2: [system, user(R1 transcript), assistant(R1 reply), user(R2 delta)]
    assert.deepEqual(
      p2.messages.map((m) => m.role),
      ['system', 'user', 'assistant', 'user'],
    );
    assert.match(p2.messages[1]!.content, /Round 1: choose storage engine/);
    assert.equal(p2.messages[2]!.content, `Reply #1 by ${botA.id}`);
    // Trailing user message contains only the R2 delta (consumed by stateful CLI `messages.slice(-1)`)
    assert.match(p2.messages[3]!.content, /Round 2: refine schema indexes/);
    assert.doesNotMatch(p2.messages[3]!.content, /Round 1: choose storage engine/);

    // Turn 3: [system, user(R1), assistant(R1), user(R2), assistant(R2), user(R3 delta)]
    assert.deepEqual(
      p3.messages.map((m) => m.role),
      ['system', 'user', 'assistant', 'user', 'assistant', 'user'],
    );
    // Strict KV-cache prefix stability: Turn 3's first 3 messages are byte-identical to Turn 2's!
    assert.deepEqual(p3.messages.slice(0, 3), p2.messages.slice(0, 3));
    assert.match(p3.messages[3]!.content, /Round 2: refine schema indexes/);
    assert.equal(p3.messages[4]!.content, `Reply #2 by ${botA.id}`);
    assert.match(p3.messages[5]!.content, /Round 3: finalize migration plan/);
    assert.doesNotMatch(p3.messages[5]!.content, /Round 2: refine schema indexes/);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 2: MCP listTools returns deterministic UTF-16 code-unit order across server and tool insertion jitter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-mcp-order-'));
  const store = openWorkspace(dir);
  try {
    const makeServer = (id: string, toolNames: string[]): McpServerRecord => ({
      id,
      version: 1,
      name: id,
      transport: 'stdio',
      command: 'echo',
      commandFingerprint: 'fp',
      args: [],
      cwd: dir,
      env: {},
      secretNames: [],
      enabled: true,
      status: 'ready',
      tools: toolNames.map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: {} },
        qualifiedName: `mcp_${id}_${name}`,
        schemaDigest: `dig_${name}`,
      })),
      updatedAt: Date.now(),
      environmentIdentity: 'env',
    });

    // Insert servers and tools in deliberately scrambled order
    store.put('mcp_servers', makeServer('srv-z', ['zeta', 'alpha', 'Beta']));
    store.put('mcp_servers', makeServer('srv-a', ['tool_b', 'tool_a']));

    const mcp = createMcp(store);
    try {
      const order1 = mcp.listTools().map((entry) => `${entry.server.id}:${entry.tool.name}`);
      assert.deepEqual(order1, ['srv-a:tool_a', 'srv-a:tool_b', 'srv-z:Beta', 'srv-z:alpha', 'srv-z:zeta']);

      // Simulate reconnect returning tools in reversed order
      store.put('mcp_servers', makeServer('srv-z', ['alpha', 'zeta', 'Beta']));
      store.put('mcp_servers', makeServer('srv-a', ['tool_a', 'tool_b']));
      const order2 = mcp.listTools().map((entry) => `${entry.server.id}:${entry.tool.name}`);
      assert.deepEqual(order2, order1);
    } finally {
      mcp.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 2: AGENTS.md freezes in Layer 2 across mid-session edits (delta via <turn-context>) and deduplicates via readByCli only on native CLI runtimes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-wsdoc-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'AGENTS.md'), 'Initial rule: prefer immutable snapshots.\n', 'utf8');
  // Symlink CLAUDE.md -> AGENTS.md so Claude CLI symlink equivalence is also verified
  symlinkSync(join(wsDir, 'AGENTS.md'), join(wsDir, 'CLAUDE.md'));

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const captured: PreparedRun[] = [];

  const models: Models = {
    handlers: {},
    async execute(execution) {
      captured.push(execution.prepared);
      return { text: 'acknowledged' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'DocBot',
      role: 'Engineer',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    // Turn 1: freezes initial AGENTS.md in Layer 2
    const t1 = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'p2-wsdoc-1',
      text: 'Turn 1 check',
    }) as { runId: string; sessionId: string };
    assert.equal((await runtime.runs.wait(t1.runId)).status, 'succeeded');

    // Mutate AGENTS.md mid-session
    writeFileSync(join(wsDir, 'AGENTS.md'), 'Updated rule: also enforce strict schema checks.\n', 'utf8');

    // Turn 2: Layer 2 must stay byte-identical to Turn 1; update streams via <turn-context>
    const t2 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'p2-wsdoc-2',
      text: 'Turn 2 check',
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(t2.runId)).status, 'succeeded');

    // Turn 3 without further edits: no duplicate delta in <turn-context>
    const t3 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'p2-wsdoc-3',
      text: 'Turn 3 check',
    }) as { runId: string };
    assert.equal((await runtime.runs.wait(t3.runId)).status, 'succeeded');

    assert.equal(captured.length, 3);
    const [p1, p2, p3] = captured as [PreparedRun, PreparedRun, PreparedRun];
    assert.equal(p2.messages[0]!.content, p1.messages[0]!.content, 'Layer-2 system prompt must stay byte-identical');
    assert.equal(p3.messages[0]!.content, p1.messages[0]!.content, 'Layer-2 system prompt must stay byte-identical');
    assert.match(p2.messages.at(-1)!.content, /<turn-context>[\s\S]*strict schema checks/);
    assert.doesNotMatch(p3.messages.at(-1)!.content, /Workspace instructions updated/);

    // readByCli deduplication check at dispatch boundary
    const nativeProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
      allowNativeFileTools: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    };
    const nonNativeProfile: ToolExecutionProfile = {
      ...nativeProfile,
      allowNativeFileTools: false,
    };

    // Codex natively reads AGENTS.md when nativeWorkspaceEnabled=true -> deduped cleanly
    const codexDeduped = applyCliWorkspaceInstructionDedupe({
      runtimeKind: 'codex',
      executionProfile: nativeProfile,
      prepared: p1,
      messages: p1.messages,
      systemSegments: p1.systemSegments,
    });
    assert.ok(codexDeduped.systemSegments);
    assert.equal(
      codexDeduped.systemSegments.context.some((b) => b.source === 'workspace_instructions'),
      false,
    );
    assert.equal(codexDeduped.messages[0]!.content, renderSystemSegments(codexDeduped.systemSegments));
    assert.doesNotMatch(codexDeduped.messages[0]!.content, /prefer immutable snapshots/);

    // Claude natively reads CLAUDE.md (which symlinks to AGENTS.md!) -> also deduped via realpath equivalence
    const claudeDeduped = applyCliWorkspaceInstructionDedupe({
      runtimeKind: 'claude',
      executionProfile: nativeProfile,
      prepared: p1,
      messages: p1.messages,
      systemSegments: p1.systemSegments,
    });
    assert.equal(
      claudeDeduped.systemSegments!.context.some((b) => b.source === 'workspace_instructions'),
      false,
    );

    // Fallback to direct-API `pi` OR disabled native workspace preserves full workspace instructions!
    const piPreserved = applyCliWorkspaceInstructionDedupe({
      runtimeKind: 'pi',
      executionProfile: nativeProfile,
      prepared: p1,
      messages: p1.messages,
      systemSegments: p1.systemSegments,
    });
    assert.match(piPreserved.messages[0]!.content, /prefer immutable snapshots/);

    const codexNonNative = applyCliWorkspaceInstructionDedupe({
      runtimeKind: 'codex',
      executionProfile: nonNativeProfile,
      prepared: p1,
      messages: p1.messages,
      systemSegments: p1.systemSegments,
    });
    assert.match(codexNonNative.messages[0]!.content, /prefer immutable snapshots/);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression #2: parallel dual-BOT group chat keeps own prior reply without fake NO_REPLY and preserves byte-identical history prefix across rounds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-parallel-group-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const capturedByBot = new Map<string, PreparedRun[]>();

  let alphaId = '';
  let betaId = '';
  let releaseAlphaR1!: () => void;
  const alphaR1Gate = new Promise<void>((resolve) => {
    releaseAlphaR1 = resolve;
  });
  let betaR1Done = false;

  const models: Models = {
    handlers: {},
    async execute(execution) {
      const botId = execution.run.request.executor.id;
      const list = capturedByBot.get(botId) ?? [];
      list.push(execution.prepared);
      capturedByBot.set(botId, list);

      if (botId === alphaId && list.length === 1) {
        // Ensure Beta settles first (seq=2) before Alpha finishes (seq=3).
        if (!betaR1Done) await alphaR1Gate;
        execution.delta('ALPHA_R1_ACTUAL_ANSWER');
        return { text: 'ALPHA_R1_ACTUAL_ANSWER' };
      }
      if (botId === betaId && list.length === 1) {
        execution.delta('BETA_R1_FIRST_SETTLED');
        betaR1Done = true;
        releaseAlphaR1();
        return { text: 'BETA_R1_FIRST_SETTLED' };
      }
      const reply = `${botId === alphaId ? 'ALPHA' : 'BETA'}_R${list.length}_ANSWER`;
      execution.delta(reply);
      return { text: reply };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const alpha = (await domains.handlers['bots.save']!({
      name: 'Alpha',
      role: 'Architect',
      workspacePath: wsDir,
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
    })) as { id: string };
    const beta = (await domains.handlers['bots.save']!({
      name: 'Beta',
      role: 'Reviewer',
      workspacePath: wsDir,
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
    })) as { id: string };
    alphaId = alpha.id;
    betaId = beta.id;

    const group = (await domains.handlers['groupChats.save']!({
      name: 'Parallel Room',
      memberBotIds: [alpha.id, beta.id],
      leadBotId: alpha.id,
      defaultResponder: 'lead',
    })) as { id: string };

    // Round 1: Parallel @Alpha @Beta (Beta settles first -> seq=2, Alpha settles second -> seq=3).
    const r1 = (await domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      requestId: 'cr-par-1',
      text: '@Alpha @Beta review architecture',
    })) as { groupSessionId: string; runIds: string[] };
    assert.equal(r1.runIds.length, 2);
    await Promise.all(r1.runIds.map((rid) => runtime.runs.wait(rid)));

    // Round 2: Follow-up to @Alpha.
    const r2 = (await domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'cr-par-2',
      text: '@Alpha elaborate on step 1',
    })) as { runIds: string[] };
    await Promise.all(r2.runIds.map((rid) => runtime.runs.wait(rid)));

    // Round 3: Another follow-up to @Alpha.
    const r3 = (await domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'cr-par-3',
      text: '@Alpha finalize checklist',
    })) as { runIds: string[] };
    await Promise.all(r3.runIds.map((rid) => runtime.runs.wait(rid)));

    const alphaRuns = capturedByBot.get(alpha.id) ?? [];
    assert.equal(alphaRuns.length, 3);
    const run2 = alphaRuns[1]!;
    const run3 = alphaRuns[2]!;

    // Round 2 MUST contain Alpha's actual Round 1 reply, NEVER a fake NO_REPLY.
    assert.equal(run2.messages.length, 4);
    assert.equal(run2.messages[2]!.role, 'assistant');
    assert.equal(run2.messages[2]!.content, 'ALPHA_R1_ACTUAL_ANSWER');
    assert.ok(!run2.messages.some((m) => m.role === 'assistant' && m.content === 'NO_REPLY'));
    // Beta's hidden sibling reply from Round 1 arrives cleanly in Round 2's trailing user delta.
    assert.match(run2.messages[3]!.content, /BETA_R1_FIRST_SETTLED/);

    // Round 3 MUST keep Round 2's prefix (system + Turn 1 user + Turn 1 assistant) 100% byte-identical!
    assert.equal(run3.messages.length, 6);
    assert.deepEqual(run3.messages.slice(0, 3), run2.messages.slice(0, 3));
    assert.match(run3.messages[3]!.content, /BETA_R1_FIRST_SETTLED/);
    assert.equal(run3.messages[4]!.content, 'ALPHA_R2_ANSWER');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression #4 & suggested #4: unbinding or switching workspacePath never leaks stale AGENTS.md and deletion cleans workspace_doc_snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-ws-rebind-'));
  const dataDir = join(dir, 'data');
  const wsA = join(dir, 'repo-a');
  const wsB = join(dir, 'repo-b');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  writeFileSync(join(wsA, 'AGENTS.md'), 'CONFIDENTIAL_REPO_A_RULES', 'utf8');
  writeFileSync(join(wsB, 'AGENTS.md'), 'ACTIVE_REPO_B_RULES', 'utf8');

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const preparedRuns: PreparedRun[] = [];
  const models: Models = {
    handlers: {},
    async execute(execution) {
      preparedRuns.push(execution.prepared);
      execution.delta('ok');
      return { text: 'ok' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = (await domains.handlers['bots.save']!({
      name: 'ScopedBot',
      role: 'Engineer',
      workspacePath: wsA,
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
    })) as { id: string; version: number };

    // Turn 1: Bound to Repo A -> freezes Repo A AGENTS.md.
    const t1 = (await domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'ws-rebind-1',
      text: 'Turn 1 in Repo A',
    })) as { sessionId: string; runId: string };
    await runtime.runs.wait(t1.runId);
    assert.match(preparedRuns[0]!.messages[0]!.content, /CONFIDENTIAL_REPO_A_RULES/);
    assert.ok(store.list(WORKSPACE_DOC_SNAPSHOTS_TABLE).length >= 1);

    // Unbind workspacePath completely -> Turn 2 MUST NOT leak Repo A rules!
    const unbound = (await domains.handlers['bots.save']!({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'ScopedBot',
      role: 'Engineer',
      workspacePath: '',
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
    })) as { version: number };
    const t2 = (await domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'ws-rebind-2',
      text: 'Turn 2 without workspace',
    })) as { runId: string };
    await runtime.runs.wait(t2.runId);
    assert.doesNotMatch(preparedRuns[1]!.messages[0]!.content, /CONFIDENTIAL_REPO_A_RULES/);
    assert.doesNotMatch(preparedRuns[1]!.messages[preparedRuns[1]!.messages.length - 1]!.content, /was removed/);

    // Rebind to Repo B -> Turn 3 freezes Repo B rules cleanly without Repo A leakage or false deletion delta.
    await domains.handlers['bots.save']!({
      id: bot.id,
      expectedVersion: unbound.version,
      name: 'ScopedBot',
      role: 'Engineer',
      workspacePath: wsB,
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
    });
    const t3 = (await domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: t1.sessionId,
      requestId: 'ws-rebind-3',
      text: 'Turn 3 in Repo B',
    })) as { runId: string };
    await runtime.runs.wait(t3.runId);
    assert.match(preparedRuns[2]!.messages[0]!.content, /ACTIVE_REPO_B_RULES/);
    assert.doesNotMatch(preparedRuns[2]!.messages[0]!.content, /CONFIDENTIAL_REPO_A_RULES/);
    assert.doesNotMatch(preparedRuns[2]!.messages[preparedRuns[2]!.messages.length - 1]!.content, /was removed/);

    // Deleting session cleans up all workspace_doc_snapshots rows for that session.
    const sessRow = store.get('bot_sessions', t1.sessionId);
    await domains.handlers['conversations.delete']!({
      botId: bot.id,
      sessionId: t1.sessionId,
      expectedVersion: typeof sessRow?.version === 'number' ? sessRow.version : 1,
      confirmed: true,
    });
    assert.equal(store.list(WORKSPACE_DOC_SNAPSHOTS_TABLE).length, 0);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
