import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { projectRemoteResult } from './projector';

test('projectRemoteResult(models.list) excludes removed, disconnected, and disabled connections and their models/routes', () => {
  const projected = projectRemoteResult('models.list', {
    connections: [
      {
        id: 'conn-removed-ag',
        name: 'Google · Antigravity',
        kind: 'antigravity',
        enabled: false,
        removed: true,
        disconnected: true,
      },
      {
        id: 'conn-disabled',
        name: 'Disabled OpenAI',
        kind: 'codex',
        enabled: false,
      },
      {
        id: 'conn-active',
        name: 'DeepSeek',
        kind: 'pi',
        enabled: true,
        status: 'connected',
      },
    ],
    models: [
      { id: 'gemini-3-pro', connectionId: 'conn-removed-ag', label: 'Gemini 3 Pro', available: true },
      { id: 'gpt-disabled', connectionId: 'conn-disabled', label: 'GPT Disabled', available: true },
      { id: 'deepseek-flash', connectionId: 'conn-active', label: 'deepseek-flash', available: true },
      { id: 'deepseek-hidden', connectionId: 'conn-active', label: 'Hidden', available: true, hidden: true },
      { id: 'deepseek-unavail', connectionId: 'conn-active', label: 'Unavailable', available: false },
    ],
    routes: [
      { id: 'route-ag-only', name: 'AG Pool', targets: [{ connectionId: 'conn-removed-ag' }] },
      { id: 'route-active', name: 'Active Pool', targets: [{ connectionId: 'conn-active' }] },
    ],
    selection: { kind: 'direct', connectionId: 'conn-active', modelId: 'deepseek-flash' },
    botSelection: { kind: 'direct', connectionId: 'conn-active', modelId: 'deepseek-flash', effort: 'medium' },
    botInheritsFlow: false,
  }) as {
    connections: Array<{ id: string }>;
    models: Array<{ id: string }>;
    routes: Array<{ id: string }>;
    botSelection: Record<string, unknown>;
    botInheritsFlow: boolean;
  };

  deepEqual(
    projected.connections.map((c) => c.id),
    ['conn-active'],
  );
  deepEqual(
    projected.models.map((m) => m.id),
    ['deepseek-flash'],
  );
  deepEqual(
    projected.routes.map((r) => r.id),
    ['route-active'],
  );
  equal(projected.botSelection.modelId, 'deepseek-flash');
  equal(projected.botInheritsFlow, false);
});

test('projectRemoteResult(models.list) preserves ACL-scrubbed non-owner models when connections are empty', () => {
  const projected = projectRemoteResult('models.list', {
    connections: [],
    connectionsScrubbed: true,
    models: [
      { id: 'm1', modelId: 'gpt-4o', name: 'GPT-4o' },
      { id: 'm2', modelId: 'disabled-model', name: 'Disabled', disabled: true },
    ],
    routes: [],
  }) as {
    connections: unknown[];
    connectionsScrubbed?: boolean;
    models: Array<{ modelId: string }>;
    routes: unknown[];
  };

  deepEqual(projected.connections, []);
  equal(projected.connectionsScrubbed, true);
  deepEqual(projected.routes, []);
  deepEqual(
    projected.models.map((m) => m.modelId),
    ['gpt-4o'],
  );
});

test('projectRemoteResult(models.list) projects allowlisted pluginCapabilities while stripping host paths and secrets', () => {
  const projected = projectRemoteResult('models.list', {
    connections: [
      {
        id: 'conn-dsh',
        name: 'DeepSeek Harness (ACP)',
        kind: 'acp-plugin',
        presetId: 'deepseek-harness',
        executable: '/opt/homebrew/bin/dsh',
        executableArgs: ['--profile', 'acp'],
        profileId: 'prof-secret-123',
        secretId: 'model-secret-xyz',
        pluginCapabilities: {
          tools: true,
          permissionGate: false,
          sameTurnSteer: false,
          efforts: true,
          models: true,
          streamingMode: 'step-committed',
          leakedInternalPath: '/Users/dev/secret',
        },
        enabled: true,
      },
    ],
    models: [{ id: 'deepseek-v4-pro', connectionId: 'conn-dsh', label: 'DeepSeek V4 Pro', available: true }],
    routes: [
      {
        id: 'route-dsh',
        name: 'DSH Route',
        candidates: [{ connectionId: 'conn-dsh', enabled: true }],
      },
      {
        id: 'route-dead',
        name: 'Dead Candidate Route',
        candidates: [{ connectionId: 'conn-missing', enabled: true }],
      },
    ],
  }) as {
    connections: Array<Record<string, unknown>>;
    routes: Array<{ id: string }>;
  };

  equal(projected.connections.length, 1);
  const conn = projected.connections[0];
  deepEqual(conn.pluginCapabilities, {
    tools: true,
    permissionGate: false,
    sameTurnSteer: false,
    efforts: true,
    models: true,
    streamingMode: 'step-committed',
  });
  equal(conn.executable, undefined);
  equal(conn.executableArgs, undefined);
  equal(conn.profileId, undefined);
  equal(conn.secretId, undefined);
  deepEqual(
    projected.routes.map((r) => r.id),
    ['route-dsh'],
  );
});

test('models.list projection preserves Magpie supplierLabel and opaqueRoute for mobile disambiguation', () => {
  const projected = projectRemoteResult('models.list', {
    connections: [
      {
        id: 'conn-magpie',
        name: 'Magpie',
        kind: 'pi',
        presetId: 'magpie',
        enabled: true,
        secretId: 'secret-magpie',
      },
    ],
    models: [
      {
        id: 'one/deepseek-v4',
        modelId: 'one/deepseek-v4',
        connectionId: 'conn-magpie',
        name: 'DeepSeek V4',
        supplierLabel: 'Supplier A',
        opaqueRoute: true,
        available: true,
      },
      {
        id: 'two/deepseek-v4',
        modelId: 'two/deepseek-v4',
        connectionId: 'conn-magpie',
        name: 'DeepSeek V4',
        supplierLabel: 'Supplier B',
        opaqueRoute: true,
        available: true,
      },
    ],
    routes: [],
  }) as {
    connections: Array<Record<string, unknown>>;
    models: Array<Record<string, unknown>>;
  };

  equal(projected.connections[0]?.secretId, undefined);
  deepEqual(
    projected.models.map((m) => ({ id: m.id, supplierLabel: m.supplierLabel, opaqueRoute: m.opaqueRoute })),
    [
      { id: 'one/deepseek-v4', supplierLabel: 'Supplier A', opaqueRoute: true },
      { id: 'two/deepseek-v4', supplierLabel: 'Supplier B', opaqueRoute: true },
    ],
  );
});
