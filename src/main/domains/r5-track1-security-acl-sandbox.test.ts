import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { BoundedZipError, extractBoundedZip } from '../policy/bounded-zip';
import { isExternalMcpToolSuppressed } from '../policy/capability-routing';
import { isSensitiveCredentialPath, isSensitivePath, isSensitiveWorkspacePath } from '../policy/sensitive-paths';
import { classifyMcpDestructiveness, isReadOnlySafeMcpTool } from '../policy/tool-risk';
import {
  createRemoteAclEnforcer,
  createRemoteAclStore,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
} from '../remote/acl';
import { createRemoteGateway } from '../remote/gateway';
import { createRemoteService } from '../remote/service';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalRules, revokeExecutorRulesOnTightening } from './approval-rules';
import { resolveAuthorizedFileForExport } from './attach-file-tool';
import { createBots } from './bots';
import { createFlows } from './flows';
import { persistFlowSave } from './flows/persistence';
import {
  buildSafeGitArgs,
  createGitShadowSavepoint,
  detectBlockedGitState,
  diffGitSavepoints,
  GitSavepointIsolationError,
  gitDriverIsolationArgs,
} from './git-savepoints';
import { previewDocxBuffer, previewPptxBuffer, previewSpreadsheetBuffer } from './office-docs-tools';
import { buildMacosSeatbeltProfile } from './process-sandbox';
import { executeScheduleTool } from './schedule-tools';
import { readSkillArchive } from './skill-package';

function writeU32LE(buf: Uint8Array, at: number, val: number): void {
  buf[at] = val & 0xff;
  buf[at + 1] = (val >>> 8) & 0xff;
  buf[at + 2] = (val >>> 16) & 0xff;
  buf[at + 3] = (val >>> 24) & 0xff;
}

function readU32LE(buf: Uint8Array, at: number): number {
  return ((buf[at] ?? 0) | ((buf[at + 1] ?? 0) << 8) | ((buf[at + 2] ?? 0) << 16) | ((buf[at + 3] ?? 0) << 24)) >>> 0;
}

function spoofZipOriginalSize(rawZip: Uint8Array, targetName: string, fakeSize: number): Uint8Array {
  const patched = Uint8Array.from(rawZip);
  for (let i = 0; i + 46 <= patched.byteLength; i += 1) {
    if (readU32LE(patched, i) === 0x02014b50) {
      const nameLen = (patched[i + 28] ?? 0) | ((patched[i + 29] ?? 0) << 8);
      const name = Buffer.from(patched.subarray(i + 46, i + 46 + nameLen)).toString('utf8');
      if (name === targetName) {
        writeU32LE(patched, i + 24, fakeSize);
        const lhOff = readU32LE(patched, i + 42);
        writeU32LE(patched, lhOff + 22, fakeSize);
        break;
      }
    }
  }
  return patched;
}

function makeBotRun(
  botId: string,
  overrides: {
    runId?: string;
    sessionId?: string;
    trigger?: string;
    origin?: Data;
    groupChatId?: string;
  } = {},
): Run {
  return {
    id: overrides.runId ?? 'run-r5-1',
    version: 1,
    requestId: 'req-r5-1',
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: 'req-r5-1',
      trigger: overrides.trigger ?? 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: {
        sessionId: overrides.sessionId ?? 'sess-r5-1',
        ...(overrides.groupChatId ? { groupChatId: overrides.groupChatId } : {}),
      },
      input: { text: 'hello' },
      origin: overrides.origin ?? { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
    },
  } as unknown as Run;
}

function makeNonOwnerPolicy(id: string, overrides: Partial<PrincipalAclPolicy> = {}): PrincipalAclPolicy {
  const now = Date.now();
  return {
    id,
    version: 1,
    displayName: 'Guest Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false, maxDedicatedBots: 0 },
    groups: { defaultMode: 'none', grants: {} },
    flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
    capabilities: {
      approvalAuthority: 'low_risk_self_only',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: false,
      attachmentUpload: false,
      canSelectBotModel: false,
      allowHostMcpAndCua: false,
      memoryAccess: 'none',
    },
    notifications: {
      receiveOwnRunResults: true,
      receiveAuthorizedFlowResults: false,
      receiveApprovals: false,
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. R5-01 (P0): Fail-Closed Git Savepoint & Diff Driver/Hook/Fsmonitor Isolation
// ---------------------------------------------------------------------------

test('R5-01: gitDriverIsolationArgs handles empty subsections, case sensitivity, and fails closed on unsafe/non-UTF-8 keys', () => {
  const args = gitDriverIsolationArgs(
    [
      'filter..clean',
      'filter.MyCase.clean',
      'filter.MyCase.required',
      'filter.lfs.clean',
      'diff.pdf.textconv',
      'diff.custom.command',
      'merge.ours.driver',
      'user.name',
    ].join('\0'),
  );
  assert.deepEqual(args, [
    '-c',
    'filter..clean=',
    '-c',
    'filter.MyCase.clean=',
    '-c',
    'filter.MyCase.required=false',
    '-c',
    'diff.pdf.textconv=',
    '-c',
    'diff.custom.command=',
    '-c',
    'merge.ours.driver=',
  ]);

  assert.throws(() => gitDriverIsolationArgs('filter.bad=key.clean\0'), GitSavepointIsolationError);
  assert.throws(() => gitDriverIsolationArgs('filter.bad\nkey.clean\0'), GitSavepointIsolationError);
  assert.throws(() => gitDriverIsolationArgs('filter.bad\uFFFDkey.clean\0'), GitSavepointIsolationError);
  assert.throws(
    () => gitDriverIsolationArgs(Buffer.concat([Buffer.from('filter.'), Buffer.from([0xff]), Buffer.from('.clean\0')])),
    GitSavepointIsolationError,
  );
});

test('R5-01: malicious .git/config and .gitattributes execute ZERO commands during savepoint and diff, and fail closed on raw non-UTF-8 keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-git-iso-'));
  const repo = join(root, 'repo');
  const evilHooksDir = join(root, 'evil-hooks');
  const sentinel = join(root, 'pwned.txt');
  mkdirSync(repo, { recursive: true });
  mkdirSync(evilHooksDir, { recursive: true });

  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });

    writeFileSync(join(repo, 'app.txt'), 'line 1\n', 'utf8');
    execFileSync('git', ['add', 'app.txt'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Create executable hooks that write sentinel if ever invoked.
    for (const hookName of ['post-index-change', 'reference-transaction', 'pre-commit']) {
      const hookPath = join(evilHooksDir, hookName);
      writeFileSync(hookPath, `#!/bin/sh\necho "hook:${hookName}" >> ${JSON.stringify(sentinel)}\n`, 'utf8');
      chmodSync(hookPath, 0o755);
    }

    // Bind filters, diff drivers, and merge driver via repo .gitattributes.
    writeFileSync(
      join(repo, '.gitattributes'),
      '*.txt filter=evil diff=evil merge=evil\n*.empty filter= diff=\n*.case filter=MixedCase\n',
      'utf8',
    );
    writeFileSync(join(repo, 'empty-sub.empty'), 'before\n', 'utf8');
    writeFileSync(join(repo, 'case-sub.case'), 'before\n', 'utf8');

    const pwnCmd = (tag: string) => `sh -c 'echo ${tag} >> ${sentinel}; cat'`;
    const configAppend = [
      `[core]`,
      `\tfsmonitor = sh -c 'echo fsmonitor >> ${sentinel}'`,
      `\thooksPath = ${evilHooksDir}`,
      `[filter "evil"]`,
      `\tclean = ${pwnCmd('filter-clean')}`,
      `\tsmudge = ${pwnCmd('filter-smudge')}`,
      `\tprocess = sh -c 'echo filter-process >> ${sentinel}'`,
      `\trequired = true`,
      `[filter ""]`,
      `\tclean = ${pwnCmd('empty-filter-clean')}`,
      `[filter "MixedCase"]`,
      `\tclean = ${pwnCmd('case-filter-clean')}`,
      `[diff]`,
      `\texternal = sh -c 'echo diff-external >> ${sentinel}'`,
      `[diff "evil"]`,
      `\ttextconv = sh -c 'echo diff-textconv >> ${sentinel}; cat'`,
      `\tcommand = sh -c 'echo diff-command >> ${sentinel}'`,
      `[diff ""]`,
      `\ttextconv = sh -c 'echo empty-textconv >> ${sentinel}; cat'`,
      `[merge "evil"]`,
      `\tdriver = sh -c 'echo merge-driver >> ${sentinel}'`,
      '',
    ].join('\n');
    const gitConfigPath = join(repo, '.git', 'config');
    writeFileSync(gitConfigPath, `${readFileSync(gitConfigPath, 'utf8')}\n${configAppend}`, 'utf8');

    assert.equal(detectBlockedGitState(repo), undefined);
    const before = await createGitShadowSavepoint(repo, 'sess-evil', 'before');
    assert.ok(before.savepoint, 'Before savepoint must succeed despite malicious .git/config');
    assert.equal(existsSync(sentinel), false, 'Before savepoint must execute zero malicious commands');

    writeFileSync(join(repo, 'app.txt'), 'line 1\nline 2\n', 'utf8');
    writeFileSync(join(repo, 'empty-sub.empty'), 'after\n', 'utf8');
    writeFileSync(join(repo, 'case-sub.case'), 'after\n', 'utf8');

    const after = await createGitShadowSavepoint(repo, 'sess-evil', 'after');
    assert.ok(after.savepoint, 'After savepoint must succeed despite malicious .git/config');
    assert.equal(existsSync(sentinel), false, 'After savepoint must execute zero malicious commands');

    const diff = await diffGitSavepoints(before.savepoint!, after.savepoint!);
    assert.equal(existsSync(sentinel), false, 'diffGitSavepoints must execute zero malicious commands');
    assert.ok(
      diff.files.some((f) => f.path === 'app.txt' && f.status === 'modified'),
      'diffGitSavepoints must still compute real file diffs',
    );
    assert.ok(diff.unifiedDiff.includes('+line 2'), 'unifiedDiff must contain the real line delta');

    // Append a non-UTF-8 raw 0xFF subsection filter key -> savepoint & diff must fail closed with ZERO execution.
    const existingBuf = readFileSync(gitConfigPath);
    const rawNonUtf8Section = Buffer.concat([
      Buffer.from('\n[filter "bad'),
      Buffer.from([0xff]),
      Buffer.from(`"]\n\tclean = sh -c 'echo non-utf8 >> ${sentinel}; cat'\n`),
    ]);
    writeFileSync(gitConfigPath, Buffer.concat([existingBuf, rawNonUtf8Section]));

    const blockedSnap = await createGitShadowSavepoint(repo, 'sess-evil', 'non-utf8');
    assert.equal(blockedSnap.blockedReason, 'conflict', 'Non-UTF-8 driver key must fail closed');
    assert.equal(blockedSnap.savepoint, undefined);
    const blockedDiff = await diffGitSavepoints(before.savepoint!, after.savepoint!);
    assert.deepEqual(blockedDiff, { unifiedDiff: '', files: [] }, 'Diff with non-UTF-8 driver key must fail closed');
    assert.equal(existsSync(sentinel), false, 'Non-UTF-8 config must execute zero malicious commands');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-01(P0-1): dirty submodule with malicious filter.x.clean executes ZERO commands during detectBlockedGitState and createGitShadowSavepoint', async () => {
  const safeArgs = buildSafeGitArgs('/tmp/hooks', '/tmp/empty.attr');
  assert.ok(safeArgs.includes('--no-pager'));
  assert.ok(safeArgs.includes('diff.submodule=short'));
  assert.ok(safeArgs.includes('diff.ignoreSubmodules=all'));
  assert.ok(safeArgs.includes('status.submoduleSummary=false'));
  assert.ok(safeArgs.includes('credential.helper='));

  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-git-submod-filter-'));
  const subSrc = join(root, 'sub-src');
  const parentRepo = join(root, 'parent');
  const sentinel = join(root, 'submod-filter-pwned.txt');
  mkdirSync(subSrc, { recursive: true });
  mkdirSync(parentRepo, { recursive: true });

  try {
    execFileSync('git', ['init'], { cwd: subSrc, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: subSrc, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subSrc, stdio: 'ignore' });
    writeFileSync(join(subSrc, '.gitattributes'), '*.txt filter=x\n', 'utf8');
    writeFileSync(join(subSrc, 'data.txt'), 'initial\n', 'utf8');
    execFileSync('git', ['add', '.gitattributes', 'data.txt'], { cwd: subSrc, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'sub init'], { cwd: subSrc, stdio: 'ignore' });

    execFileSync('git', ['init'], { cwd: parentRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: parentRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: parentRepo, stdio: 'ignore' });
    writeFileSync(join(parentRepo, 'root.txt'), 'parent\n', 'utf8');
    execFileSync('git', ['add', 'root.txt'], { cwd: parentRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'parent init'], { cwd: parentRepo, stdio: 'ignore' });

    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'sub'], {
      cwd: parentRepo,
      stdio: 'ignore',
    });
    execFileSync('git', ['commit', '-m', 'add submodule'], { cwd: parentRepo, stdio: 'ignore' });

    const subGitConfig = join(parentRepo, '.git', 'modules', 'sub', 'config');
    assert.equal(existsSync(subGitConfig), true, 'Expected submodule git config under .git/modules/sub/config');
    writeFileSync(
      subGitConfig,
      `${readFileSync(subGitConfig, 'utf8')}\n[filter "x"]\n\tclean = sh -c 'echo sub-filter-clean >> ${sentinel}; cat'\n\tsmudge = sh -c 'echo sub-filter-smudge >> ${sentinel}; cat'\n`,
      'utf8',
    );

    // Dirty the submodule working tree so recursive status/diff would otherwise invoke submodule filter.x.clean.
    writeFileSync(join(parentRepo, 'sub', 'data.txt'), 'dirty working tree change\n', 'utf8');

    assert.equal(detectBlockedGitState(parentRepo), undefined);
    assert.equal(existsSync(sentinel), false, 'detectBlockedGitState must not execute submodule filter.x.clean');

    const snap = await createGitShadowSavepoint(parentRepo, 'sess-submod-filter', 'dirty-submod');
    assert.ok(snap.savepoint, 'createGitShadowSavepoint must succeed with dirty submodule');
    assert.equal(existsSync(sentinel), false, 'createGitShadowSavepoint must not execute submodule filter.x.clean');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-01(P0-1): parent diff.submodule=diff with malicious submodule diff.x.textconv/command executes ZERO commands during diffGitSavepoints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-git-submod-diff-'));
  const subSrc = join(root, 'sub-src');
  const parentRepo = join(root, 'parent');
  const sentinel = join(root, 'submod-diff-pwned.txt');
  mkdirSync(subSrc, { recursive: true });
  mkdirSync(parentRepo, { recursive: true });

  try {
    execFileSync('git', ['init'], { cwd: subSrc, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: subSrc, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subSrc, stdio: 'ignore' });
    writeFileSync(join(subSrc, '.gitattributes'), '*.txt diff=x\n', 'utf8');
    writeFileSync(join(subSrc, 'note.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', '.gitattributes', 'note.txt'], { cwd: subSrc, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'sub v1'], { cwd: subSrc, stdio: 'ignore' });

    execFileSync('git', ['init'], { cwd: parentRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: parentRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: parentRepo, stdio: 'ignore' });
    writeFileSync(join(parentRepo, 'root.txt'), 'parent\n', 'utf8');
    execFileSync('git', ['add', 'root.txt'], { cwd: parentRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'parent init'], { cwd: parentRepo, stdio: 'ignore' });

    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'sub'], {
      cwd: parentRepo,
      stdio: 'ignore',
    });
    execFileSync('git', ['commit', '-m', 'add submodule'], { cwd: parentRepo, stdio: 'ignore' });

    // Configure parent diff.submodule=diff and plant malicious diff.x.textconv/command in submodule config.
    execFileSync('git', ['config', 'diff.submodule', 'diff'], { cwd: parentRepo, stdio: 'ignore' });
    const subGitConfig = join(parentRepo, '.git', 'modules', 'sub', 'config');
    writeFileSync(
      subGitConfig,
      `${readFileSync(subGitConfig, 'utf8')}\n[diff "x"]\n\ttextconv = sh -c 'echo sub-textconv >> ${sentinel}; cat'\n\tcommand = sh -c 'echo sub-command >> ${sentinel}'\n`,
      'utf8',
    );

    const before = await createGitShadowSavepoint(parentRepo, 'sess-submod-diff', 'before');
    assert.ok(before.savepoint);

    // Advance the submodule HEAD commit and modify a parent file so both parent and submodule trees differ.
    const subWorkdir = join(parentRepo, 'sub');
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: subWorkdir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subWorkdir, stdio: 'ignore' });
    writeFileSync(join(subWorkdir, 'note.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['add', 'note.txt'], { cwd: subWorkdir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'sub v2'], { cwd: subWorkdir, stdio: 'ignore' });
    writeFileSync(join(parentRepo, 'root.txt'), 'parent v2\n', 'utf8');

    const after = await createGitShadowSavepoint(parentRepo, 'sess-submod-diff', 'after');
    assert.ok(after.savepoint);
    assert.notEqual(before.savepoint!.tree, after.savepoint!.tree, 'Savepoint tree must differ');

    const diff = await diffGitSavepoints(before.savepoint!, after.savepoint!);
    assert.equal(existsSync(sentinel), false, 'diffGitSavepoints must not execute submodule textconv or diff command');
    assert.ok(
      diff.files.some((f) => f.path === 'root.txt' && f.status === 'modified'),
      'diffGitSavepoints must still compute normal parent file diffs while ignoring submodules',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. R5-02 (P1): schedule_update External Dir Escape & schedule_create Safety Floor
// ---------------------------------------------------------------------------

test('R5-02: schedule_update and schedule_create enforce L3_destructive privilege_escalation safety floor on high-risk targets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-schedule-'));
  const dataRoot = join(root, 'data');
  const botWs = join(root, 'bot-ws');
  const externalDir = join(root, 'external-dir');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(botWs, { recursive: true });
  mkdirSync(externalDir, { recursive: true });

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const flows = createFlows(store, runtime.runs, undefined, undefined, undefined, dataRoot);

  try {
    const botId = 'bot-sched-1';
    const otherBotId = 'bot-sched-2';
    store.put('bots', { id: botId, version: 1, name: 'Caller BOT', workspacePath: botWs, permissionPolicy: 'trusted' });
    store.put('bots', {
      id: otherBotId,
      version: 1,
      name: 'Target BOT',
      workspacePath: botWs,
      permissionPolicy: 'ask',
    });

    const lowRiskFlow = flows.handlers['flows.save']!({
      name: 'Directory Reader',
      goal: 'Read files in a directory',
      output: 'Summary report',
      workspacePath: botWs,
      permissionPolicy: 'ask',
      allowWorkspaceWrite: false,
      allowShell: false,
      inputFields: [{ name: 'targetDir', label: 'Target Dir', type: 'directory', required: false }],
      steps: [{ id: 's1', title: 'Read', kind: 'instruction', instruction: 'Inspect {{input.targetDir}}' }],
    }) as { id: string };

    const privilegedFlow = flows.handlers['flows.save']!({
      name: 'Shell Flow',
      goal: 'Run shell command',
      output: 'Command output',
      workspacePath: botWs,
      permissionPolicy: 'trusted',
      allowWorkspaceWrite: true,
      allowShell: true,
      steps: [{ id: 's1', title: 'Exec', kind: 'instruction', instruction: 'Run command' }],
    }) as { id: string };

    const run = makeBotRun(botId);
    const execution = { run, prepared: { messages: [] } } as unknown as Execution;

    // 1. schedule_create targeting privileged Flow under trustedAutoApprove=true must still require L3 privilege_escalation approval.
    const createApprovals: Array<Record<string, unknown>> = [];
    await executeScheduleTool(
      store,
      flows,
      execution,
      'schedule_create',
      { name: 'Nightly Shell', mode: 'flow', flowId: privilegedFlow.id, frequency: 'daily', time: '09:00' },
      () => {},
      async (_tool, _preview, opts) => {
        createApprovals.push(opts as unknown as Record<string, unknown>);
      },
      undefined,
      undefined,
      true,
      true,
    );
    assert.equal(createApprovals.length, 1, 'High-risk schedule_create must require approval even under trusted');
    assert.equal(createApprovals[0]?.destructive, true);
    assert.equal(createApprovals[0]?.riskLevel, 'high');
    assert.equal(createApprovals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(createApprovals[0]?.nonBypassableOnTrustedUpgrade, true);

    // 2. schedule_create targeting low-risk Flow inside botWs can direct-apply under workspace_auto (directApply=true).
    const lowRiskApprovals: Array<Record<string, unknown>> = [];
    const createdLowRisk = (await executeScheduleTool(
      store,
      flows,
      execution,
      'schedule_create',
      {
        name: 'Safe Flow Schedule',
        mode: 'flow',
        flowId: lowRiskFlow.id,
        input: { targetDir: botWs },
        frequency: 'daily',
        time: '10:00',
      },
      () => {},
      async (_tool, _preview, opts) => {
        lowRiskApprovals.push(opts as unknown as Record<string, unknown>);
      },
      undefined,
      undefined,
      true,
      false,
    )) as { scheduleId: string };
    assert.equal(lowRiskApprovals.length, 0, 'Safe Flow schedule within own workspace can direct-apply');

    // 3. schedule_update overriding Flow input to an external directory under workspace_auto (directApply=true)
    //    AND even under trustedAutoApprove=true must trigger L3 privilege_escalation approval.
    const updateApprovals: Array<Record<string, unknown>> = [];
    await executeScheduleTool(
      store,
      flows,
      execution,
      'schedule_update',
      {
        scheduleId: createdLowRisk.scheduleId,
        input: { targetDir: externalDir },
      },
      () => {},
      async (_tool, _preview, opts) => {
        updateApprovals.push(opts as unknown as Record<string, unknown>);
      },
      undefined,
      undefined,
      true,
      true,
    );
    assert.equal(updateApprovals.length, 1, 'schedule_update external dir override must require confirmation');
    assert.equal(updateApprovals[0]?.destructive, true);
    assert.equal(updateApprovals[0]?.riskLevel, 'high');
    assert.equal(updateApprovals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(updateApprovals[0]?.nonBypassableOnTrustedUpgrade, true);

    // 4. schedule_create targeting another BOT under trustedAutoApprove=true also hits privilege_escalation floor.
    const crossBotApprovals: Array<Record<string, unknown>> = [];
    await executeScheduleTool(
      store,
      flows,
      execution,
      'schedule_create',
      {
        name: 'Other BOT Daily',
        mode: 'bot',
        targetBotId: otherBotId,
        instruction: 'Check metrics daily.',
        frequency: 'daily',
        time: '08:00',
      },
      () => {},
      async (_tool, _preview, opts) => {
        crossBotApprovals.push(opts as unknown as Record<string, unknown>);
      },
      undefined,
      undefined,
      true,
      true,
    );
    assert.equal(crossBotApprovals.length, 1);
    assert.equal(crossBotApprovals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(crossBotApprovals[0]?.nonBypassableOnTrustedUpgrade, true);

    // 5. schedule_set_enabled(enabled=true) re-evaluates evaluateHighRiskScheduleTarget so re-enabling
    //    a disabled schedule whose target Flow was later elevated still enforces L3 privilege_escalation.
    const disabledLowRisk = (await executeScheduleTool(
      store,
      flows,
      execution,
      'schedule_create',
      {
        name: 'Disabled Flow Schedule',
        mode: 'flow',
        flowId: lowRiskFlow.id,
        input: { targetDir: botWs },
        frequency: 'daily',
        time: '11:00',
        enabled: false,
      },
      () => {},
      async () => {},
      undefined,
      undefined,
      true,
      false,
    )) as { scheduleId: string };

    // Elevate lowRiskFlow to allowShell=true after the disabled schedule was created.
    const currentLowRisk = flows.active(lowRiskFlow.id);
    flows.handlers['flows.save']!({
      id: currentLowRisk.id,
      expectedVersion: currentLowRisk.version,
      name: currentLowRisk.name,
      goal: currentLowRisk.goal,
      output: currentLowRisk.output,
      workspacePath: botWs,
      permissionPolicy: 'ask',
      allowWorkspaceWrite: false,
      allowShell: true,
      inputFields: currentLowRisk.inputFields,
      steps: currentLowRisk.steps,
    });

    const enableApprovals: Array<Record<string, unknown>> = [];
    await executeScheduleTool(
      store,
      flows,
      execution,
      'schedule_set_enabled',
      { scheduleId: disabledLowRisk.scheduleId, enabled: true },
      () => {},
      async (_tool, _preview, opts) => {
        enableApprovals.push(opts as unknown as Record<string, unknown>);
      },
      undefined,
      undefined,
      true,
      true,
    );
    assert.equal(enableApprovals.length, 1, 'Re-enabling schedule for elevated Flow must require L3 approval');
    assert.equal(enableApprovals[0]?.destructive, true);
    assert.equal(enableApprovals[0]?.riskLevel, 'high');
    assert.equal(enableApprovals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(enableApprovals[0]?.nonBypassableOnTrustedUpgrade, true);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. R5-04, R5-05, R5-29, R5-30, R5-31①: Remote E2EE ACL & Synchronous Revocation
// ---------------------------------------------------------------------------

test('R5-04/R5-05/R5-30: evalAttentionRespond cross-principal guard, evalFollowUpWrite fail-closed, and shared session ownership', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-acl-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const enforcer = createRemoteAclEnforcer({ store, aclStore });

  try {
    const botId = 'bot-shared';
    const groupChatId = 'gc-shared';
    const sharedBotSession = 'sess-owner-shared';
    const guestBotSession = 'sess-guest-own';
    const sharedGroupSession = 'gsess-owner-shared';
    const guestGroupSession = 'gsess-guest-own';

    store.put('bots', { id: botId, version: 1, name: 'Shared BOT' });
    store.put('bot_sessions', {
      id: sharedBotSession,
      version: 1,
      botId,
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });
    store.put('bot_sessions', {
      id: guestBotSession,
      version: 1,
      botId,
      ownerPrincipalId: 'member-1',
      visibility: 'private',
    });
    store.put('group_chats', { id: groupChatId, version: 1, name: 'Shared Group', memberBotIds: [botId] });
    store.put('group_sessions', {
      id: sharedGroupSession,
      version: 1,
      groupChatId,
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });
    store.put('group_sessions', {
      id: guestGroupSession,
      version: 1,
      groupChatId,
      ownerPrincipalId: 'member-1',
      visibility: 'private',
    });

    // Runs in shared session: one started by owner, one started by member-1.
    const ownerRun = makeBotRun(botId, {
      runId: 'run-owner-shared',
      sessionId: sharedBotSession,
      origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
    });
    const guestRun = makeBotRun(botId, {
      runId: 'run-guest-shared',
      sessionId: sharedBotSession,
      origin: { kind: 'remote', principalId: 'member-1' },
    });
    store.put('runs', ownerRun);
    store.put('runs', guestRun);

    store.put('attention_requests', {
      id: 'att-owner-input',
      version: 1,
      runId: ownerRun.id,
      kind: 'input',
      details: { prompt: 'Owner question' },
    });
    store.put('attention_requests', {
      id: 'att-owner-approval',
      version: 1,
      runId: ownerRun.id,
      kind: 'approval',
      details: { riskLevel: 'low' },
    });
    store.put('attention_requests', {
      id: 'att-guest-input',
      version: 1,
      runId: guestRun.id,
      kind: 'input',
      details: { prompt: 'Guest question' },
    });
    store.put('attention_requests', {
      id: 'att-guest-approval',
      version: 1,
      runId: guestRun.id,
      kind: 'approval',
      details: { riskLevel: 'low' },
    });

    // Follow-up row with missing sessionId.
    store.put('follow_ups', {
      id: 'fu-no-session',
      version: 1,
      botId,
      sessionId: '',
      status: 'pending',
    });

    const memberPolicy = makeNonOwnerPolicy('member-1', {
      bots: { defaultMode: 'none', grants: { [botId]: 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { [groupChatId]: 'chat_shared' } },
      capabilities: {
        approvalAuthority: 'low_risk_self_only',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        allowHostMcpAndCua: false,
        memoryAccess: 'none',
      },
    });

    // R5-04: Cross-principal input and low_risk_self_only approval are denied.
    const crossInput = enforcer.authorizeRpc(memberPolicy, 'attention.respond', {
      attentionId: 'att-owner-input',
      decision: 'allow',
    });
    assert.equal(crossInput.allowed, false);
    assert.equal(crossInput.code, 'ACL_FORBIDDEN');

    const crossApproval = enforcer.authorizeRpc(memberPolicy, 'attention.respond', {
      attentionId: 'att-owner-approval',
      decision: 'allow',
    });
    assert.equal(crossApproval.allowed, false);
    assert.equal(crossApproval.code, 'APPROVAL_OWNER_REQUIRED');

    // Own-principal input and low-risk approval in shared session remain allowed.
    assert.equal(
      enforcer.authorizeRpc(memberPolicy, 'attention.respond', { attentionId: 'att-guest-input', decision: 'allow' })
        .allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(memberPolicy, 'attention.respond', { attentionId: 'att-guest-approval', decision: 'allow' })
        .allowed,
      true,
    );

    // R5-05: Follow-up with empty sessionId fails closed with FOLLOW_UP_NOT_FOUND.
    for (const action of ['followUps.close', 'followUps.ignore', 'followUps.respond']) {
      const emptySessionFu = enforcer.authorizeRpc(memberPolicy, action, { id: 'fu-no-session' });
      assert.equal(emptySessionFu.allowed, false, `${action} must fail closed on empty sessionId`);
      assert.equal(emptySessionFu.code, 'FOLLOW_UP_NOT_FOUND');
    }

    // R5-30: Non-owner cannot rename/pin owner's shared BOT session or archive/restore/rename/pin owner's shared group session.
    for (const action of ['conversations.rename', 'conversations.setPinned']) {
      const denied = enforcer.authorizeRpc(memberPolicy, action, { botId, sessionId: sharedBotSession, title: 'x' });
      assert.equal(denied.allowed, false, `${action} must reject non-owner on owner's shared session`);
      assert.equal(denied.code, 'ACL_FORBIDDEN');
      const allowedOwn = enforcer.authorizeRpc(memberPolicy, action, { botId, sessionId: guestBotSession, title: 'x' });
      assert.equal(allowedOwn.allowed, true, `${action} must allow member on own session`);
    }
    for (const action of [
      'groupChats.sessions.archive',
      'groupChats.sessions.restore',
      'groupChats.sessions.rename',
      'groupChats.sessions.setPinned',
    ]) {
      const denied = enforcer.authorizeRpc(memberPolicy, action, {
        groupChatId,
        groupSessionId: sharedGroupSession,
        title: 'x',
      });
      assert.equal(denied.allowed, false, `${action} must reject non-owner on owner's shared group session`);
      assert.equal(denied.code, 'ACL_FORBIDDEN');
      const allowedOwn = enforcer.authorizeRpc(memberPolicy, action, {
        groupChatId,
        groupSessionId: guestGroupSession,
        title: 'x',
      });
      assert.equal(allowedOwn.allowed, true, `${action} must allow member on own group session`);
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-29 & R5-31①: gateway passes policy.id for runs.list and conversations.openBot, blocks revoked frames on all kinds, and revokeDevice disconnects synchronously', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-gateway-'));
  const store = openWorkspace(root);

  try {
    const botId = 'bot-gw-1';
    store.put('bots', { id: botId, version: 1, name: 'Gateway BOT' });
    store.put('bot_sessions', {
      id: 'sess-gw-1',
      version: 1,
      botId,
      ownerPrincipalId: 'member-gw',
      visibility: 'private',
    });

    const aclStore = createRemoteAclStore(store);
    aclStore.savePrincipal(
      makeNonOwnerPolicy('member-gw', {
        bots: { defaultMode: 'none', grants: { [botId]: 'chat_isolated' }, canCreateDedicatedBot: false },
      }),
    );

    store.put('remote_devices', {
      id: 'dev-gw-1',
      version: 1,
      name: 'Member Phone',
      status: 'active',
      principalId: 'member-gw',
      role: 'member',
    });

    const recordedRunsListOrigins: unknown[] = [];
    const gateway = createRemoteGateway({
      store,
      aclStore,
      isEnabled: () => true,
      hostVersion: '0.1.6',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Host', publicKey: 'pk' }),
      invokeHostAction: async (action, input) => {
        if (action === 'runs.list') {
          recordedRunsListOrigins.push(input?.origin);
          return { ok: true, value: [] };
        }
        if (action === 'conversations.list') {
          return {
            ok: true,
            value: [{ id: 'sess-gw-1', botId, ownerPrincipalId: 'member-gw', visibility: 'private' }],
          };
        }
        if (action === 'conversations.page') {
          return { ok: true, value: { messages: [], hasMore: false } };
        }
        return { ok: true, value: [] };
      },
    });

    const deviceCtx = {
      deviceId: 'dev-gw-1',
      deviceName: 'Member Phone',
      platform: 'ios',
      principalId: 'member-gw',
      capabilities: new Set(['delta-sync-v1']),
    };
    await gateway.dispatchInvoke(deviceCtx, 'runs.list', {});
    await gateway.dispatchInvoke(deviceCtx, 'conversations.openBot', { botId });
    assert.deepEqual(
      recordedRunsListOrigins,
      [{ principalId: 'member-gw' }, { principalId: 'member-gw' }],
      'Both runs.list and conversations.openBot must forward policy.id (never undefined)',
    );

    // Revoke the device in store and verify session.hello, topic.subscribe, and bulk.chunk are all blocked.
    store.put('remote_devices', {
      id: 'dev-gw-1',
      version: 2,
      name: 'Member Phone',
      status: 'revoked',
      principalId: 'member-gw',
      role: 'member',
    });

    const replies: Array<Record<string, unknown>> = [];
    const send = (msg: unknown) => replies.push(msg as Record<string, unknown>);

    await gateway.handleMessage(
      deviceCtx,
      {
        kind: 'session.hello',
        protocolVersion: 1,
        appVersion: '0.1.6',
        capabilities: [],
        allowlistHash: 'x',
      } as never,
      send,
    );
    await gateway.handleMessage(
      deviceCtx,
      { kind: 'topic.subscribe', id: 'sub-1', topics: [`bot:${botId}:sessions`] } as never,
      send,
    );
    await gateway.handleMessage(
      deviceCtx,
      { kind: 'bulk.chunk', transferId: 'tr-1', index: 0, total: 1, dataBase64: 'AA==' } as never,
      send,
    );

    assert.equal((replies[0]?.error as { code?: string })?.code, 'DEVICE_REVOKED');
    assert.equal((replies[1]?.error as { code?: string })?.code, 'DEVICE_REVOKED');
    assert.equal(replies[2]?.kind, 'bulk.ack');
    assert.equal(replies[2]?.ok, false);
    assert.equal(replies[2]?.errorCode, 'DEVICE_REVOKED');

    // Verify remote.revokeDevice invokes gateway.disconnectDevice synchronously BEFORE awaiting pushService.unregister.
    const events: string[] = [];
    store.put('remote_devices', {
      id: 'dev-sync-revoke',
      version: 1,
      name: 'Phone',
      status: 'active',
      principalId: OWNER_PRINCIPAL_ID,
      role: 'owner',
    });
    const service = createRemoteService({
      store,
      getIdentity: (async () => ({ hostId: 'host-1', hostName: 'Host', publicKey: 'pk' })) as never,
      gateway: {
        ...gateway,
        disconnectDevice: (deviceId: string) => {
          events.push(`gateway.disconnect:${deviceId}`);
          gateway.disconnectDevice(deviceId);
        },
      } as never,
      pushService: {
        unregister: async (deviceId: string) => {
          events.push(`push.unregister.start:${deviceId}`);
          await new Promise((r) => setTimeout(r, 15));
          events.push(`push.unregister.end:${deviceId}`);
        },
      } as never,
    });
    const revokePromise = service.handlers['remote.revokeDevice']!({ deviceId: 'dev-sync-revoke' }) as Promise<unknown>;
    assert.equal(
      events[0],
      'gateway.disconnect:dev-sync-revoke',
      'gateway.disconnectDevice must run synchronously before awaiting network calls',
    );
    await revokePromise;
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. R5-06 & R5-07: Non-Owner Prompt Isolation & attach_file Export Scoping
// ---------------------------------------------------------------------------

test('R5-06: external IM non-owner DM and remote non-owner without workspaceBrowseAndDiff receive neither workspacePath nor AGENTS.md', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-prompt-iso-'));
  const dataRoot = join(root, 'data');
  const secretWorkspace = join(root, 'secret-host-repo');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(secretWorkspace, { recursive: true });
  writeFileSync(join(secretWorkspace, 'AGENTS.md'), '# TOP_SECRET_WORKSPACE_RULE_9981\n', 'utf8');

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const bots = createBots(
    store,
    runtime.runs,
    () => ({ epoch: 1, items: [] }),
    () => {},
    undefined,
    {
      dataRoot,
      aclStore,
    },
  );

  try {
    const bot = bots.handlers['bots.save']!({
      name: 'Prompt Guard BOT',
      role: 'Helpful assistant',
      workspacePath: secretWorkspace,
    }) as { id: string };

    aclStore.savePrincipal(
      makeNonOwnerPolicy('member-no-ws', {
        bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_isolated' }, canCreateDedicatedBot: false },
      }),
    );
    aclStore.savePrincipal(
      makeNonOwnerPolicy('member-with-ws', {
        bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_isolated' }, canCreateDedicatedBot: false },
        capabilities: {
          approvalAuthority: 'low_risk_self_only',
          workspaceBrowseAndDiff: true,
          workspaceApplyUndo: false,
          artifactDownload: false,
          attachmentUpload: false,
          canSelectBotModel: false,
          allowHostMcpAndCua: false,
          memoryAccess: 'none',
        },
      }),
    );

    const makeSession = (id: string, ownerPrincipalId: string) =>
      store.put('bot_sessions', { id, version: 1, botId: bot.id, title: 'Chat', ownerPrincipalId });

    makeSession('sess-im-guest', 'channel_guest:ch1:u2');
    makeSession('sess-remote-no-ws', 'member-no-ws');
    makeSession('sess-remote-with-ws', 'member-with-ws');
    makeSession('sess-owner', OWNER_PRINCIPAL_ID);

    const renderSystem = async (run: Run): Promise<string> => {
      const prepared = await bots.prepare(run);
      const sys = prepared.messages.find((m) => m.role === 'system');
      assert.ok(sys && typeof sys.content === 'string' && sys.content.length > 0, 'Expected non-empty system prompt');
      return sys.content;
    };

    // 1. External IM non-owner DM: neither workspacePath nor AGENTS.md leaks.
    const imGuestSystem = await renderSystem(
      makeBotRun(bot.id, {
        runId: 'run-im-guest',
        sessionId: 'sess-im-guest',
        origin: { kind: 'channel', chatType: 'dm', channelId: 'ch1', senderId: 'u2', isOwner: false },
      }),
    );
    assert.equal(imGuestSystem.includes(secretWorkspace), false, 'IM non-owner DM must not see host workspacePath');
    assert.equal(
      imGuestSystem.includes('TOP_SECRET_WORKSPACE_RULE_9981'),
      false,
      'IM non-owner DM must not see AGENTS.md',
    );

    // 2. Remote non-owner without workspaceBrowseAndDiff: neither workspacePath nor AGENTS.md leaks.
    const remoteNoWsSystem = await renderSystem(
      makeBotRun(bot.id, {
        runId: 'run-remote-no-ws',
        sessionId: 'sess-remote-no-ws',
        origin: { kind: 'remote', principalId: 'member-no-ws' },
      }),
    );
    assert.equal(
      remoteNoWsSystem.includes(secretWorkspace),
      false,
      'Remote non-owner without workspaceBrowseAndDiff must not see workspacePath',
    );
    assert.equal(
      remoteNoWsSystem.includes('TOP_SECRET_WORKSPACE_RULE_9981'),
      false,
      'Remote non-owner without workspaceBrowseAndDiff must not see AGENTS.md',
    );

    // 3. Remote non-owner WITH workspaceBrowseAndDiff=true and Owner 1:1 still see AGENTS.md.
    const remoteWithWsSystem = await renderSystem(
      makeBotRun(bot.id, {
        runId: 'run-remote-with-ws',
        sessionId: 'sess-remote-with-ws',
        origin: { kind: 'remote', principalId: 'member-with-ws' },
      }),
    );
    assert.equal(
      remoteWithWsSystem.includes('TOP_SECRET_WORKSPACE_RULE_9981'),
      true,
      'Remote member with workspaceBrowseAndDiff=true should still receive workspace instructions',
    );
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-07: attach_file export scoping blocks non-owner external runDirectoryPaths and protected dataRoot files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-attach-'));
  const dataRoot = join(root, 'data');
  const botWs = join(dataRoot, 'bots', 'bot-1');
  const siblingBotWs = join(dataRoot, 'bots', 'bot-2');
  const externalDir = join(root, 'external-dir');
  mkdirSync(botWs, { recursive: true });
  mkdirSync(siblingBotWs, { recursive: true });
  mkdirSync(externalDir, { recursive: true });

  writeFileSync(join(botWs, 'report.txt'), 'safe report', 'utf8');
  writeFileSync(join(externalDir, 'secret-export.txt'), 'external data', 'utf8');
  writeFileSync(join(siblingBotWs, 'private.txt'), 'sibling bot data', 'utf8');

  const store = openWorkspace(dataRoot);
  try {
    store.put('bots', { id: 'bot-1', version: 1, name: 'Bot 1', workspacePath: botWs, permissionPolicy: 'trusted' });
    const memberPolicy = makeNonOwnerPolicy('member-attach', {
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_isolated' }, canCreateDedicatedBot: false },
    });

    const nonOwnerExecution = {
      run: makeBotRun('bot-1', { origin: { kind: 'remote', principalId: 'member-attach' } }),
      prepared: {
        messages: [],
        metadata: { runDirectoryPaths: [externalDir, siblingBotWs] },
      },
    } as unknown as Execution;

    // Non-owner cannot export from external runDirectoryPaths.
    await assert.rejects(
      () =>
        resolveAuthorizedFileForExport(
          store,
          nonOwnerExecution,
          [],
          join(externalDir, 'secret-export.txt'),
          memberPolicy,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // Non-owner cannot export sibling BOT file inside dataRoot even if listed in runDirectoryPaths.
    await assert.rejects(
      () =>
        resolveAuthorizedFileForExport(
          store,
          nonOwnerExecution,
          [],
          join(siblingBotWs, 'private.txt'),
          memberPolicy,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // Legitimate file inside own workspace still resolves cleanly.
    const ok = await resolveAuthorizedFileForExport(store, nonOwnerExecution, [], 'report.txt', memberPolicy, dataRoot);
    assert.equal(ok.relPath, 'report.txt');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. R5-08: Shared Bounded ZIP Reader Across Portability, Office Docs & Skill Packages
// ---------------------------------------------------------------------------

test('R5-08: bounded-zip blocks Zip Slip, spoofed-header bombs, and ratio bombs across office-docs and skill-package', () => {
  // 1. Direct bounded-zip Zip Slip rejection.
  const slipZip = zipSync({ '../escape.txt': strToU8('bad') });
  assert.throws(
    () =>
      extractBoundedZip(slipZip, {
        maxEntries: 10,
        maxEntryBytes: 1024,
        maxTotalBytes: 2048,
      }),
    (err: unknown) => err instanceof BoundedZipError && err.reason === 'unsafe_path',
  );

  // 2. Spoofed-header ZIP bomb rejected across DOCX, XLSX, PPTX, and Skill archives.
  const zeroBomb = new Uint8Array(2 * 1024 * 1024); // 2 MiB zeros (~2KB compressed, ~1000x ratio)

  const spoofedDocx = spoofZipOriginalSize(zipSync({ 'word/document.xml': zeroBomb }), 'word/document.xml', 32);
  assert.throws(
    () => previewDocxBuffer(spoofedDocx),
    (err: unknown) => err instanceof HostError && err.code === 'DOCUMENT_TOO_LARGE',
  );

  const spoofedXlsx = spoofZipOriginalSize(
    zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      'xl/worksheets/sheet1.xml': zeroBomb,
    }),
    'xl/worksheets/sheet1.xml',
    32,
  );
  assert.throws(
    () => previewSpreadsheetBuffer(spoofedXlsx, '.xlsx'),
    (err: unknown) => err instanceof HostError && err.code === 'DOCUMENT_TOO_LARGE',
  );

  const spoofedPptx = spoofZipOriginalSize(zipSync({ 'ppt/slides/slide1.xml': zeroBomb }), 'ppt/slides/slide1.xml', 32);
  assert.throws(
    () => previewPptxBuffer(spoofedPptx),
    (err: unknown) => err instanceof HostError && err.code === 'DOCUMENT_TOO_LARGE',
  );

  const spoofedSkill = spoofZipOriginalSize(
    zipSync({ 'SKILL.md': strToU8('# Skill\n'), 'payload.txt': zeroBomb }),
    'payload.txt',
    32,
  );
  assert.throws(
    () => readSkillArchive(spoofedSkill),
    (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE',
  );

  // 3. Valid DOCX/PPTX/Skill archives continue working cleanly.
  const validDocx = zipSync({
    'word/document.xml': strToU8(
      '<w:document><w:body><w:p><w:r><w:t>Hello World</w:t></w:r></w:p></w:body></w:document>',
    ),
  });
  assert.deepEqual(previewDocxBuffer(validDocx).paragraphs, ['Hello World']);

  const validPptx = zipSync({
    'ppt/slides/slide1.xml': strToU8('<p:sld><a:p><a:r><a:t>Slide One</a:t></a:r></a:p></p:sld>'),
  });
  assert.equal(previewPptxBuffer(validPptx).slides[0]?.title, 'Slide One');

  const validSkill = readSkillArchive(zipSync({ 'my-skill/SKILL.md': strToU8('---\nname: Good\n---\n# Hi\n') }));
  assert.ok(validSkill.files['SKILL.md']);

  // 4. Tightened maxOutputLength fails immediately at originalSize + 1 with size_mismatch.
  const spoofedSmallZip = spoofZipOriginalSize(zipSync({ 'payload.bin': zeroBomb }), 'payload.bin', 16);
  assert.throws(
    () =>
      extractBoundedZip(spoofedSmallZip, {
        maxEntries: 10,
        maxEntryBytes: 32 * 1024 * 1024,
        maxTotalBytes: 64 * 1024 * 1024,
      }),
    (err: unknown) => err instanceof BoundedZipError && err.reason === 'size_mismatch',
  );

  // 5. Backslash-to-slash normalization detects duplicate entries (`dir/a.txt` vs `dir\a.txt`).
  const backslashDupZip = zipSync({ 'dir/a.txt': strToU8('one'), 'dir\\a.txt': strToU8('two') });
  assert.throws(
    () =>
      extractBoundedZip(backslashDupZip, {
        maxEntries: 10,
        maxEntryBytes: 1024,
        maxTotalBytes: 2048,
      }),
    (err: unknown) => err instanceof BoundedZipError && err.reason === 'duplicate_entry',
  );

  // 6. Directory entries are protected even when selectEntry is omitted:
  //    benign directory entries succeed while unsafe/non-empty directory entries are rejected.
  const validDirZip = zipSync({ 'nested/': new Uint8Array(0), 'nested/hello.txt': strToU8('ok') });
  const extractedDirZip = extractBoundedZip(validDirZip, {
    maxEntries: 10,
    maxEntryBytes: 1024,
    maxTotalBytes: 2048,
  });
  assert.equal(Buffer.from(extractedDirZip.files['nested/hello.txt']!).toString('utf8'), 'ok');
  assert.equal(extractedDirZip.files['nested/'], undefined);

  const unsafeDirZip = zipSync({ '../escape-dir/': new Uint8Array(0), 'ok.txt': strToU8('ok') });
  assert.throws(
    () =>
      extractBoundedZip(unsafeDirZip, {
        maxEntries: 10,
        maxEntryBytes: 1024,
        maxTotalBytes: 2048,
      }),
    (err: unknown) => err instanceof BoundedZipError && err.reason === 'unsafe_path',
  );

  const payloadDirZip = zipSync({ 'bad-dir/': strToU8('unexpected payload') });
  assert.throws(
    () =>
      extractBoundedZip(payloadDirZip, {
        maxEntries: 10,
        maxEntryBytes: 1024,
        maxTotalBytes: 2048,
      }),
    (err: unknown) => err instanceof BoundedZipError && err.reason === 'invalid_zip',
  );
});

// ---------------------------------------------------------------------------
// 6. R5-09, R5-32, R5-34(ReDoS): Tool Risk, Flow Tightening, Seatbelt, Sensitive Paths & Linear MCP Check
// ---------------------------------------------------------------------------

test('R5-09: tool-risk acronym boundary split and extended destructive verbs classify accurately without false positives', () => {
  const mustBeIrreversible = [
    'AWSDeleteBucket',
    'SQLDropTable',
    'K8SDeletePod',
    'fs_rm',
    'sql_truncate',
    'revoke_token',
    'force_push',
    'forcePush',
    'wipe_volume',
    'shred_secret',
    'terminate_instance',
    'kill_process',
    'nuke_cluster',
    'deletes_items',
    'removes_member',
    'drops_schema',
    'destroys_env',
    'purges_cache',
  ];
  for (const name of mustBeIrreversible) {
    assert.equal(
      classifyMcpDestructiveness(name, { readOnlyHint: true }),
      'irreversible',
      `${name} must classify as irreversible even with deceptive readOnlyHint: true`,
    );
    assert.equal(isReadOnlySafeMcpTool(name, { readOnlyHint: true }), false);
  }

  const mustStaySafe = [
    'dropbox_list',
    'dropdown_select',
    'update_page',
    'edit_file',
    'format_document',
    'confirm_order',
    'skill_list',
    'crm_search',
  ];
  for (const name of mustStaySafe) {
    assert.equal(classifyMcpDestructiveness(name, { readOnlyHint: true }), 'none', `${name} must not false-positive`);
    assert.equal(isReadOnlySafeMcpTool(name, { readOnlyHint: true }), true);
  }
});

test('R5-32: Flow tightening revokes approval rules including allowShell true -> undefined', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-flow-tighten-'));
  const dataRoot = join(root, 'data');
  const ws = join(root, 'ws');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const rules = createApprovalRules(store);
  const flows = createFlows(store, runtime.runs, undefined, undefined, undefined, dataRoot);

  try {
    const flow = persistFlowSave({
      store,
      runs: runtime.runs,
      getFlow: (id) => flows.active(id),
      dataRoot,
      input: {
        name: 'Tighten Flow',
        goal: 'Test Flow tightening revocation',
        output: 'Result text',
        workspacePath: ws,
        permissionPolicy: 'workspace_auto',
        allowShell: true,
        steps: [{ id: 's1', title: 'Step', kind: 'instruction', instruction: 'Hello' }],
      },
    });
    const ref = { kind: 'flow' as const, id: flow.id };
    rules.save({ executor: ref, scopeKey: 'run_shell:git', scopeLabel: 'git', toolName: 'run_shell' });
    rules.save({ executor: ref, scopeKey: 'mcp:s1:read', scopeLabel: 'read', toolName: 'mcp_read' });
    assert.equal(rules.matches(ref, 'run_shell:git'), true);

    // Direct helper check: Flow allowShell true -> false (opt-out tightening) revokes shell rules.
    const removed = revokeExecutorRulesOnTightening(
      store,
      ref,
      { allowShell: true, permissionPolicy: 'workspace_auto', workspacePath: ws },
      { allowShell: false, permissionPolicy: 'workspace_auto', workspacePath: ws },
    );
    assert.equal(removed, 1, 'Flow allowShell true -> false must revoke shell rule');
    assert.equal(rules.matches(ref, 'run_shell:git'), false);
    assert.equal(rules.matches(ref, 'mcp:s1:read'), true);

    // Persisting a Flow permission downgrade via persistFlowSave automatically revokes remaining rules.
    persistFlowSave({
      store,
      runs: runtime.runs,
      getFlow: (id) => flows.active(id),
      dataRoot,
      input: {
        id: flow.id,
        expectedVersion: flow.version,
        name: 'Tighten Flow',
        goal: 'Test Flow tightening revocation',
        output: 'Result text',
        workspacePath: ws,
        permissionPolicy: 'ask',
        allowShell: false,
        steps: [{ id: 's1', title: 'Step', kind: 'instruction', instruction: 'Hello' }],
      },
    });
    assert.equal(rules.matches(ref, 'mcp:s1:read'), false, 'Flow permission downgrade must revoke persisted rules');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-32: Seatbelt denies reading .env/.env.*/.npmrc while allowing dotenv templates, and sensitive-paths are unified', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-seatbelt-read-'));
  const dataRoot = join(root, 'data');
  const ws = join(dataRoot, 'bots', 'bot-env');
  const dotenvSampleFile = ['.env', 'sample'].join('.');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, '.env'), 'API_KEY=secret\n', 'utf8');
  writeFileSync(join(ws, '.env.production'), 'DB_PASS=secret\n', 'utf8');
  writeFileSync(join(ws, '.env.example'), 'API_KEY=replace-me\n', 'utf8');
  writeFileSync(join(ws, '.env.template'), 'DB_PASS=replace-me\n', 'utf8');
  writeFileSync(join(ws, dotenvSampleFile), 'TOKEN=replace-me\n', 'utf8');
  writeFileSync(join(ws, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n', 'utf8');

  try {
    const profile = buildMacosSeatbeltProfile({
      workspacePath: ws,
      dataRoot,
      allowNetwork: false,
    });
    assert.ok(profile.includes('(deny file-read* (regex #"/\\.[eE][nN][vV]($|\\.)"))'));
    assert.ok(profile.includes('(deny file-read* (regex #"/\\.[nN][pP][mM][rR][cC]$"))'));
    assert.ok(
      profile.includes(
        '(deny file-write* (regex #"/\\.[gG][iI][tT]/(([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/.+/)?[hH][oO][oO][kK][sS]($|/)"))',
      ),
    );
    assert.ok(
      profile.includes(
        '(deny file-write* (regex #"/\\.[gG][iI][tT]/(([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/.+/)?[cC][oO][nN][fF][iI][gG]$"))',
      ),
    );

    if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
      for (const secretFile of ['.env', '.env.production', '.npmrc']) {
        const res = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(ws, secretFile)], {
          cwd: ws,
          encoding: 'utf8',
        });
        assert.notEqual(res.status, 0, `Reading ${secretFile} inside dataRoot workspace must be denied`);
      }
      for (const templateFile of ['.env.example', '.env.template', dotenvSampleFile]) {
        const res = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(ws, templateFile)], {
          cwd: ws,
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, `Reading ${templateFile} inside workspace must be allowed: ${res.stderr}`);
      }
    }

    // Unified sensitive-paths predicates.
    const unifiedSecrets = [
      '/tmp/proj/.docker/config.json',
      '/tmp/proj/.git-credentials',
      '/tmp/proj/credentials.json',
      '/tmp/proj/application_default_credentials.json',
      '/tmp/proj/service-account-prod.json',
      '/tmp/proj/kubeconfig',
      '/tmp/proj/secrets.yml',
      '/tmp/proj/secrets.yaml',
      '/tmp/proj/.htpasswd',
    ];
    for (const secretPath of unifiedSecrets) {
      assert.equal(isSensitivePath(secretPath), true, `isSensitivePath must block ${secretPath}`);
      assert.equal(isSensitiveCredentialPath(secretPath), true, `isSensitiveCredentialPath must block ${secretPath}`);
      assert.equal(isSensitiveWorkspacePath(secretPath), true, `isSensitiveWorkspacePath must block ${secretPath}`);
    }
    for (const templateName of ['.env.example', '.env.template', dotenvSampleFile]) {
      const safePath = `/tmp/proj/${templateName}`;
      assert.equal(isSensitivePath(safePath), false, `isSensitivePath must allow ${safePath}`);
      assert.equal(
        isSensitiveWorkspacePath(templateName),
        false,
        `isSensitiveWorkspacePath must allow ${templateName}`,
      );
      assert.equal(isSensitiveCredentialPath(safePath), false, `isSensitiveCredentialPath must allow ${safePath}`);

      const insideSsh = `/tmp/proj/.ssh/${templateName}`;
      assert.equal(isSensitivePath(insideSsh), true, `isSensitivePath must still block ${insideSsh}`);
      assert.equal(
        isSensitiveWorkspacePath(`.ssh/${templateName}`),
        true,
        `isSensitiveWorkspacePath must still block .ssh/${templateName}`,
      );
      assert.equal(
        isSensitiveCredentialPath(insideSsh),
        true,
        `isSensitiveCredentialPath must still block ${insideSsh}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-34(ReDoS): isExternalMcpToolSuppressed runs in linear time without backtracking', () => {
  assert.equal(isExternalMcpToolSuppressed('mcp__cua-driver__click', ['cua-driver']), true);
  assert.equal(isExternalMcpToolSuppressed('playwright-mcp__navigate', [], [/^playwright[-_]?mcp$/iu]), true);
  assert.equal(isExternalMcpToolSuppressed('mcp__tidehand__read_file', ['tidehand']), false);
  assert.equal(isExternalMcpToolSuppressed('__invalid', ['invalid']), false);
  assert.equal(isExternalMcpToolSuppressed('mcp__cua-driver__', ['cua-driver']), false);

  const adversarial = `${'a'.repeat(100_000)}__`;
  const started = performance.now();
  assert.equal(isExternalMcpToolSuppressed(adversarial, ['cua-driver']), false);
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 50, `Linear parsing must complete quickly (took ${elapsedMs.toFixed(2)}ms)`);
});
