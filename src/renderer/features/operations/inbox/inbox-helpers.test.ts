import assert from 'node:assert/strict';
import test from 'node:test';
import type { UnifiedInboxItem } from '@tidehand/remote-protocol';
import { buildSectionDisplayEntries, collectSectionNavigationState } from './inbox-helpers';

function makeItem(id: string, kind: UnifiedInboxItem['kind'], botId: string, botName: string): UnifiedInboxItem {
  return {
    id,
    kind,
    group: 'suggest',
    ref: id,
    createdAt: 1_000,
    updatedAt: 1_000,
    fingerprint: `fp:${id}`,
    availability: 'all',
    blocking: false,
    batchActions: kind === 'memory_candidate' ? ['apply_memory', 'reject_memory'] : ['dismiss'],
    entity: { kind: 'bot', id: botId, name: botName },
    title: id,
    summary: id,
    payload: kind === 'memory_candidate' ? { botId, candidateId: id, text: id, version: 1 } : {},
  };
}

test('buildSectionDisplayEntries groups >= 2 memory_candidate items per BOT and preserves order', () => {
  const rows: UnifiedInboxItem[] = [
    makeItem('m1', 'memory_candidate', 'bot-a', 'Game Bot'),
    makeItem('fu1', 'follow_up', 'bot-a', 'Game Bot'),
    makeItem('m2', 'memory_candidate', 'bot-a', 'Game Bot'),
    makeItem('m3', 'memory_candidate', 'bot-b', 'Helper Bot'),
  ];

  const entries = buildSectionDisplayEntries(rows);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.kind, 'memory_group');
  if (entries[0]?.kind === 'memory_group') {
    assert.equal(entries[0].botId, 'bot-a');
    assert.deepEqual(
      entries[0].items.map((i) => i.id),
      ['m1', 'm2'],
    );
  }
  assert.equal(entries[1]?.kind, 'single');
  if (entries[1]?.kind === 'single') {
    assert.equal(entries[1].item.id, 'fu1');
  }
  assert.equal(entries[2]?.kind, 'single');
  if (entries[2]?.kind === 'single') {
    assert.equal(entries[2].item.id, 'm3');
  }

  const nav = collectSectionNavigationState([{ rows }], new Map(), []);
  assert.deepEqual(nav.orderedNavIds, ['memgrp:bot-a', 'fu1', 'm3']);
  assert.deepEqual(
    nav.memoryGroupsByKey.get('memgrp:bot-a')?.map((i) => i.id),
    ['m1', 'm2'],
  );
});
