import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HostError,
  type ControlActionRecord,
  type Data,
  type Execution,
  type Item,
  type Models,
  type Run,
  type ToolDefinition,
} from '../../shared/host';
import { createControlledToolBridge } from '../models/acp-bridge';
import { createClaude } from '../models/claude';
import { dispatch } from '../models/dispatch';
import { createOpenCode } from '../models/opencode';
import { ChildProcesses } from '../models/process';
import { TABLE } from '../models/routes';
import {
  isRefusedSessionMessage,
  RunError,
  type Connection,
  type Kind,
  type Model,
  type OwnedSession,
  type Runtime,
  type Secrets,
} from '../models/types';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import type { AsyncBotTaskRecord } from './bot-collab-tools';
import type { Message } from './bots';
import { normalizeSemanticCompactionSummary } from './context';
import { createDomains } from './index';
import { createToolResultCache, TOOL_RESULT_OVERFLOW_BYTES } from './tool-result-cache';
import { createTools } from './tools';

function makeHarness(execute?: Models['execute']) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bot-conv-p0-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });
  let handler: Models['execute'] = execute ?? (async () => ({ text: 'ok' }));
  const models: Models = {
    handlers: {},
    execute: (execution) => handler(execution),
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    dir,
    dataDir,
    wsDir,
    store,
    aclStore,
    runtime,
    domains,
    setModel(next: Models['execute']) {
      handler = next;
    },
    async waitRun(runId: string): Promise<Run> {
      return runtime.runs.wait(runId);
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// P0-1: Semantic compaction, pre-turn compaction check, and refused-session rotation
// ---------------------------------------------------------------------------

test('P0-1: conversations.compact uses LLM semantic summarizer and falls back cleanly on error', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Compaction Bot',
      role: 'Tracks engineering progress.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Long Thread',
    }) as { id: string };

    // Populate 4 completed turns (8 messages) so compaction has enough eligible turns.
    for (let i = 1; i <= 4; i++) {
      const sent = h.domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: `req-compact-${i}`,
        text: `Turn ${i}: discuss architecture decision #${i} `.repeat(15),
      }) as { runId: string };
      await h.waitRun(sent.runId);
    }

    let summarizerCalls = 0;
    h.domains.bindRuntimePorts({
      compactionSummarizer: async (input) => {
        summarizerCalls++;
        assert.equal(input.botId, bot.id);
        assert.ok(input.messages.length >= 4);
        return '## Goals & Decisions\n- Decision #1 and #2 finalized.\n## Open Items\n- Finish migration.';
      },
    });

    const compactRes = (await h.domains.handlers['conversations.compact']({
      botId: bot.id,
      sessionId: session.id,
    })) as { id: string; summary: string };
    assert.ok(compactRes.id);
    assert.equal(summarizerCalls, 1);
    assert.ok(compactRes.summary.startsWith('Compacted conversation summary:'));
    assert.ok(compactRes.summary.includes('Decision #1 and #2 finalized'));

    // Add more turns and make the summarizer fail -> must degrade gracefully to deterministic summary.
    for (let i = 5; i <= 8; i++) {
      const sent = h.domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: `req-compact-${i}`,
        text: `Turn ${i}: follow-up detail #${i} `.repeat(15),
      }) as { runId: string };
      await h.waitRun(sent.runId);
    }

    h.domains.bindRuntimePorts({
      compactionSummarizer: async () => {
        throw new Error('upstream timeout');
      },
    });

    const fallbackRes = (await h.domains.handlers['conversations.compact']({
      botId: bot.id,
      sessionId: session.id,
    })) as { id: string; summary: string };
    assert.ok(fallbackRes.id);
    assert.ok(fallbackRes.summary.startsWith('Compacted conversation summary'));
    assert.equal(normalizeSemanticCompactionSummary('   '), undefined);
  } finally {
    await h.cleanup();
  }
});

test('P0-1: pre-turn budget guard compacts prior turns before sending oversized input', async () => {
  const h = makeHarness();
  try {
    // Configure a 6000-token context window model so 4 normal turns stay below 60% (3600 tokens),
    // and a large 5th-turn paste pushes projected tokens over 60% right in prepare().
    const smallConn: Connection = {
      id: 'conn-small-ctx',
      version: 1,
      name: 'Small Window Conn',
      kind: 'pi',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };
    const smallModel: Model = {
      id: 'conn-small-ctx:small-6k',
      connectionId: smallConn.id,
      identityEpoch: 1,
      modelId: 'small-6k',
      modelKey: 'small-6k',
      name: 'Small 6K',
      source: 'manual',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 6_000,
    };
    h.store.put(TABLE.connection, smallConn);
    h.store.put(TABLE.model, smallModel);

    const bot = h.domains.handlers['bots.save']({
      name: 'Budget Bot',
      role: 'Handles big inputs.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
      autoCompactThreshold: 0.6,
      selection: { kind: 'direct', connectionId: smallConn.id, modelId: smallModel.modelId },
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Pre-turn Budget',
    }) as { id: string };

    // Create 4 normal turns (8 messages) totaling ~1600 tokens (including system prompt), below 60% of 6000.
    for (let i = 1; i <= 4; i++) {
      const sent = h.domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: `req-pre-${i}`,
        text: `Turn ${i}: discuss design detail `.repeat(25),
      }) as { runId: string };
      await h.waitRun(sent.runId);
    }

    let preCompactRan = false;
    h.domains.bindRuntimePorts({
      compactionSummarizer: async () => {
        preCompactRan = true;
        return '## Summary\n- Earlier turns compacted before large paste.';
      },
    });

    let capturedSystem = '';
    h.setModel(async (execution) => {
      capturedSystem = execution.prepared.messages[0]?.content ?? '';
      return { text: 'Processed large paste.' };
    });

    // Send a 15000-char user message (~3750 tokens), pushing projected usage well over 60% of 10000.
    const bigInput = 'LARGE_LOG_LINE '.repeat(1_000);
    const sentBig = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-pre-big',
      text: bigInput,
    }) as { runId: string };
    const done = await h.waitRun(sentBig.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(preCompactRan, true, 'Pre-turn check should have triggered semantic compaction');
    assert.ok(
      capturedSystem.includes('Earlier turns compacted before large paste.'),
      'Prepared prompt should include the newly compacted summary',
    );
  } finally {
    await h.cleanup();
  }
});

test('P0-1: dispatch auto-rotates stale refused session once when no output streamed and preserves guard after output', async () => {
  assert.equal(isRefusedSessionMessage('Session not found: sess-123'), true);
  assert.equal(isRefusedSessionMessage('invalid_session_id for thread'), true);
  assert.equal(isRefusedSessionMessage('429 rate limit exceeded'), false);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dispatch-rotate-'));
  const store = openWorkspace(dir);
  try {
    const conn: Connection = {
      id: 'conn-rot-1',
      version: 1,
      name: 'Mock OpenCode',
      kind: 'opencode',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };
    const model: Model = {
      id: 'conn-rot-1:mock-model',
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: 'mock-model',
      modelKey: 'mock-model',
      name: 'Mock Model',
      source: 'manual',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    };
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    const sessionIdKey = createHash('sha256')
      .update(JSON.stringify(['bot-rot-1', 'sess-rot-1']))
      .digest('hex');
    store.put<OwnedSession>(TABLE.session, {
      id: sessionIdKey,
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: 'mock-model',
      fingerprint: 'fp-1',
      handle: 'stale-remote-handle',
    });

    const handlesSeen: Array<{ mode: string; handle?: string }> = [];
    const mockRuntime: Runtime = {
      tools: true,
      async run(input) {
        handlesSeen.push({ mode: input.sessionMode, handle: input.handle });
        input.sent();
        if (handlesSeen.length === 1) {
          throw new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
        }
        input.accepted();
        input.delta('Recovered on fresh session');
        return { text: 'Recovered on fresh session', handle: 'fresh-remote-handle' };
      },
    };
    const runtimes: Record<Kind, Runtime> = {
      codex: mockRuntime,
      claude: mockRuntime,
      opencode: mockRuntime,
      antigravity: mockRuntime,
      pi: mockRuntime,
      'acp-plugin': mockRuntime,
    };
    const secrets: Secrets = {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    };

    const makeExecution = (): Execution => ({
      run: {
        id: 'run-rot-1',
        request: {
          requestId: 'req-rot-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-rot-1' },
          target: { sessionId: 'sess-rot-1' },
          input: { text: 'hello' },
        },
        status: 'running',
        lastSeq: 1,
        createdAt: Date.now(),
        text: '',
      },
      prepared: {
        messages: [
          { role: 'system', content: 'You are Bot.' },
          { role: 'user', content: 'hello' },
        ],
        selection: { kind: 'direct', connectionId: conn.id, modelId: 'mock-model' },
        sessionMode: 'resume_owned',
        sessionRef: 'sess-rot-1',
        contextFingerprint: 'fp-1',
      },
      signal: new AbortController().signal,
      attempt: () => `att-${handlesSeen.length + 1}`,
      phase() {},
      delta() {},
      ask: async () => ({ decision: 'allow' }),
      callTool: async () => ({}),
    });

    const res = await dispatch(store, secrets, runtimes, makeExecution());
    assert.equal(res.text, 'Recovered on fresh session');
    assert.deepEqual(handlesSeen, [
      { mode: 'resume_owned', handle: 'stale-remote-handle' },
      { mode: 'new_owned', handle: undefined },
    ]);
    assert.equal(store.get<OwnedSession>(TABLE.session, sessionIdKey)?.handle, 'fresh-remote-handle');

    // If output was already emitted before MODEL_SESSION_REFUSED, dispatch must NOT silently rotate/retry.
    let callsAfterOutput = 0;
    const runtimeWithOutput: Runtime = {
      tools: true,
      async run(input) {
        callsAfterOutput++;
        input.sent();
        input.accepted();
        input.delta('partial text');
        throw new RunError('MODEL_SESSION_REFUSED', 'failed', true);
      },
    };
    const runtimesWithOutput = {
      ...runtimes,
      opencode: runtimeWithOutput,
    } as Record<Kind, Runtime>;
    await assert.rejects(
      () => dispatch(store, secrets, runtimesWithOutput, makeExecution()),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_REFUSED',
    );
    assert.equal(callsAfterOutput, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P0-2: Proactive in-turn memory closure, direct tool promotion, and Undo
// ---------------------------------------------------------------------------

test('P0-2: promotes propose_memory/ask_user/attach_file to direct within 12KB and supports Direct-Apply + Undo + non-owner/ask pending', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Memory Bot',
      role: 'Remembers durable user habits.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let eagerTools: ToolDefinition[] = [];
    let systemPrompt = '';
    let firstSave: Data = {};
    let dupSave: Data = {};
    let updatedSave: Data = {};

    h.setModel(async (execution) => {
      eagerTools = execution.prepared.tools ?? [];
      systemPrompt = execution.prepared.messages[0]?.content ?? '';
      firstSave = (await execution.callTool('att-1', 'c-mem-1', 'propose_memory', {
        text: 'Always write concise commit messages in English.',
      })) as Data;
      // Duplicate normalized memory must not create a duplicate row or control action.
      dupSave = (await execution.callTool('att-1', 'c-mem-2', 'propose_memory', {
        text: '  always write concise commit messages in english.  ',
      })) as Data;
      // Updating existing memory captures beforeSnapshot for Undo.
      updatedSave = (await execution.callTool('att-1', 'c-mem-3', 'propose_memory', {
        targetMemoryId: String(firstSave.memoryId),
        text: 'Always write concise conventional commit messages in English.',
      })) as Data;
      return { text: 'Noted your commit message preference.' };
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p02-1',
      text: 'Remember I always want English commit messages.',
    }) as { sessionId: string; runId: string };
    const done = await h.waitRun(sent.runId);
    assert.equal(done.status, 'succeeded');

    // Direct exposure + strict <= 12 KB Antigravity eager cap.
    const eagerNames = new Set(eagerTools.map((t) => t.name));
    assert.ok(eagerNames.has('propose_memory'));
    assert.ok(eagerNames.has('ask_user'));
    assert.ok(eagerNames.has('attach_file'));
    const eagerBytes = Buffer.byteLength(JSON.stringify(eagerTools), 'utf8');
    assert.ok(eagerBytes <= 12_000, `Eager tool payload ${eagerBytes} exceeded 12000 bytes`);
    assert.ok(systemPrompt.includes('proactively call propose_memory'));

    // Verify Direct-Apply, dedup, update, and Undo chain.
    assert.equal(firstSave.directApplied, true);
    assert.equal(firstSave.saved, true);
    assert.equal(firstSave.pendingApproval, false);
    assert.equal(dupSave.duplicate, true);
    assert.equal(dupSave.memoryId, firstSave.memoryId);
    assert.equal(dupSave.controlActionId, undefined);
    assert.equal(updatedSave.memoryId, firstSave.memoryId);
    assert.ok(updatedSave.controlActionId);

    const actions = h.domains.handlers['controlActions.list']({
      botId: bot.id,
      runId: sent.runId,
    }) as ControlActionRecord[];
    const saveActions = actions.filter((a) => a.kind === 'save_memory');
    assert.equal(saveActions.length, 2);

    // Undo the update -> reverts text back to original version.
    h.domains.handlers['controlActions.undo']({ actionId: String(updatedSave.controlActionId) });
    const afterUndoUpdate = h.store.get<Item & { text: string; enabled: boolean }>(
      'memories',
      String(firstSave.memoryId),
    );
    assert.equal(afterUndoUpdate?.enabled, true);
    assert.equal(afterUndoUpdate?.text, 'Always write concise commit messages in English.');

    // External IM group channel must block propose_memory outright (B-31),
    // while `ask` policy stages propose_memory as a pending candidate (never direct-apply).
    let groupErrorCode = '';
    h.setModel(async (execution) => {
      try {
        await execution.callTool('att-2', 'c-mem-grp', 'propose_memory', {
          text: 'Group preference candidate.',
        });
      } catch (err) {
        groupErrorCode = err instanceof HostError ? err.code : String(err);
      }
      return { text: 'Blocked.' };
    });
    const sentGroup = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-p02-group',
      text: 'Remember group preference',
      origin: { kind: 'channel', channelId: 'telegram', chatType: 'group', chatId: '-100123' },
    }) as { runId: string };
    await h.waitRun(sentGroup.runId);
    assert.equal(groupErrorCode, 'TOOL_NOT_AVAILABLE');

    const askBot = h.domains.handlers['bots.save']({
      name: 'Ask Policy Bot',
      role: 'Careful assistant.',
      permissionPolicy: 'ask',
    }) as { id: string };
    let askPropose: Data = {};
    h.setModel(async (execution) => {
      askPropose = (await execution.callTool('att-ask', 'c-mem-ask', 'propose_memory', {
        text: 'Ask-policy preference candidate.',
      })) as Data;
      return { text: 'Staged.' };
    });
    const sentAsk = h.domains.handlers['conversations.send']({
      botId: askBot.id,
      requestId: 'req-p02-ask',
      text: 'Remember preference under ask policy',
    }) as { runId: string };
    await h.waitRun(sentAsk.runId);
    assert.equal(askPropose.saved, true);
    assert.equal(askPropose.directApplied, true);
    assert.equal(askPropose.pendingApproval, false);

    // Explicitly configuring `writeMode: 'suggest_only'` routes interactive proposals to approval queue.
    h.domains.handlers['memory.saveReviewSettings']({
      botId: askBot.id,
      writeMode: 'suggest_only',
    });
    let askSuggestOnly: Data = {};
    h.setModel(async (execution) => {
      askSuggestOnly = (await execution.callTool('att-ask-2', 'c-mem-ask-2', 'propose_memory', {
        text: 'Ask-policy suggest-only candidate.',
      })) as Data;
      return { text: 'Staged.' };
    });
    const sentAskSuggest = h.domains.handlers['conversations.send']({
      botId: askBot.id,
      requestId: 'req-p02-ask-suggest',
      text: 'Remember suggest-only preference',
    }) as { runId: string };
    await h.waitRun(sentAskSuggest.runId);
    assert.equal(askSuggestOnly.pendingApproval, true);
    assert.equal(askSuggestOnly.directApplied, undefined);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P0-3: Cache-friendly environment/IM context, spillover expansion, and browser primer
// ---------------------------------------------------------------------------

test('P0-3: injects cache-friendly runtime/IM context and expands spillover to run_shell/read_file/search_files/docs', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Env Bot',
      role: 'Reports environment.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let capturedSystem = '';
    h.setModel(async (execution) => {
      capturedSystem = execution.prepared.messages[0]?.content ?? '';
      return { text: 'ok' };
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p03-env',
      text: 'What channel am I on?',
      origin: {
        kind: 'channel',
        platform: 'feishu',
        chatType: 'group',
        chatId: '-100999',
      },
    }) as { runId: string };
    await h.waitRun(sent.runId);

    assert.ok(capturedSystem.includes('Runtime context: Local date'));
    assert.ok(capturedSystem.includes('OS '));
    assert.ok(capturedSystem.includes('Channel context: External IM channel (feishu, group chat).'));
    // Must omit wall-clock HH:mm:ss to preserve KV prompt prefix cache stability.
    assert.doesNotMatch(capturedSystem, /Local date \d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

    // Spillover expansion for run_shell, read_file, search_files, docs_inspect_pdf, docs_read_sheet.
    const cache = createToolResultCache();
    const bigStdout = 'LINE_OUTPUT_0123456789\n'.repeat(1_500);
    assert.ok(Buffer.byteLength(bigStdout, 'utf8') > TOOL_RESULT_OVERFLOW_BYTES);

    const spilledShell = cache.spillIfNeeded('run-shell-1', 'run_shell', {
      exitCode: 0,
      timedOut: false,
      stdout: bigStdout,
      stderr: '',
    }) as Data;
    assert.equal(spilledShell.overflowTruncated, true);
    assert.equal(spilledShell.exitCode, 0);
    assert.equal(spilledShell.timedOut, false);
    assert.ok(typeof spilledShell.resultId === 'string');

    const page1 = cache.read('run-shell-1', {
      resultId: spilledShell.resultId,
      offset: spilledShell.nextOffset,
      maxChars: 12_000,
    });
    assert.ok(typeof page1.content === 'string' && page1.content.includes('LINE_OUTPUT_0123456789'));

    // Real read_file output shape uses `text` (must spill raw text without double-JSON escaping).
    const spilledFile = cache.spillIfNeeded('run-shell-1', 'read_file', {
      path: 'src/large.ts',
      startLine: 1,
      endLine: 2000,
      totalLines: 2000,
      text: 'const x = 1;\n'.repeat(2_500),
    }) as Data;
    assert.equal(spilledFile.overflowTruncated, true);
    assert.equal(spilledFile.path, 'src/large.ts');
    assert.equal(spilledFile.startLine, 1);
    assert.equal(spilledFile.totalLines, 2000);
    assert.ok(String(spilledFile.preview).startsWith('const x = 1;\n'));

    const spilledSearch = cache.spillIfNeeded('run-shell-1', 'search_files', {
      matches: Array.from({ length: 900 }, (_, i) => ({ file: `f${i}.ts`, line: i, text: 'match_token_abcdef' })),
      hasMore: false,
    }) as Data;
    assert.equal(spilledSearch.overflowTruncated, true);
    assert.equal(spilledSearch.hasMore, false);

    // Real docs_inspect_pdf output shape uses `text` and `pageCount`.
    const spilledPdf = cache.spillIfNeeded('run-shell-1', 'docs_inspect_pdf', {
      pageCount: 42,
      text: 'PDF text content\n'.repeat(2_000),
    }) as Data;
    assert.equal(spilledPdf.overflowTruncated, true);
    assert.equal(spilledPdf.pageCount, 42);
    assert.ok(String(spilledPdf.preview).startsWith('PDF text content\n'));

    // Real docs_read_sheet output shape uses `activeSheet`, `sheets`, `totalRows`, `offsetRow`, `hasMore`.
    const spilledSheet = cache.spillIfNeeded('run-shell-1', 'docs_read_sheet', {
      activeSheet: 'Q4_Ledger',
      sheets: ['Q4_Ledger', 'Summary'],
      totalRows: 2500,
      offsetRow: 0,
      hasMore: true,
      rows: Array.from({ length: 1500 }, (_, i) => [`r${i}`, 'val_abcdef', i]),
    }) as Data;
    assert.equal(spilledSheet.overflowTruncated, true);
    assert.equal(spilledSheet.activeSheet, 'Q4_Ledger');
    assert.equal(spilledSheet.totalRows, 2500);
    assert.equal(spilledSheet.hasMore, true);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P0-4: start_bot_task auto-wakeup + 3-tier priority concurrency scheduler
// ---------------------------------------------------------------------------

test('P0-4: start_bot_task auto-wakes parent BOT on completion, respects notifyOnComplete=false, and skips cancelled tasks', async () => {
  const h = makeHarness();
  try {
    const parentBot = h.domains.handlers['bots.save']({
      name: 'Coordinator',
      role: 'Delegates research.',
      workspacePath: h.wsDir,
      permissionPolicy: 'trusted',
    }) as { id: string };
    const workerBot = h.domains.handlers['bots.save']({
      name: 'Researcher',
      role: 'Performs background research.',
      workspacePath: h.wsDir,
      permissionPolicy: 'trusted',
    }) as { id: string };

    let taskId1 = '';
    let childRunId1 = '';
    let wakeupPromptSeen = '';
    let taskIdSilent = '';
    let childRunIdSilent = '';

    h.setModel(async (execution) => {
      if (execution.run.request.executor.id === parentBot.id) {
        if (execution.run.request.origin?.delegationWakeup === true) {
          wakeupPromptSeen = execution.prepared.messages.at(-1)?.content ?? '';
          return { text: 'Synthesized reply: Researcher found 3 key insights.' };
        }
        const text = execution.prepared.messages.at(-1)?.content ?? '';
        if (text.includes('silent')) {
          const res = (await execution.callTool('att-s', 'c-silent', 'tool_call', {
            name: 'start_bot_task',
            arguments: {
              botId: workerBot.id,
              request: 'Silent audit',
              notifyOnComplete: false,
            },
          })) as { taskId: string; childRunId: string };
          taskIdSilent = res.taskId;
          childRunIdSilent = res.childRunId;
          return { text: 'Started silent audit.' };
        }
        const res = (await execution.callTool('att-1', 'c-wake', 'tool_call', {
          name: 'start_bot_task',
          arguments: {
            botId: workerBot.id,
            request: 'Investigate latency spikes',
          },
        })) as { taskId: string; childRunId: string };
        taskId1 = res.taskId;
        childRunId1 = res.childRunId;
        return { text: 'Dispatched Researcher in background.' };
      }
      return { text: 'Found 3 key insights behind latency spikes.' };
    });

    // 1. Default notifyOnComplete=true wakes parent BOT after child completes.
    const sent = h.domains.handlers['conversations.send']({
      botId: parentBot.id,
      requestId: 'req-p04-wake',
      text: 'Please investigate latency spikes.',
    }) as { sessionId: string; runId: string };
    await h.waitRun(sent.runId);
    await h.waitRun(childRunId1);

    const record1 = h.store.get<AsyncBotTaskRecord>('async_bot_tasks', taskId1);
    assert.ok(record1?.wakeupRunId, 'Expected wakeupRunId to be enqueued automatically');
    const wakeupDone = await h.waitRun(record1!.wakeupRunId!);
    assert.equal(wakeupDone.status, 'succeeded');
    assert.ok(wakeupPromptSeen.includes('Investigate latency spikes'));
    assert.ok(wakeupPromptSeen.includes('Found 3 key insights'));

    const page = h.domains.handlers['conversations.page']({
      botId: parentBot.id,
      sessionId: sent.sessionId,
      limit: 20,
    }) as { items: Message[] };
    assert.ok(page.items.some((m) => m.role === 'assistant' && m.text.includes('Synthesized reply')));

    // 2. notifyOnComplete=false must NOT trigger a wakeup run.
    const sentSilent = h.domains.handlers['conversations.send']({
      botId: parentBot.id,
      sessionId: sent.sessionId,
      requestId: 'req-p04-silent',
      text: 'Run silent background audit.',
    }) as { runId: string };
    await h.waitRun(sentSilent.runId);
    await h.waitRun(childRunIdSilent);
    const silentRecord = h.store.get<AsyncBotTaskRecord>('async_bot_tasks', taskIdSilent);
    assert.equal(silentRecord?.status, 'succeeded');
    assert.equal(silentRecord?.wakeupRunId, undefined);

    // 3. Cancelled background task must NOT wake parent BOT.
    let cancelTaskId = '';
    let cancelChildRunId = '';
    let releaseChild: (() => void) | undefined;
    h.setModel(async (execution) => {
      if (execution.run.request.executor.id === parentBot.id) {
        const res = (await execution.callTool('att-c', 'c-cancel-task', 'tool_call', {
          name: 'start_bot_task',
          arguments: {
            botId: workerBot.id,
            request: 'Long running task to cancel',
          },
        })) as { taskId: string; childRunId: string };
        cancelTaskId = res.taskId;
        cancelChildRunId = res.childRunId;
        return { text: 'Started cancellable task.' };
      }
      await new Promise<void>((resolve) => {
        releaseChild = resolve;
        execution.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      return { text: 'should not finish' };
    });
    const sentCancel = h.domains.handlers['conversations.send']({
      botId: parentBot.id,
      sessionId: sent.sessionId,
      requestId: 'req-p04-cancel',
      text: 'Start a cancellable background task.',
    }) as { runId: string };
    await h.waitRun(sentCancel.runId);
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.domains.handlers['botTasks.cancel']({ taskId: cancelTaskId });
    releaseChild?.();
    await h.waitRun(cancelChildRunId);
    const cancelledRecord = h.store.get<AsyncBotTaskRecord>('async_bot_tasks', cancelTaskId);
    assert.equal(cancelledRecord?.status, 'cancelled');
    assert.equal(cancelledRecord?.wakeupRunId, undefined);
  } finally {
    await h.cleanup();
  }
});

test('P0-3: first browser tool call attaches _browserPrimer once per run and omits it on subsequent calls', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Browser Primer Bot',
      role: 'Uses built-in browser.',
      workspacePath: h.wsDir,
      permissionPolicy: 'trusted',
    }) as { id: string };
    h.runtime.pause();
    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p03-primer',
      text: 'Open a web page',
    }) as { runId: string };
    const run = h.runtime.runs.get(sent.runId)!;
    const stubBrowser = {
      isEnabled: () => true,
      resolveExecutorProfile: () => ({ key: 'default', id: 'prof-1', name: 'Default', ephemeral: false }),
      inspectSensitivity: async () => ({ sensitive: false, requiresApproval: false }),
      executeTool: async (_name: string, input: Data) => ({
        tabId: 'tab-1',
        url: String(input.url ?? 'https://example.com'),
      }),
    } as unknown as Parameters<typeof createTools>[5];

    const tools = createTools(
      h.store,
      h.runtime.runs,
      { listExposed: () => [], listTools: () => [], find: () => undefined } as never,
      {} as never,
      {} as never,
      stubBrowser,
      undefined,
      { dataRoot: h.dataDir },
    );
    const prepared = await h.domains.prepare(run);
    tools.decorate(run, prepared);

    const exec: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-bp-1',
      phase() {},
      delta() {},
      ask: async () => ({ decision: 'allow' }),
      callTool: async () => ({}),
    };

    const first = (await tools.callTool(exec, 'att-bp-1', 'c-bp-1', 'browser_open', {
      url: 'https://example.com',
    })) as Data;
    assert.equal(typeof first._browserPrimer, 'string');
    assert.ok(String(first._browserPrimer).includes('browser_read'));

    const second = (await tools.callTool(exec, 'att-bp-1', 'c-bp-2', 'browser_open', {
      url: 'https://example.com/2',
    })) as Data;
    assert.equal(second._browserPrimer, undefined);

    tools.settle(run);
  } finally {
    await h.cleanup();
  }
});

test('P0-4: priority scheduler reserves 1 interactive headroom slot over background runs (default parallelism=4)', async () => {
  const h = makeHarness();
  try {
    const bots = Array.from({ length: 5 }, (_, idx) => {
      return h.domains.handlers['bots.save']({
        name: `Bot ${idx + 1}`,
        role: `Worker ${idx + 1}`,
        workspacePath: h.wsDir,
        permissionPolicy: 'workspace_auto',
      }) as { id: string };
    });
    const sessions = bots.map(
      (b, idx) =>
        h.domains.handlers['conversations.create']({
          botId: b.id,
          title: `Session ${idx + 1}`,
        }) as { id: string },
    );

    const bgResolvers = new Map<string, () => void>();
    const startedIds: string[] = [];
    let interactiveStartedWhileBgBlocked = false;

    h.setModel(async (execution) => {
      startedIds.push(execution.run.id);
      if (execution.run.request.trigger === 'schedule') {
        await new Promise<void>((resolve) => {
          bgResolvers.set(execution.run.id, resolve);
        });
        return { text: 'bg done' };
      }
      if (bgResolvers.size >= 3) {
        interactiveStartedWhileBgBlocked = true;
      }
      return { text: 'interactive instant reply' };
    });

    // Enqueue 4 background schedule runs on 4 distinct BOTs.
    // With default parallelism=4 and 1 interactive headroom slot, only 3 should start concurrently.
    const bgRunIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const run = h.runtime.runs.start({
        requestId: `req-bg-sched-${i}`,
        trigger: 'schedule',
        executor: { kind: 'bot', id: bots[i]!.id },
        target: { sessionId: sessions[i]!.id },
        input: { instruction: `Background check ${i}` },
      });
      bgRunIds.push(run.id);
    }

    // Give the microtask pump time to launch eligible background runs.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(bgResolvers.size, 3, 'Background runs should cap at parallelism - 1 (3 of 4 slots)');

    // Enqueue an interactive bot_message on the 5th BOT while all 3 background slots are busy.
    const interactive = h.domains.handlers['conversations.send']({
      botId: bots[4]!.id,
      sessionId: sessions[4]!.id,
      requestId: 'req-interactive-headroom',
      text: 'Urgent interactive question',
    }) as { runId: string };

    const interactiveDone = await h.waitRun(interactive.runId);
    assert.equal(interactiveDone.status, 'succeeded');
    assert.equal(interactiveStartedWhileBgBlocked, true, 'Interactive run must use the reserved headroom slot');

    // Release all background runs cleanly.
    for (const resolve of bgResolvers.values()) resolve();
    // Wait for the 4th background run (queued behind the cap) to start and finish as well.
    for (const id of bgRunIds) {
      const timer = setInterval(() => {
        for (const [runId, fn] of bgResolvers.entries()) {
          fn();
          bgResolvers.delete(runId);
        }
      }, 10);
      try {
        const settled = await h.waitRun(id);
        assert.equal(settled.status, 'succeeded');
      } finally {
        clearInterval(timer);
      }
    }
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// CR Hardening Regressions: async compaction races, bridge terminal tools,
// OpenCode session/load slicing & compaction-loop breaker, role coalescing
// ---------------------------------------------------------------------------

test('CR regression: manual compact does not swallow concurrent new turns and auto-compact aborts cleanly on rewind', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Race Guard Bot',
      role: 'Guards compaction boundaries.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Race Test',
    }) as { id: string };

    for (let i = 1; i <= 3; i++) {
      const sent = h.domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: `req-race-${i}`,
        text: `Initial turn ${i} `.repeat(10),
      }) as { runId: string };
      await h.waitRun(sent.runId);
    }

    // 1. Manual compact with a concurrent turn finishing during `await summarizer()`.
    let releaseSummarizer!: () => void;
    let summarizerStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      summarizerStarted = resolve;
    });
    h.domains.bindRuntimePorts({
      compactionSummarizer: async () => {
        summarizerStarted();
        await new Promise<void>((resolve) => {
          releaseSummarizer = resolve;
        });
        return '## Summary\n- Covered turns 1 to 3 only.';
      },
    });

    const compactPromise = h.domains.handlers['conversations.compact']({
      botId: bot.id,
      sessionId: session.id,
    }) as Promise<{ coveredUntilSeq: number }>;
    await startedPromise;

    // Concurrent Turn 4 is submitted while summarizer is still running: manual compact must reject
    // with CONVERSATION_BUSY and NEVER swallow Turn 4, while Turn 4 completes cleanly.
    const concurrentTurn = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-race-concurrent-4',
      text: 'Brand new turn 4 that must NOT be swallowed!',
    }) as { messageId: string; runId: string };

    releaseSummarizer();
    await assert.rejects(
      () => compactPromise,
      (err: unknown) => err instanceof HostError && err.code === 'CONVERSATION_BUSY',
    );
    const turn4Done = await h.waitRun(concurrentTurn.runId);
    assert.equal(turn4Done.status, 'succeeded');
    const msg4 = h.store.get<Message>('messages', concurrentTurn.messageId);
    assert.ok(msg4);

    // 2. Concurrent rewind during manual compact must reject stale commit (never poison history).
    let releaseRewindSum!: () => void;
    let rewindSumStarted!: () => void;
    const rewindStarted = new Promise<void>((resolve) => {
      rewindSumStarted = resolve;
    });
    h.domains.bindRuntimePorts({
      compactionSummarizer: async () => {
        rewindSumStarted();
        await new Promise<void>((resolve) => {
          releaseRewindSum = resolve;
        });
        return '## Summary\n- Stale summary from before rewind.';
      },
    });

    const sent5 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-race-5',
      text: 'Turn 5 before rewind',
    }) as { messageId: string; runId: string };
    await h.waitRun(sent5.runId);

    const staleCompactPromise = h.domains.handlers['conversations.compact']({
      botId: bot.id,
      sessionId: session.id,
    }) as Promise<unknown>;
    await rewindStarted;

    // Rewind removes msg4 + turn 5 (bumping bot.historyEpoch).
    await h.domains.handlers['conversations.rewindCommit']({
      botId: bot.id,
      sessionId: session.id,
      targetMessageId: concurrentTurn.messageId,
    });
    releaseRewindSum();

    await assert.rejects(
      () => staleCompactPromise,
      (err: unknown) => err instanceof HostError && err.code === 'CONVERSATION_BUSY',
    );

    // 3. Background post-turn auto-compact during a concurrent rewindCommit must silently discard stale summary.
    const smallConn: Connection = {
      id: 'conn-race-6k',
      version: 1,
      name: 'Race 6K',
      kind: 'pi',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };
    const smallModel: Model = {
      id: 'conn-race-6k:m6k',
      connectionId: smallConn.id,
      identityEpoch: 1,
      modelId: 'm6k',
      modelKey: 'm6k',
      name: 'M6K',
      source: 'manual',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 6_000,
    };
    h.store.put(TABLE.connection, smallConn);
    h.store.put(TABLE.model, smallModel);
    const autoBot = h.domains.handlers['bots.save']({
      name: 'Auto Race Bot',
      role: 'Tests post-turn auto compact vs rewind.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
      autoCompactThreshold: 0.6,
      selection: { kind: 'direct', connectionId: smallConn.id, modelId: smallModel.modelId },
    }) as { id: string };
    const autoSession = h.domains.handlers['conversations.create']({
      botId: autoBot.id,
      title: 'Auto Rewind Race',
    }) as { id: string };

    // Populate 3 turns under threshold first (without summarizer active yet).
    h.domains.bindRuntimePorts({ compactionSummarizer: undefined });
    const sentMsgIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const s = h.domains.handlers['conversations.send']({
        botId: autoBot.id,
        sessionId: autoSession.id,
        requestId: `req-autorace-${i}`,
        text: `Turn ${i}: detailed context `.repeat(30),
      }) as { messageId: string; runId: string };
      sentMsgIds.push(s.messageId);
      await h.waitRun(s.runId);
    }

    // Install blocking summarizer for Turn 4's post-turn maybeAutoCompact.
    let releaseAutoSum!: () => void;
    let autoSumStarted!: () => void;
    const autoSumStartedP = new Promise<void>((resolve) => {
      autoSumStarted = resolve;
    });
    h.domains.bindRuntimePorts({
      compactionSummarizer: async () => {
        autoSumStarted();
        await new Promise<void>((resolve) => {
          releaseAutoSum = resolve;
        });
        return '## Stale Auto Summary\n- Must NEVER be committed after rewind.';
      },
    });
    h.setModel(async () => ({ text: 'BIG_REPLY '.repeat(1_200) }));
    const s4 = h.domains.handlers['conversations.send']({
      botId: autoBot.id,
      sessionId: autoSession.id,
      requestId: 'req-autorace-4',
      text: 'Trigger post-turn auto compaction',
    }) as { runId: string };
    await h.waitRun(s4.runId);
    await autoSumStartedP;

    // Rewind to message #2 while background auto-compaction is awaiting summarizer.
    await h.domains.handlers['conversations.rewindCommit']({
      botId: autoBot.id,
      sessionId: autoSession.id,
      targetMessageId: sentMsgIds[1]!,
    });
    releaseAutoSum();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Must NOT have committed any stale compaction into autoSession!
    const compactions = h.store
      .list<Item & { sessionId?: string; invalidated?: boolean }>('session_compactions')
      .filter((c) => c.sessionId === autoSession.id && !c.invalidated);
    assert.equal(compactions.length, 0, 'Stale auto-compaction must be discarded after rewind');
  } finally {
    await h.cleanup();
  }
});

test('CR regression: Claude bridge resolves CLAUDE_CODE_TERMINAL_MCP_TOOLS exposed names, env flags, and message.errors refused sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-cr-'));
  const processes = new ChildProcesses();
  try {
    // 1. Verify acp-bridge exposes original->exposed mapping cleanly.
    const bridge = await createControlledToolBridge(dir, {
      connection: {
        id: 'c1',
        version: 1,
        name: 'Claude',
        kind: 'claude',
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: { apiKey: 'sk-test' },
      modelId: 'm1',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} } },
        {
          name: 'schedule_report_no_update',
          description: 'no update',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    });
    try {
      assert.equal(bridge.exposedNameFor('schedule_report_no_update'), 'tidehand_1');
      assert.equal(bridge.exposedNameFor('nonexistent_tool'), undefined);
    } finally {
      bridge.close();
    }

    // 2. Run Claude adapter against a mock SDK module to inspect env vars & message.errors refusal handling.
    const mockSdkPath = join(dir, 'mock-claude-sdk.mjs');
    const capturedEnvPath = join(dir, 'captured-env.json');
    writeFileSync(
      mockSdkPath,
      `import { writeFileSync } from 'node:fs';
export async function* query() {
  writeFileSync(${JSON.stringify(capturedEnvPath)}, JSON.stringify({
    todo: process.env.CLAUDE_CODE_TODO_REMINDER_MODE,
    silent: process.env.CLAUDE_CODE_SILENT_TURN_REMINDER,
    terminal: process.env.CLAUDE_CODE_TERMINAL_MCP_TOOLS,
  }));
  yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Session not found: sess_expired'] };
}
`,
    );

    const claude = createClaude(processes, join(dir, 'profiles'));
    await assert.rejects(
      () =>
        claude.run({
          connection: {
            id: 'c-claude',
            version: 1,
            name: 'Claude Mock',
            kind: 'claude',
            executable: mockSdkPath,
            authMode: 'api-key',
            enabled: true,
            configStatus: 'passed',
            catalogStatus: 'passed',
            authStatus: 'passed',
            identityEpoch: 1,
          },
          credentials: { apiKey: 'sk-ant-mock' },
          modelId: 'claude-sonnet-5',
          messages: [{ role: 'user', content: 'check' }],
          tools: [
            { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} } },
            {
              name: 'schedule_report_no_update',
              description: 'silent exit',
              inputSchema: { type: 'object', properties: {} },
              terminalHint: true,
            },
          ],
          sessionMode: 'resume_owned',
          handle: 'sess_expired',
          signal: new AbortController().signal,
          sent() {},
          accepted() {},
          delta() {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'allow' }),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_REFUSED',
    );

    const { readFileSync } = await import('node:fs');
    const envCaptured = JSON.parse(readFileSync(capturedEnvPath, 'utf8')) as {
      todo: string;
      silent: string;
      terminal: string;
    };
    assert.equal(envCaptured.todo, 'off');
    assert.equal(envCaptured.silent, '0');
    assert.equal(envCaptured.terminal, 'mcp__tidehand__tidehand_1');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: OpenCode session/load slices to latest turn and 3 no-progress compactions trip MODEL_COMPACTION_LOOP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-opencode-cr-'));
  const processes = new ChildProcesses();
  try {
    const fakeBin = join(dir, 'fake-opencode.mjs');
    const promptLog = join(dir, 'prompt-log.json');
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const emit = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    emit({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (req.method === 'session/load') {
    emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: req.params.sessionId } });
  } else if (req.method === 'session/set_config_option') {
    emit({
      jsonrpc: '2.0',
      id: req.id,
      result: { configOptions: [{ id: req.params?.configId ?? 'model', currentValue: req.params?.value }] },
    });
  } else if (req.method === 'session/prompt') {
    const sid = req.params.sessionId;
    const text = req.params?.prompt?.[0]?.text ?? '';
    writeFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ text }));
    if (text.includes('TRIGGER_COMPACT_LOOP')) {
      for (let i = 0; i < 3; i++) {
        emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'compaction', status: 'completed' } } });
      }
      return;
    }
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed ok' } } } });
    emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  } else if (req.id !== undefined) {
    emit({ jsonrpc: '2.0', id: req.id, result: {} });
  }
});
`,
    );
    chmodSync(fakeBin, 0o755);

    const opencode = createOpenCode(processes, join(dir, 'profiles'));
    const baseInput = {
      connection: {
        id: 'c-oc',
        version: 1,
        name: 'Fake OpenCode',
        kind: 'opencode' as const,
        executable: fakeBin,
        enabled: true,
        configStatus: 'passed' as const,
        catalogStatus: 'passed' as const,
        authStatus: 'passed' as const,
        identityEpoch: 1,
      },
      credentials: { apiKey: 'sk-oc-mock' },
      modelId: 'openai/oc-model',
      tools: [],
      sessionMode: 'resume_owned' as const,
      handle: 'oc-sess-42',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    // 1. Resumed session must send ONLY the latest user turn, not duplicated earlier history.
    const res = await opencode.run({
      ...baseInput,
      messages: [
        { role: 'system', content: 'You are Bot.' },
        { role: 'user', content: 'OLD_HISTORY_TURN_1' },
        { role: 'assistant', content: 'OLD_HISTORY_REPLY_1' },
        { role: 'user', content: 'LATEST_TURN_ONLY' },
      ],
    });
    assert.equal(res.text, 'resumed ok');
    const { readFileSync } = await import('node:fs');
    const logged = JSON.parse(readFileSync(promptLog, 'utf8')) as { text: string };
    assert.ok(logged.text.includes('LATEST_TURN_ONLY'));
    assert.equal(logged.text.includes('OLD_HISTORY_TURN_1'), false);

    // 2. Three no-progress compaction updates must trip MODEL_COMPACTION_LOOP.
    await assert.rejects(
      () =>
        opencode.run({
          ...baseInput,
          messages: [{ role: 'user', content: 'TRIGGER_COMPACT_LOOP' }],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_COMPACTION_LOOP',
    );
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: bots.prepare coalesces consecutive assistant turns and saveDirect re-enables disabled targets', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Coalesce Bot',
      role: 'Tests role alternation and memory re-enable.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({ botId: bot.id, title: 'Roles' }) as { id: string };

    // Turn 1 writes user + assistant.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-coal-1',
      text: 'Hello',
    }) as { runId: string };
    await h.waitRun(t1.runId);

    // Inject a second consecutive assistant message (as delegationWakeup does).
    const wakeRun = h.runtime.runs.start({
      requestId: 'req-coal-wake',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { instruction: 'Synthesize wakeup' },
      origin: { delegationWakeup: true },
    });
    await h.waitRun(wakeRun.id);

    // Turn 2 must coalesce the two consecutive assistant turns into a single assistant entry.
    let rolesSeen: string[] = [];
    h.setModel(async (execution) => {
      rolesSeen = execution.prepared.messages.map((m) => m.role);
      return { text: 'ok' };
    });
    const t2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-coal-2',
      text: 'Follow up',
    }) as { runId: string };
    await h.waitRun(t2.runId);
    assert.deepEqual(rolesSeen, ['system', 'user', 'assistant', 'user']);

    // saveDirect targeting a disabled AI-saved memory must re-enable it cleanly, and Undo disables it again.
    const created = h.domains.handlers['memory.save']({ botId: bot.id, text: 'Old rule' }) as {
      id: string;
      version: number;
    };
    const storedCreated = h.store.get<Item & { userEdited?: boolean }>('memories', created.id)!;
    h.store.put('memories', { ...storedCreated, userEdited: false });
    h.domains.handlers['memory.setEnabled']({
      botId: bot.id,
      id: created.id,
      expectedVersion: created.version,
      enabled: false,
    });
    let reenabledRes: Data = {};
    h.setModel(async (execution) => {
      reenabledRes = (await execution.callTool('att-re', 'c-re', 'propose_memory', {
        targetMemoryId: created.id,
        text: 'Refreshed active rule',
      })) as Data;
      return { text: 'Updated.' };
    });
    const t3 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-coal-3',
      text: 'Refresh old rule',
    }) as { runId: string };
    await h.waitRun(t3.runId);
    assert.equal(reenabledRes.saved, true);
    assert.equal(h.store.get<Item & { enabled: boolean }>('memories', created.id)?.enabled, true);
    h.domains.handlers['controlActions.undo']({ actionId: String(reenabledRes.controlActionId) });
    assert.equal(h.store.get<Item & { enabled: boolean }>('memories', created.id)?.enabled, false);
  } finally {
    await h.cleanup();
  }
});
