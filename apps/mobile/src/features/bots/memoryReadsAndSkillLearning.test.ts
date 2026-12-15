import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeMobileChatMessage } from './botChatStore';
import { loadCapabilitiesCatalogs } from './capabilitiesLoadHelpers';

test('#10A Mobile: normalizeMobileChatMessage preserves valid memoryReads, clips previews, deduplicates, caps at 30, and drops malformed items', () => {
  const normalized = normalizeMobileChatMessage({
    id: 'msg-1',
    role: 'assistant',
    text: 'All set.',
    createdAt: 1_700_000_000_000,
    memoryReads: [
      {
        memoryId: 'mem-1',
        preview: `  Long memory   ${'a'.repeat(160)}  `,
        tier: 'essential',
        source: 'prompt',
        pinned: true,
      },
      {
        memoryId: 'mem-1',
        preview: 'Duplicate should be ignored',
        tier: 'searchable',
        source: 'search',
      },
      {
        memoryId: '',
        preview: 'Invalid empty id',
        tier: 'searchable',
        source: 'search',
      },
      ...Array.from({ length: 35 }, (_, idx) => ({
        memoryId: `mem-extra-${idx}`,
        preview: `Staging API port ${idx}`,
        tier: 'searchable' as const,
        source: 'search' as const,
        until: '2026-12-31',
      })),
    ],
  });

  assert.equal(normalized.memoryReads?.length, 30);
  assert.equal(normalized.memoryReads?.[0]?.memoryId, 'mem-1');
  assert.ok((normalized.memoryReads?.[0]?.preview.length ?? 0) <= 140);
  assert.equal(normalized.memoryReads?.[0]?.pinned, true);
  assert.equal(normalized.memoryReads?.[1]?.memoryId, 'mem-extra-0');
  assert.equal(normalized.memoryReads?.[1]?.until, '2026-12-31');
});

test('#10B Mobile: loadCapabilitiesCatalogs hydrates pendingSkillSuggestionsCount and isolates failures cleanly', async () => {
  const outcome = await loadCapabilitiesCatalogs(
    {
      onListMcpServers: async () => [],
      onListMcpOptOuts: async () => [],
      onListSkills: async () => [],
      onGetSkillLearningSettings: async () => ({ enabled: true, version: 2 }),
      onGetPendingSkillSuggestionsCount: async () => 3,
    },
    'skills',
  );

  assert.deepEqual(outcome.skills?.skillLearningSettings, { enabled: true, version: 2 });
  assert.equal(outcome.skills?.pendingSkillSuggestionsCount, 3);

  const fallbackOutcome = await loadCapabilitiesCatalogs(
    {
      onListMcpServers: async () => [],
      onListMcpOptOuts: async () => [],
      onListSkills: async () => [],
      onGetSkillLearningSettings: async () => ({ enabled: true, version: 2 }),
      onGetPendingSkillSuggestionsCount: async () => {
        throw new Error('UNKNOWN_ACTION');
      },
    },
    'skills',
  );
  assert.deepEqual(fallbackOutcome.skills?.skillLearningSettings, { enabled: true, version: 2 });
  assert.equal(fallbackOutcome.skills?.pendingSkillSuggestionsCount, undefined);
});
