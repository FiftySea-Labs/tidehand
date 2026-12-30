import assert from 'node:assert/strict';
import test from 'node:test';
import { readConflictCopies, updateConflictCopies } from './projectDraftStore';

test('keeps distinct recovery copies by path and host, propagating quota errors before reload', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map<string, string>();
  let full = false;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem(key: string) {
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (full) throw new Error('Quota');
        storage.set(key, value);
      },
      removeItem(key: string) {
        storage.delete(key);
      },
    },
  });
  try {
    const copy = { draft: 'Keep this', baseSha256: 'old', savedAt: 1 };
    const scope = ['host', 'project', 'notes.md'] as const;
    updateConflictCopies(...scope, { add: copy });
    updateConflictCopies(...scope, { add: copy });
    assert.deepEqual(readConflictCopies('other', 'project', 'notes.md'), []);
    assert.deepEqual(readConflictCopies(...scope), [copy]);
    full = true;
    assert.throws(() => updateConflictCopies(...scope, { add: { ...copy, draft: 'New draft' } }), /Quota/);
    assert.deepEqual(readConflictCopies(...scope), [copy]);
    updateConflictCopies(...scope, { remove: copy });
    assert.deepEqual(readConflictCopies(...scope), []);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
