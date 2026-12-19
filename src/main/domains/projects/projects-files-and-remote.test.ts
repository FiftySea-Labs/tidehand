import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRemoteActionContract } from '@tidehand/remote-protocol';
import type { Data, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import {
  createRemoteAclEnforcer,
  createRemoteAclStore,
  OWNER_PRINCIPAL_ID,
  principalSecurityDigest,
  projectEffectiveAcl,
} from '../../remote/acl';
import { projectRemoteResult } from '../../remote/projector';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';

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

    // Owner run DOES inherit project rootPath
    const ownerRun = {
      id: 'run-owner-1',
      status: 'running',
      request: {
        executor: { kind: 'bot', id: 'bot-shared' },
        origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID },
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
