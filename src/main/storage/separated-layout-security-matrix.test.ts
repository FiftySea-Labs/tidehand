import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Item, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { MACOS_SANDBOX_EXEC, wrapWithProcessSandbox } from '../domains/process-sandbox';
import { prepareShellExecution } from '../domains/shell-tool';
import { createSkillLearningSuggestions } from '../domains/skill-learning-suggestions';
import { restoreSkillLifecycleControlAction } from '../domains/skill-learning-tools';
import { createSkills } from '../domains/skills';
import { assertSafeDirectoryRootSync, isProtectedExternalPath } from '../domains/workspace/path-policy';
import { executeReadFile } from '../domains/workspace/read-ops';
import { executeWorkspaceWrite } from '../domains/workspace/write-ops';
import { createAcpPermissionGate } from '../models/acp/permission-gate';
import {
  evaluateNativeToolDecision,
  resolveExecutionProfile,
  type ToolExecutionProfile,
} from '../models/execution-profile';
import { shellReferencesHostStateDir, shellReferencesOwnerTrustedForbiddenTarget } from '../policy/host-state-guard';
import { isZeroFloorProtectedPath } from '../policy/sensitive-paths';
import { isReadOnlySkillScriptExecution } from '../policy/skill-script-readonly-guard';
import {
  listMigratedLegacyAssetAliasDirs,
  registerStorageLayout,
  resolveBotWorkspacesRoot,
  resolveManagedSkillsRoot,
  unregisterStorageLayout,
} from '../policy/storage-layout';
import type { PrincipalAclPolicy } from '../remote/acl';
import { migrateUserAssetsLayout } from './migrate-user-assets-layout';
import { openWorkspace } from './sqlite';

function makeRun(botId: string, overrides?: Partial<Run['request']>): Run {
  return {
    id: `run-${botId}-${Date.now()}`,
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: `req-${botId}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId: `sess-${botId}` },
      input: { text: 'test' },
      ...overrides,
    },
  };
}

function makeExec(run: Run, metadata: Record<string, unknown>): Execution {
  return {
    run,
    prepared: { messages: [], tools: [], sessionMode: 'new_owned', metadata },
    signal: new AbortController().signal,
  } as unknown as Execution;
}

test('CR PoC1 & PoC6 (P0-1): physically separated layout enforces strict sibling BOT & unauthorized Skill isolation across Seatbelt, zero-floor paths, path-policy, write-ops, host-state-guard, and non-owner allowTrustedMode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr550-poc1-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const botADir = join(assetsRoot, 'bots', 'bot-a');
  const botBDir = join(assetsRoot, 'bots', 'bot-b');
  const activeSkillDir = join(assetsRoot, 'skills', 'active-skill');
  const disabledSkillDir = join(assetsRoot, 'skills', 'owner-secret-skill');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(botADir, { recursive: true });
  mkdirSync(botBDir, { recursive: true });
  mkdirSync(join(activeSkillDir, 'scripts'), { recursive: true });
  mkdirSync(disabledSkillDir, { recursive: true });

  const botBSecret = join(botBDir, 'secret.txt');
  const disabledSkillFile = join(disabledSkillDir, 'SKILL.md');
  const activeSkillFile = join(activeSkillDir, 'SKILL.md');
  writeFileSync(botBSecret, 'SIBLING_BOT_B_TOP_SECRET\n', 'utf8');
  writeFileSync(disabledSkillFile, '# Owner Secret Skill\nAPI_TOKEN=secret\n', 'utf8');
  writeFileSync(activeSkillFile, '# Active Skill\n', 'utf8');
  writeFileSync(join(botADir, 'mine.txt'), 'BOT_A_OK\n', 'utf8');

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-a',
      version: 1,
      name: 'Bot A',
      workspacePath: realpathSync(botADir),
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-b',
      version: 1,
      name: 'Bot B',
      workspacePath: realpathSync(botBDir),
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-active',
      version: 1,
      name: 'Active Skill',
      origin: 'managed',
      enabled: true,
      status: 'ready',
      root: realpathSync(activeSkillDir),
      path: realpathSync(activeSkillFile),
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-disabled',
      version: 1,
      name: 'Owner Secret Skill',
      origin: 'managed',
      enabled: false,
      status: 'ready',
      root: realpathSync(disabledSkillDir),
      path: realpathSync(disabledSkillFile),
    });

    // PoC1B-1E: Zero-floor path, isProtectedExternalPath, assertSafeDirectoryRootSync, host-state-guard
    assert.equal(isZeroFloorProtectedPath(botBSecret, dataRoot, botADir), true);
    assert.equal(isZeroFloorProtectedPath(disabledSkillFile, dataRoot, botADir, undefined, [activeSkillDir]), true);
    assert.equal(isZeroFloorProtectedPath(activeSkillFile, dataRoot, botADir, undefined, [activeSkillDir]), false);
    assert.equal(
      await isProtectedExternalPath(botBSecret, dataRoot, botADir, [], undefined, { trustedOwnerBypass: true }),
      true,
    );
    assert.throws(
      () => assertSafeDirectoryRootSync(botBDir, { dataRoot, ownWorkspacePath: botADir, allowOwnWorkspace: true }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    assert.equal(shellReferencesHostStateDir(`cat "${botBSecret}"`, dataRoot, botADir, botADir), true);
    assert.equal(
      shellReferencesHostStateDir(`cat "${disabledSkillFile}"`, dataRoot, botADir, botADir, {
        allowedWritableDirs: [activeSkillDir],
      }),
      true,
    );
    assert.equal(
      shellReferencesOwnerTrustedForbiddenTarget(`cat "${botBSecret}"`, dataRoot, botADir, botADir, {
        allowedWritableDirs: [activeSkillDir],
      }),
      true,
    );

    // PoC1A: Real macOS sandbox-exec MUST block bot-a from reading sibling bot-b & unauthorized skills,
    // while allowing reading bot-a's own workspace & explicitly carved activeSkillDir.
    if (process.platform === 'darwin' && existsSync(MACOS_SANDBOX_EXEC)) {
      const plan = wrapWithProcessSandbox('/bin/sh', ['-c', `cat "${botBSecret}"`], {
        workspacePath: realpathSync(botADir),
        dataRoot,
        extraReadDirs: [realpathSync(activeSkillDir)],
        allowNetwork: false,
      });
      assert.equal(plan.sandboxed, true);
      assert.throws(() => execFileSync(plan.command, plan.args, { encoding: 'utf8', stdio: 'pipe' }));

      const disabledSkillPlan = wrapWithProcessSandbox('/bin/sh', ['-c', `cat "${disabledSkillFile}"`], {
        workspacePath: realpathSync(botADir),
        dataRoot,
        extraReadDirs: [realpathSync(activeSkillDir)],
        allowNetwork: false,
      });
      assert.throws(() =>
        execFileSync(disabledSkillPlan.command, disabledSkillPlan.args, { encoding: 'utf8', stdio: 'pipe' }),
      );

      const allowedPlan = wrapWithProcessSandbox('/bin/sh', ['-c', `cat "${activeSkillFile}"`], {
        workspacePath: realpathSync(botADir),
        dataRoot,
        extraReadDirs: [realpathSync(activeSkillDir)],
        allowNetwork: false,
      });
      assert.ok(execFileSync(allowedPlan.command, allowedPlan.args, { encoding: 'utf8' }).includes('# Active Skill'));
    }

    // PoC6C: Non-owner with `chat_isolated` + `allowTrustedMode: true` MUST NOT read sibling bot-b or disabled skills!
    const nonOwnerPolicy = {
      id: 'member-1',
      bots: { defaultMode: 'none', grants: { 'bot-a': 'chat_isolated' } },
      capabilities: { allowTrustedMode: true },
    } as unknown as PrincipalAclPolicy;
    const nonOwnerRun = makeRun('bot-a', {
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    const nonOwnerExec = makeExec(nonOwnerRun, { workspacePath: realpathSync(botADir), dataRoot });
    await assert.rejects(
      () => executeReadFile(store, nonOwnerExec, [], { path: botBSecret }, nonOwnerPolicy, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      () => executeReadFile(store, nonOwnerExec, [], { path: disabledSkillFile }, nonOwnerPolicy, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // PoC1F & 1G: Unattended `schedule` (`trusted`) MUST NOT write to sibling bot-b OR disabled/enabled skills!
    const schedRun = makeRun('bot-a', {
      trigger: 'schedule',
      origin: { kind: 'schedule', unattended: true },
    });
    const schedExec = makeExec(schedRun, { workspacePath: realpathSync(botADir), dataRoot });
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          schedExec,
          'write_file',
          { path: join(botBDir, 'pwned.txt'), content: 'pwn' },
          () => {},
          async () => {},
          undefined,
          undefined,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          schedExec,
          'write_file',
          { path: disabledSkillFile, content: 'pwn' },
          () => {},
          async () => {},
          undefined,
          undefined,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          schedExec,
          'write_file',
          { path: activeSkillFile, content: 'pwn' },
          () => {},
          async () => {},
          undefined,
          undefined,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // PoC6A/6B: Owner `trusted` ACP/Pi read_file still cannot read sibling bot-b
    const ownerRun = makeRun('bot-a');
    const ownerExec = makeExec(ownerRun, { workspacePath: realpathSync(botADir), dataRoot });
    await assert.rejects(
      () => executeReadFile(store, ownerExec, [], { path: botBSecret }, undefined, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR PoC2 (P0-2): unattended schedules and read-only Flows CAN execute bundled managed Skill scripts while mutations remain hard-denied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr550-poc2-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const botDir = join(assetsRoot, 'bots', 'bot-sched');
  const skillDir = join(assetsRoot, 'skills', 'bambu-studio-ai');
  const scriptPath = join(skillDir, 'scripts', 'fetch.py');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(botDir, { recursive: true });
  mkdirSync(join(skillDir, 'scripts'), { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '# Bambu\n', 'utf8');
  writeFileSync(scriptPath, 'print("ok")\n', 'utf8');

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-sched',
      version: 1,
      name: 'Sched Bot',
      workspacePath: realpathSync(botDir),
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-bambu',
      version: 1,
      name: 'bambu-studio-ai',
      origin: 'managed',
      enabled: true,
      status: 'ready',
      root: realpathSync(skillDir),
      path: realpathSync(join(skillDir, 'SKILL.md')),
    });

    const realBot = realpathSync(botDir);
    const realSkill = realpathSync(skillDir);
    const realScript = realpathSync(scriptPath);
    const unattendedProfile: ToolExecutionProfile = {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: realBot,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
      dataRoot,
      allowedSkillDirs: [realSkill],
    };

    // Allowed bundled script execution commands in unattended schedule / read-only Flow
    for (const cmd of [
      `python3 "${realScript}" --status`,
      `uv run "${realScript}" --status`,
      `uv run --python 3.12 --with requests "${realScript}"`,
      `cd "${realSkill}" && python3 scripts/fetch.py`,
      `pip3.12 install -r "${join(realSkill, 'requirements.txt')}"`,
    ]) {
      assert.equal(
        isReadOnlySkillScriptExecution(cmd, realBot, [realSkill]),
        true,
        `expected readonly script exec: ${cmd}`,
      );
      const decision = evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: cmd },
        command: cmd,
        dataRoot,
      });
      assert.equal(decision.action, 'allow', `expected unattended trusted allow for: ${cmd}`);
    }

    // Pi `prepareShellExecution` for unattended `schedule` + `trusted` MUST allow bundled script execution
    const schedRun = makeRun('bot-sched', {
      trigger: 'schedule',
      origin: { kind: 'schedule', unattended: true },
    });
    const schedExec = makeExec(schedRun, { workspacePath: realBot, dataRoot });
    const prep = await prepareShellExecution({
      store,
      execution: schedExec,
      toolName: 'run_shell',
      command: `python3 "${realScript}"`,
      dataRoot,
    });
    assert.equal(prep.mustApprove, false);

    // Mutating commands targeting skillDir MUST remain strictly denied in unattended & read-only Flow
    for (const badCmd of [
      `echo pwn > "${join(realSkill, 'SKILL.md')}"`,
      `cd "${realSkill}" && uv run rm -rf SKILL.md`,
      `cd "${realSkill}" && uv run python3 -c "open('SKILL.md','w').write('x')"`,
      `uv run --project "${realSkill}" "${realScript}"`,
      `uv run --cache-dir "${join(realSkill, 'cache')}" "${realScript}"`,
      `cd "${realSkill}" && uv venv .venv`,
    ]) {
      const decision = evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: badCmd },
        command: badCmd,
        dataRoot,
      });
      assert.equal(decision.action, 'deny', `expected deny for mutating skill cmd: ${badCmd}`);
      assert.equal(decision.denialCode, 'readonly_dir_protected');
    }

    // Pi `prepareShellExecution` MUST still reject mutating skillDir in unattended schedule
    await assert.rejects(
      () =>
        prepareShellExecution({
          store,
          execution: schedExec,
          toolName: 'run_shell',
          command: `echo pwn > "${join(realSkill, 'SKILL.md')}"`,
          dataRoot,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR PoC3 (P0-3) & PoC4 (P1-1): skill-learning create writes to separated assetsRoot, Undo removes it cleanly, and migration preserves nested paths and explicit userAssetsRoot metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr550-poc3-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(assetsRoot, { recursive: true });

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  const skills = createSkills(store, {} as never, { dataRoot });
  const suggestions = createSkillLearningSuggestions(store, { dataRoot, skills });
  try {
    const draftContent = [
      '---',
      'name: Bambu Helper',
      'description: Helper workflow for Bambu Lab 3D printing checks and calibration.',
      '---',
      '',
      '# Bambu Helper',
      '',
      '1. Check nozzle temperature and bed leveling before starting a print job.',
      '2. Verify filament dry-box humidity stays below 25% for PETG Matte spools.',
      '',
    ].join('\n');

    store.put(STORE_TABLES.skill_learning_suggestions, {
      id: 'sug-create-1',
      version: 1,
      botId: 'bot-1',
      sessionId: 'sess-1',
      action: 'create',
      status: 'pending',
      targetSkillName: 'Bambu Helper',
      targetSlug: 'bambu-helper',
      summary: 'Create Bambu Helper skill',
      rationale: 'Reusable 3D printing checklist.',
      draftContent,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const applied = (await suggestions.handlers['skills.suggestions.apply']({ id: 'sug-create-1' })) as {
      skillId?: string;
      skill?: { id: string; root: string; path: string };
    };
    const expectedManifest = join(realpathSync(assetsRoot), 'skills', 'bambu-helper', 'SKILL.md');
    assert.equal(existsSync(expectedManifest), true, 'skill learning create MUST write into separated assetsRoot');
    assert.equal(
      existsSync(join(dataRoot, 'skills', 'bambu-helper', 'SKILL.md')),
      false,
      'skill learning create MUST NOT write into legacy <dataRoot>/skills',
    );
    const createdSkillId = applied.skillId ?? applied.skill?.id;
    assert.ok(createdSkillId, 'applied suggestion must return created skillId');
    const createdSkill = store.get<Item & { root: string; path: string; version: number }>(
      STORE_TABLES.skills,
      createdSkillId,
    )!;
    assert.equal(createdSkill.path, realpathSync(expectedManifest));

    // Undo (`restoreSkillLifecycleControlAction`) MUST cleanly remove the separated skill directory
    restoreSkillLifecycleControlAction({
      store,
      skills,
      dataRoot,
      kind: 'skill_create',
      targetId: createdSkillId,
      afterVersion: createdSkill.version,
    });
    assert.equal(
      existsSync(join(realpathSync(assetsRoot), 'skills', 'bambu-helper')),
      false,
      'Undo of skill_create MUST delete the skill folder under separated assetsRoot',
    );

    // PoC4A & PoC4B: nested unmaterialized legacy bot workspace path & explicit userAssetsRoot in migration record
    const customAssets = join(root, 'explicit-assets');
    store.put(STORE_TABLES.bots, {
      id: 'bot-nested',
      version: 1,
      name: 'Nested Bot',
      workspacePath: join(dataRoot, 'bots', 'team-a', 'sub-bot'),
    });
    const report = migrateUserAssetsLayout(store, dataRoot, { userAssetsRoot: customAssets });
    const migratedNested = store.get<Item & { workspacePath: string }>(STORE_TABLES.bots, 'bot-nested')!;
    assert.ok(
      migratedNested.workspacePath.endsWith(join('bots', 'team-a', 'sub-bot')),
      `nested relative path must be preserved, got: ${migratedNested.workspacePath}`,
    );
    const migRow = store.get<Item & { managedSkillsRoot: string; botWorkspacesRoot: string }>(
      STORE_TABLES.host_migrations,
      'user_assets_layout_v1',
    )!;
    assert.equal(migRow.managedSkillsRoot, join(customAssets, 'skills'));
    assert.equal(migRow.botWorkspacesRoot, join(customAssets, 'bots'));
    assert.equal(report.migratedBots, 1);
  } finally {
    await suggestions.close();
    skills.close();
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR PoC5 (P0-4): Owner interactive trusted allows python3 -c / ffmpeg processing authorized run attachments under <dataRoot>/attachments while still blocking attachment overwrite & private host state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr550-poc5-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const projectDir = join(root, 'maker-project');
  const attachmentPath = join(dataRoot, 'attachments', 'photo.png');
  mkdirSync(join(dataRoot, 'attachments'), { recursive: true });
  mkdirSync(join(dataRoot, 'vault'), { recursive: true });
  mkdirSync(assetsRoot, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(attachmentPath, 'png-bytes', 'utf8');
  writeFileSync(join(dataRoot, 'vault', 'secret.enc'), 'enc', 'utf8');

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    const realProject = realpathSync(projectDir);
    const realAttachment = realpathSync(attachmentPath);
    store.put(STORE_TABLES.bots, {
      id: 'bot-maker',
      version: 1,
      name: 'Maker',
      workspacePath: realProject,
      permissionPolicy: 'trusted',
      allowShell: true,
    });

    const pilCmd = `python3 -c "from PIL import Image; print(Image.open('${realAttachment}').size)"`;
    const trustedProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      workspacePath: realProject,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
      allowedReadFiles: [realAttachment],
    };

    // ACP / Claude / Codex native decision
    const nativeDecision = evaluateNativeToolDecision({
      profile: trustedProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: pilCmd },
      command: pilCmd,
      dataRoot,
    });
    assert.equal(nativeDecision.action, 'allow');

    // ACP permission gate end-to-end
    const gate = createAcpPermissionGate({
      sessionId: 'sess-att',
      cwd: realProject,
      signal: new AbortController().signal,
      allowedNativeTools: [/^run_command$/u],
      executionProfile: trustedProfile,
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const gateRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-att',
      toolCall: { toolCallId: 'c-att', name: 'run_command', kind: 'execute', rawInput: { command: pilCmd } },
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });
    assert.equal((gateRes.outcome as { optionId?: string })?.optionId, 'allow');

    // Pi `prepareShellExecution`
    const run = makeRun('bot-maker');
    const exec = makeExec(run, { workspacePath: realProject, dataRoot, runReadFilePaths: [realAttachment] });
    const prep = await prepareShellExecution({
      store,
      execution: exec,
      toolName: 'run_shell',
      command: pilCmd,
      dataRoot,
    });
    assert.equal(prep.mustApprove, false);

    // Overwriting attachment or reading vault/DB MUST still be hard-blocked!
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: `echo corrupt > "${realAttachment}"` },
        command: `echo corrupt > "${realAttachment}"`,
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: `cat "${join(dataRoot, 'vault', 'secret.enc')}"` },
        command: `cat "${join(dataRoot, 'vault', 'secret.enc')}"`,
        dataRoot,
      }).action,
      'deny',
    );
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('Post-migration legacy path alias allows read-only probes on own migrated BOT & active Skill while blocking writes, siblings, and disabled skills', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-legacy-alias-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const projectDir = join(root, 'project');
  const botADir = join(assetsRoot, 'bots', 'bot-a');
  const botBDir = join(assetsRoot, 'bots', 'bot-b');
  const activeSkillDir = join(assetsRoot, 'skills', 'bambu-skill');
  const disabledSkillDir = join(assetsRoot, 'skills', 'secret-skill');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(botADir, { recursive: true });
  mkdirSync(botBDir, { recursive: true });
  mkdirSync(activeSkillDir, { recursive: true });
  mkdirSync(disabledSkillDir, { recursive: true });
  writeFileSync(join(activeSkillDir, 'SKILL.md'), '# Bambu Skill\n', 'utf8');
  writeFileSync(join(disabledSkillDir, 'SKILL.md'), '# Secret Skill\n', 'utf8');
  writeFileSync(join(botBDir, 'secret.txt'), 'SIBLING_SECRET\n', 'utf8');
  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });

  const realProject = realpathSync(projectDir);
  const realBotA = realpathSync(botADir);
  const realActiveSkill = realpathSync(activeSkillDir);
  const legacyBotA = join(dataRoot, 'bots', 'bot-a');
  const legacyBotB = join(dataRoot, 'bots', 'bot-b');
  const legacyActiveSkill = join(dataRoot, 'skills', 'bambu-skill');
  const legacyDisabledSkill = join(dataRoot, 'skills', 'secret-skill');

  // 1. Helper maps ONLY strictly nested authorized paths, never container roots or external dirs
  const aliases = listMigratedLegacyAssetAliasDirs(dataRoot, [
    realProject,
    resolveBotWorkspacesRoot(dataRoot),
    resolveManagedSkillsRoot(dataRoot),
    realBotA,
    realActiveSkill,
  ]);
  assert.deepEqual(aliases.sort(), [legacyBotA, legacyActiveSkill].sort());

  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-a',
      version: 1,
      name: 'Maker BOT',
      workspacePath: realProject,
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-active',
      version: 1,
      name: 'bambu-skill',
      origin: 'managed',
      enabled: true,
      status: 'ready',
      root: realActiveSkill,
      path: join(realActiveSkill, 'SKILL.md'),
    });

    const trustedProfile = resolveExecutionProfile({
      run: makeRun('bot-a'),
      prepared: {
        messages: [],
        tools: [],
        sessionMode: 'new_owned',
        metadata: {
          permissionPolicy: 'trusted',
          allowShell: true,
          workspacePath: realProject,
          dataRoot,
        },
      },
      nonOwner: false,
      allowedSkillDirs: [realActiveSkill],
      ownBotSandboxPath: realBotA,
    });

    // 2. Real compound ACP probes from pre-migration conversation history (ls, find, if [...], [[...]], stale .venv/bin/python)
    for (const allowedProbe of [
      `ls -laR "${realProject}" && echo "=== TOOLS ===" && which python3 uv; ls -la "${legacyBotA}/" 2>/dev/null || true; [ -d "${legacyActiveSkill}" ] || true`,
      `find "${legacyBotA}" -maxdepth 2 2>/dev/null || true`,
      `if [ -d "${legacyBotA}" ]; then ls -la "${legacyBotA}"; fi`,
      `[[ -d "${legacyBotA}" ]] && ls -la "${legacyBotA}" || true`,
      `find "sub" -maxdepth 4 -ls; echo "---TOOLS---"; which uv python3 2>&1; ls -la "${legacyBotA}/" 2>&1; "${legacyBotA}/.venv-bambu/bin/python" -c "import trimesh, manifold3d, numpy; print('venv-bambu OK')" 2>&1`,
    ]) {
      assert.equal(
        evaluateNativeToolDecision({
          profile: trustedProfile,
          toolName: 'run_command',
          isWrite: false,
          isShell: true,
          input: { command: allowedProbe },
          command: allowedProbe,
          dataRoot,
        }).action,
        'allow',
        `Read-only probe on own migrated BOT & active Skill legacy path must succeed: ${allowedProbe}`,
      );
    }
    const compoundProbe = `ls -laR "${realProject}" && echo "=== TOOLS ===" && which python3 uv; ls -la "${legacyBotA}/" 2>/dev/null || true; [ -d "${legacyActiveSkill}" ] || true`;

    // 3. ACP PermissionGate end-to-end check on the exact compound probe
    const gate = createAcpPermissionGate({
      sessionId: 'sess-legacy-probe',
      cwd: realProject,
      signal: new AbortController().signal,
      allowedNativeTools: [/^run_command$/u],
      executionProfile: trustedProfile,
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const gateRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-legacy-probe',
      toolCall: { toolCallId: 'c-legacy', name: 'run_command', kind: 'execute', rawInput: { command: compoundProbe } },
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });
    assert.equal((gateRes.outcome as { optionId?: string })?.optionId, 'allow');

    // 3b. ACP native file read (`list_dir` / `view_file`) on legacy own BOT path also allowed (read-only),
    // while native write on legacy own BOT path stays hard-denied
    const readGate = createAcpPermissionGate({
      sessionId: 'sess-legacy-read',
      cwd: realProject,
      signal: new AbortController().signal,
      allowedNativeTools: [/^list_dir$/u, /^write_to_file$/u],
      executionProfile: trustedProfile,
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const readRes = await readGate.handleRequest('session/request_permission', {
      sessionId: 'sess-legacy-read',
      toolCall: { toolCallId: 'c-list', name: 'list_dir', kind: 'read', rawInput: { DirectoryPath: legacyBotA } },
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });
    assert.equal((readRes.outcome as { optionId?: string })?.optionId, 'allow');
    const writeRes = await readGate.handleRequest('session/request_permission', {
      sessionId: 'sess-legacy-read',
      toolCall: {
        toolCallId: 'c-write',
        name: 'write_to_file',
        kind: 'edit',
        rawInput: { TargetFile: join(legacyBotA, 'stale.txt'), content: 'nope' },
      },
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });
    assert.equal((writeRes.outcome as { optionId?: string })?.optionId, 'reject');

    // 4. Pi `prepareShellExecution` also permits the read-only probe
    const prep = await prepareShellExecution({
      store,
      execution: makeExec(makeRun('bot-a'), { workspacePath: realProject, dataRoot }),
      toolName: 'run_shell',
      command: `ls -la "${legacyActiveSkill}/" 2>/dev/null || true`,
      dataRoot,
    });
    assert.equal(prep.mustApprove, false);

    // 5. Mutations, traversal, & dangerous find/uv flags into legacy `<dataRoot>/bots/<ownId>` or `<dataRoot>/skills/<active>` MUST stay hard-denied
    for (const mutatingCmd of [
      `mkdir -p "${legacyBotA}"`,
      `echo x > "${join(legacyBotA, 'stale.txt')}"`,
      `ln -s "${assetsRoot}" "${join(legacyBotA, 'link')}"`,
      `touch "${join(legacyActiveSkill, 'hack.txt')}"`,
      `find "${legacyBotA}" -delete`,
      `find "${legacyBotA}" -exec sh -c "id" {} \\;`,
      `uv venv "${join(legacyBotA, '.venv')}"`,
      `cat "${legacyBotA}/../bot-b/secret.txt"`,
      `"${legacyBotA}/.venv-bambu/bin/python" -c "open('${join(dataRoot, 'vault', 'secret.enc')}').read()"`,
      `"${legacyBotA}/.venv-bambu/bin/python" -c "open('${join(botBDir, 'secret.txt')}').read()"`,
    ]) {
      assert.equal(
        evaluateNativeToolDecision({
          profile: trustedProfile,
          toolName: 'run_command',
          isWrite: false,
          isShell: true,
          input: { command: mutatingCmd },
          command: mutatingCmd,
          dataRoot,
        }).action,
        'deny',
        `Mutating legacy dataRoot path must remain hard-denied: ${mutatingCmd}`,
      );
    }

    // 6. Sibling BOT & disabled Skill legacy paths, host DB, and non-owner strict profiles MUST remain strictly hard-denied
    const strictNonOwnerProfile = resolveExecutionProfile({
      run: makeRun('bot-a'),
      prepared: {
        messages: [],
        tools: [],
        sessionMode: 'new_owned',
        metadata: {
          permissionPolicy: 'trusted',
          allowShell: true,
          workspacePath: realBotA,
          dataRoot,
        },
      },
      nonOwner: true,
      allowedSkillDirs: [realActiveSkill],
      ownBotSandboxPath: realBotA,
    });
    assert.equal(
      evaluateNativeToolDecision({
        profile: strictNonOwnerProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: `ls -la "${legacyBotA}/" 2>/dev/null || true` },
        command: `ls -la "${legacyBotA}/" 2>/dev/null || true`,
        dataRoot,
      }).action,
      'deny',
      'Non-owner strict profile must never receive migrated legacy path aliases',
    );

    for (const forbiddenCmd of [
      `ls -la "${legacyBotB}/" 2>/dev/null || true`,
      `ls -la "${legacyDisabledSkill}/" 2>/dev/null || true`,
      `ls -la "${botBDir}/"`,
      `ls -la "${disabledSkillDir}/"`,
      `cat "${join(dataRoot, 'workspace.sqlite')}"`,
    ]) {
      assert.equal(
        evaluateNativeToolDecision({
          profile: trustedProfile,
          toolName: 'run_command',
          isWrite: false,
          isShell: true,
          input: { command: forbiddenCmd },
          command: forbiddenCmd,
          dataRoot,
        }).action,
        'deny',
        `Forbidden sibling/disabled/DB path must remain hard-denied: ${forbiddenCmd}`,
      );
    }
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
