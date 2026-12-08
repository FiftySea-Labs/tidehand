import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readCssBundle } from './helpers/read-css';
import { computeMarkdownTableLayout } from '../apps/mobile/src/features/bots/tableLayout';
import { evaluateFlowCheck, parseFlowCheck, renderFlowTemplate } from '../packages/remote-protocol/src/flow-graph';
import { createRuntime } from '../src/main/runtime/runs';
import { createDomains } from '../src/main/domains';
import { validateFlowDefinition } from '../src/main/domains/flows';
import type { DomainSecrets } from '../src/main/domains/mcp';
import { buildMacosSeatbeltProfile, canUseMacosSandbox } from '../src/main/domains/process-sandbox';
import { createRemoteAclStore } from '../src/main/remote/acl';
import { openWorkspace } from '../src/main/storage/sqlite';
import { computeEntityAvatarStates } from '../src/renderer/shared/avatar/live-state';
import { HostError, type Data, type Execution, type Item, type PreparedRun, type Run } from '../src/shared/host';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => {
      map.set(k, v);
    },
    delete: (k) => {
      map.delete(k);
    },
  };
}

function makeFakeExecution(
  run: Run,
  prepared: PreparedRun,
  askImpl: (kind: 'approval' | 'input', details: Data) => Promise<{ decision: 'allow' | 'deny'; answer?: string }>,
): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared,
    signal: controller.signal,
    delta: () => {},
    phase: () => {},
    recordStep: () => {},
    recordUiBlock: () => {},
    callTool: async () => ({}),
    ask: askImpl,
  };
}

// ---------------------------------------------------------------------------
// Issue #8: Cross-BOT delegation on `object_call` and `schedule` runs
// ---------------------------------------------------------------------------
test('Issue #8: delegated object_call and scheduled BOT runs expose list_bots, get_bot, and delegate_to_bot while preserving cycle/depth/heartbeat guards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-issue8-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dir });

  try {
    const lead = domains.handlers['bots.save']!({
      name: 'Lead Bot',
      role: 'Coordinator',
      permissionPolicy: 'trusted',
    }) as Item;
    const manager = domains.handlers['bots.save']!({
      name: 'Team Manager',
      role: 'Delegates to specialists',
      permissionPolicy: 'trusted',
    }) as Item;
    const worker = domains.handlers['bots.save']!({
      name: 'Specialist Worker',
      role: 'Executes work',
      permissionPolicy: 'trusted',
    }) as Item;

    // 1. Start L1 run (bot_message) and verify L2 object_call run exposes discovery + delegate_to_bot.
    const l1Sent = domains.handlers['conversations.send']!({
      botId: lead.id,
      requestId: 'req-l1',
      text: 'Coordinate team',
    }) as { runId: string };
    const l1Run = runtime.runs.get(l1Sent.runId)!;
    const l2SessionId = (
      domains.handlers['conversations.send']!({
        botId: manager.id,
        requestId: 'req-init-manager-session',
        text: 'init',
      }) as { sessionId: string }
    ).sessionId;
    const l2Run = runtime.runs.start({
      requestId: 'req-l2-object-call',
      trigger: 'object_call',
      executor: { kind: 'bot', id: manager.id },
      target: { sessionId: l2SessionId },
      input: { text: 'Delegate to specialist' },
      parentRunId: l1Run.id,
      origin: { callId: 'call-1', caller: { kind: 'bot', id: lead.id } },
    });
    const l2Prepared = await domains.prepare(l2Run);
    const l2Exec = makeFakeExecution(l2Run, l2Prepared, async () => ({ decision: 'allow' }));

    const searchRes = (await domains.callTool(l2Exec, 'att-l2', 'tc-search', 'tool_search', {
      query: 'delegate_to_bot',
    })) as { tools?: Array<{ name: string }> };
    const hitNames = (searchRes.tools ?? []).map((t) => t.name);
    assert.ok(hitNames.includes('delegate_to_bot'), `Expected delegate_to_bot on object_call, got: ${hitNames}`);

    const listBotsRes = (await domains.callTool(l2Exec, 'att-l2', 'tc-list', 'tool_call', {
      name: 'list_bots',
      arguments: {},
    })) as { bots?: Array<{ id: string }> };
    assert.ok((listBotsRes.bots ?? []).some((b) => b.id === worker.id));

    // Cycle protection: L2 calling back to L1 must throw OBJECT_CALL_CYCLE.
    await assert.rejects(
      domains.callTool(l2Exec, 'att-l2', 'tc-cycle', 'tool_call', {
        name: 'delegate_to_bot',
        arguments: { botId: lead.id, request: 'Loop back' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'OBJECT_CALL_CYCLE',
    );

    // 2. Scheduled BOT run also exposes delegate_to_bot & list_bots.
    const schedRun = runtime.runs.start({
      requestId: 'req-sched',
      trigger: 'schedule',
      executor: { kind: 'bot', id: manager.id },
      target: { sessionId: l2SessionId },
      input: { text: 'Run daily check' },
    });
    const schedPrepared = await domains.prepare(schedRun);
    const schedExec = makeFakeExecution(schedRun, schedPrepared, async () => ({ decision: 'deny' }));
    const schedSearch = (await domains.callTool(schedExec, 'att-sched', 'tc-sched-search', 'tool_search', {
      query: 'delegate_to_bot',
    })) as { tools?: Array<{ name: string }> };
    assert.ok((schedSearch.tools ?? []).some((t) => t.name === 'delegate_to_bot'));

    // 3. Read-only proactive heartbeat MUST NOT expose delegate_to_bot.
    const hbRun = runtime.runs.start({
      requestId: 'req-hb',
      trigger: 'proactive',
      executor: { kind: 'bot', id: manager.id },
      target: { sessionId: l2SessionId },
      input: { text: 'Heartbeat check' },
      origin: { readOnlyOnly: true },
    });
    const hbPrepared = await domains.prepare(hbRun);
    const hbExec = makeFakeExecution(hbRun, hbPrepared, async () => ({ decision: 'deny' }));
    const hbSearch = (await domains.callTool(hbExec, 'att-hb', 'tc-hb-search', 'tool_search', {
      query: 'delegate_to_bot',
    })) as { tools?: Array<{ name: string }> };
    assert.equal(
      (hbSearch.tools ?? []).some((t) => t.name === 'delegate_to_bot'),
      false,
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #9: Flow conditional routing validation & expression engine
// ---------------------------------------------------------------------------
test('Issue #9: parseFlowCheck supports input.*, ===, !==, &&, ||, CJK values, and strict Flow validation rejects invalid condition/branch bindings', () => {
  // 1. Deterministic check parser & evaluator
  const c1 = parseFlowCheck('input.target === "采采复盘员"');
  assert.ok(c1, 'Expected input.target === "采采复盘员" to parse deterministically');
  assert.equal(evaluateFlowCheck(c1, { target: '采采复盘员' }), true);
  assert.equal(evaluateFlowCheck(c1, { target: '采采新闻官' }), false);

  const c2 = parseFlowCheck('(input.target === "采采新闻官") || (input.target === "采采分析员")');
  assert.ok(c2);
  assert.equal(evaluateFlowCheck(c2, { target: '采采分析员' }), true);
  assert.equal(evaluateFlowCheck(c2, { target: '阿斗' }), false);

  const c3 = parseFlowCheck('score >= 80 && input.status !== "blocked"');
  assert.ok(c3);
  assert.equal(evaluateFlowCheck(c3, { score: 90, status: 'ok' }), true);
  assert.equal(evaluateFlowCheck(c3, { score: 90, status: 'blocked' }), false);

  // Template interpolation supports both {{request}} and {{input.request}}.
  const rendered = renderFlowTemplate(
    'Target={{input.target}}; Body={{request}}',
    {
      target: '采采复盘员',
      request: '自测内容',
    },
    { strict: true },
  );
  assert.deepEqual(rendered.missing, []);
  assert.equal(rendered.text, 'Target=采采复盘员; Body=自测内容');

  // 2. Strict validation rejects conditionExpr on kind="instruction".
  assert.throws(
    () =>
      validateFlowDefinition(
        {
          name: 'Broken Router',
          goal: 'Route by target',
          steps: [
            {
              id: 's1',
              kind: 'instruction',
              instruction: 'Do news',
              conditionExpr: 'input.target === "采采新闻官"',
            },
          ],
          output: 'Result',
        },
        { strictKeys: true },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
  );

  // 3. Strict validation rejects branch="no" edge starting from kind="instruction".
  assert.throws(
    () =>
      validateFlowDefinition(
        {
          name: 'Broken Edge Router',
          goal: 'Route by target',
          steps: [
            { id: 's1', kind: 'instruction', instruction: 'Do news' },
            { id: 's2', kind: 'instruction', instruction: 'Do analyst' },
          ],
          edges: [{ from: 's1', to: 's2', branch: 'no' }],
          output: 'Result',
        },
        { strictKeys: true },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
  );

  // 4. Non-strict UI save cleanly strips stale branch tags from non-branching nodes.
  const uiSaved = validateFlowDefinition(
    {
      name: 'Converted Node Flow',
      goal: 'UI changed condition to instruction',
      steps: [
        { id: 's1', kind: 'instruction', instruction: 'Step 1' },
        { id: 's2', kind: 'instruction', instruction: 'Step 2' },
      ],
      edges: [{ from: 's1', to: 's2', branch: 'no' }],
      output: 'Result',
    },
    { strictKeys: false },
  );
  assert.equal(uiSaved.edges?.[0]?.branch, undefined);
});

// ---------------------------------------------------------------------------
// Issue #10 & #6166: Attachments read-only allowlist + High-Trust local read + Approval-gated external writes
// ---------------------------------------------------------------------------
test('Issue #10 & #6166: uploaded attachments are readable/copyable in all modes, high-trust allows local reads, and external writes prompt for confirmation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-issue10-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'th-ext-dir-'));
  const externalReadFile = join(externalDir, 'notes.md');
  const externalWriteFile = join(externalDir, 'edited.md');
  writeFileSync(externalReadFile, 'LOCAL_EXTERNAL_CONTENT', 'utf8');

  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dir, aclStore });

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'Bot A',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    }) as Item & { workspacePath?: string };
    const botB = domains.handlers['bots.save']!({
      name: 'Bot B',
      role: 'Other Assistant',
      permissionPolicy: 'workspace_auto',
    }) as Item;

    // Stage text + binary (.zip) attachments for Bot A and a separate attachment for Bot B.
    const attText = domains.handlers['attachments.stageFromData']!({
      botId: botA.id,
      name: 'guide.md',
      base64: Buffer.from('ATTACHED_GUIDE_TEXT').toString('base64'),
      mimeType: 'text/markdown',
    }) as Item;
    const attZip = domains.handlers['attachments.stageFromData']!({
      botId: botA.id,
      name: 'skill.zip',
      base64: Buffer.from('PK\x03\x04ZIP_PAYLOAD').toString('base64'),
      mimeType: 'application/zip',
    }) as Item;
    const attOther = domains.handlers['attachments.stageFromData']!({
      botId: botB.id,
      name: 'other.txt',
      base64: Buffer.from('BOT_B_PRIVATE').toString('base64'),
      mimeType: 'text/plain',
    }) as Item;

    const attTextPath = join(dir, 'attachments', attText.id);
    const attZipPath = join(dir, 'attachments', attZip.id);
    const attOtherPath = join(dir, 'attachments', attOther.id);

    const sent1 = domains.handlers['conversations.send']!({
      botId: botA.id,
      requestId: 'req-att-1',
      text: 'Inspect uploaded attachments',
      attachmentIds: [attText.id, attZip.id],
    }) as { runId: string };
    const run1 = runtime.runs.get(sent1.runId)!;
    const prep1 = await domains.prepare(run1);
    const exec1 = makeFakeExecution(run1, prep1, async () => ({ decision: 'allow' }));

    // 1. Under workspace_auto: Bot A can read its own uploaded text attachment via read_file.
    const readOwn = (await domains.callTool(exec1, 'att-1', 'tc-read-own', 'read_file', { path: attTextPath })) as {
      text: string;
    };
    assert.equal(readOwn.text, 'ATTACHED_GUIDE_TEXT');

    // Reading another BOT's attachment MUST fail with TOOL_PERMISSION_REQUIRED.
    await assert.rejects(
      domains.callTool(exec1, 'att-1', 'tc-read-other', 'read_file', { path: attOtherPath }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // Reading arbitrary external file under workspace_auto MUST still fail with TOOL_PERMISSION_REQUIRED.
    await assert.rejects(
      domains.callTool(exec1, 'att-1', 'tc-read-ext-wa', 'read_file', { path: externalReadFile }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // 2. macOS Seatbelt sandbox allows `cp` of Bot A's own zip attachment into Bot A's workspace,
    // while strictly blocking `ls` of attachments dir and reading Bot B's attachment!
    if (canUseMacosSandbox() && botA.workspacePath) {
      const profile = buildMacosSeatbeltProfile({
        workspacePath: botA.workspacePath,
        extraReadFilePaths: [attZipPath],
        dataRoot: dir,
        allowNetwork: false,
      });
      execFileSync(
        '/usr/bin/sandbox-exec',
        ['-p', profile, '/bin/sh', '-c', `cp ${JSON.stringify(attZipPath)} ./copied-skill.zip`],
        { cwd: botA.workspacePath, stdio: 'pipe' },
      );
      assert.equal(readFileSync(join(botA.workspacePath, 'copied-skill.zip'), 'latin1'), 'PK\x03\x04ZIP_PAYLOAD');

      // Sibling attachment & directory listing stay strictly denied!
      assert.throws(() => {
        execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', `cat ${JSON.stringify(attOtherPath)}`], {
          cwd: botA.workspacePath,
          stdio: 'pipe',
        });
      });
      assert.throws(() => {
        execFileSync(
          '/usr/bin/sandbox-exec',
          ['-p', profile, '/bin/sh', '-c', `ls ${JSON.stringify(join(dir, 'attachments'))}`],
          { cwd: botA.workspacePath, stdio: 'pipe' },
        );
      });
    }

    // 3. Upgrade Bot A to `trusted` (high-trust mode): arbitrary local file read works directly,
    // while sensitive paths and dataRoot internals remain SENSITIVE_PATH_BLOCKED.
    const updatedBotA = domains.handlers['bots.save']!({
      id: botA.id,
      expectedVersion: botA.version,
      name: 'Bot A',
      role: 'Assistant',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item;
    const sent2 = domains.handlers['conversations.send']!({
      botId: updatedBotA.id,
      requestId: 'req-att-2',
      text: 'Read external file and edit external file',
    }) as { runId: string };
    const run2 = runtime.runs.get(sent2.runId)!;
    const prep2 = await domains.prepare(run2);
    const approvals: Data[] = [];
    let nextDecision: 'allow' | 'deny' = 'deny';
    const exec2 = makeFakeExecution(run2, prep2, async (_kind, details) => {
      approvals.push(details);
      return { decision: nextDecision };
    });

    const readExt = (await domains.callTool(exec2, 'att-2', 'tc-read-ext-tr', 'read_file', {
      path: externalReadFile,
    })) as { text: string };
    assert.equal(readExt.text, 'LOCAL_EXTERNAL_CONTENT');

    // Host SQLite DB inside dataRoot MUST stay blocked even in trusted mode.
    await assert.rejects(
      domains.callTool(exec2, 'att-2', 'tc-read-db', 'read_file', { path: join(dir, 'state.sqlite') }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 4. Editing non-workspace absolute path auto-allows under owner trusted mode (while dataRoot & relative traversal stay blocked).
    const writeExtTrusted = (await domains.callTool(exec2, 'att-2', 'tc-write-ext-ok', 'write_file', {
      path: externalWriteFile,
      content: 'EXTERNAL_APPROVED_CONTENT',
    })) as { ok: boolean; external?: boolean };
    assert.equal(writeExtTrusted.ok, true);
    assert.equal(writeExtTrusted.external, true);
    assert.equal(approvals.length, 0);
    assert.equal(readFileSync(externalWriteFile, 'utf8'), 'EXTERNAL_APPROVED_CONTENT');

    // Relative path traversal outside workspace MUST still hard-fail with RESOURCE_OUT_OF_SCOPE.
    await assert.rejects(
      domains.callTool(exec2, 'att-2', 'tc-write-rel-escape', 'write_file', {
        path: '../../escaped.txt',
        content: 'nope',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_OUT_OF_SCOPE',
    );

    // 5. Under workspace_auto, writing an external absolute path still prompts for approval!
    domains.handlers['bots.save']!({
      id: botA.id,
      expectedVersion: updatedBotA.version,
      name: 'Bot A',
      role: 'Assistant',
      workspacePath: botA.workspacePath,
      permissionPolicy: 'workspace_auto',
    });
    const externalWriteFile2 = join(externalDir, 'created-auto.txt');
    nextDecision = 'deny';
    await assert.rejects(
      domains.callTool(exec2, 'att-2', 'tc-write-ext-auto-deny', 'write_file', {
        path: externalWriteFile2,
        content: 'should not write',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.externalFile, true);
    assert.equal(approvals[0]!.sessionScopeKey, undefined);
    assert.equal(existsSync(externalWriteFile2), false);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #14: Permanent Flow deletion (`flows.delete`)
// ---------------------------------------------------------------------------
test('Issue #14: flows.delete permanently removes flow, version history, attached schedules, and sidebar pins, and rejects FLOW_BUSY', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-issue14-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dir });

  try {
    const flow = domains.handlers['flows.save']!({
      definition: {
        name: 'Disposable Flow',
        goal: 'Test permanent delete',
        steps: [{ id: 's1', instruction: 'Run once' }],
        output: 'Done',
      },
    }) as Item & { version: number };

    // Attach a schedule & sidebar pin referencing this flow.
    store.put('schedules', {
      id: 'sched-flow-1',
      owner: { kind: 'flow', id: flow.id },
      mode: 'flow',
      targetId: flow.id,
      name: 'Hourly',
      enabled: true,
    });
    store.put('sidebar_prefs', {
      id: 'default',
      pins: [{ kind: 'flow', id: flow.id }],
      itemOrder: [{ kind: 'flow', id: flow.id }],
      version: 1,
    });

    // While a run is active, flows.delete must fail with FLOW_BUSY.
    const activeRun = runtime.runs.start({
      requestId: 'req-flow-busy',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    assert.throws(
      () => domains.handlers['flows.delete']!({ id: flow.id, expectedVersion: flow.version }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_BUSY',
    );

    // Cancel the active run, then delete permanently.
    runtime.runs.cancel(activeRun.id);
    const deleted = domains.handlers['flows.delete']!({ id: flow.id, expectedVersion: flow.version }) as {
      deleted: boolean;
      id: string;
    };
    assert.deepEqual(deleted, { deleted: true, id: flow.id });
    assert.equal(store.get('flows', flow.id), undefined);
    assert.equal(store.get('schedules', 'sched-flow-1'), undefined);
    const prefs = store.get<Item & { pins?: unknown[]; itemOrder?: unknown[] }>('sidebar_prefs', 'default');
    assert.deepEqual(prefs?.pins, []);
    assert.deepEqual(prefs?.itemOrder, []);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #15: Avatar green "done" dot respects seenAtByKey & ignores internal object_call completions
// ---------------------------------------------------------------------------
test('Issue #15: avatar done badge clears permanently once viewed and ignores completed internal object_call runs', () => {
  const now = Date.now();
  const makeRun = (id: string, botId: string, trigger: Run['request']['trigger'], endedAt: number): Run => ({
    id,
    version: 1,
    status: 'succeeded',
    lastSeq: 1,
    text: 'Done',
    request: {
      requestId: `req-${id}`,
      trigger,
      executor: { kind: 'bot', id: botId },
      target: { sessionId: 'sess-1' },
      input: {},
    },
    createdAt: endedAt - 1000,
    updatedAt: endedAt,
    endedAt,
  });

  const bots = [
    { id: 'bot-a', unreadCount: 0 },
    { id: 'bot-b', unreadCount: 0 },
  ];

  // 1. Before viewing bot-a: succeeded user-facing run shows `done`.
  const run1 = makeRun('r1', 'bot-a', 'bot_message', now - 15_000);
  const beforeSeen = computeEntityAvatarStates({
    runs: [run1],
    waitingKeys: new Set(),
    bots,
    flows: [],
    selectedKey: 'bot:bot-b',
    seenAtByKey: new Map(),
  });
  assert.equal(beforeSeen.get('bot:bot-a'), 'done');

  // 2. After viewing bot-a and switching away to bot-b: watermark >= endedAt keeps bot-a `idle` (never reappears!).
  const afterSeen = computeEntityAvatarStates({
    runs: [run1],
    waitingKeys: new Set(),
    bots,
    flows: [],
    selectedKey: 'bot:bot-b',
    seenAtByKey: new Map([['bot:bot-a', now - 10_000]]),
  });
  assert.equal(afterSeen.get('bot:bot-a'), 'idle');

  // 3. When a genuinely NEW run finishes after seenAt, `done` lights up again.
  const run2 = makeRun('r2', 'bot-a', 'bot_message', now - 2_000);
  const newCompletion = computeEntityAvatarStates({
    runs: [run1, run2],
    waitingKeys: new Set(),
    bots,
    flows: [],
    selectedKey: 'bot:bot-b',
    seenAtByKey: new Map([['bot:bot-a', now - 10_000]]),
  });
  assert.equal(newCompletion.get('bot:bot-a'), 'done');

  // 4. Internal `object_call` delegation completion on bot-b must NOT trigger a phantom green `done` dot.
  const internalCallRun = makeRun('r3', 'bot-b', 'object_call', now - 1_000);
  const internalOnly = computeEntityAvatarStates({
    runs: [internalCallRun],
    waitingKeys: new Set(),
    bots,
    flows: [],
    selectedKey: 'bot:bot-a',
    seenAtByKey: new Map(),
  });
  assert.equal(internalOnly.get('bot:bot-b'), 'idle');
});

// ---------------------------------------------------------------------------
// Issue #16: Mobile Markdown table column width layout (narrow fill + wide align/scroll)
// ---------------------------------------------------------------------------
test('Issue #16: computeMarkdownTableLayout expands narrow tables to 100% container width and aligns wide tables cleanly', () => {
  // Narrow 2-column table (Screenshot 2: BOT / botId) fills 100% of 358px container.
  const narrow = computeMarkdownTableLayout(
    ['BOT', 'botId'],
    [
      ['采采大总管', '`4a710fa6`'],
      ['采采新闻官', '`9675dca9`'],
    ],
    358,
  );
  assert.equal(narrow.overflows, false);
  assert.equal(narrow.totalWidth, 358);
  assert.equal(narrow.columnWidths.length, 2);
  assert.equal(narrow.columnWidths[0]! + narrow.columnWidths[1]!, 358);

  // Wide 4-column table (Screenshot 1: #, 项, 状态, 错误原文 / 备注) keeps `#` compact and overflows cleanly.
  const wide = computeMarkdownTableLayout(
    ['#', '项', '状态', '错误原文 / 备注'],
    [
      ['1', 'Notion MCP 连接', '可用', '无错误，正常返回并支持读取归档规则页'],
      ['2', '策略库 `0476b302...b07e`', '可用', '读取正常'],
      ['5', 'Investment Dashboard', '不可用 - shell 未开启', '本实例没有 shell 环境'],
    ],
    358,
  );
  assert.equal(wide.overflows, true);
  assert.ok(wide.totalWidth > 358);
  assert.ok(wide.columnWidths[0]! <= 56, `Expected compact '#' column <= 56px, got ${wide.columnWidths[0]}`);
  assert.equal(
    wide.columnWidths.reduce((a, b) => a + b, 0),
    wide.totalWidth,
  );
});

// ---------------------------------------------------------------------------
// Issue #17: Composer Stop button Solid 2.0 click binding + isolated stopAction + runtime cancel
// ---------------------------------------------------------------------------
test('Issue #17: BotComposer binds stop click unconditionally and BotPage/SecondarySessionPane isolate stopAction', () => {
  const composerSrc = readFileSync(join(process.cwd(), 'src/renderer/features/bots/BotComposer.tsx'), 'utf8');
  assert.ok(
    !composerSrc.includes('onClick={primaryMode()'),
    'Native DOM <button onClick={...}> must not use a conditional expression evaluated only at mount in Solid 2.0',
  );
  assert.ok(
    composerSrc.includes("if (primaryMode() === 'stop')") && composerSrc.includes('props.onStop()'),
    'BotComposer primary button must unconditionally dispatch props.onStop() when in stop mode',
  );
  assert.ok(
    composerSrc.includes("props.activeRun?.status === 'cancelling'"),
    'BotComposer stop mode disabled state should reflect cancelling status rather than send pending state',
  );

  for (const rel of ['src/renderer/features/bots/BotPage.tsx', 'src/renderer/features/bots/SecondarySessionPane.tsx']) {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.ok(src.includes('const stopAction = createHostAction()'), `${rel} should isolate stopAction`);
    assert.ok(
      src.includes("stopAction.execute(() => invoke('runs.cancel'"),
      `${rel} should invoke runs.cancel via stopAction`,
    );
  }
});

test('Issue #17: runs.cancel aborts active parent run and cascade-cancels non-detached child runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-issue17-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);

  const started = new Map<string, { aborted: boolean; resolveStarted: () => void }>();
  const startedPromises = new Map<string, Promise<void>>();
  const ensureTracker = (runId: string) => {
    let entry = started.get(runId);
    if (!entry) {
      let resolveStarted!: () => void;
      const p = new Promise<void>((r) => {
        resolveStarted = r;
      });
      entry = { aborted: false, resolveStarted };
      started.set(runId, entry);
      startedPromises.set(runId, p);
    }
    return entry;
  };

  try {
    runtime.configure(
      {
        handlers: {},
        prepare: async () => ({
          kind: 'model',
          model: 'mock',
          system: '',
          prompt: '',
          tools: [],
          leases: [],
        }),
        settle: () => {},
        scheduleContext: () => ({}),
      } as never,
      {
        execute: async (execution: Execution) => {
          const tracker = ensureTracker(execution.run.id);
          tracker.resolveStarted();
          await new Promise<void>((resolve) => {
            if (execution.signal.aborted) {
              tracker.aborted = true;
              resolve();
              return;
            }
            execution.signal.addEventListener(
              'abort',
              () => {
                tracker.aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          throw new HostError('EXECUTION_CANCELLED');
        },
      } as never,
    );
    runtime.resume();

    const parent = runtime.runs.start({
      requestId: 'req-issue17-parent',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-parent' },
      target: { sessionId: 'sess-parent' },
      input: { text: 'run long task' },
    });
    const child = runtime.runs.start({
      requestId: 'req-issue17-child',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-child' },
      target: { sessionId: 'sess-child' },
      input: { text: 'child task' },
      parentRunId: parent.id,
    });

    ensureTracker(parent.id);
    ensureTracker(child.id);
    await Promise.all([startedPromises.get(parent.id)!, startedPromises.get(child.id)!]);

    const cancelling = runtime.handlers['runs.cancel']!({ runId: parent.id }) as Run;
    assert.ok(cancelling.status === 'cancelling' || cancelling.status === 'cancelled');

    const [finalParent, finalChild] = await Promise.all([runtime.runs.wait(parent.id), runtime.runs.wait(child.id)]);
    assert.equal(finalParent.status, 'cancelled');
    assert.equal(finalChild.status, 'cancelled');
    assert.equal(started.get(parent.id)?.aborted, true);
    assert.equal(started.get(child.id)?.aborted, true);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #18: Sticky inspector tabs must not flex-shrink to 0px under tall tab content (MemoryPanel)
// ---------------------------------------------------------------------------
test('Issue #18: horizontal-scroll tab bars inside flex columns declare flex: none to prevent 0px collapse', () => {
  const workspaceCss = readFileSync(join(process.cwd(), 'src/renderer/app/workspace/workspace.css'), 'utf8');
  const inspectorTabsBlock = workspaceCss.match(/\.inspector-tabs\s*\{[^}]+\}/)?.[0] ?? '';
  assert.ok(inspectorTabsBlock.includes('flex: none'), '.inspector-tabs must declare flex: none');
  assert.ok(inspectorTabsBlock.includes('overflow-y: hidden'), '.inspector-tabs should set overflow-y: hidden');

  const botsCss = readCssBundle(join(process.cwd(), 'src/renderer/features/bots/bots.css'));
  for (const selector of ['.session-filter-tabs', '.palette-tabs']) {
    const escaped = selector.replace('.', '\\.');
    const block = botsCss.match(new RegExp(`${escaped}\\s*\\{[^}]+\\}`))?.[0] ?? '';
    assert.ok(block.includes('flex: none'), `${selector} must declare flex: none`);
  }
});

// ---------------------------------------------------------------------------
// Issue #19 & #20: Flow Run split button (Scheme A) + ScheduleDetail top-row Pause/Delete
// ---------------------------------------------------------------------------
test('Issue #19 & #20: FlowPage merges sliders button into Run split button and ScheduleDetail places Pause/Delete in PageHead', () => {
  const flowPageSrc = readFileSync(join(process.cwd(), 'src/renderer/features/flows/FlowPage.tsx'), 'utf8');
  assert.ok(!flowPageSrc.includes('icon="sliders"'), 'Standalone sliders button next to Run flow must be removed');
  assert.ok(flowPageSrc.includes('class="flow-run-split"'), 'Zero-input active Flow must render split Run button');
  assert.ok(
    flowPageSrc.includes('initialShowOverride={startWithModelOverride()}'),
    'Split menu must pre-expand model override picker',
  );

  const schedSrc = readFileSync(join(process.cwd(), 'src/renderer/features/operations/DesktopSchedules.tsx'), 'utf8');
  const detailStart = schedSrc.indexOf('function ScheduleDetail');
  const detailSrc = schedSrc.slice(detailStart);
  const headStart = detailSrc.indexOf('<PageHead');
  const kvStart = detailSrc.indexOf('<KeyValues');
  const pageHeadBlock = detailSrc.slice(headStart, kvStart);
  assert.ok(pageHeadBlock.includes('schedules.setEnabled'), 'ScheduleDetail PageHead must include Pause/Resume action');
  assert.ok(pageHeadBlock.includes('schedules.delete'), 'ScheduleDetail PageHead must include Delete action');
  assert.ok(
    !detailSrc.includes('<div class="live-actions">'),
    'ScheduleDetail must not render redundant bottom action bar',
  );
});

// ---------------------------------------------------------------------------
// Issue #21: Library gallery mode lightweight previews (thumbnail mode + text excerpt extraction)
// ---------------------------------------------------------------------------
test('Issue #21: library.preview thumbnail mode returns bounded excerpts and LibraryGridCard renders rich previews', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-issue21-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, { root: dir });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Library Preview Bot',
      role: 'Holds sample docs',
    }) as Item;
    const ensured = domains.handlers['bots.ensureDefaultWorkspace']!({
      botId: bot.id,
      expectedVersion: bot.version,
    }) as { workspacePath: string };
    const wsDir = ensured.workspacePath;

    writeFileSync(
      join(wsDir, 'AGENTS.md'),
      `# Project Guide\n\n- **Rule 1**: Keep layout calm.\n- **Rule 2**: Always test.\n\n${'A'.repeat(4000)}`,
    );
    writeFileSync(
      join(wsDir, 'metrics.csv'),
      'Name,Score,Status\nAlpha,98,OK\nBeta,91,OK\nGamma,88,Warn\nDelta,80,OK\nEpsilon,75,OK\nZeta,70,OK\nEta,65,OK\n',
    );
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const staged = domains.handlers['attachments.stageFromData']!({
      botId: bot.id,
      name: 'sample.png',
      mimeType: 'image/png',
      base64: pngBase64,
    }) as { id: string };
    domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-issue21-png',
      text: 'See image',
      attachmentIds: [staged.id],
    });

    const listed = domains.handlers['library.list']!({ limit: 20 }) as { items: Array<{ id: string; name: string }> };
    const mdItem = listed.items.find((it) => it.name === 'AGENTS.md');
    const csvItem = listed.items.find((it) => it.name === 'metrics.csv');
    const pngItem = listed.items.find((it) => it.name === 'sample.png');
    assert.ok(
      mdItem && csvItem && pngItem,
      `Expected md, csv, and png items in library.list, got: ${JSON.stringify(listed.items.map((x) => x.name))}`,
    );

    const mdPrev = domains.handlers['library.preview']!({ itemId: mdItem.id, thumbnail: true }) as {
      previewKind: string;
      text?: string;
      truncated?: boolean;
    };
    assert.equal(mdPrev.previewKind, 'markdown');
    assert.ok((mdPrev.text?.length ?? 0) > 0 && (mdPrev.text?.length ?? 0) <= 2050);
    assert.equal(mdPrev.truncated, true);

    const csvPrev = domains.handlers['library.preview']!({ itemId: csvItem.id, thumbnail: true }) as {
      previewKind: string;
      sheet?: { rows: string[][] };
    };
    assert.equal(csvPrev.previewKind, 'sheet');
    assert.ok((csvPrev.sheet?.rows.length ?? 0) > 0 && (csvPrev.sheet?.rows.length ?? 0) <= 6);

    const pngPrev = domains.handlers['library.preview']!({ itemId: pngItem.id, thumbnail: true }) as {
      previewKind: string;
      dataUrl?: string;
    };
    assert.equal(pngPrev.previewKind, 'image');
    assert.ok(pngPrev.dataUrl?.startsWith('data:image/png;base64,'));
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #22: .dialog[open] must settle to transform: none so fixed SelectMenu popovers never offset/clip
// ---------------------------------------------------------------------------
test('Issue #22: .dialog[open] settles to transform: none and SelectMenu compensates active dialog transforms', () => {
  const baseCss = readFileSync(join(process.cwd(), 'src/renderer/ui/base.css'), 'utf8');
  const dialogOpenBlock = baseCss.match(/\.dialog\[open\]\s*\{[^}]+\}/)?.[0] ?? '';
  assert.ok(
    dialogOpenBlock.includes('transform: none;'),
    '.dialog[open] must use transform: none so position: fixed popovers inside modals use the viewport containing block',
  );
  const selectMenuSrc = readFileSync(join(process.cwd(), 'src/renderer/ui/SelectMenu.tsx'), 'utf8');
  assert.ok(
    selectMenuSrc.includes("getComputedStyle(dialog).transform !== 'none'"),
    'SelectMenu should defensively compensate mid-transition dialog transforms',
  );
});

// ---------------------------------------------------------------------------
// Issue #23: MessageItem overflow menu icons use uniform size="sm" for alignment
// ---------------------------------------------------------------------------
test('Issue #23: MessageItem overflow menus render all icons at uniform size="sm"', () => {
  const src = readFileSync(join(process.cwd(), 'src/renderer/features/bots/MessageItem.tsx'), 'utf8');
  const menus = src.match(/<div role="menu" class="action-popover msg-more-menu[\s\S]*?<\/div>\s*<\/Show>/g) ?? [];
  assert.equal(menus.length, 2, 'Expected both user and assistant overflow menus in MessageItem.tsx');
  for (const menu of menus) {
    const iconTags = menu.match(/<Icon\b[^>]*>/g) ?? [];
    assert.ok(iconTags.length >= 3, 'Expected multiple icons in each overflow menu');
    for (const tag of iconTags) {
      assert.ok(tag.includes('size="sm"'), `Every MessageItem overflow menu icon must use size="sm", got: ${tag}`);
    }
  }
});
