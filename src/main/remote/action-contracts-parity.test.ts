import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  REMOTE_ACTION_CONTRACTS,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTIONS,
  verifyRemoteActionAclCompleteness,
  type HostActionOutput,
} from '@tidehand/remote-protocol';
import { defineTypedHandler, type PreparedRunMetadata, type Store } from '../../shared/host';
import { KNOWN_STORE_TABLES } from '../../shared/store-tables';
import { APPROVAL_RULES_TABLE } from '../domains/approval-rules';
import { BOT_GROUPS_TABLE } from '../domains/bot-groups';
import { CONTROL_ACTIONS_TABLE } from '../domains/control-actions';
import { FLOW_GROUPS_TABLE } from '../domains/flow-groups';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { RPC_ACL_POLICIES } from './acl/rpc-policies';

test('REMOTE_ACTION_CONTRACTS stays in 1:1 lockstep with remote allowlists', () => {
  const expected = new Set<string>([
    ...REMOTE_READ_ACTIONS,
    ...REMOTE_WRITE_ACTIONS,
    ...Object.keys(REMOTE_CAPABILITY_ACTIONS),
  ]);
  const actual = new Set(Object.keys(REMOTE_ACTION_CONTRACTS));

  assert.equal(actual.size, expected.size);
  for (const action of expected) {
    const contract = REMOTE_ACTION_CONTRACTS[action];
    assert.ok(contract, `Missing contract for allowlisted action: ${action}`);
    assert.equal(contract.action, action);
  }
  for (const [action, meta] of Object.entries(REMOTE_CAPABILITY_ACTIONS)) {
    const contract = REMOTE_ACTION_CONTRACTS[action];
    assert.equal(contract?.access, 'remote_capability');
    assert.equal(contract?.capability, meta.capability);
    assert.equal(contract?.kind, meta.kind);
  }
});

test('every remote-allowlisted action has an explicit host RPC ACL policy entry', () => {
  const report = verifyRemoteActionAclCompleteness(Object.keys(RPC_ACL_POLICIES));
  assert.ok(report.totalRemoteActions > 50);
  assert.deepEqual(
    report.missingAclPolicies,
    [],
    `Remote actions missing ACL policy: ${report.missingAclPolicies.join(', ')}`,
  );
  assert.equal(report.ok, true);
});

test('StoreTableRecordMap keys match real production SQLite store scopes and forbid drifted aliases', () => {
  const tableSet = new Set<string>(KNOWN_STORE_TABLES);
  assert.ok(tableSet.has('bot_sessions'));
  assert.ok(tableSet.has('memories'));
  assert.ok(tableSet.has('turn_change_sets'));
  assert.ok(tableSet.has(APPROVAL_RULES_TABLE));
  assert.ok(tableSet.has(CONTROL_ACTIONS_TABLE));
  assert.ok(tableSet.has(BOT_GROUPS_TABLE));
  assert.ok(tableSet.has(FLOW_GROUPS_TABLE));

  // Guard against previously drifted table aliases re-entering StoreTableRecordMap.
  assert.equal(tableSet.has('sessions'), false);
  assert.equal(tableSet.has('memory'), false);
  assert.equal(tableSet.has('turn_changes'), false);
  assert.equal(tableSet.has('run_events'), false);
});

test('CoreHostActionSchemaMap output shapes match real host RPC handlers at runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-contract-parity-'));
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
    const scheduler = createScheduler(store, runtime, domains);

    // Verify schedules.list returns { rules, occurrences } object (never an array).
    const schedRes = scheduler.handlers['schedules.list']!({}) as HostActionOutput<'schedules.list'>;
    assert.equal(Array.isArray(schedRes), false);
    assert.ok(Array.isArray(schedRes.rules));
    assert.ok(Array.isArray(schedRes.occurrences));

    // Verify bots.list, flows.list, and controlActions.list return arrays and accept optional filters.
    const botsList = domains.handlers['bots.list']!({ includeArchived: false }) as HostActionOutput<'bots.list'>;
    const flowsList = domains.handlers['flows.list']!({ includeArchived: false }) as HostActionOutput<'flows.list'>;
    const caList = domains.handlers['controlActions.list']!({}) as HostActionOutput<'controlActions.list'>;
    assert.ok(Array.isArray(botsList));
    assert.ok(Array.isArray(flowsList));
    assert.ok(Array.isArray(caList));

    const handler = defineTypedHandler<{ botId: string }, { ok: true; botId: string }>((input) => ({
      ok: true,
      botId: input.botId,
    }));
    const res = (await handler({ botId: 'bot-1' })) as { ok: true; botId: string };
    assert.deepEqual(res, { ok: true, botId: 'bot-1' });

    const meta: PreparedRunMetadata = {
      sessionId: 'sess-1',
      compactionId: 'cmp-1',
      warmCacheReuse: true,
      customPluginTag: 'ok',
    };
    assert.equal(meta.compactionId, 'cmp-1');

    // Compile-time inference check on Store typed table overloads.
    const storeStub: Pick<Store, 'get' | 'list'> = {
      get: () => undefined,
      list: () => [],
    };
    const maybeRun = storeStub.get('runs', 'run-1');
    const rules = storeStub.list('approval_rules');
    const changeSets = storeStub.list('turn_change_sets');
    assert.equal(maybeRun, undefined);
    assert.deepEqual(rules, []);
    assert.deepEqual(changeSets, []);
    await domains.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
