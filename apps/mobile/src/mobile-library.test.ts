import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffectiveAclView, RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  canTransferDownloadLibraryItem,
  extractDataUrlBase64,
  formatLibraryBytes,
  getRemoteLibraryItem,
  groupLibraryItemsByTime,
  listRemoteLibrary,
  parseLibraryItemRawId,
  previewRemoteLibraryItem,
  resolveLibraryProvenanceRoute,
  sanitizeCacheFileName,
  stageRemoteLibraryToBot,
  type MobileLibraryItem,
} from './features/library/libraryClient';
import {
  clearLibraryComposerHandoff,
  consumeLibraryComposerHandoffForBot,
  getLibraryComposerHandoff,
  setLibraryComposerHandoff,
  subscribeLibraryComposerHandoff,
} from './features/library/libraryHandoffStore';
import {
  canPreviewOrDownloadLibraryItem,
  canStageLibraryToBot,
  canViewLibraryOnHost,
} from './features/security/aclPermissions';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

function makeSampleItem(overrides: Partial<MobileLibraryItem> = {}): MobileLibraryItem {
  return {
    id: 'att:a1',
    entryKind: 'attachment',
    origin: 'deliverable',
    name: 'Q4_Report.xlsx',
    category: 'spreadsheet',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: 438_272,
    sha256: 'abc123',
    createdAt: Date.UTC(2026, 11, 2, 10, 0, 0),
    status: 'available',
    provenance: {
      sourceKind: 'bot',
      sourceId: 'bot-1',
      sourceName: 'Analyst',
      sessionId: 'sess-9',
      sessionTitle: 'Q4 Review',
    },
    ...overrides,
  };
}

test('MOBILE_REMOTE_CAPABILITIES advertises library-v1', () => {
  const caps = new Set<string>(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(caps.has('library-v1'), true);
});

test('library ACL helpers enforce capability gating and M18 member boundaries', () => {
  const withCap = new Set(['library-v1']);
  const withoutCap = new Set(['search-v1']);

  assert.equal(canViewLibraryOnHost(withCap), true);
  assert.equal(canViewLibraryOnHost(withoutCap), false);

  const ownerAcl: EffectiveAclView = {
    principalId: 'owner',
    displayName: 'Owner',
    preset: 'owner',
    aclVersion: 1,
    isOwner: true,
    botModes: {},
    groupModes: {},
    flowModes: {},
    capabilities: {
      attachmentUpload: true,
      artifactDownload: true,
      canToggleSchedules: true,
      canApproveTools: 'full',
      canCreateDedicatedBot: true,
      canSelectBotModel: true,
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: true,
      memoryAccess: 'full',
    },
  };
  assert.equal(canPreviewOrDownloadLibraryItem(ownerAcl, withCap), true);
  assert.equal(canStageLibraryToBot(ownerAcl, 'bot-1', withCap), true);

  const familyViewerAcl: EffectiveAclView = {
    principalId: 'member-1',
    displayName: 'Member',
    preset: 'family',
    aclVersion: 1,
    isOwner: false,
    botModes: { 'bot-1': 'read_only', 'bot-2': 'chat_isolated' },
    groupModes: {},
    flowModes: {},
    capabilities: {
      attachmentUpload: true,
      artifactDownload: true,
      canToggleSchedules: false,
      canApproveTools: 'none',
      canCreateDedicatedBot: false,
      canSelectBotModel: false,
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      memoryAccess: 'none',
    },
  };
  assert.equal(canPreviewOrDownloadLibraryItem(familyViewerAcl, withCap), true);
  assert.equal(canStageLibraryToBot(familyViewerAcl, 'bot-1', withCap), false);
  assert.equal(canStageLibraryToBot(familyViewerAcl, 'bot-2', withCap), true);

  const noDownloadAcl: EffectiveAclView = {
    ...familyViewerAcl,
    capabilities: { ...familyViewerAcl.capabilities, artifactDownload: false },
  };
  assert.equal(canPreviewOrDownloadLibraryItem(noDownloadAcl, withCap), false);
  assert.equal(canStageLibraryToBot(noDownloadAcl, 'bot-2', withCap), false);
});

test('libraryClient RPC wrappers forward parameters and normalize responses', async () => {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const sample = makeSampleItem();
  const mockClient = {
    invoke: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      if (action === 'library.list') {
        return {
          items: [sample],
          nextCursor: '50',
          facets: { total: 1, byCategory: { spreadsheet: 1 }, byOrigin: { deliverable: 1 }, sources: [] },
        };
      }
      if (action === 'library.get') return sample;
      if (action === 'library.preview')
        return {
          item: sample,
          previewKind: 'sheet',
          sheet: { sheets: ['S1'], activeSheet: 'S1', rows: [['A']], totalRows: 1, truncated: false },
        };
      if (action === 'library.stageToTarget') {
        return {
          targetKind: 'bot',
          targetId: 'bot-2',
          attachment: {
            id: 'att-staged',
            name: sample.name,
            mimeType: sample.mimeType,
            bytes: sample.bytes,
            kind: 'file',
          },
        };
      }
      throw new Error(`Unexpected action ${action}`);
    },
  } as unknown as RemoteRpcClient;

  const list = await listRemoteLibrary(mockClient, {
    query: '  Q4 ',
    category: 'spreadsheet',
    sourceKind: 'bot',
    sort: 'largest',
    limit: 25,
    refresh: true,
  });
  assert.equal(list.items.length, 1);
  assert.equal(list.nextCursor, '50');
  assert.equal(list.facets.byCategory.spreadsheet, 1);
  assert.equal(list.facets.byCategory.pdf, 0);
  assert.deepEqual(calls[0], {
    action: 'library.list',
    input: { query: 'Q4', category: 'spreadsheet', sourceKind: 'bot', sort: 'largest', limit: 25, refresh: true },
  });

  const got = await getRemoteLibraryItem(mockClient, 'att:a1');
  assert.equal(got.id, 'att:a1');

  const prev = await previewRemoteLibraryItem(mockClient, 'att:a1', 'Summary');
  assert.equal(prev.previewKind, 'sheet');
  assert.deepEqual(calls[2], { action: 'library.preview', input: { itemId: 'att:a1', sheet: 'Summary' } });

  const staged = await stageRemoteLibraryToBot(mockClient, 'att:a1', 'bot-2');
  assert.equal(staged.attachment.id, 'att-staged');
  assert.deepEqual(calls[3], {
    action: 'library.stageToTarget',
    input: { itemId: 'att:a1', targetKind: 'bot', targetId: 'bot-2' },
  });
});

test('groupLibraryItemsByTime and formatLibraryBytes produce stable buckets and labels', () => {
  const nowMs = new Date(2026, 11, 2, 15, 0, 0).getTime();
  const todayItem = makeSampleItem({ id: 'att:today', createdAt: new Date(2026, 11, 2, 9, 0, 0).getTime() });
  const yesterdayItem = makeSampleItem({ id: 'att:yest', createdAt: new Date(2026, 11, 1, 12, 0, 0).getTime() });
  const weekItem = makeSampleItem({ id: 'att:week', createdAt: new Date(2026, 10, 29, 12, 0, 0).getTime() });
  const earlierItem = makeSampleItem({ id: 'att:old', createdAt: new Date(2026, 9, 1, 12, 0, 0).getTime() });

  const grouped = groupLibraryItemsByTime([todayItem, yesterdayItem, weekItem, earlierItem], nowMs);
  assert.deepEqual(
    grouped.map((g) => g.bucket),
    ['today', 'yesterday', 'thisWeek', 'earlier'],
  );
  assert.equal(formatLibraryBytes(0), '0 B');
  assert.equal(formatLibraryBytes(512), '512 B');
  assert.equal(formatLibraryBytes(438_272), '428 KB');
  assert.equal(formatLibraryBytes(2 * 1024 * 1024), '2 MB');
});

test('resolveLibraryProvenanceRoute maps BOT, L2 workspace doc, Group Chat, and Flow runs accurately', () => {
  assert.equal(resolveLibraryProvenanceRoute(makeSampleItem()), '/bots/bot-1?sessionId=sess-9');
  assert.equal(
    resolveLibraryProvenanceRoute(
      makeSampleItem({
        entryKind: 'workspace_doc',
        origin: 'workspace_doc',
        id: 'ws:bot-1:cmVwb3J0Lm1k',
        provenance: { sourceKind: 'bot', sourceId: 'bot-1', sourceName: 'Analyst', workspaceRelPath: 'report.md' },
      }),
    ),
    '/bots/bot-1?openFiles=1',
  );
  assert.equal(
    resolveLibraryProvenanceRoute(
      makeSampleItem({
        provenance: { sourceKind: 'group', sourceId: 'grp-3', sourceName: 'Council', sessionId: 'gs-7' },
      }),
    ),
    '/groups/grp-3?sessionId=gs-7',
  );
  assert.equal(
    resolveLibraryProvenanceRoute(
      makeSampleItem({
        id: 'art:r1',
        entryKind: 'artifact',
        origin: 'artifact',
        provenance: { sourceKind: 'flow', sourceId: 'flow-2', sourceName: 'Weekly Digest', runId: 'run-42' },
      }),
    ),
    '/flows/flow-2/runs/run-42',
  );
});

test('parseLibraryItemRawId, transfer gating, and dataUrl base64 helpers work safely', () => {
  const attItem = makeSampleItem();
  assert.deepEqual(parseLibraryItemRawId(attItem), {
    kind: 'attachment',
    attachmentId: 'a1',
    owner: { kind: 'bot', id: 'bot-1' },
  });
  assert.equal(canTransferDownloadLibraryItem(attItem, true), true);
  assert.equal(canTransferDownloadLibraryItem(attItem, false), false);

  const groupAttItem = makeSampleItem({
    provenance: { sourceKind: 'group', sourceId: 'grp-1', sourceName: 'Team' },
  });
  assert.deepEqual(parseLibraryItemRawId(groupAttItem), { kind: 'attachment', attachmentId: 'a1' });

  const wsItem = makeSampleItem({ id: 'ws:bot-1:abc', entryKind: 'workspace_doc', origin: 'workspace_doc' });
  assert.equal(canTransferDownloadLibraryItem(wsItem, true), false);

  assert.deepEqual(extractDataUrlBase64('data:image/png;base64,iVBORw0KGgo='), {
    mimeType: 'image/png',
    base64: 'iVBORw0KGgo=',
  });
  assert.equal(extractDataUrlBase64('https://example.com/a.png'), null);
  assert.equal(sanitizeCacheFileName('../secret/报告 2026?.pdf'), '报告_2026_.pdf');
});

test('libraryHandoffStore enforces one-shot consumption and cross-BOT isolation', () => {
  clearLibraryComposerHandoff();
  let notifications = 0;
  const unsub = subscribeLibraryComposerHandoff(() => {
    notifications++;
  });

  setLibraryComposerHandoff({
    id: 'h-1',
    createdAt: 1_700_000_000_000,
    targetBotId: 'bot-alpha',
    sessionMode: 'new',
    note: 'Summarize key metrics',
    attachment: {
      id: 'att-staged-9',
      name: 'Q4_Report.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: 1024,
      kind: 'file',
    },
  });

  assert.ok(getLibraryComposerHandoff());
  // Wrong BOT must never claim another BOT's staged attachment.
  assert.equal(consumeLibraryComposerHandoffForBot('bot-beta'), null);
  assert.ok(getLibraryComposerHandoff());

  // Target BOT claims once and clears immediately.
  const claimed = consumeLibraryComposerHandoffForBot('bot-alpha');
  assert.ok(claimed);
  assert.equal(claimed.attachment.id, 'att-staged-9');
  assert.equal(claimed.sessionMode, 'new');
  assert.equal(consumeLibraryComposerHandoffForBot('bot-alpha'), null);
  assert.equal(getLibraryComposerHandoff(), null);
  assert.ok(notifications >= 2);
  unsub();
});
