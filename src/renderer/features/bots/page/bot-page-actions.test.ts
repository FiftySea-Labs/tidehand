import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchBotA2uiAction, exportBotSessionMarkdown, resolveAttachmentsWithBurnIn } from './bot-page-actions';

test('resolveAttachmentsWithBurnIn bypasses unannotated items and stages burned copies for annotated attachments', async () => {
  const calls: Array<{ action: string; input?: Record<string, unknown> }> = [];
  const invoke = async <T = unknown>(action: string, input?: Record<string, unknown>): Promise<T> => {
    calls.push({ action, input });
    if (action === 'attachments.read') {
      return {
        meta: { id: 'att-2', name: 'screen.png', mimeType: 'image/png', bytes: 120, kind: 'image' },
        dataUrl: 'data:image/png;base64,AAAA',
      } as T;
    }
    if (action === 'attachments.stageFromData') {
      return {
        id: 'att-2-burned',
        name: 'screen-annotated.png',
        mimeType: 'image/png',
        bytes: 240,
        kind: 'image',
      } as T;
    }
    throw new Error(`unexpected ${action}`);
  };

  // Fast path: zero annotations -> zero IPC calls
  const untouched = await resolveAttachmentsWithBurnIn({
    botId: 'bot-1',
    attachmentIds: ['att-1'],
    annotationsByAttachmentId: {},
    invoke,
  });
  assert.deepEqual(untouched, ['att-1']);
  assert.equal(calls.length, 0);

  // Mixed list: burns only att-2 and keeps att-1 intact
  const mixed = await resolveAttachmentsWithBurnIn({
    botId: 'bot-1',
    attachmentIds: ['att-1', 'att-2'],
    annotationsByAttachmentId: {
      'att-2': [{ id: 'm1', kind: 'rect', color: 'red', x0: 0.1, y0: 0.1, x1: 0.5, y1: 0.5 }],
    },
    invoke,
    burn: async () => ({ base64: 'QlVSTkVE', width: 100, height: 100 }),
  });
  assert.deepEqual(mixed, ['att-1', 'att-2-burned']);
  assert.equal(calls[0]?.action, 'attachments.read');
  assert.equal(calls[1]?.action, 'attachments.stageFromData');
  assert.equal(calls[1]?.input?.originalAttachmentId, 'att-2');
});

test('exportBotSessionMarkdown falls back to clipboard when file save is cancelled', async () => {
  let copied = '';
  const result = await exportBotSessionMarkdown({
    botId: 'bot-1',
    sessionId: 'sess-1',
    invoke: async <T = unknown>(action: string): Promise<T> => {
      if (action === 'conversations.exportMarkdown') {
        return { fileName: 'chat.md', markdown: '# Transcript\n' } as T;
      }
      return { saved: false } as T;
    },
    writeClipboard: async (txt) => {
      copied = txt;
    },
  });
  assert.deepEqual(result, { destination: 'clipboard', fileName: 'chat.md' });
  assert.equal(copied, '# Transcript\n');
});

test('dispatchBotA2uiAction records host-tracked blocks and skips md-a2ui ephemeral blocks', async () => {
  const actions: string[] = [];
  const invoke = async <T = unknown>(action: string): Promise<T> => {
    actions.push(action);
    return { sessionId: 'sess-1', runId: 'run-1' } as T;
  };

  await dispatchBotA2uiAction({
    botId: 'bot-1',
    sessionId: 'sess-1',
    messageId: 'm-1',
    act: {
      name: 'approve',
      surfaceId: 'surf-1',
      sourceComponentId: 'btn-1',
      timestamp: '2026-12-06T00:00:00Z',
      context: { ok: true },
    },
    summary: 'Approved',
    blockId: 'blk-1',
    requestId: 'req-1',
    invoke,
  });
  assert.deepEqual(actions, ['conversations.send', 'mcpApps.recordA2uiAction']);

  actions.length = 0;
  await dispatchBotA2uiAction({
    botId: 'bot-1',
    sessionId: 'sess-1',
    messageId: 'm-2',
    act: {
      name: 'pick',
      surfaceId: 'surf-2',
      sourceComponentId: 'btn-2',
      timestamp: '2026-12-06T00:00:00Z',
      context: { v: 1 },
    },
    summary: 'Picked',
    blockId: 'md-a2ui-1',
    requestId: 'req-2',
    invoke,
  });
  assert.deepEqual(actions, ['conversations.send']);
});
