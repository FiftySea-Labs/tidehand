import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';
import { SESSIONS_PREFS_KEY_PREFIX, useSessionsPrefsStore } from './sessionsPrefsStore';

function createMemoryStorage(): MobileKeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItemSync: (key) => map.get(key) ?? null,
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
    removeItem: async (key) => {
      map.delete(key);
    },
    removeByPrefix: async (prefix) => {
      for (const k of [...map.keys()]) {
        if (k.startsWith(prefix)) map.delete(k);
      }
    },
    listKeys: async () => [...map.keys()],
    clearAll: async () => {
      map.clear();
    },
    isNativeMmkvActive: () => false,
  };
}

test('useSessionsPrefsStore persists collapsed sections, groupBy, density, and includeAutomation per host', async () => {
  const storage = createMemoryStorage();

  await useSessionsPrefsStore.getState().hydrateHost('host-a', storage);
  useSessionsPrefsStore.getState().toggleCollapsed('sec:recent', storage);
  useSessionsPrefsStore.getState().toggleCollapsed('proj-secret-1', storage);
  useSessionsPrefsStore.getState().setGroupBy('entity', storage);
  useSessionsPrefsStore.getState().setDensity('compact', storage);
  useSessionsPrefsStore.getState().setIncludeAutomation(true, storage);

  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], true);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['proj-secret-1'], true);
  assert.equal(useSessionsPrefsStore.getState().groupBy, 'entity');
  assert.equal(useSessionsPrefsStore.getState().density, 'compact');
  assert.equal(useSessionsPrefsStore.getState().includeAutomation, true);

  // Switch to another host -> fresh default prefs
  await useSessionsPrefsStore.getState().hydrateHost('host-b', storage);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], undefined);
  assert.equal(useSessionsPrefsStore.getState().groupBy, 'workspace');
  assert.equal(useSessionsPrefsStore.getState().density, 'comfortable');
  assert.equal(useSessionsPrefsStore.getState().includeAutomation, false);

  // Sync hydration back to host-a restores persisted prefs immediately
  assert.equal(useSessionsPrefsStore.getState().hydrateHostSync('host-a', storage), true);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], true);
  assert.equal(useSessionsPrefsStore.getState().groupBy, 'entity');
  assert.equal(useSessionsPrefsStore.getState().density, 'compact');
  assert.equal(useSessionsPrefsStore.getState().includeAutomation, true);

  // Explicit uncollapse (used by Needs-you auto-re-expand)
  useSessionsPrefsStore.getState().setKeyCollapsed('sec:recent', false, storage);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], undefined);
});

test('useSessionsPrefsStore wipes revoked hosts, prunes orphaned host keys, and clears all entries', async () => {
  const storage = createMemoryStorage();

  await useSessionsPrefsStore.getState().hydrateHost('host-keep', storage);
  useSessionsPrefsStore.getState().toggleCollapsed('sec:recent', storage);
  await useSessionsPrefsStore.getState().hydrateHost('host-revoked', storage);
  useSessionsPrefsStore.getState().toggleCollapsed('proj-private-42', storage);
  await useSessionsPrefsStore.getState().hydrateHost('host-orphan', storage);
  useSessionsPrefsStore.getState().toggleCollapsed('bot:bot-orphan', storage);

  // Revoking active or inactive host wipes both disk key and in-memory state
  await useSessionsPrefsStore.getState().wipeHost('host-revoked', storage);
  assert.equal(await storage.getItem(`${SESSIONS_PREFS_KEY_PREFIX}host-revoked`), null);

  // Retaining only host-keep removes orphaned host-orphan and resets active host if orphaned
  await useSessionsPrefsStore.getState().retainHosts(['host-keep'], storage);
  assert.equal(await storage.getItem(`${SESSIONS_PREFS_KEY_PREFIX}host-orphan`), null);
  assert.notEqual(await storage.getItem(`${SESSIONS_PREFS_KEY_PREFIX}host-keep`), null);
  assert.equal(useSessionsPrefsStore.getState().hostId, null);

  // clearAll wipes remaining keys
  await useSessionsPrefsStore.getState().clearAll(storage);
  assert.equal(await storage.getItem(`${SESSIONS_PREFS_KEY_PREFIX}host-keep`), null);
});
