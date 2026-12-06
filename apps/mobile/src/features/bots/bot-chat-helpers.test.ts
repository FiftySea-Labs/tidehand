import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendDraftLine,
  buildQuotedMessagePrefix,
  computeBotHeaderRunSummary,
  computeRemainingAttachmentSlots,
  isImageAttachmentDescriptor,
  MAX_DRAFT_ATTACHMENTS,
} from './bot-chat-helpers';

test('computeRemainingAttachmentSlots clamps negative and over-limit counts', () => {
  assert.equal(computeRemainingAttachmentSlots(0), MAX_DRAFT_ATTACHMENTS);
  assert.equal(computeRemainingAttachmentSlots(3), MAX_DRAFT_ATTACHMENTS - 3);
  assert.equal(computeRemainingAttachmentSlots(MAX_DRAFT_ATTACHMENTS), 0);
  assert.equal(computeRemainingAttachmentSlots(99), 0);
  assert.equal(computeRemainingAttachmentSlots(-2), MAX_DRAFT_ATTACHMENTS);
});

test('appendDraftLine joins non-empty draft lines cleanly without stray newlines', () => {
  assert.equal(appendDraftLine('', 'https://example.com'), 'https://example.com');
  assert.equal(appendDraftLine('  ', '  shared note  '), 'shared note');
  assert.equal(appendDraftLine('existing draft', 'shared note'), 'existing draft\nshared note');
  assert.equal(appendDraftLine('existing draft', '   '), 'existing draft');
});

test('isImageAttachmentDescriptor classifies explicit kind and MIME prefix', () => {
  assert.equal(isImageAttachmentDescriptor({ kind: 'image', mimeType: 'application/octet-stream' }), true);
  assert.equal(isImageAttachmentDescriptor({ kind: 'file', mimeType: 'IMAGE/PNG' }), true);
  assert.equal(isImageAttachmentDescriptor({ kind: 'file', mimeType: 'application/pdf' }), false);
  assert.equal(isImageAttachmentDescriptor({}), false);
});

test('buildQuotedMessagePrefix formats first display line or fallback image label', () => {
  assert.equal(
    buildQuotedMessagePrefix(null, 'Image', (s) => s),
    '',
  );
  assert.equal(
    buildQuotedMessagePrefix({ text: 'First line\nSecond line' }, 'Image', (s) => s.replace('First', '1st')),
    '1st line',
  );
  assert.equal(buildQuotedMessagePrefix({ text: 'a'.repeat(220) }, 'Image', (s) => s).length, 160);
  assert.equal(
    buildQuotedMessagePrefix({ text: '   ', imageName: 'shot.png' }, 'Image', (s) => s),
    '[Image: shot.png]',
  );
  assert.equal(
    buildQuotedMessagePrefix({ text: '   ' }, 'Image', (s) => s),
    '',
  );
});

test('computeBotHeaderRunSummary ignores archived conversations and folds live streaming state', () => {
  const summary = computeBotHeaderRunSummary(
    [
      { archived: true, runtimeSummary: { state: 'error' } },
      { archived: false, runtimeSummary: { state: 'running' } },
      { archived: false, runtimeSummary: { state: 'awaiting' } },
      { archived: false, runtimeSummary: { state: 'running' } },
    ],
    false,
  );
  assert.deepEqual(summary, { runningCount: 2, hasAwaiting: true, hasErr: false });

  const streamingFallback = computeBotHeaderRunSummary([{ archived: false, runtimeSummary: { state: 'idle' } }], true);
  assert.deepEqual(streamingFallback, { runningCount: 1, hasAwaiting: false, hasErr: false });
});
