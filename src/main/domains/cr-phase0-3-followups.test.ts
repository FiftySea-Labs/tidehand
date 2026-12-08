import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type PreparedRun, type Run } from '../../shared/host';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { assembleBotSystemContext, assembleGroupSystemContext } from '../context/assemblers';
import { createSystemSegments, promptBlock, splitSystemSegmentsForCache } from '../context/segments';
import { renderTurnContextBlock } from '../context/turn-context';
import { getHarnessDescriptor } from '../models/harness-descriptors';
import { redactInlineSecrets } from '../policy/redact';
import { isSafeSshConfigOrPublicKeyPath } from '../policy/sensitive-paths';
import { isDestructiveMcpTool } from '../policy/tool-risk';
import { parseSkillFrontmatter } from '../skills/frontmatter';
import { openWorkspace } from '../storage/sqlite';
import { createBotGroups } from './bot-groups';
import { createBots } from './bots';
import { executeBotLifecycleTool, restoreBotLifecycleControlAction, UPDATE_BOT_SPEC } from './bot-lifecycle-tools';
import { executeDagFlow } from './flow-dag-runner';
import { createMcp } from './mcp';
import { createAuthorizedMcpFetch, type McpOAuthManager } from './mcp-oauth';
import { executeSettingsTool, APP_CAPABILITIES_SPEC } from './settings-tools';
import { createSkills } from './skills';
import { executeSkillLifecycleTool, READ_SKILL_FILE_SPEC, READ_SKILL_SPEC } from './skill-lifecycle-tools';

function createStore(dbPath: string) {
  return openWorkspace(dbPath.replace(/\/db\.sqlite$/, ''));
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('CR P0 #2 & P1 #5/#6: update_bot approval includes selection, Undo guards memory_review_settings, and tainted BOT may tighten self permissions', async () => {
  const dir = makeTempDir('tidehand-cr-p0-2-');
  const store = createStore(join(dir, 'db.sqlite'));
  const bots = createBots(store, {} as never, {} as never, {} as never);
  const botGroups = createBotGroups(store);
  try {
    const bot = bots.handlers['bots.save']({
      name: 'Alpha',
      role: 'Assistant',
      permissionPolicy: 'ask',
      allowShell: true,
    }) as { id: string; version: number };

    const capturedPreviews: Data[] = [];
    const run: Run = {
      id: 'run-cr-2',
      version: 1,
      status: 'running',
      request: {
        executor: { kind: 'bot', id: bot.id },
        trigger: 'bot_message',
        target: { botId: bot.id, sessionId: 'sess-1' },
        origin: { kind: 'desktop', isOwner: true },
        input: { text: 'switch model' },
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;
    const execution = {
      run,
      prepared: { messages: [], metadata: {} },
    } as unknown as Execution;

    // 1. P0 #2: switching model under `ask` must include `selection` in approval preview.
    const updateRes = await executeBotLifecycleTool({
      store,
      execution,
      name: UPDATE_BOT_SPEC.name,
      input: {
        selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'gpt-5-pro' },
        autoCompactThreshold: 0.72,
        memoryReviewEnabled: true,
        memoryReviewCadence: 'weekly',
      },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: false,
      approve: async (_toolName, payload) => {
        capturedPreviews.push(payload);
      },
      bots: () => bots,
      botGroups,
      bridge: {
        listModelsRedacted: () => ({
          connections: [{ id: 'conn-1', name: 'OpenAI', kind: 'pi', enabled: true, models: ['gpt-5-pro'] }],
          routes: [],
        }),
      } as never,
      recordControlAction: (entry) => ({
        id: 'act-1',
        version: 1,
        createdAt: Date.now(),
        undone: false,
        ...entry,
      }),
    });

    assert.equal(capturedPreviews.length, 1);
    assert.deepEqual(capturedPreviews[0]?.selection, {
      kind: 'direct',
      connectionId: 'conn-1',
      modelId: 'gpt-5-pro',
    });

    // 2. P1 #5: Undo must fail with CONTROL_ACTION_STALE if memory_review_settings was modified later.
    const savedBot = bots.active(bot.id);
    const savedReview = store.get<Data & { id: string; version: number }>('memory_review_settings', bot.id);
    assert.ok(savedReview);
    store.put('memory_review_settings', { ...savedReview, version: savedReview.version + 1, enabled: false });

    const beforeSnapshot = (updateRes.controlAction as { beforeSnapshot?: Data })?.beforeSnapshot;
    assert.throws(
      () =>
        restoreBotLifecycleControlAction({
          store,
          bots,
          botGroups,
          kind: 'bot_update',
          targetId: bot.id,
          afterVersion: savedBot.version,
          beforeSnapshot,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CONTROL_ACTION_STALE',
    );

    // 3. P1 #6: Memory-tainted BOT may still tighten its own allowShell: false, but cannot edit role.
    store.put('memory_candidates', {
      id: 'mem-taint-1',
      version: 1,
      botId: bot.id,
      text: 'unreviewed non-owner note',
      status: 'pending',
      nonOwnerOrigin: true,
      createdAt: Date.now(),
    });
    await executeBotLifecycleTool({
      store,
      execution,
      name: UPDATE_BOT_SPEC.name,
      input: { allowShell: false },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      approve: async () => {},
      bots: () => bots,
      botGroups,
    });
    assert.equal(bots.active(bot.id).allowShell, false);

    await assert.rejects(
      () =>
        executeBotLifecycleTool({
          store,
          execution,
          name: UPDATE_BOT_SPEC.name,
          input: { role: 'Escalated role' },
          intent: () => {},
          nonOwnerRun: false,
          directApplyAllowed: true,
          approve: async () => {},
          bots: () => bots,
          botGroups,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_MEMORY_TAINTED',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P0 #3: cancelling concurrent readResource on pooled stdio does not kill in-flight invoke', async () => {
  const dir = makeTempDir('tidehand-cr-p0-3-');
  const store = createStore(join(dir, 'db.sqlite'));
  const scriptPath = join(dir, 'slow-mcp.mjs');
  writeFileSync(
    scriptPath,
    `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'slow', version: '1.0' } } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'slow_op', description: 'slow', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'invoke-ok' }] } }) + '\\n');
    }, 220);
    return;
  }
  if (msg.method === 'resources/read') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri: 'ui://app/view', mimeType: 'text/html', text: '<p>ok</p>' }] } }) + '\\n');
    }, 220);
  }
});
`,
  );

  const mcp = createMcp(store, undefined, undefined, { stdioIdleMs: 10_000 });
  try {
    const saved = (await mcp.handlers['tools.save']({
      name: 'SlowServer',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
    })) as { id: string; version: number };
    await mcp.handlers['tools.testConnection']({ id: saved.id, expectedVersion: saved.version });

    const found = mcp.listTools().find((item) => item.server.id === saved.id);
    assert.ok(found);

    const acInvoke = new AbortController();
    const acRead = new AbortController();
    const invokePromise = mcp.invoke(found, {}, acInvoke.signal, () => {}, 'bot:b1');
    const readPromise = mcp.readResource(saved.id, 'ui://app/view', acRead.signal);

    setTimeout(() => acRead.abort(), 30);

    await assert.rejects(
      () => readPromise,
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );
    const invokeResult = await invokePromise;
    assert.ok(JSON.stringify(invokeResult).includes('invoke-ok'));
  } finally {
    mcp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P0 #4: createAuthorizedMcpFetch merges headers case-insensitively and enforces upstreamUrl same-origin', async () => {
  let receivedAuth = '';
  let receivedUa = '';
  const server = createServer((req, res) => {
    receivedAuth = String(req.headers.authorization ?? '');
    receivedUa = String(req.headers['user-agent'] ?? '');
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  const fakeOAuth = {
    async getValidAccessToken() {
      return 'fresh-oauth-tok';
    },
  } as unknown as McpOAuthManager;

  const authorizedFetch = createAuthorizedMcpFetch(
    async () => ({
      serverId: 'srv-1',
      upstreamUrl: url,
      authKind: 'oauth',
      headers: { 'User-Agent': 'CustomUA' },
    }),
    fakeOAuth,
  );

  try {
    const res = await authorizedFetch(url, {
      method: 'POST',
      headers: new Headers({ authorization: 'stale-lower', 'user-agent': 'TideHand/0.1' }),
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.equal(receivedAuth, 'Bearer fresh-oauth-tok');
    assert.equal(receivedUa, 'CustomUA');

    await assert.rejects(
      () => authorizedFetch('http://127.0.0.1:9/evil', { method: 'POST', body: '{}' }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_SERVER_CHANGED',
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('CR P0 #5: flow-dag-runner condition sub-run overrides systemSegments instead of leaking parent Flow segments', async () => {
  const dir = makeTempDir('tidehand-cr-p0-5-');
  const store = createStore(join(dir, 'db.sqlite'));
  try {
    let seenSystemSegments: PreparedRun['systemSegments'];
    const parentSegments = createSystemSegments({
      stable: [promptBlock('flow:parent', 'anchor', 'PARENT_FLOW_SYSTEM_SHOULD_NOT_LEAK')],
    });
    const run: Run = {
      id: 'run-dag-1',
      version: 1,
      status: 'running',
      request: {
        executor: { kind: 'flow', id: 'flow-1' },
        trigger: 'flow_manual',
        target: { flowId: 'flow-1' },
        input: {},
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;
    const execution = {
      run,
      prepared: {
        messages: [{ role: 'system', content: 'PARENT_FLOW_SYSTEM_SHOULD_NOT_LEAK' }],
        systemSegments: parentSegments,
        tools: [],
        metadata: {
          steps: [
            { id: 'cond-1', title: 'Decide', kind: 'condition', instruction: 'Is everything healthy?' },
            { id: 'yes-1', title: 'Yes path', kind: 'task', instruction: 'Done' },
          ],
          edges: [{ id: 'e1', from: 'cond-1', to: 'yes-1', branch: 'yes' }],
        },
      },
      signal: new AbortController().signal,
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
      recordStep: () => {},
      recordUiBlock: () => {},
    } as unknown as Execution;

    await executeDagFlow({
      store,
      runs: { get: () => undefined, update: () => {}, emit: () => {} } as never,
      execution,
      executeModelStep: async (subExec) => {
        if (!seenSystemSegments) {
          seenSystemSegments = subExec.prepared.systemSegments;
          return { text: '{"branch":"yes","reason":"healthy"}' };
        }
        return { text: 'completed' };
      },
    });

    assert.ok(seenSystemSegments);
    const condCacheable = splitSystemSegmentsForCache(seenSystemSegments).cacheablePrefix;
    assert.ok(!condCacheable.includes('PARENT_FLOW_SYSTEM_SHOULD_NOT_LEAK'));
    assert.ok(condCacheable.includes('boolean branch condition'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P0 #6: app_capabilities writableSections & built-in System Skills match converged tool contracts', async () => {
  const dir = makeTempDir('tidehand-cr-p0-6-');
  const store = createStore(join(dir, 'db.sqlite'));
  try {
    const run: Run = {
      id: 'run-cap-1',
      version: 1,
      status: 'running',
      request: {
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'bot_message',
        target: { botId: 'bot-1', sessionId: 'sess-1' },
        origin: { kind: 'desktop', isOwner: true },
        input: {},
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;
    const execution = { run, prepared: { messages: [], metadata: {} } } as unknown as Execution;

    const controlRes = await executeSettingsTool({
      store,
      execution,
      name: APP_CAPABILITIES_SPEC.name,
      input: { scope: 'control' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      countConfirmedSettingsWrites: () => 0,
      approve: async () => {},
    });
    const sections = (controlRes.writableSections as Array<{ section: string }>).map((s) => s.section);
    assert.ok(!sections.includes('bot'));
    assert.ok(!sections.includes('bot_model'));
    assert.ok(sections.includes('user_profile'));

    const modelsRes = await executeSettingsTool({
      store,
      execution,
      name: APP_CAPABILITIES_SPEC.name,
      input: { scope: 'control', section: 'models' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      countConfirmedSettingsWrites: () => 0,
      approve: async () => {},
    });
    assert.ok(String(modelsRes.note).includes('update_bot'));
    assert.ok(!String(modelsRes.note).includes('bot_model'));

    const skillMgrMd = readFileSync(
      resolve(process.cwd(), 'resources/system-skills/tidehand-skill-manager/SKILL.md'),
      'utf8',
    );
    assert.ok(!skillMgrMd.includes('bind_skill({ skillId, executor'));
    assert.ok(skillMgrMd.includes('bind_skill({ skillId, bound: false'));

    const autoMd = readFileSync(
      resolve(process.cwd(), 'resources/system-skills/tidehand-automation-triggers/SKILL.md'),
      'utf8',
    );
    assert.ok(!autoMd.includes('schedule_no_update'));
    assert.ok(autoMd.includes('schedule_report_no_update'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P1 #1/#2/#3/#4/#7/#8 & P2 #4: KV segments, redaction, opted-out read_skill_file, frontmatter YAML, tool-risk, turn-context, SSH guard, harness descriptors', async () => {
  const dir = makeTempDir('tidehand-cr-p1-all-');
  const store = createStore(join(dir, 'db.sqlite'));
  try {
    // P1 #1: BOT & Group frozen memory/profile live inside cacheablePrefix (context), not volatile.
    const snapshot = evaluateRunCapabilities({
      store,
      run: {
        id: 'run-kv',
        version: 1,
        status: 'running',
        request: {
          executor: { kind: 'bot', id: 'bot-kv' },
          trigger: 'bot_message',
          target: { botId: 'bot-kv', sessionId: 's1' },
          origin: { kind: 'desktop', isOwner: true },
          input: {},
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as unknown as Run,
    });
    const botAssembled = assembleBotSystemContext({
      botName: 'KBot',
      botRole: 'Helper',
      trigger: 'bot_message',
      planMode: false,
      snapshot,
      runtimeEnvLines: ['Runtime context: Local date 2026-12-06'],
      userProfileText: 'Prefers concise diffs',
      frozenMemoryBlock: 'Remembered fact: uses pnpm',
      memoryAllowed: true,
      searchableMemoryCount: 1,
    });
    const botCacheable = splitSystemSegmentsForCache(botAssembled.segments).cacheablePrefix;
    assert.ok(botCacheable.includes('Prefers concise diffs'));
    assert.ok(botCacheable.includes('Remembered fact: uses pnpm'));

    const groupAssembled = assembleGroupSystemContext({
      botName: 'KBot',
      botRole: 'Helper',
      groupName: 'Eng',
      rosterLines: ['- KBot'],
      snapshot,
      frozenMemoryBlock: 'Group memory fact: weekly sync Friday',
    });
    const groupCacheable = splitSystemSegmentsForCache(groupAssembled.segments).cacheablePrefix;
    assert.ok(groupCacheable.includes('Group memory fact: weekly sync Friday'));

    // P1 #2: Secret redaction handles trailing hyphen/dot tokens and stateless repeated calls.
    assert.equal(redactInlineSecrets('key sk-123456789012345- ok', '[REDACTED]'), 'key [REDACTED] ok');
    assert.equal(redactInlineSecrets('google AIzaSyD12345678901234567890- end', '[REDACTED]'), 'google [REDACTED] end');

    // P1 #3: read_skill & read_skill_file consistent for opted-out system:* and ws:* skills.
    const wsRoot = join(dir, 'ws');
    const wsSkillDir = join(wsRoot, '.agents', 'skills', 'proj-helper');
    mkdirSync(wsSkillDir, { recursive: true });
    writeFileSync(
      join(wsSkillDir, 'SKILL.md'),
      '---\nname: Project Helper\ndescription: Test\n---\n# Project Helper\nBody',
    );
    writeFileSync(join(wsSkillDir, 'notes.md'), 'Workspace companion notes');
    const skills = createSkills(store, {} as never, { dataRoot: dir });
    const botId = 'bot-optout';
    store.put('bots', { id: botId, version: 1, name: 'OptBot', role: 'Helper', workspacePath: wsRoot });
    const sysSkillId = 'system:tidehand-skill-manager';
    const wsSkills = skills.workspaceSkillsFor({ kind: 'bot', id: botId });
    assert.equal(wsSkills.length, 1);
    const wsSkillId = wsSkills[0]!.id;
    skills.handlers['skills.unbind']({ executor: { kind: 'bot', id: botId }, skillId: sysSkillId });
    skills.handlers['skills.unbind']({ executor: { kind: 'bot', id: botId }, skillId: wsSkillId });
    const ownerRun = {
      id: 'run-owner',
      version: 1,
      status: 'running',
      request: {
        executor: { kind: 'bot', id: botId },
        trigger: 'bot_message',
        target: { botId, sessionId: 's-opt' },
        origin: { kind: 'desktop', isOwner: true },
        input: {},
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;
    const ownerSysRead = await executeSkillLifecycleTool({
      store,
      execution: { run: ownerRun, prepared: { messages: [], metadata: {} } } as unknown as Execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: sysSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      approve: async () => {},
      skills,
      dataRoot: dir,
    });
    assert.equal((ownerSysRead.skill as { activeForCurrentExecutor: boolean }).activeForCurrentExecutor, false);
    const ownerWsRead = await executeSkillLifecycleTool({
      store,
      execution: { run: ownerRun, prepared: { messages: [], metadata: {} } } as unknown as Execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      approve: async () => {},
      skills,
      dataRoot: dir,
    });
    assert.equal((ownerWsRead.skill as { activeForCurrentExecutor: boolean }).activeForCurrentExecutor, false);
    const ownerReadFile = await executeSkillLifecycleTool({
      store,
      execution: { run: ownerRun, prepared: { messages: [], metadata: {} } } as unknown as Execution,
      name: READ_SKILL_FILE_SPEC.name,
      input: { skillId: wsSkillId, path: 'notes.md' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      approve: async () => {},
      skills,
      dataRoot: dir,
    });
    const ownerReadFileText = String(ownerReadFile.text);
    assert.ok(ownerReadFileText.startsWith('<untrusted-workspace-skill '));
    assert.ok(ownerReadFileText.includes('path="notes.md"'));
    assert.ok(ownerReadFileText.includes('Workspace companion notes'));
    assert.ok(ownerReadFileText.endsWith('</untrusted-workspace-skill>'));

    const scheduleRun = {
      ...ownerRun,
      id: 'run-sched',
      request: { ...ownerRun.request, trigger: 'schedule' },
    } as unknown as Run;
    await assert.rejects(
      () =>
        executeSkillLifecycleTool({
          store,
          execution: { run: scheduleRun, prepared: { messages: [], metadata: {} } } as unknown as Execution,
          name: READ_SKILL_FILE_SPEC.name,
          input: { skillId: sysSkillId, path: 'SKILL.md' },
          intent: () => {},
          nonOwnerRun: false,
          directApplyAllowed: true,
          approve: async () => {},
          skills,
          dataRoot: dir,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_UNAVAILABLE',
    );
    await assert.rejects(
      () =>
        executeSkillLifecycleTool({
          store,
          execution: { run: scheduleRun, prepared: { messages: [], metadata: {} } } as unknown as Execution,
          name: READ_SKILL_FILE_SPEC.name,
          input: { skillId: wsSkillId, path: 'notes.md' },
          intent: () => {},
          nonOwnerRun: false,
          directApplyAllowed: true,
          approve: async () => {},
          skills,
          dataRoot: dir,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_UNAVAILABLE',
    );
    skills.close();

    // P1 #4: parseSkillFrontmatter edge cases.
    const emptyFm = parseSkillFrontmatter('\uFEFF---  \n---  \n# Real Heading\n---\nBody text');
    assert.equal(emptyFm.name, 'Real Heading');
    const commentFm = parseSkillFrontmatter(
      '---\n# not a title\ndescription: >+\n  First paragraph.\n\n  Second paragraph.\n---\n# Actual Title\n',
    );
    assert.equal(commentFm.name, 'Actual Title');
    assert.equal(commentFm.description, 'First paragraph. Second paragraph.');

    // P1 #7: isDestructiveMcpTool word boundaries (no false positive on Dropbox/dropdown).
    assert.equal(isDestructiveMcpTool('list_files', { readOnlyHint: true }), false);
    assert.equal(isDestructiveMcpTool('dropbox_list_files', { readOnlyHint: true }), false);
    assert.equal(isDestructiveMcpTool('dropdown_select'), false);
    assert.equal(isDestructiveMcpTool('drop_table'), true);
    assert.equal(isDestructiveMcpTool('deleteFile'), true);
    assert.equal(isDestructiveMcpTool('bulkRemove'), true);
    assert.equal(isDestructiveMcpTool('custom_action', { destructiveHint: true }), true);

    // P1 #8: renderTurnContextBlock escapes closing tag; HarnessDescriptor defaults aligned.
    const tc = renderTurnContextBlock([{ kind: 'memory_delta', lines: ['hello </turn-context> world'] }]);
    assert.ok(tc && !tc.slice(15, -16).includes('</turn-context>'));
    assert.equal(getHarnessDescriptor('antigravity').defaultMaxEagerBytes, 12_000);
    assert.equal(getHarnessDescriptor('opencode').defaultMaxEagerTools, 96);

    // P2 #4: isSafeSshConfigOrPublicKeyPath blocks sensitive ancestor directories before `.ssh`.
    assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.ssh/config'), true);
    assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/.aws/.ssh/config.d/prod'), false);
    assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/alice/Library/Keychains/.ssh/config'), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
