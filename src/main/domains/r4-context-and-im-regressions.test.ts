import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Run, type RunUsage } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createChannels } from '../channels';
import { sanitizeScheduledPushText } from '../channels/schedule-delivery-helpers';
import { createClaude } from '../models/claude';
import { claudeProfiles } from '../models/claude-profile';
import { resolveExecutionProfile } from '../models/execution-profile';
import { ChildProcesses } from '../models/process';
import { isContextOverflowErrorMessage, RunError } from '../models/types';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { executeAttachFile, resolveAuthorizedFileForExport } from './attach-file-tool';
import { createBotAutoCompactor } from './bots/auto-compaction';
import type { Bot, Message, Session } from './bots/types';
import { CacheExpiryCompactionScheduler } from './cache-expiry-compaction';
import { createDomains } from './index';
import { executeReadFile, executeReadImage } from './workspace/read-ops';
import { executeListFiles, executeSearchFiles } from './workspace/search-ops';
import { executeWorkspaceWrite } from './workspace/write-ops';

function makeExecution(overrides: {
  run: Partial<Run> & { id: string; request: Run['request'] };
  metadata?: Data;
}): Execution {
  return {
    run: {
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...overrides.run,
    },
    prepared: {
      messages: [],
      tools: [],
      sessionMode: 'resume_owned',
      metadata: overrides.metadata ?? {},
    },
    signal: new AbortController().signal,
  } as unknown as Execution;
}

test('CacheExpiryCompactionScheduler clears observed TTL on forgetBot and cancel while preserving it across beginTurn', () => {
  const now = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delayMs: number }>();

  const scheduler = new CacheExpiryCompactionScheduler({
    enabled: () => true,
    isSessionBusy: () => false,
    getSessionBudget: () => ({ usedTokens: 150_000, windowTokens: 200_000 }),
    getBotSessionIds: (botId) => (botId === 'bot-1' ? ['sess-unarmed'] : []),
    onCompact: () => {},
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delayMs: ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  const usage1h = { inputTokens: 150_000, cacheWrite1hTokens: 120_000 } as RunUsage;

  // 1. Same-model beginTurn disarms timer without wiping observed 1h TTL.
  scheduler.observeUsage('sess-1', usage1h, 'bot-1');
  scheduler.sessionIdle('bot-1', 'sess-1');
  assert.equal(timers.size, 1);
  scheduler.beginTurn('sess-1');
  assert.equal(timers.size, 0);
  assert.equal(scheduler.observedTtlMs('sess-1'), 60 * 60_000);
  scheduler.sessionIdle('bot-1', 'sess-1');
  assert.equal(timers.size, 1);

  // 2. Switching BOT model (forgetBot) clears BOTH armed timers AND observedTtlMs (including unarmed sessions).
  scheduler.observeUsage('sess-unarmed', usage1h);
  assert.equal(scheduler.observedTtlMs('sess-unarmed'), 60 * 60_000);
  scheduler.forgetBot('bot-1');
  assert.equal(timers.size, 0);
  assert.equal(scheduler.observedTtlMs('sess-1'), null);
  assert.equal(scheduler.observedTtlMs('sess-unarmed'), null);

  // Subsequent OpenAI/DeepSeek turn (no cacheWrite1hTokens) + sessionIdle MUST NOT re-arm a 54m timer.
  scheduler.observeUsage('sess-1', { inputTokens: 160_000, outputTokens: 500 } as RunUsage, 'bot-1');
  scheduler.sessionIdle('bot-1', 'sess-1');
  assert.equal(timers.size, 0);

  // 3. Explicit cancel(sessionId) clears both timer and observedTtlMs.
  scheduler.observeUsage('sess-2', usage1h, 'bot-2', 'sel-anth');
  scheduler.sessionIdle('bot-2', 'sess-2');
  assert.equal(timers.size, 1);
  scheduler.cancel('sess-2');
  assert.equal(timers.size, 0);
  assert.equal(scheduler.observedTtlMs('sess-2'), null);
  scheduler.sessionIdle('bot-2', 'sess-2');
  assert.equal(timers.size, 0);

  // 4. Changing effective selectionKey (e.g. global default switched without touching BOT record)
  //    clears observed 1h TTL and disarms any pending timer immediately.
  scheduler.observeUsage('sess-3', usage1h, 'bot-3', 'direct:conn-anth:claude-sonnet-4-5');
  scheduler.sessionIdle('bot-3', 'sess-3');
  assert.equal(timers.size, 1);
  assert.equal(scheduler.observedTtlMs('sess-3'), 60 * 60_000);
  scheduler.observeUsage(
    'sess-3',
    { inputTokens: 150_000, outputTokens: 200 } as RunUsage,
    'bot-3',
    'direct:conn-oai:gpt-5',
  );
  assert.equal(timers.size, 0);
  assert.equal(scheduler.observedTtlMs('sess-3'), null);
  scheduler.sessionIdle('bot-3', 'sess-3');
  assert.equal(timers.size, 0);

  scheduler.dispose();
});

test('conversations.editAndResend preserves steered predecessor across 1st, 2nd, and failed re-edits without pulling prior turns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-edit-steer-reedit-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const seenPrompts: string[] = [];
  let holdFirstTurn!: () => void;
  let releaseFirstTurn!: () => void;
  const firstTurnStarted = new Promise<void>((resolve) => {
    holdFirstTurn = resolve;
  });
  const firstTurnGate = new Promise<void>((resolve) => {
    releaseFirstTurn = resolve;
  });
  let failOnToken = '';

  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const userMessages = execution.prepared.messages.filter((m) => m.role === 'user');
      const lastUser = userMessages[userMessages.length - 1]?.content ?? '';
      seenPrompts.push(lastUser);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (lastUser.includes('INITIAL_PROMPT') && !lastUser.includes('STEER_EDIT')) {
        holdFirstTurn();
        await firstTurnGate;
      }
      if (failOnToken && lastUser.includes(failOnToken)) {
        execution.phase(attemptId, 'terminal');
        throw new HostError('MODEL_PROVIDER_FAILED');
      }
      execution.phase(attemptId, 'terminal');
      return { text: `REPLY:${lastUser}` };
    },
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'SteerBot', role: 'Helpful.' });
    // Prior settled turn that must NEVER be pulled into the steered turn.
    const priorTurn = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'prior-0',
      text: 'UNRELATED_PRIOR_TURN',
    });
    await runtime.runs.wait(priorTurn.runId);

    // Start U1 and record steered U2 on the same run R1 before R1 settles.
    const u1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: priorTurn.sessionId,
      requestId: 'u1',
      text: 'INITIAL_PROMPT',
    });
    await firstTurnStarted;

    const sessRow = store.get<Session>(STORE_TABLES.bot_sessions, u1.sessionId)!;
    const u2MessageId = 'msg-steered-u2';
    store.put<Message>(STORE_TABLES.messages, {
      id: u2MessageId,
      botId: bot.id,
      sessionId: u1.sessionId,
      seq: sessRow.nextSeq,
      role: 'user',
      text: 'STEER_ORIGINAL',
      runId: u1.runId,
      steered: true,
      createdAt: Date.now(),
    });
    store.put<Session>(STORE_TABLES.bot_sessions, { ...sessRow, nextSeq: sessRow.nextSeq + 1 });
    releaseFirstTurn();
    await runtime.runs.wait(u1.runId);

    // 1st edit of U2: must include INITIAL_PROMPT + STEER_EDIT_1.
    const edit1 = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: u1.sessionId,
      messageId: u2MessageId,
      requestId: 'edit-steer-1',
      text: 'STEER_EDIT_1',
    });
    await runtime.runs.wait(edit1.runId);
    const prompt1 = seenPrompts[seenPrompts.length - 1] ?? '';
    assert.match(prompt1, /INITIAL_PROMPT/);
    assert.match(prompt1, /STEER_EDIT_1/);
    assert.doesNotMatch(prompt1, /UNRELATED_PRIOR_TURN/);

    // 2nd edit of U2 (previously orphaned U1 because `steered` was deleted on 1st edit!).
    const edit2 = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: u1.sessionId,
      messageId: u2MessageId,
      requestId: 'edit-steer-2',
      text: 'STEER_EDIT_2',
    });
    await runtime.runs.wait(edit2.runId);
    const prompt2 = seenPrompts[seenPrompts.length - 1] ?? '';
    assert.match(prompt2, /INITIAL_PROMPT/, '2nd edit of previously steered message must retain U1 predecessor');
    assert.match(prompt2, /STEER_EDIT_2/);

    // 3rd edit fails -> 4th edit must STILL retain U1 predecessor.
    failOnToken = 'STEER_EDIT_3_FAIL';
    const edit3 = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: u1.sessionId,
      messageId: u2MessageId,
      requestId: 'edit-steer-3',
      text: 'STEER_EDIT_3_FAIL',
    });
    await runtime.runs.wait(edit3.runId);
    failOnToken = '';

    const edit4 = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: u1.sessionId,
      messageId: u2MessageId,
      requestId: 'edit-steer-4',
      text: 'STEER_EDIT_4',
    });
    await runtime.runs.wait(edit4.runId);
    const prompt4 = seenPrompts[seenPrompts.length - 1] ?? '';
    assert.match(prompt4, /INITIAL_PROMPT/, 're-edit after failed edit must still retain U1 predecessor');
    assert.match(prompt4, /STEER_EDIT_4/);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('auto-compaction runs warm-prefix affinity checks against global default model when bot.selection is undefined', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-global-default-affinity-'));
  const store = openWorkspace(root);
  try {
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-anthropic',
      version: 1,
      name: 'Anthropic',
      kind: 'anthropic',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-openai',
      version: 1,
      name: 'OpenAI',
      kind: 'openai',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put(STORE_TABLES.models, {
      id: 'm-anth',
      connectionId: 'conn-anthropic',
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-5',
      modelKey: 'anthropic/claude-sonnet-4-5',
      name: 'Claude Sonnet 4.5',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 200_000,
    });
    store.put(STORE_TABLES.models, {
      id: 'm-oai',
      connectionId: 'conn-openai',
      identityEpoch: 1,
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      name: 'GPT-5',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 200_000,
    });
    store.put(STORE_TABLES.model_settings, {
      id: 'bot-default',
      selection: { kind: 'direct', connectionId: 'conn-anthropic', modelId: 'claude-sonnet-4-5' },
    });

    const bot: Bot = {
      id: 'bot-global-def',
      version: 1,
      name: 'DefaultBot',
      role: 'Uses global default.',
      archived: false,
      historyEpoch: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const session: Session = {
      id: 'sess-global-def',
      version: 1,
      botId: bot.id,
      title: 'Chat',
      purpose: 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextSeq: 5,
      completedSeq: 4,
    };
    store.put(STORE_TABLES.bots, bot);
    store.put(STORE_TABLES.bot_sessions, session);

    const msgs: Message[] = [
      {
        id: 'm1',
        botId: bot.id,
        sessionId: session.id,
        seq: 1,
        role: 'user',
        text: 'First '.repeat(500),
        createdAt: 1001,
      },
      {
        id: 'm2',
        botId: bot.id,
        sessionId: session.id,
        seq: 2,
        role: 'assistant',
        text: 'Reply 1 '.repeat(500),
        createdAt: 1002,
      },
      {
        id: 'm3',
        botId: bot.id,
        sessionId: session.id,
        seq: 3,
        role: 'user',
        text: 'Second '.repeat(500),
        createdAt: 1003,
      },
      {
        id: 'm4',
        botId: bot.id,
        sessionId: session.id,
        seq: 4,
        role: 'assistant',
        text: 'Reply 2 '.repeat(500),
        createdAt: 1004,
      },
    ];
    for (const m of msgs) store.put(STORE_TABLES.messages, m);

    const seenWarmPrefixes: Array<unknown> = [];
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ epoch: 1, items: [], essentialItems: [], searchableCount: 0 }),
      sessionMessages: () => msgs,
      latestSessionReportedTokens: () => 180_000,
      writeMessage: (sess, role, body, fields) =>
        store.put<Message>(STORE_TABLES.messages, {
          id: `sys-${Date.now()}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: 99,
          role,
          text: body,
          createdAt: Date.now(),
          ...fields,
        }),
      getCompactionSummarizer: () => async (params) => {
        seenWarmPrefixes.push(params.warmPrefix);
        return 'Compact summary';
      },
    });

    compactor.recordWarmPrefixSnapshot(session.id, {
      botId: bot.id,
      compactionId: 'root',
      connectionId: 'conn-anthropic',
      modelId: 'claude-sonnet-4-5',
      promptCacheKey: 'cache-key-1',
      systemSegments: { stable: [], context: [], volatile: [] },
      messages: [
        { role: 'user', content: msgs[0]!.text, maxSeq: 1 },
        { role: 'assistant', content: msgs[1]!.text, maxSeq: 2 },
      ],
    });

    // User switches global default model in Settings from Anthropic to OpenAI while bot.selection stays undefined.
    store.put(STORE_TABLES.model_settings, {
      id: 'bot-default',
      selection: { kind: 'direct', connectionId: 'conn-openai', modelId: 'gpt-5' },
    });

    await compactor.runAutoCompactAsync(bot.id, session.id);
    assert.equal(seenWarmPrefixes.length, 1);
    assert.equal(
      seenWarmPrefixes[0],
      undefined,
      'changing global default model must invalidate stale warmPrefix and fall back to cold compaction',
    );
    compactor.dispose();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CONTEXT_OVERFLOW_RE matches Ollama/llama.cpp and Gemini/Vertex patterns, and Claude never lets event.text mask event.error', async () => {
  assert.equal(
    isContextOverflowErrorMessage('the request (5000 tokens) exceeds the available context size (4096 tokens)'),
    true,
  );
  assert.equal(isContextOverflowErrorMessage('llama.cpp error: context size exceeded'), true);
  assert.equal(
    isContextOverflowErrorMessage(
      'The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).',
    ),
    true,
  );

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-err-mask-'));
  const fakeCli = join(dir, 'fake-claude');
  const processes = new ChildProcesses();
  try {
    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Partial prose before failure...' } } }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: 'Partial prose before failure...',
    errors: ['Prompt is too long: input exceeds the maximum number of tokens'],
  }));
  process.exit(0);
});
`,
      'utf8',
    );
    chmodSync(fakeCli, 0o755);

    const claude = createClaude(processes, join(dir, 'profiles'), join(dir, 'local-claude'));
    await assert.rejects(
      () =>
        claude.run({
          connection: {
            id: 'c-claude-err',
            version: 1,
            name: 'Claude API',
            kind: 'claude',
            authMode: 'api-key',
            executable: fakeCli,
            enabled: true,
            configStatus: 'passed',
            catalogStatus: 'passed',
            authStatus: 'passed',
            identityEpoch: 1,
          },
          credentials: { apiKey: 'sk-ant-test' },
          modelId: 'claude-sonnet-5',
          tools: [],
          messages: [{ role: 'user', content: 'Hi' }],
          sessionMode: 'new_ephemeral',
          signal: new AbortController().signal,
          sent() {},
          accepted() {},
          delta() {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'deny' }),
        }),
      (err: unknown) => err instanceof RunError && err.code === 'MODEL_CONTEXT_OVERFLOW',
      'non-empty event.text must not mask context overflow in event.error',
    );

    // Error classification priority: explicit event.error takes precedence over unrelated prose in event.text!
    const fakeCliRefused = join(dir, 'fake-claude-refused');
    writeFileSync(
      fakeCliRefused,
      `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: 'Warning: prompt is too long in user notes',
    errors: ['invalid session id: sess-expired'],
  }));
  process.exit(0);
});
`,
      'utf8',
    );
    chmodSync(fakeCliRefused, 0o755);

    await assert.rejects(
      () =>
        claude.run({
          connection: {
            id: 'c-claude-refused',
            version: 1,
            name: 'Claude API',
            kind: 'claude',
            authMode: 'api-key',
            executable: fakeCliRefused,
            enabled: true,
            configStatus: 'passed',
            catalogStatus: 'passed',
            authStatus: 'passed',
            identityEpoch: 1,
          },
          credentials: { apiKey: 'sk-ant-test' },
          modelId: 'claude-sonnet-5',
          tools: [],
          messages: [{ role: 'user', content: 'Hi' }],
          sessionMode: 'new_ephemeral',
          signal: new AbortController().signal,
          sent() {},
          accepted() {},
          delta() {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'deny' }),
        }),
      (err: unknown) => err instanceof RunError && err.code === 'MODEL_SESSION_REFUSED',
      'explicit event.error classification must take priority over partial prose in event.text',
    );
  } finally {
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude authMode=local non-owner run stages minimal credential-only CLAUDE_CONFIG_DIR and never exposes Owner ~/.claude', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-local-iso-'));
  const fakeLocalHome = join(dir, 'owner-claude-home');
  const ws = join(dir, 'ws');
  const reportPath = join(dir, 'env-report.json');
  const fakeCli = join(dir, 'fake-claude');
  const processes = new ChildProcesses();
  try {
    mkdirSync(join(fakeLocalHome, 'projects'), { recursive: true });
    mkdirSync(join(fakeLocalHome, 'plugins'), { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(
      join(fakeLocalHome, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok-local-test' } }),
      'utf8',
    );
    writeFileSync(join(fakeLocalHome, 'projects', 'secret-transcript.jsonl'), '{"secret":"owner-only"}\n', 'utf8');
    writeFileSync(join(fakeLocalHome, 'history.jsonl'), '{"prompt":"private"}\n', 'utf8');
    writeFileSync(join(fakeLocalHome, 'CLAUDE.md'), '# Personal Owner Instructions\n', 'utf8');
    writeFileSync(join(fakeLocalHome, '.claude.json'), '{"projects":{}}\n', 'utf8');

    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const cfgDir = process.env.CLAUDE_CONFIG_DIR || '';
const entries = cfgDir && fs.existsSync(cfgDir) ? fs.readdirSync(cfgDir).sort() : [];
const creds = cfgDir && fs.existsSync(cfgDir + '/.credentials.json')
  ? fs.readFileSync(cfgDir + '/.credentials.json', 'utf8')
  : null;
fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ cfgDir, entries, creds }));
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Isolated OK' }));
  process.exit(0);
});
`,
      'utf8',
    );
    chmodSync(fakeCli, 0o755);

    const claude = createClaude(processes, join(dir, 'profiles'), fakeLocalHome);
    const nonOwnerProfile = resolveExecutionProfile({
      run: makeExecution({
        run: {
          id: 'run-local-non-owner',
          request: {
            requestId: 'req-local-non-owner',
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
            input: {},
          },
        },
      }).run,
      prepared: {
        messages: [],
        tools: [],
        sessionMode: 'resume_owned',
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: true,
    });

    const out = await claude.run({
      connection: {
        id: 'c-claude-local',
        version: 1,
        name: 'Local Claude',
        kind: 'claude',
        authMode: 'local',
        executable: fakeCli,
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: {},
      modelId: 'claude-sonnet-5',
      executionProfile: nonOwnerProfile,
      tools: [],
      messages: [{ role: 'user', content: 'Hello from guest' }],
      sessionMode: 'resume_owned',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });

    assert.equal(out.text, 'Isolated OK');
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      cfgDir: string;
      entries: string[];
      creds: string | null;
    };
    assert.ok(report.cfgDir && report.cfgDir !== fakeLocalHome, 'non-owner local run must not mount Owner ~/.claude');
    assert.deepEqual(report.entries, ['.credentials.json'], 'isolated config dir must contain ONLY .credentials.json');
    assert.ok(report.creds?.includes('tok-local-test'));
    assert.equal(existsSync(report.cfgDir), false, 'ephemeral isolated config dir must be cleaned up after run');
    assert.ok(readdirSync(fakeLocalHome).includes('CLAUDE.md'), 'Owner ~/.claude must remain untouched');

    // Non-owner authMode=api-key must ALSO receive an empty isolated CLAUDE_CONFIG_DIR (cleaned up on exit).
    const apiOut = await claude.run({
      connection: {
        id: 'c-claude-apikey',
        version: 1,
        name: 'API Key Claude',
        kind: 'claude',
        authMode: 'api-key',
        executable: fakeCli,
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: { apiKey: 'sk-ant-non-owner' },
      modelId: 'claude-sonnet-5',
      executionProfile: nonOwnerProfile,
      tools: [],
      messages: [{ role: 'user', content: 'Hello api-key guest' }],
      sessionMode: 'resume_owned',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });
    assert.equal(apiOut.text, 'Isolated OK');
    const apiReport = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      cfgDir: string;
      entries: string[];
      creds: string | null;
    };
    assert.ok(
      apiReport.cfgDir && apiReport.cfgDir !== fakeLocalHome,
      'non-owner api-key run must isolate CLAUDE_CONFIG_DIR',
    );
    assert.deepEqual(apiReport.entries, [], 'non-owner api-key isolated config dir must be empty');
    assert.equal(existsSync(apiReport.cfgDir), false, 'ephemeral api-key isolated config dir must be cleaned up');

    // prepareIsolatedConfigDir rejects symlinked and oversized .credentials.json via O_NOFOLLOW + fstat.
    const symlinkHome = join(dir, 'symlink-claude-home');
    const secretTarget = join(dir, 'outside-secret.txt');
    mkdirSync(symlinkHome, { recursive: true });
    writeFileSync(secretTarget, '{"secret":"must-never-be-copied"}', 'utf8');
    symlinkSync(secretTarget, join(symlinkHome, '.credentials.json'));
    const profiles = claudeProfiles(join(dir, 'profiles-sym'), symlinkHome);
    const symDest = join(dir, 'sym-dest');
    await profiles.prepareIsolatedConfigDir(
      {
        id: 'c-sym',
        version: 1,
        name: 'Symlink Local',
        kind: 'claude',
        authMode: 'local',
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      symDest,
    );
    assert.deepEqual(readdirSync(symDest), [], 'symlinked .credentials.json must never be followed or copied');

    const bigHome = join(dir, 'big-claude-home');
    mkdirSync(bigHome, { recursive: true });
    writeFileSync(join(bigHome, '.credentials.json'), 'x'.repeat(300 * 1024), 'utf8');
    const bigProfiles = claudeProfiles(join(dir, 'profiles-big'), bigHome);
    const bigDest = join(dir, 'big-dest');
    await bigProfiles.prepareIsolatedConfigDir(
      {
        id: 'c-big',
        version: 1,
        name: 'Big Local',
        kind: 'claude',
        authMode: 'local',
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      bigDest,
    );
    assert.deepEqual(readdirSync(bigDest), [], 'oversized (>256 KiB) .credentials.json must be rejected');
  } finally {
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeScheduledPushText preserves backticked code references while stripping bare/unquoted [[no-update]] markers cleanly', () => {
  const mkRun = (text: string, result?: Data): Run => ({
    id: 'r-san',
    request: {
      requestId: 'req-san',
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 's1' },
      input: {},
    },
    status: 'succeeded',
    lastSeq: 1,
    text,
    ...(result ? { result } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  assert.equal(sanitizeScheduledPushText(mkRun('[[no-update]]')), '');
  assert.equal(sanitizeScheduledPushText(mkRun('  [[no-update]] \n [[no-update]]  ')), '');
  assert.equal(sanitizeScheduledPushText(mkRun('Normal report', { noUpdate: true })), '');
  assert.equal(sanitizeScheduledPushText(mkRun('Normal report', { deferredToBriefing: true })), '');
  assert.equal(sanitizeScheduledPushText(mkRun('Daily summary [[no-update]] ready.')), 'Daily summary ready.');
  assert.equal(
    sanitizeScheduledPushText(mkRun('Return `[[no-update]]` when idle')),
    'Return `[[no-update]]` when idle',
  );
  assert.equal(sanitizeScheduledPushText(mkRun('Line 1\n\n[[no-update]]\n\n\nLine 2')), 'Line 1\n\nLine 2');
  assert.equal(
    sanitizeScheduledPushText(mkRun('Example:\n```\n[[no-update]]\n```')),
    'Example:\n```\n[[no-update]]\n```',
  );
});

test('channels onRunSettled skips noUpdate/deferredToBriefing/[[no-update]] and rolls back failed schedule pushes, while onAttentionCreated resolves Flow names and scheduled child approvals', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-channels-r4-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const sentTexts: Array<{ chatId: string; text: string }> = [];
  const sentApprovalCards: Array<{ chatId: string; executorName: string; sourceLabel?: string; attentionId: string }> =
    [];
  let failNextSend = false;

  try {
    store.put('bots', { id: 'bot-sched', name: 'Morning Bot', archived: false });
    store.put('flows', {
      id: 'flow-uuid-9999',
      name: 'Release Audit Flow',
      definition: { name: 'Release Audit Flow' },
      archived: false,
    });

    const channels = createChannels(
      store,
      runtime.runs,
      {
        get: async () => JSON.stringify({ botToken: 'tok-test' }),
        set: async () => {},
        remove: async () => {},
      },
      {
        submitBotMessage: () => ({ sessionId: 's1', messageId: 'm1', runId: 'r1' }),
        getAttention: (id) => ({ id, version: 1, runId: 'r1', kind: 'approval', status: 'pending', details: {} }),
        respondAttention: () => {},
      },
      () => ({
        supportsInteractiveCards: true,
        start: async () => ({}),
        stop: async () => {},
        sendText: async (chatId, text) => {
          if (failNextSend) {
            failNextSend = false;
            throw new Error('transient network error');
          }
          sentTexts.push({ chatId, text });
          return {};
        },
        sendApprovalCard: async (chatId, card) => {
          sentApprovalCards.push({
            chatId,
            executorName: card.executorName,
            sourceLabel: card.sourceLabel,
            attentionId: card.attentionId,
          });
          return { messageId: `card-${card.attentionId}` };
        },
      }),
    );

    const savedChannel = (await channels.handlers['channels.save']!({
      platform: 'telegram',
      name: 'Owner TG',
      enabled: true,
      credentials: { botToken: 'tok-test' },
      defaultBotId: 'bot-sched',
      ownerUserId: 'owner-u1',
      ownerDmChatId: 'dm-owner',
      pushSchedules: true,
      pushScheduleApprovals: true,
      pushFollowUps: true,
    })) as { id: string };
    await channels.startAll();

    const makeSchedRun = (id: string, text: string, result?: Data): Run => ({
      id,
      request: {
        requestId: `req-${id}`,
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sched-sess' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text,
      ...(result ? { result } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // 1. Suppress noUpdate, deferredToBriefing, and bare [[no-update]].
    channels.onRunSettled(makeSchedRun('r-noupdate', 'Nothing changed', { noUpdate: true }));
    channels.onRunSettled(makeSchedRun('r-deferred', 'Saved for digest', { deferredToBriefing: true }));
    channels.onRunSettled(makeSchedRun('r-marker', '  [[no-update]]  '));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentTexts.length, 0, 'noUpdate / deferredToBriefing / [[no-update]] must not push to IM');

    // 2. Transient send failure rolls back claim so retry succeeds and then deduplicates.
    failNextSend = true;
    const retryableRun = makeSchedRun('r-transient', 'Daily summary [[no-update]] ready.');
    channels.onRunSettled(retryableRun);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentTexts.length, 0);

    channels.onRunSettled(retryableRun);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0]!.chatId, 'dm-owner');
    assert.doesNotMatch(sentTexts[0]!.text, /\[\[no-update\]\]/i);
    assert.match(sentTexts[0]!.text, /Daily summary\s+ready\./);

    // Already delivered -> duplicate callback is ignored.
    channels.onRunSettled(retryableRun);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentTexts.length, 1);

    // 3. Child Flow approval in channel-originated run displays Flow name (not UUID).
    const channelChildFlowRun: Run = {
      id: 'run-ch-child-flow',
      request: {
        requestId: 'req-ch-child-flow',
        trigger: 'object_call',
        executor: { kind: 'flow', id: 'flow-uuid-9999' },
        target: { flowId: 'flow-uuid-9999' },
        input: {},
        origin: { kind: 'channel', channelId: savedChannel.id, chatId: 'dm-owner', chatType: 'dm', isOwner: true },
      },
      status: 'waiting_approval',
      lastSeq: 1,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put('runs', channelChildFlowRun);
    channels.onAttentionCreated({
      id: 'att-ch-flow',
      runId: channelChildFlowRun.id,
      kind: 'approval',
      details: { toolName: 'run_shell', argumentSummary: 'echo hi' },
    });
    await new Promise((r) => setTimeout(r, 20));

    // 4. Scheduled BOT -> child Flow object_call approval forwards via ancestor lineage & displays Flow name!
    const schedRootRun: Run = {
      id: 'run-sched-root',
      request: {
        requestId: 'req-sched-root',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sched-sess' },
        input: {},
      },
      status: 'running',
      lastSeq: 1,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const schedChildFlowRun: Run = {
      id: 'run-sched-child-flow',
      request: {
        requestId: 'req-sched-child-flow',
        trigger: 'object_call',
        parentRunId: schedRootRun.id,
        executor: { kind: 'flow', id: 'flow-uuid-9999' },
        target: { flowId: 'flow-uuid-9999' },
        input: {},
      },
      status: 'waiting_approval',
      lastSeq: 1,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put('runs', schedRootRun);
    store.put('runs', schedChildFlowRun);
    channels.onAttentionCreated({
      id: 'att-sched-child-flow',
      runId: schedChildFlowRun.id,
      kind: 'approval',
      details: {
        toolName: 'run_shell',
        argumentSummary: 'deploy check',
        parentRunId: schedRootRun.id,
        rootRunId: schedRootRun.id,
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(sentApprovalCards.length, 2);
    assert.equal(sentApprovalCards[0]!.executorName, 'Release Audit Flow');
    assert.equal(sentApprovalCards[1]!.attentionId, 'att-sched-child-flow');
    assert.equal(sentApprovalCards[1]!.executorName, 'Release Audit Flow');
    assert.match(sentApprovalCards[1]!.sourceLabel ?? '', /\(Scheduled\)/);

    await channels.close();
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('N-22: isGroupChannel and nonOwnerRun never inject priorSessionViews, raw host paths, or run_shell/create_skill hints into prompt or runReadFilePaths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-n22-prior-att-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const capturedPrepared: Array<{ prompt: string; runReadFilePaths: unknown; sessionMode: string }> = [];

  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const userMsgs = execution.prepared.messages.filter((m) => m.role === 'user');
      capturedPrepared.push({
        prompt: userMsgs.map((m) => m.content).join('\n'),
        runReadFilePaths: execution.prepared.metadata?.runReadFilePaths,
        sessionMode: execution.prepared.sessionMode,
      });
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.phase(attemptId, 'terminal');
      return { text: 'OK' };
    },
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'PrivacyBot', role: 'Helpful.' });
    const member = aclStore.savePrincipal({
      displayName: 'Guest Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { memoryAccess: 'none', workspaceBrowseAndDiff: false, allowHostMcpAndCua: false },
    });

    const sharedSession = await invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      visibility: 'shared',
    });

    // Owner uploads a ZIP attachment in Turn 1 of the shared session.
    const zipAtt = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: bot.id,
      name: 'bundle.zip',
      mimeType: 'application/zip',
      base64: Buffer.from('PK\x03\x04fake-zip-bytes').toString('base64'),
    });
    const turn1 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sharedSession.id,
      requestId: 'owner-turn-1',
      text: 'Owner uploaded bundle',
      attachmentIds: [zipAtt.id],
    });
    await runtime.runs.wait(turn1.runId);

    // Turn 2: Non-owner remote member chats in the same shared session -> zero prior host paths or hints!
    const guestTurn = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sharedSession.id,
      requestId: 'guest-turn-2',
      text: 'Guest follow up',
      origin: { kind: 'remote_mobile', principalId: member.id },
    });
    await runtime.runs.wait(guestTurn.runId);

    // Turn 3: External IM group channel turn -> zero prior host paths or hints!
    const groupTurn = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sharedSession.id,
      requestId: 'group-turn-3',
      text: 'Group follow up',
      origin: { kind: 'channel', channelId: 'ch-1', chatId: 'grp-1', chatType: 'group', isOwner: true },
    });
    await runtime.runs.wait(groupTurn.runId);

    assert.equal(capturedPrepared.length, 3);
    // Owner Turn 1 had runReadFilePaths populated.
    assert.ok(Array.isArray(capturedPrepared[0]!.runReadFilePaths));
    // Guest Turn 2 and Group Turn 3 MUST NOT leak prior host paths, run_shell/create_skill hints, or runReadFilePaths!
    for (const [label, cap] of [
      ['nonOwnerRun', capturedPrepared[1]!],
      ['isGroupChannel', capturedPrepared[2]!],
    ] as const) {
      assert.equal(cap.sessionMode, 'new_ephemeral', `${label} must use new_ephemeral sessionMode`);
      assert.equal(cap.runReadFilePaths, undefined, `${label} must not receive prior session runReadFilePaths`);
      assert.doesNotMatch(
        cap.prompt,
        /Earlier attachments in this session/i,
        `${label} must not inject priorSessionViews`,
      );
      assert.doesNotMatch(cap.prompt, /read-only path:/i, `${label} must not leak raw host attachment paths`);
      assert.doesNotMatch(cap.prompt, /create_skill/i, `${label} must not inject create_skill hints`);
      assert.doesNotMatch(cap.prompt, /run_shell/i, `${label} must not inject run_shell hints`);
      assert.doesNotMatch(cap.prompt, /attachment-views/i, `${label} must not leak host attachment-views path`);
    }
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('N-41: external IM group chats and unapproved external-workspace paths enforce approval before existence/substring checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-n41-oracle-'));
  const dataRoot = join(root, 'data');
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, 'present.txt'), 'TOP_SECRET_TOKEN=alpha\n', 'utf8');
  writeFileSync(join(ws, '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(join(outside, 'ext-secret.txt'), 'OUTSIDE_SECRET=omega\n', 'utf8');

  const store = openWorkspace(dataRoot);
  try {
    store.put('bots', {
      id: 'bot-n41',
      version: 1,
      name: 'OracleBot',
      role: 'Test',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });

    const groupExec = makeExecution({
      run: {
        id: 'run-group',
        request: {
          requestId: 'req-group',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-n41' },
          target: { sessionId: 'sess-g' },
          input: {},
          origin: { kind: 'channel', channelId: 'ch-1', chatId: 'grp-1', chatType: 'group', isOwner: true },
        },
      },
    });
    const ownerExec = makeExecution({
      run: {
        id: 'run-owner',
        request: {
          requestId: 'req-owner',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-n41' },
          target: { sessionId: 'sess-o' },
          input: {},
        },
      },
    });

    const denyApproval = async () => {
      throw new HostError('TOOL_APPROVAL_DENIED');
    };

    // 1. Group read_file / read_image / list_files / search_files / attach_file:
    //    existing vs missing vs sensitive targets ALL reject with TOOL_APPROVAL_DENIED before probing fs.
    for (const candidatePath of ['present.txt', 'missing-file.txt', '.env']) {
      await assert.rejects(
        () =>
          executeReadFile(store, groupExec, [], { path: candidatePath }, undefined, dataRoot, {
            approveRead: denyApproval,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        `group read_file(${candidatePath}) must gate approval before existence/sensitivity checks`,
      );
      await assert.rejects(
        () =>
          executeReadImage(store, groupExec, [], { path: candidatePath }, undefined, dataRoot, [], {
            approveRead: denyApproval,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        `group read_image(${candidatePath}) must gate approval before existence checks`,
      );
      await assert.rejects(
        () =>
          executeAttachFile({
            store,
            execution: groupExec,
            activeGrants: [],
            rawInput: { path: candidatePath },
            dataRoot,
            stageRunAttachment: () => {
              throw new Error('must not stage before approval');
            },
            approveRead: denyApproval,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        `group attach_file(${candidatePath}) must gate approval before stat/realpath`,
      );
    }
    for (const dirTarget of ['present.txt', 'missing-dir']) {
      await assert.rejects(
        () =>
          executeListFiles(store, groupExec, [], { directory: dirTarget }, undefined, dataRoot, {
            approveRead: denyApproval,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        `group list_files(${dirTarget}) must gate approval before stat/isDirectory`,
      );
      await assert.rejects(
        () =>
          executeSearchFiles(store, groupExec, [], { query: 'SECRET', path: dirTarget }, dataRoot, undefined, {
            approveRead: denyApproval,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        `group search_files(${dirTarget}) must gate approval before realpath`,
      );
    }

    // 2. Group edit_file fails closed uniformly with TOOL_NOT_AVAILABLE (zero existence/substring oracle).
    for (const [pathVal, oldText] of [
      ['present.txt', 'TOP_SECRET_TOKEN'],
      ['present.txt', 'WRONG_GUESS_STRING'],
      ['does-not-exist.txt', 'ANYTHING'],
    ] as const) {
      await assert.rejects(
        () =>
          executeWorkspaceWrite(
            store,
            groupExec,
            'edit_file',
            { path: pathVal, oldText, newText: 'replaced' },
            () => {},
            denyApproval,
            undefined,
            undefined,
            dataRoot,
          ),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
        `group edit_file(${pathVal}, ${oldText}) must fail closed uniformly without existence/substring oracle`,
      );
    }

    // 3. Unapproved external-workspace edit_file: existing + matching, existing + non-matching, and missing ALL hit approveWrite first!
    for (const [extPath, oldText] of [
      [join(outside, 'ext-secret.txt'), 'OUTSIDE_SECRET'],
      [join(outside, 'ext-secret.txt'), 'WRONG_SUBSTRING'],
      [join(outside, 'ext-missing.txt'), 'ANYTHING'],
    ] as const) {
      await assert.rejects(
        () =>
          executeWorkspaceWrite(
            store,
            ownerExec,
            'edit_file',
            { path: extPath, oldText, newText: 'patched' },
            () => {},
            denyApproval,
            undefined,
            undefined,
            dataRoot,
          ),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
        `external edit_file(${extPath}, ${oldText}) must request approval before probing existence or substring`,
      );
    }

    // 4. Unapproved external-workspace read_file / search_files / list_files / attach_file converge missing vs existing to TOOL_PERMISSION_REQUIRED.
    for (const extPath of [join(outside, 'ext-secret.txt'), join(outside, 'ext-missing.txt')]) {
      await assert.rejects(
        () => executeReadFile(store, ownerExec, [], { path: extPath }, undefined, dataRoot),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
        `unapproved external read_file(${extPath}) must converge to TOOL_PERMISSION_REQUIRED`,
      );
      await assert.rejects(
        () => executeSearchFiles(store, ownerExec, [], { query: 'SECRET', path: extPath }, dataRoot),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
        `unapproved external search_files(${extPath}) must converge to TOOL_PERMISSION_REQUIRED`,
      );
      await assert.rejects(
        () => executeListFiles(store, ownerExec, [], { directory: extPath }, undefined, dataRoot),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
        `unapproved external list_files(${extPath}) must converge to TOOL_PERMISSION_REQUIRED`,
      );
      await assert.rejects(
        () => resolveAuthorizedFileForExport(store, ownerExec, [], extPath, undefined, dataRoot),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
        `unapproved external attach_file(${extPath}) must converge to TOOL_PERMISSION_REQUIRED`,
      );
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
