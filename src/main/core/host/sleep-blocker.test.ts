import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Item, type Store } from '../../../shared/host';
import {
  applySleepPreventionPatch,
  hasContradictorySleepPreventionPatch,
  resolveSleepPreventionMode,
  type SleepPreventionMode,
} from '../../../shared/settings-places';
import { createDomains } from '../../domains';
import { createCoreHost } from '../host';
import { createCoreSettings } from '../settings';
import { createSleepBlockerController, shouldHoldSleepBlocker } from './sleep-blocker';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(tables.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(tables.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = tables.get(scope) ?? new Map<string, Item>();
      rows.set(item.id, structuredClone(item));
      tables.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      tables.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

function createFakePowerBlocker() {
  let nextId = 1;
  const active = new Map<number, 'prevent-app-suspension' | 'prevent-display-sleep'>();
  const starts: Array<{ id: number; type: 'prevent-app-suspension' | 'prevent-display-sleep' }> = [];
  const stops: number[] = [];

  return {
    starts,
    stops,
    activeIds: () => [...active.keys()],
    blocker: {
      start(type: 'prevent-app-suspension' | 'prevent-display-sleep') {
        const id = nextId++;
        active.set(id, type);
        starts.push({ id, type });
        return id;
      },
      stop(id: number) {
        active.delete(id);
        stops.push(id);
      },
      isStarted(id: number) {
        return active.has(id);
      },
    },
  };
}

test('resolveSleepPreventionMode and applySleepPreventionPatch handle migration and downgrade safety', () => {
  assert.equal(resolveSleepPreventionMode(undefined), 'during_runs');
  assert.equal(resolveSleepPreventionMode({ preventSleepDuringRuns: true }), 'during_runs');
  assert.equal(resolveSleepPreventionMode({ preventSleepDuringRuns: false }), 'off');
  assert.equal(resolveSleepPreventionMode({ preventSleepDuringRuns: true, sleepPreventionMode: 'always' }), 'always');

  // Explicit mode updates synchronize both fields.
  assert.deepEqual(
    applySleepPreventionPatch({ sleepPreventionMode: 'during_runs' }, { sleepPreventionMode: 'always' }),
    { sleepPreventionMode: 'always', preventSleepDuringRuns: true },
  );
  assert.deepEqual(applySleepPreventionPatch({ sleepPreventionMode: 'always' }, { sleepPreventionMode: 'off' }), {
    sleepPreventionMode: 'off',
    preventSleepDuringRuns: false,
  });

  // Legacy `preventSleepDuringRuns: true` echo must NOT downgrade `'always'` back to `'during_runs'`.
  assert.deepEqual(applySleepPreventionPatch({ sleepPreventionMode: 'always' }, { preventSleepDuringRuns: true }), {
    sleepPreventionMode: 'always',
    preventSleepDuringRuns: true,
  });
  // Legacy `preventSleepDuringRuns: true` from `'off'` enables `'during_runs'`.
  assert.deepEqual(applySleepPreventionPatch({ sleepPreventionMode: 'off' }, { preventSleepDuringRuns: true }), {
    sleepPreventionMode: 'during_runs',
    preventSleepDuringRuns: true,
  });
  // Legacy `preventSleepDuringRuns: false` turns off sleep prevention.
  assert.deepEqual(applySleepPreventionPatch({ sleepPreventionMode: 'always' }, { preventSleepDuringRuns: false }), {
    sleepPreventionMode: 'off',
    preventSleepDuringRuns: false,
  });

  // Contradiction detection rejects mismatched dual-field patches.
  assert.equal(
    hasContradictorySleepPreventionPatch({ sleepPreventionMode: 'off', preventSleepDuringRuns: true }),
    true,
  );
  assert.equal(
    hasContradictorySleepPreventionPatch({ sleepPreventionMode: 'always', preventSleepDuringRuns: false }),
    true,
  );
  assert.equal(
    hasContradictorySleepPreventionPatch({ sleepPreventionMode: 'during_runs', preventSleepDuringRuns: false }),
    true,
  );
  assert.equal(
    hasContradictorySleepPreventionPatch({ sleepPreventionMode: 'always', preventSleepDuringRuns: true }),
    false,
  );
  assert.equal(
    hasContradictorySleepPreventionPatch({ sleepPreventionMode: 'off', preventSleepDuringRuns: false }),
    false,
  );
});

test('shouldHoldSleepBlocker evaluates off, during_runs, always, pause, and close states', () => {
  assert.equal(shouldHoldSleepBlocker({ mode: 'off', awake: true, closed: false, executingRuns: 2 }), false);
  assert.equal(shouldHoldSleepBlocker({ mode: 'during_runs', awake: true, closed: false, executingRuns: 0 }), false);
  assert.equal(shouldHoldSleepBlocker({ mode: 'during_runs', awake: true, closed: false, executingRuns: 1 }), true);
  assert.equal(shouldHoldSleepBlocker({ mode: 'always', awake: true, closed: false, executingRuns: 0 }), true);
  assert.equal(shouldHoldSleepBlocker({ mode: 'always', awake: false, closed: false, executingRuns: 0 }), false);
  assert.equal(shouldHoldSleepBlocker({ mode: 'always', awake: true, closed: true, executingRuns: 1 }), false);
});

test('createSleepBlockerController reconciles three-state lifecycle with zero handle leaks', () => {
  let mode: SleepPreventionMode = 'during_runs';
  let awake = false;
  let closed = false;
  let executingRuns = 0;
  const fake = createFakePowerBlocker();

  const ctrl = createSleepBlockerController({
    powerBlocker: fake.blocker,
    getMode: () => mode,
    isAwake: () => awake,
    isClosed: () => closed,
    countExecutingRuns: () => executingRuns,
  });

  // Cold start before awake: never holds.
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), false);
  assert.equal(fake.starts.length, 0);

  // Host wakes in during_runs with 0 runs: still idle.
  awake = true;
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), false);

  // Run starts -> acquires prevent-app-suspension.
  executingRuns = 1;
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), true);
  assert.equal(fake.starts.length, 1);
  assert.equal(fake.starts[0]?.type, 'prevent-app-suspension');

  // Second reconcile while still executing is idempotent (no duplicate handles).
  ctrl.reconcile();
  assert.equal(fake.starts.length, 1);

  // Run waits / settles -> releases blocker.
  executingRuns = 0;
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(fake.activeIds(), []);

  // Switch to 'always' while idle -> acquires immediately.
  mode = 'always';
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), true);
  assert.equal(fake.starts.length, 2);

  // Run starts and settles while in 'always' -> stays held without restarting.
  executingRuns = 1;
  ctrl.reconcile();
  executingRuns = 0;
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), true);
  assert.equal(fake.starts.length, 2);

  // Switch from 'always' to 'during_runs' while idle -> releases immediately.
  mode = 'during_runs';
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(fake.activeIds(), []);

  // Switch back to 'always', then simulate OS suspend (pause) and Dark Wake (awake remains false).
  mode = 'always';
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), true);

  awake = false;
  ctrl.release();
  assert.equal(ctrl.isActive(), false);
  ctrl.reconcile(); // Dark Wake / paused check must not re-acquire.
  assert.equal(ctrl.isActive(), false);

  // System unlocks / resumes -> automatically re-acquires in 'always' mode.
  awake = true;
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), true);

  // Switch to 'off' while running -> releases immediately even with active run.
  executingRuns = 2;
  mode = 'off';
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(fake.activeIds(), []);

  // Shutdown releases unconditionally even in 'always' mode.
  mode = 'always';
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), true);
  closed = true;
  ctrl.release();
  ctrl.reconcile();
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(fake.activeIds(), []);
});

test('createSleepBlockerController swallows powerBlocker errors gracefully', () => {
  const ctrl = createSleepBlockerController({
    powerBlocker: {
      start() {
        throw new Error('headless');
      },
      stop() {
        throw new Error('headless');
      },
      isStarted() {
        throw new Error('headless');
      },
    },
    getMode: () => 'always',
    isAwake: () => true,
    isClosed: () => false,
    countExecutingRuns: () => 0,
  });

  assert.doesNotThrow(() => ctrl.reconcile());
  assert.equal(ctrl.isActive(), false);
  assert.doesNotThrow(() => ctrl.release());
});

test('createCoreSettings migrates legacy preventSleepDuringRuns and validates sleepPreventionMode', () => {
  const store = createMemoryStore();
  // Seed legacy record without sleepPreventionMode.
  store.put('settings', {
    id: 'desktop',
    version: 3,
    notifications: { approval: true, completion: false, failure: true },
    behavior: { keepRunningInBackground: true, preventSleepDuringRuns: false },
  });

  let lastBehaviorMode: SleepPreventionMode | undefined;
  const settings = createCoreSettings(
    '/tmp/tidehand-sleep-test',
    store,
    () => true,
    () => {},
    {
      onBehaviorChange(behavior) {
        lastBehaviorMode = behavior.sleepPreventionMode;
      },
    },
  );

  // Migrated false -> 'off'.
  assert.equal(settings.getBehavior().sleepPreventionMode, 'off');
  assert.equal(settings.getBehavior().preventSleepDuringRuns, false);

  // Switch to 'always' via settings.updateBehavior.
  const snapAlways = settings.handlers['settings.updateBehavior']({
    expectedVersion: 3,
    behavior: { sleepPreventionMode: 'always' },
  }) as { version: number; behavior: { sleepPreventionMode: SleepPreventionMode; preventSleepDuringRuns: boolean } };
  assert.equal(snapAlways.behavior.sleepPreventionMode, 'always');
  assert.equal(snapAlways.behavior.preventSleepDuringRuns, true);
  assert.equal(lastBehaviorMode, 'always');

  // Legacy caller echoing preventSleepDuringRuns: true must NOT downgrade 'always'.
  const snapPreserved = settings.handlers['settings.updateBehavior']({
    expectedVersion: snapAlways.version,
    behavior: { preventSleepDuringRuns: true, sshEnabled: false },
  }) as { version: number; behavior: { sleepPreventionMode: SleepPreventionMode; preventSleepDuringRuns: boolean } };
  assert.equal(snapPreserved.behavior.sleepPreventionMode, 'always');
  assert.equal(snapPreserved.behavior.preventSleepDuringRuns, true);

  // Invalid mode rejected with INVALID_INPUT.
  assert.throws(
    () =>
      settings.handlers['settings.updateBehavior']({
        expectedVersion: snapPreserved.version,
        behavior: { sleepPreventionMode: 'forever' },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_INPUT',
  );

  // Contradictory mode + legacy boolean rejected with INVALID_INPUT.
  assert.throws(
    () =>
      settings.handlers['settings.updateBehavior']({
        expectedVersion: snapPreserved.version,
        behavior: { sleepPreventionMode: 'off', preventSleepDuringRuns: true },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_INPUT',
  );

  // Switch to 'during_runs' and then 'off'.
  const snapDuring = settings.handlers['settings.updateBehavior']({
    expectedVersion: snapPreserved.version,
    behavior: { sleepPreventionMode: 'during_runs' },
  }) as { version: number; behavior: { sleepPreventionMode: SleepPreventionMode; preventSleepDuringRuns: boolean } };
  assert.equal(snapDuring.behavior.sleepPreventionMode, 'during_runs');
  assert.equal(snapDuring.behavior.preventSleepDuringRuns, true);

  const snapOff = settings.handlers['settings.updateBehavior']({
    expectedVersion: snapDuring.version,
    behavior: { sleepPreventionMode: 'off' },
  }) as { version: number; behavior: { sleepPreventionMode: SleepPreventionMode; preventSleepDuringRuns: boolean } };
  assert.equal(snapOff.behavior.sleepPreventionMode, 'off');
  assert.equal(snapOff.behavior.preventSleepDuringRuns, false);

  settings.close();
});

test('createCoreHost wires sleepPreventionMode live across resume, mode switches, pause, and shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-host-sleep-mode-'));
  const fake = createFakePowerBlocker();
  const host = createCoreHost(
    dir,
    {
      platform: {
        powerBlocker: fake.blocker,
        secretBackend: {
          isAvailable: async () => true,
          encrypt: async (plaintext: string) => Buffer.from(plaintext, 'utf8'),
          decrypt: async (ciphertext: Buffer) => ({ result: ciphertext.toString('utf8'), shouldReEncrypt: false }),
        },
      },
      domains: (store, runs, secrets, track, options) => createDomains(store, runs, secrets, track, options),
      models: () => ({
        handlers: {},
        execute: async () => ({ text: 'ok' }),
        close: async () => {},
      }),
    },
    () => {},
    () => {},
  );

  try {
    host.resume(true);

    // Default 'during_runs' with 0 active runs holds no power blocker.
    assert.deepEqual(fake.activeIds(), []);
    const initial = (await host.invoke('settings.get', {})) as {
      ok: boolean;
      value: {
        version: number;
        behavior: { sleepPreventionMode: SleepPreventionMode; preventSleepDuringRuns: boolean };
      };
    };
    assert.equal(initial.ok, true);
    assert.equal(initial.value.behavior.sleepPreventionMode, 'during_runs');
    assert.equal(initial.value.behavior.preventSleepDuringRuns, true);

    // Switching to 'always' immediately acquires prevent-app-suspension even while idle.
    const toAlways = (await host.invoke('settings.updateBehavior', {
      expectedVersion: initial.value.version,
      behavior: { sleepPreventionMode: 'always' },
    })) as { ok: boolean; value: { version: number; behavior: { sleepPreventionMode: SleepPreventionMode } } };
    assert.equal(toAlways.ok, true);
    assert.equal(toAlways.value.behavior.sleepPreventionMode, 'always');
    assert.equal(fake.activeIds().length, 1);

    // Host pause (OS suspend) releases the blocker; Dark Wake (resumeNetwork only) keeps it released;
    // resumeScheduler (unlock) re-acquires it.
    host.pause();
    assert.deepEqual(fake.activeIds(), []);
    host.resumeNetwork();
    assert.deepEqual(fake.activeIds(), []);
    host.resumeScheduler();
    assert.equal(fake.activeIds().length, 1);

    // Switching to 'off' releases immediately.
    const toOff = (await host.invoke('settings.updateBehavior', {
      expectedVersion: toAlways.value.version,
      behavior: { sleepPreventionMode: 'off' },
    })) as { ok: boolean; value: { version: number; behavior: { sleepPreventionMode: SleepPreventionMode } } };
    assert.equal(toOff.ok, true);
    assert.equal(toOff.value.behavior.sleepPreventionMode, 'off');
    assert.deepEqual(fake.activeIds(), []);

    // Switch back to 'always' and verify shutdown leaves zero leaked handles.
    await host.invoke('settings.updateBehavior', {
      expectedVersion: toOff.value.version,
      behavior: { sleepPreventionMode: 'always' },
    });
    assert.equal(fake.activeIds().length, 1);
  } finally {
    await host.shutdown();
    assert.deepEqual(fake.activeIds(), []);
  }

  // Cold restart against the same workspace with persisted 'always' immediately acquires on host.resume(true).
  const fakeReboot = createFakePowerBlocker();
  const hostReboot = createCoreHost(
    dir,
    {
      platform: {
        powerBlocker: fakeReboot.blocker,
        secretBackend: {
          isAvailable: async () => true,
          encrypt: async (plaintext: string) => Buffer.from(plaintext, 'utf8'),
          decrypt: async (ciphertext: Buffer) => ({ result: ciphertext.toString('utf8'), shouldReEncrypt: false }),
        },
      },
      domains: (store, runs, secrets, track, options) => createDomains(store, runs, secrets, track, options),
      models: () => ({
        handlers: {},
        execute: async () => ({ text: 'ok' }),
        close: async () => {},
      }),
    },
    () => {},
    () => {},
  );
  try {
    assert.deepEqual(fakeReboot.activeIds(), []);
    hostReboot.resume(true);
    assert.equal(fakeReboot.activeIds().length, 1);
  } finally {
    await hostReboot.shutdown();
    assert.deepEqual(fakeReboot.activeIds(), []);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createCoreHost reconciles during_runs across waiting/resumed/settled and isolates Remote keepAwake handles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-host-sleep-runs-'));
  const fake = createFakePowerBlocker();
  let releaseSecondStep: (() => void) | undefined;
  let activeDuringExecution = false;
  let activeAfterResume = false;
  const enteredWaiting = new Promise<void>((resolve) => {
    releaseSecondStep = resolve;
  });
  let continueAfterWaiting: (() => void) | undefined;

  const host = createCoreHost(
    dir,
    {
      platform: {
        powerBlocker: fake.blocker,
        secretBackend: {
          isAvailable: async () => true,
          encrypt: async (plaintext: string) => Buffer.from(plaintext, 'utf8'),
          decrypt: async (ciphertext: Buffer) => ({ result: ciphertext.toString('utf8'), shouldReEncrypt: false }),
        },
      },
      domains: (store, runs, secrets, track, options) => createDomains(store, runs, secrets, track, options),
      models: () => ({
        handlers: {},
        execute: async (execution: Execution) => {
          activeDuringExecution = fake.activeIds().length > 0;
          const attemptId = execution.attempt({ source: 'test' });
          // Trigger an ask_user approval pause so the run enters 'waiting_input' and then resumes.
          const askPromise = execution.callTool(attemptId, 'ask-1', 'ask_user', {
            questions: [{ id: 'q1', question: 'Continue?' }],
          });
          releaseSecondStep?.();
          await askPromise;
          activeAfterResume = fake.activeIds().length > 0;
          await new Promise<void>((resolve) => {
            continueAfterWaiting = resolve;
          });
          return { text: 'done' };
        },
        close: async () => {},
      }),
    },
    () => {},
    () => {},
  );

  try {
    host.resume(true);
    assert.deepEqual(fake.activeIds(), []);

    const botRes = (await host.invoke('bots.save', { name: 'WakeBot', role: 'Assistant' })) as {
      ok: boolean;
      value: { id: string };
    };
    assert.equal(botRes.ok, true);

    const sendRes = (await host.invoke('conversations.send', {
      botId: botRes.value.id,
      requestId: 'req-sleep-run-1',
      text: 'Run and ask me',
    })) as { ok: boolean; value: { runId: string } };
    assert.equal(sendRes.ok, true);

    await enteredWaiting;
    // Wait until attention is pending and run enters waiting_input -> during_runs blocker releases.
    const waitDeadline = Date.now() + 4_000;
    let pendingAttentionId: string | undefined;
    let pendingVersion = 0;
    while (Date.now() < waitDeadline) {
      const att = (await host.invoke('attention.list', {})) as {
        ok: boolean;
        value: Array<{ id: string; runId: string; status: string; version: number }>;
      };
      const found = att.value.find((a) => a.runId === sendRes.value.runId && a.status === 'pending');
      if (found) {
        pendingAttentionId = found.id;
        pendingVersion = found.version;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(pendingAttentionId, 'Expected pending ask_user attention');
    assert.equal(activeDuringExecution, true);
    assert.deepEqual(fake.activeIds(), [], 'waiting_input must release during_runs sleep blocker');

    // Answer attention -> run resumes and re-acquires sleep blocker.
    const answerRes = (await host.invoke('attention.respond', {
      attentionId: pendingAttentionId,
      requestId: 'resp-sleep-run-1',
      expectedVersion: pendingVersion,
      decision: 'allow',
      answer: JSON.stringify({ q1: 'yes' }),
    })) as { ok: boolean };
    assert.equal(answerRes.ok, true);

    const resumeDeadline = Date.now() + 4_000;
    while (!continueAfterWaiting && Date.now() < resumeDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(activeAfterResume, true, 'resumed run must re-acquire during_runs sleep blocker');

    // While run holds sleepBlocker, turning on Remote keepAwake acquires a separate independent handle.
    await host.invoke('remote.setEnabled', { enabled: true });
    await host.invoke('remote.setKeepAwake', { enabled: true });
    assert.equal(fake.activeIds().length, 2, 'sleepBlocker and remote keepAwake must hold independent handles');

    // Switching desktop sleep mode to 'off' releases ONLY sleepBlocker while Remote keepAwake stays active.
    await host.invoke('settings.updateBehavior', { behavior: { sleepPreventionMode: 'off' } });
    assert.equal(fake.activeIds().length, 1, 'disabling desktop sleep mode must not stop remote keepAwake handle');

    // Finish the run -> both handles release cleanly.
    continueAfterWaiting?.();
    const settleDeadline = Date.now() + 4_000;
    while (Date.now() < settleDeadline) {
      const runRes = (await host.invoke('runs.get', { id: sendRes.value.runId })) as {
        ok: boolean;
        value?: { status: string };
      };
      if (runRes.ok && runRes.value?.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(fake.activeIds(), []);
  } finally {
    await host.shutdown();
    assert.deepEqual(fake.activeIds(), []);
    rmSync(dir, { recursive: true, force: true });
  }
});
