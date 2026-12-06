import assert from 'node:assert/strict';
import test from 'node:test';
import { formatConversationExportSlug } from './conversation-ops';

test('formatConversationExportSlug preserves Latin and CJK tokens while trimming separators', () => {
  assert.equal(formatConversationExportSlug('Release Plan / 2026!'), 'Release-Plan-2026');
  assert.equal(formatConversationExportSlug('周报整理：产品评审'), '周报整理-产品评审');
  assert.equal(formatConversationExportSlug('   ***   '), 'conversation');
  assert.equal(formatConversationExportSlug('a'.repeat(80)).length, 48);
});
