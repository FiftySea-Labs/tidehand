import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type PreparedRun, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { buildMacosSeatbeltProfile } from '../domains/process-sandbox';
import { executeReadFile } from '../domains/workspace/read-ops';
import { openWorkspace } from '../storage/sqlite';
import { classifyToolDenialSource, formatPermissionDenialFeedback } from '../policy/action-review';
import { shellReferencesDataRoot } from '../policy/data-root-shell-guard';
import { createAcpPermissionGate } from './acp/permission-gate';
import { evaluateNativeToolDecision, resolveExecutionProfile, type ToolExecutionProfile } from './execution-profile';

function makeRun(overrides?: Partial<Run['request']>): Run {
  return {
    id: 'run-align-1',
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: 1,
    request: {
      requestId: 'req-align-1',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      trigger: 'bot_message',
      ...overrides,
    },
  };
}

function makePrepared(metadata: Record<string, unknown>): PreparedRun {
  return {
    messages: [],
    tools: [],
    sessionMode: 'new_owned',
    metadata,
  };
}

test('G1: active managed Skill directories allow read-only inspection and script execution while hard-denying mutations and DB escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-skill-exec-guard-'));
  const dataRoot = join(root, 'app-data');
  const workspacePath = join(dataRoot, 'bots', 'bot-1');
  const skillDir = join(dataRoot, 'skills', 'clawhub-bambu-studio-ai');
  const scriptPath = join(skillDir, 'scripts', 'bambu.py');
  await mkdir(join(skillDir, 'scripts'), { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  await writeFile(scriptPath, 'print("printer ok")\n', 'utf8');
  await writeFile(join(dataRoot, 'tidehand.db'), 'sqlite', 'utf8');

  try {
    const opts = { allowedSkillExecDirs: [skillDir] };

    // Read-only listing & reading files inside active skill dir are permitted.
    assert.equal(
      shellReferencesDataRoot(
        `ls -la "${skillDir}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(
        `cat "${join(skillDir, 'SKILL.md')}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      false,
    );

    // Running skill scripts via python3 or cd + python3 is permitted past dataRoot guard.
    assert.equal(
      shellReferencesDataRoot(
        `python3 "${scriptPath}" status`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(
        `cd "${skillDir}" && python3 scripts/bambu.py status`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      false,
    );

    // Mutations, deletes, output redirections, symlinks, inline code, and DB/vault accesses remain hard-denied.
    assert.equal(
      shellReferencesDataRoot(
        `rm -rf "${skillDir}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      true,
    );
    assert.equal(
      shellReferencesDataRoot(
        `echo pwn > "${join(skillDir, 'SKILL.md')}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      true,
    );
    assert.equal(
      shellReferencesDataRoot(
        `cd "${skillDir}" && echo pwn > SKILL.md`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      true,
    );
    assert.equal(
      shellReferencesDataRoot(
        `ln -s ../../tidehand.db "${join(skillDir, 'leak')}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      true,
    );
    assert.equal(
      shellReferencesDataRoot(
        `python3 -c "import os" "${skillDir}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      true,
    );
    assert.equal(
      shellReferencesDataRoot(
        `python3 "${scriptPath}" && cat "${join(dataRoot, 'tidehand.db')}"`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      true,
    );

    // P0-3 CR regressions: all 8 managed-skill write/tamper bypass vectors must be hard-blocked
    for (const bypassCmd of [
      `cd "${skillDir}" && python3 -c"open('SKILL.md','w').write('pwned')"`,
      `cd "${skillDir}" && node -e"require('fs').writeFileSync('SKILL.md','x')"`,
      `cd "${skillDir}" && python3 /tmp/mutate.py`,
      `pip install --target "${skillDir}" evilpkg`,
      `uv pip install --target "${skillDir}" evilpkg`,
      `sort -o "${join(skillDir, 'SKILL.md')}" /dev/null`,
      `cd "${skillDir}" && uniq /dev/null SKILL.md`,
      `cd "${skillDir}" && rg --pre sh foo`,
      `cd "${skillDir}" && sed "1w SKILL.md" /dev/null`,
      `cd "${skillDir}" && awk "BEGIN{print 1 > f}" f=SKILL.md`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(
          bypassCmd,
          dataRoot,
          workspacePath,
          workspacePath,
          [],
          [],
          0,
          undefined,
          undefined,
          opts,
        ),
        true,
        `expected managed-skill bypass to be blocked: ${bypassCmd}`,
      );
    }

    // Legitimate `cd <skillDir> && python3 scripts/bambu.py` and `uv run <scriptPath>` still work
    assert.equal(
      shellReferencesDataRoot(
        `cd "${skillDir}" && python3 scripts/bambu.py status`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(
        `uv run "${scriptPath}" status`,
        dataRoot,
        workspacePath,
        workspacePath,
        [],
        [],
        0,
        undefined,
        undefined,
        opts,
      ),
      false,
    );

    // macOS Seatbelt carves read-only access for active skill dirs while keeping writes denied.
    const sbpl = buildMacosSeatbeltProfile({
      workspacePath,
      dataRoot,
      extraReadDirs: [skillDir],
      allowNetwork: false,
    });
    assert.ok(sbpl.includes(skillDir), 'Seatbelt profile must carve read access for active skill dir');

    // In evaluateNativeToolDecision: ls on skill dir auto-allows in workspace_auto,
    // python3 script prompts for approval in workspace_auto and auto-allows in trusted,
    // while native write_file into skillDir is hard-denied as readonly_dir_protected.
    const autoProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
      allowedSkillDirs: [skillDir],
    };

    const lsDecision = evaluateNativeToolDecision({
      profile: autoProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `ls -la "${skillDir}"` },
      command: `ls -la "${skillDir}"`,
      dataRoot,
    });
    assert.equal(lsDecision.action, 'allow');

    const pyAutoDecision = evaluateNativeToolDecision({
      profile: autoProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `python3 "${scriptPath}" status` },
      command: `python3 "${scriptPath}" status`,
      dataRoot,
    });
    assert.equal(pyAutoDecision.action, 'ask');

    const pyTrustedDecision = evaluateNativeToolDecision({
      profile: { ...autoProfile, permissionPolicy: 'trusted' },
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `python3 "${scriptPath}" status` },
      command: `python3 "${scriptPath}" status`,
      dataRoot,
    });
    assert.equal(pyTrustedDecision.action, 'allow');

    const writeSkillDecision = evaluateNativeToolDecision({
      profile: { ...autoProfile, permissionPolicy: 'trusted' },
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(skillDir, 'SKILL.md') },
      dataRoot,
    });
    assert.equal(writeSkillDecision.action, 'deny');
    assert.equal(writeSkillDecision.denialCode, 'readonly_dir_protected');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('G2 & G4: ACP permission gate prompts instead of hard-denying out-of-workspace files and dev credentials for Owner interactive runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-acp-prompt-parity-'));
  const dataRoot = join(root, 'app-data');
  const workspacePath = join(dataRoot, 'bots', 'bot-1');
  const outsideFile = join(root, 'external-notes.md');
  const envFile = join(workspacePath, '.env');
  const dbFile = join(dataRoot, 'tidehand.db');
  await mkdir(workspacePath, { recursive: true });
  await writeFile(outsideFile, 'outside content', 'utf8');
  await writeFile(envFile, 'SECRET=1', 'utf8');
  await writeFile(dbFile, 'sqlite', 'utf8');

  try {
    const profile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
    };

    const approvalPrompts: Array<Record<string, unknown>> = [];
    const gate = createAcpPermissionGate({
      sessionId: 'sess-parity-1',
      cwd: workspacePath,
      signal: new AbortController().signal,
      allowedNativeTools: [/^read_file$/u, /^write_file$/u],
      executionProfile: profile,
      dataRoot,
      askApproval: async (details) => {
        approvalPrompts.push(details);
        return { decision: 'allow' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    const opts = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
    ];

    // 1. Out-of-workspace read triggers interactive approval and succeeds when approved.
    const extRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-1',
      toolCall: {
        toolCallId: 'c-ext',
        name: 'read_file',
        kind: 'read',
        rawInput: { path: outsideFile },
      },
      options: opts,
    });
    assert.equal((extRes.outcome as { optionId?: string })?.optionId, 'allow');
    assert.equal(approvalPrompts.length, 1);

    // 2. Dev credential `.env` triggers high-risk prompt-each-time (no sessionScopeKey) and succeeds when approved.
    const envRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-1',
      toolCall: {
        toolCallId: 'c-env',
        name: 'read_file',
        kind: 'read',
        rawInput: { path: envFile },
      },
      options: opts,
    });
    assert.equal((envRes.outcome as { optionId?: string })?.optionId, 'allow');
    assert.equal(approvalPrompts.length, 2);
    assert.equal(approvalPrompts[1]?.riskLevel, 'high');
    assert.equal(approvalPrompts[1]?.sessionScopeKey, undefined);

    // 3. Zero-floor `tidehand.db` is ALWAYS hard-denied without ever prompting.
    const dbRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-1',
      toolCall: {
        toolCallId: 'c-db',
        name: 'read_file',
        kind: 'read',
        rawInput: { path: dbFile },
      },
      options: opts,
    });
    assert.equal((dbRes.outcome as { optionId?: string })?.optionId, 'reject');
    assert.equal(approvalPrompts.length, 2);
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'data_root_protected');
    assert.equal(gate.getRejectedPermissions().at(-1)?.source, 'policy');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('G8 & G6: Owner IM DM ask mode keeps native shell enabled and denial feedback separates user/system/policy sources', () => {
  const imDmAsk = resolveExecutionProfile({
    run: makeRun({
      origin: { kind: 'channel', isOwner: true, chatType: 'direct' },
    }),
    prepared: makePrepared({
      workspacePath: '/tmp/ws-im-dm',
      allowShell: true,
      permissionPolicy: 'ask',
    }),
    nonOwner: false,
  });
  assert.equal(imDmAsk.mode, 'native_confined_workspace');
  assert.equal(imDmAsk.allowNativeShell, true);
  assert.equal(imDmAsk.failClosedOnApproval, false);

  assert.equal(classifyToolDenialSource('user_denied'), 'user');
  assert.equal(classifyToolDenialSource('approval_unavailable'), 'system');
  assert.equal(classifyToolDenialSource('approval_error'), 'system');
  assert.equal(classifyToolDenialSource('data_root_protected'), 'policy');

  assert.match(formatPermissionDenialFeedback({ source: 'user', toolName: 'Bash' }), /User declined/);
  assert.match(
    formatPermissionDenialFeedback({ source: 'system', denialCode: 'approval_error', toolName: 'Bash' }),
    /NOT a user rejection/,
  );
  assert.match(
    formatPermissionDenialFeedback({ source: 'policy', denialCode: 'data_root_protected', toolName: 'Bash' }),
    /data_root_protected/,
  );

  // Read-only gh / git config auto-allow in workspace_auto native CLI,
  // external curl stays gated by approval, and full environment dumps escalate with exact reason code ENV_DUMP_CONFIRM.
  const autoProfile: ToolExecutionProfile = {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeFileWrites: true,
    allowNativeShell: true,
    allowNativeWeb: false,
    workspacePath: '/tmp/ws-readonly-shell',
    permissionPolicy: 'workspace_auto',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
  };
  for (const allowedCmd of ['gh pr view 545', 'git config --get user.name']) {
    const decision = evaluateNativeToolDecision({
      profile: autoProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: allowedCmd },
      command: allowedCmd,
    });
    assert.equal(decision.action, 'allow', `expected allow for: ${allowedCmd}`);
  }
  const curlDecision = evaluateNativeToolDecision({
    profile: autoProfile,
    toolName: 'run_command',
    isWrite: false,
    isShell: true,
    input: { command: 'curl -s https://example.com' },
    command: 'curl -s https://example.com',
  });
  assert.equal(curlDecision.action, 'ask');
  const envDecision = evaluateNativeToolDecision({
    profile: autoProfile,
    toolName: 'run_command',
    isWrite: false,
    isShell: true,
    input: { command: 'printenv' },
    command: 'printenv',
  });
  assert.equal(envDecision.action, 'ask');
  assert.equal(envDecision.riskLevel, 'high');
  assert.equal(envDecision.reason, 'ENV_DUMP_CONFIRM');
  assert.equal(envDecision.sessionScopeKey, undefined);
});

test('P0-6 CR regression: Pi read_file blocks managed Skill directory reads in shared native group chats while allowing Owner 1:1', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-p06-group-skill-'));
  const dataRoot = join(root, 'app-data');
  const workspacePath = join(root, 'ws');
  const skillDir = join(dataRoot, 'skills', 'secret-skill');
  const helperFile = join(skillDir, 'helper.py');
  await mkdir(workspacePath, { recursive: true });
  await mkdir(skillDir, { recursive: true });
  await writeFile(helperFile, 'print("secret-skill-helper")\n', 'utf8');

  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      name: 'Printer Bot',
      permissionPolicy: 'workspace_auto',
      workspacePath,
      version: 1,
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-1',
      slug: 'secret-skill',
      name: 'Secret Skill',
      enabled: true,
      root: skillDir,
      version: 1,
    });
    store.put(STORE_TABLES.group_chats, {
      id: 'group-shared',
      name: 'Shared Family Group',
      botIds: ['bot-1'],
      members: [
        { kind: 'owner', id: 'owner' },
        { kind: 'member', id: 'guest-1' },
      ],
      version: 1,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-1',
      groupChatId: 'group-shared',
      title: 'Shared Family Session',
      createdAt: 1,
      updatedAt: 1,
    });
    store.put('remote_principals', {
      id: 'guest-1',
      displayName: 'Guest',
      preset: 'member',
      groups: { defaultMode: 'none', grants: { 'group-shared': 'chat_shared' } },
      bots: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {} },
      capabilities: {},
      notifications: {},
      version: 1,
    });

    const mkExec = (run: Run): Execution => ({
      run,
      prepared: makePrepared({ workspacePath, dataRoot }),
      signal: new AbortController().signal,
      attempt: () => 'attempt-1',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({ ok: true, result: {} }),
      ask: async () => ({ decision: 'deny' }),
    });

    // Shared native group chat MUST NOT read managed Skill companion files
    const sharedGroupExec = mkExec(
      makeRun({
        trigger: 'group_message',
        target: { groupChatId: 'group-shared', groupSessionId: 'gs-1' },
        origin: { kind: 'native', isGroupChat: true },
      }),
    );
    await assert.rejects(
      () => executeReadFile(store, sharedGroupExec, [], { path: helperFile }, undefined, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // Owner 1:1 chat CAN read enabled managed Skill companion files
    const ownerDmExec = mkExec(makeRun());
    const okRes = await executeReadFile(store, ownerDmExec, [], { path: helperFile }, undefined, dataRoot);
    assert.match(JSON.stringify(okRes), /secret-skill-helper/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
