import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Execution, type Run } from '../../shared/host';
import { renderSystemSegments } from '../context/segments';
import { computeHarnessSessionKey } from '../context/session-keys';
import { createHostCompactionSummarizer } from '../core/host/compaction-summarizer';
import { createClaude } from '../models/claude';
import { dispatch } from '../models/dispatch';
import { createModels } from '../models/index';
import { ChildProcesses } from '../models/process';
import type { Connection, Kind, Model, OwnedSession, Runtime, RuntimeCompactionInput, Secrets } from '../models/types';
import { openWorkspace } from '../storage/sqlite';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { createBotRunLifecycle } from './bots/run-lifecycle';
import { computeBotContextFingerprint, type Bot, type Message, type Session } from './bots/types';
import { appendContextFingerprintStamp, replayContextFingerprint } from './common';
import { latestCompaction } from './context';

function memorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

function makeMessages(botId: string, sessionId: string): Message[] {
  return Array.from({ length: 6 }, (_, i) => ({
    id: `${sessionId}-m${i + 1}`,
    botId,
    sessionId,
    seq: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Conversation turn ${i + 1} discussing project architecture, release steps, deployment checks, database schema invariants, and verification details across multiple modules and workspaces.`,
    createdAt: i + 1,
  }));
}

test('P1-A: native_cli warm compaction executes through createModels + summarizer and advances harness_sessions fingerprint in place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-native-compact-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  const compactCalls: RuntimeCompactionInput[] = [];
  const stubCodexRuntime: Runtime = {
    tools: true,
    async run() {
      throw new Error('cold run should not be called when native compaction succeeds');
    },
    async compactSession(input) {
      compactCalls.push(input);
      return {
        status: 'compacted',
        summary: 'Native Codex thread compacted: retained deployment rules and open verification items.',
        updatedHandle: 'acct-1:v2:thread-rotated-42',
        usage: { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 120 },
      };
    },
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes: { codex: stubCodexRuntime },
  });
  try {
    const bot: Bot = {
      id: 'bot-codex',
      name: 'Codex Bot',
      role: 'Engineer',
      version: 2,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-codex', modelId: 'gpt-5.4' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-codex-1',
      version: 1,
      botId: bot.id,
      title: 'Codex Chat',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 3,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', {
      id: 'conn-codex',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'local',
      accountFingerprint: 'acct-1',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    const initialFingerprint = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      compactionId: undefined,
      planMode: false,
    });
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-codex',
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      fingerprint: initialFingerprint,
      handle: 'acct-1:v2:thread-initial-1',
    });

    const summarizer = createHostCompactionSummarizer(models);
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 110_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer: () => summarizer,
    });

    await compactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });

    assert.equal(compactCalls.length, 1);
    assert.equal(compactCalls[0]!.handle, 'acct-1:v2:thread-initial-1');
    assert.equal(compactCalls[0]!.modelId, 'gpt-5.4');

    const latest = latestCompaction(store, bot.id, session.id);
    assert.ok(latest, 'compaction record should be persisted');
    assert.equal(latest.nativeInPlace, true);
    assert.match(latest.summary, /Native Codex thread compacted/);

    const updatedOwned = store.get<OwnedSession>('harness_sessions', harnessKey);
    assert.ok(updatedOwned, 'owned session must remain intact');
    assert.equal(updatedOwned.handle, 'acct-1:v2:thread-rotated-42');
    const expectedNextFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      compactionId: latest.id,
      planMode: false,
    });
    assert.equal(updatedOwned.fingerprint, expectedNextFp);
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A: native_cli compaction falls back transparently to cold host summary when native compaction fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-fallback-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  let coldExecuted = 0;
  const stubClaudeRuntime: Runtime = {
    tools: true,
    async run(input) {
      coldExecuted += 1;
      input.sent();
      input.accepted();
      return { text: 'Cold summary fallback preserving all critical tasks, files, and user constraints cleanly.' };
    },
    async compactSession() {
      return { status: 'failed', reason: 'cli_timeout' };
    },
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes: { claude: stubClaudeRuntime },
  });
  try {
    const bot: Bot = {
      id: 'bot-claude-fb',
      name: 'Claude Bot',
      role: 'Engineer',
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-claude', modelId: 'claude-sonnet-5' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-claude-fb',
      version: 1,
      botId: bot.id,
      title: 'Claude Fallback',
      visibility: 'private',
      purpose: 'chat',
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', {
      id: 'conn-claude',
      version: 1,
      name: 'Claude',
      kind: 'claude',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      secretId: 'sec-claude',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put('models', {
      id: 'conn-claude:claude-sonnet-5',
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-5',
      modelKey: 'anthropic/claude-sonnet-5',
      name: 'Claude Sonnet 5',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: ['low', 'medium', 'high'],
      contextWindow: 1_000_000,
    });
    await secrets.set('sec-claude', JSON.stringify({ apiKey: 'sk-ant-test' }));
    const initialFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: 0,
      compactionId: undefined,
      planMode: false,
    });
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-5',
      fingerprint: initialFp,
      handle: 'claude-sess-1',
    });

    const summarizer = createHostCompactionSummarizer(models);
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 850_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer: () => summarizer,
    });

    await compactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });

    assert.equal(coldExecuted, 1, 'should transparently fall back to cold host summary');
    const latest = latestCompaction(store, bot.id, session.id);
    assert.ok(latest);
    assert.equal(latest.nativeInPlace, undefined);
    assert.match(latest.summary, /Cold summary fallback/);
    // Owned session fingerprint remains at old value so next turn safely rotates rather than resuming uncompacted handle.
    assert.equal(store.get<OwnedSession>('harness_sessions', harnessKey)?.fingerprint, initialFp);
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A: claude runtime compactSession executes /compact via claude-sdk-worker with tools disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-claude-worker-'));
  const processes = new ChildProcesses();
  try {
    const fakeSdkPath = join(dir, 'fake-claude-sdk.mjs');
    writeFileSync(
      fakeSdkPath,
      [
        'export async function* query({ prompt, options }) {',
        '  let receivedPrompt = "";',
        '  for await (const msg of prompt) {',
        '    receivedPrompt = msg?.message?.content ?? "";',
        '  }',
        '  if (options.persistSession !== true || options.resume !== "sess-orig-1") {',
        '    throw new Error("missing resume/persistSession");',
        '  }',
        '  if (!Array.isArray(options.tools) || options.tools.length !== 0 || options.strictMcpConfig !== true) {',
        '    throw new Error("tools/strictMcpConfig not isolated");',
        '  }',
        '  yield { type: "system", subtype: "init", session_id: "sess-compacted-2" };',
        '  yield { type: "system", subtype: "compact_boundary" };',
        '  yield { type: "result", subtype: "success", is_error: false, result: `Compacted via ${receivedPrompt}`, usage: { input_tokens: 500, cache_read_input_tokens: 450, output_tokens: 80 } };',
        '}',
      ].join('\n'),
      'utf8',
    );

    const claude = createClaude(processes, join(dir, 'profiles'));
    const result = await claude.compactSession!({
      connection: {
        id: 'conn-c1',
        version: 1,
        name: 'Claude API',
        kind: 'claude',
        enabled: true,
        identityEpoch: 1,
        authMode: 'api-key',
        executable: fakeSdkPath,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'claude-sonnet-5',
      handle: 'sess-orig-1',
      credentials: { apiKey: 'sk-ant-test-key' },
      instructions: 'preserve release checklist',
      signal: AbortSignal.timeout(15_000),
    });

    assert.equal(result.status, 'compacted');
    assert.equal(result.updatedHandle, 'sess-compacted-2');
    assert.equal(result.summary, 'Compacted via /compact preserve release checklist');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A CR regressions: decorator stamps replay across compaction, Claude enforces cwd + compactBoundarySeen, and non-owner / concurrent mutations stay safe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-cr-reg-'));
  const processes = new ChildProcesses();
  const store = openWorkspace(dir);
  try {
    // 1. Decorator stamp replay keeps Turn 2 contextFingerprint byte-identical to post-compaction harness_sessions.fingerprint
    const bot: Bot = {
      id: 'bot-cr-1',
      version: 1,
      name: 'Ops',
      role: 'ops',
      workspacePath: join(dir, 'project-ws'),
      selection: { kind: 'direct', connectionId: 'conn-claude', modelId: 'claude-sonnet-5' },
      historyEpoch: 0,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-cr-1',
      version: 1,
      botId: bot.id,
      title: 'Owner Chat',
      purpose: 'chat',
      ownerPrincipalId: 'owner',
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      nextSeq: 10,
      completedSeq: 9,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', {
      id: 'conn-claude',
      version: 1,
      name: 'Claude',
      kind: 'claude',
      enabled: true,
      identityEpoch: 1,
    });

    const baseFp1 = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: 0,
      compactionId: undefined,
      planMode: false,
    });
    const turn1Prepared: { contextFingerprint?: string; metadata?: Record<string, unknown> } = {
      contextFingerprint: baseFp1,
      metadata: {},
    };
    appendContextFingerprintStamp(turn1Prepared, [['skill-a'], 'skill-digest-1']);
    appendContextFingerprintStamp(turn1Prepared, [['read_file', 'write_file'], ['defer-1'], 'auth-1']);

    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-5',
      fingerprint: turn1Prepared.contextFingerprint!,
      decoratorStamps: turn1Prepared.metadata?.contextFingerprintStamps as string[],
      cwd: bot.workspacePath,
      handle: 'claude-sess-cr-1',
    });

    let seenCwd: string | undefined;
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 850_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer:
        () =>
        async ({ nativeTarget, onNativeCompacted }) => {
          seenCwd = nativeTarget?.cwd;
          onNativeCompacted?.({ usage: { contextTokens: 12_000, inputTokens: 85_000, totalTokens: 85_500 } });
          return 'Compacted in-place with usage.';
        },
    });

    await compactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });
    assert.equal(seenCwd, bot.workspacePath, 'nativeTarget must carry persisted workspace cwd');

    const latest = latestCompaction(store, bot.id, session.id);
    assert.ok(latest);
    assert.equal(latest.afterTokens, 12_000, 'native compaction must persist reported post-compaction token count');

    // Simulate Turn 2 decorated identically with skills + tools
    const baseFp2 = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: 0,
      compactionId: latest.id,
      planMode: false,
    });
    const turn2Prepared: { contextFingerprint?: string; metadata?: Record<string, unknown> } = {
      contextFingerprint: baseFp2,
      metadata: {},
    };
    appendContextFingerprintStamp(turn2Prepared, [['skill-a'], 'skill-digest-1']);
    appendContextFingerprintStamp(turn2Prepared, [['read_file', 'write_file'], ['defer-1'], 'auth-1']);

    const ownedAfter = store.get<OwnedSession>('harness_sessions', harnessKey);
    assert.equal(
      ownedAfter?.fingerprint,
      turn2Prepared.contextFingerprint,
      'post-compaction harness_sessions.fingerprint must match decorated Turn 2 contextFingerprint for resume_owned',
    );
    assert.equal(replayContextFingerprint(baseFp2, ownedAfter?.decoratorStamps), turn2Prepared.contextFingerprint);

    // 2. Non-owner private session never receives nativeTarget
    const guestSession: Session = {
      ...session,
      id: 'sess-guest-1',
      ownerPrincipalId: 'member:alice',
    };
    store.put('bot_sessions', guestSession);
    store.put<OwnedSession>('harness_sessions', {
      id: computeHarnessSessionKey(bot.id, guestSession.id),
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-5',
      fingerprint: 'fp-guest',
      handle: 'handle-guest',
    });
    let guestSawNativeTarget = false;
    const guestCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 850_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer:
        () =>
        async ({ nativeTarget }) => {
          if (nativeTarget) guestSawNativeTarget = true;
          return 'Cold fallback for guest.';
        },
    });
    await guestCompactor.runAutoCompactAsync(bot.id, guestSession.id, { preExpiry: true });
    assert.equal(guestSawNativeTarget, false, 'non-owner private session must not invoke native compaction');

    // 3. Claude worker passes cwd and rejects missing compact_boundary even when result.subtype === 'success'
    const noBoundarySdk = join(dir, 'fake-claude-no-boundary.mjs');
    const customCwd = join(dir, 'real-project-cwd');
    writeFileSync(
      noBoundarySdk,
      [
        'export async function* query({ options }) {',
        `  if (options.cwd !== ${JSON.stringify(customCwd)}) throw new Error("cwd mismatch: " + options.cwd);`,
        '  yield { type: "system", subtype: "init", session_id: "sess-no-boundary" };',
        '  yield { type: "result", subtype: "success", is_error: false, result: "Normal reply without compacting" };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const claude = createClaude(processes, join(dir, 'profiles-nb'));
    const nbResult = await claude.compactSession!({
      connection: {
        id: 'conn-c-nb',
        version: 1,
        name: 'Claude API',
        kind: 'claude',
        enabled: true,
        identityEpoch: 1,
        authMode: 'api-key',
        executable: noBoundarySdk,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'claude-sonnet-5',
      handle: 'sess-orig-nb',
      cwd: customCwd,
      credentials: { apiKey: 'sk-ant-test-key' },
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(nbResult.status, 'failed');
    assert.equal(nbResult.reason, 'compact_boundary_missing');
  } finally {
    await processes.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T4-CACHE-02: Native CLI in-place compaction keeps next-turn SystemSegments byte-identical and injects fallbackCompactionSummary on handle loss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-cache-02-'));
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'AGENTS.md'), '# Workspace Rules\nInitial rule v1.\n', 'utf8');
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  const stubCodexRuntime: Runtime = {
    tools: true,
    async run(input) {
      input.sent();
      input.accepted();
      return { text: 'ok' };
    },
    async compactSession() {
      return {
        status: 'compacted',
        summary: 'Native summary: completed phase 1 architecture.',
        updatedHandle: 'acct-1:v2:thread-compacted',
      };
    },
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes: { codex: stubCodexRuntime },
  });
  try {
    const bot: Bot = {
      id: 'bot-native-prefix',
      name: 'Native Prefix Bot',
      role: 'Engineer',
      workspacePath: wsDir,
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-codex-np', modelId: 'gpt-5.4' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-native-prefix',
      version: 1,
      botId: bot.id,
      title: 'Native Prefix Chat',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 0,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const conn: Connection = {
      id: 'conn-codex-np',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'local',
      accountFingerprint: 'acct-1',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const model: Model = {
      id: 'conn-codex-np:gpt-5.4',
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', conn);
    store.put('models', model);

    let memoryEpoch = 1;
    let reportedTokens = 20_000;
    let memoryItems = [{ id: 'mem-1', botId: bot.id, text: 'Prefer strict types', createdAt: 1, updatedAt: 1 }];
    const msgs: Message[] = makeMessages(bot.id, session.id);
    const writeMessage = (sess: Session, role: Message['role'], body: string, fields?: Partial<Message>): Message => {
      const nextSeq = (msgs[msgs.length - 1]?.seq ?? 0) + 1;
      const row: Message = {
        id: fields?.id ?? `msg-${nextSeq}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: nextSeq,
        role,
        text: body,
        createdAt: nextSeq,
        ...fields,
      };
      msgs.push(row);
      return row;
    };

    const autoCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: memoryItems, essentialItems: memoryItems, epoch: memoryEpoch, searchableCount: 0 }),
      sessionMessages: () => msgs,
      latestSessionReportedTokens: () => reportedTokens,
      writeMessage,
      getCompactionSummarizer: () => createHostCompactionSummarizer(models),
    });
    const lifecycle = createBotRunLifecycle({
      store,
      memory: () => ({ items: memoryItems, essentialItems: memoryItems, epoch: memoryEpoch, searchableCount: 0 }),
      getActiveBot: () => store.get<Bot>('bots', bot.id)!,
      getSession: () => store.get<Session>('bot_sessions', session.id)!,
      sessionMessages: () => msgs,
      writeMessage,
      autoCompactor,
      scheduleDigests: {
        appendScheduleDigest: () => ({ id: 'd', botId: bot.id, title: '', summary: '', runId: '', createdAt: 0 }),
        listUnreadScheduleDigests: () => [],
        markScheduleDigestsConsumed: () => {},
      },
    });

    // Turn 1: establishes frozen snapshots + owned native CLI handle.
    const u1 = writeMessage(session, 'user', 'Turn before compact');
    const run1: Run = {
      id: 'run-np-1',
      request: {
        requestId: 'req-np-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: u1.text, messageId: u1.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const prep1 = await lifecycle.prepare(run1);
    const preCompactSystem = renderSystemSegments(prep1.systemSegments!);
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      fingerprint: prep1.contextFingerprint!,
      handle: 'acct-1:v2:thread-initial',
    });
    lifecycle.settle({ ...run1, status: 'succeeded', text: 'Ack 1' }, prep1);

    // Mutate memory & AGENTS.md, then run native in-place compaction.
    reportedTokens = 110_000;
    memoryEpoch = 2;
    memoryItems = [
      ...memoryItems,
      { id: 'mem-2', botId: bot.id, text: 'Always run tests', createdAt: 2, updatedAt: 2 },
    ];
    writeFileSync(join(wsDir, 'AGENTS.md'), '# Workspace Rules\nUpdated rule v2.\n', 'utf8');
    await autoCompactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });

    const latest = latestCompaction(store, bot.id, session.id);
    assert.equal(latest?.nativeInPlace, true);
    assert.equal(latest?.inheritedSnapshotKey, 'root');

    // Turn 2: next turn MUST have byte-identical SystemSegments (no compaction_summary, no snapshot refreeze).
    const u2 = writeMessage(session, 'user', 'Turn right after native compact');
    const run2: Run = {
      id: 'run-np-2',
      request: {
        requestId: 'req-np-2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: u2.text, messageId: u2.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 2000,
      updatedAt: 2000,
    };
    const prep2 = await lifecycle.prepare(run2);
    const postCompactSystem = renderSystemSegments(prep2.systemSegments!);
    assert.equal(
      postCompactSystem,
      preCompactSystem,
      'Native CLI in-place compaction must keep SystemSegments byte-identical on next turn',
    );
    assert.equal(postCompactSystem.includes('Native summary: completed phase 1 architecture.'), false);
    assert.equal(typeof prep2.metadata?.fallbackCompactionSummary, 'string');
    // Mid-session memory/AGENTS.md changes must flow via <turn-context> in user message instead.
    const lastUser2 = prep2.messages[prep2.messages.length - 1]!.content;
    assert.match(lastUser2, /<turn-context>/u);

    // Simulate handle loss before dispatch -> dispatch.ts must automatically inject fallbackCompactionSummary!
    store.remove('harness_sessions', harnessKey);
    const capturedSystems: string[] = [];
    const capturingCodex: Runtime = {
      tools: true,
      async run(input) {
        capturedSystems.push(input.messages.find((m) => m.role === 'system')?.content ?? '');
        input.sent();
        input.accepted();
        return { text: 'Cold recovered' };
      },
    };
    const unused: Runtime = {
      tools: true,
      async run() {
        throw new Error('unused');
      },
    };
    const runtimes: Record<Kind, Runtime> = {
      codex: capturingCodex,
      claude: unused,
      pi: unused,
      opencode: unused,
      antigravity: unused,
      'acp-plugin': unused,
    };
    const exec: Execution = {
      run: run2,
      prepared: prep2,
      signal: new AbortController().signal,
      attempt: () => 'att-cold',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    };
    await dispatch(store, secrets, runtimes, exec);
    assert.equal(capturedSystems.length, 1);
    assert.match(
      capturedSystems[0]!,
      /Native summary: completed phase 1 architecture\./u,
      'Cold fallback when owned CLI handle is missing must inject fallbackCompactionSummary',
    );
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T4-CACHE-03: manual compact reuses native CLI / warmPrefix paths and rejects concurrent session.historyEpoch mutations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-cache-03-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  let nativeCalls = 0;
  const stubCodex: Runtime = {
    tools: true,
    async run() {
      throw new Error('cold run not expected');
    },
    async compactSession() {
      nativeCalls += 1;
      return {
        status: 'compacted',
        summary: 'Manual native CLI compaction summary.',
        updatedHandle: 'acct-1:v2:manual-rotated',
      };
    },
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes: { codex: stubCodex },
  });
  try {
    const bot: Bot = {
      id: 'bot-manual',
      name: 'Manual Bot',
      role: 'Engineer',
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-codex-m', modelId: 'gpt-5.4' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-manual-native',
      version: 1,
      botId: bot.id,
      title: 'Manual Native',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 2,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', {
      id: 'conn-codex-m',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'local',
      accountFingerprint: 'acct-1',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    const initialFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      compactionId: undefined,
      planMode: false,
    });
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-codex-m',
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      fingerprint: initialFp,
      handle: 'acct-1:v2:manual-init',
    });

    let resetCalled = 0;
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 50_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      onCompacted: () => {
        resetCalled += 1;
      },
      getCompactionSummarizer: () => createHostCompactionSummarizer(models),
    });

    // 1. Manual compact on native_cli executes compactNativeSession, advances fingerprint, keeps turnContext intact.
    const compacted = await compactor.runManualCompact({
      botId: bot.id,
      sessionId: session.id,
      getActiveBot: (id) => store.get<Bot>('bots', id)!,
      getActiveSession: (_b, sid) => store.get<Session>('bot_sessions', sid)!,
      ensureNoActiveRun: () => {},
    });
    assert.equal(nativeCalls, 1);
    assert.equal(compacted.nativeInPlace, true);
    assert.equal(compacted.inheritedSnapshotKey, 'root');
    assert.equal(resetCalled, 0, 'native in-place manual compact must not reset turnContextSessions');
    const expectedFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      compactionId: compacted.id,
      planMode: false,
    });
    assert.equal(store.get<OwnedSession>('harness_sessions', harnessKey)?.fingerprint, expectedFp);

    // 2. Manual compact on pi (host_warm_session) passes warmPrefix AND rejects concurrent session.historyEpoch increment.
    const piSession: Session = {
      ...session,
      id: 'sess-manual-pi',
      historyEpoch: 4,
    };
    store.put('bot_sessions', piSession);
    store.put('model_connections', {
      id: 'conn-pi-m',
      version: 1,
      name: 'Pi',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put('bots', { ...bot, selection: { kind: 'direct', connectionId: 'conn-pi-m', modelId: 'gpt-5' } });

    let sawWarmPrefix = false;
    const piCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 50_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer: () => async (params) => {
        if (params.warmPrefix) sawWarmPrefix = true;
        // Simulate concurrent editAndResend / rewind bumping ONLY session.historyEpoch while summarizing.
        const currentSess = store.get<Session>('bot_sessions', piSession.id)!;
        store.put('bot_sessions', { ...currentSess, historyEpoch: (currentSess.historyEpoch ?? 0) + 1 });
        return 'Summary that must be discarded due to concurrent session.historyEpoch bump.';
      },
    });
    piCompactor.recordWarmPrefixSnapshot(piSession.id, {
      botId: bot.id,
      compactionId: 'root',
      connectionId: 'conn-pi-m',
      modelId: 'gpt-5',
      systemSegments: {
        stable: [{ id: 'sys:pi', source: 'identity', content: 'Pi manual compact system prompt' }],
        context: [],
        volatile: [],
      },
    });

    await assert.rejects(
      () =>
        piCompactor.runManualCompact({
          botId: bot.id,
          sessionId: piSession.id,
          getActiveBot: (id) => store.get<Bot>('bots', id)!,
          getActiveSession: (_b, sid) => store.get<Session>('bot_sessions', sid)!,
          ensureNoActiveRun: () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CONVERSATION_BUSY',
    );
    assert.equal(sawWarmPrefix, true, 'manual compact on pi must build warmPrefix');
    assert.equal(latestCompaction(store, bot.id, piSession.id), undefined, 'stale compaction must not persist');
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
