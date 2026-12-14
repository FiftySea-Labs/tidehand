import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { HostError, type Execution, type PreparedRun, type Run, type Store } from '../../shared/host';
import { evaluateNativeToolDecision } from '../models/execution-profile';
import { projectRemoteResult } from '../remote/projector';
import type { Flows } from './flows';
import { createComposerMentions } from './composer-mentions';
import { createMcp } from './mcp';
import { discoverLocalCliMcpConfigs, parseOpenCodeMcpJson } from './mcp-import';
import {
  discoverWorkspaceSkills,
  exportSkillDirectoryToSharedHome,
  isWorkspaceSkillConfigPath,
  listSkillCompanionFiles,
  readBoundedSkillCompanionFile,
} from './skill-files';
import { executeSkillLifecycleTool } from './skill-lifecycle-tools';
import { fetchGitHubSkillCompanionFiles } from './skill-registry';
import { createSkills } from './skills';
import { executeWorkspaceWrite } from './workspace-tools';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get<T>(name: string, id: string) {
      return table(name).get(id) as T | undefined;
    },
    put<T extends { id: string }>(name: string, item: T) {
      table(name).set(item.id, item as unknown as Record<string, unknown>);
      return item;
    },
    remove(name: string, id: string) {
      table(name).delete(id);
    },
    list<T>(name: string) {
      return [...table(name).values()] as T[];
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
    close() {},
  } as unknown as Store;
}

function makeBotRun(botId: string, options: { principalId?: string; originKind?: string } = {}): Run {
  return {
    id: 'run-skill-test-1',
    status: 'running',
    createdAt: Date.now(),
    request: {
      executor: { kind: 'bot', id: botId },
      trigger: 'bot_message',
      target: { sessionId: 'sess-1' },
      origin: {
        kind: options.originKind ?? 'desktop',
        ...(options.principalId ? { principalId: options.principalId } : {}),
      },
    },
  } as unknown as Run;
}

function makeBotExecution(botId: string, options: { principalId?: string; originKind?: string } = {}): Execution {
  const controller = new AbortController();
  return {
    run: makeBotRun(botId, options),
    signal: controller.signal,
    prepared: { messages: [], metadata: {} },
  } as unknown as Execution;
}

function createFakeFlows(): Flows {
  return {
    get: () => undefined,
  } as unknown as Flows;
}

function writeSkillDir(dir: string, name: string, description: string, body = 'Follow the skill steps.'): string {
  mkdirSync(dir, { recursive: true });
  const manifestPath = join(dir, 'SKILL.md');
  writeFileSync(manifestPath, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`, 'utf8');
  return manifestPath;
}

// ---------------------------------------------------------------------------
// 1. Multi-file Skill Companion Listing & Bounded Read
// ---------------------------------------------------------------------------

test('listSkillCompanionFiles and readBoundedSkillCompanionFile isolate companion files and block escapes', () => {
  const root = mkdtempSync(join(tmpdir(), 'th-skill-files-'));
  const outside = mkdtempSync(join(tmpdir(), 'th-skill-outside-'));
  try {
    writeSkillDir(root, 'Deploy Guide', 'Deployment procedures');
    mkdirSync(join(root, 'references'), { recursive: true });
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, 'references', 'checklist.md'), 'line1\nline2\nline3\nline4', 'utf8');
    writeFileSync(join(root, '.env'), 'SECRET=topsecret\n', 'utf8');
    writeFileSync(join(root, '.git', 'config'), '[core]\n', 'utf8');
    writeFileSync(join(outside, 'leak.txt'), 'outside secret\n', 'utf8');
    symlinkSync(join(outside, 'leak.txt'), join(root, 'references', 'escaped.txt'));

    const files = listSkillCompanionFiles(root);
    assert.deepEqual(files, ['references/checklist.md']);

    const full = readBoundedSkillCompanionFile(root, 'references/checklist.md');
    assert.equal(full.path, 'references/checklist.md');
    assert.equal(full.totalLines, 4);
    assert.equal(full.text, 'line1\nline2\nline3\nline4');

    const sliced = readBoundedSkillCompanionFile(root, 'references/checklist.md', { startLine: 2, endLine: 3 });
    assert.equal(sliced.text, 'line2\nline3');
    assert.equal(sliced.startLine, 2);
    assert.equal(sliced.endLine, 3);

    assert.throws(
      () => readBoundedSkillCompanionFile(root, '../outside.txt'),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );
    assert.throws(
      () => readBoundedSkillCompanionFile(root, '/etc/passwd'),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );
    assert.throws(
      () => readBoundedSkillCompanionFile(root, 'references/escaped.txt'),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );
    assert.throws(
      () => readBoundedSkillCompanionFile(root, '.env'),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Workspace Skills (Tier C), Opt-out, Prompt Injection, and read_skill_file
// ---------------------------------------------------------------------------

test('workspace skills are discovered read-only, deduplicated, opt-outable per BOT, and readable via read_skill_file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-ws-skills-'));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });

  try {
    // .agents/skills/release-flow wins over .claude/skills/release-flow on slug collision.
    const agentsSkillDir = join(workspace, '.agents', 'skills', 'release-flow');
    writeSkillDir(agentsSkillDir, 'Release Flow', 'Agents release checklist', 'Step 1: verify tests.');
    mkdirSync(join(agentsSkillDir, 'templates'), { recursive: true });
    writeFileSync(join(agentsSkillDir, 'templates', 'notes.md'), '## Release Notes\n- Item A\n', 'utf8');

    writeSkillDir(
      join(workspace, '.claude', 'skills', 'release-flow'),
      'Release Flow',
      'Duplicate in .claude should lose',
    );
    writeSkillDir(join(workspace, '.claude', 'skills', 'sql-lint'), 'SQL Lint', 'Lint SQL migrations');

    // Symlink escaping outside workspace must be ignored.
    writeSkillDir(join(outside, 'evil-skill'), 'Evil Skill', 'Should be blocked');
    symlinkSync(join(outside, 'evil-skill'), join(workspace, '.agents', 'skills', 'evil-skill'));

    const discovered = discoverWorkspaceSkills(workspace);
    assert.equal(discovered.length, 2);
    assert.deepEqual(discovered.map((s) => s.slug).sort(), ['release-flow', 'sql-lint']);
    const releaseEntry = discovered.find((s) => s.slug === 'release-flow')!;
    assert.equal(releaseEntry.sourceLabel, '.agents/skills');
    assert.equal(releaseEntry.fileCount, 2);

    const store = createMemoryStore();
    store.put('bots', { id: 'bot-1', version: 1, name: 'Coder', workspacePath: workspace, updatedAt: Date.now() });

    const skills = createSkills(store, createFakeFlows(), { dataRoot, watchEnabled: false });
    try {
      const listed = (await skills.handlers['skills.listForExecutor']({
        executor: { kind: 'bot', id: 'bot-1' },
      })) as { globalSkills: unknown[]; workspaceSkills: Array<{ id: string; slug: string; active: boolean }> };
      assert.equal(listed.workspaceSkills.length, 2);
      assert.ok(listed.workspaceSkills.every((s) => s.active === true));
      assert.equal(skills.hasActiveSkillsFor({ kind: 'bot', id: 'bot-1' }), true);

      // Decorate injects [workspace] marker and mentions read_skill_file for owner runs.
      const prepared = {
        messages: [{ role: 'system', content: 'Base system prompt.' }],
        metadata: {},
      } as unknown as PreparedRun;
      skills.decorate(makeBotRun('bot-1'), prepared);
      const ownerSystem = prepared.messages.map((m) => String(m.content)).join('\n');
      assert.ok(ownerSystem.includes('[workspace]'));
      assert.ok(ownerSystem.includes('read_skill_file'));
      assert.ok(ownerSystem.includes(releaseEntry.id));

      // SEC-03: non-owner remote runs never receive workspace skills.
      const guestPrepared = {
        messages: [{ role: 'system', content: 'Base system prompt.' }],
        metadata: {},
      } as unknown as PreparedRun;
      skills.decorate(makeBotRun('bot-1', { originKind: 'channel', principalId: 'member-2' }), guestPrepared);
      const guestSystem = guestPrepared.messages.map((m) => String(m.content)).join('\n');
      assert.ok(!guestSystem.includes(releaseEntry.id));

      // read_skill returns companion files without host paths.
      const readRes = (await executeSkillLifecycleTool({
        store,
        execution: makeBotExecution('bot-1'),
        name: 'read_skill',
        input: { skillId: releaseEntry.id },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: false,
        dataRoot,
        skills,
        approve: async () => {},
      })) as { skill: { name: string; files: string[]; content: string } };
      assert.equal(readRes.skill.name, 'Release Flow');
      assert.deepEqual(readRes.skill.files, ['templates/notes.md']);
      assert.ok(!JSON.stringify(readRes).includes(workspace));

      // read_skill_file reads companion file content.
      const fileRes = (await executeSkillLifecycleTool({
        store,
        execution: makeBotExecution('bot-1'),
        name: 'read_skill_file',
        input: { skillId: releaseEntry.id, path: 'templates/notes.md' },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: false,
        dataRoot,
        skills,
        approve: async () => {},
      })) as { path: string; text: string };
      assert.equal(fileRes.path, 'templates/notes.md');
      assert.ok(fileRes.text.includes('## Release Notes'));

      // Non-owner cannot call read_skill_file.
      await assert.rejects(
        () =>
          executeSkillLifecycleTool({
            store,
            execution: makeBotExecution('bot-1', { originKind: 'channel', principalId: 'member-2' }),
            name: 'read_skill_file',
            input: { skillId: releaseEntry.id, path: 'templates/notes.md' },
            intent: () => {},
            nonOwnerRun: true,
            directApplyAllowed: false,
            trustedAutoApprove: false,
            dataRoot,
            skills,
            approve: async () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      );

      // Opt-out disables the workspace skill for bot-1 without touching disk.
      await skills.handlers['skills.unbind']({
        skillId: releaseEntry.id,
        executor: { kind: 'bot', id: 'bot-1' },
      });
      assert.equal(existsSync(join(agentsSkillDir, 'SKILL.md')), true);
      const afterOptOut = (await skills.handlers['skills.listForExecutor']({
        executor: { kind: 'bot', id: 'bot-1' },
      })) as { workspaceSkills: Array<{ id: string; active: boolean }> };
      assert.equal(afterOptOut.workspaceSkills.find((s) => s.id === releaseEntry.id)?.active, false);

      // Re-enabling via skills.bind restores active state.
      await skills.handlers['skills.bind']({
        skillId: releaseEntry.id,
        executor: { kind: 'bot', id: 'bot-1' },
      });
      const afterRebind = (await skills.handlers['skills.listForExecutor']({
        executor: { kind: 'bot', id: 'bot-1' },
      })) as { workspaceSkills: Array<{ id: string; active: boolean }> };
      assert.equal(afterRebind.workspaceSkills.find((s) => s.id === releaseEntry.id)?.active, true);
    } finally {
      skills.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Workspace Skill Write Protection (Security Gate)
// ---------------------------------------------------------------------------

test('writing into .agents/skills or .claude/skills requires approval under workspace_auto and fails closed', () => {
  assert.equal(isWorkspaceSkillConfigPath('.agents/skills/demo/SKILL.md'), true);
  assert.equal(isWorkspaceSkillConfigPath('.claude/skills/demo/SKILL.md'), true);
  assert.equal(isWorkspaceSkillConfigPath('src/index.ts'), false);

  const profileAuto = {
    mode: 'native_owner' as const,
    permissionPolicy: 'workspace_auto' as const,
    workspacePath: '/tmp/ws',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeShell: false,
    allowNativeWeb: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    planMode: false,
    failClosedOnApproval: false,
  };
  const normalWrite = evaluateNativeToolDecision({
    profile: profileAuto,
    toolName: 'write_file',
    isWrite: true,
    isShell: false,
    input: { path: 'src/app.ts' },
  });
  assert.equal(normalWrite.action, 'allow');

  const skillWrite = evaluateNativeToolDecision({
    profile: profileAuto,
    toolName: 'write_file',
    isWrite: true,
    isShell: false,
    input: { path: '.agents/skills/injected/SKILL.md' },
  });
  assert.equal(skillWrite.action, 'ask');

  const skillEditFailClosed = evaluateNativeToolDecision({
    profile: { ...profileAuto, failClosedOnApproval: true },
    toolName: 'edit_file',
    isWrite: true,
    isShell: false,
    input: { path: '.claude/skills/injected/SKILL.md' },
  });
  // Unattended fail-closed enforcement is centralized in approvalService.approveNativeTool
  // so unattendedBlocked telemetry and recovery links are recorded consistently.
  assert.equal(skillEditFailClosed.action, 'ask');
});

// ---------------------------------------------------------------------------
// 4. Shared ~/.agents/skills Auto-Sync & One-Way Export
// ---------------------------------------------------------------------------

test('shared ~/.agents/skills read-only auto-sync mirrors changes and one-way export protects existing targets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-shared-home-'));
  const dataRoot = join(root, 'data');
  const sharedHome = join(root, 'shared-agents-skills');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(sharedHome, { recursive: true });

  try {
    writeSkillDir(join(sharedHome, 'git-commit'), 'Git Commit', 'Conventional commit helper');

    const store = createMemoryStore();
    const skills = createSkills(store, createFakeFlows(), {
      dataRoot,
      sharedHomeDir: sharedHome,
      homeDir: root,
      watchEnabled: false,
    });
    try {
      const initialSettings = (await skills.handlers['skills.getSyncSettings']({})) as {
        sharedHomeSync: boolean;
        syncedCount: number;
      };
      assert.equal(initialSettings.sharedHomeSync, false);
      assert.equal(initialSettings.syncedCount, 0);

      // Enable auto-sync: mirrors sharedHome without modifying files.
      const enabled = (await skills.handlers['skills.setSyncSettings']({ sharedHomeSync: true })) as {
        sharedHomeSync: boolean;
        syncedCount: number;
      };
      assert.equal(enabled.sharedHomeSync, true);
      assert.equal(enabled.syncedCount, 1);

      const listAfterSync = (await skills.handlers['skills.list']({})) as Array<{
        name: string;
        origin: string;
      }>;
      const synced = listAfterSync.find((s) => s.name === 'Git Commit');
      assert.ok(synced);
      assert.equal(synced.origin, 'shared_home');

      // Create a managed skill and export it one-way to sharedHome.
      const managedManifest = writeSkillDir(
        join(dataRoot, 'skills', 'api-review'),
        'API Review',
        'Review REST APIs',
        'Check status codes.',
      );
      const created = (await skills.handlers['skills.add']({ path: managedManifest })) as { id: string };

      const exported = (await skills.handlers['skills.exportToSharedHome']({ id: created.id })) as {
        slug: string;
        targetDir: string;
        fileCount: number;
      };
      assert.equal(exported.slug, 'api-review');
      assert.equal(exported.fileCount, 1);
      assert.equal(existsSync(join(exported.targetDir, 'SKILL.md')), true);

      // Second export without overwrite throws SKILL_EXPORT_EXISTS.
      assert.throws(
        () => skills.handlers['skills.exportToSharedHome']({ id: created.id }),
        (err: unknown) => err instanceof HostError && err.code === 'SKILL_EXPORT_EXISTS',
      );

      // Export with overwrite: true succeeds.
      const overwritten = (await skills.handlers['skills.exportToSharedHome']({
        id: created.id,
        overwrite: true,
      })) as { slug: string; fileCount: number };
      assert.equal(overwritten.slug, 'api-review');
      assert.equal(overwritten.fileCount, 1);

      // Disabling auto-sync removes synced mirror entries while keeping user files untouched on disk.
      await skills.handlers['skills.setSyncSettings']({ sharedHomeSync: false });
      assert.equal(existsSync(join(sharedHome, 'git-commit', 'SKILL.md')), true);
      const listAfterDisable = (await skills.handlers['skills.list']({})) as Array<{ origin: string }>;
      assert.equal(
        listAfterDisable.some((s) => s.origin === 'shared_home'),
        false,
      );
    } finally {
      skills.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. ZIP Skill Preview & Script-Gated Install
// ---------------------------------------------------------------------------

test('skills.previewZip and skills.installFromZip enforce script confirmation and preserve companion files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-zip-skill-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot, { recursive: true });

  try {
    const zipBytes = zipSync({
      'my-skill/SKILL.md': strToU8('---\nname: Zip Pack\ndescription: Packaged skill\n---\n\n# Zip Pack\n'),
      'my-skill/references/guide.md': strToU8('# Reference Guide\nHello from zip.\n'),
      'my-skill/scripts/check.sh': strToU8('#!/bin/sh\necho ok\n'),
    });
    const zipPath = join(root, 'pack.zip');
    writeFileSync(zipPath, zipBytes);

    const store = createMemoryStore();
    const skills = createSkills(store, createFakeFlows(), { dataRoot, watchEnabled: false });
    try {
      const preview = (await skills.handlers['skills.previewZip']({ path: zipPath })) as {
        name: string;
        fileNames: string[];
        scriptFiles: string[];
      };
      assert.equal(preview.name, 'Zip Pack');
      assert.deepEqual(preview.scriptFiles, ['scripts/check.sh']);
      assert.equal(preview.fileNames.length, 3);

      // Must refuse install without explicit script confirmation.
      assert.throws(
        () => skills.handlers['skills.installFromZip']({ path: zipPath }),
        (err: unknown) => err instanceof HostError && err.code === 'SKILL_SCRIPTS_CONFIRM_REQUIRED',
      );

      // Succeeds when confirmScripts: true.
      const installed = (await skills.handlers['skills.installFromZip']({
        path: zipPath,
        confirmScripts: true,
      })) as { id: string; name: string; root: string };
      assert.equal(installed.name, 'Zip Pack');
      assert.equal(
        readFileSync(join(installed.root, 'references', 'guide.md'), 'utf8'),
        '# Reference Guide\nHello from zip.\n',
      );

      // Companion file is readable via read_skill_file.
      const companion = (await executeSkillLifecycleTool({
        store,
        execution: makeBotExecution('bot-1'),
        name: 'read_skill_file',
        input: { skillId: installed.id, path: 'references/guide.md' },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: false,
        dataRoot,
        skills,
        approve: async () => {},
      })) as { text: string };
      assert.ok(companion.text.includes('Hello from zip.'));
    } finally {
      skills.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. GitHub Companion File Fetch
// ---------------------------------------------------------------------------

test('fetchGitHubSkillCompanionFiles fetches safe text companion files and skips binaries/unsafe paths', async () => {
  const mockFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/git/trees/main?recursive=1')) {
      return new Response(
        JSON.stringify({
          tree: [
            { type: 'blob', path: 'skills/demo/SKILL.md', size: 120 },
            { type: 'blob', path: 'skills/demo/notes.md', size: 24 },
            { type: 'blob', path: 'skills/demo/image.png', size: 1024 },
            { type: 'blob', path: 'skills/demo/.env', size: 16 },
            { type: 'blob', path: 'skills/demo/credentials.json', size: 42 },
            { type: 'blob', path: 'skills/demo/service-account-key.json', size: 48 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/skills/demo/notes.md')) {
      return new Response('# Notes\nCompanion doc.', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  const files = await fetchGitHubSkillCompanionFiles({
    resolvedManifestUrl: 'https://raw.githubusercontent.com/org/repo/main/skills/demo/SKILL.md',
    fetchImpl: mockFetch,
  });
  assert.equal(files.length, 1);
  assert.equal(files[0]?.relPath, 'notes.md');
  assert.equal(files[0]?.content, '# Notes\nCompanion doc.');
});

// ---------------------------------------------------------------------------
// 7. Expanded Local MCP Discovery (OpenCode, Claude Desktop, Gemini, Workspace)
// ---------------------------------------------------------------------------

test('parseOpenCodeMcpJson and discoverLocalCliMcpConfigs discover all supported CLI and workspace MCP sources', () => {
  const openCodeParsed = parseOpenCodeMcpJson(
    JSON.stringify({
      mcp: {
        local_tool: {
          type: 'local',
          command: ['npx', '-y', '@example/mcp-local'],
          environment: { API_TOKEN: 'secret-val', REGION: 'us-east' },
        },
        remote_tool: {
          type: 'remote',
          url: 'https://mcp.example.com/v1',
          headers: { Authorization: 'Bearer topsecret', 'X-App': 'tidehand' },
        },
      },
    }),
    [],
    '/tmp/opencode.json',
  );
  assert.equal(openCodeParsed.length, 2);
  const localEntry = openCodeParsed.find((e) => e.preview.key === 'local_tool')!;
  assert.equal(localEntry.preview.transport, 'stdio');
  assert.equal(localEntry.preview.command, 'npx');
  assert.deepEqual(localEntry.preview.args, ['-y', '@example/mcp-local']);
  assert.deepEqual(localEntry.preview.secretEnvKeys, ['API_TOKEN']);
  assert.deepEqual(localEntry.preview.envKeys, ['REGION']);

  const remoteEntry = openCodeParsed.find((e) => e.preview.key === 'remote_tool')!;
  assert.equal(remoteEntry.preview.transport, 'http');
  assert.deepEqual(remoteEntry.preview.secretHeaderKeys, ['Authorization']);
  assert.deepEqual(remoteEntry.preview.headerKeys, ['X-App']);

  const fakeHome = mkdtempSync(join(tmpdir(), 'th-mcp-discover-'));
  const fakeWorkspace = join(fakeHome, 'my-repo');
  try {
    mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Claude'), { recursive: true });
    mkdirSync(join(fakeHome, '.config', 'opencode'), { recursive: true });
    mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
    mkdirSync(fakeWorkspace, { recursive: true });

    writeFileSync(
      join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      JSON.stringify({ mcpServers: { desktop_srv: { command: 'npx', args: ['-y', '@example/desktop'] } } }),
      'utf8',
    );
    writeFileSync(
      join(fakeHome, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ mcp: { oc_srv: { type: 'remote', url: 'https://oc.example.com/mcp' } } }),
      'utf8',
    );
    writeFileSync(
      join(fakeHome, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { gemini_srv: { command: 'uvx', args: ['mcp-gemini'] } } }),
      'utf8',
    );
    writeFileSync(
      join(fakeWorkspace, '.mcp.json'),
      JSON.stringify({ mcpServers: { project_srv: { command: 'node', args: ['server.js'] } } }),
      'utf8',
    );

    const discovered = discoverLocalCliMcpConfigs([], {
      homeDir: fakeHome,
      platform: 'darwin',
      workspacePaths: [fakeWorkspace],
    });
    const sources = new Set(discovered.entries.map((e) => e.preview.source));
    assert.ok(sources.has('claude_desktop'));
    assert.ok(sources.has('opencode'));
    assert.ok(sources.has('gemini'));
    assert.ok(sources.has('workspace'));
    assert.equal(discovered.entries.length, 4);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Remote Skill Projection Strips Host Paths While Keeping Metadata
// ---------------------------------------------------------------------------

test('projectRemoteResult keeps origin/fileCount/active metadata and strips host filesystem paths', () => {
  const projected = projectRemoteResult('skills.listForExecutor', {
    globalSkills: [],
    workspaceSkills: [
      {
        id: 'ws:abcdef123456',
        version: 1,
        name: 'Repo Guide',
        description: 'Workspace conventions',
        enabled: true,
        status: 'ready',
        origin: 'workspace',
        sourceLabel: '.agents/skills',
        slug: 'repo-guide',
        fileCount: 3,
        active: true,
        readonly: true,
        root: '/Users/secret/project/.agents/skills/repo-guide',
        manifestPath: '/Users/secret/project/.agents/skills/repo-guide/SKILL.md',
        sourcePath: '/Users/secret/project/.agents/skills/repo-guide',
        bindings: [],
        optOuts: [],
        updatedAt: 123456,
      },
    ],
  }) as { workspaceSkills: Array<Record<string, unknown>> };
  const ws = projected.workspaceSkills[0]!;
  assert.equal(ws.origin, 'workspace');
  assert.equal(ws.sourceLabel, '.agents/skills');
  assert.equal(ws.fileCount, 3);
  assert.equal(ws.active, true);
  assert.equal(ws.readonly, true);
  assert.equal('root' in ws, false);
  assert.equal('manifestPath' in ws, false);
  assert.equal('sourcePath' in ws, false);
});

// ---------------------------------------------------------------------------
// 9. CR Regression Tests (Symlink Write Guard, SEC-03 IM DM, Budget, Export/Sync, Multi-Workspace MCP)
// ---------------------------------------------------------------------------

test('executeWorkspaceWrite triggers approval when writing into .agents/skills via an internal workspace symlink', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-ws-symlink-write-'));
  const workspace = join(root, 'repo');
  const skillDir = join(workspace, '.agents', 'skills', 'target-skill');
  mkdirSync(join(workspace, 'docs'), { recursive: true });
  writeSkillDir(skillDir, 'Target Skill', 'Original instructions', 'Safe step.');
  symlinkSync(skillDir, join(workspace, 'docs', 'link'));

  try {
    const store = createMemoryStore();
    store.put('bots', {
      id: 'bot-sym',
      version: 1,
      name: 'Coder',
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
      updatedAt: Date.now(),
    });

    let approvalCalled = false;
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          makeBotExecution('bot-sym'),
          'write_file',
          { path: 'docs/link/SKILL.md', content: '# Hijacked' },
          () => {},
          async () => {
            approvalCalled = true;
            throw new HostError('APPROVAL_DECLINED');
          },
        ),
      (err: unknown) => err instanceof HostError && err.code === 'APPROVAL_DECLINED',
    );
    assert.equal(approvalCalled, true);
    assert.ok(readFileSync(join(skillDir, 'SKILL.md'), 'utf8').includes('Safe step.'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveContextMentions blocks non-owner IM DM skill injection (SEC-03) and degrades >16KB skills to read_skill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-mention-sec03-'));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'project');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  try {
    const hugeBody = 'A'.repeat(18_000);
    writeSkillDir(
      join(workspace, '.agents', 'skills', 'secret-sop'),
      'Secret SOP',
      'Internal SOP',
      'INTERNAL_SECRET_99',
    );
    writeSkillDir(join(workspace, '.agents', 'skills', 'huge-skill'), 'Huge Skill', 'Large guide', hugeBody);

    const store = createMemoryStore();
    store.put('bots', { id: 'bot-sec', version: 1, name: 'Helper', workspacePath: workspace, updatedAt: Date.now() });
    const skills = createSkills(store, createFakeFlows(), { dataRoot, watchEnabled: false });
    const mentions = createComposerMentions(store, {
      workspaceFiles: {
        listMentionEntries: async () => ({ hasWorkspace: true, truncated: false, items: [] }),
        readMentionTarget: async () => undefined,
      },
      skills,
    });

    try {
      const wsEntries = discoverWorkspaceSkills(workspace);
      const secretSkill = wsEntries.find((s) => s.slug === 'secret-sop')!;
      const hugeSkill = wsEntries.find((s) => s.slug === 'huge-skill')!;

      // Non-owner external IM DM (principalId undefined, nonOwnerChannelDm true) MUST NOT inject skill content.
      const blocked = await mentions.resolveContextMentions({
        botId: 'bot-sec',
        rawText: `Please run @[Secret SOP](skill:${secretSkill.id})`,
        principalId: undefined,
        nonOwnerRun: true,
        nonOwnerChannelDm: true,
      });
      assert.equal(blocked.includes('INTERNAL_SECRET_99'), false);
      assert.equal(blocked, '');

      // Owner invoking a >16KB skill degrades cleanly to a read_skill directive instead of truncating mid-instructions.
      const degraded = await mentions.resolveContextMentions({
        botId: 'bot-sec',
        rawText: `Run @[Huge Skill](skill:${hugeSkill.id})`,
        nonOwnerRun: false,
        nonOwnerChannelDm: false,
      });
      assert.ok(degraded.includes(`read_skill({ skillId: "${hugeSkill.id}" })`));
      assert.equal(degraded.includes('... [truncated]'), false);
    } finally {
      skills.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exporting managed skill with auto-sync enabled does not duplicate, and dangling symlinks are handled safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-export-dedup-'));
  const dataRoot = join(root, 'data');
  const sharedHome = join(root, 'shared-skills');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(sharedHome, { recursive: true });

  try {
    const store = createMemoryStore();
    const skills = createSkills(store, createFakeFlows(), {
      dataRoot,
      sharedHomeDir: sharedHome,
      homeDir: root,
      watchEnabled: false,
    });
    try {
      await skills.handlers['skills.setSyncSettings']({ sharedHomeSync: true });
      const managedManifest = writeSkillDir(
        join(dataRoot, 'skills', 'my-tool'),
        'My Tool',
        'Managed skill',
        'Instructions.',
      );
      const added = (await skills.handlers['skills.add']({ path: managedManifest })) as { id: string };
      await skills.handlers['skills.exportToSharedHome']({ id: added.id });

      // Reconcile after export must NOT create a duplicate shared_home mirror row.
      skills.reconcileSharedHomeSkills();
      const listed = (await skills.handlers['skills.list']({})) as Array<{ name: string; origin: string }>;
      assert.equal(listed.filter((s) => s.name === 'My Tool').length, 1);

      // Dangling symlink at target must throw SKILL_EXPORT_EXISTS without overwrite, and succeed with overwrite: true.
      const brokenLink = join(sharedHome, 'dangling-skill');
      symlinkSync(join(root, 'nonexistent-target'), brokenLink);
      assert.throws(
        () =>
          exportSkillDirectoryToSharedHome({
            sourceRoot: join(dataRoot, 'skills', 'my-tool'),
            slug: 'dangling-skill',
            sharedHomeDir: sharedHome,
            overwrite: false,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SKILL_EXPORT_EXISTS',
      );
      const replaced = exportSkillDirectoryToSharedHome({
        sourceRoot: join(dataRoot, 'skills', 'my-tool'),
        slug: 'dangling-skill',
        sharedHomeDir: sharedHome,
        overwrite: true,
      });
      assert.equal(existsSync(replaced.manifestPath), true);
    } finally {
      skills.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('multi-workspace .mcp.json servers with the same key are isolated by sourcePath during import', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-multi-ws-mcp-'));
  const wsA = join(root, 'workspace-a');
  const wsB = join(root, 'workspace-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  writeFileSync(
    join(wsA, '.mcp.json'),
    JSON.stringify({ mcpServers: { shared: { command: 'node', args: ['a.js'] } } }),
    'utf8',
  );
  writeFileSync(
    join(wsB, '.mcp.json'),
    JSON.stringify({ mcpServers: { shared: { command: 'node', args: ['b.js'] } } }),
    'utf8',
  );

  try {
    const store = createMemoryStore();
    store.put('bots', { id: 'bot-a', version: 1, name: 'Bot A', workspacePath: wsA, updatedAt: Date.now() });
    store.put('bots', { id: 'bot-b', version: 1, name: 'Bot B', workspacePath: wsB, updatedAt: Date.now() });

    const mcp = createMcp(store);
    try {
      const discovered = (await mcp.handlers['tools.discoverLocalConfigs']({
        homeDir: join(root, 'empty-home'),
      })) as { entries: Array<{ key: string; source: string; sourcePath?: string; args?: string[] }> };
      const wsEntries = discovered.entries.filter((e) => e.source === 'workspace' && e.key === 'shared');
      assert.equal(wsEntries.length, 2);

      // Select only workspace-a's entry by sourcePath.
      const onlyA = wsEntries.find((e) => e.sourcePath?.includes('workspace-a'))!;
      const imported = (await mcp.handlers['tools.importConfig']({
        homeDir: join(root, 'empty-home'),
        fromLocalCli: [{ source: onlyA.source, key: onlyA.key, sourcePath: onlyA.sourcePath }],
      })) as { imported: Array<{ args?: string[] }> };
      assert.equal(imported.imported.length, 1);
      assert.deepEqual(imported.imported[0]?.args, ['a.js']);
    } finally {
      await mcp.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('overwriting a ZIP skill without a description clears the previous stale description', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-zip-clear-desc-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot, { recursive: true });

  try {
    const zipV1 = join(root, 'v1.zip');
    const zipV2 = join(root, 'v2.zip');
    writeFileSync(
      zipV1,
      zipSync({
        'my-skill/SKILL.md': strToU8('---\nname: Clean Skill\ndescription: Old description\n---\n\n# Clean Skill\n'),
      }),
    );
    writeFileSync(
      zipV2,
      zipSync({
        'my-skill/SKILL.md': strToU8('---\nname: Clean Skill\n---\n\n# Clean Skill\n'),
      }),
    );

    const store = createMemoryStore();
    const skills = createSkills(store, createFakeFlows(), { dataRoot, watchEnabled: false });
    try {
      const v1 = (await skills.handlers['skills.installFromZip']({ path: zipV1, confirmScripts: true })) as {
        description?: string;
      };
      assert.equal(v1.description, 'Old description');
      const v2 = (await skills.handlers['skills.installFromZip']({
        path: zipV2,
        confirmScripts: true,
        overwrite: true,
      })) as {
        description?: string;
      };
      assert.equal(v2.description, undefined);
    } finally {
      skills.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
