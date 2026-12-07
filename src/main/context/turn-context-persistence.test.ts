import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities } from '../capabilities/registry';
import { OWNER_BUILTIN_TOOL_MODULES } from '../domains/tools/builtin-modules';
import { DOMAIN_TOOL_MODULE_REGISTRY } from '../domains/tools/dispatch-domain-tools';
import { openWorkspace } from '../storage/sqlite';
import { createTurnContextSessionStore } from './turn-context';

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
