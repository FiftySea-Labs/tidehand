import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type PreparedRun, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { listBotConversations } from '../domains/bots/list-sessions';
import { buildMacosSeatbeltProfile } from '../domains/process-sandbox';
import { prepareShellExecution } from '../domains/shell-tool';
import { executeReadFile } from '../domains/workspace/read-ops';
import { executeWorkspaceWrite } from '../domains/workspace/write-ops';
import { mapAttentionReasonCode } from '../runtime/attention-reasons';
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

    // Legitimate `cd <skillDir> && python3 scripts/bambu.py`, versioned `python3.12`,
    // `uv run` with value-taking flags (`--python`, `--with`), script flags after script path,
    // and read-only `uv pip install -r` / `pip install -r` into an external venv all work even in read-only mode.
    for (const validReadonlyCmd of [
      `cd "${skillDir}" && python3 scripts/bambu.py status`,
      `uv run "${scriptPath}" status`,
      `uv run --python 3.12 "${scriptPath}" status`,
      `uv run --with requests "${scriptPath}" -m X2D -i model.stl`,
      `"${join(workspacePath, '.venv', 'bin', 'python3.12')}" "${scriptPath}" -c config.json`,
      `uv pip install --python "${join(workspacePath, '.venv', 'bin', 'python')}" -r "${join(skillDir, 'requirements.txt')}"`,
      `pip install -r "${join(skillDir, 'requirements.txt')}"`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(
          validReadonlyCmd,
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
        `expected read-only skill command to be allowed: ${validReadonlyCmd}`,
      );
    }

    // Owner mutation mode (`allowSkillMutations: true` + `writableOwnSandboxDirs`):
    // allows `uv venv`, `uv pip install`, and runtime config writes inside active skill dir / own BOT sandbox
    // while STILL hard-blocking `ln -s`, `..` traversal escapes, sibling BOTs, Vault, and host SQLite.
    const ownerMutableOpts = {
      allowedSkillExecDirs: [skillDir],
      allowSkillMutations: true,
      writableOwnSandboxDirs: [workspacePath],
    };
    for (const ownerSkillCmd of [
      `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt`,
      `cd "${skillDir}" && "${join(skillDir, '.venv', 'bin', 'python')}" -c "import os; print('ok')"`,
      `echo '{"model":"X2D"}' > "${join(skillDir, 'config.json')}"`,
      `uv --version && mkdir -p "${join(workspacePath, 'bambu-env')}" && uv venv "${join(workspacePath, 'bambu-env', '.venv')}" && uv pip install --python "${join(workspacePath, 'bambu-env', '.venv', 'bin', 'python')}" -r "${join(skillDir, 'requirements.txt')}"`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(
          ownerSkillCmd,
          dataRoot,
          join(root, 'external-project'),
          join(root, 'external-project'),
          [],
          [workspacePath],
          0,
          undefined,
          undefined,
          ownerMutableOpts,
        ),
        false,
        `expected Owner skill/sandbox setup command to pass data-root guard: ${ownerSkillCmd}`,
      );
    }
    for (const stillZeroFloorCmd of [
      `ln -s ../../tidehand.db "${join(skillDir, 'leak')}"`,
      `cd "${skillDir}" && cat ../../workspace.sqlite`,
      `cd "${skillDir}" && ls ../../vault`,
      `cd "${skillDir}" && ls ../../bots/other-bot`,
      `ls "${join(dataRoot, 'skills')}"`,
      `cat "${join(dataRoot, 'skills', 'disabled-skill', 'SKILL.md')}"`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(
          stillZeroFloorCmd,
          dataRoot,
          join(root, 'external-project'),
          join(root, 'external-project'),
          [],
          [workspacePath],
          0,
          undefined,
          undefined,
          ownerMutableOpts,
        ),
        true,
        `expected zero-floor command to remain hard-blocked even in Owner mutable mode: ${stillZeroFloorCmd}`,
      );
    }

    // macOS Seatbelt carves read-only access for active skill dirs by default, and unlocks writes
    // strictly for host-verified `ownerApprovedDataRootWriteDirs` (never `vault/` or `dataRoot` itself).
    const sbpl = buildMacosSeatbeltProfile({
      workspacePath,
      dataRoot,
      extraReadDirs: [skillDir],
      allowNetwork: false,
    });
    assert.ok(sbpl.includes(skillDir), 'Seatbelt profile must carve read access for active skill dir');
    const approvedSbpl = buildMacosSeatbeltProfile({
      workspacePath: join(root, 'external-project'),
      dataRoot,
      extraReadDirs: [skillDir],
      ownerApprovedDataRootWriteDirs: [skillDir, dataRoot, join(dataRoot, 'vault')],
      allowNetwork: false,
    });
    assert.ok(
      approvedSbpl.includes(`(allow file-write*`) && approvedSbpl.includes(skillDir),
      'Seatbelt must allow approved writes strictly inside active skill dir',
    );
    assert.ok(
      !approvedSbpl.includes(`(subpath ${JSON.stringify(join(dataRoot, 'vault'))})`),
      'Seatbelt must never unlock writes on vault/',
    );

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

    // Under Owner precision boundary:
    // - Owner `trusted` auto-allows `uv venv`, `uv pip install`, and native `write_file` inside active skill dir.
    // - Owner `workspace_auto` / `ask` prompts (`ask`) instead of hard-denying.
    // - Fail-closed unattended / non-owner / Plan Mode / shared group runs stay hard-denied.
    const uvVenvTrusted = evaluateNativeToolDecision({
      profile: { ...autoProfile, permissionPolicy: 'trusted' },
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt` },
      command: `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt`,
      dataRoot,
    });
    assert.equal(uvVenvTrusted.action, 'allow');

    const uvVenvAuto = evaluateNativeToolDecision({
      profile: autoProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt` },
      command: `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt`,
      dataRoot,
    });
    assert.equal(uvVenvAuto.action, 'ask');

    const writeSkillTrustedDecision = evaluateNativeToolDecision({
      profile: { ...autoProfile, permissionPolicy: 'trusted' },
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(skillDir, 'config.json') },
      dataRoot,
    });
    assert.equal(writeSkillTrustedDecision.action, 'allow');

    const writeSkillAutoDecision = evaluateNativeToolDecision({
      profile: autoProfile,
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(skillDir, 'config.json') },
      dataRoot,
    });
    assert.equal(writeSkillAutoDecision.action, 'ask');

    const writeSkillUnattendedDecision = evaluateNativeToolDecision({
      profile: { ...autoProfile, failClosedOnApproval: true },
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(skillDir, 'SKILL.md') },
      dataRoot,
    });
    assert.equal(writeSkillUnattendedDecision.action, 'deny');
    assert.equal(writeSkillUnattendedDecision.denialCode, 'readonly_dir_protected');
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

    // 4. Owner ACP managed Skill & own BOT sandbox writes/uv setup:
    //    - Owner `workspace_auto` routes to interactive approval (`ask`) instead of hard-denying.
    //    - Owner `trusted` (Full access) auto-allows `uv venv` and `write_file` inside active skill dir
    //      and `mkdir -p` inside `ownBotSandboxPath` even from a project-bound session.
    const skillDir = join(dataRoot, 'skills', 'clawhub-bambu-studio-ai');
    const projectRoot = join(root, 'maker-project');
    await mkdir(skillDir, { recursive: true });
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(skillDir, 'requirements.txt'), 'requests\n', 'utf8');

    const skillAutoPrompts: Array<Record<string, unknown>> = [];
    const skillAutoGate = createAcpPermissionGate({
      sessionId: 'sess-parity-skill-auto',
      cwd: projectRoot,
      signal: new AbortController().signal,
      allowedNativeTools: [/^read_file$/u, /^write_file$/u, /^run_command$/u],
      executionProfile: {
        ...profile,
        workspacePath: projectRoot,
        ownBotSandboxPath: workspacePath,
        allowedSkillDirs: [skillDir],
      },
      dataRoot,
      askApproval: async (details) => {
        skillAutoPrompts.push(details);
        return { decision: 'allow' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    const autoSkillWriteRes = await skillAutoGate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-skill-auto',
      toolCall: {
        toolCallId: 'c-skill-write-auto',
        name: 'write_file',
        kind: 'write',
        rawInput: { path: join(skillDir, 'config.json'), content: '{"model":"X2D"}' },
      },
      options: opts,
    });
    assert.equal((autoSkillWriteRes.outcome as { optionId?: string })?.optionId, 'allow');
    assert.equal(skillAutoPrompts.length, 1);

    const autoUvRes = await skillAutoGate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-skill-auto',
      toolCall: {
        toolCallId: 'c-skill-uv-auto',
        name: 'run_command',
        kind: 'execute',
        rawInput: { command: `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt` },
      },
      options: opts,
    });
    assert.equal((autoUvRes.outcome as { optionId?: string })?.optionId, 'allow');
    assert.equal(skillAutoPrompts.length, 2);

    const skillTrustedPrompts: Array<Record<string, unknown>> = [];
    const skillTrustedGate = createAcpPermissionGate({
      sessionId: 'sess-parity-skill-trusted',
      cwd: projectRoot,
      signal: new AbortController().signal,
      allowedNativeTools: [/^read_file$/u, /^write_file$/u, /^run_command$/u],
      executionProfile: {
        ...profile,
        permissionPolicy: 'trusted',
        workspacePath: projectRoot,
        ownBotSandboxPath: workspacePath,
        allowedSkillDirs: [skillDir],
      },
      dataRoot,
      askApproval: async (details) => {
        skillTrustedPrompts.push(details);
        return { decision: 'allow' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    const trustedUvRes = await skillTrustedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-skill-trusted',
      toolCall: {
        toolCallId: 'c-skill-uv-trusted',
        name: 'run_command',
        kind: 'execute',
        rawInput: { command: `cd "${skillDir}" && uv venv .venv && uv pip install -r requirements.txt` },
      },
      options: opts,
    });
    assert.equal((trustedUvRes.outcome as { optionId?: string })?.optionId, 'allow');
    const trustedOwnSandboxRes = await skillTrustedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-skill-trusted',
      toolCall: {
        toolCallId: 'c-sandbox-uv-trusted',
        name: 'run_command',
        kind: 'execute',
        rawInput: {
          command: `uv --version && mkdir -p "${join(workspacePath, 'bambu-env')}" && uv venv "${join(workspacePath, 'bambu-env', '.venv')}" && uv pip install --python "${join(workspacePath, 'bambu-env', '.venv', 'bin', 'python')}" -r "${join(skillDir, 'requirements.txt')}"`,
        },
      },
      options: opts,
    });
    assert.equal((trustedOwnSandboxRes.outcome as { optionId?: string })?.optionId, 'allow');
    const trustedSkillWriteRes = await skillTrustedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-skill-trusted',
      toolCall: {
        toolCallId: 'c-skill-write-trusted',
        name: 'write_file',
        kind: 'write',
        rawInput: { path: join(skillDir, 'config.json'), content: '{"model":"X2D"}' },
      },
      options: opts,
    });
    assert.equal((trustedSkillWriteRes.outcome as { optionId?: string })?.optionId, 'allow');
    assert.equal(skillTrustedPrompts.length, 0);

    // Zero-floor sibling BOT & DB still hard-denied even under Owner trusted!
    const trustedDbRes = await skillTrustedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-parity-skill-trusted',
      toolCall: {
        toolCallId: 'c-db-trusted',
        name: 'run_command',
        kind: 'execute',
        rawInput: { command: `cat "${dbFile}"` },
      },
      options: opts,
    });
    assert.equal((trustedDbRes.outcome as { optionId?: string })?.optionId, 'reject');
    assert.equal(skillTrustedGate.getRejectedPermissions().at(-1)?.reason, 'data_root_protected');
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

test('CR P0-1..4 & P1-1..4 regressions: uv run $PATH/dest hardening, ln cwd escape, unattended shell-tool, scoped Seatbelt unlock, Pi write_file parity, readonly Flow, and session list steer filtering', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-cr-548-'));
  const dataRoot = join(root, 'app-data');
  const botWs = join(dataRoot, 'bots', 'bot-1');
  const projectRoot = join(root, 'project-a');
  const skillA = join(dataRoot, 'skills', 'skill-a');
  const skillB = join(dataRoot, 'skills', 'skill-b');
  await mkdir(join(skillA, 'scripts'), { recursive: true });
  await mkdir(join(skillB, 'scripts'), { recursive: true });
  await mkdir(botWs, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  const scriptA = join(skillA, 'scripts', 'bambu.py');
  await writeFile(join(skillA, 'SKILL.md'), '# Skill A\n', 'utf8');
  await writeFile(scriptA, 'print("ok")\n', 'utf8');
  await writeFile(join(skillB, 'SKILL.md'), '# Skill B\n', 'utf8');
  await writeFile(join(dataRoot, 'tidehand.db'), 'db', 'utf8');

  const store = openWorkspace(dataRoot);
  try {
    // PoC 1 & PoC 2 (P0-1): Read-only `uv run` MUST block arbitrary $PATH commands & write-target flags inside skillDir.
    const roOpts = { allowedSkillExecDirs: [skillA, skillB] };
    for (const badCmd of [
      `cd "${skillA}" && uv run rm -rf SKILL.md`,
      `cd "${skillA}" && uv run python3 -c "import os; print(open('../../vault/secret').read())"`,
      `cd "${skillA}" && uv run bash -c "rm -rf SKILL.md"`,
      `uv run --cache-dir "${join(skillA, 'pwn-cache')}" "${scriptA}"`,
      `uv run --project "${skillA}" "${scriptA}"`,
      `uv run --directory "${skillA}" "${scriptA}"`,
      `uv run --python "${join(skillA, '.venv', 'bin', 'python')}" "${scriptA}"`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(badCmd, dataRoot, projectRoot, projectRoot, [], [], 0, undefined, undefined, roOpts),
        true,
        `expected read-only uv run vector to be blocked: ${badCmd}`,
      );
    }
    // Versioned pip3.12 read-only requirements consumption into external venv still works.
    assert.equal(
      shellReferencesDataRoot(
        `pip3.12 install -r "${join(skillA, 'requirements.txt')}"`,
        dataRoot,
        projectRoot,
        projectRoot,
        [],
        [],
        0,
        undefined,
        undefined,
        roOpts,
      ),
      false,
    );

    // PoC 3 (P0-4): `cd` into mutable skill dir or ownBotSandbox MUST still hard-block `ln -s` (with or without substitution).
    const ownerMutableOpts = {
      allowedSkillExecDirs: [skillA, skillB],
      allowSkillMutations: true,
      writableOwnSandboxDirs: [botWs],
    };
    for (const lnCmd of [
      `cd "${skillA}" && ln -s foo bar`,
      `cd "${skillA}" && ln -s "$(printf '.')./$(printf '.')./vault" leak`,
      `cd "${botWs}" && ln -s "$(printf '.')./$(printf '.')./bots/other-bot" leak`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(
          lnCmd,
          dataRoot,
          projectRoot,
          projectRoot,
          [],
          [botWs],
          0,
          undefined,
          undefined,
          ownerMutableOpts,
        ),
        true,
        `expected ln symlink escape inside dataRoot to be blocked: ${lnCmd}`,
      );
    }

    // PoC 7 (P1-2 & P1-4): Read-only Flow (`allowNativeFileWrites: false`) and unattended (`failClosedOnApproval: true`)
    // MUST hard-deny mutating Skill via Shell with `readonly_dir_protected` (not misleading `data_root_protected`).
    const baseProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: false,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: projectRoot,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
      allowedSkillDirs: [skillA],
    };
    const roFlowShellDecision = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `echo pwn > "${join(skillA, 'SKILL.md')}"` },
      command: `echo pwn > "${join(skillA, 'SKILL.md')}"`,
      dataRoot,
    });
    assert.equal(roFlowShellDecision.action, 'deny');
    assert.equal(roFlowShellDecision.denialCode, 'readonly_dir_protected');

    const unattendedShellDecision = evaluateNativeToolDecision({
      profile: { ...baseProfile, allowNativeFileWrites: true, failClosedOnApproval: true },
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `cd "${skillA}" && uv run rm -rf SKILL.md` },
      command: `cd "${skillA}" && uv run rm -rf SKILL.md`,
      dataRoot,
    });
    assert.equal(unattendedShellDecision.action, 'deny');

    // ACP gate must also reject unattended trusted writes to skillDir (`readonly_dir_protected`).
    const unattendedGate = createAcpPermissionGate({
      sessionId: 'sess-unattended',
      cwd: projectRoot,
      signal: new AbortController().signal,
      allowedNativeTools: [/^write_file$/u],
      executionProfile: { ...baseProfile, allowNativeFileWrites: true, failClosedOnApproval: true },
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const unattendedWriteRes = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: {
        toolCallId: 'c-unatt-w',
        name: 'write_file',
        kind: 'write',
        rawInput: { path: join(skillA, 'SKILL.md'), content: 'pwn' },
      },
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });
    assert.equal((unattendedWriteRes.outcome as { optionId?: string })?.optionId, 'reject');
    assert.equal(unattendedGate.getRejectedPermissions().at(-1)?.reason, 'readonly_dir_protected');

    // Setup store records for Pi shell-tool & write-ops & list-sessions checks.
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      name: 'Maker',
      role: 'Maker',
      workspacePath: botWs,
      permissionPolicy: 'trusted',
      allowShell: true,
      version: 1,
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-a',
      slug: 'skill-a',
      name: 'Skill A',
      enabled: true,
      root: skillA,
      version: 1,
    });
    store.put(STORE_TABLES.skills, {
      id: 'skill-b',
      slug: 'skill-b',
      name: 'Skill B',
      enabled: true,
      root: skillB,
      version: 1,
    });
    store.put(STORE_TABLES.projects, {
      id: 'prj-a',
      name: 'Project A',
      rootPath: projectRoot,
      leadBotId: 'bot-1',
      memberBotIds: ['bot-1'],
      archived: false,
      version: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-prj',
      botId: 'bot-1',
      projectId: 'prj-a',
      title: 'Project Session',
      createdAt: 1,
      updatedAt: 1,
      version: 1,
    });

    const mkExec = (run: Run, workspacePath: string): Execution => ({
      run,
      prepared: makePrepared({ workspacePath, dataRoot }),
      signal: new AbortController().signal,
      attempt: () => 'attempt-1',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({ ok: true, result: {} }),
      ask: async () => ({ decision: 'deny' }),
    });

    // PoC 4 (P0-2): Unattended scheduled run under `trusted` MUST reject mutating Skill in `shell-tool.ts`.
    const schedExec = mkExec(
      makeRun({
        trigger: 'schedule',
        target: { sessionId: 'sess-prj' },
        origin: { kind: 'schedule', unattended: true },
      }),
      projectRoot,
    );
    await assert.rejects(
      () =>
        prepareShellExecution({
          store,
          execution: schedExec,
          toolName: 'run_shell',
          command: `echo pwned > "${join(skillA, 'SKILL.md')}"`,
          dataRoot,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // PoC 5 (P0-3): In `workspace_auto`, unrelated `npm install` MUST NOT unlock Seatbelt writes for skillA, skillB, or botWs;
    // whereas `cd skillA && uv venv .venv` unlocks ONLY skillA (keeping skillB & botWs read-only) and records approval reason.
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      name: 'Maker',
      role: 'Maker',
      workspacePath: botWs,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
      version: 2,
    });
    const autoExec = mkExec(makeRun({ target: { sessionId: 'sess-prj' } }), projectRoot);
    const npmPrep = await prepareShellExecution({
      store,
      execution: autoExec,
      toolName: 'run_shell',
      command: 'npm install',
      allowNetwork: true,
      dataRoot,
    });
    assert.equal(npmPrep.mustApprove, true);
    if (npmPrep.plan.sandboxed && npmPrep.plan.profile) {
      const writeLine = npmPrep.plan.profile.split('\n').find((line) => line.startsWith('(allow file-write*')) ?? '';
      assert.equal(writeLine.includes(skillA), false, 'unrelated npm install must not unlock skillA writes');
      assert.equal(writeLine.includes(skillB), false, 'unrelated npm install must not unlock skillB writes');
      assert.equal(writeLine.includes(botWs), false, 'unrelated npm install must not unlock botWs writes');
    }

    const uvSkillAPrep = await prepareShellExecution({
      store,
      execution: autoExec,
      toolName: 'run_shell',
      command: `cd "${skillA}" && uv venv .venv`,
      dataRoot,
    });
    assert.equal(uvSkillAPrep.mustApprove, true);
    const unlockReason = uvSkillAPrep.assessment.reasons.find((r) => r.includes('skill-a'));
    assert.ok(unlockReason);
    const localizedUnlock = mapAttentionReasonCode(unlockReason);
    assert.equal(localizedUnlock?.key, 'attention.reason.shellTargetedWriteUnlock');
    assert.equal(localizedUnlock?.params?.dirs, 'skill-a');
    if (uvSkillAPrep.plan.sandboxed && uvSkillAPrep.plan.profile) {
      const writeLine =
        uvSkillAPrep.plan.profile.split('\n').find((line) => line.startsWith('(allow file-write*')) ?? '';
      assert.equal(writeLine.includes(skillA), true, 'approved skillA command must unlock skillA writes');
      assert.equal(writeLine.includes(skillB), false, 'approved skillA command must keep unrelated skillB read-only');
      assert.equal(writeLine.includes(botWs), false, 'approved skillA command must keep unrelated botWs read-only');
    }

    // PoC 6 (P1-1): Pi `write_file` parity — prompts (`external: true`) in `workspace_auto` and writes directly in `trusted`.
    let writeApproveCalls = 0;
    await executeWorkspaceWrite(
      store,
      autoExec,
      'write_file',
      { path: join(skillA, 'config.json'), content: '{"model":"X2D"}' },
      () => {},
      async (_p, meta) => {
        writeApproveCalls += 1;
        assert.equal(meta?.external, true);
      },
      undefined,
      undefined,
      dataRoot,
    );
    assert.equal(writeApproveCalls, 1);

    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      name: 'Maker',
      role: 'Maker',
      workspacePath: botWs,
      permissionPolicy: 'trusted',
      allowShell: true,
      version: 3,
    });
    const trustedExec = mkExec(makeRun({ target: { sessionId: 'sess-prj' } }), projectRoot);
    let trustedWriteApproveCalls = 0;
    await executeWorkspaceWrite(
      store,
      trustedExec,
      'write_file',
      { path: join(skillA, 'config.json'), content: '{"model":"X2D-trusted"}' },
      () => {},
      async () => {
        trustedWriteApproveCalls += 1;
      },
      undefined,
      undefined,
      dataRoot,
    );
    assert.equal(trustedWriteApproveCalls, 0);

    // P1-3: Session list `listBotConversations` skips `isSupersededSteerRun` so real failure badge is preserved.
    store.put(STORE_TABLES.runs, {
      id: 'run-active-failed',
      version: 1,
      status: 'failed',
      lastSeq: 2,
      text: '',
      createdAt: 1000,
      endedAt: 2000,
      error: 'MODEL_PROVIDER_FAILED',
      request: {
        requestId: 'r-fail',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-prj' },
      },
    });
    store.put(STORE_TABLES.runs, {
      id: 'run-steered-placeholder',
      version: 1,
      status: 'cancelled',
      lastSeq: 2,
      text: '',
      createdAt: 1500,
      endedAt: 1501,
      steeredIntoRunId: 'run-active-failed',
      request: {
        requestId: 'r-steer',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-prj' },
      },
    });
    const listed = listBotConversations({ store, assertBotExists: () => {} }, { botId: 'bot-1' }) as Array<{
      id: string;
      runtimeSummary?: { state?: string; lastError?: string };
    }>;
    const prjRow = listed.find((s) => s.id === 'sess-prj');
    assert.equal(prjRow?.runtimeSummary?.state, 'error');
    assert.equal(prjRow?.runtimeSummary?.lastError, 'MODEL_PROVIDER_FAILED');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
