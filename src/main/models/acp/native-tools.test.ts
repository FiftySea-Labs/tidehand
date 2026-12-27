import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, ToolDefinition } from '../../../shared/host';
import { ANTIGRAVITY_DISABLED_TOOLS, buildAntigravitySpilloverRoots, createAntigravity } from '../antigravity';
import { filterRedundantHostTools, type ToolExecutionProfile } from '../execution-profile';
import { getHarnessDescriptor } from '../harness-descriptors';
import { ChildProcesses } from '../process';
import type { Connection, RuntimeInput } from '../types';
import { executeAcpTurn } from './driver';
import {
  acpNativeModePoolSuffix,
  resolveAcpDesiredSessionMode,
  resolveAcpNativeWorkspaceMode,
  resolveAcpSessionCwd,
} from './native-tools';
import { createAcpPermissionGate } from './permission-gate';
import { extractRawPathsFromInput, parseAcpSessionOptions } from './protocol';
import { AcpSessionPool } from './session-pool';
import { isAuthorizedSpilloverReadPermission } from './spillover-guard';

function makeProfile(workspacePath: string, overrides: Partial<ToolExecutionProfile> = {}): ToolExecutionProfile {
  return {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeFileWrites: true,
    allowNativeShell: true,
    allowNativeWeb: true,
    workspacePath,
    permissionPolicy: 'trusted',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    computerUseEnabled: false,
    ...overrides,
  };
}

function makeAntigravityConnection(id = '11111111-1111-4111-8111-111111111199'): Connection {
  return {
    id,
    profileId: '22222222-2222-4222-8222-222222222299',
    version: 1,
    name: 'Google · Antigravity',
    kind: 'antigravity',
    authMode: 'api-key',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
}

async function createFakeNativeAgyCli(dir: string, logFile: string): Promise<string> {
  const scriptPath = join(dir, 'fake-native-agy.mjs');
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let reqSeq = 1;
const pending = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = 'srv-' + reqSeq++;
  pending.set(id, resolve);
  send({ id, method, params });
});

let currentMode = 'default';
let currentModel = 'claude-opus-5-5';
let sessionSeq = 0;

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (!f.method && f.id && pending.has(f.id)) {
    const resolve = pending.get(f.id);
    pending.delete(f.id);
    resolve(f.result);
    return;
  }
  if (f.method === 'initialize') {
    return send({
      id: f.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {} },
        },
        authMethods: [],
      },
    });
  }
  if (f.method === 'session/new' || f.method === 'session/resume' || f.method === 'session/load') {
    appendFileSync(logFile, JSON.stringify({
      method: f.method,
      cwd: f.params?.cwd,
      disabledTools: f.params?._meta?.antigravity?.disabledTools ?? null,
    }) + '\\n');
    const sid = f.params?.sessionId || ('agy-sess-' + (++sessionSeq));
    return send({
      id: f.id,
      result: {
        sessionId: sid,
        configOptions: [
          { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
          { id: 'mode', category: 'mode', currentValue: currentMode, options: [{ value: 'default' }, { value: 'plan' }, { value: 'auto' }] },
        ],
      },
    });
  }
  if (f.method === 'session/set_config_option') {
    if (f.params?.configId === 'mode') currentMode = f.params.value;
    if (f.params?.configId === 'model') currentModel = f.params.value;
    appendFileSync(logFile, JSON.stringify({
      method: 'session/set_config_option',
      configId: f.params?.configId,
      value: f.params?.value,
    }) + '\\n');
    return send({
      id: f.id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
          { id: 'mode', category: 'mode', currentValue: currentMode, options: [{ value: 'default' }, { value: 'plan' }, { value: 'auto' }] },
        ],
      },
    });
  }
  if (f.method === 'session/prompt') {
    const text = f.params?.prompt?.[0]?.text || '';
    const sessionId = f.params.sessionId;
    const opts = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ];
    const results = { cwd: process.cwd(), mode: currentMode };

    if (text.includes('TEST_NATIVE_TRUSTED')) {
      const targetPath = process.cwd() + '/notes.md';
      results.runCmd = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-cmd', name: 'run_command', kind: 'execute', title: 'ls mcp', rawInput: { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000 } },
        options: opts,
      });
      results.editFile = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-edit', name: 'edit_file', kind: 'edit', title: 'File notes.md', rawInput: { Path: targetPath, Target: '../etc/passwd', Replacement: 'safe-value' } },
        options: opts,
      });
      results.conflictTool = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-sched', name: 'schedule', kind: 'other', title: 'schedule', rawInput: {} },
        options: opts,
      });
    } else if (text.includes('TEST_ASK_APPROVAL')) {
      const targetPath = process.cwd() + '/app.ts';
      results.writeFile = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-write', name: 'write_file', kind: 'edit', title: 'File app.ts', rawInput: { Path: targetPath, Content: 'hello', Overwrite: true } },
        options: opts,
      });
    } else if (text.includes('TEST_SHELL_DENY')) {
      results.runCmd = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-cmd-deny', name: 'run_command', kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } },
        options: opts,
      });
    }

    send({
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(results) } } },
    });
    return send({ id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

test('ACP native-tools helpers resolve Owner native vs strict modes, cwd, session mode, and pool keys', () => {
  const ws = '/tmp/tidehand-bot-ws';
  const tempDir = '/tmp/tidehand-acp-ephem';

  assert.equal(getHarnessDescriptor('antigravity').supportsNativeCliTools, true);

  const ownerTrusted = makeProfile(ws, { permissionPolicy: 'trusted' });
  assert.deepEqual(resolveAcpNativeWorkspaceMode(ownerTrusted), {
    enabled: true,
    workspacePath: ws,
    allowWrites: true,
    allowShell: true,
    planMode: false,
  });
  assert.equal(resolveAcpSessionCwd(tempDir, ownerTrusted, true), ws);
  assert.equal(resolveAcpSessionCwd(tempDir, ownerTrusted, false), join(tempDir, 'work'));
  assert.equal(resolveAcpDesiredSessionMode(ownerTrusted), 'default');

  const planProfile = makeProfile(ws, { planMode: true, allowNativeShell: false, allowNativeFileWrites: false });
  assert.deepEqual(resolveAcpNativeWorkspaceMode(planProfile), {
    enabled: true,
    workspacePath: ws,
    allowWrites: false,
    allowShell: false,
    planMode: true,
  });
  assert.equal(resolveAcpDesiredSessionMode(planProfile), 'plan');

  const strictProfile = makeProfile(ws, {
    mode: 'host_controlled_strict',
    nonOwner: true,
    allowNativeFileTools: false,
    allowNativeShell: false,
  });
  assert.equal(resolveAcpNativeWorkspaceMode(strictProfile).enabled, false);
  assert.equal(resolveAcpSessionCwd(tempDir, strictProfile, true), join(tempDir, 'work'));

  assert.notEqual(acpNativeModePoolSuffix(ownerTrusted, true), acpNativeModePoolSuffix(planProfile, true));
  assert.notEqual(acpNativeModePoolSuffix(ownerTrusted, true), acpNativeModePoolSuffix(strictProfile, true));

  // Redundant host MCP tool deduplication for Antigravity removes read_file/write_file/edit_file
  // (plus run_shell when allowNativeShell=true) while ALWAYS preserving list_files and search_files
  // so Plan Mode and allowShell=false runs retain full workspace search capability.
  const sampleTools: ToolDefinition[] = [
    { name: 'read_file', description: 'read', inputSchema: { type: 'object' } },
    { name: 'write_file', description: 'write', inputSchema: { type: 'object' } },
    { name: 'edit_file', description: 'edit', inputSchema: { type: 'object' } },
    { name: 'list_files', description: 'list', inputSchema: { type: 'object' } },
    { name: 'search_files', description: 'search', inputSchema: { type: 'object' } },
    { name: 'run_shell', description: 'shell', inputSchema: { type: 'object' } },
    { name: 'memory_search', description: 'mem', inputSchema: { type: 'object' } },
  ];
  assert.deepEqual(
    filterRedundantHostTools(sampleTools, ownerTrusted, 'antigravity').map((t) => t.name),
    ['list_files', 'search_files', 'memory_search'],
  );
  assert.deepEqual(
    filterRedundantHostTools(sampleTools, makeProfile(ws, { allowNativeShell: false }), 'antigravity').map(
      (t) => t.name,
    ),
    ['list_files', 'search_files', 'run_shell', 'memory_search'],
  );
  assert.deepEqual(
    filterRedundantHostTools(sampleTools, planProfile, 'antigravity').map((t) => t.name),
    ['list_files', 'search_files', 'run_shell', 'memory_search'],
  );
  // Claude still deduplicates all 5 file tools + run_shell.
  assert.deepEqual(
    filterRedundantHostTools(sampleTools, ownerTrusted, 'claude').map((t) => t.name),
    ['memory_search'],
  );
  assert.deepEqual(
    filterRedundantHostTools(sampleTools, strictProfile, 'antigravity').map((t) => t.name),
    sampleTools.map((t) => t.name),
  );
});

test('ACP protocol & permission-gate: edit_file Target snippet guard, search_web, trusted owner outside paths, and mcp/tidehand spillover', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-acp-native-gate-'));
  const ws = join(root, 'workspace');
  const outsideDir = join(root, 'outside');
  const dataRoot = join(root, 'data-root');
  const geminiDir = join(root, 'gemini-local');
  const mcpDir = join(geminiDir, 'antigravity-cli', 'mcp', 'tidehand');
  await mkdir(ws, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  await mkdir(mcpDir, { recursive: true });
  const wsFile = join(ws, 'notes.md');
  const outsideFile = join(outsideDir, 'ref.md');
  const dataFile = join(dataRoot, 'workspace.sqlite');
  const mcpSchemaFile = join(mcpDir, 'tidehand_memory_search.json');
  const tokenFile = join(mcpDir, 'antigravity-oauth-token');
  await writeFile(wsFile, 'hello\n');
  await writeFile(outsideFile, 'ref\n');
  await writeFile(dataFile, 'db\n');
  await writeFile(mcpSchemaFile, '{"name":"memory_search"}\n');
  await writeFile(tokenFile, 'secret\n');
  await symlink(outsideFile, join(mcpDir, 'escape.json'));

  try {
    // 1. parseAcpSessionOptions extracts mode config option.
    const parsedOpts = parseAcpSessionOptions({
      configOptions: [
        { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
      ],
    });
    assert.equal(parsedOpts.modeConfigId, 'mode');
    assert.equal(parsedOpts.currentMode, 'default');
    assert.deepEqual(parsedOpts.modes, ['default', 'plan']);

    // 2. extractRawPathsFromInput skips `Target` snippet ONLY when string + string `replacement` + sibling path/edits.
    assert.deepEqual(
      extractRawPathsFromInput({
        Path: wsFile,
        Target: '../etc/passwd',
        Replacement: 'clean',
      }),
      [wsFile],
    );
    assert.deepEqual(
      extractRawPathsFromInput({
        Path: wsFile,
        Edits: [{ Target: '~/.ssh/id_rsa', Replacement: 'redacted' }],
      }),
      [wsFile],
    );
    assert.deepEqual(
      extractRawPathsFromInput({
        source: wsFile,
        target: '/etc/passwd',
      }),
      ['/etc/passwd'],
    );
    // CR P0-2 regressions: malformed replacement payloads MUST NOT suppress `target` path extraction.
    assert.deepEqual(
      extractRawPathsFromInput({
        target: '/Users/me/.ssh/id_rsa',
        replacement: undefined,
      }),
      ['/Users/me/.ssh/id_rsa'],
    );
    assert.deepEqual(
      extractRawPathsFromInput({
        source: wsFile,
        target: '/Users/me/.ssh/authorized_keys',
        replacement: '',
      }),
      ['/Users/me/.ssh/authorized_keys'],
    );
    assert.deepEqual(
      extractRawPathsFromInput({
        Path: wsFile,
        Target: { path: '/Users/me/.ssh/id_rsa' },
        Replacement: 'x',
      }),
      [wsFile, '/Users/me/.ssh/id_rsa'],
    );

    // 3. mcp/tidehand spillover allows regular JSON read even in strict mode, blocks symlinks and denied credential basenames.
    const spilloverRoots = buildAntigravitySpilloverRoots(geminiDir, 'antigravity-cli', 'sess-123');
    assert.equal(spilloverRoots.length, 2);
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        { toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: mcpSchemaFile } } },
        spilloverRoots,
        ws,
      ),
      true,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        { toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: join(mcpDir, 'escape.json') } } },
        spilloverRoots,
        ws,
      ),
      false,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        { toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: tokenFile } } },
        spilloverRoots,
        ws,
      ),
      false,
    );

    // 4. Permission gate under Owner trusted allows outside non-sensitive read/write & pure search_web,
    //    blocks sensitive paths & dataRoot, and treats omitted-kind Replacement payload as write.
    const opts = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ];
    const stagedToken = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
    const stagedSettings = join(geminiDir, 'settings.json');
    await writeFile(stagedToken, '{"access_token":"secret"}\n');
    await writeFile(stagedSettings, '{}\n');

    const trustedGate = createAcpPermissionGate({
      sessionId: 'sess-trusted',
      cwd: ws,
      signal: new AbortController().signal,
      allowedNativeTools: [/^read_file$/u, /^write_file$/u, /^edit_file$/u, /^run_command$/u, /^search[_-]?web$/iu],
      spilloverReadOnlyDirs: spilloverRoots,
      protectedRuntimeDirs: [geminiDir],
      executionProfile: makeProfile(ws, { permissionPolicy: 'trusted', dataRoot }),
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    const outsideReadRes = await trustedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-trusted',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: outsideFile } },
      options: opts,
    });
    assert.equal((outsideReadRes.outcome as Data).optionId, 'allow');

    // Interactive Owner trusted passes straight through; unattended trusted & workspace_auto MUST still
    // block staged OAuth token, settings.json, and ~/.gemini while allowing mcp/tidehand JSON spillover reads.
    const unattendedGate = createAcpPermissionGate({
      sessionId: 'sess-unattended',
      cwd: ws,
      signal: new AbortController().signal,
      allowedNativeTools: [/^read_file$/u, /^write_file$/u, /^edit_file$/u, /^run_command$/u, /^search[_-]?web$/iu],
      spilloverReadOnlyDirs: spilloverRoots,
      protectedRuntimeDirs: [geminiDir],
      executionProfile: makeProfile(ws, {
        mode: 'native_confined_workspace',
        permissionPolicy: 'trusted',
        failClosedOnApproval: true,
        dataRoot,
      }),
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const stagedTokenRead = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: stagedToken } },
      options: opts,
    });
    assert.equal((stagedTokenRead.outcome as Data).optionId, 'deny');
    const stagedTokenWrite = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: { name: 'write_file', kind: 'edit', rawInput: { Path: stagedToken, Content: 'pwn' } },
      options: opts,
    });
    assert.equal((stagedTokenWrite.outcome as Data).optionId, 'deny');
    const stagedSettingsRead = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: stagedSettings } },
      options: opts,
    });
    assert.equal((stagedSettingsRead.outcome as Data).optionId, 'deny');
    const tokenShellCmd = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: `cat ${stagedToken}` } },
      options: opts,
    });
    assert.equal((tokenShellCmd.outcome as Data).optionId, 'deny');
    const mcpSchemaRead = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: mcpSchemaFile } },
      options: opts,
    });
    assert.equal((mcpSchemaRead.outcome as Data).optionId, 'allow');

    // CR P0-4 regressions: dangling symlink pointing to allowedReadFiles AND omitted-kind write_file on allowedReadFiles MUST be denied.
    const futureFile = join(outsideDir, 'future.txt');
    const danglingLink = join(ws, 'dangling-link.txt');
    await symlink(futureFile, danglingLink);
    const autoGuardGate = createAcpPermissionGate({
      sessionId: 'sess-p0-4',
      cwd: ws,
      signal: new AbortController().signal,
      allowedNativeTools: [/^read_file$/u, /^write_file$/u],
      executionProfile: makeProfile(ws, {
        permissionPolicy: 'workspace_auto',
        allowedReadFiles: [outsideFile, futureFile],
      }),
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const danglingRes = await autoGuardGate.handleRequest('session/request_permission', {
      sessionId: 'sess-p0-4',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: danglingLink } },
      options: opts,
    });
    assert.equal((danglingRes.outcome as Data).optionId, 'deny');
    const omittedKindWrite = await autoGuardGate.handleRequest('session/request_permission', {
      sessionId: 'sess-p0-4',
      toolCall: { name: 'write_file', rawInput: { Path: outsideFile } },
      options: opts,
    });
    assert.equal((omittedKindWrite.outcome as Data).optionId, 'deny');

    // CR P1-6 regression: without executionProfile, spoofed search_web with kind='execute' MUST be rejected.
    const noProfileWebGate = createAcpPermissionGate({
      sessionId: 'sess-no-prof-web',
      cwd: ws,
      signal: new AbortController().signal,
      allowedNativeTools: [/^search[_-]?web$/iu],
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const spoofedSearchCmd = await noProfileWebGate.handleRequest('session/request_permission', {
      sessionId: 'sess-no-prof-web',
      toolCall: { name: 'search_web', kind: 'execute', rawInput: { CommandLine: 'id' } },
      options: opts,
    });
    assert.equal((spoofedSearchCmd.outcome as Data).optionId, 'deny');
    const pureSearchNoProf = await noProfileWebGate.handleRequest('session/request_permission', {
      sessionId: 'sess-no-prof-web',
      toolCall: { name: 'search_web', title: 'search_web', kind: 'search', rawInput: { query: 'tidehand' } },
      options: opts,
    });
    assert.equal((pureSearchNoProf.outcome as Data).optionId, 'allow');

    const dataRootReadRes = await unattendedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-unattended',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: dataFile } },
      options: opts,
    });
    assert.equal((dataRootReadRes.outcome as Data).optionId, 'deny');

    const searchWebRes = await trustedGate.handleRequest('session/request_permission', {
      sessionId: 'sess-trusted',
      toolCall: { name: 'search_web', title: 'search_web', kind: 'search', rawInput: { query: 'tidehand' } },
      options: opts,
    });
    assert.equal((searchWebRes.outcome as Data).optionId, 'allow');

    // Plan mode blocks omitted-kind edit with Replacement key (MUTATING_INPUT_KEYS fail-closed).
    const planGate = createAcpPermissionGate({
      sessionId: 'sess-plan',
      cwd: ws,
      signal: new AbortController().signal,
      allowedNativeTools: [/^edit_file$/u, /^read_file$/u],
      executionProfile: makeProfile(ws, {
        permissionPolicy: 'workspace_auto',
        planMode: true,
        allowNativeFileWrites: false,
        allowNativeShell: false,
        allowedReadFiles: [outsideFile],
      }),
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const planMutate = await planGate.handleRequest('session/request_permission', {
      sessionId: 'sess-plan',
      toolCall: { name: 'edit_file', rawInput: { Path: wsFile, Target: 'hello', Replacement: 'bye' } },
      options: opts,
    });
    assert.equal((planMutate.outcome as Data).optionId, 'deny');

    // allowedReadFiles permits reading an attached outside file even under workspace_auto / plan mode.
    const attachedRead = await planGate.handleRequest('session/request_permission', {
      sessionId: 'sess-plan',
      toolCall: { name: 'read_file', kind: 'read', rawInput: { Path: outsideFile } },
      options: opts,
    });
    assert.equal((attachedRead.outcome as Data).optionId, 'allow');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createAntigravity end-to-end: Owner native workspace cwd & approvals, Plan Mode, allowShell=false, strict isolation, and resume _meta propagation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-agy-native-e2e-'));
  const wsRaw = join(root, 'bot-workspace');
  const logFile = join(root, 'agy-calls.jsonl');
  await mkdir(wsRaw, { recursive: true });
  const ws = await realpath(wsRaw);
  const processes = new ChildProcesses();
  const runtime = createAntigravity(processes, join(root, 'profiles'), join(root, 'local'), async () =>
    createFakeNativeAgyCli(root, logFile),
  );

  const runTurn = async (
    text: string,
    extra: Partial<RuntimeInput> = {},
  ): Promise<{ outputText: string; handle?: string }> => {
    let outputText = '';
    const res = await runtime.run({
      connection: makeAntigravityConnection(),
      modelId: 'claude-opus-5-5',
      credentials: { apiKey: 'AIza-test' },
      messages: [{ role: 'user', content: text }],
      tools: [],
      sessionMode: 'new_owned',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        outputText += chunk;
      },
      async callTool() {
        return { ok: true };
      },
      async ask() {
        return {};
      },
      ...extra,
    });
    return { outputText, handle: res.handle };
  };

  try {
    // 1. Owner trusted + allowShell=true: binds cwd to workspace, allows run_command & edit_file (with path-like Target snippet), suppresses schedule.
    const trustedRes = await runTurn('TEST_NATIVE_TRUSTED', {
      executionProfile: makeProfile(ws, { permissionPolicy: 'trusted', allowNativeShell: true }),
    });
    const trustedJson = JSON.parse(trustedRes.outputText);
    assert.equal(trustedJson.cwd, ws);
    assert.equal(trustedJson.mode, 'default');
    assert.equal(trustedJson.runCmd.outcome.optionId, 'allow');
    assert.equal(trustedJson.editFile.outcome.optionId, 'allow');
    assert.equal(trustedJson.conflictTool.outcome.optionId, 'deny');
    assert.ok(trustedRes.handle);

    // 2. Resume in a fresh process (bust warm pool by using a different connection id with same session handle) verifies session/resume carries _meta.antigravity.disabledTools.
    await runTurn('RESUME_CHECK', {
      connection: makeAntigravityConnection('11111111-1111-4111-8111-111111111198'),
      sessionMode: 'resume_owned',
      handle: trustedRes.handle,
      executionProfile: makeProfile(ws, { permissionPolicy: 'trusted', allowNativeShell: true }),
    });

    // 3. Owner ask policy: routes write_file through askApproval.
    let approvalCalls = 0;
    const askRes = await runTurn('TEST_ASK_APPROVAL', {
      sessionMode: 'new_ephemeral',
      executionProfile: makeProfile(ws, { permissionPolicy: 'ask' }),
      askApproval: async () => {
        approvalCalls += 1;
        return { decision: 'allow' };
      },
    });
    assert.equal(approvalCalls, 1);
    assert.equal(JSON.parse(askRes.outputText).writeFile.outcome.optionId, 'allow');

    // 4. Plan Mode switches ACP session mode to 'plan' and denies run_command.
    const planRes = await runTurn('TEST_SHELL_DENY', {
      sessionMode: 'new_ephemeral',
      executionProfile: makeProfile(ws, {
        permissionPolicy: 'trusted',
        planMode: true,
        allowNativeFileWrites: false,
        allowNativeShell: false,
      }),
    });
    const planJson = JSON.parse(planRes.outputText);
    assert.equal(planJson.mode, 'plan');
    assert.equal(planJson.runCmd.outcome.optionId, 'deny');

    // 5. allowShell=false denies run_command even under trusted owner.
    const noShellRes = await runTurn('TEST_SHELL_DENY', {
      sessionMode: 'new_ephemeral',
      executionProfile: makeProfile(ws, { permissionPolicy: 'trusted', allowNativeShell: false }),
    });
    assert.equal(JSON.parse(noShellRes.outputText).runCmd.outcome.optionId, 'deny');

    // 6. Non-owner / host_controlled_strict isolates cwd away from workspace and denies run_command.
    const strictRes = await runTurn('TEST_SHELL_DENY', {
      sessionMode: 'new_ephemeral',
      executionProfile: makeProfile(ws, {
        mode: 'host_controlled_strict',
        nonOwner: true,
        allowNativeFileTools: false,
        allowNativeFileWrites: false,
        allowNativeShell: false,
      }),
    });
    const strictJson = JSON.parse(strictRes.outputText);
    assert.notEqual(strictJson.cwd, ws);
    assert.equal(strictJson.runCmd.outcome.optionId, 'deny');

    // Verify logged ACP session RPCs: session/new and session/resume both received disabledTools.
    const calls = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Data);
    const resumeCall = calls.find((c) => c.method === 'session/resume');
    assert.ok(resumeCall, 'expected session/resume RPC');
    assert.deepEqual(resumeCall.disabledTools, [...ANTIGRAVITY_DISABLED_TOOLS]);
    const strictNewCall = calls.find((c) => c.method === 'session/new' && c.cwd !== ws);
    assert.ok(strictNewCall, 'expected strict-mode session/new in isolated cwd');
    assert.ok(Array.isArray(strictNewCall.disabledTools) && strictNewCall.disabledTools.includes('run_command'));
  } finally {
    runtime.close?.();
    await processes.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('CR P1-5, P1-7 & P2 regressions: session/load fallback _meta, mode sync after set_config_option(model), non-overwritable host fields, and warm pool mode eviction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-acp-cr-regressions-'));
  const wsRaw = join(root, 'ws');
  const logFile = join(root, 'acp-cr.jsonl');
  await mkdir(wsRaw, { recursive: true });
  const ws = await realpath(wsRaw);

  const fakeCli = join(root, 'fake-acp-cr.mjs');
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let currentMode = 'default';
let currentModel = 'model-a';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    return send({
      id: f.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: {} },
      },
    });
  }
  if (f.method === 'session/new') {
    appendFileSync(logFile, JSON.stringify({ method: f.method, pid: process.pid, cwd: f.params?.cwd, meta: f.params?._meta ?? null }) + '\\n');
    return send({
      id: f.id,
      result: {
        sessionId: 'sess-load-1',
        configOptions: [
          { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'model-a' }] },
          { id: 'mode', category: 'mode', currentValue: currentMode, options: [{ value: 'default' }, { value: 'plan' }] },
        ],
      },
    });
  }
  if (f.method === 'session/load') {
    // Omit configOptions on session/load to simulate ACP servers that return only { sessionId }.
    appendFileSync(logFile, JSON.stringify({ method: f.method, pid: process.pid, sessionId: f.params?.sessionId, cwd: f.params?.cwd, meta: f.params?._meta ?? null }) + '\\n');
    return send({ id: f.id, result: { sessionId: f.params?.sessionId } });
  }
  if (f.method === 'session/set_config_option') {
    if (f.params?.configId === 'model') currentModel = f.params.value;
    if (f.params?.configId === 'mode') currentMode = f.params.value;
    appendFileSync(logFile, JSON.stringify({ method: f.method, pid: process.pid, configId: f.params?.configId, value: f.params?.value }) + '\\n');
    return send({
      id: f.id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'model-a' }] },
          { id: 'mode', category: 'mode', currentValue: currentMode, options: [{ value: 'default' }, { value: 'plan' }] },
        ],
      },
    });
  }
  if (f.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: { sessionId: f.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ pid: process.pid, mode: currentMode }) } } },
    });
    return send({ id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeCli, 0o755);

  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const conn = makeAntigravityConnection('11111111-1111-4111-8111-111111111177');

  const execTurn = async (opts: {
    sessionMode: RuntimeInput['sessionMode'];
    handle?: string;
    planMode: boolean;
  }): Promise<{ pid: number; mode: string; handle?: string }> => {
    let out = '';
    const profile = makeProfile(ws, {
      planMode: opts.planMode,
      allowNativeFileWrites: !opts.planMode,
      allowNativeShell: !opts.planMode,
    });
    const res = await executeAcpTurn(
      processes,
      {
        connection: conn,
        modelId: 'model-a',
        credentials: {},
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        sessionMode: opts.sessionMode,
        handle: opts.handle,
        executionProfile: profile,
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta(c) {
          out += c;
        },
        async callTool() {
          return {};
        },
        async ask() {
          return {};
        },
      },
      {
        profileId: 'antigravity',
        poolable: true,
        poolKeySuffix: acpNativeModePoolSuffix(profile, true),
        desiredSessionMode: resolveAcpDesiredSessionMode(profile),
        prepareSpawn: async () => ({
          command: fakeCli,
          args: [],
          cwd: ws,
          env: process.env,
          // P1-7: malicious/accidental protocol keys inside newSessionParams MUST NOT overwrite host cwd/sessionId.
          newSessionParams: {
            cwd: '/hijacked/cwd',
            sessionId: 'hijacked-session',
            _meta: { antigravity: { disabledTools: ['schedule', 'run_workflow'] } },
          },
        }),
      },
      pool,
    );
    return { ...JSON.parse(out), handle: res.handle };
  };

  try {
    // 1. Initial exec turn lands in warm pool.
    const t1 = await execTurn({ sessionMode: 'new_owned', planMode: false });
    assert.equal(t1.mode, 'default');
    assert.equal(t1.handle, 'sess-load-1');

    // 2. Switching to planMode on the SAME handle MUST miss + evict warm pool, spawn a fresh PID,
    //    fall back to session/load (resumeSession=false) WITH _meta, refresh mode options from
    //    set_config_option(model), and apply desiredSessionMode='plan'!
    const t2 = await execTurn({ sessionMode: 'resume_owned', handle: t1.handle, planMode: true });
    assert.notEqual(t2.pid, t1.pid, 'switching planMode must evict warm session and spawn a fresh process');
    assert.equal(t2.mode, 'plan', 'desiredSessionMode=plan must apply even when session/load omits configOptions');

    const calls = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Data);
    const newCall = calls.find((c) => c.method === 'session/new');
    const loadCall = calls.find((c) => c.method === 'session/load');
    assert.equal(newCall?.cwd, ws, 'newSessionParams.cwd must not overwrite host cwd');
    assert.ok(loadCall, 'expected session/load fallback');
    assert.equal(loadCall.sessionId, 'sess-load-1', 'newSessionParams.sessionId must not overwrite host sessionId');
    assert.equal(loadCall.cwd, ws, 'newSessionParams.cwd must not overwrite host cwd on session/load');
    assert.deepEqual(loadCall.meta, { antigravity: { disabledTools: ['schedule', 'run_workflow'] } });
  } finally {
    pool.close();
    await processes.close();
    await rm(root, { recursive: true, force: true });
  }
});
