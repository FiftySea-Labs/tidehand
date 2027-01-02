import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Data, Execution, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createProjectsDomain } from './projects/index';
import { prepareShellExecution, type ShellApprovalRequest } from './shell-tool';
import { createTerminalManager } from './terminal-tools';
import { createTools } from './tools';
import { evaluateNativeToolDecision, type ToolExecutionProfile } from '../models/execution-profile';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
import { openWorkspace } from '../storage/sqlite';
import {
  buildVisibleProjectProtectedTargets,
  collectActiveProjectProtections,
  inspectShellProjectProtection,
} from '../policy/project-shell-guard';
import { assessShellCommand } from '../policy/shell-guard';

function setupProjectGuardFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'th-proj-shell-guard-'));
  const dataRoot = join(root, 'data');
  const projARoot = join(root, 'Invest');
  const projBRoot = join(root, 'Research');
  const botWorkspace = join(root, 'bot-ws');
  for (const dir of [dataRoot, projARoot, projBRoot, botWorkspace]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(projARoot, '04-Research'), { recursive: true });
  mkdirSync(join(projARoot, 'sources'), { recursive: true });
  mkdirSync(join(projBRoot, '01-Papers'), { recursive: true });
  writeFileSync(join(projARoot, '04-Research', 'report.md'), '# Source report\n', 'utf8');
  writeFileSync(join(projARoot, 'sources', 'raw.md'), '# Raw\n', 'utf8');
  writeFileSync(join(projBRoot, '01-Papers', 'paper.md'), '# Paper\n', 'utf8');

  const store = openWorkspace(dataRoot);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const aclStore = createRemoteAclStore(store);
  const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
  const projects = createProjectsDomain(store, { dataRoot });

  store.put(STORE_TABLES.bots, {
    id: 'bot-trader',
    name: 'Trader BOT',
    workspacePath: botWorkspace,
    permissionPolicy: 'trusted',
    allowShell: true,
    archived: false,
  });
  store.put(STORE_TABLES.bots, {
    id: 'bot-auto',
    name: 'Auto BOT',
    workspacePath: botWorkspace,
    permissionPolicy: 'workspace_auto',
    allowShell: true,
    archived: false,
  });

  const projA = projects.createProject({
    name: 'Invest',
    rootPath: projARoot,
    leadBotId: 'bot-trader',
    immutableDirs: ['04-Research', 'sources'],
  });
  const projB = projects.createProject({
    name: 'Research',
    rootPath: projBRoot,
    leadBotId: 'bot-auto',
    immutableDirs: ['01-Papers'],
  });
  mkdirSync(join(projARoot, '.tidehand', 'memory'), { recursive: true });
  writeFileSync(join(projARoot, '.tidehand', 'memory', 'MEMORY.md'), '# Memory\n', 'utf8');

  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-proj-a',
    botId: 'bot-trader',
    projectId: projA.id,
    title: 'Weekly review',
    purpose: 'chat',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
  });

  const makeExecution = (overrides?: {
    botId?: string;
    trigger?: Run['request']['trigger'];
    sessionId?: string;
    origin?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }): Execution => {
    const run = {
      id: `run-${Math.random().toString(36).slice(2, 8)}`,
      lastSeq: 0,
      status: 'running',
      createdAt: Date.now(),
      text: '',
      steps: [],
      request: {
        requestId: 'req-1',
        trigger: overrides?.trigger ?? 'bot_message',
        executor: { kind: 'bot', id: overrides?.botId ?? 'bot-trader' },
        target: overrides?.sessionId ? { sessionId: overrides.sessionId } : {},
        origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID, ...(overrides?.origin ?? {}) },
        input: { text: 'test' },
      },
    } as unknown as Run;
    return {
      run,
      prepared: {
        sessionMode: 'new_owned',
        messages: [],
        contextFingerprint: 'fp',
        metadata: overrides?.metadata ?? {},
      },
      signal: new AbortController().signal,
      ask: async () => ({ decision: 'deny' }),
      emit: () => {},
      emitStream: () => {},
      checkpoint: async () => {},
    } as unknown as Execution;
  };

  return {
    root,
    dataRoot,
    projA,
    projB,
    projARoot,
    projBRoot,
    botWorkspace,
    store,
    aclStore,
    ownerPolicy,
    makeExecution,
  };
}

const SCREENSHOT_PROBE_CMD =
  'ls -la ~/.tidehand 2>/dev/null | head -40; ls -la ~/Library/Application\\ Support 2>/dev/null | grep -i tide | head; ls -la ~/.local/share/tidehand 2>/dev/null | head -40';

test('AC-1: non-project ~/.tidehand probe under Owner trusted (including delegated sub-BOT) triggers zero approvals across Pi shell, terminal_write, and native CLI', async (t) => {
  const { store, dataRoot, projARoot, ownerPolicy, makeExecution } = setupProjectGuardFixture(t);

  // 1a. Pi run_shell in 1:1 Project session
  const exec1to1 = makeExecution({ sessionId: 'sess-proj-a' });
  const prep1to1 = await prepareShellExecution({
    store,
    execution: exec1to1,
    toolName: 'run_shell',
    command: SCREENSHOT_PROBE_CMD,
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(prep1to1.trustedOwnerBypass, true);
  assert.equal(prep1to1.mustApprove, false);
  assert.deepEqual(prep1to1.assessment.projectProtection?.hits ?? [], []);
  assert.equal(prep1to1.assessment.reasons.includes('SHELL_PROJECT_METADATA'), false);

  // 1b. Pi run_shell in interactive delegated sub-BOT (`object_call`)
  const execDelegated = makeExecution({
    trigger: 'object_call',
    origin: { parentRunId: 'run-parent', projectId: undefined },
  });
  const prepDelegated = await prepareShellExecution({
    store,
    execution: execDelegated,
    toolName: 'run_shell',
    command: SCREENSHOT_PROBE_CMD,
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(prepDelegated.trustedOwnerBypass, true);
  assert.equal(prepDelegated.mustApprove, false);

  // 2. Native CLI (Claude / Codex / ACP) evaluateNativeToolDecision
  const protections = collectActiveProjectProtections(store, projARoot);
  const nativeProfile: ToolExecutionProfile = {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeFileWrites: true,
    allowNativeShell: true,
    allowNativeWeb: true,
    workspacePath: projARoot,
    permissionPolicy: 'trusted',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    dataRoot,
    projectProtections: protections,
  };
  const nativeRes = evaluateNativeToolDecision({
    profile: nativeProfile,
    toolName: 'Bash',
    isWrite: false,
    isShell: true,
    input: { command: SCREENSHOT_PROBE_CMD },
  });
  assert.equal(nativeRes.action, 'allow');

  // 3. Background terminal_write under Owner trusted
  const terminals = createTerminalManager();
  t.after(() => terminals.closeAll());
  let writeApprovals = 0;
  const started = await terminals.start({
    store,
    execution: exec1to1,
    input: { command: 'cat' },
    intent: () => {},
    approveShell: async () => {
      writeApprovals += 1;
    },
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  await terminals.write({
    store,
    execution: exec1to1,
    input: { terminalId: started.terminalId, data: `${SCREENSHOT_PROBE_CMD}\n` },
    intent: () => {},
    approveShell: async () => {
      writeApprovals += 1;
    },
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(writeApprovals, 0);
});

test('AC-2: immutableDirs enforces canonical project-root anchoring, read/write separation, companion notes exemption, and cross-project coverage', async (t) => {
  const { store, dataRoot, projARoot, projBRoot, ownerPolicy, makeExecution } = setupProjectGuardFixture(t);
  const execProjA = makeExecution({ sessionId: 'sess-proj-a' });
  const protections = collectActiveProjectProtections(store, projARoot);

  // Read-only access to immutableDirs (even mixed with out-of-workspace reads or writing to non-immutable summary) passes
  for (const cmd of [
    'cat 04-Research/report.md && ls -la ~/Desktop',
    'cat 04-Research/report.md > summary.md',
    'cp 04-Research/report.md working-copy.md',
    'ls /tmp/sources',
    'echo sources > notes.md',
    'echo "# Note" > 04-Research/report.notes.md',
  ]) {
    const prep = await prepareShellExecution({
      store,
      execution: execProjA,
      toolName: 'run_shell',
      command: cmd,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(prep.mustApprove, false, `Expected zero approval for read/safe command: ${cmd}`);
  }

  // Write / delete / move targeting immutableDirs inside Project A requires high-risk approval with specific reason & P1 target
  const writeImm = await prepareShellExecution({
    store,
    execution: execProjA,
    toolName: 'run_shell',
    command: 'echo tamper > 04-Research/report.md',
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(writeImm.mustApprove, true);
  assert.ok(writeImm.assessment.reasons.includes('SHELL_PROJECT_IMMUTABLE_WRITE'));
  assert.deepEqual(writeImm.projectProtectedTargets, [{ projectName: 'Invest', relPath: '04-Research/report.md' }]);

  const delImm = await prepareShellExecution({
    store,
    execution: execProjA,
    toolName: 'run_shell',
    command: 'rm -rf 04-Research',
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(delImm.mustApprove, true);
  assert.ok(delImm.assessment.reasons.includes('SHELL_PROJECT_IMMUTABLE_DELETE'));

  const mvImm = await prepareShellExecution({
    store,
    execution: execProjA,
    toolName: 'run_shell',
    command: 'mv 04-Research/report.md /tmp/moved.md',
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(mvImm.mustApprove, true);
  assert.ok(mvImm.assessment.reasons.includes('SHELL_PROJECT_IMMUTABLE_DELETE'));

  // Cross-project: bot-trader is NOT bound to projB, yet writing to projB's immutableDirs is still blocked!
  const crossProjCmd = `echo tamper > "${join(projBRoot, '01-Papers', 'paper.md')}"`;
  const crossPrep = await prepareShellExecution({
    store,
    execution: execProjA,
    toolName: 'run_shell',
    command: crossProjCmd,
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(crossPrep.mustApprove, true);
  assert.ok(crossPrep.assessment.reasons.includes('SHELL_PROJECT_IMMUTABLE_WRITE'));
  assert.deepEqual(crossPrep.projectProtectedTargets, [{ projectName: 'Research', relPath: '01-Papers/paper.md' }]);

  const nativeCross = evaluateNativeToolDecision({
    profile: {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      workspacePath: projARoot,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
      projectProtections: protections,
    },
    toolName: 'Bash',
    isWrite: false,
    isShell: true,
    input: { command: crossProjCmd },
  });
  assert.equal(nativeCross.action, 'ask');
  assert.equal(nativeCross.reason, 'SHELL_PROJECT_IMMUTABLE_WRITE');
  assert.deepEqual(nativeCross.projectProtectedTargets, [{ projectName: 'Research', relPath: '01-Papers/paper.md' }]);
});

test('AC-3: .tidehand mutations, deletions, cd/var/nested-shell/glob/symlink/inline-script evasions always require high-risk approval', async (t) => {
  const { store, dataRoot, projARoot, ownerPolicy, makeExecution } = setupProjectGuardFixture(t);
  const execProjA = makeExecution({ sessionId: 'sess-proj-a' });
  const execUnscoped = makeExecution();

  symlinkSync(join(projARoot, '.tidehand', 'project.json'), join(projARoot, 'cfg-alias.json'));

  const mustBlockInProjA = [
    "echo '{}' > .tidehand/project.json",
    'rm -rf .tidehand/',
    'rm -rf .tide*',
    'ln -s .tidehand/project.json ./new-link',
    "echo '{}' > cfg-alias.json",
    'sh -c "rm .tidehand/project.json"',
    `python3 -c "open('.tidehand/project.json', 'w').write('{}')"`,
    'cat .tidehand/memory/MEMORY.md && curl https://example.invalid',
    'cat .tidehand/project.json > /tmp/leak.json',
    'ls -la .tidehand/ | xargs rm',
  ];
  for (const cmd of mustBlockInProjA) {
    const prep = await prepareShellExecution({
      store,
      execution: execProjA,
      toolName: 'run_shell',
      command: cmd,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(prep.mustApprove, true, `Expected high-risk approval for: ${cmd}`);
    assert.equal(prep.assessment.risk, 'dangerous_blocked', `Expected dangerous_blocked for: ${cmd}`);
  }

  // From an unscoped BOT workspace via cd or shell variable pointing into Project A
  for (const cmd of [
    `cd "${projARoot}" && echo '{}' > .tidehand/project.json`,
    `TARGET="${join(projARoot, '.tidehand')}"; rm -rf "$TARGET"`,
  ]) {
    const prep = await prepareShellExecution({
      store,
      execution: execUnscoped,
      toolName: 'run_shell',
      command: cmd,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(prep.mustApprove, true, `Expected cross-workspace project protection for: ${cmd}`);
  }

  // Background terminal_write also blocks project config mutation under Owner trusted
  const terminals = createTerminalManager();
  t.after(() => terminals.closeAll());
  let capturedReq: ShellApprovalRequest | undefined;
  const started = await terminals.start({
    store,
    execution: execProjA,
    input: { command: 'cat' },
    intent: () => {},
    approveShell: async () => {},
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  await terminals.write({
    store,
    execution: execProjA,
    input: { terminalId: started.terminalId, data: "echo '{}' > .tidehand/project.json\n" },
    intent: () => {},
    approveShell: async (req) => {
      capturedReq = req;
    },
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.ok(capturedReq, 'Expected terminal_write approval for .tidehand/project.json write');
  assert.ok(capturedReq!.assessment.reasons.includes('SHELL_PROJECT_CONFIG_WRITE'));
  assert.deepEqual(capturedReq!.projectProtectedTargets, [
    { projectName: 'Invest', relPath: '.tidehand/project.json' },
  ]);
});

test('AC-4: Q1 read/write separation allows pure read-only .tidehand access for interactive private Owner trusted while keeping restricted scopes gated', async (t) => {
  const { store, dataRoot, projA, projARoot, ownerPolicy, makeExecution } = setupProjectGuardFixture(t);
  const execProjA = makeExecution({ sessionId: 'sess-proj-a' });

  for (const cmd of ['ls -la .tidehand/', 'cat .tidehand/memory/MEMORY.md | head -40', 'cat .tidehand/project.json']) {
    const prep = await prepareShellExecution({
      store,
      execution: execProjA,
      toolName: 'run_shell',
      command: cmd,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(prep.mustApprove, false, `Expected Q1 read-only passthrough for Owner trusted: ${cmd}`);
  }

  // Explicit allowNetwork: true stays gated on `.tidehand/` read
  const prepNet = await prepareShellExecution({
    store,
    execution: execProjA,
    toolName: 'run_shell',
    command: 'cat .tidehand/project.json',
    allowNetwork: true,
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(prepNet.mustApprove, true);

  // Shared session keeps `.tidehand/` read gated
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-shared',
    botId: 'bot-trader',
    projectId: projA.id,
    title: 'Shared',
    purpose: 'chat',
    visibility: 'shared',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
  });
  const prepShared = await prepareShellExecution({
    store,
    execution: makeExecution({ sessionId: 'sess-shared' }),
    toolName: 'run_shell',
    command: 'cat .tidehand/project.json',
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(prepShared.mustApprove, true);
  assert.ok(prepShared.assessment.reasons.includes('SHELL_PROJECT_METADATA_READ'));

  // Non-trusted (`workspace_auto`) keeps `.tidehand/` read gated
  const prepAuto = await prepareShellExecution({
    store,
    execution: makeExecution({ botId: 'bot-auto' }),
    toolName: 'run_shell',
    command: `cat "${join(projARoot, '.tidehand', 'project.json')}"`,
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.equal(prepAuto.mustApprove, true);
});

test('AC-5 & P1: attention presentation formats immutable reasons & target summary while redacting unauthorized projects for non-owners', () => {
  const report = inspectShellProjectProtection('echo x > /tmp/fake-proj/04-Research/report.md', '/tmp/fake-proj', [
    { rootPath: '/tmp/fake-proj', projectId: 'p-secret', projectName: 'SecretProj', immutableDirs: ['04-Research'] },
  ]);
  assert.equal(report.hasMutationOrUnverified, true);
  assert.deepEqual(report.mutationReasonCodes, ['SHELL_PROJECT_IMMUTABLE_WRITE']);

  // Owner sees projectName + relPath
  const ownerTargets = buildVisibleProjectProtectedTargets(report, { nonOwner: false });
  assert.deepEqual(ownerTargets, [{ projectName: 'SecretProj', relPath: '04-Research/report.md' }]);

  // Non-owner without project grant sees NOTHING (zero leakage)
  const guestDeniedTargets = buildVisibleProjectProtectedTargets(report, {
    nonOwner: true,
    canSeeProjectId: () => false,
  });
  assert.equal(guestDeniedTargets, undefined);

  // Attention presenter renders both immutable reason and target line cleanly
  const { presentation } = buildAttentionPresentation(
    {
      type: 'controlled_shell',
      toolName: 'run_shell',
      reason: 'SHELL_DANGEROUS_COMMAND_REVIEW',
      shellRisk: 'dangerous_blocked',
      shellReasons: ['SHELL_PROJECT_IMMUTABLE_WRITE'],
      projectProtectedTargets: ownerTargets,
      sandboxed: false,
    },
    'approval',
    { rawInput: { command: 'echo x > /tmp/fake-proj/04-Research/report.md' } },
  );
  assert.deepEqual(
    presentation.risk.reasons.map((r) => r.key),
    ['attention.reason.shellProjectImmutableWrite', 'attention.reason.shellProjectTargets'],
  );
  assert.equal(presentation.risk.reasons[1]?.params?.targets, 'SecretProj · 04-Research/report.md');

  // Standalone assessShellCommand never misclassifies ~/.tidehand as project metadata
  const standalone = assessShellCommand(SCREENSHOT_PROBE_CMD);
  assert.equal(standalone.reasons.includes('SHELL_PROJECT_METADATA'), false);
  assert.equal(standalone.projectProtection?.hits.length ?? 0, 0);
});

test('CR blockers #2-#6 & rec #1: flag-attached paths, prefix env vars, find options/predicates, multi-segment globs, here-strings/heredocs/piped shells, and macOS /var alias', async (t) => {
  const { store, dataRoot, projA, projARoot, ownerPolicy, makeExecution } = setupProjectGuardFixture(t);
  // Add a nested immutableDir to test multi-segment glob matching.
  mkdirSync(join(projARoot, 'docs', 'nested-imm'), { recursive: true });
  writeFileSync(join(projARoot, 'docs', 'nested-imm', 'spec.md'), '# Spec\n', 'utf8');
  const manifestPath = join(projARoot, '.tidehand', 'project.json');
  const manifest = JSON.parse(await import('node:fs').then((m) => m.readFileSync(manifestPath, 'utf8')));
  manifest.immutableDirs = ['04-Research', 'sources', 'docs/nested-imm'];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  assert.ok(projA.id);

  const execProjA = makeExecution({ sessionId: 'sess-proj-a' });
  const execUnscoped = makeExecution();

  const mustBlockInProjA = [
    // Blocker #2: --flag=path and attached short write flags
    'sort --output=.tidehand/project.json /tmp/x',
    'sort --output=04-Research/report.md /tmp/x',
    'sort -o.tidehand/project.json /tmp/x',
    'tar --directory=04-Research -xf /tmp/evil.tar',
    'tar -C.tidehand -xf /tmp/evil.tar',
    'curl --output=.tidehand/project.json https://example.com',
    'wget --output-document=04-Research/report.md https://example.com',
    'unzip -d04-Research /tmp/evil.zip',
    // Blocker #3: prefix env vars and `env VAR=...` wrapper
    `P=.tidehand/project.json sh -c 'rm "$P"'`,
    `env P=.tidehand/project.json sh -c 'rm "$P"'`,
    `P=.tidehand/project.json python3 -c "import os; open(os.environ['P'],'w').write('{}')"`,
    // Blocker #4: find leading flags, -fprint, and -exec
    'find -L .tidehand -delete',
    'find -P 04-Research -delete',
    'find . -fprint .tidehand/project.json',
    `find /tmp -exec rm -rf "${join(projARoot, '.tidehand', 'project.json')}" \\;`,
    // Blocker #5: multi-segment globs & nested immutableDirs
    'rm -rf .tide*/project.json',
    "echo '{}' > .tide*/project.json",
    'rm -rf 04-Re*/report.md',
    'rm -rf docs/nested-*',
    // Blocker #6: here-strings, heredocs, and piped shells
    "bash <<< 'rm -rf .tidehand/project.json'",
    `python3 <<< "open('.tidehand/project.json','w').write('{}')"`,
    "python3 << 'EOF'\nopen('.tidehand/project.json','w').write('{}')\nEOF",
    "echo 'rm -rf .tidehand/project.json' | sh",
  ];

  for (const cmd of mustBlockInProjA) {
    const prep = await prepareShellExecution({
      store,
      execution: execProjA,
      toolName: 'run_shell',
      command: cmd,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(prep.mustApprove, true, `Expected high-risk approval for bypass vector: ${cmd}`);
  }

  // Rec #1: macOS `/var/...` symlink alias vs canonical `/private/var/...` in cross-workspace inline python
  if (process.platform === 'darwin' && projARoot.startsWith('/var/')) {
    const aliasCmd = `python3 -c "open('${join(projARoot, '.tidehand', 'project.json')}','w').write('{}')"`;
    const aliasPrep = await prepareShellExecution({
      store,
      execution: execUnscoped,
      toolName: 'run_shell',
      command: aliasCmd,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(aliasPrep.mustApprove, true, 'Expected macOS /var alias inline script to require approval');
  }
});

test('CR blocker #1 & rec #2-#4: restricted .tidehand reads cannot reuse session approval cache, offline trusted shared read is non-destructive, home cwd avoids ~/.tidehand false positive, and terminal_write honors networkRequested', async (t) => {
  const { store, dataRoot, projA, projARoot, ownerPolicy, makeExecution } = setupProjectGuardFixture(t);
  writeFileSync(join(projARoot, 'README.md'), 'hello readme\n', 'utf8');

  // Rec #2: Native CLI with workspacePath === homedir() must not treat ~/.tidehand as project metadata
  const homeDecision = evaluateNativeToolDecision({
    profile: {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      workspacePath: homedir(),
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
    },
    toolName: 'Bash',
    isWrite: false,
    isShell: true,
    input: { command: 'touch ~/.tidehand/test-non-project-file' },
  });
  assert.equal(homeDecision.action, 'allow');

  // Rec #3: terminal_start with explicit allowNetwork: true propagates networkRequested to terminal_write
  const terminals = createTerminalManager();
  t.after(() => terminals.closeAll());
  const execTrustedProjA = makeExecution({ sessionId: 'sess-proj-a' });
  let capturedTermReq: ShellApprovalRequest | undefined;
  const startedNet = await terminals.start({
    store,
    execution: execTrustedProjA,
    input: { command: 'cat', allowNetwork: true },
    intent: () => {},
    approveShell: async () => {},
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  await terminals.write({
    store,
    execution: execTrustedProjA,
    input: { terminalId: startedNet.terminalId, data: 'cat .tidehand/project.json\n' },
    intent: () => {},
    approveShell: async (req) => {
      capturedTermReq = req;
    },
    principalPolicy: ownerPolicy,
    dataRoot,
  });
  assert.ok(capturedTermReq, 'Expected terminal_write with explicit allowNetwork to gate .tidehand read');
  assert.equal(capturedTermReq!.networkRequested, true);
  assert.equal(capturedTermReq!.projectProtectedApproval, true);

  // Blocker #1 & Rec #4: End-to-end createTools().callTool verification
  store.put(STORE_TABLES.bots, {
    id: 'bot-ask',
    name: 'Ask BOT',
    workspacePath: projARoot,
    permissionPolicy: 'ask',
    allowShell: true,
    archived: false,
  });
  store.put(STORE_TABLES.projects, {
    ...projA,
    memberBotIds: ['bot-ask', 'bot-auto'],
  });
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-ask-a',
    botId: 'bot-ask',
    projectId: projA.id,
    title: 'Ask session',
    purpose: 'chat',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
  });
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-auto-a',
    botId: 'bot-auto',
    projectId: projA.id,
    title: 'Auto session',
    purpose: 'chat',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
  });
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-shared-a',
    botId: 'bot-trader',
    projectId: projA.id,
    title: 'Shared session',
    purpose: 'chat',
    visibility: 'shared',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
  });

  const liveRuns = new Map<string, Run>();
  const fakeRuns = {
    get: (id: string) => liveRuns.get(id),
    list: () => [...liveRuns.values()],
  } as unknown as Parameters<typeof createTools>[1];
  const fakeMcp = {
    find: () => undefined,
    listTools: () => [],
    call: async () => ({}),
  } as unknown as Parameters<typeof createTools>[2];
  const fakeCalls = {} as unknown as Parameters<typeof createTools>[3];
  const fakeReviews = {} as unknown as Parameters<typeof createTools>[4];
  const tools = createTools(store, fakeRuns, fakeMcp, fakeCalls, fakeReviews, undefined, undefined, { dataRoot });

  const runShellViaTools = async (
    botId: string,
    sessionId: string,
    command: string,
    extraInput: Record<string, unknown> = {},
    rememberForSession = false,
  ) => {
    const askedPayloads: Data[] = [];
    const exec = makeExecution({ botId, sessionId, metadata: { projectId: projA.id, workspacePath: projARoot } });
    Object.assign(exec.prepared, { tools: [{ name: 'run_shell' }] });
    exec.ask = async (_kind: string, payload: Data) => {
      askedPayloads.push(payload);
      return { decision: 'allow', ...(rememberForSession ? { rememberForSession: true } : {}) };
    };
    liveRuns.set(exec.run.id, exec.run);
    await tools.callTool(exec, 'attempt-1', `call-${Math.random()}`, 'run_shell', { command, ...extraInput });
    return askedPayloads;
  };

  // 1. In `ask` mode, remembering `cat README.md` (`run_shell:cat`) MUST NOT bypass `cat .tidehand/project.json`!
  const askReadme = await runShellViaTools('bot-ask', 'sess-ask-a', 'cat README.md', {}, true);
  assert.equal(askReadme.length, 1);
  const askMeta = await runShellViaTools('bot-ask', 'sess-ask-a', 'cat .tidehand/project.json', {}, true);
  assert.equal(askMeta.length, 1, 'Prior `run_shell:cat` session approval must NOT bypass .tidehand read');
  assert.equal(askMeta[0]?.riskLevel, 'high');
  assert.equal(askMeta[0]?.sessionScopeKey, undefined);
  assert.equal(askMeta[0]?.reason, 'SHELL_PROJECT_METADATA_READ');

  // 2. In `workspace_auto`, approving `cat .tidehand/project.json` with rememberForSession MUST NOT cache it!
  const autoFirst = await runShellViaTools('bot-auto', 'sess-auto-a', 'cat .tidehand/project.json', {}, true);
  assert.equal(autoFirst.length, 1);
  assert.equal(autoFirst[0]?.sessionScopeKey, undefined);
  const autoSecond = await runShellViaTools('bot-auto', 'sess-auto-a', 'cat .tidehand/project.json', {}, true);
  assert.equal(autoSecond.length, 1, 'Second .tidehand read in workspace_auto must still require approval');

  // 3. In `trusted` shared session (offline read), sensitiveReason is SHELL_PROJECT_METADATA_READ (not SHELL_UNSANDBOXED_REVIEW)
  //    and `destructive` is NOT falsely set to true purely from inherited trusted `allowNetwork: true`!
  const sharedOffline = await runShellViaTools('bot-trader', 'sess-shared-a', 'cat .tidehand/project.json');
  assert.equal(sharedOffline.length, 1);
  assert.equal(sharedOffline[0]?.reason, 'SHELL_PROJECT_METADATA_READ');
  assert.equal(sharedOffline[0]?.destructive, undefined);

  // 4. Explicit `allowNetwork: true` on `.tidehand` read IS marked destructive.
  const sharedExplicitNet = await runShellViaTools('bot-trader', 'sess-shared-a', 'cat .tidehand/project.json', {
    allowNetwork: true,
  });
  assert.equal(sharedExplicitNet.length, 1);
  assert.equal(sharedExplicitNet[0]?.destructive, true);
});
