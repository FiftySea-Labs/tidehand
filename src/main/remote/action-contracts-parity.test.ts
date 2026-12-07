import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import {
  extractBearerToken,
  matchRelayControlRoute,
  REMOTE_ACTION_CONTRACTS,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTIONS,
  resolveRemoteActionContract,
  verifyRemoteActionAclCompleteness,
  type HostActionOutput,
} from '@tidehand/remote-protocol';
import { defineTypedHandler, type PreparedRunMetadata, type Store } from '../../shared/host';
import { KNOWN_STORE_TABLES, STORE_TABLES } from '../../shared/store-tables';
import { APPROVAL_RULES_TABLE } from '../domains/approval-rules';
import { BOT_GROUPS_TABLE } from '../domains/bot-groups';
import { CONTROL_ACTIONS_TABLE } from '../domains/control-actions';
import { FLOW_GROUPS_TABLE } from '../domains/flow-groups';
import { createDomains } from '../domains';
import { createToolModuleRegistry } from '../domains/tools/module-registry';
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
  assert.equal(STORE_TABLES.model_routes, 'model_routes');

  // Scan ALL production files under src/main/ and assert 100% of string literal SQLite table names
  // are declared in StoreTableRecordMap / KNOWN_STORE_TABLES.
  const mainDir = resolve(process.cwd(), 'src/main');
  const discoveredTables = new Set<string>();
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.test.ts')) {
        const txt = readFileSync(full, 'utf8');
        const re = /store\.(?:get|list|put|remove)(?:<[^>]*>)?\(\s*['"]([a-z0-9_:-]+)['"]/g;
        for (const match of txt.matchAll(re)) {
          if (match[1]) discoveredTables.add(match[1]);
        }
      }
    }
  };
  walk(mainDir);
  const missing = [...discoveredTables].filter((t) => !tableSet.has(t)).sort();
  assert.deepEqual(missing, [], `Production SQLite tables missing from StoreTableRecordMap: ${missing.join(', ')}`);
});

test('R3: resolveRemoteActionContract, shared relay control-plane helpers, and ToolModuleRegistry work end-to-end', () => {
  assert.equal(resolveRemoteActionContract('bots.list')?.kind, 'read');
  assert.equal(resolveRemoteActionContract('bots.list')?.coalescable, true);
  assert.equal(resolveRemoteActionContract('botGroups.list', new Set()), undefined);
  assert.equal(resolveRemoteActionContract('botGroups.list', new Set(['bot-groups-v1']))?.kind, 'read');

  assert.equal(extractBearerToken('Bearer tok_123'), 'tok_123');
  assert.equal(extractBearerToken('Basic abc'), undefined);
  assert.deepEqual(matchRelayControlRoute('/v1/health'), { kind: 'health' });
  assert.deepEqual(matchRelayControlRoute('/v1/pair/submit'), { kind: 'pair_submit' });
  assert.deepEqual(matchRelayControlRoute('/wh/ep_abcdef1234'), {
    kind: 'webhook_ingress',
    endpointId: 'ep_abcdef1234',
  });

  const reg = createToolModuleRegistry<{ enabled: boolean }>();
  reg.register({
    id: 'demo',
    specs: [],
    isEnabled: (_snap, ctx) => ctx.enabled,
  });
  assert.equal(reg.listModules().length, 1);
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

test('P2-A: defineTypedHandler enforces optional Zod runtime validation and CoreHostActionSchemaMap covers >=100 concrete DTOs', async () => {
  const schema = z.object({ botId: z.string().min(1), count: z.number().int().min(0).optional() });
  const validated = defineTypedHandler((input) => ({ ok: true, id: input.botId, count: input.count ?? 0 }), { schema });
  assert.deepEqual(await validated({ botId: 'bot-7', count: 3 }), { ok: true, id: 'bot-7', count: 3 });
  await assert.rejects(
    async () => validated({ botId: '' }),
    (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'INVALID_INPUT'),
  );

  const contractsSrc = readFileSync(resolve(process.cwd(), 'packages/remote-protocol/src/action-contracts.ts'), 'utf8');
  const mapBlock = contractsSrc.match(/export interface CoreHostActionSchemaMap\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const entries = mapBlock.match(/^\s*'[a-z][a-zA-Z0-9.]+'\s*:/gm) ?? [];
  const untypedOutputs = mapBlock.match(/output:\s*Record<string,\s*unknown>/g) ?? [];
  assert.ok(entries.length >= 100, `Expected >=100 typed actions in CoreHostActionSchemaMap, got ${entries.length}`);
  assert.equal(untypedOutputs.length, 0, 'CoreHostActionSchemaMap outputs must use concrete DTOs');
});
