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
  type HostActionInput,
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
        const re = /store\.(?:get|list|put|remove|search)(?:<[^>]*>)?\(\s*['"]([a-z0-9_:-]+)['"]/g;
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

test('P2-A: defineTypedHandler enforces optional Zod runtime validation and preserves gateway origin', async () => {
  const schema = z.object({ botId: z.string().min(1), count: z.number().int().min(0).optional() });
  let seenOrigin: unknown;
  const validated = defineTypedHandler(
    (input) => {
      seenOrigin = (input as Record<string, unknown>).origin;
      return { ok: true, id: input.botId, count: input.count ?? 0 };
    },
    { schema },
  );
  assert.deepEqual(
    await validated({ botId: 'bot-7', count: 3, origin: { principalId: 'member:alice', deviceId: 'dev-1' } }),
    { ok: true, id: 'bot-7', count: 3 },
  );
  assert.deepEqual(seenOrigin, { principalId: 'member:alice', deviceId: 'dev-1' });
  await assert.rejects(
    async () => validated({ botId: '' }),
    (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'INVALID_INPUT'),
  );
});

test('P2-A CR regressions: botGroups.create accepts null initialMembers and typed DTO contracts match real handlers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2a-cr-reg-'));
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
    const created = domains.handlers['botGroups.create']({
      name: 'Team Null',
      initialMembers: null,
    }) as { id: string; name: string };
    assert.equal(created.name, 'Team Null');

    const reordered = domains.handlers['botGroups.reorder']({ orderedIds: [created.id] }) as Array<{ id: string }>;
    assert.equal(reordered[0]?.id, created.id);

    const bot = domains.handlers['bots.save']({ name: 'ParityBot', role: 'helper' }) as { id: string };
    const sess = domains.handlers['conversations.create']({ botId: bot.id, title: 'Chat' }) as {
      id: string;
      version: number;
    };
    const page = domains.handlers['conversations.page']({
      botId: bot.id,
      sessionId: sess.id,
    } satisfies HostActionInput<'conversations.page'>) as HostActionOutput<'conversations.page'>;
    assert.ok(Array.isArray(page.items), 'conversations.page must return items array matching ConversationPageDto');

    // Verify Round 2 aligned outputs against real host handlers at runtime.
    const bgDeleted = domains.handlers['botGroups.delete']({
      groupId: created.id,
    } satisfies HostActionInput<'botGroups.delete'>) as HostActionOutput<'botGroups.delete'>;
    assert.equal(bgDeleted.deleted, true);
    assert.equal(bgDeleted.id, created.id);

    const flowGroup = domains.handlers['flowGroups.create']({ name: 'Ops Flows' }) as { id: string };
    const flow = domains.handlers['flows.save']({
      name: 'LayoutFlow',
      goal: 'Check layout',
      output: 'Summary',
      steps: [{ id: 's1', kind: 'instruction', title: 'Step 1', instruction: 'Run' }],
    }) as { id: string; version: number };
    const fgAssigned = domains.handlers['flowGroups.assign']({
      flowId: flow.id,
      groupId: flowGroup.id,
    } satisfies HostActionInput<'flowGroups.assign'>) as HostActionOutput<'flowGroups.assign'>;
    assert.deepEqual(fgAssigned, { flowId: flow.id, groupId: flowGroup.id });

    const savedLayout = domains.handlers['flows.saveLayout']({
      flowId: flow.id,
      expectedVersion: flow.version,
      layout: { viewport: { x: 40, y: 80, scale: 1.25 } },
    } satisfies HostActionInput<'flows.saveLayout'>) as HostActionOutput<'flows.saveLayout'> & {
      layout?: { viewport?: { x: number; y: number; scale: number } };
    };
    assert.deepEqual(savedLayout.layout?.viewport, { x: 40, y: 80, scale: 1.25 });

    const fgDeleted = domains.handlers['flowGroups.delete']({
      groupId: flowGroup.id,
    } satisfies HostActionInput<'flowGroups.delete'>) as HostActionOutput<'flowGroups.delete'>;
    assert.equal(fgDeleted.deleted, true);
    assert.equal(fgDeleted.groupId, flowGroup.id);
    assert.equal(fgDeleted.ungroupedCount, 1);

    const memBudget = domains.handlers['memory.budget']({
      botId: bot.id,
    } satisfies HostActionInput<'memory.budget'>) as HostActionOutput<'memory.budget'>;
    assert.equal(typeof memBudget.essentialBytes, 'number');
    assert.equal(typeof memBudget.essentialLimit, 'number');

    const savedMem = domains.handlers['memory.save']({ botId: bot.id, text: 'Keep it concise.' }) as {
      id: string;
      version: number;
    };
    const deletedMem = domains.handlers['memory.delete']({
      botId: bot.id,
      id: savedMem.id,
      expectedVersion: savedMem.version,
    } satisfies HostActionInput<'memory.delete'>) as HostActionOutput<'memory.delete'>;
    assert.deepEqual(deletedMem, { id: savedMem.id });

    const skillList = domains.handlers['skills.listForExecutor']({
      executor: { kind: 'bot', id: bot.id },
    } satisfies HostActionInput<'skills.listForExecutor'>) as HostActionOutput<'skills.listForExecutor'>;
    assert.ok(Array.isArray(skillList.globalSkills));
    assert.ok(Array.isArray(skillList.workspaceSkills));
    assert.ok(Array.isArray(skillList.systemSkills));

    const clearedSkills = domains.handlers['skills.clearOptOuts']({
      executor: { kind: 'bot', id: bot.id },
    } satisfies HostActionInput<'skills.clearOptOuts'>) as HostActionOutput<'skills.clearOptOuts'>;
    assert.equal(clearedSkills.cleared, 0);

    const clearedTools = domains.handlers['tools.clearOptOuts']({
      executor: { kind: 'bot', id: bot.id },
    } satisfies HostActionInput<'tools.clearOptOuts'>) as HostActionOutput<'tools.clearOptOuts'>;
    assert.equal(clearedTools.cleared, 0);

    const deletedSess = domains.handlers['conversations.delete']({
      botId: bot.id,
      sessionId: sess.id,
      expectedVersion: sess.version,
      confirmed: true,
    } satisfies HostActionInput<'conversations.delete'>) as HostActionOutput<'conversations.delete'>;
    assert.deepEqual(deletedSess, { sessionId: sess.id });

    await domains.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('code-health AST ratchet detects store.search and read(store, literal) while allowing STORE_TABLES', async () => {
  const { pathToFileURL } = await import('node:url');
  const scriptUrl = pathToFileURL(join(process.cwd(), 'scripts/check-code-health.mjs')).href;
  const { analyzeSourceFile } = (await import(scriptUrl)) as {
    analyzeSourceFile: (relPath: string, content: string) => { rawStoreTableLines: number[] };
  };
  const dirty = [
    "store.search('bots', 'q');",
    "ctx.store.search('memories', 'q');",
    "read<Bot>(store, 'bots', id, 'BOT_NOT_FOUND');",
    "read(ctx.store, 'flows', id, 'FLOW_NOT_FOUND');",
  ].join('\n');
  const dirtyReport = analyzeSourceFile('src/main/domains/example.ts', dirty);
  assert.equal(dirtyReport.rawStoreTableLines.length, 4);

  const clean = [
    "store.search(STORE_TABLES.bots, 'q');",
    "read<Bot>(store, STORE_TABLES.bots, id, 'BOT_NOT_FOUND');",
    "read(ctx.store, STORE_TABLES.flows, id, 'FLOW_NOT_FOUND');",
  ].join('\n');
  const cleanReport = analyzeSourceFile('src/main/domains/example.ts', clean);
  assert.equal(cleanReport.rawStoreTableLines.length, 0);
});
