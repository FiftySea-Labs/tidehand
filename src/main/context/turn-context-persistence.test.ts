import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import type { Item } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities } from '../capabilities/registry';
import { deleteBotCascade } from '../domains/bots/bot-deletion';
import { createGroupTurnContextManager, groupTurnContextKey } from '../domains/group-chat-history';
import { defineBuiltinTool, type BuiltinToolSpec } from '../domains/tool-registry';
import { OWNER_BUILTIN_TOOL_MODULES } from '../domains/tools/builtin-modules';
import { DOMAIN_TOOL_MODULE_REGISTRY } from '../domains/tools/dispatch-domain-tools';
import { createToolModuleRegistry } from '../domains/tools/module-registry';
import { openWorkspace } from '../storage/sqlite';
import { createTurnContextSessionStore, TurnContextState } from './turn-context';

test('TurnContextSessionStore persists delivered watermarks to SQLite across restarts and resets atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-turn-ctx-persist-'));
  const dbPath = join(dir, 'state.sqlite');
  const storeA = openWorkspace(dbPath);
  try {
    const sessionsA = createTurnContextSessionStore({ store: storeA });
    const first = sessionsA.prepare('sess-persist-1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['User prefers concise replies.'],
      capabilityDeltaLine: 'Shell enabled.',
    });
    assert.equal(first.sections.length, 2);
    // Before commit(), SQLite must NOT have persisted anything (failed turns never swallow deltas).
    assert.equal(storeA.get(STORE_TABLES.turn_context_states, 'sess-persist-1'), undefined);

    first.commit();
    assert.ok(storeA.get(STORE_TABLES.turn_context_states, 'sess-persist-1'));

    // Simulate process restart with a brand-new TurnContextSessionStore backed by the same SQLite DB.
    const sessionsB = createTurnContextSessionStore({ store: storeA });
    const repeat = sessionsB.prepare('sess-persist-1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['User prefers concise replies.'],
      capabilityDeltaLine: 'Shell enabled.',
    });
    assert.equal(repeat.sections.length, 0, 'restarted store must suppress already-delivered deltas');

    // Resetting on compaction clears SQLite state so new segment starts fresh.
    sessionsB.reset('sess-persist-1');
    assert.equal(storeA.get(STORE_TABLES.turn_context_states, 'sess-persist-1'), undefined);
  } finally {
    storeA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Unified OWNER_BUILTIN_TOOL_MODULES serves both registration gating and hot-path dispatch as one registry', () => {
  assert.equal(DOMAIN_TOOL_MODULE_REGISTRY, OWNER_BUILTIN_TOOL_MODULES);
  const snapshot = evaluateCapabilities({
    executorKind: 'bot',
    executorId: 'bot-mod',
    trigger: 'bot_message',
    permissionPolicy: 'workspace_auto',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: true,
    hasWorkspaceRead: true,
    hasWorkspaceWrite: true,
    hasRunOutputDir: false,
    allowShell: true,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: false,
    browserProfileAvailable: false,
    engineeringCapabilities: { ssh: true, android: true },
  });
  const exposed = OWNER_BUILTIN_TOOL_MODULES.collectEnabledSpecs(snapshot, {
    proactive: true,
    waits: true,
    watchers: true,
    webhooks: true,
  });
  assert.ok(exposed.length > 0, 'unified registry should expose enabled owner tool specs');
  for (const spec of exposed) {
    const ownerMod = DOMAIN_TOOL_MODULE_REGISTRY.findModuleForTool(spec.name);
    assert.ok(ownerMod, `tool ${spec.name} must resolve in unified registry`);
    assert.equal(typeof ownerMod.execute, 'function', `module ${ownerMod.id} must declare execute()`);
  }
});

test('TurnContextSessionStore skips redundant SQLite writes, keeps delegations ephemeral, and bounds reset() LRU', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-turn-ctx-opt-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  let putCalls = 0;
  const origPut = store.put.bind(store);
  store.put = (<T extends Item>(table: string, item: T): T => {
    if (table === STORE_TABLES.turn_context_states) putCalls += 1;
    return origPut(table, item);
  }) as typeof store.put;

  try {
    const sessions = createTurnContextSessionStore({ store, maxSessions: 2 });
    const t1 = sessions.prepare('s1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['Fact A'],
      delegationLines: ['Subtask done: report.md'],
    });
    assert.equal(t1.sections.length, 2);
    t1.commit();
    assert.equal(putCalls, 1);

    // Repeating identical memoryDeltaLines + identical delegationLines:
    // memory_delta is suppressed in-memory while ephemeral delegations are delivered again
    // without triggering any redundant SQLite writes.
    const t2 = sessions.prepare('s1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['Fact A'],
      delegationLines: ['Subtask done: report.md'],
    });
    assert.equal(t2.sections.length, 1);
    assert.equal(t2.sections[0]?.kind, 'delegations');
    t2.commit();
    assert.equal(putCalls, 1, 'ephemeral delegation re-delivery must perform zero redundant SQLite writes');

    // Verify delegations were never persisted into SQLite delivered snapshot, so after restart
    // a new delegation notification is never suppressed while memory_delta remains suppressed.
    const stored = store.get<{ id: string; delivered?: Record<string, string> }>(
      STORE_TABLES.turn_context_states,
      's1',
    );
    assert.equal(stored?.delivered?.delegations, undefined);
    const restarted = createTurnContextSessionStore({ store });
    const afterRestart = restarted.prepare('s1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['Fact A'],
      delegationLines: ['Subtask done: report.md'],
    });
    assert.equal(afterRestart.sections.length, 1);
    assert.equal(afterRestart.sections[0]?.kind, 'delegations');

    // Verify reset(sessionId, seededBaseline) enforces maxSessions=2 LRU cap.
    sessions.reset('s2', { memory_delta: ['Seed 2'] });
    sessions.reset('s3', { memory_delta: ['Seed 3'] });
    assert.equal(sessions.size(), 2, 'reset with seededBaseline must respect maxSessions cap');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Group TurnContext manager defers commit until settle success and clears orphans on group/session/member/bot deletion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-group-turn-ctx-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const manager = createGroupTurnContextManager(store);
    const snapshot = evaluateCapabilities({
      executorKind: 'bot',
      executorId: 'bot-a',
      trigger: 'group_message',
      permissionPolicy: 'workspace_auto',
      trustedEffective: false,
      planMode: false,
      nonOwner: false,
      isGroupChannel: false,
      isNativeGroupChat: true,
      isReadOnlyHeartbeat: false,
      workspaceBound: true,
      hasWorkspaceRead: true,
      hasWorkspaceWrite: true,
      hasRunOutputDir: false,
      allowShell: false,
      memoryAllowed: true,
      allowHostMcpAndCua: false,
      browserEnabled: false,
      browserProfileAvailable: false,
      engineeringCapabilities: { ssh: false, android: false },
    });
    const baseParams = {
      botId: 'bot-a',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      cursor: { lastDeliveredSeq: 2, summaryVersion: 0, harnessEpoch: 0, rosterFingerprint: 'old-fp' },
      currentMemoryEpoch: 1,
      localToday: '2026-12-07',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['- Alpha', '- Beta'],
      rosterFingerprint: 'new-fp',
      capabilitySnapshot: snapshot,
      workspaceInstructionsDeltaLines: ['AGENTS.md updated'],
    };

    // Prepare run-1 and fail it: SQLite MUST stay empty and retry MUST still receive the deltas.
    const first = manager.prepare('run-fail', baseParams);
    assert.ok(first.length >= 2);
    const stateKey = groupTurnContextKey('gc-1', 'gs-1', 'bot-a');
    assert.equal(store.get(STORE_TABLES.turn_context_states, stateKey), undefined);
    manager.settle('run-fail', 'failed');
    assert.equal(store.get(STORE_TABLES.turn_context_states, stateKey), undefined);

    // Retry succeeds -> now persisted, and subsequent turn suppresses duplicates.
    const retry = manager.prepare('run-ok', baseParams);
    assert.equal(retry.length, first.length, 'failed turn must never swallow pending deltas');
    manager.settle('run-ok', 'succeeded');
    assert.ok(store.get(STORE_TABLES.turn_context_states, stateKey));

    const duplicate = manager.prepare('run-dup', baseParams);
    assert.equal(duplicate.length, 0);
    manager.settle('run-dup', 'succeeded');

    // Member removal clears only that member's key.
    manager.clearMember('gc-1', 'bot-a');
    assert.equal(store.get(STORE_TABLES.turn_context_states, stateKey), undefined);

    // Re-seed and verify session clear, group clear, and deleteBotCascade cleanup.
    manager.prepare('run-s2', { ...baseParams, groupSessionId: 'gs-2' });
    manager.settle('run-s2', 'succeeded');
    manager.clearSession('gc-1', 'gs-2');
    assert.equal(store.get(STORE_TABLES.turn_context_states, groupTurnContextKey('gc-1', 'gs-2', 'bot-a')), undefined);

    manager.prepare('run-g', baseParams);
    manager.settle('run-g', 'succeeded');
    manager.clearGroup('gc-1');
    assert.equal(store.get(STORE_TABLES.turn_context_states, stateKey), undefined);

    // Seed group state + 1:1 session for bot-a and delete bot via deleteBotCascade.
    manager.prepare('run-del', baseParams);
    manager.settle('run-del', 'succeeded');
    const now = Date.now();
    const bot = {
      id: 'bot-a',
      version: 1,
      name: 'Alpha',
      role: 'Assistant',
      selection: { kind: 'direct' as const, connectionId: 'c1', modelId: 'm1' },
      historyEpoch: 1,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    store.put('bots', bot);
    store.put('bot_sessions', {
      id: 'sess-1on1-a',
      botId: 'bot-a',
      purpose: 'chat',
      archived: false,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    store.put(STORE_TABLES.turn_context_states, {
      id: 'sess-1on1-a',
      delivered: { memory_delta: 'x' },
      updatedAt: now,
    });

    const evictedSessions: string[] = [];
    deleteBotCascade(
      {
        store,
        getBot: () => bot,
        onSessionDeleted: (sid) => evictedSessions.push(sid),
      },
      { botId: 'bot-a' },
    );
    assert.deepEqual(evictedSessions, ['sess-1on1-a']);
    assert.equal(
      store.list(STORE_TABLES.turn_context_states).length,
      0,
      'deleteBotCascade must purge all 1:1 & group turn_context_states',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ToolModuleRegistry rejects overlapping handles() ownership across modules', () => {
  const registry = createToolModuleRegistry();
  const dummySpec = (name: string): BuiltinToolSpec =>
    defineBuiltinTool({
      name,
      domain: 'settings',
      description: name,
      schema: z.strictObject({}),
      annotations: { readOnlyHint: true },
      approvalTier: 'L0_auto',
      exposure: 'direct',
    });
  registry.register({
    id: 'mod-a',
    specs: [dummySpec('alpha_run')],
    isEnabled: () => true,
  });
  assert.throws(() => {
    registry.register({
      id: 'mod-b',
      specs: [],
      isEnabled: () => true,
      handles: (name) => name === 'alpha_run',
    });
  }, /overlaps with tool "alpha_run"/);

  registry.register({
    id: 'mod-c',
    specs: [],
    isEnabled: () => true,
    handles: (name) => name.startsWith('dyn_'),
  });
  assert.throws(() => {
    registry.register({
      id: 'mod-d',
      specs: [dummySpec('dyn_conflict')],
      isEnabled: () => true,
    });
  }, /conflicts with handles\(\) matcher/);
});

test('T4-CACHE-05: TurnContextState.preview and peek never deduplicate ephemeral delegations/schedule_digests/mobile_context', () => {
  const state = new TurnContextState();

  const p1 = state.preview([
    ['memory_delta', ['User uses TypeScript']],
    ['delegations', ['Inspector BOT: All checks passed']],
    ['schedule_digests', ['Daily digest: 0 alerts']],
    ['mobile_context', ['Device: iOS']],
  ]);
  assert.equal(p1.sections.length, 4);
  p1.commit();

  const p2 = state.preview([
    ['memory_delta', ['User uses TypeScript']],
    ['delegations', ['Inspector BOT: All checks passed']],
    ['schedule_digests', ['Daily digest: 0 alerts']],
    ['mobile_context', ['Device: iOS']],
  ]);
  assert.deepEqual(
    p2.sections.map((s) => s.kind),
    ['delegations', 'schedule_digests', 'mobile_context'],
  );
  p2.commit();
  assert.deepEqual(Object.keys(state.snapshot()), ['memory_delta']);

  state.set('delegations', ['Monitor BOT: OK']);
  assert.equal(state.take().length, 1);
  assert.equal(state.take().length, 0, 'ephemeral delegation must be cleared after commit until set again');
  state.set('delegations', ['Monitor BOT: OK']);
  const again = state.peek();
  assert.equal(again.sections.length, 1);
  assert.equal(again.sections[0]?.kind, 'delegations');
  again.commit();
  assert.equal(state.snapshot().delegations, undefined);
});
