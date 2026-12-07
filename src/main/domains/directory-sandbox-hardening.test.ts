import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

    // 3b. Default workspace inside `<dataRoot>/bots/<id>` must NOT short-circuit sensitive path checks.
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
    const askFlowWithOwnWs = domains.handlers['flows.save']!({
      definition: {
        name: 'Ask Flow Own WS',
        goal: 'Test sensitive guard',
        workspacePath: defaultWsBot.workspacePath,
        permissionPolicy: 'ask',
        steps: [{ id: '1', instruction: 'Read' }],
        output: 'Out',
      },
    }) as Item & { id: string };
    await assert.rejects(
      () =>
        executeReadFile(
          store,
          {
            run: {
              id: 'run-own-ws-aws',
              request: {
                executor: { kind: 'flow', id: askFlowWithOwnWs.id },
                trigger: 'flow_manual',
                target: { flowId: askFlowWithOwnWs.id },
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
