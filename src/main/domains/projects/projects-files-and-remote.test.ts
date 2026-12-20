import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRemoteActionContract } from '@tidehand/remote-protocol';
import type { Data, Execution, HostResponse, PreparedRun, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createSystemSegments } from '../../context/segments';
import { doesPathContainExcludedSubdir, isPathInExcludedSubdir } from '../../policy/project-scope';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import {
  canAccessGroupSession,
  canAccessSession,
  canWriteSession,
  createRemoteAclEnforcer,
  createRemoteAclStore,
  getProjectConversationMode,
  getProjectExcludedSubdirs,
  OWNER_PRINCIPAL_ID,
  principalSecurityDigest,
  projectEffectiveAcl,
} from '../../remote/acl';
import { createRemoteGateway, type RemoteDeviceContext } from '../../remote/gateway';
import { projectRemoteResult } from '../../remote/projector';
import { openWorkspace } from '../../storage/sqlite';
import { resolveAuthorizedFileForExport } from '../attach-file-tool';
import { createComposerMentions } from '../composer-mentions';
import { createGlobalSearch } from '../global-search';
import { resolveSafeOfficeWriteTarget } from '../office-docs-path';
import { executeOfficeDocsTool } from '../office-docs-tools';
import { buildMacosSeatbeltProfile } from '../process-sandbox';
import { createWorkspaceFiles } from '../workspace-files';
import { executeReadFile } from '../workspace/read-ops';
import { executeListFiles, executeSearchFiles } from '../workspace/search-ops';
import { executeWorkspaceWrite } from '../workspace/write-ops';
import { parseDelimitedPreview } from './files';
import { createProjectsDomain, writeProjectAutomations, writeProjectMemoryFile } from './index';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('projects.files listDir folds companion notes, parses frontmatter/CSV, and supports Owner remote editing with sha256 conflict check', async () => {
  const dataDir = createTempDir('tidehand-prj-pr2-data-');
  const folderDir = createTempDir('tidehand-prj-pr2-folder-');
  try {
    mkdirSync(join(folderDir, '02-Targets', 'NVDA'), { recursive: true });
    mkdirSync(join(folderDir, '04-Research'), { recursive: true });
    mkdirSync(join(folderDir, '05-Journal'), { recursive: true });

    writeFileSync(
      join(folderDir, '02-Targets', 'NVDA', 'thesis.md'),
      '---\ntitle: NVDA Core Thesis\nrating: Overweight\n---\n\n# NVDA\n\nInitial thesis.',
      'utf8',
    );
    writeFileSync(join(folderDir, '04-Research', 'NVDA-Q3.pdf'), '%PDF-1.4\nfake-pdf', 'utf8');
    writeFileSync(
      join(folderDir, '04-Research', 'NVDA-Q3.notes.md'),
      '# Companion Notes\n\n[p.14] Gross margin 73.5%',
      'utf8',
    );
    writeFileSync(
      join(folderDir, '05-Journal', 'trades.csv'),
      'Date,Ticker,Side,Qty\n2026-12-19,NVDA,BUY,100\n',
      'utf8',
    );

    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Lead BOT', archived: false });
    const projects = createProjectsDomain(store, { dataRoot: dataDir });

    const created = (await projects.handlers['projects.create']({
      name: 'Investing',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
      immutableDirs: ['04-Research'],
    })) as { project: { id: string } };
    const projectId = created.project.id;

    // 1. Pin thesis.md and verify root listDir returns pinnedEntries
    const pinRes = (await projects.handlers['projects.files.togglePin']({
      projectId,
      relPath: '02-Targets/NVDA/thesis.md',
    })) as { pinned: boolean; pinnedFiles: string[] };
    assert.equal(pinRes.pinned, true);
    assert.deepEqual(pinRes.pinnedFiles, ['02-Targets/NVDA/thesis.md']);

    const rootList = (await projects.handlers['projects.files.listDir']({
      projectId,
      relDir: '',
    })) as { entries: Array<{ name: string; aiReadOnly: boolean }>; pinnedEntries: Array<{ relPath: string }> };
    assert.equal(rootList.pinnedEntries.length, 1);
    assert.equal(rootList.pinnedEntries[0]?.relPath, '02-Targets/NVDA/thesis.md');
    const researchDir = rootList.entries.find((e) => e.name === '04-Research');
    assert.equal(researchDir?.aiReadOnly, true);

    // 2. listDir on 04-Research folds NVDA-Q3.notes.md onto NVDA-Q3.pdf
    const researchList = (await projects.handlers['projects.files.listDir']({
      projectId,
      relDir: '04-Research',
    })) as { entries: Array<{ name: string; hasCompanionNotes?: boolean; companionNotesRelPath?: string }> };
    assert.equal(researchList.entries.length, 1);
    assert.equal(researchList.entries[0]?.name, 'NVDA-Q3.pdf');
    assert.equal(researchList.entries[0]?.hasCompanionNotes, true);
    assert.equal(researchList.entries[0]?.companionNotesRelPath, '04-Research/NVDA-Q3.notes.md');

    // 3. Read MD frontmatter and CSV preview
    const mdRead = (await projects.handlers['projects.files.read']({
      projectId,
      relPath: '02-Targets/NVDA/thesis.md',
      origin: { principalId: OWNER_PRINCIPAL_ID, source: 'remote', deviceId: 'dev-iphone' },
    })) as { sha256: string; frontmatter?: Record<string, unknown>; capability: { editable: boolean } };
    assert.equal(mdRead.frontmatter?.rating, 'Overweight');
    assert.equal(mdRead.capability.editable, true);

    const csvRead = (await projects.handlers['projects.files.read']({
      projectId,
      relPath: '05-Journal/trades.csv',
    })) as { csvPreview?: { headers: string[]; rows: string[][] }; sha256: string };
    assert.deepEqual(csvRead.csvPreview?.headers, ['Date', 'Ticker', 'Side', 'Qty']);
    assert.equal(csvRead.csvPreview?.rows.length, 1);

    // 4. Owner remote light-editing succeeds with matching sha256 and rejects stale sha256
    const writeRes = (await projects.handlers['projects.files.write']({
      projectId,
      relPath: '02-Targets/NVDA/thesis.md',
      content: '---\ntitle: NVDA Core Thesis\nrating: Strong Buy\n---\n\nUpdated remotely.',
      expectedSha256: mdRead.sha256,
      origin: { principalId: OWNER_PRINCIPAL_ID, source: 'remote', deviceId: 'dev-iphone' },
    })) as { sha256: string };
    assert.notEqual(writeRes.sha256, mdRead.sha256);
    assert.match(readFileSync(join(folderDir, '02-Targets', 'NVDA', 'thesis.md'), 'utf8'), /Updated remotely/);

    await assert.rejects(
      async () =>
        projects.handlers['projects.files.write']({
          projectId,
          relPath: '02-Targets/NVDA/thesis.md',
          content: 'stale overwrite attempt',
          expectedSha256: mdRead.sha256,
          origin: { principalId: OWNER_PRINCIPAL_ID, source: 'remote', deviceId: 'dev-iphone' },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'FILE_CONFLICT',
    );

    // 5. Create entry (thesis + csv + folder), rename, and trash
    const createdEntry = (await projects.handlers['projects.files.createEntry']({
      projectId,
      parentRelDir: '02-Targets',
      name: 'TSM',
      kind: 'thesis',
    })) as { relPath: string };
    assert.equal(createdEntry.relPath, '02-Targets/TSM.md');
    const renamed = (await projects.handlers['projects.files.rename']({
      projectId,
      relPath: '02-Targets/TSM.md',
      newName: 'TSMC.md',
    })) as { newRelPath: string };
    assert.equal(renamed.newRelPath, '02-Targets/TSMC.md');
    const trashed = (await projects.handlers['projects.files.trash']({
      projectId,
      relPath: '02-Targets/TSMC.md',
    })) as { trashed: boolean };
    assert.equal(trashed.trashed, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('projects.schedules.list aggregates bound BOT/Flow schedules and watchers with failure-first sorting and 7-dot health history', async () => {
  const dataDir = createTempDir('tidehand-prj-sched-data-');
  const folderDir = createTempDir('tidehand-prj-sched-folder-');
  try {
    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Invest Lead', archived: false });
    store.put(STORE_TABLES.flows, { id: 'flow-earnings', name: 'Earnings Flow', archived: false });
    const projects = createProjectsDomain(store, { dataRoot: dataDir, now: () => 1_766_100_000_000 });

    const created = (await projects.handlers['projects.create']({
      name: 'Investing',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
      flowIds: ['flow-earnings'],
    })) as { project: { id: string } };

    store.put(STORE_TABLES.schedules, {
      id: 'sched-morning',
      name: 'Pre-market Brief',
      mode: 'bot',
      targetId: 'bot-lead',
      enabled: true,
      frequency: 'weekdays',
      hour: 8,
      minute: 15,
      nextAt: 1_766_110_000_000,
    });
    store.put(STORE_TABLES.schedules, {
      id: 'sched-earnings',
      name: 'Earnings Watcher',
      mode: 'flow',
      targetId: 'flow-earnings',
      enabled: true,
      frequency: 'daily',
      hour: 21,
      minute: 0,
      nextAt: 1_766_120_000_000,
    });
    store.put(STORE_TABLES.runs, {
      id: 'run-fail',
      status: 'failed',
      error: 'RATE_LIMIT',
      request: { executor: { kind: 'flow', id: 'flow-earnings' } },
    } as unknown as Run);
    store.put(STORE_TABLES.schedule_occurrences, {
      id: 'occ-1',
      scheduleId: 'sched-earnings',
      status: 'claimed',
      actualStartedAt: 1_766_099_000_000,
      runId: 'run-fail',
      nominalLocal: '2026-12-19T21:00',
    });
    store.put(STORE_TABLES.schedule_occurrences, {
      id: 'occ-2',
      scheduleId: 'sched-morning',
      status: 'skipped',
      actualStartedAt: 1_766_098_000_000,
      reason: 'No material delta',
      nominalLocal: '2026-12-19T08:15',
    });
    store.put(STORE_TABLES.workspace_watchers, {
      id: 'watch-pdf',
      botId: 'bot-lead',
      name: 'Auto-ingest Research PDF',
      kind: 'file_added',
      relativePath: '04-Research',
      glob: '**/*.pdf',
      enabled: true,
    });

    const summary = (await projects.handlers['projects.schedules.list']({
      projectId: created.project.id,
    })) as {
      enabledCount: number;
      failedCount: number;
      items: Array<{ id: string; hasFailure: boolean; recentDots: string[] }>;
    };

    assert.equal(summary.enabledCount, 3);
    assert.equal(summary.failedCount, 1);
    assert.equal(summary.items.length, 3);
    // Failure-first ordering puts Earnings Watcher at index 0.
    assert.equal(summary.items[0]?.id, 'sched-earnings');
    assert.equal(summary.items[0]?.hasFailure, true);
    assert.equal(summary.items[0]?.recentDots.length, 7);
    assert.equal(summary.items[0]?.recentDots[6], 'fail');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('Project ACL enforces default-deny, confused-deputy single-BOT guard, digest sensitivity, and remote host-path concealment', async () => {
  const dataDir = createTempDir('tidehand-prj-acl-data-');
  const folderDir = createTempDir('tidehand-prj-acl-folder-');
  try {
    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-shared', name: 'Shared Analyst', archived: false });
    const projects = createProjectsDomain(store, { dataRoot: dataDir });
    const created = (await projects.handlers['projects.create']({
      name: 'Private Portfolio',
      rootPath: folderDir,
      leadBotId: 'bot-shared',
    })) as { project: { id: string; rootPath: string } };
    const projectId = created.project.id;

    // 1. Remote action contracts expose projects-v1
    assert.equal(resolveRemoteActionContract('projects.list', new Set(['projects-v1']))?.kind, 'read');
    assert.equal(resolveRemoteActionContract('projects.files.write', new Set(['projects-v1']))?.kind, 'write');
    assert.equal(resolveRemoteActionContract('projects.list', new Set()), undefined);

    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    // 2. Family member has chat access to bot-shared, but NO grant on the project!
    const memberNoProject = aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { grants: { 'bot-shared': 'chat_isolated' } },
    });
    const digestBefore = principalSecurityDigest(memberNoProject);

    // Confused-deputy guard: talking to bot-shared as non-owner MUST NOT inherit project rootPath!
    const memberRun = {
      id: 'run-member-1',
      status: 'running',
      request: {
        executor: { kind: 'bot', id: 'bot-shared' },
        origin: { source: 'remote', principalId: memberNoProject.id },
      },
    } as unknown as Run;
    const wsMemberNoGrant = resolveExecutorWorkspace(store, memberRun, memberNoProject, dataDir);
    assert.equal(wsMemberNoGrant.workspacePath, undefined);
    assert.equal(wsMemberNoGrant.projectId, undefined);

    // Owner project-scoped run DOES inherit project rootPath
    const ownerRun = {
      id: 'run-owner-1',
      status: 'running',
      request: {
        executor: { kind: 'bot', id: 'bot-shared' },
        origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID, projectId },
      },
    } as unknown as Run;
    const wsOwner = resolveExecutorWorkspace(store, ownerRun, aclStore.resolvePolicy(OWNER_PRINCIPAL_ID), dataDir);
    assert.equal(wsOwner.workspacePath, created.project.rootPath);
    assert.equal(wsOwner.projectId, projectId);

    // ACL RPC checks: no project grant -> PROJECT_NOT_FOUND
    assert.equal(enforcer.authorizeRpc(memberNoProject, 'projects.get', { projectId }).allowed, false);
    assert.equal(
      enforcer.authorizeRpc(memberNoProject, 'projects.files.read', { projectId, relPath: 'a.md' }).allowed,
      false,
    );
    assert.equal(enforcer.authorizeRpc(memberNoProject, 'projects.create', { name: 'X' }).allowed, false);

    // 3. Grant view_only -> can read, cannot write; digest changes!
    const memberViewer = aclStore.savePrincipal({
      id: memberNoProject.id,
      displayName: 'Family Member',
      preset: 'family',
      bots: { grants: { 'bot-shared': 'chat_isolated' } },
      projects: { grants: { [projectId]: 'view_only' } },
    });
    assert.notEqual(principalSecurityDigest(memberViewer), digestBefore);
    assert.equal(projectEffectiveAcl(memberViewer, store).projectModes?.[projectId], 'view_only');
    assert.equal(enforcer.authorizeRpc(memberViewer, 'projects.get', { projectId }).allowed, true);
    assert.equal(
      enforcer.authorizeRpc(memberViewer, 'projects.files.read', { projectId, relPath: 'a.md' }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(memberViewer, 'projects.files.write', { projectId, relPath: 'a.md', content: 'hi' })
        .allowed,
      false,
    );

    // 4. Grant collaborate -> can write files, still blocked from owner-only project admin
    const memberCollab = aclStore.savePrincipal({
      id: memberNoProject.id,
      displayName: 'Family Member',
      preset: 'family',
      bots: { grants: { 'bot-shared': 'chat_isolated' } },
      projects: { grants: { [projectId]: 'collaborate' } },
    });
    assert.equal(
      enforcer.authorizeRpc(memberCollab, 'projects.files.write', { projectId, relPath: 'a.md', content: 'hi' })
        .allowed,
      true,
    );
    assert.equal(enforcer.authorizeRpc(memberCollab, 'projects.automations.approve', { projectId }).allowed, false);

    // 5. Remote projector conceals rootPath & extraReadPaths
    const listVal = await projects.handlers['projects.list']({});
    const projected = projectRemoteResult('projects.list', listVal) as { projects: Array<Data> };
    assert.equal(projected.projects.length, 1);
    assert.equal(projected.projects[0]?.rootPath, undefined);
    assert.equal(projected.projects[0]?.hasRootFolder, true);
    assert.ok(typeof projected.projects[0]?.folderLabel === 'string' && projected.projects[0].folderLabel.length > 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('CR P0-2: blocks case-insensitive .TIDEHAND/.GIT, symlink & dangling-symlink bypass, ancestor immutableDir rename/trash, oversized createEntry, missing remote sha256, non-owner togglePin, and instructionsFile traversal', async () => {
  const dataDir = createTempDir('tidehand-prj-p02-data-');
  const folderDir = createTempDir('tidehand-prj-p02-folder-');
  const outsideSecretPath = join(dataDir, 'secret-outside.txt');
  writeFileSync(outsideSecretPath, 'TOP_SECRET_CREDENTIAL_XYZ', 'utf8');
  try {
    mkdirSync(join(folderDir, '.git'), { recursive: true });
    writeFileSync(join(folderDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8');
    mkdirSync(join(folderDir, '04-Research', 'sec'), { recursive: true });
    writeFileSync(join(folderDir, '04-Research', 'sec', '10k.md'), '# Original 10-K\n', 'utf8');
    writeFileSync(join(folderDir, 'note.md'), '# Normal note\n', 'utf8');

    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Lead BOT', archived: false });
    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });

    const created = (await projects.handlers['projects.create']({
      name: 'Hardened Project',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
      immutableDirs: ['04-Research/sec'],
    })) as { project: { id: string } };
    const projectId = created.project.id;

    const collab = aclStore.savePrincipal({
      displayName: 'Collaborator',
      preset: 'family',
      projects: { grants: { [projectId]: 'collaborate' } },
    });
    const collabOrigin = { principalId: collab.id, source: 'remote', deviceId: 'dev-collab' };

    // 1. Case-insensitive `.TIDEHAND` / `.GIT` / `.env` writes & reads blocked
    for (const badPath of ['.TIDEHAND/project.json', '.TIDEHAND/memory/MEMORY.md', '.GIT/config', '.env']) {
      await assert.rejects(
        async () =>
          projects.handlers['projects.files.write']({
            projectId,
            relPath: badPath,
            content: 'pwned',
            expectedSha256: 'abc',
            origin: collabOrigin,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'SENSITIVE_PATH_BLOCKED',
        `Expected SENSITIVE_PATH_BLOCKED for ${badPath}`,
      );
    }

    // 2. Symlink pointing to immutable file or `.tidehand/` or dangling target is blocked
    symlinkSync(join(folderDir, '04-Research', 'sec', '10k.md'), join(folderDir, 'alias-10k.md'));
    symlinkSync(join(folderDir, '04-Research', 'sec', '10k.md'), join(folderDir, 'sneaky.notes.md'));
    symlinkSync(join(folderDir, '.tidehand', 'project.json'), join(folderDir, 'alias-manifest.json'));
    symlinkSync(join(folderDir, 'nonexistent-target.md'), join(folderDir, 'dangling-link.md'));

    const aliasRead = (await projects.handlers['projects.files.read']({
      projectId,
      relPath: 'alias-10k.md',
      origin: collabOrigin,
    })) as { sha256: string; capability: { aiReadOnly: boolean } };
    assert.equal(aliasRead.capability.aiReadOnly, true);

    await assert.rejects(
      async () =>
        projects.handlers['projects.files.write']({
          projectId,
          relPath: 'alias-10k.md',
          content: 'tampered via symlink',
          expectedSha256: aliasRead.sha256,
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'IMMUTABLE_SOURCE_DIR',
    );
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.write']({
          projectId,
          relPath: 'sneaky.notes.md',
          content: 'tampered via .notes.md symlink',
          expectedSha256: aliasRead.sha256,
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'IMMUTABLE_SOURCE_DIR',
    );
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.read']({
          projectId,
          relPath: 'alias-manifest.json',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.write']({
          projectId,
          relPath: 'dangling-link.md',
          content: 'via dangling symlink',
          expectedSha256: 'abc',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 3. Ancestor directory containing nested `immutableDirs` cannot be renamed or trashed by non-owner
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.rename']({
          projectId,
          relPath: '04-Research',
          newName: '04-Research-Moved',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'IMMUTABLE_SOURCE_DIR',
    );
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.trash']({
          projectId,
          relPath: '04-Research',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'IMMUTABLE_SOURCE_DIR',
    );

    // 4. `createProjectEntry` enforces size cap on remote initialContent
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.createEntry']({
          projectId,
          name: 'huge.md',
          kind: 'md',
          initialContent: 'x'.repeat(1024 * 1024 + 64),
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'FILE_TOO_LARGE',
    );

    // 5. Remote `writeProjectFile` requires non-empty `expectedSha256`, allowing `''` ONLY for brand-new companion `*.notes.md`
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.write']({
          projectId,
          relPath: 'note.md',
          content: 'blind overwrite',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_FIELD',
    );
    const companionCreated = (await projects.handlers['projects.files.write']({
      projectId,
      relPath: '04-Research/sec/10k.notes.md',
      content: '# Companion Notes\n',
      expectedSha256: '',
      origin: collabOrigin,
    })) as { sha256: string };
    assert.ok(companionCreated.sha256);
    // Once companion notes exist, empty sha256 is rejected
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.write']({
          projectId,
          relPath: '04-Research/sec/10k.notes.md',
          content: '# Second blind overwrite\n',
          expectedSha256: '',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_FIELD',
    );

    // 6. `togglePin` is owner-only (both in ACL and domain handler)
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    assert.equal(
      enforcer.authorizeRpc(collab, 'projects.files.togglePin', { projectId, relPath: 'note.md' }).allowed,
      false,
    );
    await assert.rejects(
      async () =>
        projects.handlers['projects.files.togglePin']({
          projectId,
          relPath: 'note.md',
          origin: collabOrigin,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'FORBIDDEN',
    );

    // 7. `instructionsFile` path traversal in manifest is stripped & exportBundle never reads outside files
    const relEscape = `../${join('..', outsideSecretPath).replace(/^\/+/, '')}`;
    writeFileSync(
      join(folderDir, '.tidehand', 'project.json'),
      JSON.stringify({ schemaVersion: 1, name: 'Hardened Project', instructionsFile: `../${relEscape}` }),
      'utf8',
    );
    const exported = (await projects.handlers['projects.config.exportBundle']({ projectId })) as {
      bundle: { instructionsFileName?: string; instructionsContent?: string; manifest?: { instructionsFile?: string } };
    };
    assert.equal(exported.bundle.manifest?.instructionsFile, undefined);
    assert.equal(exported.bundle.instructionsContent?.includes('TOP_SECRET_CREDENTIAL_XYZ'), undefined);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('CR P0-3, P0-5, P1-1 & P1-3: view_only ACL filters leak zero owner data, gateway attaches authoritative origin & redacts error paths, and view_only never gets allowWorkspaceWrite', async () => {
  const dataDir = createTempDir('tidehand-prj-p03-data-');
  const folderDir = createTempDir('tidehand-prj-p03-folder-');
  try {
    writeFileSync(join(folderDir, 'note.md'), '# Shared Note\n', 'utf8');
    const store = openWorkspace(dataDir);
    const aclStore = createRemoteAclStore(store);

    store.put(STORE_TABLES.bots, { id: 'bot-private', name: 'Owner Private BOT', archived: false });
    store.put(STORE_TABLES.group_chats, {
      id: 'gc-private',
      name: 'Owner Committee',
      memberBotIds: ['bot-private'],
      archived: false,
    });
    store.put(STORE_TABLES.flows, { id: 'flow-private', name: 'Owner Flow', archived: false });

    const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
    const created = (await projects.handlers['projects.create']({
      name: 'Secret Tax Portfolio',
      rootPath: folderDir,
      leadBotId: 'bot-private',
      groupChatIds: ['gc-private'],
      flowIds: ['flow-private'],
      immutableDirs: ['04-Research'],
    })) as { project: { id: string; rootPath: string } };
    const projectId = created.project.id;

    // Seed owner private session, change set, schedule, watcher, automation, and project memory
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-tax',
      botId: 'bot-private',
      projectId,
      title: 'Owner Private Tax Return',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
      referencedRelPaths: ['note.md'],
      createdAt: 1000,
      updatedAt: 2000,
    });
    store.put(STORE_TABLES.turn_change_sets, {
      id: 'cs-owner-1',
      botId: 'bot-private',
      sessionId: 'sess-owner-tax',
      projectId,
      cwd: created.project.rootPath,
      files: [{ path: 'secret-tax.md' }],
      createdAt: 2000,
    });
    store.put(STORE_TABLES.schedules, {
      id: 'sched-owner-secret',
      name: 'Owner Secret Schedule',
      mode: 'bot',
      targetId: 'bot-private',
      enabled: true,
      frequency: 'daily',
      hour: 9,
      minute: 0,
      version: 1,
    });
    store.put(STORE_TABLES.workspace_watchers, {
      id: 'watch-owner-secret',
      botId: 'bot-private',
      name: 'Owner Watcher',
      kind: 'file_added',
      relativePath: '.',
      enabled: true,
      version: 1,
    });
    writeProjectAutomations(folderDir, {
      schemaVersion: 1,
      schedules: [
        {
          key: 'owner-auto',
          name: 'Secret Auto',
          cron: '0 9 * * *',
          target: 'lead_bot',
          instruction: 'SECRET_OWNER_INSTRUCTION',
        },
      ],
      watchers: [],
    });
    writeProjectMemoryFile(created.project as never, {
      content: '- SECRET_MEMORY_LINE\n',
      auth: { isOwnerUiEdit: true },
    });

    // Principal with view_only on project, ZERO BOT/Group/Flow grants, workspaceBrowseAndDiff: false, memoryAccess: none
    const viewer = aclStore.savePrincipal({
      displayName: 'Read-Only Guest',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: {} },
      groups: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {} },
      projects: { defaultMode: 'none', grants: { [projectId]: 'view_only' } },
      capabilities: {
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        memoryAccess: 'none',
      },
    });
    const collab = aclStore.savePrincipal({
      displayName: 'Project Collaborator',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-private': 'chat_isolated' } },
      projects: { defaultMode: 'none', grants: { [projectId]: 'collaborate' } },
    });
    const botOnlyGuest = aclStore.savePrincipal({
      displayName: 'Bot-Only Guest',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-private': 'chat_isolated' } },
      projects: { defaultMode: 'none', grants: {} },
    });

    const gateway = createRemoteGateway({
      store,
      aclStore,
      hostVersion: '0.2.0',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Host' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input = {}): Promise<HostResponse> => {
        const handler = projects.handlers[action];
        if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
        const value = await handler(input);
        return { ok: true, value };
      },
    });

    const caps = new Set(['projects-v1']);
    const viewerDev: RemoteDeviceContext = {
      deviceId: 'dev-viewer',
      deviceName: 'Guest Phone',
      platform: 'ios',
      principalId: viewer.id,
      clientKind: 'mobile',
      transportMode: 'lan',
      capabilities: caps,
    };
    const collabDev: RemoteDeviceContext = {
      deviceId: 'dev-collab',
      deviceName: 'Collab Phone',
      platform: 'ios',
      principalId: collab.id,
      clientKind: 'mobile',
      transportMode: 'lan',
      capabilities: caps,
    };

    // 1. All 7 project read RPCs + projects.list/get strip unauthorized owner data
    const listRes = await gateway.dispatchInvoke(viewerDev, 'projects.list', {});
    assert.equal(listRes.ok, true);
    if (listRes.ok) {
      const prj = (listRes.value as { projects: Array<Data> }).projects[0]!;
      assert.deepEqual(prj.memberBotIds, []);
      assert.deepEqual(prj.groupChatIds, []);
      assert.deepEqual(prj.flowIds, []);
      assert.equal(prj.leadBotId, '');
      assert.equal(prj.pendingConsentCount, 0);
    }

    const getRes = await gateway.dispatchInvoke(viewerDev, 'projects.get', { projectId });
    assert.equal(getRes.ok, true);
    if (getRes.ok) {
      const val = getRes.value as { project: Data; automations: unknown[] };
      assert.deepEqual(val.project.memberBotIds, []);
      assert.deepEqual(val.project.groupChatIds, []);
      assert.deepEqual(val.project.flowIds, []);
      assert.deepEqual(val.automations, []);
    }

    const convRes = await gateway.dispatchInvoke(viewerDev, 'projects.conversations.list', { projectId });
    assert.equal(convRes.ok, true);
    if (convRes.ok) assert.deepEqual((convRes.value as { conversations: unknown[] }).conversations, []);

    const forFileRes = await gateway.dispatchInvoke(viewerDev, 'projects.conversations.forFile', {
      projectId,
      relPath: 'note.md',
    });
    assert.equal(forFileRes.ok, true);
    if (forFileRes.ok) assert.deepEqual((forFileRes.value as { conversations: unknown[] }).conversations, []);

    const changesRes = await gateway.dispatchInvoke(viewerDev, 'projects.changes.list', { projectId });
    assert.equal(changesRes.ok, true);
    if (changesRes.ok) assert.deepEqual((changesRes.value as { changes: unknown[] }).changes, []);

    const schedRes = await gateway.dispatchInvoke(viewerDev, 'projects.schedules.list', { projectId });
    assert.equal(schedRes.ok, true);
    if (schedRes.ok) {
      const s = schedRes.value as { items: unknown[]; pendingConsents: unknown[]; enabledCount: number };
      assert.deepEqual(s.items, []);
      assert.deepEqual(s.pendingConsents, []);
      assert.equal(s.enabledCount, 0);
    }

    const memListRes = await gateway.dispatchInvoke(viewerDev, 'projects.memory.list', { projectId });
    assert.equal(memListRes.ok, true);
    if (memListRes.ok) assert.deepEqual((memListRes.value as { files: unknown[] }).files, []);

    const memGetRes = await gateway.dispatchInvoke(viewerDev, 'projects.memory.get', { projectId });
    assert.equal(memGetRes.ok, true);
    if (memGetRes.ok) {
      const m = memGetRes.value as { exists: boolean; content: string; redacted?: boolean };
      assert.equal(m.exists, false);
      assert.equal(m.content, '');
      assert.equal(m.redacted, true);
    }

    const autoStatusRes = await gateway.dispatchInvoke(viewerDev, 'projects.automations.status', { projectId });
    assert.equal(autoStatusRes.ok, true);
    if (autoStatusRes.ok) assert.deepEqual((autoStatusRes.value as { items: unknown[] }).items, []);

    // 2. Authoritative origin on read RPCs: view_only spoofing canWrite: true still receives editable: false
    const readRes = await gateway.dispatchInvoke(viewerDev, 'projects.files.read', {
      projectId,
      relPath: 'note.md',
      canWrite: true,
    });
    assert.equal(readRes.ok, true);
    if (readRes.ok) {
      assert.equal((readRes.value as { capability: { editable: boolean } }).capability.editable, false);
    }

    // 3. Remote FILE_CONFLICT error conceals host absolute paths
    const conflictRes = await gateway.dispatchInvoke(collabDev, 'projects.files.write', {
      projectId,
      relPath: 'note.md',
      content: 'conflict attempt',
      expectedSha256: 'wrong-sha',
    });
    assert.equal(conflictRes.ok, false);
    if (!conflictRes.ok) {
      assert.equal(conflictRes.error.code, 'FILE_CONFLICT');
      const serializedErr = JSON.stringify(conflictRes.error);
      assert.equal(serializedErr.includes(folderDir), false, `Host path leaked in error: ${serializedErr}`);
      assert.equal(serializedErr.includes('/private/'), false, `Host /private/ leaked in error: ${serializedErr}`);
      assert.equal(serializedErr.includes('/Users/'), false, `Host /Users/ leaked in error: ${serializedErr}`);
    }

    // 4. P0-5: view_only NEVER gets allowWorkspaceWrite: true, while collaborate does
    const viewerRun = {
      id: 'run-viewer-bot',
      status: 'running',
      request: {
        executor: { kind: 'bot', id: 'bot-private' },
        origin: { source: 'remote', principalId: viewer.id, projectId },
      },
    } as unknown as Run;
    const wsViewer = resolveExecutorWorkspace(store, viewerRun, viewer, dataDir);
    assert.equal(wsViewer.workspacePath, created.project.rootPath);
    assert.equal(wsViewer.allowWorkspaceWrite, false);

    const collabRun = {
      id: 'run-collab-bot',
      status: 'running',
      request: {
        executor: { kind: 'bot', id: 'bot-private' },
        origin: { source: 'remote', principalId: collab.id, projectId },
      },
    } as unknown as Run;
    const wsCollab = resolveExecutorWorkspace(store, collabRun, collab, dataDir);
    assert.equal(wsCollab.workspacePath, created.project.rootPath);
    assert.equal(wsCollab.allowWorkspaceWrite, true);

    // Normalized workspace comparison: symlink/trailing-slash entity workspace still blocked when projectGrantMode === 'none'
    const linkDir = join(dataDir, 'link-to-project');
    symlinkSync(folderDir, linkDir);
    store.put(STORE_TABLES.bots, {
      id: 'bot-private',
      name: 'Owner Private BOT',
      workspacePath: `${linkDir}/`,
      archived: false,
    });
    const noGrantRun = {
      id: 'run-nogrant-bot',
      status: 'running',
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-private' },
        target: { sessionId: 'sess-nogrant' },
        origin: { source: 'remote', principalId: botOnlyGuest.id },
      },
    } as unknown as Run;
    const wsNoGrant = resolveExecutorWorkspace(store, noGrantRun, botOnlyGuest, dataDir);
    assert.equal(wsNoGrant.workspacePath, undefined);
    assert.equal(wsNoGrant.allowWorkspaceWrite, false);

    // 5. P1-3: decorateProjectRun checks non-owner projectGrantMode and leaks nothing when grant === 'none'
    const prepared: PreparedRun = {
      messages: [{ role: 'system', content: 'base' }],
      systemSegments: createSystemSegments({ stable: [{ id: 's', source: 'identity', content: 'base' }] }),
      metadata: { nonOwner: true },
      sessionMode: 'new_owned',
    };
    projects.decorate(noGrantRun, prepared);
    assert.equal(prepared.metadata?.projectId, undefined);
    assert.equal(prepared.messages[0]!.content.includes('Secret Tax Portfolio'), false);
    assert.equal(prepared.messages[0]!.content.includes('04-Research'), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('CR Round-2 P0-1/P0-3/P0-4/P1-1: Seatbelt denies .tidehand & immutableDirs, wide >40-col CSV marks truncated, emptied automations fail-closed pause, and chat_isolated redacts owner schedule summary', async () => {
  const dataDir = createTempDir('tidehand-prj-r2-data-');
  const folderDir = createTempDir('tidehand-prj-r2-folder-');
  try {
    const sbpl = buildMacosSeatbeltProfile({
      workspacePath: folderDir,
      immutableDirs: ['04-Research'],
      dataRoot: dataDir,
    });
    assert.match(sbpl, /\[tT\]\[iI\]\[dD\]\[eE\]\[hH\]\[aA\]\[nN\]\[dD\]/);
    assert.match(sbpl, /04-Research/);

    const wideHeaders = Array.from({ length: 45 }, (_, i) => `C${i + 1}`).join(',');
    const wideRow = Array.from({ length: 45 }, (_, i) => `V${i + 1}`).join(',');
    const widePreview = parseDelimitedPreview(`${wideHeaders}\n${wideRow}\n`);
    assert.equal(widePreview.headers.length, 40);
    assert.equal(widePreview.truncated, true);

    const store = openWorkspace(dataDir);
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Lead', archived: false });
    const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
    const created = (await projects.handlers['projects.create']({
      name: 'R2 Guard',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
      templateId: 'investing-v1',
    })) as { project: { id: string } };
    const projectId = created.project.id;

    const statusBefore = (await projects.handlers['projects.automations.status']({ projectId })) as {
      items: Array<{ key: string; sha256: string; kind: string }>;
    };
    const schedSpec = statusBefore.items.find((i) => i.kind === 'schedule')!;
    await projects.handlers['projects.automations.approve']({
      projectId,
      automationKey: schedSpec.key,
      sha256: schedSpec.sha256,
    });
    const findMatSched = () =>
      store
        .list<Data & { id: string; projectId?: string; automationKey?: string; enabled?: boolean }>(
          STORE_TABLES.schedules,
        )
        .find((row) => row.projectId === projectId && row.automationKey === schedSpec.key);
    assert.equal(findMatSched()?.enabled, true);

    writeProjectAutomations(folderDir, { schemaVersion: 1, schedules: [], watchers: [] });
    await projects.handlers['projects.automations.status']({ projectId });
    assert.equal(findMatSched()?.enabled, false);

    store.put(STORE_TABLES.schedules, {
      id: 'sched-isolated',
      version: 1,
      name: 'Morning Brief',
      mode: 'bot',
      targetId: 'bot-lead',
      enabled: true,
      frequency: 'daily',
      hour: 8,
      minute: 15,
    });
    store.put(STORE_TABLES.runs, {
      id: 'run-owner-private',
      status: 'succeeded',
      result: { summary: 'OWNER PRIVATE PORTFOLIO $9.8M' },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-lead' },
        target: { sessionId: 'sess-owner-only' },
        origin: { source: 'schedule', principalId: OWNER_PRINCIPAL_ID },
      },
    } as unknown as Run);
    store.put(STORE_TABLES.schedule_occurrences, {
      id: 'occ-owner-private',
      scheduleId: 'sched-isolated',
      status: 'claimed',
      actualStartedAt: Date.now(),
      runId: 'run-owner-private',
      nominalLocal: '2026-12-19T08:15',
    });

    const memberIsolated = aclStore.savePrincipal({
      displayName: 'Isolated Member',
      preset: 'family',
      bots: { grants: { 'bot-lead': 'chat_isolated' } },
      projects: { grants: { [projectId]: 'view_only' } },
    });
    const rawSched = await projects.handlers['projects.schedules.list']({ projectId });
    const filteredSched = enforcer.filterRpcResult(
      memberIsolated,
      'projects.schedules.list',
      { projectId },
      rawSched,
    ) as { items: Array<{ id: string; lastSummary?: string; lastRunId?: string }> };
    const row = filteredSched.items.find((i) => i.id === 'sched-isolated');
    assert.ok(row);
    assert.equal(row.lastSummary, undefined);
    assert.equal(row.lastRunId, undefined);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('V1-PR2: excludedSubdirs validation, EffectiveAclView anti-oracle, and 5-surface defense (files, AI tools, Seatbelt, decorate, workspace/mentions, result filters)', async () => {
  const dataDir = createTempDir('tidehand-prj-v1pr2-excl-data-');
  const folderDir = createTempDir('tidehand-prj-v1pr2-excl-folder-');
  const prevDisableRg = process.env.TIDEHAND_DISABLE_RG;
  try {
    mkdirSync(join(folderDir, '01-Public'), { recursive: true });
    mkdirSync(join(folderDir, '05-Journal'), { recursive: true });
    mkdirSync(join(folderDir, 'Container', 'PrivateSub'), { recursive: true });

    writeFileSync(join(folderDir, '01-Public', 'overview.md'), '# Public Overview\nTOKEN_VISIBLE_OK\n', 'utf8');
    writeFileSync(
      join(folderDir, '05-Journal', 'trades.csv'),
      'Date,Secret\n2026-12-19,TOP_SECRET_TRADE_VALUE\n',
      'utf8',
    );
    writeFileSync(
      join(folderDir, '05-Journal', 'trades.notes.md'),
      '# Companion Notes\nSECRET_NOTES_NO_EXEMPTION\n',
      'utf8',
    );
    writeFileSync(join(folderDir, 'Container', 'PrivateSub', 'tax.md'), '# Tax\nSECRET_TAX_2026\n', 'utf8');
    // Symlink inside visible folder pointing into excluded folder + dangling symlink pointing into excluded folder.
    symlinkSync(join(folderDir, '05-Journal', 'trades.csv'), join(folderDir, '01-Public', 'alias-trades.csv'));
    symlinkSync(join(folderDir, '05-Journal', 'nonexistent.md'), join(folderDir, '01-Public', 'dangling-secret.md'));

    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, {
      id: 'bot-lead',
      name: 'Research Lead',
      workspacePath: folderDir,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
    const created = (await projects.handlers['projects.create']({
      name: 'Family Wealth',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
    })) as { project: { id: string; rootPath: string } };
    const projectId = created.project.id;

    // Pin both a visible file and an excluded file so we verify pinnedEntries filtering.
    await projects.handlers['projects.files.togglePin']({ projectId, relPath: '01-Public/overview.md' });
    await projects.handlers['projects.files.togglePin']({ projectId, relPath: '05-Journal/trades.csv' });

    // 0. ACL savePrincipal validation: rejects traversal / absolute / empty, dedups, caps at 64, prunes non-granted.
    assert.throws(
      () =>
        aclStore.savePrincipal({
          displayName: 'Bad1',
          preset: 'family',
          projects: {
            grants: { [projectId]: 'collaborate' },
            scopes: { [projectId]: { excludedSubdirs: ['../etc'] } },
          },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_INPUT',
    );
    assert.throws(
      () =>
        aclStore.savePrincipal({
          displayName: 'Bad2',
          preset: 'family',
          projects: {
            grants: { [projectId]: 'collaborate' },
            scopes: { [projectId]: { excludedSubdirs: ['/etc/passwd'] } },
          },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_INPUT',
    );
    assert.throws(
      () =>
        aclStore.savePrincipal({
          displayName: 'Bad3',
          preset: 'family',
          projects: { grants: { [projectId]: 'collaborate' }, scopes: { [projectId]: { excludedSubdirs: ['   '] } } },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_INPUT',
    );

    const manyPaths = Array.from({ length: 80 }, (_, idx) => `dir-${idx}`);
    const capped = aclStore.savePrincipal({
      displayName: 'Capped Member',
      preset: 'family',
      projects: {
        grants: { [projectId]: 'view_only' },
        scopes: {
          [projectId]: { excludedSubdirs: ['05-Journal/', '05-Journal', ...manyPaths] },
          'prj-not-granted': { excludedSubdirs: ['should-be-pruned'] },
        },
      },
    });
    assert.equal(getProjectExcludedSubdirs(capped, projectId).length, 64);
    assert.equal(capped.projects?.scopes?.['prj-not-granted'], undefined);

    // Real collaborator principal with 2 excluded paths.
    const member = aclStore.savePrincipal({
      displayName: 'Collaborator',
      preset: 'family',
      bots: { grants: { 'bot-lead': 'chat_isolated' } },
      projects: {
        grants: { [projectId]: 'collaborate' },
        scopes: {
          [projectId]: {
            excludedSubdirs: ['05-Journal', 'Container/PrivateSub'],
            conversationMode: 'isolated',
          },
        },
      },
      capabilities: { workspaceBrowseAndDiff: true, artifactDownload: true },
    });

    // Anti-oracle on EffectiveAclView & projects.get: exposes conversationMode, NEVER excludedSubdirs.
    const effAcl = projectEffectiveAcl(member, store);
    assert.equal(effAcl.projectModes?.[projectId], 'collaborate');
    assert.equal(effAcl.projectConversationModes?.[projectId], 'isolated');
    assert.equal(JSON.stringify(effAcl).includes('05-Journal'), false);
    assert.equal(JSON.stringify(effAcl).includes('PrivateSub'), false);

    // Pure policy helper checks (case-folding, symlink, dangling symlink, no *.notes.md exemption, ancestor check).
    assert.equal(
      isPathInExcludedSubdir(folderDir, '05-journal/trades.csv', ['05-Journal'], { caseInsensitive: true }),
      true,
    );
    assert.equal(isPathInExcludedSubdir(folderDir, '05-Journal/trades.notes.md', ['05-Journal']), true);
    assert.equal(isPathInExcludedSubdir(folderDir, '01-Public/alias-trades.csv', ['05-Journal']), true);
    assert.equal(isPathInExcludedSubdir(folderDir, '01-Public/dangling-secret.md', ['05-Journal']), true);
    assert.equal(doesPathContainExcludedSubdir(folderDir, 'Container', ['Container/PrivateSub']), true);
    assert.equal(doesPathContainExcludedSubdir(folderDir, '01-Public', ['Container/PrivateSub']), false);

    // Surface 1: Project file RPCs
    const memberOrigin = { principalId: member.id, source: 'remote', deviceId: 'dev-member' };
    const rootList = (await projects.handlers['projects.files.listDir']({
      projectId,
      relDir: '',
      origin: memberOrigin,
    })) as {
      entries: Array<{ name: string; childCount?: number }>;
      pinnedEntries: Array<{ relPath: string }>;
    };
    assert.equal(
      rootList.entries.some((e) => e.name === '05-Journal'),
      false,
    );
    // Container contains ONLY PrivateSub -> childCount MUST be 0 (no existence leak)!
    const containerRow = rootList.entries.find((e) => e.name === 'Container');
    assert.ok(containerRow);
    assert.equal(containerRow.childCount, 0);
    // Pinned entries MUST filter out excluded 05-Journal/trades.csv.
    assert.deepEqual(
      rootList.pinnedEntries.map((p) => p.relPath),
      ['01-Public/overview.md'],
    );
    // Visible folder listing hides symlink pointing into excluded folder.
    const pubList = (await projects.handlers['projects.files.listDir']({
      projectId,
      relDir: '01-Public',
      origin: memberOrigin,
    })) as { entries: Array<{ name: string }> };
    assert.deepEqual(
      pubList.entries.map((e) => e.name),
      ['overview.md'],
    );

    // Direct listDir / read / *.notes.md / symlink / case-folded / write / create / rename / trash / ancestor rename & trash -> FILE_NOT_FOUND
    const expectNotFound = async (fn: () => unknown) => {
      await assert.rejects(
        async () => await fn(),
        (err: unknown) => (err as { code?: string })?.code === 'FILE_NOT_FOUND',
      );
    };
    await expectNotFound(() =>
      projects.handlers['projects.files.listDir']({ projectId, relDir: '05-Journal', origin: memberOrigin }),
    );
    await expectNotFound(() =>
      projects.handlers['projects.files.read']({ projectId, relPath: '05-Journal/trades.csv', origin: memberOrigin }),
    );
    await expectNotFound(() =>
      projects.handlers['projects.files.read']({
        projectId,
        relPath: '05-Journal/trades.notes.md',
        origin: memberOrigin,
      }),
    );
    await expectNotFound(() =>
      projects.handlers['projects.files.read']({
        projectId,
        relPath: '01-Public/alias-trades.csv',
        origin: memberOrigin,
      }),
    );
    if (process.platform === 'darwin' || process.platform === 'win32') {
      await expectNotFound(() =>
        projects.handlers['projects.files.read']({ projectId, relPath: '05-journal/trades.csv', origin: memberOrigin }),
      );
    }
    await expectNotFound(() =>
      projects.handlers['projects.files.write']({
        projectId,
        relPath: '05-Journal/trades.csv',
        content: 'overwrite',
        expectedSha256: 'anything',
        origin: memberOrigin,
      }),
    );
    await expectNotFound(() =>
      projects.handlers['projects.files.createEntry']({
        projectId,
        parentRelDir: '05-Journal',
        name: 'probe',
        kind: 'md',
        origin: memberOrigin,
      }),
    );
    await expectNotFound(() =>
      projects.handlers['projects.files.rename']({
        projectId,
        relPath: 'Container',
        newName: 'ContainerRenamed',
        origin: memberOrigin,
      }),
    );
    await expectNotFound(() =>
      projects.handlers['projects.files.trash']({
        projectId,
        relPath: 'Container',
        origin: memberOrigin,
      }),
    );

    // Owner still sees everything normally.
    const ownerList = (await projects.handlers['projects.files.listDir']({
      projectId,
      relDir: '',
      origin: { principalId: OWNER_PRINCIPAL_ID },
    })) as { entries: Array<{ name: string; childCount?: number }> };
    assert.equal(
      ownerList.entries.some((e) => e.name === '05-Journal'),
      true,
    );
    assert.equal(ownerList.entries.find((e) => e.name === 'Container')?.childCount, 1);

    // Surface 2: AI workspace & doc tools + Seatbelt
    const memberRun = {
      id: 'run-member-excl',
      status: 'running',
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-lead' },
        target: { sessionId: 'sess-member' },
        origin: { source: 'remote', principalId: member.id, projectId },
      },
    } as unknown as Run;
    const wsMember = resolveExecutorWorkspace(store, memberRun, member, dataDir);
    assert.deepEqual(wsMember.excludedSubdirs, ['05-Journal', 'Container/PrivateSub']);

    const fakeExecution = {
      run: memberRun,
      prepared: { metadata: {} },
      signal: new AbortController().signal,
    } as unknown as Execution;

    await expectNotFound(() =>
      executeReadFile(store, fakeExecution, [], { path: '05-Journal/trades.csv' }, member, dataDir),
    );
    await expectNotFound(() =>
      executeReadFile(store, fakeExecution, [], { path: '01-Public/alias-trades.csv' }, member, dataDir),
    );
    const okRead = (await executeReadFile(
      store,
      fakeExecution,
      [],
      { path: '01-Public/overview.md' },
      member,
      dataDir,
    )) as { text: string };
    assert.match(okRead.text, /TOKEN_VISIBLE_OK/);

    const listedAi = (await executeListFiles(store, fakeExecution, [], {}, member, dataDir)) as {
      entries: Array<{ path: string }>;
    };
    assert.equal(
      listedAi.entries.some((e) => e.path.includes('05-Journal') || e.path.includes('PrivateSub')),
      false,
    );

    // Search via ripgrep (if available) AND Node fallback (`TIDEHAND_DISABLE_RG=1`).
    for (const disableRg of ['0', '1']) {
      process.env.TIDEHAND_DISABLE_RG = disableRg;
      const secretSearch = (await executeSearchFiles(
        store,
        fakeExecution,
        [],
        { query: 'TOP_SECRET_TRADE_VALUE' },
        dataDir,
        member,
      )) as { matches: Array<{ path: string }> };
      assert.equal(
        secretSearch.matches.length,
        0,
        `search_files (disableRg=${disableRg}) must not return excluded hits`,
      );
      const publicSearch = (await executeSearchFiles(
        store,
        fakeExecution,
        [],
        { query: 'TOKEN_VISIBLE_OK' },
        dataDir,
        member,
      )) as { matches: Array<{ path: string }> };
      assert.equal(publicSearch.matches.length, 1);
    }
    if (prevDisableRg === undefined) delete process.env.TIDEHAND_DISABLE_RG;
    else process.env.TIDEHAND_DISABLE_RG = prevDisableRg;

    // write_file / office-docs / attach_file / Seatbelt
    await expectNotFound(() =>
      executeWorkspaceWrite(
        store,
        fakeExecution,
        'write_file',
        { path: '05-Journal/hack.md', content: 'no' },
        () => {},
        async () => {},
        undefined,
        member,
        dataDir,
      ),
    );
    assert.throws(
      () =>
        resolveSafeOfficeWriteTarget({
          workspacePath: folderDir,
          rawPath: '05-Journal/report.xlsx',
          expectedExt: '.xlsx',
          overwrite: true,
          excludedSubdirs: ['05-Journal'],
        }),
      (err: unknown) => (err as { code?: string })?.code === 'FILE_NOT_FOUND',
    );
    await expectNotFound(() =>
      executeOfficeDocsTool({
        store,
        execution: fakeExecution,
        activeGrants: [],
        name: 'docs_read_sheet',
        input: { path: '05-Journal/trades.csv' },
        intent: () => {},
        approveWrite: async () => {},
        principalPolicy: member,
        dataRoot: dataDir,
      }),
    );
    await expectNotFound(() =>
      resolveAuthorizedFileForExport(store, fakeExecution, [], '05-Journal/trades.csv', member, dataDir),
    );
    const sbpl = buildMacosSeatbeltProfile({
      workspacePath: folderDir,
      excludedSubdirs: ['05-Journal'],
      dataRoot: dataDir,
    });
    assert.match(sbpl, /\(deny file-read\* file-write\* .*05-Journal/);

    // Surface 3: Project context decoration strips excluded contextRefs & never leaks subdir names into prompt
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-member',
      botId: 'bot-lead',
      projectId,
      title: 'Member Session',
      ownerPrincipalId: member.id,
      visibility: 'private',
      createdAt: 1000,
      updatedAt: 1000,
    });
    const prepared: PreparedRun = {
      sessionMode: 'new_ephemeral',
      systemSegments: createSystemSegments({}),
      messages: [{ role: 'system', content: 'Base' }],
      metadata: { nonOwner: true },
    };
    projects.decorate(memberRun, prepared, {
      principalPolicy: member,
      contextRefs: [
        { kind: 'file', id: '05-Journal/trades.csv', label: 'trades.csv' },
        { kind: 'file', id: '01-Public/overview.md', label: 'overview.md' },
      ],
    });
    const updatedSess = store.get<Data & { id: string; referencedRelPaths?: string[] }>(
      STORE_TABLES.bot_sessions,
      'sess-member',
    );
    assert.deepEqual(updatedSess?.referencedRelPaths, ['01-Public/overview.md']);
    const renderedSystem = JSON.stringify(prepared.messages[0]?.content ?? '');
    assert.equal(renderedSystem.includes('05-Journal'), false);

    // Surface 4: workspace-files + composer.mentionCatalog + resolveContextMentions
    const wsFiles = createWorkspaceFiles(
      store,
      (botId) => store.get<Data & { id: string; workspacePath?: string }>(STORE_TABLES.bots, botId)!,
      { dataRoot: dataDir, aclStore },
    );
    const wsListed = (await wsFiles.handlers['workspace.listFiles']!({
      botId: 'bot-lead',
      origin: memberOrigin,
    })) as { items: Array<{ displayPath: string }> };
    assert.equal(
      wsListed.items.some((i) => i.displayPath.includes('05-Journal') || i.displayPath.includes('PrivateSub')),
      false,
    );
    await expectNotFound(() =>
      wsFiles.handlers['workspace.readFile']!({
        botId: 'bot-lead',
        path: '05-Journal/trades.csv',
        origin: memberOrigin,
      }),
    );
    await expectNotFound(() =>
      wsFiles.handlers['workspace.previewFile']!({
        botId: 'bot-lead',
        path: '05-Journal/trades.csv',
        origin: memberOrigin,
      }),
    );
    await expectNotFound(() =>
      wsFiles.handlers['workspace.renameEntry']!({
        botId: 'bot-lead',
        path: 'Container',
        newName: 'Container2',
        origin: memberOrigin,
      }),
    );
    const mentions = createComposerMentions(store, {
      workspaceFiles: wsFiles,
      skills: { readActiveSkillContent: () => undefined },
      aclStore,
    });
    const catalog = (await mentions.handlers['composer.mentionCatalog']!({
      botId: 'bot-lead',
      origin: memberOrigin,
    })) as { items: Array<{ relPath?: string }> };
    assert.equal(
      catalog.items.some((i) => i.relPath?.includes('05-Journal') || i.relPath?.includes('PrivateSub')),
      false,
    );
    const refBlock = await mentions.resolveContextMentions({
      botId: 'bot-lead',
      rawText: 'check @[trades.csv](file:05-Journal/trades.csv) and @[overview.md](file:01-Public/overview.md)',
      contextRefs: [
        { kind: 'file', id: '05-Journal/trades.csv', label: 'trades.csv' },
        { kind: 'file', id: '01-Public/overview.md', label: 'overview.md' },
      ],
      principalId: member.id,
      nonOwnerRun: true,
    });
    assert.equal(refBlock.includes('TOP_SECRET_TRADE_VALUE'), false);
    assert.equal(refBlock.includes('TOKEN_VISIBLE_OK'), true);

    // Surface 5: project-result-filters (forFile, conversations.list, changes.list)
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-member-mixed',
      botId: 'bot-lead',
      projectId,
      title: 'Mixed Refs',
      ownerPrincipalId: member.id,
      visibility: 'private',
      referencedRelPaths: ['05-Journal/trades.csv', '01-Public/overview.md'],
      createdAt: 2000,
      updatedAt: 2000,
    });
    const rawConvs = await projects.handlers['projects.conversations.list']({ projectId });
    const filteredConvs = enforcer.filterRpcResult(member, 'projects.conversations.list', { projectId }, rawConvs) as {
      conversations: Array<{ sessionId: string; referencedRelPaths: string[] }>;
    };
    const mixedRow = filteredConvs.conversations.find((c) => c.sessionId === 'sess-member-mixed');
    assert.ok(mixedRow);
    assert.deepEqual(mixedRow.referencedRelPaths, ['01-Public/overview.md']);

    const rawForExcluded = await projects.handlers['projects.conversations.forFile']({
      projectId,
      relPath: '05-Journal/trades.csv',
    });
    const filteredForExcluded = enforcer.filterRpcResult(
      member,
      'projects.conversations.forFile',
      { projectId, relPath: '05-Journal/trades.csv' },
      rawForExcluded,
    ) as { conversations: unknown[] };
    assert.equal(filteredForExcluded.conversations.length, 0);

    // Changes list: omit all-excluded change set, redact mixed change set.
    store.put(STORE_TABLES.turn_change_sets, {
      id: 'cs-excluded-only',
      botId: 'bot-lead',
      sessionId: 'sess-member-mixed',
      runId: 'run-1',
      anchorMessageId: 'm1',
      cwd: folderDir,
      projectId,
      source: 'controlled-cow',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      files: [{ path: '05-Journal/trades.csv', status: 'modified', additions: 3, deletions: 1 }],
      fileCount: 1,
      additions: 3,
      deletions: 1,
      createdAt: 1000,
      completedAt: 1001,
    });
    store.put(STORE_TABLES.turn_change_sets, {
      id: 'cs-mixed',
      botId: 'bot-lead',
      sessionId: 'sess-member-mixed',
      runId: 'run-2',
      anchorMessageId: 'm2',
      cwd: folderDir,
      projectId,
      source: 'controlled-cow',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      files: [
        { path: '05-Journal/trades.csv', status: 'modified', additions: 5, deletions: 2 },
        { path: '01-Public/overview.md', status: 'modified', additions: 2, deletions: 0 },
      ],
      fileCount: 2,
      additions: 7,
      deletions: 2,
      createdAt: 2000,
      completedAt: 2001,
    });
    const rawChanges = await projects.handlers['projects.changes.list']({ projectId });
    const filteredChanges = enforcer.filterRpcResult(member, 'projects.changes.list', { projectId }, rawChanges) as {
      changes: Array<{ id: string; fileCount: number; additions: number; files: Array<{ path: string }> }>;
    };
    assert.equal(filteredChanges.changes.length, 1);
    assert.equal(filteredChanges.changes[0]?.id, 'cs-mixed');
    assert.equal(filteredChanges.changes[0]?.fileCount, 1);
    assert.equal(filteredChanges.changes[0]?.additions, 2);
    assert.deepEqual(
      filteredChanges.changes[0]?.files.map((f) => f.path),
      ['01-Public/overview.md'],
    );
  } finally {
    if (prevDisableRg === undefined) delete process.env.TIDEHAND_DISABLE_RG;
    else process.env.TIDEHAND_DISABLE_RG = prevDisableRg;
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('V1-PR2: conversationMode isolated acts as strict ceiling while shared enables project shared sessions', async () => {
  const dataDir = createTempDir('tidehand-prj-v1pr2-convmode-data-');
  const folderDir = createTempDir('tidehand-prj-v1pr2-convmode-folder-');
  try {
    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-prj', name: 'Project BOT', archived: false });
    store.put(STORE_TABLES.group_chats, {
      id: 'grp-prj',
      name: 'Project Group',
      leadBotId: 'bot-prj',
      memberBotIds: ['bot-prj'],
      archived: false,
    });
    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
    const created = (await projects.handlers['projects.create']({
      name: 'Shared Research',
      rootPath: folderDir,
      leadBotId: 'bot-prj',
      groupChatIds: ['grp-prj'],
    })) as { project: { id: string } };
    const projectId = created.project.id;

    // Seed Owner shared session + Member own session on both BOT and Group Chat.
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-shared',
      botId: 'bot-prj',
      projectId,
      title: 'Owner Shared Thesis Discussion',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-owner-shared',
      groupChatId: 'grp-prj',
      projectId,
      title: 'Owner Shared Group Discussion',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      createdAt: 1000,
      updatedAt: 1000,
    });

    // Member A: has chat_shared on BOT & Group, BUT project conversationMode is default 'isolated' (strict ceiling!).
    const memberIsolated = aclStore.savePrincipal({
      displayName: 'Isolated Ceiling Member',
      preset: 'family',
      bots: { grants: { 'bot-prj': 'chat_shared' } },
      groups: { grants: { 'grp-prj': 'chat_shared' } },
      projects: {
        grants: { [projectId]: 'collaborate' },
        scopes: { [projectId]: { conversationMode: 'isolated' } },
      },
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-memberA-own',
      botId: 'bot-prj',
      projectId,
      title: 'Member A Own Session',
      ownerPrincipalId: memberIsolated.id,
      visibility: 'private',
      createdAt: 2000,
      updatedAt: 2000,
    });

    assert.equal(getProjectConversationMode(memberIsolated, projectId), 'isolated');
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    // Strict ceiling: CANNOT see or write Owner's shared session, CANNOT create/send with visibility: 'shared'.
    const ownerBotSess = store.get<{
      id: string;
      botId?: string;
      projectId?: string;
      ownerPrincipalId?: string;
      visibility?: 'private' | 'shared';
    }>(STORE_TABLES.bot_sessions, 'sess-owner-shared')!;
    const ownerGroupSess = store.get<{
      id: string;
      groupChatId?: string;
      projectId?: string;
      ownerPrincipalId?: string;
      visibility?: 'private' | 'shared';
    }>(STORE_TABLES.group_sessions, 'gsess-owner-shared')!;
    assert.equal(canAccessSession(memberIsolated, 'chat_shared', ownerBotSess, { store, botId: 'bot-prj' }), false);
    assert.equal(
      canAccessGroupSession(memberIsolated, 'chat_shared', ownerGroupSess, { store, groupChatId: 'grp-prj' }),
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'conversations.create', {
        botId: 'bot-prj',
        projectId,
        visibility: 'shared',
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'conversations.send', {
        botId: 'bot-prj',
        projectId,
        text: 'hi',
        visibility: 'shared',
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'groupChats.sessions.create', {
        groupChatId: 'grp-prj',
        projectId,
        visibility: 'shared',
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'groupChats.send', {
        groupChatId: 'grp-prj',
        projectId,
        text: 'hi',
        visibility: 'shared',
      }).allowed,
      false,
    );

    // Project conversations list and global search hide Owner's shared session from isolated member.
    const rawConvs = await projects.handlers['projects.conversations.list']({ projectId });
    const filteredIso = enforcer.filterRpcResult(
      memberIsolated,
      'projects.conversations.list',
      { projectId },
      rawConvs,
    ) as {
      conversations: Array<{ sessionId: string }>;
    };
    assert.deepEqual(
      filteredIso.conversations.map((c) => c.sessionId),
      ['sess-memberA-own'],
    );
    const search = createGlobalSearch(store, aclStore);
    const isoSearch = (await search.handlers['search.global']!({
      query: 'Owner Shared Thesis',
      principalId: memberIsolated.id,
    })) as { items: Array<{ sessionId?: string }> };
    assert.equal(
      isoSearch.items.some((i) => i.sessionId === 'sess-owner-shared'),
      false,
    );

    // Member B: project conversationMode === 'shared' with chat_isolated on BOT & Group -> CAN access/participate in shared project sessions!
    const memberShared = aclStore.savePrincipal({
      displayName: 'Shared Collaborator',
      preset: 'family',
      bots: { grants: { 'bot-prj': 'chat_isolated' } },
      groups: { grants: { 'grp-prj': 'chat_isolated' } },
      projects: {
        grants: { [projectId]: 'collaborate' },
        scopes: { [projectId]: { conversationMode: 'shared' } },
      },
    });
    assert.equal(getProjectConversationMode(memberShared, projectId), 'shared');
    assert.equal(canAccessSession(memberShared, 'chat_isolated', ownerBotSess, { store, botId: 'bot-prj' }), true);
    assert.equal(canWriteSession(memberShared, 'chat_isolated', ownerBotSess, { store, botId: 'bot-prj' }), true);
    assert.equal(
      canAccessGroupSession(memberShared, 'chat_isolated', ownerGroupSess, { store, groupChatId: 'grp-prj' }),
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(memberShared, 'conversations.create', {
        botId: 'bot-prj',
        projectId,
        visibility: 'shared',
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(memberShared, 'groupChats.sessions.create', {
        groupChatId: 'grp-prj',
        projectId,
        visibility: 'shared',
      }).allowed,
      true,
    );
    const filteredShared = enforcer.filterRpcResult(
      memberShared,
      'projects.conversations.list',
      { projectId },
      rawConvs,
    ) as {
      conversations: Array<{ sessionId: string }>;
    };
    assert.equal(
      filteredShared.conversations.some((c) => c.sessionId === 'sess-owner-shared'),
      true,
    );
    assert.equal(
      filteredShared.conversations.some((c) => c.sessionId === 'gsess-owner-shared'),
      true,
    );

    // Read-only BOT grant + shared project mode: CAN read shared session, CANNOT write.
    const viewerShared = aclStore.savePrincipal({
      displayName: 'Shared Viewer',
      preset: 'viewer',
      bots: { grants: { 'bot-prj': 'read_only' } },
      projects: {
        grants: { [projectId]: 'view_only' },
        scopes: { [projectId]: { conversationMode: 'shared' } },
      },
    });
    assert.equal(canAccessSession(viewerShared, 'read_only', ownerBotSess, { store, botId: 'bot-prj' }), true);
    assert.equal(canWriteSession(viewerShared, 'read_only', ownerBotSess, { store, botId: 'bot-prj' }), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});
