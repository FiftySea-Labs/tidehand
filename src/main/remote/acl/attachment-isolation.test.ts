import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttachmentMeta, Item } from '../../../shared/host';
import { createAttachments } from '../../domains/attachments';
import { openWorkspace } from '../../storage/sqlite';
import { createRemoteTransferManager } from '../transfer';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../acl';

function setupAttachmentAclEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-attach-acl-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const enforcer = createRemoteAclEnforcer({ store, aclStore });
  const attachments = createAttachments(store, dir);
  const transferManager = createRemoteTransferManager({
    store,
    stagingRoot: join(dir, 'staging'),
    invokeHostAction: async () => ({ ok: true, value: {} }),
    stageBuffer: async ({ owner, name, mimeType, bytes }) => attachments.stageBytes(owner, name, bytes, mimeType),
  });

  store.put('bots', { id: 'bot-a', name: 'Bot A', archived: false });
  store.put('bots', { id: 'bot-b', name: 'Bot B', archived: false });
  store.put('bot_sessions', {
    id: 'sess-owner-priv',
    botId: 'bot-a',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
  });
  store.put('group_chats', {
    id: 'gc-1',
    name: 'Family Room',
    memberBotIds: ['bot-a', 'bot-b'],
    leadBotId: 'bot-a',
    archived: false,
  });
  store.put('group_sessions', {
    id: 'gs-shared',
    groupChatId: 'gc-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'shared',
  });

  const member = aclStore.savePrincipal({
    displayName: 'Family Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-a': 'chat_shared' }, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_shared' } },
    capabilities: { attachmentUpload: true, artifactDownload: true },
  });

  return {
    dir,
    store,
    enforcer,
    attachments,
    transferManager,
    member,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('desktop-local and legacy unbound attachments fail closed for non-owners across list, download, and send', () => {
  const { store, enforcer, attachments, member, cleanup } = setupAttachmentAclEnv();
  try {
    // 1. Newly staged desktop-local attachment automatically records uploadedByPrincipalId = 'owner'.
    const desktopDraft = attachments.stageBytes(
      { kind: 'bot', id: 'bot-a' },
      'tax-return.pdf',
      Buffer.from('secret-owner-draft'),
      'application/pdf',
    );
    assert.equal(desktopDraft.uploadedByPrincipalId, OWNER_PRINCIPAL_ID);

    // 2. Legacy attachment row missing `uploadedByPrincipalId` entirely must ALSO fail closed as owner-only.
    const legacyDraft: AttachmentMeta = {
      ...desktopDraft,
      id: 'att-legacy-no-uploader',
      uploadedByPrincipalId: undefined,
    };
    store.put('attachments', legacyDraft);

    for (const attId of [desktopDraft.id, legacyDraft.id]) {
      // attachments.list filter hides both from non-owner.
      const listed = enforcer.filterRpcResult(member, 'attachments.list', { botId: 'bot-a' }, [
        store.get('attachments', attId),
      ]) as unknown[];
      assert.deepEqual(listed, [], `attachments.list must hide ${attId} from non-owner`);

      // remote.transferInit(download) rejects non-owner.
      const dlDecision = enforcer.authorizeRpc(member, 'remote.transferInit', {
        direction: 'download',
        kind: 'attachment',
        attachmentId: attId,
      });
      assert.equal(dlDecision.allowed, false);
      assert.equal(dlDecision.code, 'ATTACHMENT_NOT_FOUND');

      // conversations.send rejects non-owner attaching owner's draft.
      const sendDecision = enforcer.authorizeRpc(member, 'conversations.send', {
        botId: 'bot-a',
        text: 'read this',
        attachmentIds: [attId],
      });
      assert.equal(sendDecision.allowed, false);
      assert.equal(sendDecision.code, 'ATTACHMENT_NOT_FOUND');
    }
  } finally {
    cleanup();
  }
});

test('groupChats.send enforces attachment ownership and natively supports both group-scoped and unbound member-BOT formats', () => {
  const { store, enforcer, member, cleanup } = setupAttachmentAclEnv();
  try {
    // Owner 1:1 private session attachment on bot-a (member has bot-a grant, must NOT be able to smuggle into group).
    store.put('attachments', {
      id: 'att-owner-1on1',
      botId: 'bot-a',
      owner: { kind: 'bot', id: 'bot-a' },
      sessionId: 'sess-owner-priv',
      uploadedByPrincipalId: OWNER_PRINCIPAL_ID,
      name: 'private.txt',
      mimeType: 'text/plain',
      bytes: 10,
      kind: 'file',
      sha256: 'a'.repeat(64),
      createdAt: Date.now(),
    });
    // Owner unbound attachment on bot-a.
    store.put('attachments', {
      id: 'att-owner-unbound',
      botId: 'bot-a',
      owner: { kind: 'bot', id: 'bot-a' },
      uploadedByPrincipalId: OWNER_PRINCIPAL_ID,
      name: 'draft.txt',
      mimeType: 'text/plain',
      bytes: 10,
      kind: 'file',
      sha256: 'b'.repeat(64),
      createdAt: Date.now(),
    });
    // Member's own Format 1 (groupChatId-tagged) attachment.
    store.put('attachments', {
      id: 'att-member-group-v2',
      botId: 'bot-a',
      owner: { kind: 'bot', id: 'bot-a' },
      groupChatId: 'gc-1',
      sessionId: 'gs-shared',
      uploadedByPrincipalId: member.id,
      name: 'shared-photo.png',
      mimeType: 'image/png',
      bytes: 20,
      kind: 'image',
      sha256: 'c'.repeat(64),
      createdAt: Date.now(),
    });
    // Member's own Format 2 (transitional unbound member-BOT upload).
    store.put('attachments', {
      id: 'att-member-unbound',
      botId: 'bot-a',
      owner: { kind: 'bot', id: 'bot-a' },
      uploadedByPrincipalId: member.id,
      name: 'notes.md',
      mimeType: 'text/markdown',
      bytes: 15,
      kind: 'file',
      sha256: 'd'.repeat(64),
      createdAt: Date.now(),
    });
    // Member's own attachment bound to a 1:1 session (must NOT be smuggled as transitional group attachment).
    store.put('bot_sessions', {
      id: 'sess-member-1on1',
      botId: 'bot-a',
      ownerPrincipalId: member.id,
      visibility: 'private',
    });
    store.put('attachments', {
      id: 'att-member-1on1',
      botId: 'bot-a',
      owner: { kind: 'bot', id: 'bot-a' },
      sessionId: 'sess-member-1on1',
      uploadedByPrincipalId: member.id,
      name: 'dm-only.txt',
      mimeType: 'text/plain',
      bytes: 12,
      kind: 'file',
      sha256: 'e'.repeat(64),
      createdAt: Date.now(),
    });

    // Reject owner 1:1 private attachment.
    const denyOwner1on1 = enforcer.authorizeRpc(member, 'groupChats.send', {
      groupChatId: 'gc-1',
      groupSessionId: 'gs-shared',
      text: 'Summarize this',
      attachmentIds: ['att-owner-1on1'],
    });
    assert.equal(denyOwner1on1.allowed, false);
    assert.equal(denyOwner1on1.code, 'ATTACHMENT_NOT_FOUND');

    // Reject owner unbound attachment.
    const denyOwnerUnbound = enforcer.authorizeRpc(member, 'groupChats.send', {
      groupChatId: 'gc-1',
      groupSessionId: 'gs-shared',
      text: 'Summarize this',
      attachmentIds: ['att-owner-unbound'],
    });
    assert.equal(denyOwnerUnbound.allowed, false);
    assert.equal(denyOwnerUnbound.code, 'ATTACHMENT_NOT_FOUND');

    // Reject 1:1 session-bound attachment smuggled into group.
    const denySmuggled1on1 = enforcer.authorizeRpc(member, 'groupChats.send', {
      groupChatId: 'gc-1',
      groupSessionId: 'gs-shared',
      text: 'Smuggle 1:1',
      attachmentIds: ['att-member-1on1'],
    });
    assert.equal(denySmuggled1on1.allowed, false);
    assert.equal(denySmuggled1on1.code, 'ATTACHMENT_NOT_FOUND');

    // Allow both Format 1 (groupChatId) and Format 2 (member's own unbound member-BOT upload).
    const allowBoth = enforcer.authorizeRpc(member, 'groupChats.send', {
      groupChatId: 'gc-1',
      groupSessionId: 'gs-shared',
      text: 'Check both',
      attachmentIds: ['att-member-group-v2', 'att-member-unbound'],
    });
    assert.equal(allowBoth.allowed, true);

    // Download authorization also handles group-scoped attachments cleanly.
    const allowGroupDl = enforcer.authorizeRpc(member, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: 'att-member-group-v2',
    });
    assert.equal(allowGroupDl.allowed, true);

    // attachments.list filter also supports owner:{kind:'group',id} without redundant groupChatId.
    const ownerOnlyGroupSession = {
      id: 'gs-owner-private',
      groupChatId: 'gc-1',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
    };
    store.put('group_sessions', ownerOnlyGroupSession);
    const listFiltered = enforcer.filterRpcResult(member, 'attachments.list', { groupChatId: 'gc-1' }, [
      {
        id: 'att-owner-kind-group-shared',
        owner: { kind: 'group', id: 'gc-1' },
        sessionId: 'gs-shared',
        uploadedByPrincipalId: OWNER_PRINCIPAL_ID,
      },
      {
        id: 'att-owner-kind-group-private',
        owner: { kind: 'group', id: 'gc-1' },
        sessionId: 'gs-owner-private',
        uploadedByPrincipalId: OWNER_PRINCIPAL_ID,
      },
      {
        id: 'att-owner-kind-other-group',
        owner: { kind: 'group', id: 'gc-unauthorized' },
        sessionId: 'gs-shared',
        uploadedByPrincipalId: member.id,
      },
    ]) as Array<{ id: string }>;
    assert.deepEqual(
      listFiltered.map((item) => item.id),
      ['att-owner-kind-group-shared'],
    );
  } finally {
    cleanup();
  }
});

test('remote.transferInit isolates instant deduplication strictly per uploading principal and unbound blobs', () => {
  const { attachments, transferManager, member, cleanup } = setupAttachmentAclEnv();
  try {
    const secretPayload = Buffer.from('confidential-owner-spreadsheet-bytes');
    const digestHex = createHash('sha256').update(secretPayload).digest('hex');

    // Owner uploads file first.
    const ownerMeta = attachments.stageBytes({ kind: 'bot', id: 'bot-a' }, 'payroll.csv', secretPayload, 'text/csv', {
      uploadedByPrincipalId: OWNER_PRINCIPAL_ID,
    });

    // Non-owner probes with identical sha256 + bytes: MUST NOT receive owner's instantAttachment!
    const memberInit = transferManager.initTransfer(
      'dev-member-1',
      {
        direction: 'upload',
        owner: { kind: 'bot', id: 'bot-a' },
        name: 'probe.csv',
        mimeType: 'text/csv',
        bytes: secretPayload.byteLength,
        sha256: digestHex,
      },
      { principalId: member.id },
    );
    assert.equal(memberInit.instantAttachment, undefined, 'cross-principal instant dedup must be blocked');
    assert.ok(Number(memberInit.totalChunks) >= 1);

    // Same principal (owner) uploading unbound identical file STILL benefits from instant dedup.
    const ownerInit = transferManager.initTransfer(
      'dev-owner-1',
      {
        direction: 'upload',
        owner: { kind: 'bot', id: 'bot-a' },
        name: 'payroll-copy.csv',
        mimeType: 'text/csv',
        bytes: secretPayload.byteLength,
        sha256: digestHex,
      },
      { principalId: OWNER_PRINCIPAL_ID },
    );
    assert.equal((ownerInit.instantAttachment as Item | undefined)?.id, ownerMeta.id);
  } finally {
    cleanup();
  }
});
