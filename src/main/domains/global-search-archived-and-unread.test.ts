import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { createBots } from './bots';
import { countUnreadForBotPrincipal } from './entity-list-enrichment';
import { createGlobalSearch } from './global-search';

test('P1-21b: search.global supports includeArchived filtering (active, archived-only, and all)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-search-archived-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-active',
      version: 1,
      name: 'Orion Active',
      summary: 'Active assistant for Orion telemetry',
      archived: false,
      updatedAt: 1000,
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-archived',
      version: 1,
      name: 'Orion Legacy',
      summary: 'Archived assistant for Orion telemetry',
      archived: true,
      updatedAt: 900,
    });

    const search = createGlobalSearch(store);

    const activeOnly = search.handlers['search.global']!({ query: 'Orion' }) as {
      items: Array<{ id: string; archived?: boolean }>;
    };
    assert.deepEqual(
      activeOnly.items.map((i) => i.id),
      ['bot-active'],
      'default search must exclude archived items',
    );

    const allRes = search.handlers['search.global']!({ query: 'Orion', includeArchived: true }) as {
      items: Array<{ id: string; archived?: boolean }>;
    };
    assert.ok(
      allRes.items.some((i) => i.id === 'bot-archived') && allRes.items.some((i) => i.id === 'bot-active'),
      'includeArchived: true must return both active and archived items',
    );

    const archivedOnly = search.handlers['search.global']!({ query: 'Orion', includeArchived: 'only' }) as {
      items: Array<{ id: string; archived?: boolean }>;
    };
    assert.deepEqual(
      archivedOnly.items.map((i) => i.id),
      ['bot-archived'],
      'includeArchived: "only" must return only archived items',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-21c: conversations.markUnread rewinds read cursor so a settled read session becomes unread again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-mark-unread-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    const bots = createBots(
      store,
      {
        start: () => {
          throw new Error('unused');
        },
        list: () => [],
      } as never,
      () => ({ items: [] }) as never,
      () => ({ prompt: '' }) as never,
    );
    assert.equal(
      typeof bots.handlers['conversations.markUnread'],
      'function',
      'conversations.markUnread handler must be registered',
    );

    const created = (await bots.handlers['bots.save']!({ name: 'Reader Bot', role: 'Assistant' })) as { id: string };
    const sess = (await bots.handlers['conversations.create']!({ botId: created.id, title: 'Topic A' })) as {
      id: string;
    };
    const storedSess = store.get(STORE_TABLES.bot_sessions, sess.id)!;
    store.put(STORE_TABLES.bot_sessions, {
      ...storedSess,
      lastAssistantMessageAt: 5_000,
      lastReadAt: 6_000,
      readByPrincipal: { owner: 6_000 },
    });
    assert.equal(countUnreadForBotPrincipal(store, created.id), 0);

    await bots.handlers['conversations.markUnread']!({ botId: created.id, sessionId: sess.id });
    assert.equal(
      countUnreadForBotPrincipal(store, created.id),
      1,
      'conversations.markUnread must mark the settled read session as unread for owner',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
