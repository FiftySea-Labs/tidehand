import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';
import { useSessionsPrefsStore } from './sessionsPrefsStore';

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
  useSessionsPrefsStore.getState().setGroupBy('entity', storage);
  useSessionsPrefsStore.getState().setDensity('compact', storage);
  useSessionsPrefsStore.getState().setIncludeAutomation(true, storage);

  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], true);
  assert.equal(useSessionsPrefsStore.getState().groupBy, 'entity');
  assert.equal(useSessionsPrefsStore.getState().density, 'compact');
  assert.equal(useSessionsPrefsStore.getState().includeAutomation, true);

  // Switch to another host -> fresh default prefs
  await useSessionsPrefsStore.getState().hydrateHost('host-b', storage);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], undefined);
  assert.equal(useSessionsPrefsStore.getState().groupBy, 'workspace');
  assert.equal(useSessionsPrefsStore.getState().density, 'comfortable');
  assert.equal(useSessionsPrefsStore.getState().includeAutomation, false);

  // Switch back to host-a -> persisted prefs restored
  await useSessionsPrefsStore.getState().hydrateHost('host-a', storage);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], true);
  assert.equal(useSessionsPrefsStore.getState().groupBy, 'entity');
  assert.equal(useSessionsPrefsStore.getState().density, 'compact');
  assert.equal(useSessionsPrefsStore.getState().includeAutomation, true);

  // Explicit uncollapse (used by Needs-you auto-re-expand)
  useSessionsPrefsStore.getState().setKeyCollapsed('sec:recent', false, storage);
  assert.equal(useSessionsPrefsStore.getState().collapsedKeys['sec:recent'], undefined);
});
