import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage } from '@tidehand/remote-protocol';
import type { Data, HostResponse } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { createRemoteEventBus } from '../../remote/event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from '../../remote/gateway';
import { openWorkspace } from '../../storage/sqlite';
import { saveProjectUploadedFile } from './files';
import { createProjectsDomain, readProjectManifest, writeProjectManifest } from './index';

function setupEnv() {
  const baseDir = mkdtempSync(join(tmpdir(), 'tidehand-prj-drop-'));
  const dbDir = join(baseDir, 'db');
  const projectDir = join(baseDir, 'workspace');
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  const store = openWorkspace(dbDir);
  store.put(STORE_TABLES.bots, {
    id: 'bot-lead',
    name: 'Lead Researcher',
    archived: false,
    version: 1,
  });

  const aclStore = createRemoteAclStore(store);
  const projects = createProjectsDomain(store, { aclStore });
  const project = projects.createProject({
    name: 'Research Hub',
    rootPath: projectDir,
    leadBotId: 'bot-lead',
    immutableDirs: ['04-Research'],
  });

  return {
    baseDir,
    projectDir,
    store,
    aclStore,
    projects,
    project,
    cleanup() {
      store.close();
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

test('inboxDir defaults to project root, validates invalid paths, and persists updates / clear-to-root cleanly', () => {
  const env = setupEnv();
  try {
    // Blank project defaults to undefined inboxDir (meaning project root "").
    const initialManifest = readProjectManifest(env.projectDir);
    assert.equal(initialManifest.data?.inboxDir, undefined);

    // Setting a valid subfolder persists to .tidehand/project.json and surfaces on projects.list.
    const updated1 = env.projects.updateProject({
      projectId: env.project.id,
      inboxDir: '00-Inbox/Mobile',
    });
    assert.equal(readProjectManifest(env.projectDir).data?.inboxDir, '00-Inbox/Mobile');
    const listed1 = env.projects.handlers['projects.list']!({}) as {
      projects: Array<{ id: string; inboxDir?: string }>;
    };
    assert.equal(listed1.projects.find((p) => p.id === env.project.id)?.inboxDir, '00-Inbox/Mobile');

    // Empty string "" clears back to project root (undefined).
    env.projects.updateProject({
      projectId: env.project.id,
      expectedVersion: updated1.version,
      inboxDir: '',
    });
    assert.equal(readProjectManifest(env.projectDir).data?.inboxDir, undefined);

    // Setting again then clearing with null also resets to project root.
    const updated3 = env.projects.updateProject({ projectId: env.project.id, inboxDir: 'Captures' });
    assert.equal(readProjectManifest(env.projectDir).data?.inboxDir, 'Captures');
    env.projects.updateProject({
      projectId: env.project.id,
      expectedVersion: updated3.version,
      inboxDir: null,
    });
    assert.equal(readProjectManifest(env.projectDir).data?.inboxDir, undefined);

    // Invalid paths must be rejected cleanly.
    for (const bad of ['../escape', 'foo/../../bar', '.tidehand', '.tidehand/memory', '.git/hooks', '/etc/passwd']) {
      assert.throws(
        () => env.projects.updateProject({ projectId: env.project.id, inboxDir: bad }),
        { code: 'INVALID_FIELD' },
        `Expected invalid inboxDir "${bad}" to be rejected`,
      );
    }

    // Corrupt/unsafe inboxDir written externally to project.json is dropped defensively on read.
    writeFileSync(
      join(env.projectDir, '.tidehand', 'project.json'),
      JSON.stringify({ schemaVersion: 1, name: 'Research Hub', inboxDir: '../outside' }, null, 2),
      'utf8',
    );
    assert.equal(readProjectManifest(env.projectDir).data?.inboxDir, undefined);
  } finally {
    env.cleanup();
  }
});

test('saveProjectUploadedFile defaults to root, respects configured inboxDir, collision-renames, and enforces ACL fences', () => {
  const env = setupEnv();
  try {
    const payloadA = Buffer.from('first version', 'utf8');
    const payloadB = Buffer.from('second version', 'utf8');
    const payloadC = Buffer.from('third version', 'utf8');

    // 1. No inboxDir -> writes directly to project root.
    const r1 = saveProjectUploadedFile(env.project, {
      bytes: payloadA,
      fileName: 'report.pdf',
      isOwner: true,
    });
    assert.equal(r1.relPath, 'report.pdf');
    assert.equal(r1.size, payloadA.byteLength);
    assert.equal(readFileSync(join(env.projectDir, 'report.pdf'), 'utf8'), 'first version');

    // 2. Collision-safe atomic rename: never overwrites existing user files.
    const r2 = saveProjectUploadedFile(env.project, {
      bytes: payloadB,
      fileName: 'report.pdf',
      isOwner: true,
    });
    const r3 = saveProjectUploadedFile(env.project, {
      bytes: payloadC,
      fileName: 'report.pdf',
      isOwner: true,
    });
    assert.equal(r2.relPath, 'report (1).pdf');
    assert.equal(r3.relPath, 'report (2).pdf');
    assert.equal(readFileSync(join(env.projectDir, 'report.pdf'), 'utf8'), 'first version');
    assert.equal(readFileSync(join(env.projectDir, 'report (1).pdf'), 'utf8'), 'second version');
    assert.equal(readFileSync(join(env.projectDir, 'report (2).pdf'), 'utf8'), 'third version');

    // 3. Configured inboxDir auto-creates missing folder and receives drops.
    writeProjectManifest(env.projectDir, {
      ...(readProjectManifest(env.projectDir).data ?? {}),
      inboxDir: '00-Inbox',
    });
    const rInbox = saveProjectUploadedFile(env.project, {
      bytes: Buffer.from('clipped note', 'utf8'),
      fileName: 'clip.md',
      isOwner: true,
    });
    assert.equal(rInbox.relPath, '00-Inbox/clip.md');
    assert.equal(existsSync(join(env.projectDir, '00-Inbox', 'clip.md')), true);

    // 4. Explicit targetRelDir="" overrides manifest.inboxDir back to root.
    const rRootOverride = saveProjectUploadedFile(env.project, {
      bytes: Buffer.from('root explicit', 'utf8'),
      fileName: 'root-note.md',
      targetRelDir: '',
      isOwner: true,
    });
    assert.equal(rRootOverride.relPath, 'root-note.md');

    // 5. Non-owner blocked from excludedSubdirs (FILE_NOT_FOUND) and immutableDirs (IMMUTABLE_SOURCE_DIR).
    assert.throws(
      () =>
        saveProjectUploadedFile(env.project, {
          bytes: Buffer.from('secret', 'utf8'),
          fileName: 'drop.txt',
          targetRelDir: 'Private/Taxes',
          isOwner: false,
          excludedSubdirs: ['Private'],
        }),
      { code: 'FILE_NOT_FOUND' },
    );

    assert.throws(
      () =>
        saveProjectUploadedFile(env.project, {
          bytes: Buffer.from('source pdf', 'utf8'),
          fileName: 'q3.pdf',
          targetRelDir: '04-Research',
          isOwner: false,
        }),
      { code: 'IMMUTABLE_SOURCE_DIR' },
    );

    // 6. Protected internal folders and traversal are always blocked.
    for (const badDir of ['.tidehand', '.git', '../outside']) {
      assert.throws(
        () =>
          saveProjectUploadedFile(env.project, {
            bytes: Buffer.from('x', 'utf8'),
            fileName: 'test.txt',
            targetRelDir: badDir,
            isOwner: true,
          }),
        { code: 'INVALID_FIELD' },
      );
    }
  } finally {
    env.cleanup();
  }
});

test('Remote gateway E2EE chunked direct-drop supports project owner, skips attachment dedup, triggers lead BOT, and enforces ACL', async () => {
  const env = setupEnv();
  try {
    const collaborator = env.aclStore.savePrincipal({
      displayName: 'Project Collaborator',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-lead': 'chat_isolated' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {} },
      projects: {
        defaultMode: 'none',
        grants: { [env.project.id]: 'collaborate' },
        scopes: { [env.project.id]: { excludedSubdirs: ['Private'] } },
      },
      capabilities: {
        attachmentUpload: true,
        artifactDownload: true,
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: false,
      },
    });

    const viewer = env.aclStore.savePrincipal({
      displayName: 'Project Viewer',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {} },
      projects: { defaultMode: 'none', grants: { [env.project.id]: 'view_only' } },
      capabilities: { attachmentUpload: true },
    });

    env.store.put('remote_devices', {
      id: 'dev-collab',
      deviceId: 'dev-collab',
      name: 'Collab Phone',
      principalId: collaborator.id,
      revoked: false,
      disabled: false,
    });
    env.store.put('remote_devices', {
      id: 'dev-viewer',
      deviceId: 'dev-viewer',
      name: 'Viewer Phone',
      principalId: viewer.id,
      revoked: false,
      disabled: false,
    });

    const sentBotCalls: Array<{ action: string; input: Data }> = [];
    const gateway = createRemoteGateway({
      store: env.store,
      aclStore: env.aclStore,
      eventBus: createRemoteEventBus(),
      hostVersion: '0.1.25',
      getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input = {}): Promise<HostResponse> => {
        if (action in env.projects.handlers) {
          try {
            const val = await env.projects.handlers[action]!(input);
            return { ok: true, value: val };
          } catch (err) {
            const code = (err as { code?: string })?.code ?? 'APPLICATION_ERROR';
            return { ok: false, error: { code } };
          }
        }
        if (action === 'conversations.send') {
          sentBotCalls.push({ action, input });
          return { ok: true, value: { sessionId: 'sess-lead-1', runId: 'run-1', messageId: 'msg-1' } };
        }
        return { ok: true, value: {} };
      },
    });

    const collabDev: RemoteDeviceContext = {
      deviceId: 'dev-collab',
      deviceName: 'Collab Phone',
      platform: 'ios',
      principalId: collaborator.id,
      capabilities: new Set(['projects-v1']),
    };
    const viewerDev: RemoteDeviceContext = {
      deviceId: 'dev-viewer',
      deviceName: 'Viewer Phone',
      platform: 'ios',
      principalId: viewer.id,
      capabilities: new Set(['projects-v1']),
    };

    const invokeViaGateway = async (dev: RemoteDeviceContext, action: string, input: Data) => {
      let result: Extract<RemoteMessage, { kind: 'rpc.result' }> | undefined;
      await gateway.handleMessage(dev, { kind: 'rpc.invoke', id: 'req-1', action, input }, (msg) => {
        if (msg.kind === 'rpc.result') result = msg;
      });
      return result!;
    };

    const fileBytes = Buffer.from('PDF binary content for project drop', 'utf8');
    const fileSha = createHash('sha256').update(fileBytes).digest('hex');

    // Viewer cannot initialize a project upload.
    const viewerInit = await invokeViaGateway(viewerDev, 'remote.transferInit', {
      direction: 'upload',
      owner: { kind: 'project', id: env.project.id },
      name: 'note.pdf',
      mimeType: 'application/pdf',
      bytes: fileBytes.byteLength,
      sha256: fileSha,
    });
    assert.equal(viewerInit.ok, false);
    assert.equal(viewerInit.error?.code, 'ACL_FORBIDDEN');

    // Collaborator uploads the same file twice: must NOT deduplicate via attachments table,
    // and second drop collision-renames to `deck (1).pdf`.
    for (let dropIdx = 0; dropIdx < 2; dropIdx++) {
      const init = await invokeViaGateway(collabDev, 'remote.transferInit', {
        direction: 'upload',
        owner: { kind: 'project', id: env.project.id },
        name: 'deck.pdf',
        mimeType: 'application/pdf',
        bytes: fileBytes.byteLength,
        sha256: fileSha,
      });
      assert.equal(init.ok, true);
      const initVal = init.value as { transferId: string; totalChunks: number; instantAttachment?: unknown };
      assert.equal(initVal.instantAttachment, undefined);
      assert.equal(initVal.totalChunks, 1);

      let ackOk = false;
      await gateway.handleMessage(
        collabDev,
        {
          kind: 'bulk.chunk',
          transferId: initVal.transferId,
          index: 0,
          total: 1,
          dataB64: fileBytes.toString('base64'),
          sha256: fileSha,
        },
        (msg) => {
          if (msg.kind === 'bulk.ack') ackOk = msg.ok;
        },
      );
      assert.equal(ackOk, true);

      const commit = await invokeViaGateway(collabDev, 'projects.files.commitUpload', {
        projectId: env.project.id,
        transferId: initVal.transferId,
        fileName: 'deck.pdf',
        autoTriggerLeadBot: dropIdx === 0,
        note: dropIdx === 0 ? 'Focus on guidance slides' : undefined,
      });
      assert.equal(commit.ok, true);
      const commitVal = commit.value as { relPath: string; size: number; sha256: string; sessionId?: string };
      assert.equal(commitVal.relPath, dropIdx === 0 ? 'deck.pdf' : 'deck (1).pdf');
      assert.equal(commitVal.size, fileBytes.byteLength);
      assert.equal(commitVal.sha256, fileSha);
      if (dropIdx === 0) {
        assert.equal(commitVal.sessionId, 'sess-lead-1');
      } else {
        assert.equal(commitVal.sessionId, undefined);
      }
    }

    // Lead BOT trigger forwarded authoritative non-owner origin + file contextRef.
    assert.equal(sentBotCalls.length, 1);
    assert.equal(sentBotCalls[0]!.input.botId, 'bot-lead');
    assert.equal((sentBotCalls[0]!.input.origin as { principalId?: string })?.principalId, collaborator.id);
    assert.notEqual((sentBotCalls[0]!.input.origin as { principalId?: string })?.principalId, OWNER_PRINCIPAL_ID);
  } finally {
    env.cleanup();
  }
});
