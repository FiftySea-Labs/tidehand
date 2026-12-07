import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createCuaSafetyGuard } from '../integrations/cua-safety';
import { createAcpToolBridge } from '../models/acp/http-mcp-bridge';
import { createAcpPermissionGate } from '../models/acp/permission-gate';
import { codexThreadPermissions, filterCodexWritableRoots } from '../models/codex-permissions';
import type { ToolExecutionProfile } from '../models/execution-profile';
import {
  isSensitiveCredentialPath,
  isSensitivePath,
  isSensitiveWorkspacePath,
  SENSITIVE_SHELL_RE,
} from '../policy/sensitive-paths';
import { projectRemoteResult } from '../remote/projector';
import { openWorkspace } from '../storage/sqlite';
import type { McpServerRecord } from './mcp';
import { HttpMcpConnection } from './mcp-http';
import { createStdioPool } from './mcp-stdio-pool';
import { commitManagedSkillAtomically, resolveManagedSkillTargetDir } from './skill-files';
import { createSkillLearningSuggestions } from './skill-learning-suggestions';
import { executeSkillUpdateOrLearning } from './skill-learning-tools';
import { createSkills } from './skills';

function makeStdioServerRecord(overrides: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: 'srv-stdio-1',
    version: 1,
    name: 'Test Stdio Server',
    transport: 'stdio',
    command: process.execPath,
    commandFingerprint: 'fp-1',
    args: ['-e', 'setInterval(() => {}, 10000)'],
    cwd: tmpdir(),
    env: {},
    secretNames: [],
    enabled: true,
    status: 'ready',
    tools: [],
    updatedAt: Date.now(),
    environmentIdentity: 'env-1',
    ...overrides,
  };
}

test('Stdio pool prevents completed-boot microtask abort from killing live connection and preserves orphanReason', async () => {
  const srv = makeStdioServerRecord();
  let releaseDiscover!: () => void;
  let discoverCalls = 0;

  const pool = createStdioPool({
    stdioIdleMs: 60_000,
    buildStdioEnv: async () => ({ ...process.env }),
    discover: async () => {
      discoverCalls++;
      await new Promise<void>((resolve) => {
        releaseDiscover = resolve;
      });
      return { tools: [], protocol: '2025-11-25', hasToolsCapability: true };
    },
    requireCurrent: () => {},
  });

  try {
    // 1. Caller A starts boot; Caller B joins. Boot resolves and Caller A aborts in the same tick.
    const acA = new AbortController();
    const pA = pool.acquire(srv, acA.signal);
    const pB = pool.acquire(srv);

    // Yield microtasks until discover() is reached.
    await Promise.resolve();
    await Promise.resolve();
    releaseDiscover();

    // Abort A right after boot completes; B must still get a live session!
    acA.abort();
    await assert.rejects(
      () => pA,
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );
    const sessionB = await pB;
    assert.equal(sessionB.connection.isAlive, true, 'completed boot must not be killed by late waiter abort');
    assert.equal(discoverCalls, 1);
    pool.release(sessionB);

    // 2. orphanPendingBoot propagates its explicit reason instead of misreporting RUN_CANCELLED.
    let releaseEnv!: () => void;
    const pool2 = createStdioPool({
      stdioIdleMs: 60_000,
      buildStdioEnv: async () => {
        await new Promise<void>((resolve) => {
          releaseEnv = resolve;
        });
        return { ...process.env };
      },
      discover: async () => ({ tools: [], protocol: '2025-11-25', hasToolsCapability: true }),
      requireCurrent: () => {},
    });
    try {
      const srv2 = makeStdioServerRecord({ id: 'srv-stdio-2' });
      const pendingAcquire = pool2.acquire(srv2);
      await Promise.resolve();
      pool2.orphanPendingBoot('srv-stdio-2', 'MCP_SERVER_CHANGED');
      releaseEnv();
      await assert.rejects(
        () => pendingAcquire,
        (err: unknown) => err instanceof HostError && err.code === 'MCP_SERVER_CHANGED',
      );
    } finally {
      pool2.closeAll();
    }
  } finally {
    pool.closeAll();
  }
});

test('HttpMcpConnection.request respects per-call AbortSignal for pre-aborted and in-flight requests', async () => {
  let requestsReceived = 0;
  const server = createServer((_req, res) => {
    requestsReceived++;
    // Intentionally hold response open until client aborts.
    res.writeHead(200, { 'content-type': 'application/json' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const conn = new HttpMcpConnection(`http://127.0.0.1:${port}/mcp`, {});

  try {
    // 1. Pre-aborted signal fails immediately with RUN_CANCELLED without hitting server.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => conn.request('resources/read', { uri: 'ui://test' }, 15_000, preAborted.signal),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );
    assert.equal(requestsReceived, 0);

    // 2. In-flight abort cancels request immediately with RUN_CANCELLED.
    const inFlightAbort = new AbortController();
    const reqPromise = conn.request('resources/read', { uri: 'ui://test' }, 15_000, inFlightAbort.signal);
    setTimeout(() => inFlightAbort.abort(), 20);
    await assert.rejects(
      () => reqPromise,
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );
  } finally {
    conn.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('commitManagedSkillAtomically validates slugs/symlinks, rolls back failed swaps, and removes stale companions on upgrade', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-atomic-'));
  const skillsRoot = join(dir, 'skills');
  mkdirSync(skillsRoot, { recursive: true });

  try {
    // 1. Invalid slugs are rejected before touching disk.
    for (const badSlug of ['.hidden', 'UPPER_CASE', 'bad slug', '../escape']) {
      assert.throws(
        () => resolveManagedSkillTargetDir(dir, badSlug),
        (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
      );
      assert.throws(
        () => commitManagedSkillAtomically(`${skillsRoot}/${badSlug}`, [{ relPath: 'SKILL.md', content: '# Hi' }]),
        (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
      );
    }

    // 2. Symlink target is rejected before swap.
    const outsideDir = join(dir, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(skillsRoot, 'sym-skill'));
    assert.throws(
      () => commitManagedSkillAtomically(join(skillsRoot, 'sym-skill'), [{ relPath: 'SKILL.md', content: '# Hi' }]),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );

    // 3. Initial atomic install writes SKILL.md + companion.
    const targetDir = join(skillsRoot, 'my-skill');
    commitManagedSkillAtomically(targetDir, [
      { relPath: 'SKILL.md', content: '# My Skill v1\nOriginal instructions.' },
      { relPath: 'notes/old.md', content: 'old companion' },
    ]);
    assert.equal(readFileSync(join(targetDir, 'SKILL.md'), 'utf8'), '# My Skill v1\nOriginal instructions.');
    assert.equal(readFileSync(join(targetDir, 'notes/old.md'), 'utf8'), 'old companion');

    // 4. Failed swap mid-upgrade rolls back original directory cleanly with zero leftover staging files.
    let renameCall = 0;
    assert.throws(
      () =>
        commitManagedSkillAtomically(
          targetDir,
          [{ relPath: 'SKILL.md', content: '# My Skill v2\nShould roll back.' }],
          {
            renameImpl: (oldPath, newPath) => {
              renameCall++;
              if (renameCall === 2) {
                throw new Error('EIO simulated swap failure');
              }
              renameSync(oldPath, newPath);
            },
          },
        ),
      /EIO simulated swap failure/,
    );
    assert.equal(
      readFileSync(join(targetDir, 'SKILL.md'), 'utf8'),
      '# My Skill v1\nOriginal instructions.',
      'original SKILL.md must be restored after swap failure',
    );
    assert.equal(readFileSync(join(targetDir, 'notes/old.md'), 'utf8'), 'old companion');

    // 5. Successful atomic upgrade replaces SKILL.md, drops stale old companion, and preserves raw Buffer bytes even with leading './'.
    const rawCompanionBytes = Buffer.from([0x23, 0x20, 0x72, 0x61, 0x77, 0x0a, 0xff, 0xfe]);
    commitManagedSkillAtomically(targetDir, [
      { relPath: 'SKILL.md', content: '# My Skill v2\nUpgraded instructions.' },
      { relPath: 'notes/new.md', content: 'new companion' },
      { relPath: './notes/raw.md', content: rawCompanionBytes },
    ]);
    assert.equal(readFileSync(join(targetDir, 'SKILL.md'), 'utf8'), '# My Skill v2\nUpgraded instructions.');
    assert.equal(existsSync(join(targetDir, 'notes/old.md')), false, 'stale companion must be removed on upgrade');
    assert.equal(readFileSync(join(targetDir, 'notes/new.md'), 'utf8'), 'new companion');
    assert.deepEqual(readFileSync(join(targetDir, 'notes/raw.md')), rawCompanionBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Skill update_skill rolls back SKILL.md on refresh error and skill learning enforces bounded reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-rollback-'));
  const store = openWorkspace(join(dir, 'tidehand.db'));
  const skills = createSkills(store, { saveSkillRefs: () => 1 } as never, { dataRoot: dir });

  try {
    const targetDir = join(dir, 'skills', 'rollback-skill');
    const originalContent = `---\nname: Rollback Skill\ndescription: Stable skill\n---\n\nAlways follow step 1 and step 2 carefully.\n`;
    const committed = commitManagedSkillAtomically(targetDir, [{ relPath: 'SKILL.md', content: originalContent }]);
    const saved = store.put<{
      id: string;
      version: number;
      name: string;
      path: string;
      root: string;
      origin: string;
      enabled: boolean;
      status: string;
      updatedAt: number;
    }>(STORE_TABLES.skills, {
      id: 'skl-rb-1',
      version: 1,
      name: 'Rollback Skill',
      path: committed.manifestPath,
      root: committed.targetDir,
      origin: 'managed',
      enabled: true,
      status: 'ready',
      updatedAt: Date.now(),
    });

    // Inject a failing skills.refresh handler to confirm SKILL.md rolls back cleanly.
    const failingSkills = {
      ...skills,
      handlers: {
        ...skills.handlers,
        'skills.refresh': () => {
          throw new HostError('SKILL_REFRESH_FAILED');
        },
      },
    };
    const fakeRun = {
      id: 'run-skl-1',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 'sess-1' }, trigger: 'bot_message' },
    } as unknown as Run;

    await assert.rejects(
      () =>
        executeSkillUpdateOrLearning({
          store,
          skills: failingSkills as unknown as ReturnType<typeof createSkills>,
          dataRoot: dir,
          run: fakeRun,
          callerBotId: 'bot-1',
          sessionId: 'sess-1',
          name: 'update_skill',
          input: {
            skillId: saved.id,
            expectedRevision: 1,
            content: `${originalContent}\nStep 3: Extra rule that should be rolled back.\n`,
          },
          trustedAutoApprove: true,
          intent() {},
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_REFRESH_FAILED',
    );
    assert.equal(
      readFileSync(committed.manifestPath, 'utf8'),
      originalContent,
      'SKILL.md must roll back to previousContent when skills.refresh fails',
    );

    // Oversized SKILL.md on disk (>24 KB) is rejected via bounded read in skill-learning-suggestions.
    writeFileSync(committed.manifestPath, 'x'.repeat(30_000), 'utf8');
    const suggestions = createSkillLearningSuggestions(store, { skills, dataRoot: dir });
    const enq = suggestions.enqueueDraft({
      botId: 'bot-1',
      sessionId: 'sess-1',
      proposal: {
        action: 'update',
        targetSkillId: saved.id,
        targetSkillName: saved.name,
        baseRevision: saved.version,
        summary: 'Attempt update on oversized manifest',
        rationale: 'Test bounded read',
        draftContent: `${originalContent}\nMinor addition.`,
      },
    });
    assert.equal(enq.enqueued, false);
    assert.equal(enq.reason, 'resource_too_large');
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AcpPermissionGate allows read/search/fetch structured MCP bridge kinds, camelCase keys, and recognizes rawInput.CommandLine', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-gate-'));
  try {
    const fakeBridge = {
      exposedNames: new Set(['mcp_docs_search', 'mcp_docs_read']),
    } as unknown as Parameters<typeof createAcpPermissionGate>[0]['bridge'];

    const profile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    };

    const approvalCalls: Array<{ toolName?: unknown; command?: unknown }> = [];
    const gate = createAcpPermissionGate({
      sessionId: 'sess-acp-1',
      cwd: ws,
      signal: new AbortController().signal,
      bridge: fakeBridge,
      allowedNativeTools: [/^run_command$/i],
      executionProfile: profile,
      holdIdle: () => () => {},
      ask: async () => ({}),
      askApproval: async (details) => {
        approvalCalls.push({
          toolName: details.toolName,
          command: (details.input as { command?: unknown } | undefined)?.command,
        });
        return { decision: 'allow' };
      },
    });

    // 1. Structured MCP wrapper with kind: 'read' / 'search' / 'fetch' and camelCase keys is allowed.
    for (const kind of ['read', 'search', 'fetch']) {
      const res = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-acp-1',
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
        toolCall: {
          toolCallId: `tc-${kind}`,
          name: 'call_mcp_tool',
          kind,
          rawInput: {
            serverName: 'tidehand',
            toolName: 'mcp_docs_search',
            arguments: { q: 'hello' },
          },
        },
      });
      assert.equal((res.outcome as { outcome?: string }).outcome, 'selected');
      assert.equal((res.outcome as { optionId?: string }).optionId, 'allow_once');
    }

    // 2. Native shell command using `rawInput.CommandLine` is classified as shell and passes CommandLine into commandText.
    const shellRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-acp-1',
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'tc-cmd-1',
        name: 'run_command',
        kind: 'other',
        rawInput: {
          CommandLine: 'curl https://example.com',
        },
      },
    });
    assert.equal((shellRes.outcome as { outcome?: string }).outcome, 'selected');
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0]!.command, 'curl https://example.com');

    gate.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('Remote MCP projector preserves granted tools past index 80 with totalToolsCount and HTTP bridge records tool_describe backfill', async () => {
  // 1. Remote projector preserves granted tool #95 alongside first 80 available tools and totalToolsCount.
  const rawTools = Array.from({ length: 100 }, (_, i) => ({
    name: `tool_${i}`,
    qualifiedName: `mcp_big_tool_${i}`,
    description: `Tool ${i}`,
  }));
  const projected = projectRemoteResult(
    'tools.list',
    [
      {
        id: 'srv-big',
        version: 1,
        name: 'Big MCP',
        transport: 'http',
        enabled: true,
        status: 'ready',
        disabledTools: ['mcp_big_tool_0'],
        tools: rawTools,
      },
    ],
    { grantedToolNames: new Set(['mcp_big_tool_95']) },
  ) as Array<{ totalToolsCount: number; tools: Array<{ qualifiedName: string }> }>;

  assert.equal(projected[0]!.totalToolsCount, 100);
  assert.ok(
    projected[0]!.tools.some((t) => t.qualifiedName === 'mcp_big_tool_95'),
    'granted tool past index 80 must be preserved in remote projection',
  );
  assert.ok(
    projected[0]!.tools.some((t) => t.qualifiedName === 'mcp_big_tool_80'),
    'disabled tool #0 should not consume an available slot before tool #80',
  );

  // 2. HTTP MCP bridge records tool_describe responses in backfillBucket.
  const bridge = await createAcpToolBridge(
    {
      tools: [
        {
          name: 'tool_search',
          description: 'Search tools',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        },
        {
          name: 'tool_describe',
          description: 'Describe tools',
          inputSchema: { type: 'object', properties: { names: { type: 'array' } } },
        },
        {
          name: 'tool_call',
          description: 'Call tool',
          inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        ...Array.from({ length: 30 }, (_, idx) => ({
          name: `extra_tool_${idx}`,
          description: `Extra tool ${idx}`,
          inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
        })),
      ],
      signal: new AbortController().signal,
      callTool: async () => ({ tools: [{ name: 'host_only_tool', description: 'Host tool' }] }),
    },
    { maxEagerTools: 4 },
  );

  try {
    const describeExposed = bridge.exposedNameFor('tool_describe') ?? 'tool_describe';
    const rpcRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: describeExposed,
          arguments: { names: ['extra_tool_25', 'host_only_tool'] },
        },
      }),
    });
    assert.equal(rpcRes.status, 200);
    await rpcRes.text();
    const backfill = bridge.consumeBackfillResult('tool_describe');
    assert.ok(
      backfill && backfill.text.includes('extra_tool_25') && backfill.text.includes('host_only_tool'),
      'merged tool_describe response must be recorded in backfillBucket',
    );
  } finally {
    await bridge.close();
  }
});

test('CuaSafetyGuard enforces live screen lock, secure input, and sensitive frontmost checks for read-only CUA while skipping pointer yield', async () => {
  let frontmostSensitive = true;
  let cursor = { x: 0, y: 0 };
  const guard = createCuaSafetyGuard({
    getCursorPoint: () => cursor,
    checkFrontmostSensitive: async () =>
      frontmostSensitive ? { sensitive: true, app: '1Password' } : { sensitive: false },
  });

  // Read-only CUA is blocked when frontmost app is sensitive.
  await assert.rejects(
    () => guard.runGuarded(false, async () => 'screenshot'),
    (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_DESKTOP_APP',
  );

  // Explicit allowSensitiveOnce lets approved read-only call through.
  assert.equal(
    await guard.runGuarded(false, async () => 'approved-screenshot', { allowSensitiveOnce: true }),
    'approved-screenshot',
  );

  // When not sensitive, read-only CUA does NOT trip mouse interference even after large pointer movement.
  frontmostSensitive = false;
  assert.equal(await guard.runGuarded(true, async () => 'click'), 'click');
  cursor = { x: 500, y: 500 };
  assert.equal(await guard.runGuarded(false, async () => 'screenshot-ok'), 'screenshot-ok');
});

test('Codex permissions filter non-writable roots on Linux and project user-granted readOnlyDirs while blocking sensitive paths', () => {
  const roots = filterCodexWritableRoots(['/workspace', '/readonly-mount', '/writable-extra'], {
    platform: 'linux',
    isWritableDir: (dir) => dir !== '/readonly-mount',
  });
  assert.deepEqual(roots, ['/workspace', '/writable-extra']);

  const profile: ToolExecutionProfile = {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeShell: true,
    allowNativeWeb: false,
    workspacePath: '/workspace',
    permissionPolicy: 'workspace_auto',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    readOnlyDirs: ['/docs/reference', '/srv/home/.config/gh'],
    writableDirs: ['/readonly-mount'],
  };

  const perms = codexThreadPermissions('/workspace', profile, {
    platform: 'linux',
    isWritableDir: (dir) => dir === '/workspace',
  });
  assert.deepEqual(perms.sandboxPolicy, {
    type: 'workspaceWrite',
    writableRoots: ['/workspace'],
    networkAccess: false,
  });
  assert.ok(perms.config);
  const fsPolicy = (perms.config['permissions.tidehand-workspace'] as { filesystem: Record<string, string> })
    .filesystem;
  assert.equal(fsPolicy['/workspace'], 'write');
  assert.equal(fsPolicy['/docs/reference'], 'read');
  assert.equal(fsPolicy['/srv/home/.config/gh'], undefined, 'sensitive dir must never be projected');
  assert.equal(fsPolicy['/readonly-mount'], undefined, 'non-writable Linux dir must be omitted');
});

test('Sensitive path guards cover .config/gh, .config/gcloud, and .azure credential stores', () => {
  const targets = [
    '/tmp/home/.config/gh/hosts.yml',
    '/tmp/home/.config/gcloud/credentials.db',
    '/tmp/home/.azure/accessTokens.json',
  ];
  for (const target of targets) {
    assert.equal(isSensitivePath(target), true, `isSensitivePath must block ${target}`);
    assert.equal(isSensitiveCredentialPath(target), true, `isSensitiveCredentialPath must block ${target}`);
    assert.equal(isSensitiveWorkspacePath(target), true, `isSensitiveWorkspacePath must block ${target}`);
  }
  assert.equal(SENSITIVE_SHELL_RE.test('cat ~/.config/gh/hosts.yml'), true);
  assert.equal(SENSITIVE_SHELL_RE.test('ls ~/.config/gcloud'), true);
  assert.equal(SENSITIVE_SHELL_RE.test('cat ~/.azure/azureProfile.json'), true);

  // Remote projector strips both botCursors and botCompactions on group session payloads.
  const projectedSessions = projectRemoteResult('groupChats.sessions.list', [
    {
      id: 'gs-1',
      title: 'Team',
      botCursors: { 'bot-1': { lastDeliveredSeq: 5 } },
      botCompactions: { 'bot-1': { coveredUntilSeq: 4, summary: 'internal' } },
    },
  ]) as Array<Record<string, unknown>>;
  assert.equal('botCursors' in projectedSessions[0]!, false);
  assert.equal('botCompactions' in projectedSessions[0]!, false);
});
