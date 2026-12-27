import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Item, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { resolveReadableDocPath } from '../domains/office-docs-path';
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
  isInteractiveTrustedOwnerProfile,
  resolveExecutionProfile,
  type ToolExecutionProfile,
} from '../models/execution-profile';
import { shellReferencesHostStateDir } from '../policy/host-state-guard';
import { isZeroFloorProtectedPath } from '../policy/sensitive-paths';
import { isReadOnlySkillScriptExecution } from '../policy/skill-script-readonly-guard';
import { registerStorageLayout, unregisterStorageLayout } from '../policy/storage-layout';
import { isInteractiveTrustedOwnerRun } from '../policy/trusted-policy';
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

    // Interactive Owner `trusted` passes straight through without application-layer path/shell blacklists
    // (including reading sibling assets and globbing across `<assetsRoot>/skills/*/venv/bin/python*`),
    // while non-owner (`allowTrustedMode`), unattended schedules, `ask`/`workspace_auto`, and Seatbelt stay strictly isolated above.
    const ownerRun = makeRun('bot-a');
    const ownerExec = makeExec(ownerRun, { workspacePath: realpathSync(botADir), dataRoot });
    const ownerRead = await executeReadFile(store, ownerExec, [], { path: botBSecret }, undefined, dataRoot);
    assert.ok(String(ownerRead.text ?? '').includes('SIBLING_BOT_B_TOP_SECRET'));

    // Unattended `schedule` (`trusted`) MUST still block reading sibling bot-b!
    await assert.rejects(
      () => executeReadFile(store, schedExec, [], { path: botBSecret }, undefined, dataRoot),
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

test('Interactive Owner Full Access (trusted) direct passthrough allows skill glob probes, attachments, and host paths while unattended/non-owner/ask/workspace_auto remain strictly isolated', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr550-poc5-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const projectDir = join(root, 'maker-project');
  const attachmentPath = join(dataRoot, 'attachments', 'photo.png');
  mkdirSync(join(dataRoot, 'attachments'), { recursive: true });
  mkdirSync(join(dataRoot, 'vault'), { recursive: true });
  mkdirSync(join(assetsRoot, 'skills', 'clawhub-bambu-studio-ai'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(attachmentPath, 'png-bytes', 'utf8');
  writeFileSync(join(dataRoot, 'vault', 'secret.enc'), 'enc', 'utf8');

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    const realProject = realpathSync(projectDir);
    const realAttachment = realpathSync(attachmentPath);
    const realAssetsRoot = realpathSync(assetsRoot);
    store.put(STORE_TABLES.bots, {
      id: 'bot-maker',
      version: 1,
      name: 'Maker',
      workspacePath: realProject,
      permissionPolicy: 'trusted',
      allowShell: true,
    });

    const pilCmd = `python3 -c "from PIL import Image; print(Image.open('${realAttachment}').size)"`;
    const skillGlobCmd = [
      'setopt nullglob',
      `for py in ${realAssetsRoot}/skills/clawhub-bambu-studio-ai/.venv/bin/python* ${realAssetsRoot}/skills/*/venv/bin/python* /opt/homebrew/opt/python*/bin/python3*; do`,
      '  if [ -x "$py" ]; then echo "$py"; fi',
      'done',
    ].join('\n');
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

    // ACP / Claude / Codex native decision: both attachment processing and skills/* glob pass straight through
    for (const cmd of [pilCmd, skillGlobCmd, `cat "${join(dataRoot, 'vault', 'secret.enc')}"`]) {
      const nativeDecision = evaluateNativeToolDecision({
        profile: trustedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: cmd },
        command: cmd,
        dataRoot,
      });
      assert.equal(nativeDecision.action, 'allow', `expected interactive owner trusted allow for: ${cmd}`);
    }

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
    for (const [id, cmd] of [
      ['c-att', pilCmd],
      ['c-glob', skillGlobCmd],
    ] as const) {
      const gateRes = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-att',
        toolCall: { toolCallId: id, name: 'run_command', kind: 'execute', rawInput: { command: cmd } },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'reject', kind: 'reject_once' },
        ],
      });
      assert.equal((gateRes.outcome as { optionId?: string })?.optionId, 'allow');
    }

    // Pi `prepareShellExecution`
    const run = makeRun('bot-maker');
    const exec = makeExec(run, { workspacePath: realProject, dataRoot, runReadFilePaths: [realAttachment] });
    for (const cmd of [pilCmd, skillGlobCmd]) {
      const prep = await prepareShellExecution({
        store,
        execution: exec,
        toolName: 'run_shell',
        command: cmd,
        dataRoot,
      });
      assert.equal(prep.mustApprove, false);
    }

    // Unattended `trusted` (`failClosedOnApproval: true`) MUST still strictly hard-deny vault/DB/attachment overwrite!
    const unattendedProfile: ToolExecutionProfile = {
      ...trustedProfile,
      mode: 'native_confined_workspace',
      failClosedOnApproval: true,
    };
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedProfile,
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
        profile: unattendedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: `cat "${join(dataRoot, 'vault', 'secret.enc')}"` },
        command: `cat "${join(dataRoot, 'vault', 'secret.enc')}"`,
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: unattendedProfile,
        toolName: 'run_command',
        isWrite: false,
        isShell: true,
        input: { command: skillGlobCmd },
        command: skillGlobCmd,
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

test('CR559 P0-1 & P1-1 regressions: forced host_controlled_strict/meta runs never get Pi passthrough, while interactive Owner trusted office-doc reads align', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr559-p0-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const botADir = join(assetsRoot, 'bots', 'bot-a');
  const botBDir = join(assetsRoot, 'bots', 'bot-b');
  const skillDir = join(assetsRoot, 'skills', 'active-skill');
  mkdirSync(join(dataRoot, 'vault'), { recursive: true });
  mkdirSync(botADir, { recursive: true });
  mkdirSync(botBDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  const vaultSecret = join(dataRoot, 'vault', 'secret.txt');
  const botBSecret = join(botBDir, 'secret.txt');
  const skillDoc = join(skillDir, 'guide.txt');
  writeFileSync(vaultSecret, 'VAULT_SECRET', 'utf8');
  writeFileSync(botBSecret, 'BOT_B_SECRET', 'utf8');
  writeFileSync(skillDoc, 'SKILL_GUIDE_CONTENT', 'utf8');

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    const realBotA = realpathSync(botADir);
    store.put(STORE_TABLES.bots, {
      id: 'bot-a',
      version: 1,
      name: 'Bot A',
      workspacePath: realBotA,
      permissionPolicy: 'trusted',
      allowShell: true,
    });

    const restrictedCases: Array<{ label: string; run: Run; metadata: Record<string, unknown> }> = [
      {
        label: 'follow_up',
        run: makeRun('bot-a', { trigger: 'follow_up' }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'memory_review',
        run: makeRun('bot-a', { trigger: 'memory_review' }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'memory_curation',
        run: makeRun('bot-a', { trigger: 'memory_curation' }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'flow_retrospective',
        run: makeRun('bot-a', { trigger: 'flow_retrospective' }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'flow_builder',
        run: makeRun('bot-a', { trigger: 'flow_builder' }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'session_title',
        run: makeRun('bot-a', { trigger: 'session_title' }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'readOnlyOnly subagent',
        run: makeRun('bot-a', { origin: { kind: 'desktop', readOnlyOnly: true } }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'origin forced host_controlled_strict',
        run: makeRun('bot-a', { origin: { kind: 'desktop', toolExecutionMode: 'host_controlled_strict' } }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
      {
        label: 'metadata forced host_controlled_strict',
        run: makeRun('bot-a'),
        metadata: {
          workspacePath: realBotA,
          dataRoot,
          permissionPolicy: 'trusted',
          allowShell: true,
          toolExecutionMode: 'host_controlled_strict',
        },
      },
      {
        label: 'ephemeral subagent without workspace mount',
        run: makeRun('bot-a', { origin: { kind: 'desktop', ephemeralSubagent: true, mountWorkspace: false } }),
        metadata: { workspacePath: realBotA, dataRoot, permissionPolicy: 'trusted', allowShell: true },
      },
    ];

    for (const tc of restrictedCases) {
      const profile = resolveExecutionProfile({
        run: tc.run,
        prepared: { sessionMode: 'new_owned', messages: [], contextFingerprint: 'fp', metadata: tc.metadata },
        nonOwner: false,
      });
      assert.equal(isInteractiveTrustedOwnerProfile(profile), false, `profile must be false for ${tc.label}`);
      assert.equal(
        isInteractiveTrustedOwnerRun({
          store,
          run: tc.run,
          policy: 'trusted',
          metadata: tc.metadata,
          allowWorkspaceWrite: true,
        }),
        false,
        `run predicate must be false for ${tc.label}`,
      );

      const exec = makeExec(tc.run, tc.metadata);
      await assert.rejects(
        () => executeReadFile(store, exec, [], { path: vaultSecret }, undefined, dataRoot),
        (err: unknown) =>
          err instanceof HostError &&
          (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
        `read_file(vault) must fail closed for ${tc.label}`,
      );
      await assert.rejects(
        () =>
          executeWorkspaceWrite(
            store,
            exec,
            'write_file',
            { path: join(botBDir, 'pwn.txt'), content: 'pwn' },
            () => {},
            async () => {},
            undefined,
            undefined,
            dataRoot,
          ),
        (err: unknown) =>
          err instanceof HostError &&
          (err.code === 'SENSITIVE_PATH_BLOCKED' ||
            err.code === 'TOOL_NOT_AVAILABLE' ||
            err.code === 'RESOURCE_OUT_OF_SCOPE'),
        `write_file(botB) must fail closed for ${tc.label}`,
      );
      await assert.rejects(
        () =>
          prepareShellExecution({
            store,
            execution: exec,
            toolName: 'run_shell',
            command: `cat "${join(dataRoot, 'workspace.sqlite')}"`,
            dataRoot,
          }),
        (err: unknown) =>
          err instanceof HostError &&
          (err.code === 'SENSITIVE_PATH_BLOCKED' ||
            err.code === 'TOOL_NOT_AVAILABLE' ||
            err.code === 'WORKSPACE_NOT_BOUND'),
        `run_shell(workspace.sqlite) must fail closed for ${tc.label}`,
      );
    }

    // P1-1: Interactive Owner `trusted` can read managed skill / external docs via `resolveReadableDocPath`
    const ownerRun = makeRun('bot-a');
    const ownerExec = makeExec(ownerRun, { workspacePath: realBotA, dataRoot });
    const resolvedDoc = await resolveReadableDocPath(store, ownerExec, [], skillDoc, undefined, dataRoot);
    assert.equal(resolvedDoc.realPath, realpathSync(skillDoc));
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
