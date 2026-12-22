import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PreparedRun, Run, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities, type CapabilityEvaluationContext } from '../capabilities/registry';
import { openWorkspace } from '../storage/sqlite';
import { createBots } from './bots';
import { createFlows, type Flows } from './flows';
import { createGroupChats } from './group-chats';
import { createMcp, type McpServerRecord } from './mcp';
import { clearWorkspaceSkillCache } from './skill-files';
import { createSkills } from './skills';
import { SYSTEM_SKILL_MANIFEST } from './system-skills';
import { assembleRunTools } from './tools/register-tools';
import { createSecurityStampValidator } from './tools/security-stamps';
import { isComputerUseOptedOut, isMcpServerOptedOut, listRunGrants } from './tools/grant-handlers';
import type { PreparedToolIndex } from './tools/types';

function makeBotRun(botId: string, id = 'run-test-1'): Run {
  return {
    id,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: `req-${id}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId: 'sess-1' },
      input: { text: 'hello' },
      origin: { kind: 'desktop' },
    },
  };
}

function makeFakeFlows(): Flows {
  return {
    get: () => undefined,
  } as unknown as Flows;
}

function baseCapabilityCtx(overrides?: Partial<CapabilityEvaluationContext>): CapabilityEvaluationContext {
  return {
    executorKind: 'bot',
    executorId: 'bot-1',
    trigger: 'bot_message',
    permissionPolicy: 'workspace_auto',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: true,
    hasWorkspaceRead: true,
    hasWorkspaceWrite: true,
    hasRunOutputDir: false,
    allowShell: true,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: true,
    browserProfileAvailable: true,
    computerUse: {
      enabled: false,
      installed: false,
      running: false,
      optedOutForExecutor: false,
      platform: 'darwin',
    },
    engineeringCapabilities: { ssh: false, android: false },
    platform: 'darwin',
    ...overrides,
  };
}

function makePrepared(baseFingerprint = 'base-fp-1', metadata: Record<string, unknown> = {}): PreparedRun {
  return {
    sessionMode: 'resume_owned',
    contextFingerprint: baseFingerprint,
    messages: [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'hi' },
    ],
    metadata,
  };
}

test('Catalog-only skill body edits preserve contextFingerprint while metadata and required-inline edits invalidate it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-fp-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'workspace');
  const catalogSkillDir = join(dir, 'catalog-skill');
  const requiredSkillDir = join(dir, 'required-skill');
  const wsSkillDir = join(wsDir, '.agents', 'skills', 'repo-guide');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(catalogSkillDir, { recursive: true });
  mkdirSync(requiredSkillDir, { recursive: true });
  mkdirSync(wsSkillDir, { recursive: true });

  const catalogManifest = join(catalogSkillDir, 'SKILL.md');
  const requiredManifest = join(requiredSkillDir, 'SKILL.md');
  const wsManifest = join(wsSkillDir, 'SKILL.md');

  writeFileSync(
    catalogManifest,
    '---\nname: Release Checklist\ndescription: Standard release verification steps.\n---\n\n# Release Checklist\n\nBody v1.\n',
    'utf8',
  );
  writeFileSync(
    requiredManifest,
    '---\nname: Pinned Rubric\ndescription: Always-inlined evaluation rubric.\n---\n\n# Pinned Rubric\n\nInline body v1.\n',
    'utf8',
  );
  writeFileSync(
    wsManifest,
    '---\nname: Repo Guide\ndescription: Repository conventions.\n---\n\n# Repo Guide\n\nWorkspace body v1.\n',
    'utf8',
  );

  const store = openWorkspace(dataDir);
  const skills = createSkills(store, makeFakeFlows(), {
    dataRoot: dataDir,
    watchEnabled: false,
    platform: 'darwin',
  });

  try {
    store.put('bots', {
      id: 'bot-fp',
      version: 1,
      name: 'FP Bot',
      role: 'Assistant',
      workspacePath: wsDir,
      updatedAt: Date.now(),
    });

    skills.handlers['skills.add']!({ path: catalogManifest });
    const requiredAdded = skills.handlers['skills.add']!({ path: requiredManifest }) as { id: string };
    skills.handlers['skills.bind']!({
      skillId: requiredAdded.id,
      executor: { kind: 'bot', id: 'bot-fp' },
      required: true,
    });

    clearWorkspaceSkillCache();
    const prep1 = makePrepared('base-fp-stable');
    skills.decorate(makeBotRun('bot-fp', 'run-1'), prep1);

    // 1. Edit ONLY the body of both catalog-only skills (global + workspace); keep name & description identical.
    writeFileSync(
      catalogManifest,
      '---\nname: Release Checklist\ndescription: Standard release verification steps.\n---\n\n# Release Checklist\n\nBody v2 with completely different instructions loaded only on read_skill.\n',
      'utf8',
    );
    writeFileSync(
      wsManifest,
      '---\nname: Repo Guide\ndescription: Repository conventions.\n---\n\n# Repo Guide\n\nWorkspace body v2 edited in repo.\n',
      'utf8',
    );

    clearWorkspaceSkillCache();
    const prep2 = makePrepared('base-fp-stable');
    skills.decorate(makeBotRun('bot-fp', 'run-2'), prep2);

    assert.equal(
      prep2.messages[0]!.content,
      prep1.messages[0]!.content,
      'Catalog prompt text must stay byte-identical',
    );
    assert.equal(
      prep2.contextFingerprint,
      prep1.contextFingerprint,
      'Editing only the body of catalog-only skills must not invalidate contextFingerprint',
    );

    // 2. Editing prompt-rendered metadata (description) of a catalog-only skill MUST invalidate contextFingerprint.
    writeFileSync(
      catalogManifest,
      '---\nname: Release Checklist\ndescription: Updated release verification steps with staging check.\n---\n\n# Release Checklist\n\nBody v2.\n',
      'utf8',
    );
    clearWorkspaceSkillCache();
    const prep3 = makePrepared('base-fp-stable');
    skills.decorate(makeBotRun('bot-fp', 'run-3'), prep3);
    assert.notEqual(
      prep3.contextFingerprint,
      prep2.contextFingerprint,
      'Editing catalog-rendered description must invalidate contextFingerprint',
    );

    // 3. Editing the body of a required (inlined) skill MUST invalidate contextFingerprint.
    writeFileSync(
      requiredManifest,
      '---\nname: Pinned Rubric\ndescription: Always-inlined evaluation rubric.\n---\n\n# Pinned Rubric\n\nInline body v2 changed!\n',
      'utf8',
    );
    clearWorkspaceSkillCache();
    const prep4 = makePrepared('base-fp-stable');
    skills.decorate(makeBotRun('bot-fp', 'run-4'), prep4);
    assert.notEqual(
      prep4.contextFingerprint,
      prep3.contextFingerprint,
      'Editing the body of an inlined required skill must invalidate contextFingerprint',
    );
  } finally {
    skills.close();
    store.close();
    clearWorkspaceSkillCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Deferred MCP internal schema/version churn preserves contextFingerprint while preserving runtime mcpServerStamps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-deferred-mcp-fp-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const mcp = createMcp(store);

  try {
    store.put('bots', {
      id: 'bot-mcp',
      version: 1,
      name: 'MCP Bot',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
      updatedAt: Date.now(),
    });

    const deferredServer: McpServerRecord = {
      id: 'srv-deferred',
      version: 1,
      name: 'Linear',
      transport: 'http',
      command: '',
      commandFingerprint: '',
      args: [],
      cwd: '',
      env: {},
      secretNames: [],
      url: 'https://mcp.linear.example/sse',
      environmentIdentity: 'env-deferred-v1',
      enabled: true,
      status: 'ready',
      progressiveDiscovery: 'always',
      tools: [
        {
          name: 'search_issues',
          qualifiedName: 'mcp_linear_search_issues',
          description: 'Search issues v1',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          schemaDigest: 'schema-digest-v1',
        },
      ],
      updatedAt: Date.now(),
    };

    const eagerServer: McpServerRecord = {
      id: 'srv-eager',
      version: 1,
      name: 'Notes',
      transport: 'http',
      command: '',
      commandFingerprint: '',
      args: [],
      cwd: '',
      env: {},
      secretNames: [],
      url: 'https://mcp.notes.example/sse',
      environmentIdentity: 'env-eager-v1',
      enabled: true,
      status: 'ready',
      progressiveDiscovery: 'never',
      tools: [
        {
          name: 'get_note',
          qualifiedName: 'mcp_notes_get_note',
          description: 'Get note v1',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          schemaDigest: 'eager-digest-v1',
        },
      ],
      updatedAt: Date.now(),
    };

    store.put('mcp_servers', deferredServer);
    store.put('mcp_servers', eagerServer);

    const preparedIndices = new WeakMap<PreparedRun, PreparedToolIndex>();
    const validator = createSecurityStampValidator({
      store: store as Store,
      mcp,
      resolveRunPolicy: () => undefined,
    });

    const runAssemble = (runId: string): PreparedRun => {
      const run = makeBotRun('bot-mcp', runId);
      const prepared = makePrepared('base-fp-mcp');
      assembleRunTools(
        {
          store,
          mcp,
          preparedIndices,
          resolveRunPolicy: () => undefined,
          grants: (targetRun) => listRunGrants(store, targetRun),
          isMcpServerOptedOut: (executor, serverId) => isMcpServerOptedOut(store, executor, serverId),
          isComputerUseOptedOut: (executor) => isComputerUseOptedOut(store, executor),
          buildAuthorizationMetadata: validator.buildAuthorizationMetadata,
          mcpServerSecurityStamp: validator.mcpServerSecurityStamp,
        },
        run,
        prepared,
      );
      return prepared;
    };

    const prep1 = runAssemble('run-mcp-1');
    const stamps1 = prep1.metadata?.mcpServerStamps as Record<string, string>;
    assert.ok(stamps1['srv-deferred'], 'Deferred MCP server must still have a runtime security stamp');
    assert.ok(stamps1['srv-eager'], 'Eager MCP server must have a runtime security stamp');
    assert.equal(
      prep1.tools?.some((t) => t.name === 'mcp_linear_search_issues'),
      false,
      'Deferred MCP tool must stay hidden behind tool_search/tool_call',
    );
    assert.equal(
      prep1.tools?.some((t) => t.name === 'mcp_notes_get_note'),
      true,
      'Eager MCP tool must be in prepared.tools',
    );

    // 1. Mutate internal schema/version/environmentIdentity of the DEFERRED MCP server only.
    store.put('mcp_servers', {
      ...deferredServer,
      version: 2,
      environmentIdentity: 'env-deferred-v2',
      tools: [
        {
          ...deferredServer.tools[0]!,
          description: 'Search issues v2 with extra filters',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              status: { type: 'string' },
            },
          },
          schemaDigest: 'schema-digest-v2',
        },
      ],
      updatedAt: Date.now(),
    });

    const prep2 = runAssemble('run-mcp-2');
    const stamps2 = prep2.metadata?.mcpServerStamps as Record<string, string>;
    assert.notEqual(
      stamps2['srv-deferred'],
      stamps1['srv-deferred'],
      'Deferred MCP server runtime security stamp must still reflect version/environment changes',
    );
    assert.equal(
      JSON.stringify(prep2.tools),
      JSON.stringify(prep1.tools),
      'Advertised eager tools must remain byte-identical',
    );
    assert.equal(
      prep2.contextFingerprint,
      prep1.contextFingerprint,
      'Internal digest/version churn on a deferred MCP server must not invalidate contextFingerprint',
    );

    // 2. Mutate the EAGER MCP server -> MUST invalidate contextFingerprint.
    store.put('mcp_servers', {
      ...eagerServer,
      version: 2,
      environmentIdentity: 'env-eager-v2',
      tools: [
        {
          ...eagerServer.tools[0]!,
          description: 'Get note v2',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              includeMeta: { type: 'boolean' },
            },
          },
          schemaDigest: 'eager-digest-v2',
        },
      ],
      updatedAt: Date.now(),
    });

    const prep3 = runAssemble('run-mcp-3');
    assert.notEqual(
      prep3.contextFingerprint,
      prep2.contextFingerprint,
      'Eager MCP server tool/version changes must still invalidate contextFingerprint',
    );
  } finally {
    void mcp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('activeSystemSkillsFor and skills.decorate filter system skills by CapabilitySnapshot readiness', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sysskill-cap-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const skills = createSkills(store, makeFakeFlows(), {
    dataRoot: dataDir,
    watchEnabled: false,
    platform: 'darwin',
  });

  try {
    store.put('bots', {
      id: 'bot-cap',
      version: 1,
      name: 'Cap Bot',
      role: 'Assistant',
      updatedAt: Date.now(),
    });
    const executor = { kind: 'bot' as const, id: 'bot-cap' };

    // 1. Default macOS CapabilitySnapshot: computer_use is disabled_globally (ready === false).
    const disabledCuaSnap = evaluateCapabilities(baseCapabilityCtx());
    assert.equal(disabledCuaSnap.byId.computer_use.ready, false);
    assert.equal(disabledCuaSnap.byId.computer_use.status, 'disabled_globally');

    const activeWhenDisabled = skills.activeSystemSkillsFor(executor, disabledCuaSnap);
    assert.equal(
      activeWhenDisabled.some((s) => s.id === 'system:tidehand-computer-use'),
      false,
      'activeSystemSkillsFor must exclude system:tidehand-computer-use when computer_use is disabled_globally',
    );
    assert.equal(
      activeWhenDisabled.some((s) => s.id === 'system:tidehand-browser-automation'),
      true,
      'activeSystemSkillsFor must keep system:tidehand-browser-automation when browser is ready',
    );

    // skills.decorate with capabilitySnapshot in metadata must omit computer-use from prompt catalog.
    const prepDisabled = makePrepared('base-fp-cap', { capabilitySnapshot: disabledCuaSnap });
    skills.decorate(makeBotRun('bot-cap', 'run-cap-1'), prepDisabled);
    const promptDisabled = String(prepDisabled.messages[0]!.content);
    assert.equal(
      promptDisabled.includes('system:tidehand-computer-use'),
      false,
      'Prompt catalog must omit system:tidehand-computer-use when computer_use is disabled_globally',
    );
    assert.equal(
      promptDisabled.includes('system:tidehand-browser-automation'),
      true,
      'Prompt catalog must include ready system skills',
    );

    // Fallback when capabilitySnapshot is omitted but metadata.computerUseEnabled === false and global setting is off.
    const prepFallbackOff = makePrepared('base-fp-cap', { computerUseEnabled: false });
    skills.decorate(makeBotRun('bot-cap', 'run-cap-fallback'), prepFallbackOff);
    assert.equal(
      String(prepFallbackOff.messages[0]!.content).includes('system:tidehand-computer-use'),
      false,
      'Prompt catalog must omit system:tidehand-computer-use when computerUseEnabled is false and disabled globally',
    );

    // 2. When browser is also disabled_globally, browser automation skill is excluded too.
    const disabledBrowserSnap = evaluateCapabilities(
      baseCapabilityCtx({ browserEnabled: false, browserProfileAvailable: false }),
    );
    const activeNoBrowser = skills.activeSystemSkillsFor(executor, disabledBrowserSnap);
    assert.equal(
      activeNoBrowser.some((s) => s.id === 'system:tidehand-browser-automation'),
      false,
      'activeSystemSkillsFor must exclude system:tidehand-browser-automation when browser is disabled_globally',
    );

    // 3. When computer_use is enabled by user but missing macOS OS permissions, keep setup/troubleshooting guidance.
    const missingPermSnap = evaluateCapabilities(
      baseCapabilityCtx({
        computerUse: {
          enabled: true,
          installed: true,
          running: true,
          optedOutForExecutor: false,
          platform: 'darwin',
          permissions: { screenRecording: 'denied', accessibility: 'granted' },
        },
      }),
    );
    assert.equal(missingPermSnap.byId.computer_use.status, 'missing_os_permission');
    const activeMissingPerm = skills.activeSystemSkillsFor(executor, missingPermSnap);
    assert.equal(
      activeMissingPerm.some((s) => s.id === 'system:tidehand-computer-use'),
      true,
      'activeSystemSkillsFor should keep system:tidehand-computer-use when enabled and missing OS permission so setup guidance works',
    );

    // 4. When computer_use is opted_out_for_executor, exclude it.
    const optedOutCuaSnap = evaluateCapabilities(
      baseCapabilityCtx({
        computerUse: {
          enabled: true,
          installed: true,
          running: true,
          optedOutForExecutor: true,
          platform: 'darwin',
          permissions: { screenRecording: 'granted', accessibility: 'granted' },
        },
      }),
    );
    assert.equal(optedOutCuaSnap.byId.computer_use.status, 'opted_out_for_executor');
    const activeOptedOut = skills.activeSystemSkillsFor(executor, optedOutCuaSnap);
    assert.equal(
      activeOptedOut.some((s) => s.id === 'system:tidehand-computer-use'),
      false,
      'activeSystemSkillsFor must exclude system:tidehand-computer-use when opted_out_for_executor',
    );

    // 5. When computer_use is ready, include it in both activeSystemSkillsFor and skills.decorate.
    const readyCuaSnap = evaluateCapabilities(
      baseCapabilityCtx({
        computerUse: {
          enabled: true,
          installed: true,
          running: true,
          optedOutForExecutor: false,
          platform: 'darwin',
          permissions: { screenRecording: 'granted', accessibility: 'granted' },
        },
      }),
    );
    const prepReady = makePrepared('base-fp-cap', { capabilitySnapshot: readyCuaSnap });
    skills.decorate(makeBotRun('bot-cap', 'run-cap-ready'), prepReady);
    assert.equal(
      String(prepReady.messages[0]!.content).includes('system:tidehand-computer-use'),
      true,
      'Prompt catalog must include system:tidehand-computer-use when computer_use is ready',
    );

    // 6. Settings UI listing (`skills.listSystem`) remains unaffected and still lists all macOS system skills.
    const listedSystem = skills.handlers['skills.listSystem']!({}) as Array<{ id: string }>;
    assert.equal(listedSystem.length, SYSTEM_SKILL_MANIFEST.length);
    assert.equal(
      listedSystem.some((s) => s.id === 'system:tidehand-computer-use'),
      true,
    );
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Production prepare -> skills.decorate attaches capabilitySnapshot and filters browser + planMode computer-use across BOTs, Flows, and Group Chats', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-e2e-cap-filter-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const fakeRuns: Runs = {
    start: () => {
      throw new Error('not used');
    },
    get: () => undefined,
    events: () => [],
    wait: async () => {
      throw new Error('not used');
    },
    cancel: () => {
      throw new Error('not used');
    },
  };
  const probes = {
    dataRoot: dataDir,
    browser: { isEnabled: () => false },
    computer: {
      isEnabled: () => true,
      isReady: () => true,
      handlers: {
        'computer.settings': () => ({
          platform: 'darwin',
          driver: { installed: true, status: 'running' },
          permissions: { screenRecording: 'granted', accessibility: 'granted' },
        }),
      },
    },
  };
  const emptyMemory = () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 });
  const bots = createBots(store, fakeRuns, emptyMemory, () => {}, undefined, {
    dataRoot: dataDir,
    getCapabilityProbes: () => probes,
  });
  const flows = createFlows(store, fakeRuns, undefined, undefined, undefined, dataDir, undefined, {
    getCapabilityProbes: () => probes,
  });
  const groupChats = createGroupChats(store, fakeRuns, emptyMemory, undefined, {
    getCapabilityProbes: () => probes,
  });
  const skills = createSkills(store, flows, {
    dataRoot: dataDir,
    watchEnabled: false,
    platform: 'darwin',
  });

  try {
    // Enable computer-use globally so fallback logic alone would wrongly keep system:tidehand-computer-use under planMode.
    store.put(STORE_TABLES.computer_use_settings, { id: 'computer-use', enabled: true });

    const bot = bots.handlers['bots.save']!({
      name: 'Planner Bot',
      role: 'Helps inspect code',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const session = bots.handlers['conversations.create']!({ botId: bot.id, title: 'Plan Chat' }) as {
      id: string;
      version: number;
    };
    const storedSession = store.get<Record<string, unknown> & { id: string }>(STORE_TABLES.bot_sessions, session.id)!;
    store.put(STORE_TABLES.bot_sessions, { ...storedSession, planMode: true });

    const botRun: Run = {
      id: 'run-e2e-bot-cap',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      request: {
        requestId: 'req-e2e-bot-cap',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'Plan a refactor' },
        origin: { kind: 'desktop' },
      },
    };
    const botPrepared = await bots.prepare(botRun);
    const botCapSnap = botPrepared.metadata?.capabilitySnapshot as
      | { planMode?: boolean; byId?: Record<string, { status?: string; ready?: boolean }> }
      | undefined;
    assert.ok(botCapSnap, 'bots.prepare must attach capabilitySnapshot on PreparedRun');
    assert.equal(botCapSnap?.planMode, true);
    assert.equal(botCapSnap?.byId?.shell?.status, 'blocked_by_plan_mode');
    assert.equal(botCapSnap?.byId?.browser?.status, 'disabled_globally');
    skills.decorate(botRun, botPrepared);
    const botSystemPrompt = String(botPrepared.messages[0]!.content);
    assert.equal(
      botSystemPrompt.includes('system:tidehand-browser-automation'),
      false,
      'bots.prepare -> skills.decorate must filter system:tidehand-browser-automation when browser is disabled',
    );

    // Read-only proactive heartbeat BOT run: even with global computer-use enabled & running (no opt-out),
    // capabilitySnapshot marks computer_use as blocked_by_origin and browser as disabled_globally, so
    // skills.decorate must filter BOTH system:tidehand-browser-automation and system:tidehand-computer-use.
    const readOnlyProactiveRun: Run = {
      id: 'run-e2e-bot-ro-cap',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      request: {
        requestId: 'req-e2e-bot-ro-cap',
        trigger: 'proactive',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { instruction: 'Check quietly' },
        origin: { kind: 'heartbeat', readOnlyOnly: true },
      },
    };
    const roPrepared = await bots.prepare(readOnlyProactiveRun);
    assert.ok(roPrepared.metadata?.capabilitySnapshot, 'proactive bots.prepare must attach capabilitySnapshot');
    skills.decorate(readOnlyProactiveRun, roPrepared);
    const roSystemPrompt = String(roPrepared.messages[0]!.content);
    assert.equal(
      roSystemPrompt.includes('system:tidehand-browser-automation'),
      false,
      'bots.prepare -> skills.decorate must filter system:tidehand-browser-automation when browser is disabled',
    );
    assert.equal(
      roSystemPrompt.includes('system:tidehand-computer-use'),
      false,
      'bots.prepare -> skills.decorate must filter system:tidehand-computer-use when computer_use is blocked_by_origin even when global computer-use is enabled',
    );

    // Flow prepare -> skills.decorate (browser disabled + Flow lacks explicit CUA grant despite global CUA enabled)
    const flow = flows.handlers['flows.save']!({
      name: 'Audit Flow',
      goal: 'Inspect files',
      output: 'Markdown summary',
      steps: [{ id: 's1', title: 'Check', kind: 'instruction', instruction: 'Summarize status' }],
    }) as { id: string };
    const flowRun: Run = {
      id: 'run-e2e-flow-cap',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      request: {
        requestId: 'req-e2e-flow-cap',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: {},
        origin: { kind: 'desktop' },
      },
    };
    const flowPrepared = flows.prepare(flowRun);
    assert.ok(flowPrepared.metadata?.capabilitySnapshot, 'flows.prepare must attach capabilitySnapshot on PreparedRun');
    skills.decorate(flowRun, flowPrepared);
    const flowSystemPrompt = String(flowPrepared.messages[0]!.content);
    assert.equal(
      flowSystemPrompt.includes('system:tidehand-browser-automation'),
      false,
      'flows.prepare -> skills.decorate must filter system:tidehand-browser-automation when browser is disabled',
    );
    assert.equal(
      flowSystemPrompt.includes('system:tidehand-computer-use'),
      false,
      'flows.prepare -> skills.decorate must filter system:tidehand-computer-use when Flow lacks explicit CUA grant even when global computer-use is enabled',
    );

    // Group Chat prepare -> skills.decorate
    const group = groupChats.handlers['groupChats.save']!({
      name: 'Design Room',
      memberBotIds: [bot.id],
      leadBotId: bot.id,
    }) as { id: string };
    const groupSession = groupChats.handlers['groupChats.sessions.create']!({
      groupChatId: group.id,
      title: 'Thread 1',
    }) as { id: string };
    const groupRun: Run = {
      id: 'run-e2e-group-cap',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      request: {
        requestId: 'req-e2e-group-cap',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: group.id, groupSessionId: groupSession.id },
        input: { text: 'Hello team' },
        origin: { kind: 'desktop' },
      },
    };
    const groupPrepared = await groupChats.prepare(groupRun);
    assert.ok(
      groupPrepared.metadata?.capabilitySnapshot,
      'groupChats.prepare must attach capabilitySnapshot on PreparedRun',
    );
    skills.decorate(groupRun, groupPrepared);
    assert.equal(
      String(groupPrepared.messages[0]!.content).includes('system:tidehand-browser-automation'),
      false,
      'groupChats.prepare -> skills.decorate must filter system:tidehand-browser-automation when browser is disabled',
    );
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
