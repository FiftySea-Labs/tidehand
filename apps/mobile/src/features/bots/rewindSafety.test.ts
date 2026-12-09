import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMentionToken } from '@tidehand/composer-kit';
import {
  extractQueuedFlowRuns,
  filterFlowRuns,
  formatTriggerLabel,
  hasMultipleFlowRunTriggers,
} from '../flows/flow-detail-helpers';
import type { MobileFlowRunRecord } from '../flows/flowStore';
import { renderMobileMentionText } from '../groups/groupChatStore';
import {
  partitionImChannels,
  resolveDefaultRewindRestoreFiles,
  type MobileRewindPreview,
} from './controlAndInsightsStore';

test('resolveDefaultRewindRestoreFiles defaults OFF when conflicts exist and ON only for clean file sets', () => {
  const cleanPreview: Pick<MobileRewindPreview, 'filesToRevert' | 'hasConflicts'> = {
    filesToRevert: [{ path: 'src/a.ts', status: 'modified' }],
    hasConflicts: false,
  };
  assert.equal(resolveDefaultRewindRestoreFiles(cleanPreview), true);

  const conflictPreview: Pick<MobileRewindPreview, 'filesToRevert' | 'hasConflicts'> = {
    filesToRevert: [{ path: 'src/a.ts', status: 'modified', conflict: true, conflictReason: 'Edited locally' }],
    hasConflicts: true,
  };
  assert.equal(resolveDefaultRewindRestoreFiles(conflictPreview), false);

  const emptyPreview: Pick<MobileRewindPreview, 'filesToRevert' | 'hasConflicts'> = {
    filesToRevert: [],
    hasConflicts: false,
  };
  assert.equal(resolveDefaultRewindRestoreFiles(emptyPreview), false);
  assert.equal(resolveDefaultRewindRestoreFiles(null), false);
});

test('Flow trigger filtering, trial label distinction, and restart-paused queue ordering work cleanly', () => {
  const runs: MobileFlowRunRecord[] = [
    { id: 'r1', status: 'succeeded', createdAt: 100, request: { trigger: 'flow_manual' } },
    { id: 'r2', status: 'succeeded', createdAt: 200, request: { trigger: 'schedule' } },
    { id: 'r3', status: 'succeeded', createdAt: 300, request: { trigger: 'schedule_trial' } },
    { id: 'r4', status: 'queued', createdAt: 400, request: { trigger: 'object_call' } },
    { id: 'r5', status: 'queued', createdAt: 500, restorePaused: true, request: { trigger: 'schedule' } },
  ];

  assert.equal(hasMultipleFlowRunTriggers(runs), true);
  assert.equal(hasMultipleFlowRunTriggers([runs[0]!]), false);
  assert.equal(formatTriggerLabel('schedule_trial', 'en'), 'Trial run');
  assert.equal(formatTriggerLabel('schedule', 'en'), 'Scheduled');

  assert.deepEqual(
    filterFlowRuns(runs, 'all', 'schedule').map((r) => r.id),
    ['r2', 'r3', 'r5'],
  );
  assert.deepEqual(
    filterFlowRuns(runs, 'all', 'object_call').map((r) => r.id),
    ['r4'],
  );

  // Restart-paused queued runs must sort ahead of normal queued runs.
  assert.deepEqual(
    extractQueuedFlowRuns(runs).map((r) => r.id),
    ['r5', 'r4'],
  );
});

test('partitionImChannels preserves all 7 IM channel platforms while maintaining weixinChannels compatibility', () => {
  const partitioned = partitionImChannels([
    {
      id: 'c1',
      name: 'Personal WeChat',
      platform: 'weixin',
      enabled: true,
      status: 'connected',
      ownerBound: true,
      updatedAt: 1,
    },
    {
      id: 'c2',
      name: 'Team Feishu',
      platform: 'feishu',
      enabled: true,
      status: 'connected',
      ownerBound: true,
      updatedAt: 2,
    },
    {
      id: 'c3',
      name: 'Ops Telegram',
      platform: 'telegram',
      enabled: true,
      status: 'error',
      ownerBound: true,
      updatedAt: 3,
    },
  ]);
  assert.equal(partitioned.all.length, 3);
  assert.equal(partitioned.weixin.length, 1);
  assert.equal(partitioned.weixin[0]?.platform, 'weixin');
});

test('renderMobileMentionText strips internal mention tokens for clean clipboard copy', () => {
  const fileToken = formatMentionToken('file', 'src/app.ts', 'app.ts');
  const botToken = formatMentionToken('bot', 'b1', 'Analyst');
  const clean = renderMobileMentionText(`Check ${fileToken} with ${botToken}`);
  assert.equal(clean.includes(fileToken), false);
  assert.equal(clean.includes(botToken), false);
  assert.equal(clean.includes('@app.ts'), true);
  assert.equal(clean.includes('@Analyst'), true);
});
