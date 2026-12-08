import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Item } from '../../shared/host';
import type { PrincipalAclPolicy } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { buildMacosSeatbeltProfile, resolveWriteAreaSafePath } from './process-sandbox';
import { isProtectedExternalPath } from './workspace/path-policy';
import { executeReadFile, executeReadImage } from './workspace/read-ops';
import { executeListFiles, executeSearchFiles } from './workspace/search-ops';

// Minimal valid 1x1 PNG bytes for `read_image` boundary testing.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

test('B-32: Flow directory input and grants.save block dataRoot, sensitive dirs, symlinks, and non-owner overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-b32-dir-'));
  const dataRoot = join(root, 'host-data');
  const siblingBotDir = join(dataRoot, 'bots', 'sibling-bot');
  const fakeAwsDir = join(root, 'fake-home', '.aws');
  const fakeSshDir = join(root, 'fake-home', '.ssh');
  const fakeKeychainsDir = join(root, 'fake-home', 'Library', 'Keychains');
  const safeProjectDir = join(root, 'safe-project');
  const otherSafeDir = join(root, 'other-safe');
  const symlinkToDataRoot = join(root, 'link-to-data');

  mkdirSync(siblingBotDir, { recursive: true });
  mkdirSync(fakeAwsDir, { recursive: true });
  mkdirSync(fakeSshDir, { recursive: true });
  mkdirSync(fakeKeychainsDir, { recursive: true });
  mkdirSync(safeProjectDir, { recursive: true });
  mkdirSync(otherSafeDir, { recursive: true });
  writeFileSync(join(siblingBotDir, 'secret.txt'), 'SIBLING_SECRET_VALUE', 'utf8');
  writeFileSync(join(fakeAwsDir, 'credentials'), 'AWS_SECRET_KEY=topsecret', 'utf8');
  writeFileSync(join(fakeAwsDir, 'scan.png'), TINY_PNG);
  writeFileSync(join(safeProjectDir, 'readme.txt'), 'SAFE_PROJECT_OK', 'utf8');
  symlinkSync(dataRoot, symlinkToDataRoot, 'dir');

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);

  try {
    // 0. Saving a Flow definition with `<dataRoot>` as a directory defaultValue must be blocked at save time.
    assert.throws(
      () =>
        domains.handlers['flows.save']!({
          definition: {
            name: 'Unsafe Default Flow',
            goal: 'Should fail',
            steps: [{ id: '1', instruction: 'Read' }],
            output: 'Out',
            inputFields: [{ name: 'targetDir', type: 'directory', required: false, defaultValue: dataRoot }],
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    const flow = domains.handlers['flows.save']!({
      definition: {
        name: 'Dir Reader Flow',
        goal: 'Inspect directory safely',
        steps: [{ id: '1', instruction: 'Read files' }],
        output: 'Summary',
        inputFields: [{ name: 'targetDir', type: 'directory', required: false, defaultValue: safeProjectDir }],
      },
    }) as Item & { id: string };

    // 1. Sensitive / broad / dataRoot / symlink directory inputs must fail closed on flows.start.
    for (const badDir of [
      dataRoot,
      siblingBotDir,
      fakeAwsDir,
      fakeSshDir,
      fakeKeychainsDir,
      '/',
      homedir(),
      symlinkToDataRoot,
    ]) {
      assert.throws(
        () =>
          domains.handlers['flows.start']!({
            flowId: flow.id,
            requestId: `req-bad-${Math.random().toString(36).slice(2)}`,
            input: { targetDir: badDir },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
        `Expected SENSITIVE_PATH_BLOCKED for Flow directory input: ${badDir}`,
      );
    }

    // 2. Non-owner or webhook origin cannot supply or override a directory input.
    assert.throws(
      () =>
        domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-non-owner-override',
          input: { targetDir: otherSafeDir },
          origin: { kind: 'remote', principalId: 'member-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_DIRECTORY_INPUT_FORBIDDEN',
    );
    assert.throws(
      () =>
        domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-webhook-override',
          input: { targetDir: otherSafeDir },
          origin: { kind: 'webhook', webhookId: 'wh-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_DIRECTORY_INPUT_FORBIDDEN',
    );

    // 3. Non-owner / webhook run WITHOUT directory override may use Owner's pre-configured safe defaultValue
    // end-to-end through flows.start -> prepare -> executeReadFile.
    const familyPolicy: PrincipalAclPolicy = {
      id: 'member-1',
      version: 1,
      displayName: 'Family Member',
      preset: 'family',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' }, canToggleSchedules: false },
      capabilities: {
        approvalAuthority: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: false,
        memoryAccess: 'none',
        allowHostMcpAndCua: false,
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: true,
        receiveApprovals: false,
      },
    };
    const startedWithDefault = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-non-owner-default',
      input: {},
      origin: { kind: 'remote', principalId: 'member-1' },
    }) as { runId: string };
    assert.ok(startedWithDefault.runId);
    const nonOwnerRun = runtime.runs.get(startedWithDefault.runId)!;
    const nonOwnerPrepared = await domains.prepare(nonOwnerRun);
    assert.ok(Array.isArray(nonOwnerPrepared.metadata?.trustedDefaultDirectoryPaths));
    const readFromDefault = (await executeReadFile(
      store,
      { run: nonOwnerRun, prepared: nonOwnerPrepared, signal: new AbortController().signal } as unknown as Execution,
      [],
      { path: join(safeProjectDir, 'readme.txt') },
      familyPolicy,
      dataRoot,
    )) as { text: string };
    assert.equal(readFromDefault.text, 'SAFE_PROJECT_OK');

    // 3b. Flows cannot bind a BOT's managed `<dataRoot>/bots/<id>` workspace, and a BOT's own
    // default workspace inside `<dataRoot>/bots/<id>` must NOT short-circuit sensitive path checks.
    const defaultWsBot = domains.handlers['bots.save']!({
      name: 'Default WS Bot',
      role: 'Verify sensitive paths inside dataRoot workspace',
    }) as Item & { id: string; workspacePath: string };
    const ownWsAwsDir = join(defaultWsBot.workspacePath, '.aws');
    mkdirSync(ownWsAwsDir, { recursive: true });
    const ownWsAwsCreds = join(ownWsAwsDir, 'credentials');
    writeFileSync(ownWsAwsCreds, 'OWN_WS_AWS_SECRET', 'utf8');
    assert.equal(
      await isProtectedExternalPath(realpathSync(ownWsAwsCreds), dataRoot, defaultWsBot.workspacePath),
      true,
      'Sensitive .aws/credentials inside own dataRoot workspace must remain protected',
    );
    assert.throws(
      () =>
        domains.handlers['flows.save']!({
          definition: {
            name: 'Flow Binding Bot Default WS',
            goal: 'Should fail closed',
            workspacePath: defaultWsBot.workspacePath,
            permissionPolicy: 'ask',
            steps: [{ id: '1', instruction: 'Read' }],
            output: 'Out',
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      () =>
        executeReadFile(
          store,
          {
            run: {
              id: 'run-own-ws-aws',
              request: {
                executor: { kind: 'bot', id: defaultWsBot.id },
                trigger: 'bot_message',
                target: { sessionId: 'sess-own-ws-aws' },
                input: {},
              },
              status: 'running',
            },
            prepared: { metadata: { runDirectoryPaths: [ownWsAwsDir] } },
            signal: new AbortController().signal,
          } as unknown as Execution,
          [],
          { path: ownWsAwsCreds },
          undefined,
          dataRoot,
        ),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );

    // 4. grants.save rejects <dataRoot>, sibling bot dirs, .aws, .ssh, and Keychains.
    const bot = domains.handlers['bots.save']!({
      name: 'Grant Guard Bot',
      role: 'Test grants',
      workspacePath: safeProjectDir,
    }) as Item & { id: string };

    for (const badGrantDir of [dataRoot, siblingBotDir, fakeAwsDir, fakeSshDir, fakeKeychainsDir, symlinkToDataRoot]) {
      assert.throws(
        () =>
          domains.handlers['grants.save']!({
            executor: { kind: 'bot', id: bot.id },
            toolName: 'read_file',
            resourcePath: badGrantDir,
            access: 'read',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
        `Expected SENSITIVE_PATH_BLOCKED for grants.save: ${badGrantDir}`,
      );
    }

    // 5. Runtime defense-in-depth: even if stale/injected runDirectoryPaths or grants point to .aws or dataRoot,
    // read_file, read_image, list_files, and search_files (rg & node walk) must block or filter them.
    const fakeExecution = {
      run: {
        id: 'run-b32-check',
        request: {
          executor: { kind: 'bot', id: bot.id },
          trigger: 'bot_message',
          target: { sessionId: 'sess-1' },
          input: {},
        },
        status: 'running',
      },
      prepared: {
        metadata: {
          runDirectoryPaths: [fakeAwsDir, siblingBotDir],
        },
      },
      signal: new AbortController().signal,
    } as unknown as Execution;

    const injectedGrants = [
      { toolName: 'read_file', access: 'read' as const, resourcePath: fakeAwsDir },
      { toolName: 'read_file', access: 'read' as const, resourcePath: siblingBotDir },
    ];

    await assert.rejects(
      () =>
        executeReadFile(
          store,
          fakeExecution,
          injectedGrants,
          { path: join(fakeAwsDir, 'credentials') },
          undefined,
          dataRoot,
        ),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );
    await assert.rejects(
      () =>
        executeReadFile(
          store,
          fakeExecution,
          injectedGrants,
          { path: join(siblingBotDir, 'secret.txt') },
          undefined,
          dataRoot,
        ),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );
    await assert.rejects(
      () =>
        executeReadImage(
          store,
          fakeExecution,
          injectedGrants,
          { path: join(fakeAwsDir, 'scan.png') },
          undefined,
          dataRoot,
        ),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );

    const listed = (await executeListFiles(store, fakeExecution, injectedGrants, {}, undefined, dataRoot)) as {
      entries: Array<{ path: string }>;
    };
    assert.ok(!listed.entries.some((entry) => entry.path.includes('credentials') || entry.path.includes('secret.txt')));

    const searchRg = (await executeSearchFiles(
      store,
      fakeExecution,
      injectedGrants,
      { query: 'topsecret' },
      dataRoot,
    )) as {
      matches: Array<{ path: string }>;
    };
    assert.equal(searchRg.matches.length, 0);

    const prevDisableRg = process.env.TIDEHAND_DISABLE_RG;
    process.env.TIDEHAND_DISABLE_RG = '1';
    try {
      const searchNode = (await executeSearchFiles(
        store,
        fakeExecution,
        injectedGrants,
        { query: 'SIBLING_SECRET_VALUE' },
        dataRoot,
      )) as {
        matches: Array<{ path: string }>;
      };
      assert.equal(searchNode.matches.length, 0);
    } finally {
      if (prevDisableRg === undefined) delete process.env.TIDEHAND_DISABLE_RG;
      else process.env.TIDEHAND_DISABLE_RG = prevDisableRg;
    }
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-32: macOS Seatbelt profile protects .git holder folder and refuses write-area symlink escapes', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-b32-seatbelt-'));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  const escapeLink = join(ws, 'escape-dir');
  mkdirSync(join(ws, '.git', 'hooks'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, escapeLink, 'dir');

  try {
    const wsReal = realpathSync(ws);
    const profile = buildMacosSeatbeltProfile({
      workspacePath: ws,
      extraWritableRoots: [escapeLink],
    });
    assert.ok(
      profile.includes(`(deny file-write-unlink file-write-create`) &&
        profile.includes(JSON.stringify(join(wsReal, '.git'))),
      'Seatbelt profile must deny unlink/create on .git holder folder',
    );
    assert.ok(
      !profile.includes(JSON.stringify(realpathSync(outside))),
      'Seatbelt profile must refuse extraWritableRoot traversing a symlink inside workspace',
    );
    assert.throws(
      () => resolveWriteAreaSafePath(escapeLink, [ws]),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Workspace path admission blocks dataRoot and sensitive roots for Flows and BOTs while permitting own default BOT dir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ws-admission-'));
  const dataRoot = join(root, 'host-data');
  const siblingBotDir = join(dataRoot, 'bots', 'sibling-bot');
  const safeProjectDir = join(root, 'project-a');
  const fakeSshDir = join(root, 'user-home', '.ssh');
  const fakeAwsDir = join(root, 'user-home', '.aws');
  const fakeKeychainsDir = join(root, 'user-home', 'Library', 'Keychains');
  const symlinkToDataRoot = join(root, 'link-data');
  mkdirSync(siblingBotDir, { recursive: true });
  mkdirSync(safeProjectDir, { recursive: true });
  mkdirSync(fakeSshDir, { recursive: true });
  mkdirSync(fakeAwsDir, { recursive: true });
  mkdirSync(fakeKeychainsDir, { recursive: true });
  symlinkSync(dataRoot, symlinkToDataRoot, 'dir');

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);

  try {
    // 1. BOT creation auto-provisions `<dataRoot>/bots/<selfId>` and allows saving updates with its own default dir.
    const ownBot = domains.handlers['bots.save']!({
      name: 'Self Bot',
      role: 'Uses default managed dir',
    }) as Item & { id: string; version: number; workspacePath: string };
    assert.ok(ownBot.workspacePath.includes(ownBot.id));

    const updatedSelf = domains.handlers['bots.save']!({
      id: ownBot.id,
      expectedVersion: ownBot.version,
      name: 'Self Bot Updated',
      role: 'Still uses own default managed dir',
      workspacePath: ownBot.workspacePath,
    }) as Item & { workspacePath: string };
    assert.equal(updatedSelf.workspacePath, ownBot.workspacePath);

    // 2. BOT binding rejects <dataRoot>, sibling BOT dirs, /, $HOME, .ssh, .aws, Keychains, and symlinks to dataRoot.
    for (const badDir of [
      dataRoot,
      siblingBotDir,
      fakeSshDir,
      fakeAwsDir,
      fakeKeychainsDir,
      '/',
      homedir(),
      symlinkToDataRoot,
    ]) {
      assert.throws(
        () =>
          domains.handlers['bots.save']!({
            name: 'Bad Bot',
            role: 'Should fail',
            workspacePath: badDir,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
        `Expected bots.save to reject unsafe workspacePath: ${badDir}`,
      );
    }

    // 3. Flow binding rejects <dataRoot>, ownBot's managed dir, sibling BOT dirs, /, $HOME, .ssh, .aws, Keychains.
    for (const badDir of [
      dataRoot,
      ownBot.workspacePath,
      siblingBotDir,
      fakeSshDir,
      fakeAwsDir,
      fakeKeychainsDir,
      '/',
      homedir(),
      symlinkToDataRoot,
    ]) {
      assert.throws(
        () =>
          domains.handlers['flows.save']!({
            definition: {
              name: 'Bad Flow',
              goal: 'Should fail',
              workspacePath: badDir,
              steps: [{ id: '1', instruction: 'Run' }],
              output: 'Out',
            },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
        `Expected flows.save to reject unsafe workspacePath: ${badDir}`,
      );
    }

    // 4. Normal sibling project directories are permitted for both BOTs and Flows.
    const okBot = domains.handlers['bots.save']!({
      name: 'Project Bot',
      role: 'Normal project',
      workspacePath: safeProjectDir,
    }) as Item & { workspacePath: string };
    assert.equal(okBot.workspacePath, realpathSync(safeProjectDir));

    const okFlow = domains.handlers['flows.save']!({
      definition: {
        name: 'Project Flow',
        goal: 'Normal project',
        workspacePath: safeProjectDir,
        steps: [{ id: '1', instruction: 'Run' }],
        output: 'Out',
      },
    }) as Item & { id: string; workspacePath: string };
    assert.equal(okFlow.workspacePath, realpathSync(safeProjectDir));
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Seatbelt profile filters symlink extraWritableRoots out of dataRoot read carve-outs and protects .git/hooks, .git/config, and .env unconditionally', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-seatbelt-hardening-'));
  const dataRoot = join(root, 'host-data');
  const siblingBotDir = join(dataRoot, 'bots', 'sibling-bot');
  const freshWs = join(root, 'fresh-ws');
  const escapeLinkToSibling = join(freshWs, 'sneaky-link');
  mkdirSync(siblingBotDir, { recursive: true });
  mkdirSync(freshWs, { recursive: true });
  symlinkSync(siblingBotDir, escapeLinkToSibling, 'dir');

  try {
    const wsReal = realpathSync(freshWs);
    const siblingReal = realpathSync(siblingBotDir);
    const freshProfile = buildMacosSeatbeltProfile({
      workspacePath: freshWs,
      dataRoot,
      extraWritableRoots: [escapeLinkToSibling],
    });

    // 1. Symlink inside workspace pointing to <dataRoot>/bots/sibling-bot must NOT receive a read carve-out.
    assert.ok(
      !freshProfile.includes(`(allow file-read*`) || !freshProfile.includes(JSON.stringify(siblingReal)),
      'Filtered symlink extraWritableRoot inside dataRoot must never receive a file-read carve-out',
    );

    // 2. Fresh workspace enforces case-insensitive `.git/hooks` (including submodule/worktree hooks)
    // and `.git/config` write denials alongside unconditional `.env`, `.env.*`, and `.npmrc` protections.
    const expectedHooksDenyRule =
      '(deny file-write* (regex #"/\\.[gG][iI][tT]/(([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/.+/)?[hH][oO][oO][kK][sS]($|/)"))';
    const expectedConfigDenyRule =
      '(deny file-write* (regex #"/\\.[gG][iI][tT]/(([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/.+/)?[cC][oO][nN][fF][iI][gG]$"))';
    assert.ok(
      freshProfile.includes(expectedHooksDenyRule) && freshProfile.includes(expectedConfigDenyRule),
      'Fresh workspace must unconditionally deny case-insensitive .git/hooks (including modules/worktrees) and .git/config writes',
    );
    const hooksRegexMatch = expectedHooksDenyRule.match(/#"(.*)"/);
    assert.ok(hooksRegexMatch?.[1]);
    const hooksRegex = new RegExp(hooksRegexMatch![1]!);
    assert.equal(hooksRegex.test(`${wsReal}/.git/hooks/pre-commit`), true);
    assert.equal(hooksRegex.test(`${wsReal}/.git/modules/sub/hooks/pre-commit`), true);
    assert.equal(hooksRegex.test(`${wsReal}/.git/worktrees/session-1/hooks/post-checkout`), true);
    assert.equal(hooksRegex.test(`${wsReal}/src/hooks/useAuth.ts`), false);
    assert.ok(
      freshProfile.includes(JSON.stringify(join(wsReal, '.env'))) &&
        freshProfile.includes(JSON.stringify(join(wsReal, '.npmrc'))) &&
        freshProfile.includes('\\.env\\.'),
      'Fresh workspace must keep .env, .env.*, and .npmrc protected unconditionally',
    );

    // 3. Once `.git` exists, `.git` holder-folder unlink/create denial and literal `.git/hooks` / `.git/config`
    // write denials are also emitted to block `mv .git` swaps.
    mkdirSync(join(freshWs, '.git'), { recursive: true });
    const gitProfile = buildMacosSeatbeltProfile({
      workspacePath: freshWs,
      dataRoot,
    });
    assert.ok(
      gitProfile.includes('(deny file-write-unlink file-write-create') &&
        gitProfile.includes(JSON.stringify(join(wsReal, '.git'))) &&
        gitProfile.includes(JSON.stringify(join(wsReal, '.git', 'hooks'))) &&
        gitProfile.includes(JSON.stringify(join(wsReal, '.git', 'config'))),
      'Existing .git directory must receive holder-folder and .git/hooks + .git/config write protection',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
  test('macOS sandbox-exec denies .git/hooks, .git/config, and .env/.npmrc tampering in fresh workspaces and nested subrepos', () => {
    const root = mkdtempSync(join(tmpdir(), 'tidehand-seatbelt-git-init-'));
    const dataRoot = join(root, 'host-data');
    const freshWs = join(root, 'fresh-ws');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(join(freshWs, 'subrepo', '.git', 'hooks'), { recursive: true });
    mkdirSync(join(freshWs, 'subrepo', '.git', 'modules', 'nested-sub'), { recursive: true });
    mkdirSync(join(freshWs, 'subrepo', '.git', 'worktrees', 'wt1'), { recursive: true });

    try {
      const freshProfile = buildMacosSeatbeltProfile({
        workspacePath: freshWs,
        dataRoot,
        allowNetwork: false,
      });

      // 1. Fresh empty workspace blocks `.git/hooks` and `.git/config` creation (including via `git init` or case variants).
      const initRes = spawnSync('/usr/bin/sandbox-exec', ['-p', freshProfile, 'git', 'init'], {
        cwd: freshWs,
        encoding: 'utf8',
      });
      assert.notEqual(initRes.status, 0, 'Sandboxed git init writing .git/hooks and .git/config must be denied');

      // 1b. Nested subrepo `.git/hooks` and `.git/config` (and APFS case variants) are denied.
      const nestedHookRes = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', freshProfile, '/bin/sh', '-c', 'echo "#!/bin/sh" > subrepo/.GIT/HOOKS/pre-commit'],
        { cwd: freshWs, encoding: 'utf8' },
      );
      assert.notEqual(nestedHookRes.status, 0, 'Writing nested subrepo/.GIT/HOOKS/pre-commit must be denied');

      const nestedConfigRes = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', freshProfile, '/bin/sh', '-c', 'echo "[core]" > subrepo/.Git/Config'],
        { cwd: freshWs, encoding: 'utf8' },
      );
      assert.notEqual(nestedConfigRes.status, 0, 'Writing nested subrepo/.Git/Config must be denied');

      const submoduleConfigRes = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', freshProfile, '/bin/sh', '-c', 'echo "[filter]" > subrepo/.git/MODULES/nested-sub/Config'],
        { cwd: freshWs, encoding: 'utf8' },
      );
      assert.notEqual(submoduleConfigRes.status, 0, 'Writing .git/modules/*/config must be denied');

      const worktreeConfigRes = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', freshProfile, '/bin/sh', '-c', 'echo "[core]" > subrepo/.git/Worktrees/wt1/CONFIG'],
        { cwd: freshWs, encoding: 'utf8' },
      );
      assert.notEqual(worktreeConfigRes.status, 0, 'Writing .git/worktrees/*/config must be denied');

      // 1c. Even in a fresh workspace, writing `.env`, `.env.local`, or `.npmrc` stays denied.
      const envWriteRes = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', freshProfile, '/bin/sh', '-c', 'echo SECRET=1 > .env.local'],
        { cwd: freshWs, encoding: 'utf8' },
      );
      assert.notEqual(envWriteRes.status, 0, 'Writing .env.local must be denied in fresh workspace');
      assert.equal(existsSync(join(freshWs, '.env.local')), false);

      // 2. Normal project file writes inside the workspace remain permitted.
      const normalWriteRes = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', freshProfile, '/bin/sh', '-c', 'echo ok > README.md'],
        { cwd: freshWs, encoding: 'utf8' },
      );
      assert.equal(normalWriteRes.status, 0, `Expected normal file write to succeed, stderr=${normalWriteRes.stderr}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
