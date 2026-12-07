import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from './sqlite';

function createTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-after-commit-'));
  const store = openWorkspace(dir);
  return {
    dir,
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('store.afterCommit executes immediately outside transactions and defers until outer COMMIT inside transactions', () => {
  const { store, cleanup } = createTempWorkspace();
  try {
    const events: string[] = [];

    store.afterCommit?.(() => events.push('outside'));
    assert.deepEqual(events, ['outside']);

    store.transaction(() => {
      store.put('bots', { id: 'bot-1', name: 'Alpha' });
      store.afterCommit?.(() => events.push('tx-1'));
      store.afterCommit?.(() => events.push('tx-2'));
      // Must NOT fire while the transaction is still open.
      assert.deepEqual(events, ['outside']);
    });

    assert.deepEqual(events, ['outside', 'tx-1', 'tx-2']);
  } finally {
    cleanup();
  }
});

test('store.afterCommit discards callbacks on outer ROLLBACK and isolates nested SAVEPOINT rollbacks', () => {
  const { store, cleanup } = createTempWorkspace();
  try {
    const events: string[] = [];

    assert.throws(() => {
      store.transaction(() => {
        store.put('bots', { id: 'bot-rolled-back', name: 'Ghost' });
        store.afterCommit?.(() => {
          events.push('should-never-fire');
        });
        throw new Error('BOOM');
      });
    }, /BOOM/);

    assert.equal(events.length, 0);
    assert.equal(store.get('bots', 'bot-rolled-back'), undefined);

    // Nested SAVEPOINT rollback discards only the inner callbacks while keeping outer callbacks intact.
    store.transaction(() => {
      store.put('bots', { id: 'bot-outer', name: 'Outer' });
      store.afterCommit?.(() => {
        events.push('outer-before');
      });

      assert.throws(() => {
        store.transaction(() => {
          store.put('bots', { id: 'bot-inner', name: 'Inner' });
          store.afterCommit?.(() => {
            events.push('inner-rolled-back');
          });
          throw new Error('INNER_FAIL');
        });
      }, /INNER_FAIL/);

      store.afterCommit?.(() => {
        events.push('outer-after');
      });
      assert.equal(events.length, 0);
    });

    assert.deepEqual(events, ['outer-before', 'outer-after']);
    assert.ok(store.get('bots', 'bot-outer'));
    assert.equal(store.get('bots', 'bot-inner'), undefined);
  } finally {
    cleanup();
  }
});

test('store.afterCommit drains before onChange so a throwing onChange never drops or leaks callbacks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-after-commit-throw-'));
  let failOnChange = true;
  const store = openWorkspace(dir, () => {
    if (failOnChange) {
      failOnChange = false;
      throw new Error('ON_CHANGE_BOOM');
    }
  });
  try {
    const fired: string[] = [];
    assert.throws(() => {
      store.transaction(() => {
        store.put('bots', { id: 'bot-tx1', name: 'Tx1' });
        store.afterCommit?.(() => fired.push('tx1-callback'));
      });
    }, /ON_CHANGE_BOOM/);

    // Callback from the committed transaction MUST still have executed once via finally.
    assert.deepEqual(fired, ['tx1-callback']);

    // Next unrelated transaction must NOT replay tx1's afterCommit callback.
    store.transaction(() => {
      store.put('bots', { id: 'bot-tx2', name: 'Tx2' });
      store.afterCommit?.(() => fired.push('tx2-callback'));
    });
    assert.deepEqual(fired, ['tx1-callback', 'tx2-callback']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store.transaction cleans up pending scopes and afterCommit callbacks even if ROLLBACK throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-rollback-throw-'));
  const seenScopes: Array<readonly string[]> = [];
  const store = openWorkspace(dir, (_notify, scopes) => {
    if (scopes) seenScopes.push([...scopes]);
  });
  try {
    const db = store.db!;
    const originalExec = db.exec.bind(db);
    let failRollbackOnce = true;
    db.exec = ((sql: string) => {
      if (failRollbackOnce && sql.startsWith('ROLLBACK')) {
        failRollbackOnce = false;
        originalExec(sql);
        throw new Error('SQLITE_IOERR_ON_ROLLBACK');
      }
      return originalExec(sql);
    }) as typeof db.exec;

    const callbacks: string[] = [];
    assert.throws(() => {
      store.transaction(() => {
        store.put('attention_requests', { id: 'att-rollback-fail', status: 'pending' });
        store.afterCommit?.(() => callbacks.push('leaked-from-failed-tx'));
        throw new Error('WRITE_FAILED');
      });
    }, /SQLITE_IOERR_ON_ROLLBACK/);

    // Subsequent transaction must NOT inherit leaked callbacks, scopes, or broken depth.
    store.transaction(() => {
      store.put('bots', { id: 'bot-clean-after-rollback-error', name: 'Clean' });
      store.afterCommit?.(() => callbacks.push('clean-tx-callback'));
    });

    assert.deepEqual(callbacks, ['clean-tx-callback']);
    assert.deepEqual(seenScopes, [['bots']]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
