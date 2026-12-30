import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchBotA2uiAction,
  exportBotSessionMarkdown,
  isStepCommittedSelection,
  resolveAttachmentsWithBurnIn,
  resolveBotModelSetupBannerMode,
} from './bot-page-actions';
import { formatAnnotationPromptHint, type ImageAnnotationSummary } from '../../../../shared/image-annotation';
import {
  clearDraftCropRegion,
  getDraftCropRegion,
  setDraftCropRegion,
} from '../../../shared/execution/annotation-crop-store';
import type { ModelDirectory } from '../../settings/model-types';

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

test('resolveAttachmentsWithBurnIn burns and injects crop coordinates for crop-only attachments with zero marks', async () => {
  const calls: Array<{ action: string; input?: Record<string, unknown> }> = [];
  const invoke = async <T = unknown>(action: string, input?: Record<string, unknown>): Promise<T> => {
    calls.push({ action, input });
    if (action === 'attachments.read') {
      return {
        meta: { id: 'att-crop', name: 'dashboard.png', mimeType: 'image/png', bytes: 1024, kind: 'image' },
        dataUrl: 'data:image/png;base64,AAAA',
      } as T;
    }
    if (action === 'attachments.stageFromData') {
      return {
        id: 'att-crop-burned',
        name: 'dashboard-annotated.png',
        mimeType: 'image/png',
        bytes: 512,
        kind: 'image',
      } as T;
    }
    throw new Error(`unexpected ${action}`);
  };

  const cropRegion = { x0: 0.15, y0: 0.2, x1: 0.75, y1: 0.8 };
  setDraftCropRegion('att-crop', cropRegion);
  const resolved = await resolveAttachmentsWithBurnIn({
    botId: 'bot-1',
    attachmentIds: ['att-crop'],
    annotationsByAttachmentId: {},
    invoke,
    burn: async (_dataUrl, items, opts) => {
      assert.equal(items.length, 0);
      assert.deepEqual(opts?.cropRegion, cropRegion);
      return {
        base64: 'Q1JPUFBFRF9PTkxZ',
        width: 600,
        height: 480,
        originalWidth: 1000,
        originalHeight: 800,
        cropRegion,
      };
    },
  });

  assert.deepEqual(resolved, ['att-crop-burned']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.action, 'attachments.read');
  assert.equal(calls[1]?.action, 'attachments.stageFromData');
  const summary = calls[1]?.input?.annotationSummary as ImageAnnotationSummary;
  assert.deepEqual(summary, {
    count: 0,
    regions: [],
    cropRegion,
    originalDimensions: { width: 1000, height: 800 },
    croppedDimensions: { width: 600, height: 480 },
  });
  const promptHint = formatAnnotationPromptHint('dashboard-annotated.png', summary);
  assert.ok(promptHint.includes('cropped from original 1000x800 at x 0.15-0.75, y 0.20-0.80 -> 600x480px'));
  // Draft crop region is cleared after burn-in and when removing draft attachments.
  assert.equal(getDraftCropRegion('att-crop'), undefined);

  setDraftCropRegion('att-removed', cropRegion);
  clearDraftCropRegion('att-removed');
  assert.equal(getDraftCropRegion('att-removed'), undefined);
});

test('exportBotSessionMarkdown preserves the clipboard on save cancellation', async () => {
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
  assert.deepEqual(result, { destination: 'cancelled', fileName: 'chat.md' });
  assert.equal(copied, '');
});

test('export only copies on explicit request and propagates file and clipboard errors', async () => {
  const calls: string[] = [];
  const input = {
    botId: 'a',
    sessionId: 's',
    invoke: async <T = unknown>(action: string): Promise<T> => {
      if (action === 'files.saveText') throw new Error('write failed');
      return { fileName: 'd.md', markdown: 'draft' } as T;
    },
    writeClipboard: async (text: string) => {
      calls.push(text);
    },
  };
  await assert.rejects(exportBotSessionMarkdown(input), /write failed/);
  assert.deepEqual(calls, []);
  await assert.rejects(
    exportBotSessionMarkdown({ ...input, copyOnly: true, writeClipboard: undefined }),
    /UNAVAILABLE/,
  );
  await assert.rejects(
    exportBotSessionMarkdown({
      ...input,
      copyOnly: true,
      writeClipboard: async () => {
        throw new Error('denied');
      },
    }),
    /denied/,
  );
  await exportBotSessionMarkdown({ ...input, copyOnly: true });
  assert.deepEqual(calls, ['draft']);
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

test('resolveBotModelSetupBannerMode distinguishes local, remote owner, offline fallback, and ACL-scrubbed non-owner sessions', () => {
  const emptyDir: ModelDirectory = { connections: [], models: [], routes: [] };
  const scrubbedDir: ModelDirectory = {
    connections: [],
    connectionsScrubbed: true,
    models: [],
    routes: [],
  };
  const disabledOnlyDir: ModelDirectory = {
    connections: [
      {
        id: 'c-removed',
        version: 1,
        name: 'Removed',
        kind: 'pi',
        enabled: true,
        removed: true,
        identityEpoch: 1,
        hasCredential: true,
      },
      {
        id: 'c-paused',
        version: 1,
        name: 'Paused',
        kind: 'pi',
        enabled: false,
        identityEpoch: 1,
        hasCredential: true,
      },
    ],
    models: [],
    routes: [],
  };
  const activeDir: ModelDirectory = {
    connections: [
      {
        id: 'c-live',
        version: 1,
        name: 'Live',
        kind: 'pi',
        enabled: true,
        identityEpoch: 1,
        hasCredential: true,
      },
    ],
    models: [],
    routes: [],
  };

  // Loading / undefined directory never flashes the banner.
  assert.equal(resolveBotModelSetupBannerMode({ directory: undefined, isRemote: false, canManage: true }), 'none');
  // Local mode: 0 active connections -> local setup banner with link; >=1 active -> none.
  assert.equal(resolveBotModelSetupBannerMode({ directory: emptyDir, isRemote: false, canManage: true }), 'local');
  assert.equal(
    resolveBotModelSetupBannerMode({ directory: disabledOnlyDir, isRemote: false, canManage: true }),
    'local',
  );
  assert.equal(resolveBotModelSetupBannerMode({ directory: activeDir, isRemote: false, canManage: true }), 'none');

  // Remote non-owner (Scoped Member): NEVER show banner, whether connectionsScrubbed is present (new host) or omitted (legacy host).
  assert.equal(
    resolveBotModelSetupBannerMode({
      directory: scrubbedDir,
      isRemote: true,
      canManage: false,
      hostOnline: true,
      offlineFallback: false,
    }),
    'none',
  );
  assert.equal(
    resolveBotModelSetupBannerMode({
      directory: emptyDir,
      isRemote: true,
      canManage: false,
      hostOnline: true,
      offlineFallback: false,
    }),
    'none',
  );

  // Remote owner while offline/reconnecting or using degraded offlineFallback: never flash false empty-provider banner.
  assert.equal(
    resolveBotModelSetupBannerMode({
      directory: emptyDir,
      isRemote: true,
      canManage: true,
      hostOnline: false,
      offlineFallback: false,
    }),
    'none',
  );
  assert.equal(
    resolveBotModelSetupBannerMode({
      directory: emptyDir,
      isRemote: true,
      canManage: true,
      hostOnline: true,
      offlineFallback: true,
    }),
    'none',
  );

  // Remote owner online with genuinely 0 active host connections -> calm read-only remote notice (no local settings link).
  assert.equal(
    resolveBotModelSetupBannerMode({
      directory: emptyDir,
      isRemote: true,
      canManage: true,
      hostOnline: true,
      offlineFallback: false,
    }),
    'remote_owner',
  );
  assert.equal(
    resolveBotModelSetupBannerMode({
      directory: activeDir,
      isRemote: true,
      canManage: true,
      hostOnline: true,
      offlineFallback: false,
    }),
    'none',
  );
});

test('isStepCommittedSelection supports both owner connection capabilities and ACL-scrubbed non-owner model hints', () => {
  const scrubbed: ModelDirectory = {
    connections: [],
    connectionsScrubbed: true,
    models: [
      {
        id: 'acp-model',
        modelId: 'acp-model',
        connectionId: 'conn-acp',
        name: 'ACP Agent',
        modelKey: 'acp-model',
        streamingMode: 'step-committed',
      },
    ],
    routes: [],
  };
  assert.equal(
    isStepCommittedSelection(scrubbed, undefined, { kind: 'direct', connectionId: 'conn-acp', modelId: 'acp-model' }),
    true,
  );
  assert.equal(
    isStepCommittedSelection(scrubbed, undefined, { kind: 'direct', connectionId: 'conn-other', modelId: 'gpt-4o' }),
    false,
  );
});
