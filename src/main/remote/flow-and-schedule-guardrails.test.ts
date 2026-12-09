import assert from 'node:assert/strict';
import test from 'node:test';
import type { Data, Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from './acl/types';
import { ENTITY_MUTATION_HANDLERS } from './gateway-handlers/entity-mutations';
import type { GatewayNativeActionContext, RemoteDeviceContext } from './gateway-handlers/types';
import { evaluateRemoteGuardrail } from './guardrails';

function createMemoryStore(seed: Record<string, Record<string, Item>> = {}): Store {
  const tables = new Map<string, Map<string, Item>>();
  for (const [table, rows] of Object.entries(seed)) {
    tables.set(table, new Map(Object.entries(rows)));
  }
  const ensureTable = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(table: string, id: string) => ensureTable(table).get(id) as T | undefined,
    list: <T extends Item>(table: string) => Array.from(ensureTable(table).values()) as T[],
    put: <T extends Item>(table: string, value: T) => {
      ensureTable(table).set(value.id, value);
      return value;
    },
    remove: (table: string, id: string) => {
      ensureTable(table).delete(id);
    },
    transaction: <T>(fn: () => T) => fn(),
  };
}

const OWNER_POLICY: PrincipalAclPolicy = {
  id: OWNER_PRINCIPAL_ID,
  version: 1,
  displayName: 'Owner',
  preset: 'owner',
  bots: { defaultMode: 'dedicated', grants: {}, canCreateDedicatedBot: true },
  groups: { defaultMode: 'chat_shared', grants: {} },
  flows: { defaultMode: 'run', grants: {}, canToggleSchedules: true },
  capabilities: {
    approvalAuthority: 'owner_full',
    workspaceBrowseAndDiff: true,
    workspaceApplyUndo: true,
    artifactDownload: true,
    attachmentUpload: true,
    canSelectBotModel: true,
    memoryAccess: 'full',
    allowHostMcpAndCua: true,
  },
  notifications: {
    receiveOwnRunResults: true,
    receiveAuthorizedFlowResults: true,
    receiveApprovals: true,
  },
  createdAt: 1,
  updatedAt: 1,
};

const DEVICE_CTX: RemoteDeviceContext = {
  deviceId: 'dev-mobile-1',
  deviceName: 'iPhone',
  platform: 'ios',
  principalId: OWNER_PRINCIPAL_ID,
  transportMode: 'lan',
};

test('remote.scheduleSave guardrail denies creating or mutating Flow directory inputs while allowing non-directory edits', () => {
  const store = createMemoryStore({
    [STORE_TABLES.flows]: {
      'flow-1': {
        id: 'flow-1',
        name: 'Repo Audit',
        inputFields: [
          { name: 'repoDir', label: 'Repo', type: 'directory' },
          { name: 'topic', label: 'Topic', type: 'text' },
        ],
      },
    },
    [STORE_TABLES.schedules]: {
      'sched-1': {
        id: 'sched-1',
        mode: 'flow',
        targetId: 'flow-1',
        input: { repoDir: '/Users/alice/workspace/repo', topic: 'weekly' },
      },
    },
  });

  // Creating a new Flow schedule with a directory value is blocked (L0).
  const createBlocked = evaluateRemoteGuardrail(
    store,
    'remote.scheduleSave',
    {
      mode: 'flow',
      targetId: 'flow-1',
      name: 'New Audit',
      input: { repoDir: '/Users/alice/other', topic: 'daily' },
    },
    DEVICE_CTX,
    OWNER_POLICY,
  );
  assert.equal(createBlocked.allowed, false);
  if (!createBlocked.allowed) {
    assert.equal(createBlocked.code, 'REMOTE_PRIVILEGE_REQUIRED');
  }

  // Mutating an existing schedule's directory value is blocked (L0).
  const mutateBlocked = evaluateRemoteGuardrail(
    store,
    'remote.scheduleSave',
    {
      id: 'sched-1',
      mode: 'flow',
      targetId: 'flow-1',
      name: 'Audit',
      input: { repoDir: '/etc', topic: 'daily' },
    },
    DEVICE_CTX,
    OWNER_POLICY,
  );
  assert.equal(mutateBlocked.allowed, false);

  // Attempting to wipe an existing Mac directory binding with "", "   ", null, or [] is blocked (L0).
  for (const wipeValue of ['', '   ', null, []]) {
    const wipeBlocked = evaluateRemoteGuardrail(
      store,
      'remote.scheduleSave',
      {
        id: 'sched-1',
        mode: 'flow',
        targetId: 'flow-1',
        name: 'Audit',
        input: { repoDir: wipeValue, topic: 'daily' },
      },
      DEVICE_CTX,
      OWNER_POLICY,
    );
    assert.equal(wipeBlocked.allowed, false, `Expected wipe value ${JSON.stringify(wipeValue)} to be blocked`);
  }

  // Editing only non-directory inputs while omitting the directory field is allowed.
  const editAllowed = evaluateRemoteGuardrail(
    store,
    'remote.scheduleSave',
    {
      id: 'sched-1',
      mode: 'flow',
      targetId: 'flow-1',
      name: 'Audit',
      input: { topic: 'daily' },
    },
    DEVICE_CTX,
    OWNER_POLICY,
  );
  assert.equal(editAllowed.allowed, true);
});

test('remote.scheduleSave preserves Mac-configured directory inputs when Mobile omits them on update', async () => {
  const store = createMemoryStore({
    [STORE_TABLES.flows]: {
      'flow-1': {
        id: 'flow-1',
        name: 'Repo Audit',
        inputFields: [
          { name: 'repoDir', label: 'Repo', type: 'directory' },
          { name: 'topic', label: 'Topic', type: 'text' },
        ],
      },
    },
    [STORE_TABLES.schedules]: {
      'sched-1': {
        id: 'sched-1',
        mode: 'flow',
        targetId: 'flow-1',
        input: { repoDir: '/Users/alice/workspace/repo', topic: 'weekly' },
      },
    },
  });

  let forwardedPayload: Data | undefined;
  const ctx = {
    store,
    invokeHostAction: async (_action: string, input?: Data) => {
      forwardedPayload = input;
      return { ok: true as const, value: { id: 'sched-1', mode: 'flow', targetId: 'flow-1' } };
    },
    eventBus: {
      emitFlowsOverview: () => {},
      emitBotSessionsChanged: () => {},
    },
  } as unknown as GatewayNativeActionContext;

  const res = await ENTITY_MUTATION_HANDLERS['remote.scheduleSave']!(
    ctx,
    { id: 'sched-1', mode: 'flow', targetId: 'flow-1', input: { topic: 'daily' } },
    DEVICE_CTX,
    OWNER_POLICY,
    'remote.scheduleSave',
  );
  assert.ok(res && res.ok);
  assert.deepEqual(forwardedPayload?.input, {
    repoDir: '/Users/alice/workspace/repo',
    topic: 'daily',
  });
});

test('remote.flowSave forwards preRunGuard to flows.save', async () => {
  const store = createMemoryStore({
    [STORE_TABLES.flows]: {
      'flow-1': {
        id: 'flow-1',
        name: 'Release Digest',
        goal: 'Summarize commits',
        steps: [{ id: 's1', title: 'Summarize', prompt: 'Summarize' }],
        workspacePath: '/Users/alice/repo',
        permissionPolicy: 'workspace_auto',
      },
    },
  });

  let forwardedPayload: Data | undefined;
  const ctx = {
    store,
    invokeHostAction: async (_action: string, input?: Data) => {
      forwardedPayload = input;
      return { ok: true as const, value: { id: 'flow-1' } };
    },
    eventBus: {
      emitFlowsOverview: () => {},
    },
  } as unknown as GatewayNativeActionContext;

  const res = await ENTITY_MUTATION_HANDLERS['remote.flowSave']!(
    ctx,
    {
      id: 'flow-1',
      name: 'Release Digest',
      goal: 'Summarize commits',
      steps: [{ id: 's1', title: 'Summarize', prompt: 'Summarize' }],
      notifyPolicy: 'on_error_only',
      silentWhenNoUpdate: true,
      preRunGuard: { mode: 'file_exists', path: 'CHANGELOG.md', applyOnManual: false },
    },
    DEVICE_CTX,
    OWNER_POLICY,
    'remote.flowSave',
  );
  assert.ok(res && res.ok);
  assert.deepEqual(forwardedPayload?.preRunGuard, {
    mode: 'file_exists',
    path: 'CHANGELOG.md',
    applyOnManual: false,
  });
  assert.equal(forwardedPayload?.notifyPolicy, 'on_error_only');
  assert.equal(forwardedPayload?.silentWhenNoUpdate, true);
});

test('remote.flowSave restores Mac directory defaultValue when omitted and forwards selection: null cleanly', async () => {
  const store = createMemoryStore({
    [STORE_TABLES.flows]: {
      'flow-dir': {
        id: 'flow-dir',
        name: 'Dir Flow',
        goal: 'Check repo',
        steps: [{ id: 's1', title: 'Check', prompt: 'Check' }],
        inputFields: [
          { name: 'repoDir', label: 'Repo', type: 'directory', defaultValue: '/Users/alice/Documents/TideHand' },
          { name: 'branch', label: 'Branch', type: 'text', defaultValue: 'main' },
        ],
        selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
        permissionPolicy: 'workspace_auto',
      },
    },
  });

  // Mobile strips directory defaultValue before sending policy/model patches so projector redaction never trips L0.
  const remoteInput: Data = JSON.parse(
    JSON.stringify({
      id: 'flow-dir',
      name: 'Dir Flow',
      goal: 'Check repo',
      steps: [{ id: 's1', title: 'Check', prompt: 'Check' }],
      inputFields: [
        { name: 'repoDir', label: 'Repo', type: 'directory' },
        { name: 'branch', label: 'Branch', type: 'text', defaultValue: 'main' },
      ],
      selection: null,
      notifyPolicy: 'on_error_only',
    }),
  );

  const guardRes = evaluateRemoteGuardrail(store, 'remote.flowSave', remoteInput, DEVICE_CTX, OWNER_POLICY);
  assert.equal(guardRes.allowed, true);

  let forwardedPayload: Data | undefined;
  const ctx = {
    store,
    invokeHostAction: async (_action: string, input?: Data) => {
      forwardedPayload = input;
      return { ok: true as const, value: { id: 'flow-dir' } };
    },
    eventBus: {
      emitFlowsOverview: () => {},
    },
  } as unknown as GatewayNativeActionContext;

  const res = await ENTITY_MUTATION_HANDLERS['remote.flowSave']!(
    ctx,
    remoteInput,
    DEVICE_CTX,
    OWNER_POLICY,
    'remote.flowSave',
  );
  assert.ok(res && res.ok);
  assert.equal(Object.hasOwn(forwardedPayload ?? {}, 'selection'), true);
  assert.equal(forwardedPayload?.selection, null);
  assert.deepEqual(forwardedPayload?.inputFields, [
    { name: 'repoDir', label: 'Repo', type: 'directory', defaultValue: '/Users/alice/Documents/TideHand' },
    { name: 'branch', label: 'Branch', type: 'text', defaultValue: 'main' },
  ]);
});
