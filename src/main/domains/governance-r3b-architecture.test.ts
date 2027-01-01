import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COALESCABLE_READ_ACTIONS,
  computeAllowlistHash,
  evaluateRelayBurstWindow,
  formatSelfRoutingWebhookToken,
  matchRelayControlRoute,
  parseSelfRoutingWebhookToken,
  REMOTE_ACTION_CONTRACTS,
  REMOTE_ACTION_TIMEOUT_MS,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_READ_ACTION_SET,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTION_SET,
  REMOTE_WRITE_ACTIONS,
  type RelayBurstBucket,
} from '@tidehand/remote-protocol';
import { RelayHub } from '@tidehand/remote-relay';
import { z } from 'zod';
import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities } from '../capabilities/registry';
import {
  collectResumedTurnContextSections,
  createTurnContextSessionStore,
  prepareResumedTurnContextSections,
} from '../context/turn-context';
import { createAcpPermissionGate } from '../models/acp/permission-gate';
import { evaluateCapabilityRoutingPolicy } from '../policy/capability-routing';
import { isNonOwnerRun } from '../policy/trusted-policy';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';
import {
  countRunsByStatuses,
  queryActiveRunsByTrigger,
  queryAllSessionMessages,
  queryAttentionRecords,
  queryBotSessions,
  queryFlowHistory,
  queryInboxTriageRecords,
  queryPendingAttentionRecords,
  queryQueuedRuns,
  queryRecentToolReceiptsByRunIds,
  querySessionMessagesPage,
} from '../storage/indexed-queries';
import { openWorkspace } from '../storage/sqlite';
import { DOMAIN_TOOL_MODULE_REGISTRY } from './tools/dispatch-domain-tools';
import { createToolModuleRegistry } from './tools/module-registry';

function createPlainMemoryStore(): Store {
  const scopes = new Map<string, Map<string, Item>>();
  const ensure = (scope: string): Map<string, Item> => {
    let table = scopes.get(scope);
    if (!table) {
      table = new Map<string, Item>();
      scopes.set(scope, table);
    }
    return table;
  };
  return {
    get(scope: string, id: string) {
      const row = ensure(scope).get(id);
      return row ? structuredClone(row) : undefined;
    },
    list(scope: string) {
      return [...ensure(scope).values()].map((row) => structuredClone(row));
    },
    put(scope: string, item: Item) {
      const copy = structuredClone(item);
      ensure(scope).set(copy.id, copy);
      return structuredClone(copy);
    },
    remove(scope: string, id: string): void {
      ensure(scope).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  } as Store;
}

test('R3b.1: allowlist derives 100% from REMOTE_ACTION_CONTRACTS with bit-for-bit hash parity', () => {
  const allCaps = new Set(Object.values(REMOTE_CAPABILITY_ACTIONS).map((entry) => entry.capability));
  const baseHash = computeAllowlistHash(new Set());
  const allCapsHash = computeAllowlistHash(allCaps);

  assert.equal(baseHash, 'd9c0c0c0');
  assert.equal(allCapsHash, 'c5410384');
  const legacyCaps = new Set(allCaps);
  for (const capability of [
    'project-reading-handoff-v1',
    'project-write-receipts-v1',
    'project-snippets-v1',
    'project-snippets-v2',
  ] as const) {
    legacyCaps.delete(capability);
  }
  assert.equal(computeAllowlistHash(legacyCaps), 'de3b7fc4');
  assert.equal(REMOTE_READ_ACTIONS.length, 43);
  assert.equal(REMOTE_WRITE_ACTIONS.length, 43);
  assert.equal(Object.keys(REMOTE_CAPABILITY_ACTIONS).length, 305);
  assert.equal(COALESCABLE_READ_ACTIONS.size, 37);
  assert.equal(Object.keys(REMOTE_ACTION_TIMEOUT_MS).length, 73);

  for (const [action, contract] of Object.entries(REMOTE_ACTION_CONTRACTS)) {
    assert.equal(REMOTE_READ_ACTION_SET.has(action), contract.access === 'remote_read');
    assert.equal(REMOTE_WRITE_ACTION_SET.has(action), contract.access === 'remote_write');
    if (contract.access === 'remote_capability') {
      assert.equal(REMOTE_CAPABILITY_ACTIONS[action]?.capability, contract.capability);
      assert.equal(REMOTE_CAPABILITY_ACTIONS[action]?.kind, contract.kind);
    } else {
      assert.equal(action in REMOTE_CAPABILITY_ACTIONS, false);
    }
    assert.equal(COALESCABLE_READ_ACTIONS.has(action), contract.coalescable);
    if (action in REMOTE_ACTION_TIMEOUT_MS) {
      assert.equal(REMOTE_ACTION_TIMEOUT_MS[action], contract.timeoutMs);
    }
  }
});

test('R3b.2: declarative indexed-queries produce identical results on SQLite and in-memory Store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r3b-iq-'));
  const sqliteStore = openWorkspace(dir);
  const memStore = createPlainMemoryStore();
  const stores: Store[] = [sqliteStore, memStore];

  try {
    const seed = (scope: string, item: Item) => {
      for (const s of stores) s.put(scope, item);
    };

    for (let seq = 1; seq <= 5; seq += 1) {
      seed(STORE_TABLES.messages, {
        id: `m-${seq}`,
        botId: 'bot-1',
        sessionId: 'sess-1',
        seq,
        role: seq % 2 === 1 ? 'user' : 'assistant',
        body: `msg-${seq}`,
        createdAt: 1000 + seq,
        updatedAt: 1000 + seq,
      } as Item);
    }
    seed(STORE_TABLES.bot_sessions, {
      id: 'sess-active',
      botId: 'bot-1',
      archived: false,
      createdAt: 100,
      updatedAt: 300,
    } as Item);
    seed(STORE_TABLES.bot_sessions, {
      id: 'sess-archived',
      botId: 'bot-1',
      archived: true,
      createdAt: 100,
      updatedAt: 400,
    } as Item);

    seed(STORE_TABLES.attention_requests, {
      id: 'att-1',
      status: 'pending',
      createdAt: 100,
      updatedAt: 100,
    } as Item);
    seed(STORE_TABLES.attention_requests, {
      id: 'att-2',
      status: 'resolved',
      createdAt: 200,
      updatedAt: 200,
    } as Item);

    const makeRun = (id: string, status: Run['status'], createdAt: number, trigger: string, executorId: string): Run =>
      ({
        id,
        status,
        createdAt,
        updatedAt: createdAt,
        request: {
          trigger,
          executor: { kind: trigger === 'flow' ? 'flow' : 'bot', id: executorId },
          target: { sessionId: 'sess-1' },
        },
      }) as unknown as Run;

    seed(STORE_TABLES.runs, makeRun('run-q1', 'queued', 100, 'bot_message', 'bot-1'));
    seed(STORE_TABLES.runs, makeRun('run-r1', 'running', 200, 'bot_message', 'bot-1'));
    seed(STORE_TABLES.runs, makeRun('run-f1', 'succeeded', 300, 'flow', 'flow-1'));
    seed(STORE_TABLES.runs, makeRun('run-f2', 'succeeded', 400, 'flow', 'flow-1'));
    seed(STORE_TABLES.runs, makeRun('run-f3', 'failed', 500, 'flow', 'flow-1'));

    seed(STORE_TABLES.inbox_triage, {
      id: 'tr-1',
      principalId: 'owner',
      updatedAt: 500,
      createdAt: 500,
    } as Item);

    seed(STORE_TABLES.tool_receipts, {
      id: 'rc-1',
      runId: 'run-r1',
      startedAt: 100,
      createdAt: 100,
      updatedAt: 100,
    } as Item);
    seed(STORE_TABLES.tool_receipts, {
      id: 'rc-2',
      runId: 'run-r1',
      startedAt: 200,
      createdAt: 200,
      updatedAt: 200,
    } as Item);

    assert.deepEqual(
      queryAllSessionMessages(sqliteStore, 'bot-1', 'sess-1').map((m) => m.id),
      queryAllSessionMessages(memStore, 'bot-1', 'sess-1').map((m) => m.id),
    );
    assert.deepEqual(
      querySessionMessagesPage(sqliteStore, 'bot-1', 'sess-1', 5, 2).items.map((m) => m.id),
      querySessionMessagesPage(memStore, 'bot-1', 'sess-1', 5, 2).items.map((m) => m.id),
    );
    assert.deepEqual(
      queryBotSessions(sqliteStore, 'bot-1', false).map((s) => s.id),
      queryBotSessions(memStore, 'bot-1', false).map((s) => s.id),
    );
    assert.deepEqual(
      queryAttentionRecords(sqliteStore, 20).map((a) => a.id),
      queryAttentionRecords(memStore, 20).map((a) => a.id),
    );
    assert.deepEqual(
      queryPendingAttentionRecords(sqliteStore).map((a) => a.id),
      queryPendingAttentionRecords(memStore).map((a) => a.id),
    );
    assert.deepEqual(
      queryQueuedRuns(sqliteStore).map((r) => r.id),
      queryQueuedRuns(memStore).map((r) => r.id),
    );
    assert.equal(
      countRunsByStatuses(sqliteStore, ['queued', 'running']),
      countRunsByStatuses(memStore, ['queued', 'running']),
    );
    assert.deepEqual(
      queryActiveRunsByTrigger(sqliteStore, 'bot_message', 'bot-1').map((r) => r.id),
      queryActiveRunsByTrigger(memStore, 'bot_message', 'bot-1').map((r) => r.id),
    );
    const cursor = memStore.get<Run>(STORE_TABLES.runs, 'run-f3');
    assert.deepEqual(
      queryFlowHistory(sqliteStore, 'flow-1', cursor, 2).map((r) => r.id),
      queryFlowHistory(memStore, 'flow-1', cursor, 2).map((r) => r.id),
    );
    assert.deepEqual(
      queryInboxTriageRecords(sqliteStore, 'owner').map((r) => r.id),
      queryInboxTriageRecords(memStore, 'owner').map((r) => r.id),
    );
    assert.deepEqual(
      queryRecentToolReceiptsByRunIds(sqliteStore, ['run-r1'], 2).map((r) => r.id),
      queryRecentToolReceiptsByRunIds(memStore, ['run-r1'], 2).map((r) => r.id),
    );
  } finally {
    sqliteStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3b.3: ToolModuleRegistry resolves registered tool modules and gates specs via CapabilitySnapshot', async () => {
  const registry = createToolModuleRegistry<{ enabled: boolean }>();
  registry.register({
    id: 'demo_module',
    specs: [
      {
        name: 'demo_tool',
        domain: 'workspace',
        description: 'Demo tool',
        schema: z.object({}),
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        approvalTier: 'L0_auto',
        exposure: 'direct',
      },
    ],
    isEnabled: (_snapshot, ctx) => ctx.enabled,
    execute: async (toolName) => ({ ok: true, toolName }),
  });

  const snapshot = evaluateCapabilities({
    executorKind: 'bot',
    executorId: 'bot-1',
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
    allowShell: false,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: false,
    browserProfileAvailable: false,
  });

  assert.equal(registry.collectEnabledSpecs(snapshot, { enabled: true }).length, 1);
  assert.equal(registry.collectEnabledSpecs(snapshot, { enabled: false }).length, 0);
  const found = registry.findModuleForTool('demo_tool');
  assert.equal(found?.id, 'demo_module');
  assert.deepEqual(await found?.execute?.('demo_tool', { enabled: true }), { ok: true, toolName: 'demo_tool' });
  assert.equal(registry.findModuleForTool('unknown_tool'), undefined);
});

test('R3b.4a: TurnContextSessionStore persists idempotent deltas across turns and resets on compaction', () => {
  const sessions = createTurnContextSessionStore(2);
  const s1 = sessions.getOrCreate('sess-1');

  const first = collectResumedTurnContextSections(
    {
      sameCompactionSegment: true,
      memoryDeltaLines: ['+ Preference: concise replies'],
      capabilityDeltaLine: 'Capability update: browser enabled',
    },
    s1,
  );
  assert.equal(first.length, 2);

  // Identical state on next turn emits zero redundant sections.
  const second = collectResumedTurnContextSections(
    {
      sameCompactionSegment: true,
      memoryDeltaLines: ['+ Preference: concise replies'],
      capabilityDeltaLine: 'Capability update: browser enabled',
    },
    sessions.getOrCreate('sess-1'),
  );
  assert.equal(second.length, 0);

  // Compaction resets baseline and suppresses stale baseline deltas.
  const compacted = collectResumedTurnContextSections(
    {
      sameCompactionSegment: false,
      memoryDeltaLines: ['+ Preference: concise replies'],
    },
    sessions.getOrCreate('sess-1'),
  );
  assert.equal(compacted.length, 0);

  // Bounded LRU eviction honors maxSessions.
  sessions.getOrCreate('sess-2');
  sessions.getOrCreate('sess-3');
  assert.equal(sessions.size(), 2);
});

test('R3b.4b: evaluateCapabilityRoutingPolicy enforces Codex & ACP conflict suppression cleanly', () => {
  const codexDecision = evaluateCapabilityRoutingPolicy({
    harness: 'codex',
    hostOwnedDomains: new Set(['computer_use', 'browser', 'user_deliverables']),
    candidateExternalMcps: ['playwright-mcp', 'github'],
  });
  assert.ok(codexDecision.disallowedNativeTools.includes('computer'));
  assert.ok(codexDecision.disallowedNativeTools.includes('SendUserFile'));
  assert.deepEqual(codexDecision.suppressedExternalMcps, ['playwright-mcp']);

  const acpDecision = evaluateCapabilityRoutingPolicy({
    harness: 'acp',
    hostOwnedDomains: new Set(['browser']),
    explicitOverrides: new Set(['browser']),
    candidateExternalMcps: ['playwright-mcp'],
  });
  assert.deepEqual(acpDecision.suppressedExternalMcps, []);
  assert.deepEqual(acpDecision.appliedRuleIds, []);
});

test('R3b.4c: shared Relay control-plane router & burst window policy match Node and CF semantics', () => {
  assert.deepEqual(matchRelayControlRoute('/v1/wh/tok_abc12345'), {
    kind: 'webhook_ingress',
    endpointId: 'tok_abc12345',
  });
  assert.deepEqual(matchRelayControlRoute('/wh/hook_12345678'), {
    kind: 'webhook_ingress',
    endpointId: 'hook_12345678',
  });
  assert.deepEqual(matchRelayControlRoute('/health'), { kind: 'health' });
  assert.deepEqual(matchRelayControlRoute('/v1/pair/create'), { kind: 'pair_create' });

  const buckets = new Map<string, RelayBurstBucket>();
  const limits = { windowMs: 5_000, maxBulkFramesPerWindow: 2, maxHardFramesPerWindow: 4 };
  assert.equal(evaluateRelayBurstWindow(buckets, 'peer-1', 'bulk', 1_000, limits), 'ok');
  assert.equal(evaluateRelayBurstWindow(buckets, 'peer-1', 'bulk', 1_100, limits), 'ok');
  assert.equal(evaluateRelayBurstWindow(buckets, 'peer-1', 'bulk', 1_200, limits), 'bulk_congested');
  assert.equal(evaluateRelayBurstWindow(buckets, 'peer-1', 'control', 1_300, limits), 'ok');
  assert.equal(evaluateRelayBurstWindow(buckets, 'peer-1', 'control', 1_400, limits), 'hard_congested');
  // Window expiry resets cleanly.
  assert.equal(evaluateRelayBurstWindow(buckets, 'peer-1', 'bulk', 7_000, limits), 'ok');
});

test('R3b CR P0-1: ACP permission gate preserves TideHand bridge CUA tools while blocking conflicting native tools', async () => {
  const decision = evaluateCapabilityRoutingPolicy({
    harness: 'acp',
    hostOwnedDomains: new Set(['computer_use', 'browser', 'user_deliverables']),
  });
  const ac = new AbortController();
  const gate = createAcpPermissionGate({
    sessionId: 'sess-acp-1',
    cwd: tmpdir(),
    signal: ac.signal,
    bridge: {
      exposedNames: new Set(['cua_click', 'cua_type', 'cua_screenshot']),
    } as never,
    allowedNativeTools: [/^cua_/u, /^computer$/u, /^web_search$/u],
    disallowedNativeTools: decision.disallowedNativeTools,
    holdIdle: () => () => {},
    ask: async () => ({ outcome: { outcome: 'cancelled' } }),
  });

  // Controlled TideHand bridge tools (`mcp__tidehand__cua_click` / `mcp__tidehand__cua_type`) are always allowed.
  const bridgeAllow = await gate.handleRequest('session/request_permission', {
    sessionId: 'sess-acp-1',
    toolCall: { title: 'mcp__tidehand__cua_click' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  });
  assert.deepEqual(bridgeAllow, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

  // Conflicting external native `computer` / `cua_click` tools are rejected even when `allowedNativeTools` matches.
  const nativeBlocked = await gate.handleRequest('session/request_permission', {
    sessionId: 'sess-acp-1',
    toolCall: { title: 'computer' },
    options: [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ],
  });
  assert.deepEqual(nativeBlocked, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

  // Non-conflicting native tool remains allowed.
  const nonConflicting = await gate.handleRequest('session/request_permission', {
    sessionId: 'sess-acp-1',
    toolCall: { title: 'web_search' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  });
  assert.deepEqual(nonConflicting, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  gate.dispose();
});

test('R3b CR P0-2: prepareResumedTurnContextSections does not advance delivered until commit() and respects reset()', () => {
  const sessions = createTurnContextSessionStore();
  const state = sessions.getOrCreate('sess-retry');
  const deltaInput = {
    sameCompactionSegment: true,
    memoryDeltaLines: ['+ New essential memory'],
    rosterChanged: true,
    rosterText: 'BOTs: Alpha',
    capabilityDeltaLine: 'Capability update: browser enabled',
    workspaceInstructionsDeltaLines: ['Updated AGENTS.md rule'],
    delegationLines: ['- Helper (succeeded): done'],
  };

  // Simulated failed turn: prepare() previews all 5 sections but never commits.
  const attempt1 = prepareResumedTurnContextSections(deltaInput, state);
  assert.equal(attempt1.sections.length, 5);

  // Retry after failure must still emit all 5 sections untouched.
  const attempt2 = prepareResumedTurnContextSections(deltaInput, state);
  assert.equal(attempt2.sections.length, 5);

  // Succeeded turn commits watermarks -> subsequent turn suppresses all stateful deltas while keeping ephemeral delegations.
  attempt2.commit();
  const attempt3 = prepareResumedTurnContextSections(deltaInput, state);
  assert.deepEqual(
    attempt3.sections.map((s) => s.kind),
    ['delegations'],
  );

  // Rewind / editAndResend / compaction calls reset() -> deltas re-emit cleanly.
  sessions.reset('sess-retry');
  const afterRewind = prepareResumedTurnContextSections(deltaInput, sessions.getOrCreate('sess-retry'));
  assert.equal(afterRewind.sections.length, 5);
});

test('R3b CR P0-3: isNonOwnerRun is the exact logical complement of isOwnerPolicy for all principal combinations', () => {
  const baseRun = {
    id: 'run-owner-check',
    request: { trigger: 'bot_message', executor: { kind: 'bot', id: 'b1' }, target: { sessionId: 's1' } },
  } as unknown as Run;

  const cases: PrincipalAclPolicy[] = [
    { id: 'owner', preset: 'owner' } as PrincipalAclPolicy,
    { id: 'member-1', preset: 'owner' } as PrincipalAclPolicy,
    { id: 'owner', preset: 'family' } as PrincipalAclPolicy,
    { id: 'member-2', preset: 'family' } as PrincipalAclPolicy,
  ];

  for (const policy of cases) {
    assert.equal(
      isNonOwnerRun(baseRun, policy),
      !isOwnerPolicy(policy),
      `Mismatch for id=${policy.id} preset=${policy.preset}`,
    );
  }
});

test('R3b CR P0-4: matchRelayControlRoute accepts full-length self-routing webhook tokens (>128 chars up to 328 chars)', () => {
  const typicalLongToken = formatSelfRoutingWebhookToken(`host_${randomUUID()}`, 'a'.repeat(43));
  assert.ok(typicalLongToken.length > 128);
  assert.ok(parseSelfRoutingWebhookToken(typicalLongToken));
  assert.deepEqual(matchRelayControlRoute(`/v1/wh/${typicalLongToken}`), {
    kind: 'webhook_ingress',
    endpointId: typicalLongToken,
  });

  const maxSpecToken = formatSelfRoutingWebhookToken('h'.repeat(128), 'A'.repeat(64));
  assert.equal(maxSpecToken.length, 328);
  assert.ok(parseSelfRoutingWebhookToken(maxSpecToken));
  assert.deepEqual(matchRelayControlRoute(`/v1/wh/${maxSpecToken}`), {
    kind: 'webhook_ingress',
    endpointId: maxSpecToken,
  });
});

test('R3b CR P1-1 & P1-2: static DOMAIN_TOOL_MODULE_REGISTRY singleton and RelayHub displaced-socket burst-bucket safety', () => {
  const ids = DOMAIN_TOOL_MODULE_REGISTRY.listModules().map((m) => m.id);
  assert.deepEqual(ids, [
    'engineering_code_nav',
    'engineering_ssh',
    'engineering_android',
    'proactive_owner',
    'automation_waits',
    'automation_watchers',
    'automation_webhooks',
  ]);

  class FakeWs extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    sent: string[] = [];
    closed?: { code?: number; reason?: string };
    send(data: string) {
      this.sent.push(data);
    }
    close(code?: number, reason?: string) {
      this.closed = { code, reason };
      this.readyState = 3;
      this.emit('close');
    }
  }

  let nowMs = 10_000;
  const fakeStore = {
    getPeer: () => undefined,
    listPeersForHost: () => [],
    listByHost: () => [],
    touch: () => {},
  } as never;
  const hub = new RelayHub(fakeStore, () => nowMs, {
    idleTimeoutMs: 60_000,
    maxConnections: 10,
    maxBulkBufferedBytes: 1024 * 1024,
    maxHardBufferedBytes: 2 * 1024 * 1024,
    burstLimits: { windowMs: 5_000, maxBulkFramesPerWindow: 1, maxHardFramesPerWindow: 4 },
  });

  try {
    const hostPeer = { peerId: 'host-1', hostId: 'host-1', role: 'host' as const, tokenHash: 'h1', createdAt: 1 };
    const peer = { peerId: 'dev-1', hostId: 'host-1', role: 'device' as const, tokenHash: 'd1', createdAt: 1 };
    const hostWs = new FakeWs();
    const ws1 = new FakeWs();
    const ws2 = new FakeWs();
    hub.attach(hostWs as never, hostPeer);
    hub.attach(ws1 as never, peer);
    hub.attach(ws2 as never, peer);

    // Send 1 bulk frame on ws2 (hits quota of 1), then fire stale close on displaced ws1.
    const bulkFrame = JSON.stringify({
      v: 1,
      kind: 'forward',
      msgId: 'm1',
      to: 'host-1',
      lane: 'bulk',
      ciphertext: 'AA==',
    });
    ws2.emit('message', Buffer.from(bulkFrame));
    ws1.emit('close');

    // Second bulk frame on ws2 MUST still trigger CONGESTED (ws1 close must NOT have cleared ws2's burst bucket).
    nowMs += 100;
    const bulkFrame2 = JSON.stringify({
      v: 1,
      kind: 'forward',
      msgId: 'm2',
      to: 'host-1',
      lane: 'bulk',
      ciphertext: 'AA==',
    });
    ws2.emit('message', Buffer.from(bulkFrame2));
    assert.ok(
      ws2.sent.some((raw) => raw.includes('"CONGESTED"') && raw.includes('"m2"')),
      'Displaced socket close must not reset active replacement burst bucket',
    );
  } finally {
    hub.closeAll();
  }
});
