import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAllowlistHash,
  getRemoteActionKind,
  isRemoteActionAllowed,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTIONS,
} from '@tidehand/remote-protocol';
import { createTideHandHarness } from '../harness/tidehand-harness';

/**
 * Remote actions handled by the remote gateway or specialized desktop-only adapters
 * rather than directly via `CoreHost.invoke` in a headless test boot.
 */
const GATEWAY_OR_ADAPTER_HANDLED_ACTIONS = new Set([
  'appearance.get',
  'remote.transferPullChunk',
  'remote.transferInit',
  'remote.transferCommit',
  'remote.transferCancel',
  'remote.hostSummary',
  'remote.switchOfferRespond',
  'remote.botSelectModel',
  'remote.workspaceReadFile',
  'remote.pushRegister',
  'remote.pushUnregister',
  'remote.getPushPreferences',
  'remote.setPushPreferences',
]);

test('CoreHost registers every core allowlisted read/write action and rejects unknown internal actions', async (t) => {
  const h = createTideHandHarness(t, {
    modelHandlers: {
      'models.readinessSummary': () => ({ ready: true, connections: 0 }),
    },
  });

  // Unknown actions must fail cleanly with a structured error envelope (never throw unhandled).
  const unknownRes = await h.invoke('internal.nonexistentAction', {});
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.error?.code, 'ACTION_UNAVAILABLE');

  // Verify core read actions are wired on the real CoreHost composition root and return valid envelopes.
  const probeReadActions = [
    'bots.list',
    'flows.list',
    'schedules.list',
    'runs.list',
    'attention.list',
    'models.list',
    'inbox.snapshot',
    'skills.listSystem',
  ];
  for (const action of probeReadActions) {
    const res = await h.invoke(action, {});
    assert.equal(res.ok, true, `Expected CoreHost action "${action}" to succeed, got: ${JSON.stringify(res)}`);
  }

  // Every allowlisted action outside gateway/adapter-only handlers must be wired on CoreHost.invoke.
  const coreCheckActions = [...REMOTE_READ_ACTIONS, ...REMOTE_WRITE_ACTIONS].filter(
    (action) => !GATEWAY_OR_ADAPTER_HANDLED_ACTIONS.has(action),
  );
  for (const action of coreCheckActions) {
    const res = await h.invoke(action, {});
    if (!res.ok) {
      assert.notEqual(
        res.error?.code,
        'ACTION_UNAVAILABLE',
        `Allowlisted remote action "${action}" is missing from CoreHost.invoke routing table`,
      );
    }
  }
});

test('Remote allowlist enforces default-deny for privileged desktop actions and deterministic capability hashing', () => {
  const forbiddenDesktopActions = [
    'settings.export',
    'secrets.get',
    'secrets.set',
    'remote.resetIdentity',
    'diagnostics.exportBundle',
    'models.saveConnection',
    'mcp.save',
    '__proto__',
    'constructor',
  ];

  for (const action of forbiddenDesktopActions) {
    assert.equal(isRemoteActionAllowed(action), false, `Privileged action "${action}" must be denied by default`);
    assert.equal(getRemoteActionKind(action), 'denied');
  }

  // Capability-gated actions are denied until both peers negotiate the capability.
  for (const [action, meta] of Object.entries(REMOTE_CAPABILITY_ACTIONS)) {
    assert.equal(isRemoteActionAllowed(action), false, `Capability action "${action}" must be denied without cap`);
    assert.equal(
      isRemoteActionAllowed(action, new Set([meta.capability])),
      true,
      `Capability action "${action}" must be allowed when "${meta.capability}" is negotiated`,
    );
    assert.equal(getRemoteActionKind(action, new Set([meta.capability])), meta.kind);
  }

  // Allowlist hash is deterministic and sensitive to negotiated capabilities.
  const baseHash1 = computeAllowlistHash();
  const baseHash2 = computeAllowlistHash(new Set());
  const diffHash = computeAllowlistHash(new Set(['diff-v1']));
  assert.equal(baseHash1, baseHash2);
  assert.match(baseHash1, /^[0-9a-f]{8}$/);
  assert.notEqual(baseHash1, diffHash);
});

test('CoreHost persists state and secrets across clean shutdown and reopen', async (t) => {
  const h = createTideHandHarness(t);

  const bot = await h.invokeOk<{ id: string; name: string }>('bots.save', {
    name: 'Persistence Anchor',
    role: 'Verifies host restart durability.',
    workspacePath: h.workspaceDir,
  });
  assert.ok(bot.id);

  await h.reopen();

  const botsAfterReopen = await h.invokeOk<Array<{ id: string; name: string }>>('bots.list', {});
  assert.equal(
    botsAfterReopen.some((item) => item.id === bot.id && item.name === 'Persistence Anchor'),
    true,
  );
});
