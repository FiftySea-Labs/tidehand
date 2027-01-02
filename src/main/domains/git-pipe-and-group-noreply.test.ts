import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { HostError, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateRunCapabilities, sortDeterministicStrings } from '../capabilities/evaluate-run';
import { renderSystemSegments } from '../context/segments';
import { openWorkspace } from '../storage/sqlite';
import {
  assembleDeterministicBotSystemContext,
  inspectSessionContext,
  isPureCompactionIndicatorText,
  sortDeterministicPromptPrefixCollections,
  stripCompactionIndicatorLines,
} from './context';
import { buildAutomatedGitEnv, runGitBufferAsync } from './git-savepoints';
import { buildGroupMessageReplyPreview, filterCompactionIndicatorSnippet, isNoReplyText } from './group-chat-history';
import { createHttpSessionPool, HttpMcpConnection } from './mcp-http';
import {
  buildDiscoveryTools,
  defineBuiltinTool,
  executeToolSearch,
  formatDeferredCatalogIndex,
  sanitizeToolExecutionOutput,
} from './tool-registry';

test('[V09] isNoReplyText handles single, bracketed, concatenated, and multi-line NO_REPLY sentinels without matching real prose', () => {
  assert.equal(isNoReplyText('NO_REPLY'), true);
  assert.equal(isNoReplyText('[NO_REPLY]'), true);
  assert.equal(isNoReplyText('NO_REPLYNO_REPLY'), true);
  assert.equal(isNoReplyText('[NO_REPLY][NO_REPLY]'), true);
  assert.equal(isNoReplyText('NO_REPLY\n[NO_REPLY]'), true);
  assert.equal(isNoReplyText('  NO_REPLY \n\n [NO_REPLY]\tNO_REPLY  '), true);

  assert.equal(isNoReplyText(''), false);
  assert.equal(isNoReplyText('   \n  '), false);
  assert.equal(isNoReplyText('Explain NO_REPLY handling'), false);
  assert.equal(isNoReplyText('Do not output NO_REPLY'), false);
  assert.equal(isNoReplyText('NO_REPLY — actually here is one update'), false);
});

test('[V09] compaction indicator lines are stripped from reply and session preview snippets while preserving real prose', () => {
  assert.equal(isPureCompactionIndicatorText('> *Context compacted (18400 → 3100 tokens)*'), true);
  assert.equal(isPureCompactionIndicatorText('Conversation compacted (80k → 12k)'), true);
  assert.equal(isPureCompactionIndicatorText('[Context compacted]'), true);
  assert.equal(isPureCompactionIndicatorText('Compacted conversation summary:'), true);
  assert.equal(isPureCompactionIndicatorText('Context compacted, here is your answer.'), false);

  assert.equal(filterCompactionIndicatorSnippet('> *Context compacted (18400 → 3100 tokens)*'), '');
  assert.equal(
    stripCompactionIndicatorLines('> *Context compacted (18400 → 3100 tokens)*\nFinal deployment succeeded.'),
    'Final deployment succeeded.',
  );
  assert.equal(
    buildGroupMessageReplyPreview({
      text: '> *Context compacted (18400 → 3100 tokens)*\nShip checklist verified.',
    }),
    'Ship checklist verified.',
  );
  assert.equal(
    buildGroupMessageReplyPreview({
      text: '> *Context compacted (18400 → 3100 tokens)*',
    }),
    '',
  );
});

test('[V08] tool-registry strips NUL bytes from tool search results and createHttpSessionPool isolates >=20s timeouts into 60s cooldown with background recovery', async () => {
  const specWithNul = defineBuiltinTool({
    name: 'wsl_helper',
    domain: 'workspace',
    description: 'Reads WSL\u0000UTF16 stream',
    schema: z.object({}),
    annotations: { readOnlyHint: true },
    approvalTier: 'L0_auto',
    exposure: 'deferred',
  });
  const searchOut = executeToolSearch([specWithNul], { query: 'wsl_helper' });
  assert.equal(JSON.stringify(searchOut).includes('\\u0000'), false);
  assert.deepEqual(sanitizeToolExecutionOutput({ nested: ['a\u0000b', { k: 'c\u0000d' }] }), {
    nested: ['ab', { k: 'cd' }],
  });

  // Unresponsive HTTP MCP server cooldown + background recovery probe test
  let fakeNow = 1_000_000;
  let serverHealthy = false;
  let discoverCalls = 0;
  let resolveBackgroundProbe: (() => void) | undefined;
  const backgroundProbeDone = new Promise<void>((resolve) => {
    resolveBackgroundProbe = resolve;
  });

  const pool = createHttpSessionPool<{ serverId: string; fingerprint: string }, { name: string }>({
    httpIdleMs: 60_000,
    now: () => fakeNow,
    unresponsiveThresholdMs: 20_000,
    unresponsiveCooldownMs: 60_000,
    enableBackgroundRecoveryProbe: true,
    createConnection: () => new HttpMcpConnection('https://mcp.example.com/mcp', {}),
    discover: async () => {
      discoverCalls += 1;
      if (!serverHealthy) {
        // Simulate a 25-second connect/list timeout (>= 20s threshold)
        fakeNow += 25_000;
        throw new HostError('MCP_TIMEOUT', { method: 'initialize' });
      }
      queueMicrotask(() => resolveBackgroundProbe?.());
      return {
        protocol: '2025-03-26',
        hasToolsCapability: true,
        tools: [{ name: 'remote_ping' }],
      };
    },
    requireCurrent: () => {},
  });

  const target = { serverId: 'srv-unresponsive', fingerprint: 'v1' };
  try {
    // Turn 1 hits the 25s timeout and arms the 60s cooldown
    await assert.rejects(
      () => pool.acquire(target),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_TIMEOUT' && !err.details?.cooldownActive,
    );
    assert.equal(discoverCalls, 1);

    // Turn 2 (1s later) fails fast in 0ms with cooldownActive=true AND kicks off background recovery probe!
    fakeNow += 1_000;
    serverHealthy = true;
    const fastStart = Date.now();
    await assert.rejects(
      () => pool.acquire(target),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_TIMEOUT' && err.details?.cooldownActive === true,
    );
    assert.ok(Date.now() - fastStart < 100, 'cooldown turn must fail fast without blocking foreground turn');

    // Wait for background recovery probe to populate warm pool session
    await backgroundProbeDone;
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Turn 3 immediately reuses the background-recovered session even before 60s expires!
    const recovered = await pool.acquire(target);
    assert.equal(recovered.session.tools[0]?.name, 'remote_ping');
    pool.release(recovered.session);
  } finally {
    pool.closeAll();
  }
});

test('[V11] deterministic static prefix ordering produces byte-identical Block 0 and discovery tool schemas across shuffled dir/skill/MCP orders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-v11-prefix-'));
  const storeA = openWorkspace(join(dir, 'a'));
  const storeB = openWorkspace(join(dir, 'b'));

  try {
    assert.deepEqual(sortDeterministicStrings(['/ws/zeta', '/ws/alpha', '/ws/beta', '/ws/alpha']), [
      '/ws/alpha',
      '/ws/beta',
      '/ws/zeta',
    ]);

    const shuffledOrder1 = sortDeterministicPromptPrefixCollections({
      workspaceDirs: ['/mnt/z', '/mnt/a', '/mnt/m'],
      authorizedReadDirs: ['/read/c', '/read/a'],
      authorizedWriteDirs: ['/write/y', '/write/b'],
      skills: [
        { id: 'skill-z', name: 'Zeta' },
        { id: 'skill-a', name: 'Alpha' },
      ],
      deferredMcpServers: [
        { id: 'mcp-linear', name: 'Linear' },
        { id: 'mcp-github', name: 'GitHub' },
      ],
    });
    const shuffledOrder2 = sortDeterministicPromptPrefixCollections({
      workspaceDirs: ['/mnt/m', '/mnt/z', '/mnt/a'],
      authorizedReadDirs: ['/read/a', '/read/c'],
      authorizedWriteDirs: ['/write/b', '/write/y'],
      skills: [
        { id: 'skill-a', name: 'Alpha' },
        { id: 'skill-z', name: 'Zeta' },
      ],
      deferredMcpServers: [
        { id: 'mcp-github', name: 'GitHub' },
        { id: 'mcp-linear', name: 'Linear' },
      ],
    });
    assert.deepEqual(shuffledOrder1, shuffledOrder2);

    const makeRun = (): Run =>
      ({
        id: 'run-prefix',
        version: 1,
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        request: {
          executor: { kind: 'bot', id: 'bot-1' },
          trigger: 'bot_message',
          target: { kind: 'bot', id: 'bot-1' },
          input: {},
        },
      }) as unknown as Run;

    storeA.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Coder', role: 'Engineer', permissionPolicy: 'workspace_auto' });
    storeB.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Coder', role: 'Engineer', permissionPolicy: 'workspace_auto' });

    // Insert skills and MCP servers in opposite orders across storeA and storeB
    const skillsList = [
      { id: 'skill-1', name: 'Alpha', description: 'A', enabled: true, status: 'ready' },
      { id: 'skill-2', name: 'Beta', description: 'B', enabled: true, status: 'ready' },
      { id: 'skill-3', name: 'Gamma', description: 'G', enabled: true, status: 'ready' },
    ];
    for (const s of skillsList) storeA.put(STORE_TABLES.skills, s);
    for (const s of [...skillsList].reverse()) storeB.put(STORE_TABLES.skills, s);

    const mcpList = [
      {
        id: 'srv-1',
        name: 'GitHub',
        enabled: true,
        status: 'ready',
        progressiveDiscovery: 'always',
        tools: [{ name: 'pr' }],
      },
      {
        id: 'srv-2',
        name: 'Linear',
        enabled: true,
        status: 'ready',
        progressiveDiscovery: 'always',
        tools: [{ name: 'issue' }],
      },
    ];
    for (const m of mcpList) storeA.put(STORE_TABLES.mcp_servers, m);
    for (const m of [...mcpList].reverse()) storeB.put(STORE_TABLES.mcp_servers, m);

    const capA = evaluateRunCapabilities({
      store: storeA,
      run: makeRun(),
      runDirectoryPaths: ['/dir/z', '/dir/a', '/dir/m'],
      runReadFilePaths: ['/file/2.ts', '/file/1.ts'],
    });
    const capB = evaluateRunCapabilities({
      store: storeB,
      run: makeRun(),
      runDirectoryPaths: ['/dir/a', '/dir/m', '/dir/z'],
      runReadFilePaths: ['/file/1.ts', '/file/2.ts'],
    });
    assert.equal(capA.fingerprint, capB.fingerprint);

    const sysA = assembleDeterministicBotSystemContext({
      botName: 'Coder',
      botRole: 'Engineer',
      trigger: 'bot_message',
      planMode: false,
      snapshot: capA,
      authorizedReadDirs: ['/dir/z', '/dir/a', '/dir/m'],
      authorizedWriteDirs: ['/w/2', '/w/1'],
      runtimeEnvLines: [],
      memoryAllowed: true,
      searchableMemoryCount: 0,
    });
    const sysB = assembleDeterministicBotSystemContext({
      botName: 'Coder',
      botRole: 'Engineer',
      trigger: 'bot_message',
      planMode: false,
      snapshot: capB,
      authorizedReadDirs: ['/dir/m', '/dir/z', '/dir/a'],
      authorizedWriteDirs: ['/w/1', '/w/2'],
      runtimeEnvLines: [],
      memoryAllowed: true,
      searchableMemoryCount: 0,
    });
    assert.equal(renderSystemSegments(sysA.segments), renderSystemSegments(sysB.segments));

    const ctxA = inspectSessionContext(storeA, {
      botId: 'bot-1',
      botName: 'Coder',
      botRole: 'Engineer',
      memories: [],
      messages: [],
      authorizedReadDirs: ['/dir/z', '/dir/a'],
    });
    const ctxB = inspectSessionContext(storeB, {
      botId: 'bot-1',
      botName: 'Coder',
      botRole: 'Engineer',
      memories: [],
      messages: [],
      authorizedReadDirs: ['/dir/a', '/dir/z'],
    });
    assert.deepEqual(ctxA.categories, ctxB.categories);

    // Deferred tool & MCP discovery Block 0 description stability under shuffled registration order
    const deferredTools = [
      defineBuiltinTool({
        name: 'mcp_linear_issue',
        domain: 'mcp',
        description: 'Linear issue',
        schema: z.object({}),
        annotations: { readOnlyHint: true },
        approvalTier: 'L0_auto',
        exposure: 'deferred',
      }),
      defineBuiltinTool({
        name: 'mcp_github_pr',
        domain: 'mcp',
        description: 'GitHub PR',
        schema: z.object({}),
        annotations: { readOnlyHint: true },
        approvalTier: 'L0_auto',
        exposure: 'deferred',
      }),
      defineBuiltinTool({
        name: 'docs_make_pdf',
        domain: 'docs',
        description: 'Make PDF',
        schema: z.object({}),
        annotations: {},
        approvalTier: 'L0_auto',
        exposure: 'deferred',
      }),
    ];
    assert.equal(formatDeferredCatalogIndex(deferredTools), formatDeferredCatalogIndex([...deferredTools].reverse()));
    assert.deepEqual(buildDiscoveryTools(deferredTools), buildDiscoveryTools([...deferredTools].reverse()));
  } finally {
    storeA.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[V11] Git automated env injects GIT_EDITOR=true, non-hanging pipe reader settles in <500ms with leaked grandchild stdout, and stdin EPIPE is absorbed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-v11-git-pipe-'));
  try {
    const env = buildAutomatedGitEnv();
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_EDITOR, 'true');

    // 1. Verify spawned child actually receives GIT_EDITOR=true and GIT_TERMINAL_PROMPT=0
    const envOut = (
      await runGitBufferAsync(dir, ['-c', 'printf "%s|%s" "$GIT_EDITOR" "$GIT_TERMINAL_PROMPT"'], {
        executable: '/bin/sh',
      })
    ).toString('utf8');
    assert.equal(envOut, 'true|0');

    // 2. Background grandchild holding inherited stdout open (`sleep 10 &`) must settle in <500ms!
    const startedAt = Date.now();
    const out = await runGitBufferAsync(dir, ['-c', 'printf "commit-ok\\n"; sleep 10 &'], {
      executable: '/bin/sh',
      timeoutMs: 15_000,
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(out.toString('utf8'), 'commit-ok\n');
    assert.ok(elapsedMs < 500, `expected <500ms completion when grandchild holds stdout open, got ${elapsedMs}ms`);

    // 3. Large stdin payload written to an immediately exiting process must never throw uncaught EPIPE!
    let uncaughtError: unknown;
    const onUncaught = (err: unknown) => {
      uncaughtError = err;
    };
    process.once('uncaughtException', onUncaught);
    try {
      const largePatch = Buffer.alloc(2 * 1024 * 1024, 0x61);
      const earlyExitOut = await runGitBufferAsync(dir, ['-c', 'printf "done"; exit 0'], {
        executable: '/bin/sh',
        stdin: largePatch,
      });
      assert.equal(earlyExitOut.toString('utf8'), 'done');
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(uncaughtError, undefined);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
