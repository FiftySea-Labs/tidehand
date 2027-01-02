import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { Item } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from './sqlite';

interface TestBotRecord extends Item {
  id: string;
  name: string;
}

describe('SQLite Orphan Connection Transaction Self-Heal', () => {
  it('recovers cleanly when a catastrophic rollback failure or leaked BEGIN leaves db.isTransaction === true at transactionDepth === 0', () => {
    const root = mkdtempSync(join(tmpdir(), 'tidehand-sqlite-orphan-tx-'));
    const store = openWorkspace(root);
    try {
      const db = store.db!;
      assert.ok(db);
      assert.equal(db.isTransaction, false);

      // 1. Simulate a failed ROLLBACK during an aborted outer transaction leaving db.isTransaction === true
      //    while JavaScript transactionDepth unwinds back to 0.
      const origExec = db.exec.bind(db);
      let failNextRollback = false;
      db.exec = ((sql: string) => {
        if (failNextRollback && sql.trim().toUpperCase() === 'ROLLBACK') {
          failNextRollback = false;
          throw new Error('Simulated transient SQLite I/O error during ROLLBACK');
        }
        return origExec(sql);
      }) as typeof db.exec;

      assert.throws(() => {
        store.transaction(() => {
          store.put<TestBotRecord>(STORE_TABLES.bots, { id: 'bot-aborted', name: 'Uncommitted Bot' });
          failNextRollback = true;
          throw new Error('Application failure triggering rollback');
        });
      }, /Simulated transient SQLite I\/O error during ROLLBACK/);

      // Connection now has an orphan open SQLite transaction while transactionDepth === 0!
      assert.equal(db.isTransaction, true);

      // 2. Subsequent store.transaction() must self-heal by rolling back the orphan transaction
      //    before issuing BEGIN IMMEDIATE, discarding the uncommitted row and committing the new write!
      const saved = store.transaction(() => {
        // Also verify nested savepoints inside the self-healed outer transaction still work normally.
        store.transaction(() => {
          store.put<TestBotRecord>(STORE_TABLES.bots, { id: 'bot-nested', name: 'Nested Bot' });
        });
        return store.put<TestBotRecord>(STORE_TABLES.bots, { id: 'bot-healed', name: 'Healed Bot' });
      });

      assert.equal(saved.id, 'bot-healed');
      assert.equal(db.isTransaction, false);
      assert.equal(store.get<TestBotRecord>(STORE_TABLES.bots, 'bot-aborted'), undefined);
      assert.equal(store.get<TestBotRecord>(STORE_TABLES.bots, 'bot-healed')?.name, 'Healed Bot');
      assert.equal(store.get<TestBotRecord>(STORE_TABLES.bots, 'bot-nested')?.name, 'Nested Bot');

      // 3. Verify durability from an independent reader connection (confirming a real COMMIT, not a dangling savepoint).
      const verifyReader = new DatabaseSync(join(root, 'workspace.sqlite'));
      try {
        const rows = verifyReader
          .prepare('SELECT id FROM records WHERE scope = ? ORDER BY id')
          .all(STORE_TABLES.bots) as Array<{ id: string }>;
        assert.deepEqual(
          rows.map((r) => r.id),
          ['bot-healed', 'bot-nested'],
        );
      } finally {
        verifyReader.close();
      }
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
