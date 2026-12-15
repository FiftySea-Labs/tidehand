import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Item, Models, ModelSelection, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createModels } from '../../models';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { createDomains } from '../index';
import { selectionsEqual } from './session-model-override';
import type { Bot, Session } from './types';

function makeDomainHarness(opts?: { execute?: Models['execute']; steerCapability?: Models['steerCapability'] }) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-session-model-override-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });
  let handler: Models['execute'] = opts?.execute ?? (async () => ({ text: 'ok' }));
  const models: Models = {
    handlers: {},
    execute: (execution) => handler(execution),
    steerCapability: opts?.steerCapability,
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    dir,
    wsDir,
    store,
    aclStore,
    runtime,
    domains,
    setModel(next: Models['execute']) {
      handler = next;
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedModelCatalog(store: ReturnType<typeof openWorkspace>) {
  const now = Date.now();
  store.put(STORE_TABLES.model_connections, {
    id: 'conn-default',
    kind: 'pi',
    name: 'Default Provider',
    enabled: true,
    identityEpoch: 1,
    createdAt: now,
  });
  store.put(STORE_TABLES.models, {
    id: 'cat-default',
    connectionId: 'conn-default',
    identityEpoch: 1,
    modelId: 'default-small',
    name: 'Default Small',
    available: true,
    configured: true,
    verified: true,
    contextWindow: 64_000,
    efforts: ['low', 'medium', 'high'],
  });
  store.put(STORE_TABLES.model_connections, {
    id: 'conn-temp',
    kind: 'pi',
    name: 'Temp Provider',
    enabled: true,
    identityEpoch: 1,
    createdAt: now + 1,
  });
  store.put(STORE_TABLES.models, {
    id: 'cat-temp',
    connectionId: 'conn-temp',
    identityEpoch: 1,
    modelId: 'temp-large',
    name: 'Temp Large',
    available: true,
    configured: true,
    verified: true,
    contextWindow: 256_000,
    efforts: ['low', 'medium', 'high'],
  });
}

test('AC-SMO-1/2/3/4/6: session modelOverride scopes to one conversation, ignores schedules/object_call, normalizes default, and updates context & steerCapability', async () => {
  const seenSelections: Array<{ runId: string; trigger: string; selection: ModelSelection | undefined }> = [];
  const h = makeDomainHarness({
    execute: async (execution) => {
      seenSelections.push({
        runId: execution.run.id,
        trigger: execution.run.request.trigger,
        selection: execution.run.request.modelOverride ?? execution.prepared.selection,
      });
      return { text: 'ok' };
    },
    steerCapability: (sel) => (sel?.kind === 'direct' && sel.modelId === 'temp-large' ? 'native' : 'queue-only'),
  });

  try {
    seedModelCatalog(h.store);
    const botDefault: ModelSelection = { kind: 'direct', connectionId: 'conn-default', modelId: 'default-small' };
    const tempModel: ModelSelection = {
      kind: 'direct',
      connectionId: 'conn-temp',
      modelId: 'temp-large',
      effort: 'high',
    };
    const singleTurnOverride: ModelSelection = {
      kind: 'direct',
      connectionId: 'conn-temp',
      modelId: 'temp-large',
      effort: 'low',
    };

    const bot = h.domains.handlers['bots.save']!({
      name: 'Analyst BOT',
      role: 'Analyze stocks.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
      selection: botDefault,
    }) as Bot;
    const initialBotVersion = bot.version;

    const sessA = h.domains.handlers['conversations.create']!({ botId: bot.id, title: 'Chat A' }) as Session;
    const sessB = h.domains.handlers['conversations.create']!({ botId: bot.id, title: 'Chat B' }) as Session;

    // 1. Set temporary override on Session A: BOT record & version remain untouched, Session B unaffected.
    const updatedA = h.domains.handlers['conversations.setModelOverride']!({
      botId: bot.id,
      sessionId: sessA.id,
      selection: tempModel,
    }) as Session;
    assert.ok(selectionsEqual(updatedA.modelOverride, tempModel));
    assert.equal(typeof updatedA.modelOverrideUpdatedAt, 'number');

    const freshBot = h.domains.handlers['bots.get']!({ id: bot.id }) as Bot;
    assert.equal(freshBot.version, initialBotVersion, 'Session override must NOT bump bot.version');
    assert.ok(selectionsEqual(freshBot.selection, botDefault), 'Session override must NOT mutate bot.selection');

    const freshSessB = h.store.get<Session>(STORE_TABLES.bot_sessions, sessB.id)!;
    assert.equal(freshSessB.modelOverride, undefined, 'Sibling session must remain unaffected');

    // 2. conversations.context reflects Session A's 256k context window vs Session B's 64k window.
    const ctxA = h.domains.handlers['conversations.context']!({ botId: bot.id, sessionId: sessA.id }) as {
      windowTokens: number;
    };
    const ctxB = h.domains.handlers['conversations.context']!({ botId: bot.id, sessionId: sessB.id }) as {
      windowTokens: number;
    };
    assert.equal(ctxA.windowTokens, 256_000);
    assert.equal(ctxB.windowTokens, 64_000);

    // 3. runs.steerCapability respects sessionId override vs sibling default.
    const steerA = h.runtime.handlers['runs.steerCapability']!({ botId: bot.id, sessionId: sessA.id }) as {
      mode: string;
    };
    const steerB = h.runtime.handlers['runs.steerCapability']!({ botId: bot.id, sessionId: sessB.id }) as {
      mode: string;
    };
    assert.equal(steerA.mode, 'native');
    assert.equal(steerB.mode, 'queue-only');

    // 4. Interactive send in Session A uses tempModel; interactive send in Session B uses botDefault.
    const sendA = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: sessA.id,
      requestId: 'req-a1',
      text: 'Hello A',
    }) as { runId: string; messageId: string };
    await h.runtime.runs.wait(sendA.runId);
    assert.ok(selectionsEqual(seenSelections.at(-1)?.selection, tempModel));

    const sendB = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: sessB.id,
      requestId: 'req-b1',
      text: 'Hello B',
    }) as { runId: string };
    await h.runtime.runs.wait(sendB.runId);
    assert.ok(selectionsEqual(seenSelections.at(-1)?.selection, botDefault));

    // 5. Explicit per-run modelOverride (e.g. SwitchOffer / single-turn retry) wins over session.modelOverride.
    const sendAOnce = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: sessA.id,
      requestId: 'req-a-once',
      text: 'One-shot override',
      modelOverride: singleTurnOverride,
    }) as { runId: string };
    await h.runtime.runs.wait(sendAOnce.runId);
    assert.ok(selectionsEqual(seenSelections.at(-1)?.selection, singleTurnOverride));

    // 6. Schedule & object_call targeting Session A strictly IGNORE session.modelOverride.
    const schedRun = h.runtime.runs.start({
      requestId: 'req-sched-a',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sessA.id },
      input: { text: 'Scheduled check' },
    });
    await h.runtime.runs.wait(schedRun.id);
    assert.ok(
      selectionsEqual(seenSelections.at(-1)?.selection, botDefault),
      'Schedule run must ignore session.modelOverride',
    );

    const callRun = h.runtime.runs.start({
      requestId: 'req-call-a',
      trigger: 'object_call',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sessA.id },
      input: { text: 'Delegated check' },
    });
    await h.runtime.runs.wait(callRun.id);
    assert.ok(
      selectionsEqual(seenSelections.at(-1)?.selection, botDefault),
      'object_call run must ignore session.modelOverride',
    );

    // 7. Fork clears modelOverride; brand-new send with sessionModelOverride persists it on new session.
    const forked = h.domains.handlers['conversations.fork']!({
      botId: bot.id,
      sessionId: sessA.id,
      fromMessageId: sendA.messageId,
    }) as Session;
    assert.equal(
      forked.modelOverride,
      undefined,
      'Forked conversation should inherit default without copying override',
    );

    const newWithOverride = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-new-draft',
      text: 'Start with temp model',
      sessionModelOverride: tempModel,
    }) as { sessionId: string; runId: string };
    await h.runtime.runs.wait(newWithOverride.runId);
    const createdSess = h.store.get<Session>(STORE_TABLES.bot_sessions, newWithOverride.sessionId)!;
    assert.ok(selectionsEqual(createdSess.modelOverride, tempModel));
    assert.ok(selectionsEqual(seenSelections.at(-1)?.selection, tempModel));

    // 8. Selecting the exact BOT default normalizes session.modelOverride back to undefined.
    const normalizedA = h.domains.handlers['conversations.setModelOverride']!({
      botId: bot.id,
      sessionId: sessA.id,
      selection: botDefault,
    }) as Session;
    assert.equal(normalizedA.modelOverride, undefined, 'Selecting exact BOT default should clear modelOverride');
  } finally {
    await h.cleanup();
  }
});

test('AC-SMO-5: returning from temporary direct override back to default modelRoute preserves bounded history under ask_on_cross_provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-route-return-'));
  const store = openWorkspace(dir);
  const secretsMap = new Map<string, string>();
  const receivedPrompts: Array<{ connectionId: string; messages: Array<{ role: string; content: string }> }> = [];

  try {
    const models = createModels(
      store,
      {
        get: async (k) => secretsMap.get(k),
        set: async (k, v) => {
          secretsMap.set(k, v);
        },
        remove: async (k) => {
          secretsMap.delete(k);
        },
      },
      {
        runtimes: {
          pi: {
            tools: true,
            catalog: async () => [{ modelId: 'text-1', name: 'Text 1', contextWindow: 128_000 }],
            run: async (req) => {
              req.sent();
              req.accepted();
              if (req.messages[0]?.content === 'Reply with OK.') {
                return { text: 'OK' };
              }
              receivedPrompts.push({
                connectionId: req.connection.id,
                messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
              });
              return { text: 'ok', handle: `h-${req.connection.id}-${receivedPrompts.length}` };
            },
          },
        },
      },
    );

    const api = (action: string, input: Data = {}) =>
      models.handlers[`models.${action}`]!(input) as Promise<Record<string, unknown>>;

    const connRoute = (await api('saveConnection', {
      kind: 'pi',
      name: 'RouteProvider',
      baseUrl: 'http://127.0.0.1:6101/v1',
      apiKey: 'k1',
    })) as { id: string };
    const connTemp = (await api('saveConnection', {
      kind: 'pi',
      name: 'TempProvider',
      baseUrl: 'http://127.0.0.1:6102/v1',
      apiKey: 'k2',
    })) as { id: string };
    for (const c of [connRoute, connTemp]) {
      await api('saveManualModel', { connectionId: c.id, modelId: 'text-1', name: 'Text 1' });
      await api('test', { connectionId: c.id, modelId: 'text-1' });
    }
    const route = (await api('saveRoute', {
      name: 'Default Smart Route',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: false,
      candidates: [{ connectionId: connRoute.id, modelId: 'text-1', enabled: true }],
    })) as { id: string };
    await api('setHandoffPolicy', { policy: 'ask_on_cross_provider' });

    const sessionId = 'sess-return-route';
    const makeExec = (
      selection: ModelSelection,
      explicitModelSwitch: boolean,
    ): { exec: Execution; approvals: Data[] } => {
      const approvals: Data[] = [];
      const exec: Execution = {
        run: {
          id: `run-${receivedPrompts.length + 1}`,
          status: 'running',
          lastSeq: 0,
          text: '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          attempts: [],
          request: {
            requestId: `req-${receivedPrompts.length + 1}`,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId },
            input: { text: 'Continue with the analysis' },
          },
        },
        prepared: {
          selection,
          sessionMode: 'resume_owned',
          sessionRef: sessionId,
          metadata: {
            handoffSystem: 'Analyst constraints',
            ...(explicitModelSwitch && selection.kind === 'direct' ? { explicitModelSwitch: true } : {}),
            ...(explicitModelSwitch && selection.kind !== 'direct' ? { explicitRouteSwitchEligible: true } : {}),
          },
          messages: [
            { role: 'system', content: 'You are an analyst.' },
            { role: 'user', content: 'CRITICAL_PRIOR_TOPIC_51WORLD' },
            { role: 'assistant', content: 'Analyzed 51WORLD valuation.' },
            { role: 'user', content: 'Continue with the analysis' },
          ],
        },
        signal: new AbortController().signal,
        attempt: () => 'att-1',
        phase: () => undefined,
        delta: () => undefined,
        callTool: async () => undefined,
        ask: async (_kind, details) => {
          approvals.push(details);
          return { decision: 'allow' };
        },
      };
      return { exec, approvals };
    };

    // Turn 1: Start on default modelRoute
    const t1 = makeExec({ kind: 'modelRoute', routeId: route.id }, true);
    await models.execute(t1.exec);
    assert.equal(t1.approvals.length, 0);

    // Turn 2: Temporary direct override to TempProvider
    const t2 = makeExec({ kind: 'direct', connectionId: connTemp.id, modelId: 'text-1' }, true);
    await models.execute(t2.exec);
    assert.equal(t2.approvals.length, 0);
    assert.equal(receivedPrompts.at(-1)?.connectionId, connTemp.id);
    assert.ok(receivedPrompts.at(-1)?.messages.some((m) => m.content.includes('CRITICAL_PRIOR_TOPIC_51WORLD')));

    // Turn 3: Reset back to default modelRoute -> MUST skip model_handoff prompt AND preserve bounded history!
    receivedPrompts.length = 0;
    const t3 = makeExec({ kind: 'modelRoute', routeId: route.id }, true);
    await models.execute(t3.exec);
    assert.equal(t3.approvals.length, 0, 'Explicit return to default modelRoute must not prompt model_handoff');
    assert.equal(receivedPrompts.at(-1)?.connectionId, connRoute.id);
    assert.ok(
      receivedPrompts.at(-1)?.messages.some((m) => m.content.includes('CRITICAL_PRIOR_TOPIC_51WORLD')),
      'Explicit return from direct override back to default modelRoute must preserve bounded history',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-SMO-7: ACL enforces session ownership AND canSelectBotModel on conversations.setModelOverride, create, and send', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-smo-acl-'));
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    store.put<Item>(STORE_TABLES.bots, {
      id: 'bot-1',
      version: 1,
      name: 'Shared BOT',
      role: 'Helper',
      archived: false,
    });
    store.put<Item>(STORE_TABLES.bot_sessions, {
      id: 'sess-owner',
      version: 1,
      botId: 'bot-1',
      title: 'Owner private',
      purpose: 'chat',
      ownerPrincipalId: 'owner',
      visibility: 'private',
      archived: false,
    });
    store.put<Item>(STORE_TABLES.bot_sessions, {
      id: 'sess-member',
      version: 1,
      botId: 'bot-1',
      title: 'Member private',
      purpose: 'chat',
      ownerPrincipalId: 'member-1',
      visibility: 'private',
      archived: false,
    });

    const memberNoModel = aclStore.savePrincipal({
      id: 'member-1',
      preset: 'custom',
      displayName: 'Member No Model',
      bots: { grants: { 'bot-1': 'chat_isolated' } },
      capabilities: { canSelectBotModel: false },
    });
    const memberWithModel = aclStore.savePrincipal({
      id: 'member-1',
      preset: 'custom',
      displayName: 'Member With Model',
      bots: { grants: { 'bot-1': 'chat_isolated' } },
      capabilities: { canSelectBotModel: true },
    });

    const tempSel = { kind: 'direct', connectionId: 'conn-temp', modelId: 'temp-large' };

    // Without canSelectBotModel -> blocked on setModelOverride, create(modelOverride), send(sessionModelOverride)
    const d1 = enforcer.authorizeRpc(memberNoModel, 'conversations.setModelOverride', {
      botId: 'bot-1',
      sessionId: 'sess-member',
      selection: tempSel,
    });
    assert.equal(d1.allowed, false);
    assert.equal(d1.allowed ? undefined : d1.code, 'ACL_FORBIDDEN');

    const d2 = enforcer.authorizeRpc(memberNoModel, 'conversations.create', {
      botId: 'bot-1',
      modelOverride: tempSel,
    });
    assert.equal(d2.allowed, false);
    assert.equal(d2.allowed ? undefined : d2.code, 'ACL_FORBIDDEN');

    const d3 = enforcer.authorizeRpc(memberNoModel, 'conversations.send', {
      botId: 'bot-1',
      text: 'hi',
      sessionModelOverride: tempSel,
    });
    assert.equal(d3.allowed, false);
    assert.equal(d3.allowed ? undefined : d3.code, 'ACL_FORBIDDEN');

    // With canSelectBotModel -> allowed on own session, blocked on owner's private session!
    assert.equal(
      enforcer.authorizeRpc(memberWithModel, 'conversations.setModelOverride', {
        botId: 'bot-1',
        sessionId: 'sess-member',
        selection: tempSel,
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(memberWithModel, 'conversations.setModelOverride', {
        botId: 'bot-1',
        sessionId: 'sess-owner',
        selection: tempSel,
      }).allowed,
      false,
    );

    // P1-2: runs.steerCapability must enforce optionalSession ownership check
    assert.equal(
      enforcer.authorizeRpc(memberWithModel, 'runs.steerCapability', {
        botId: 'bot-1',
        sessionId: 'sess-member',
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(memberWithModel, 'runs.steerCapability', {
        botId: 'bot-1',
        sessionId: 'sess-owner',
      }).allowed,
      false,
    );

    // P1-1: remote.botSelectModel must block non-owner from mutating owner's shared BOT default,
    // while still permitting dedicated BOTs owned by that principal.
    assert.equal(
      enforcer.authorizeRpc(memberWithModel, 'remote.botSelectModel', {
        botId: 'bot-1',
        selection: tempSel,
      }).allowed,
      false,
    );
    store.put<Item>(STORE_TABLES.bots, {
      id: 'bot-dedicated',
      version: 1,
      name: 'Member Dedicated BOT',
      role: 'Helper',
      dedicatedPrincipalId: 'member-1',
      archived: false,
    });
    const memberWithDedicated = aclStore.savePrincipal({
      id: 'member-1',
      preset: 'custom',
      displayName: 'Member With Dedicated',
      bots: { grants: { 'bot-1': 'chat_isolated', 'bot-dedicated': 'dedicated' } },
      capabilities: { canSelectBotModel: true },
    });
    assert.equal(
      enforcer.authorizeRpc(memberWithDedicated, 'remote.botSelectModel', {
        botId: 'bot-dedicated',
        selection: tempSel,
      }).allowed,
      true,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3 & P1-5: clearing temporary override back to automaticDefaultSelection skips model_handoff and emits onSessionChanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-smo-autodefault-'));
  const store = openWorkspace(dir);
  const secretsMap = new Map<string, string>();
  const secrets = {
    get: async (k: string) => secretsMap.get(k),
    set: async (k: string, v: string) => {
      secretsMap.set(k, v);
    },
    remove: async (k: string) => {
      secretsMap.delete(k);
    },
  };
  const receivedPrompts: Array<{ connectionId: string; messages: Array<{ role: string; content: string }> }> = [];
  const changedSessions: Array<{ botId: string; sessionId: string }> = [];
  try {
    const models = createModels(store, secrets, {
      runtimes: {
        pi: {
          tools: true,
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1', contextWindow: 128_000 }],
          run: async (req) => {
            req.sent();
            req.accepted();
            if (req.messages[0]?.content === 'Reply with OK.') {
              return { text: 'OK' };
            }
            receivedPrompts.push({
              connectionId: req.connection.id,
              messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
            });
            return {
              text: `reply-from-${req.connection.id}`,
              handle: `handle-${req.connection.id}-${receivedPrompts.length}`,
            };
          },
        },
      },
    });
    const api = (action: string, input: Data = {}) =>
      models.handlers[`models.${action}`]!(input) as Promise<Record<string, unknown>>;

    const connAuto = (await api('saveConnection', {
      kind: 'pi',
      name: 'AutoDefaultConn',
      baseUrl: 'http://127.0.0.1:6201/v1',
      apiKey: 'sk-auto-1',
    })) as { id: string };
    const connTemp = (await api('saveConnection', {
      kind: 'pi',
      name: 'TempOverrideConn',
      baseUrl: 'http://127.0.0.1:6202/v1',
      apiKey: 'sk-temp-2',
    })) as { id: string };
    for (const c of [connAuto, connTemp]) {
      await api('saveManualModel', { connectionId: c.id, modelId: 'text-1', name: 'Text 1' });
      await api('test', { connectionId: c.id, modelId: 'text-1' });
    }
    await api('setHandoffPolicy', { policy: 'ask_on_cross_provider' });

    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, secrets, undefined, {
      root: dir,
      onSessionChanged: (botId, sessionId) => changedSessions.push({ botId, sessionId }),
    });
    runtime.configure(domains, models);

    // BOT has NO saved selection, and workspace has NO saved default -> automaticDefaultSelection picks connAuto.
    const bot = domains.handlers['bots.save']!({ name: 'NoDefaultBot', role: 'Helper' }) as { id: string };
    const sess = domains.handlers['conversations.create']!({ botId: bot.id, title: 'AutoDefaultChat' }) as {
      id: string;
    };

    const runInteractiveTurn = async (promptText: string) => {
      const sent = domains.handlers['conversations.send']!({
        botId: bot.id,
        sessionId: sess.id,
        requestId: `req-${Date.now()}-${Math.random()}`,
        text: promptText,
      }) as { runId: string };
      const run = store.get<Run>(STORE_TABLES.runs, sent.runId)!;
      const prepared = await domains.prepare(run);
      const approvals: Array<Record<string, unknown>> = [];
      const res = await models.execute({
        run,
        prepared,
        signal: new AbortController().signal,
        attempt: () => 'att-auto',
        phase: () => undefined,
        delta: () => undefined,
        callTool: async () => undefined,
        ask: async (_kind, details) => {
          approvals.push(details);
          return { decision: 'allow' };
        },
      });
      domains.settle(
        {
          ...run,
          status: 'succeeded',
          text: res.text ?? '',
          finishedAt: Date.now(),
        },
        prepared,
      );
      return { prepared, approvals };
    };

    // Turn 1: Automatic default selects one of the two connections deterministically.
    const t1 = await runInteractiveTurn('Remember TOPIC_ALPHA_123 for later');
    assert.equal(t1.approvals.length, 0);
    const autoDefaultConnId = receivedPrompts.at(-1)!.connectionId;
    const tempOverrideConnId = autoDefaultConnId === connAuto.id ? connTemp.id : connAuto.id;

    // Set temporary override to the other connection -> emits onSessionChanged
    changedSessions.length = 0;
    domains.handlers['conversations.setModelOverride']!({
      botId: bot.id,
      sessionId: sess.id,
      selection: { kind: 'direct', connectionId: tempOverrideConnId, modelId: 'text-1' },
    });
    assert.deepEqual(changedSessions, [{ botId: bot.id, sessionId: sess.id }]);

    // Turn 2: Temporary override -> tempOverrideConnId
    const t2 = await runInteractiveTurn('Analyze TOPIC_ALPHA_123 with Temp');
    assert.equal(t2.approvals.length, 0);
    assert.equal(receivedPrompts.at(-1)?.connectionId, tempOverrideConnId);
    assert.ok(receivedPrompts.at(-1)?.messages.some((m) => m.content.includes('TOPIC_ALPHA_123')));

    // Clear temporary override back to automatic default -> emits onSessionChanged again
    changedSessions.length = 0;
    domains.handlers['conversations.setModelOverride']!({
      botId: bot.id,
      sessionId: sess.id,
      selection: null,
    });
    assert.deepEqual(changedSessions, [{ botId: bot.id, sessionId: sess.id }]);

    // Turn 3: Back to automatic default -> MUST mark explicitModelSwitch, 0 approvals, preserve history!
    receivedPrompts.length = 0;
    const t3 = await runInteractiveTurn('Continue discussing TOPIC_ALPHA_123');
    assert.equal(t3.prepared.metadata?.explicitModelSwitch, true);
    assert.equal(t3.approvals.length, 0, 'Clearing override back to automatic default must not trigger model_handoff');
    assert.equal(receivedPrompts.at(-1)?.connectionId, autoDefaultConnId);
    assert.ok(
      receivedPrompts.at(-1)?.messages.some((m) => m.content.includes('TOPIC_ALPHA_123')),
      'Clearing override back to automatic default must preserve bounded conversation history',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
