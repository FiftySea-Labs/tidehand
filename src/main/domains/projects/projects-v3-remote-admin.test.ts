import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRemoteActionContract } from '@tidehand/remote-protocol';
import { createRemoteAclStore } from '../../remote/acl';
import { RPC_ACL_POLICIES } from '../../remote/acl/rpc-policies';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import { projectRemoteResult } from '../../remote/projector';
import { DESKTOP_REMOTE_CAPABILITIES } from '../../remote-client/capabilities';
import { openWorkspace } from '../../storage/sqlite';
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

test('projects.hostDirs.list/create enforce nested sensitive-dir & symlink blocking and survive projectRemoteResult projection', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-proj-v3-dirs-'));
  const fakeHome = join(base, 'home');
  const outsideDir = join(base, 'outside');
  const dataRoot = join(fakeHome, '.tidehand-data');
  const docsDir = join(fakeHome, 'Documents');
  const gitRepoDir = join(docsDir, 'alpha-repo');
  const sshNested = join(fakeHome, '.ssh', 'config.d');
  const configGh = join(fakeHome, '.config', 'gh');
  const claudeDir = join(fakeHome, '.claude');

  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(join(gitRepoDir, '.git'), { recursive: true });
  mkdirSync(sshNested, { recursive: true });
  mkdirSync(configGh, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  symlinkSync(sshNested, join(docsDir, 'link-to-ssh'));
  symlinkSync(outsideDir, join(docsDir, 'link-outside'));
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

    // 1. Default list starts at fakeHome, hides sensitive dirs, and survives projectRemoteResult verbatim (P0-1).
    const rawRoot = domain.handlers['projects.hostDirs.list']!({});
    const projectedRoot = projectRemoteResult('projects.hostDirs.list', rawRoot) as {
      currentPath: string;
      canBindCurrent: boolean;
      roots: Array<{ name: string; path: string }>;
      entries: Array<{ name: string; path: string; canBind: boolean }>;
    };
    assert.equal(projectedRoot.canBindCurrent, false);
    assert.equal(projectedRoot.currentPath.includes('<host>'), false);
    const docsEntry = projectedRoot.entries.find((e) => e.name === 'Documents');
    assert.ok(docsEntry?.path.endsWith('/Documents'));
    assert.equal(
      projectedRoot.entries.some((e) => e.name === '.ssh' || e.name === '.claude' || e.name === '.tidehand-data'),
      false,
    );

    // 2. Round-tripping projected Documents path succeeds and hides symlinks pointing to ~/.ssh or outsideDir.
    const rawDocs = domain.handlers['projects.hostDirs.list']!({ path: docsEntry!.path });
    const projectedDocs = projectRemoteResult('projects.hostDirs.list', rawDocs) as {
      entries: Array<{ name: string; path: string; hasGit: boolean; canBind: boolean }>;
    };
    assert.deepEqual(
      projectedDocs.entries.map((e) => e.name),
      ['alpha-repo'],
    );
    assert.equal(projectedDocs.entries[0]?.hasGit, true);
    assert.equal(projectedDocs.entries[0]?.canBind, true);

    // 3. P0-2 regression: blocks nested sensitive subdirectories, .claude, outside dirs, and symlinks.
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: outsideDir }), /FORBIDDEN/);
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: sshNested }), /FORBIDDEN/);
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: configGh }), /FORBIDDEN/);
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: claudeDir }), /FORBIDDEN/);
    assert.throws(() => domain.handlers['projects.hostDirs.list']!({ path: dataRoot }), /FORBIDDEN/);
    assert.throws(
      () => domain.handlers['projects.hostDirs.list']!({ path: join(docsDir, 'link-to-ssh') }),
      /FORBIDDEN/,
    );
    assert.throws(
      () => domain.handlers['projects.hostDirs.list']!({ path: join(docsDir, 'link-outside') }),
      /FORBIDDEN/,
    );
    assert.throws(
      () => domain.handlers['projects.hostDirs.create']!({ parentPath: sshNested, name: 'evil' }),
      /FORBIDDEN/,
    );

    // 4. Create subfolder survives projectRemoteResult and can be immediately passed to projects.create.
    const rawCreatedDir = domain.handlers['projects.hostDirs.create']!({
      parentPath: docsEntry!.path,
      name: 'Research-2026',
    });
    const projectedCreated = projectRemoteResult('projects.hostDirs.create', rawCreatedDir) as {
      entry: { name: string; path: string; canBind: boolean };
    };
    assert.equal(projectedCreated.entry.name, 'Research-2026');
    assert.equal(projectedCreated.entry.canBind, true);
    assert.equal(projectedCreated.entry.path.includes('<host>'), false);

    const createdProj = domain.handlers['projects.create']!({
      name: 'Research 2026',
      rootPath: projectedCreated.entry.path,
      leadBotId: 'bot-lead',
    }) as { project: { id: string } };
    assert.ok(createdProj.project.id);

    // 5. Rejects traversal/hidden folder names and non-owner / automated origins.
    assert.throws(
      () => domain.handlers['projects.hostDirs.create']!({ parentPath: docsDir, name: '../escape' }),
      /INVALID_FIELD/,
    );
    assert.throws(
      () => domain.handlers['projects.hostDirs.create']!({ parentPath: docsDir, name: '.secret' }),
      /INVALID_FIELD/,
    );
    assert.throws(
      () => domain.handlers['projects.hostDirs.list']!({ origin: { principalId: 'guest-1' } }),
      /FORBIDDEN/,
    );
    assert.throws(
      () =>
        domain.handlers['projects.hostDirs.create']!({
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

test('projects.sharing.list/update enforce rank upgrades (view_only -> collaborate), remote expectedVersion, and onAclChanged', async () => {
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
    store.put('bots', { id: 'bot-shared', name: 'Shared', role: 'Shared', version: 1, createdAt: 1, updatedAt: 1 });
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
    domain.handlers['projects.linkEntity']!({
      projectId: createdProj.project.id,
      kind: 'bot',
      entityId: 'bot-shared',
    });

    const guest = aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'family',
      bots: { grants: { 'bot-shared': 'chat_shared', 'bot-other': 'read_only' } },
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

    // 1. Remote sharing update without expectedVersion is rejected (P2-3).
    assert.throws(
      () =>
        domain.handlers['projects.sharing.update']!({
          projectId: createdProj.project.id,
          principalId: guest.id,
          mode: 'view_only',
          origin: { kind: 'remote', principalId: 'owner' },
        }),
      /INVALID_FIELD/,
    );

    // 2. Grant view_only + syncBaseExecutors -> bot-lead gets read_only, bot-shared stays chat_shared.
    const step1 = domain.handlers['projects.sharing.update']!({
      projectId: createdProj.project.id,
      principalId: guest.id,
      expectedVersion: guest.version,
      mode: 'view_only',
      syncBaseExecutors: true,
      origin: { kind: 'remote', principalId: 'owner' },
    }) as { member: { version: number; mode: string; missingBoundExecutorsCount: number } };
    assert.equal(step1.member.mode, 'view_only');
    assert.equal(step1.member.missingBoundExecutorsCount, 0);
    assert.equal(aclStore.listPrincipals().find((p) => p.id === guest.id)?.bots.grants['bot-lead'], 'read_only');

    // 3. P1-1 regression: upgrade view_only -> collaborate must upgrade bot-lead read_only -> chat_isolated
    //    without downgrading bot-shared (chat_shared) or touching bot-other.
    const step2 = domain.handlers['projects.sharing.update']!({
      projectId: createdProj.project.id,
      principalId: guest.id,
      expectedVersion: step1.member.version,
      mode: 'collaborate',
      conversationMode: 'shared',
      excludedSubdirs: ['99-Private/', '../escape', '.tidehand'],
      syncBaseExecutors: true,
      origin: { kind: 'remote', principalId: 'owner' },
    }) as {
      member: {
        mode: string;
        conversationMode: string;
        excludedSubdirs: string[];
        missingBoundExecutorsCount: number;
        version: number;
      };
    };
    assert.equal(step2.member.mode, 'collaborate');
    assert.equal(step2.member.conversationMode, 'shared');
    assert.deepEqual(step2.member.excludedSubdirs, ['99-Private']);
    assert.equal(step2.member.missingBoundExecutorsCount, 0);
    assert.deepEqual(notifiedPrincipals, [guest.id, guest.id]);

    const persisted = aclStore.listPrincipals().find((p) => p.id === guest.id)!;
    assert.equal(persisted.bots.grants['bot-lead'], 'chat_isolated');
    assert.equal(persisted.bots.grants['bot-shared'], 'chat_shared');
    assert.equal(persisted.bots.grants['bot-other'], 'read_only');

    // 4. Rejects modifying owner or granting 'manage' to non-owner.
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
          expectedVersion: step2.member.version,
          mode: 'manage',
        }),
      /INVALID_FIELD/,
    );
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
