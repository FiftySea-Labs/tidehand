import assert from 'node:assert/strict';
import test from 'node:test';
import { type EffectiveAclView, type RemoteRpcClient, type RemoteTopic } from '@tidehand/remote-protocol';
import { downloadAttachmentChunked } from './features/files/diffAndFilesStore';
import {
  canCreateBotOnHost,
  canDownloadAttachmentsOnHost,
  canEditBotOnHost,
  canEditSchedulesOnHost,
  canManageFlowsOnHost,
  canWriteBotMemoryOnHost,
  formatRemoteErrorMessage,
} from './features/security/aclPermissions';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';
import { mobileCryptoProvider } from './transport/mobileCrypto';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

test('MOBILE_REMOTE_CAPABILITIES advertises mobile-manage-v1 and attachment-download-v1', () => {
  const set = new Set<string>(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(set.has('mobile-manage-v1'), true);
  assert.equal(set.has('attachment-download-v1'), true);
});

test('Phase 1 ACL permission helpers degrade gracefully on older hosts and enforce M18 dedicated BOT rules', () => {
  const fullCaps = new Set(['mobile-manage-v1', 'attachment-download-v1']);
  const oldHostCaps = new Set(['diff-v1', 'sync-v1']);

  const ownerAcl: EffectiveAclView = {
    principalId: 'owner',
    displayName: 'Owner',
    preset: 'owner',
    aclVersion: 1,
    isOwner: true,
    botModes: {},
    flowModes: {},
    capabilities: {
      canApproveTools: 'full',
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: true,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: true,
      canToggleSchedules: true,
      canCreateDedicatedBot: true,
      canManageBots: true,
      canManageFlows: true,
      canManageGroups: true,
      canManageSchedules: true,
      memoryAccess: 'full',
    },
  };

  // Old host without Phase 1 capabilities hides new management & attachment download entries safely
  assert.equal(canCreateBotOnHost(ownerAcl, oldHostCaps), false);
  assert.equal(canManageFlowsOnHost(ownerAcl, oldHostCaps), false);
  assert.equal(canEditSchedulesOnHost(ownerAcl, oldHostCaps), false);
  assert.equal(canDownloadAttachmentsOnHost(ownerAcl, oldHostCaps), false);

  // New host enables full Owner creation/editing
  assert.equal(canCreateBotOnHost(ownerAcl, fullCaps), true);
  assert.equal(canEditBotOnHost(ownerAcl, { id: 'b1' }, fullCaps), true);
  assert.equal(canManageFlowsOnHost(ownerAcl, fullCaps), true);
  assert.equal(canEditSchedulesOnHost(ownerAcl, fullCaps), true);
  assert.equal(canWriteBotMemoryOnHost(ownerAcl, 'b1', fullCaps), true);
  assert.equal(canDownloadAttachmentsOnHost(ownerAcl, fullCaps), true);

  // Family member with dedicated BOT slot
  const familyAcl: EffectiveAclView = {
    principalId: 'member:alice',
    displayName: 'Alice',
    preset: 'family',
    aclVersion: 2,
    isOwner: false,
    botModes: { b_shared: 'chat_shared', b_mine: 'dedicated' },
    flowModes: { f1: 'run' },
    capabilities: {
      canApproveTools: 'delegate_to_owner',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: false,
      canToggleSchedules: false,
      canCreateDedicatedBot: true,
      remainingDedicatedBotSlots: 1,
      memoryAccess: 'dedicated_only',
    },
  };

  assert.equal(canCreateBotOnHost(familyAcl, fullCaps), true);
  assert.equal(canEditBotOnHost(familyAcl, { id: 'b_mine', dedicatedPrincipalId: 'member:alice' }, fullCaps), true);
  assert.equal(canEditBotOnHost(familyAcl, { id: 'b_shared' }, fullCaps), false);
  assert.equal(canManageFlowsOnHost(familyAcl, fullCaps), false);
  assert.equal(canEditSchedulesOnHost(familyAcl, fullCaps), false);
  assert.equal(canWriteBotMemoryOnHost(familyAcl, 'b_mine', fullCaps), true);
  assert.equal(canWriteBotMemoryOnHost(familyAcl, 'b_shared', fullCaps), false);
  assert.equal(canDownloadAttachmentsOnHost(familyAcl, fullCaps), true);

  // Zero remaining slots disables creation
  const fullSlotsAcl: EffectiveAclView = {
    ...familyAcl,
    capabilities: { ...familyAcl.capabilities, remainingDedicatedBotSlots: 0 },
  };
  assert.equal(canCreateBotOnHost(fullSlotsAcl, fullCaps), false);

  assert.ok(formatRemoteErrorMessage({ code: 'REMOTE_PRIVILEGE_REQUIRED' }, 'zh-CN').includes('Mac'));
  assert.ok(formatRemoteErrorMessage({ code: 'VERSION_CONFLICT' }, 'en').includes('Updated elsewhere'));
});

test('downloadAttachmentChunked reassembles multi-chunk image bytes and verifies SHA-256 (BUG-3)', async () => {
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]);
  const fullSha = bytesToHex(mobileCryptoProvider.sha256(payload));
  const part0 = payload.subarray(0, 6);
  const part1 = payload.subarray(6);

  const client = {
    async invoke<T>(method: string, input: Record<string, unknown>) {
      if (method === 'remote.transferInit') {
        assert.equal(input.direction, 'download');
        assert.equal(input.kind, 'attachment');
        assert.equal(input.attachmentId, 'att_img_1');
        return {
          transferId: 'tr_1',
          name: 'sunset.png',
          mimeType: 'image/png',
          bytes: payload.byteLength,
          sha256: fullSha,
          chunkSize: 6,
          totalChunks: 2,
        } as T;
      }
      if (method === 'remote.transferPullChunk') {
        const chunk = input.index === 0 ? part0 : part1;
        return {
          transferId: 'tr_1',
          index: input.index,
          total: 2,
          dataB64: Buffer.from(chunk).toString('base64'),
          sha256: bytesToHex(mobileCryptoProvider.sha256(chunk)),
        } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    async subscribe(topics: RemoteTopic[]) {
      return { topics };
    },
    async unsubscribe(topics: RemoteTopic[]) {
      return { topics };
    },
    onTopicEvent() {
      return () => {};
    },
  } as unknown as RemoteRpcClient;

  const progress: number[] = [];
  const res = await downloadAttachmentChunked(client, {
    attachmentId: 'att_img_1',
    owner: { kind: 'bot', id: 'bot_1' },
    onProgress: (pct) => progress.push(pct),
  });

  assert.equal(res.name, 'sunset.png');
  assert.equal(res.mimeType, 'image/png');
  assert.equal(res.sha256, fullSha);
  assert.deepEqual([...res.bytes], [...payload]);
  assert.deepEqual(progress, [50, 100]);
});
