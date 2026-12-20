import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRemoteActionContract } from '@tidehand/remote-protocol';
import { openWorkspace } from '../../storage/sqlite';
import { createRemoteAclStore } from '../../remote/acl';
import { RPC_ACL_POLICIES } from '../../remote/acl/rpc-policies';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import { DESKTOP_REMOTE_CAPABILITIES } from '../../remote-client/capabilities';
import { createProjectsDomain } from './index';

test('projects-v3 protocol contracts, gateway/client capability lists, and owner-only ACL policies are registered', () => {
  const actions = [
    'projects.hostDirs.list',
    'projects.hostDirs.create',
    'projects.sharing.list',
    'projects.sharing.update',
  ] as const;

  assert.equal(BASE_REMOTE_GATEWAY_CAPABILITIES.includes('projects-v3'), true);
  assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('projects-v3'), true);

  for (const action of actions) {
    assert.equal(resolveRemoteActionContract(action, new Set(['projects-v2'])), undefined);
    assert.ok(resolveRemoteActionContract(action, new Set(['projects-v3'])));
    assert.equal(RPC_ACL_POLICIES[action]?.kind, 'owner_only');
  }
});

test('projects.hostDirs.list and create enforce home containment, sensitive-dir hiding, bind checks, and owner origin', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-proj-v3-dirs-'));
  const fakeHome = join(base, 'home');
  const outsideDir = join(base, 'outside');
  const dataRoot = join(fakeHome, '.tidehand-data');
  const docsDir = join(fakeHome, 'Documents');
  const gitRepoDir = join(docsDir, 'alpha-repo');
  const sshDir = join(fakeHome, '.ssh');

  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(join(gitRepoDir, '.git'), { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(join(docsDir, 'ignored-file.txt'), 'not a dir', 'utf8');

  const store = openWorkspace(dataRoot);
  const aclStore = createRemoteAclStore(store);
  try {
    store.put('bots', { id: 'bot-lead', name: 'Lead', role: 'Lead', version: 1, createdAt: 1, updatedAt: 1 });
    const domain = createProjectsDomain(store, {
      dataRoot,
      aclStore,
      homeDirOverride: fakeHome,
    });

    // 1. Default list starts at fakeHome, hides .ssh & dataRoot, and marks home non-bindable.
    const rootRes = domain.handlers['projects.hostDirs.list']!({}) as {
      currentPath: string;
      canBindCurrent: boolean;
      entries: Array<{ name: string; path: string; canBind: boolean }>;
    };
    assert.equal(rootRes.canBindCurrent, false);
    const names = rootRes.entries.map((e) => e.name);
    assert.ok(names.includes('Documents'));
    assert.equal(names.includes('.ssh'), false);
    assert.equal(names.includes('.tidehand-data'), false);

    // 2. Listing Documents detects .git and ignores plain files.
    const docsRes = domain.handlers['projects.hostDirs.list']!({ path: docsDir }) as {
      entries: Array<{ name: string; path: string; hasGit: boolean; canBind: boolean; alreadyBoundProjectId?: string }>;
    };
    assert.equal(docsRes.entries.length, 1);
    assert.equal(docsRes.entries[0]?.name, 'alpha-repo');
    assert.equal(docsRes.entries[0]?.hasGit, true);
    assert.equal(docsRes.entries[0]?.canBind, true);

    // 3. Rejects browsing outside home or into sensitive .ssh / dataRoot.
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: outsideDir }), /FORBIDDEN/);
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: sshDir }), /FORBIDDEN/);
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: dataRoot }), /FORBIDDEN/);

    // 4. Creates a new subfolder safely and rejects traversal/hidden names.
    const createdDir = domain.handlers['projects.hostDirs.create']!({
      parentPath: docsDir,
      name: 'Research-2026',
    }) as { entry: { name: string; path: string; canBind: boolean } };
    assert.equal(createdDir.entry.name, 'Research-2026');
    assert.equal(createdDir.entry.canBind, true);

    assert.throws(
      () => domain.handlers['projects.hostDirs.create']!({ parentPath: docsDir, name: '../escape' }),
      /INVALID_FIELD/,
    );
    assert.throws(
      () => domain.handlers['projects.hostDirs.create']!({ parentPath: docsDir, name: '.secret' }),
      /INVALID_FIELD/,
    );

    // 5. Once bound to a project, alreadyBoundProjectId is flagged and canBind becomes false.
    const createdProj = domain.handlers['projects.create']!({
      name: 'Alpha',
      rootPath: gitRepoDir,
      leadBotId: 'bot-lead',
    }) as { project: { id: string } };
    const docsAfter = domain.handlers['projects.hostDirs.list']!({ path: docsDir }) as {
      entries: Array<{ name: string; alreadyBoundProjectId?: string; canBind: boolean }>;
    };
    const alphaEntry = docsAfter.entries.find((e) => e.name === 'alpha-repo');
    assert.equal(alphaEntry?.alreadyBoundProjectId, createdProj.project.id);
    assert.equal(alphaEntry?.canBind, false);

    // 6. Non-owner and automated schedule origins are blocked.
    assert.throws(
      () => domain.handlers['projects.hostDirs.list']!({ origin: { principalId: 'guest-1' } }),
      /FORBIDDEN/,
    );
    assert.throws(
      () => domain.handlers['projects.hostDirs.create']!({
        parentPath: docsDir,
        name: 'AutoDir',
        origin: { principalId: 'owner', source: 'schedule' },
      }),
      /ORIGIN_NOT_ALLOWED/,
    );
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('projects.sharing.list and update enforce scoped least-privilege updates, syncBaseExecutors, and emit onAclChanged', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-proj-v3-sharing-'));
  const dataRoot = join(base, 'data');
  const projDir = join(base, 'vault');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const store = openWorkspace(dataRoot);
  const aclStore = createRemoteAclStore(store);
  const notifiedPrincipals: string[] = [];

  try {
    store.put('bots', { id: 'bot-lead', name: 'Lead', role: 'Lead', version: 1, createdAt: 1, updatedAt: 1 });
    store.put('bots', { id: 'bot-other', name: 'Other', role: 'Other', version: 1, createdAt: 1, updatedAt: 1 });

    const domain = createProjectsDomain(store, {
      dataRoot,
      aclStore,
      onAclChanged: (pid) => notifiedPrincipals.push(pid),
    });

    const createdProj = domain.handlers['projects.create']!({
      name: 'Shared Vault',
      rootPath: projDir,
      leadBotId: 'bot-lead',
    }) as { project: { id: string } };

    const guest = aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'family',
      bots: { grants: { 'bot-other': 'read_only' } },
      groups: { grants: {} },
      flows: { grants: {}, canToggleSchedules: false },
      projects: { grants: {} },
      capabilities: {
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: false,
        attachmentUpload: true,
        memoryAccess: 'none',
      },
    });

    // 1. List sharing excludes owner and reports Alice as mode=none.
    const initial = domain.handlers['projects.sharing.list']!({ projectId: createdProj.project.id }) as {
      members: Array<{
        principalId: string;
        displayName: string;
        version: number;
        mode: string;
        conversationMode: string;
        excludedSubdirs: string[];
      }>;
    };
    assert.equal(initial.members.length, 1);
    assert.equal(initial.members[0]?.principalId, guest.id);
    assert.equal(initial.members[0]?.mode, 'none');

    // 2. Grant collaborate + shared conversation + excludedSubdirs + syncBaseExecutors.
    const updated = domain.handlers['projects.sharing.update']!({
      projectId: createdProj.project.id,
      principalId: guest.id,
      expectedVersion: guest.version,
      mode: 'collaborate',
      conversationMode: 'shared',
      excludedSubdirs: ['99-Private/', '../escape', '.tidehand'],
      syncBaseExecutors: true,
    }) as {
      member: {
        mode: string;
        conversationMode: string;
        excludedSubdirs: string[];
        missingBoundExecutorsCount: number;
        version: number;
      };
    };
    assert.equal(updated.member.mode, 'collaborate');
    assert.equal(updated.member.conversationMode, 'shared');
    assert.deepEqual(updated.member.excludedSubdirs, ['99-Private']);
    assert.equal(updated.member.missingBoundExecutorsCount, 0);
    assert.deepEqual(notifiedPrincipals, [guest.id]);

    // Verify unrelated bot-other grant & host capabilities were NOT clobbered, while bot-lead was synced.
    const persisted = aclStore.listPrincipals().find((p) => p.id === guest.id)!;
    assert.equal(persisted.bots.grants['bot-lead'], 'chat_isolated');
    assert.equal(persisted.bots.grants['bot-other'], 'read_only');
    assert.equal(persisted.capabilities.workspaceBrowseAndDiff, true);

    // 3. Rejects modifying owner or granting 'manage' to non-owner.
    assert.throws(
      () =>
        domain.handlers['projects.sharing.update']!({
          projectId: createdProj.project.id,
          principalId: 'owner',
          mode: 'view_only',
        }),
      /FORBIDDEN/,
    );
    assert.throws(
      () =>
        domain.handlers['projects.sharing.update']!({
          projectId: createdProj.project.id,
          principalId: guest.id,
          expectedVersion: updated.member.version,
          mode: 'manage',
        }),
      /INVALID_FIELD/,
    );
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
