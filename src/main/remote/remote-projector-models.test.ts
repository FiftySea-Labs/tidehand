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
    models: [
      { id: 'm1', modelId: 'gpt-4o', name: 'GPT-4o' },
      { id: 'm2', modelId: 'disabled-model', name: 'Disabled', disabled: true },
    ],
    routes: [],
  }) as {
    connections: unknown[];
    models: Array<{ modelId: string }>;
    routes: unknown[];
  };

  deepEqual(projected.connections, []);
  deepEqual(projected.routes, []);
  deepEqual(
    projected.models.map((m) => m.modelId),
    ['gpt-4o'],
  );
});
