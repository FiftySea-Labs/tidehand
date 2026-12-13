import assert from 'node:assert/strict';
import test from 'node:test';
import { computeUnifiedInboxPendingCount, resolveInboxNavBadge, UNIFIED_INBOX_DISPLAY_GROUPS } from './inbox';

test('UNIFIED_INBOX_DISPLAY_GROUPS orders from highest urgency down to unread replies', () => {
  assert.deepEqual(UNIFIED_INBOX_DISPLAY_GROUPS, ['decide', 'fix', 'suggest', 'unread']);
});

test('computeUnifiedInboxPendingCount sums triage pending and unread replies safely', () => {
  assert.equal(computeUnifiedInboxPendingCount({ totalPending: 0, unread: 0 }), 0);
  assert.equal(computeUnifiedInboxPendingCount({ totalPending: 3, unread: 0 }), 3);
  assert.equal(computeUnifiedInboxPendingCount({ totalPending: 0, unread: 4 }), 4);
  assert.equal(computeUnifiedInboxPendingCount({ totalPending: 3, unread: 4 }), 7);
  assert.equal(computeUnifiedInboxPendingCount({ totalPending: -2, unread: -1 }), 0);
});

test('resolveInboxNavBadge returns numeric badge for actionable, quiet dot for unread-only, and hidden when clear', () => {
  assert.deepEqual(resolveInboxNavBadge({ actionable: 3, unread: 5 }), {
    count: 3,
    dot: false,
    actionable: 3,
    unread: 5,
  });
  assert.deepEqual(resolveInboxNavBadge({ actionable: 1, unread: 0 }), {
    count: 1,
    dot: false,
    actionable: 1,
    unread: 0,
  });
  assert.deepEqual(resolveInboxNavBadge({ actionable: 0, unread: 4 }), {
    dot: true,
    actionable: 0,
    unread: 4,
  });
  assert.deepEqual(resolveInboxNavBadge({ actionable: 0, unread: 0 }), {
    dot: false,
    actionable: 0,
    unread: 0,
  });
});
