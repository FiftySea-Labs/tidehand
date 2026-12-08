import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type Data, HostError, type ToolDefinition } from '../../../shared/host';
import { createToolResultCache } from '../../domains/tool-result-cache';
import { buildAntigravitySpilloverRoots, createAntigravity } from '../antigravity';
import { ANTIGRAVITY_APP_DATA, ANTIGRAVITY_TOKEN_FILE } from '../antigravity-profile';
import type { ToolExecutionProfile } from '../execution-profile';
import { ChildProcesses, processEnv } from '../process';
import type { Connection } from '../types';
import { executeAcpTurn } from './driver';
import { createAcpToolBridge } from './http-mcp-bridge';
import { createAcpPermissionGate } from './permission-gate';
import { AcpSessionPool } from './session-pool';
import { isAuthorizedSpilloverReadPermission, type SpilloverReadOnlyRoot } from './spillover-guard';

const PERM_OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];

test('isAuthorizedSpilloverReadPermission allows strictly scoped session spillover files and blocks escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-spillover-guard-'));
  try {
    const cwd = join(root, 'work');
    const geminiDir = join(root, 'gemini-local');
    const appDir = join(geminiDir, 'antigravity-cli');
    const sid = 'sess-1111-aaaa';
    const otherSid = 'sess-2222-bbbb';
    const stepsDir = join(appDir, 'brain', sid, '.system_generated', 'steps');
    const step8Dir = join(stepsDir, '8');
    const logsDir = join(appDir, 'brain', sid, '.system_generated', 'logs');
    const otherStepsDir = join(appDir, 'brain', otherSid, '.system_generated', 'steps', '3');
    const outsideSecret = join(root, 'outside-secret.txt');

    await mkdir(cwd, { recursive: true });
    await mkdir(step8Dir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await mkdir(otherStepsDir, { recursive: true });

    const validOutput = join(step8Dir, 'output.txt');
    const dotDotPrefixedOutput = join(step8Dir, '..output.txt');
    const otherOutput = join(otherStepsDir, 'output.txt');
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    const tokenFile = join(appDir, ANTIGRAVITY_TOKEN_FILE);
    const tokenInSteps = join(step8Dir, ANTIGRAVITY_TOKEN_FILE);
    const acpTokenInSteps = join(step8Dir, 'acp_token.json');
    const dotenvInSteps = join(step8Dir, '.env');
    const escapingLink = join(step8Dir, 'escape.txt');

    await writeFile(validOutput, 'full tool output\n', 'utf8');
    await writeFile(dotDotPrefixedOutput, 'leading double-dot filename\n', 'utf8');
    await writeFile(otherOutput, 'other session output\n', 'utf8');
    await writeFile(transcriptFile, '{}\n', 'utf8');
    await writeFile(tokenFile, '{"token":"secret"}\n', 'utf8');
    await writeFile(tokenInSteps, '{"token":"secret"}\n', 'utf8');
    await writeFile(acpTokenInSteps, '{"refresh_token":"secret"}\n', 'utf8');
    await writeFile(dotenvInSteps, 'SECRET=1\n', 'utf8');
    await writeFile(outsideSecret, 'top secret\n', 'utf8');
    await symlink(outsideSecret, escapingLink);

    const spilloverRoots = buildAntigravitySpilloverRoots(geminiDir, 'antigravity-cli', sid);
    const relValid = `../gemini-local/antigravity-cli/brain/${sid}/.system_generated/steps/8/output.txt`;

    // 1. Valid forms: locations, rawInput.Path, args.Path, title-only fallback, standard ACP v1 omitted name, and `..` filename.
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            locations: [{ path: relValid }],
          },
        },
        spilloverRoots,
        cwd,
      ),
      true,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: relValid, StartLine: 1, EndLine: 200, ByteOffset: 0 },
          },
        },
        spilloverRoots,
        cwd,
      ),
      true,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'view_file',
            kind: 'read',
            args: { Path: validOutput },
          },
        },
        spilloverRoots,
        cwd,
      ),
      true,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            title: `File ${relValid}`,
          },
        },
        spilloverRoots,
        cwd,
      ),
      true,
    );
    // Standard ACP v1 allows omitting `toolCall.name` when `kind === 'read'` and `title` is read-like / `File <path>`.
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            kind: 'read',
            title: `File ${relValid}`,
            locations: [{ path: relValid }],
          },
        },
        spilloverRoots,
        cwd,
      ),
      true,
    );
    // Omitted `toolCall.name` with a non-read title must still be rejected.
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            kind: 'read',
            title: 'Delete output file',
            locations: [{ path: relValid }],
          },
        },
        spilloverRoots,
        cwd,
      ),
      false,
    );
    // Legitimate filename starting with `..` inside steps/ is allowed (not treated as parent traversal).
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: dotDotPrefixedOutput },
          },
        },
        spilloverRoots,
        cwd,
      ),
      true,
    );

    // 2. Rejects sibling session, credential tokens, transcript logs, directory, symlink escape, and sensitive basenames.
    const rejectedTargets = [
      otherOutput,
      transcriptFile,
      tokenFile,
      tokenInSteps,
      acpTokenInSteps,
      step8Dir,
      stepsDir,
      escapingLink,
      dotenvInSteps,
      join(step8Dir, 'does-not-exist.txt'),
    ];
    for (const badTarget of rejectedTargets) {
      assert.equal(
        isAuthorizedSpilloverReadPermission(
          {
            toolCall: {
              name: 'read_file',
              kind: 'read',
              rawInput: { Path: badTarget },
            },
          },
          spilloverRoots,
          cwd,
        ),
        false,
        `must reject ${badTarget}`,
      );
    }

    // 3. Rejects non-read kinds, non-read tool names, conflicting explicit names, and non-allowlisted rawInput/args.
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        { toolCall: { name: 'read_file', kind: 'edit', rawInput: { Path: relValid } } },
        spilloverRoots,
        cwd,
      ),
      false,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        { toolCall: { name: 'write_file', kind: 'read', rawInput: { Path: relValid } } },
        spilloverRoots,
        cwd,
      ),
      false,
    );
    // Conflicting explicit tool names: _meta.deepseekHarness.toolName cannot shadow a non-read toolCall.name or params.toolName.
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'write_file',
            kind: 'read',
            _meta: { deepseekHarness: { toolName: 'read_file' } },
            rawInput: { Path: relValid },
          },
        },
        spilloverRoots,
        cwd,
      ),
      false,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolName: 'run_shell',
          toolCall: {
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: relValid },
          },
        },
        spilloverRoots,
        cwd,
      ),
      false,
    );
    // Non-object rawInput / args and unknown keys (e.g., file, params.path, new_string) must fail closed even with valid title/locations.
    const invalidInputs: unknown[] = [
      '/etc/passwd',
      ['/etc/passwd'],
      null,
      42,
      { file: '/etc/passwd' },
      { params: { path: '/etc/passwd' } },
      { new_string: 'x', old_string: 'y', file: '/etc/passwd' },
      { Path: relValid, command: 'cat /etc/passwd' },
      { Path: relValid, edits: [] },
      { Path: relValid, ServerName: 'external' },
      { Path: '' },
    ];
    for (const badInput of invalidInputs) {
      assert.equal(
        isAuthorizedSpilloverReadPermission(
          {
            toolCall: {
              name: 'read_file',
              kind: 'read',
              title: `File ${relValid}`,
              locations: [{ path: relValid }],
              rawInput: badInput,
            },
          },
          spilloverRoots,
          cwd,
        ),
        false,
        `must reject rawInput=${JSON.stringify(badInput)}`,
      );
      assert.equal(
        isAuthorizedSpilloverReadPermission(
          {
            toolCall: {
              name: 'read_file',
              kind: 'read',
              title: `File ${relValid}`,
              locations: [{ path: relValid }],
              args: badInput,
            },
          },
          spilloverRoots,
          cwd,
        ),
        false,
        `must reject args=${JSON.stringify(badInput)}`,
      );
    }

    // 4. Rejects symlinked `steps` root or symlinked `.system_generated` parent (anchored baseDir check).
    const hijackSid = 'sess-hijack-3333';
    const hijackSysGen = join(appDir, 'brain', hijackSid, '.system_generated');
    await mkdir(hijackSysGen, { recursive: true });
    await symlink(appDir, join(hijackSysGen, 'steps'));
    const hijackRoots = buildAntigravitySpilloverRoots(geminiDir, 'antigravity-cli', hijackSid);
    await writeFile(join(appDir, 'plain.txt'), 'not a step output\n', 'utf8');
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: join(hijackSysGen, 'steps', ANTIGRAVITY_TOKEN_FILE) },
          },
        },
        hijackRoots,
        cwd,
      ),
      false,
    );
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: join(hijackSysGen, 'steps', 'plain.txt') },
          },
        },
        hijackRoots,
        cwd,
      ),
      false,
    );

    const hijackParentSid = 'sess-hijack-parent-4444';
    const hijackParentBrain = join(appDir, 'brain', hijackParentSid);
    const redirectedSysGen = join(root, 'redirected-sysgen');
    await mkdir(hijackParentBrain, { recursive: true });
    await mkdir(join(redirectedSysGen, 'steps', '1'), { recursive: true });
    await writeFile(join(redirectedSysGen, 'steps', '1', 'output.txt'), 'redirected\n', 'utf8');
    await symlink(redirectedSysGen, join(hijackParentBrain, '.system_generated'));
    const hijackParentRoots = buildAntigravitySpilloverRoots(geminiDir, 'antigravity-cli', hijackParentSid);
    assert.equal(
      isAuthorizedSpilloverReadPermission(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: join(hijackParentBrain, '.system_generated', 'steps', '1', 'output.txt') },
          },
        },
        hijackParentRoots,
        cwd,
      ),
      false,
    );

    // 5. buildAntigravitySpilloverRoots rejects `.`, `..`, traversal, whitespace, and non-safe session IDs.
    for (const badSessionId of [
      '',
      '   ',
      '.',
      '..',
      'a..b',
      '../other',
      'a/b',
      'a\\b',
      'sess with space',
      'bad\0id',
    ]) {
      assert.deepEqual(
        buildAntigravitySpilloverRoots(geminiDir, 'antigravity-cli', badSessionId),
        [],
        `must reject sessionId=${JSON.stringify(badSessionId)}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createAcpPermissionGate allows session spillover reads even in strict/plan modes and merges observed args', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-spillover-gate-'));
  try {
    const cwd = join(root, 'work');
    const geminiDir = join(root, 'gemini-local');
    const stepsDir = join(geminiDir, 'antigravity-cli', 'brain', 'sid-1', '.system_generated', 'steps');
    const stepFile = join(stepsDir, '8', 'output.txt');
    const hostFile = join(root, 'unrelated.txt');
    await mkdir(cwd, { recursive: true });
    await mkdir(join(stepsDir, '8'), { recursive: true });
    await writeFile(stepFile, 'spilled payload', 'utf8');
    await writeFile(hostFile, 'host payload', 'utf8');

    const strictProfile: ToolExecutionProfile = {
      mode: 'host_controlled_strict',
      nonOwner: true,
      allowNativeFileTools: false,
      allowNativeShell: false,
      allowNativeWeb: false,
      workspacePath: cwd,
      permissionPolicy: 'ask',
      planMode: true,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
    };

    const spilloverRoots: SpilloverReadOnlyRoot[] = buildAntigravitySpilloverRoots(
      geminiDir,
      'antigravity-cli',
      'sid-1',
    );
    const gate = createAcpPermissionGate({
      sessionId: 'sid-1',
      cwd,
      signal: new AbortController().signal,
      executionProfile: strictProfile,
      spilloverReadOnlyDirs: spilloverRoots,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    // Observe `args` on prior tool_call update and omit it on request_permission.
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-obs-1',
      name: 'read_file',
      kind: 'read',
      args: { Path: '../gemini-local/antigravity-cli/brain/sid-1/.system_generated/steps/8/output.txt' },
    });
    const allowed = await gate.handleRequest('session/request_permission', {
      sessionId: 'sid-1',
      toolCall: { toolCallId: 'call-obs-1', name: 'read_file', kind: 'read' },
      options: PERM_OPTIONS,
    });
    assert.deepEqual(allowed, { outcome: { outcome: 'selected', optionId: 'allow' } });

    // Unrelated outside file is still denied under strict mode.
    const denied = await gate.handleRequest('session/request_permission', {
      sessionId: 'sid-1',
      toolCall: {
        toolCallId: 'call-deny-1',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: hostFile },
      },
      options: PERM_OPTIONS,
    });
    assert.deepEqual(denied, { outcome: { outcome: 'selected', optionId: 'deny' } });
    assert.equal(gate.getRejectedPermissions()[0]?.toolName, 'read_file');
    assert.equal(gate.getRejectedPermissions()[0]?.reason, 'unauthorized_tool');
    gate.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('executeAcpTurn preserves spillover read grants across warm pool turns and includes rejected tool in protocolMessage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-spillover-turn-'));
  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const fakeScript = join(dir, 'fake-acp-spillover.mjs');

  const scriptSource = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let reqId = 10;
const pending = new Map();
const ask = (method, params) => new Promise((resolve) => {
  const id = ++reqId;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

const geminiDir = process.env.GEMINI_HOME;
const sessionId = 'acp-warm-session-1';
let stepNum = 0;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.id && !frame.method && pending.has(frame.id)) {
    const fn = pending.get(frame.id);
    pending.delete(frame.id);
    fn(frame.result);
    return;
  }
  const { id, method, params } = frame;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions: [{ id: 'model', category: 'model', currentValue: 'test-model', options: [{ value: 'test-model' }] }],
      },
    });
    return;
  }
  if (method === 'session/prompt') {
    const promptText = params?.prompt?.[0]?.text ?? '';
    stepNum += 1;
    if (promptText.includes('READ_OWN_SPILLOVER')) {
      const stepDir = join(geminiDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'steps', String(stepNum));
      mkdirSync(stepDir, { recursive: true });
      writeFileSync(join(stepDir, 'output.txt'), 'spilled-turn-' + stepNum, 'utf8');
      const rel = '../gemini-local/antigravity-cli/brain/' + sessionId + '/.system_generated/steps/' + stepNum + '/output.txt';
      const reply = await ask('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'call-spill-' + stepNum,
          name: 'read_file',
          kind: 'read',
          title: 'File ' + rel,
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const opt = reply?.outcome?.optionId;
      if (opt === 'allow') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'READ_OK_' + stepNum } } },
        });
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (promptText.includes('READ_TOKEN_FILE')) {
      const tokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
      mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true });
      writeFileSync(tokenPath, '{"token":"secret"}', 'utf8');
      await ask('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'call-token',
          name: 'read_file',
          kind: 'read',
          rawInput: { Path: '../gemini-local/antigravity-cli/antigravity-oauth-token' },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;

  try {
    await writeFile(fakeScript, scriptSource, 'utf8');
    await chmod(fakeScript, 0o755);

    const conn: Connection = {
      id: 'conn-spill',
      version: 1,
      kind: 'antigravity',
      name: 'Antigravity Test',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      createdAt: Date.now(),
    };

    const runTurn = (text: string, handle?: string) =>
      executeAcpTurn(
        processes,
        {
          connection: conn,
          modelId: 'test-model',
          credentials: {},
          messages: [{ role: 'user', content: text }],
          tools: [],
          sessionMode: handle ? 'resume_owned' : 'new_owned',
          handle,
          signal: new AbortController().signal,
          sent() {},
          accepted() {},
          delta() {},
          callTool: async () => ({}),
          ask: async () => ({}),
        },
        {
          profileId: 'antigravity',
          poolable: true,
          prepareSpawn: async (tempDir) => {
            const geminiDir = join(tempDir, 'gemini-local');
            await mkdir(geminiDir, { recursive: true });
            return {
              command: process.execPath,
              args: [fakeScript],
              cwd: join(tempDir, 'work'),
              env: processEnv(tempDir, process.execPath, { GEMINI_HOME: geminiDir }),
              resolveSpilloverReadOnlyDirs: (sid) => buildAntigravitySpilloverRoots(geminiDir, 'antigravity-cli', sid),
            };
          },
        },
        pool,
      );

    // Cold Turn 1 succeeds reading its own spillover file and hands off to warm pool.
    const out1 = await runTurn('READ_OWN_SPILLOVER');
    assert.equal(out1.text, 'READ_OK_1');
    assert.equal(out1.handle, 'acp-warm-session-1');
    assert.equal(pool.size, 1);

    // Warm Turn 2 reuses pooled subprocess and still resolves spillover dir accurately.
    const out2 = await runTurn('READ_OWN_SPILLOVER', out1.handle);
    assert.equal(out2.text, 'READ_OK_2');
    assert.equal(pool.size, 1);

    // Turn 3 attempting to read credential token outside steps/ is rejected with diagnostic protocolMessage.
    await assert.rejects(
      () => runTurn('READ_TOKEN_FILE', out2.handle),
      (err: unknown) => {
        const e = err as { code?: string; details?: Data };
        assert.equal(e.code, 'MODEL_TOOL_DENIED');
        assert.equal(e.details?.reason, 'ACP_PERMISSION_REJECTED');
        assert.match(
          String(e.details?.protocolMessage ?? ''),
          /ACP_PERMISSION_REJECTED: read_file \(unauthorized_tool\)/u,
        );
        return true;
      },
    );
  } finally {
    pool.close();
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('createAntigravity wires resolveSpilloverReadOnlyDirs end-to-end for local and warm-pooled subscription sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-agy-spillover-e2e-'));
  const localHome = join(root, 'local-gemini');
  const profileRoot = join(root, 'profiles');
  const fakeAgy = join(root, 'fake-antigravity');
  const processes = new ChildProcesses();

  const fakeSource = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const geminiDir = args.find((a) => a.startsWith('--gemini-dir='))?.slice('--gemini-dir='.length) ?? '';
const appDataDir = args.find((a) => a.startsWith('--app-data-dir='))?.slice('--app-data-dir='.length) ?? 'antigravity-cli';
const send = (f) => process.stdout.write(JSON.stringify(f) + '\\n');
let reqId = 100;
let turnCount = 0;
const pending = new Map();
const ask = (method, params) => new Promise((resolve) => {
  const id = ++reqId;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
const sid = 'agy-e2e-sess-1';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.id && !frame.method && pending.has(frame.id)) {
    const fn = pending.get(frame.id);
    pending.delete(frame.id);
    fn(frame.result);
    return;
  }
  const { id, method } = frame;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-3-pro-high', options: [{ value: 'gemini-3-pro-high' }] }],
      },
    });
    return;
  }
  if (method === 'session/prompt') {
    turnCount += 1;
    const stepDir = join(geminiDir, appDataDir, 'brain', sid, '.system_generated', 'steps', String(turnCount + 7));
    mkdirSync(stepDir, { recursive: true });
    const outFile = join(stepDir, 'output.txt');
    writeFileSync(outFile, 'huge tool schema output ' + turnCount, 'utf8');
    const reply = await ask('session/request_permission', {
      sessionId: sid,
      toolCall: {
        toolCallId: 'call_agy_spill_' + turnCount,
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: outFile },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    if (reply?.outcome?.optionId === 'allow') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SPILLOVER_ALLOWED_' + turnCount } } },
      });
    }
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;

  try {
    await mkdir(join(localHome, 'antigravity-cli'), { recursive: true });
    await writeFile(
      join(localHome, 'antigravity-cli', ANTIGRAVITY_TOKEN_FILE),
      JSON.stringify({ id_token_email: 'tester@example.com' }),
      'utf8',
    );
    const subProfileId = '11111111-2222-3333-4444-555555555555';
    await mkdir(join(profileRoot, subProfileId, ANTIGRAVITY_APP_DATA), { recursive: true });
    await writeFile(
      join(profileRoot, subProfileId, ANTIGRAVITY_APP_DATA, ANTIGRAVITY_TOKEN_FILE),
      JSON.stringify({ id_token_email: 'sub@example.com' }),
      'utf8',
    );
    await writeFile(fakeAgy, fakeSource, 'utf8');
    await chmod(fakeAgy, 0o755);

    const runtime = createAntigravity(processes, profileRoot, localHome, async () => fakeAgy);
    try {
      // 1. Local authMode cold turn.
      const localResult = await runtime.run({
        connection: {
          id: 'conn-agy-local',
          version: 1,
          kind: 'antigravity',
          authMode: 'local',
          name: 'Google · Antigravity',
          enabled: true,
          identityEpoch: 1,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'passed',
          createdAt: Date.now(),
        },
        modelId: 'gemini-3-pro-high',
        credentials: {},
        messages: [{ role: 'user', content: 'run' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });
      assert.equal(localResult.text, 'SPILLOVER_ALLOWED_1');

      // 2. Subscription authMode cold Turn 1 + warm-pooled Turn 2.
      const subConn: Connection = {
        id: 'conn-agy-sub',
        version: 1,
        kind: 'antigravity',
        authMode: 'subscription',
        profileId: subProfileId,
        name: 'Google · Antigravity Sub',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        createdAt: Date.now(),
      };
      const sub1 = await runtime.run({
        connection: subConn,
        modelId: 'gemini-3-pro-high',
        credentials: {},
        messages: [{ role: 'user', content: 'turn 1' }],
        tools: [],
        sessionMode: 'new_owned',
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });
      assert.equal(sub1.text, 'SPILLOVER_ALLOWED_1');
      assert.equal(sub1.handle, 'agy-e2e-sess-1');

      const sub2 = await runtime.run({
        connection: subConn,
        modelId: 'gemini-3-pro-high',
        credentials: {},
        messages: [{ role: 'user', content: 'turn 2' }],
        tools: [],
        sessionMode: 'resume_owned',
        handle: sub1.handle,
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });
      assert.equal(sub2.text, 'SPILLOVER_ALLOWED_2');
    } finally {
      runtime.close?.();
    }
  } finally {
    await processes.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('tool_describe spills oversized schemas, hybrid bridge preserves host overflow, and propagates 409 cancellation', async () => {
  const cache = createToolResultCache();
  const largeDescription = 'Schema documentation '.repeat(1600);
  const rawDescribe = {
    tools: [
      { name: 'mcp_a', description: largeDescription, inputSchema: { type: 'object', properties: {} } },
      { name: 'mcp_b', description: largeDescription, inputSchema: { type: 'object', properties: {} } },
    ],
  };

  const spilled = cache.spillIfNeeded('run-describe-1', 'tool_describe', rawDescribe) as Data;
  assert.equal(spilled.overflowTruncated, true);
  assert.equal(spilled.toolName, 'tool_describe');
  assert.equal(typeof spilled.resultId, 'string');
  assert.equal(typeof spilled.preview, 'string');

  const page = cache.read('run-describe-1', {
    resultId: spilled.resultId,
    offset: Number(spilled.nextOffset),
    maxChars: 12_000,
  });
  assert.ok(typeof page.content === 'string' && page.content.length > 0);
  cache.clearRun('run-describe-1');

  // Verify http-mcp-bridge hybrid tool_describe preserves host overflow and propagates 409 cancellation.
  const hugeToolDefs: ToolDefinition[] = [
    {
      name: 'tool_search',
      description: 'Search tools',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'tool_describe',
      description: 'Describe tools',
      inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
    },
    {
      name: 'tool_call',
      description: 'Call tools',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    },
    {
      name: 'bridge_overflow_tool',
      description: 'Overflowed bridge tool '.repeat(300),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    },
  ];

  const turnAbort = new AbortController();
  let mode: 'overflow' | 'cancel' = 'overflow';
  const bridge = await createAcpToolBridge(
    {
      signal: turnAbort.signal,
      tools: hugeToolDefs,
      callTool: async (_callId, name) => {
        if (name === 'tool_describe') {
          if (mode === 'cancel') {
            turnAbort.abort();
            throw new HostError('EXECUTION_CANCELLED');
          }
          return {
            overflowTruncated: true,
            resultId: 'res_host123',
            totalChars: 38_000,
            preview: '{"tools":[...]}',
            nextOffset: 6000,
            hint: 'Use read_tool_result',
          };
        }
        return {};
      },
    },
    { maxEagerBytes: 2_500 },
  );

  try {
    const describeExposed = bridge.exposedNameFor('tool_describe')!;
    const response = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: describeExposed,
          arguments: { names: ['bridge_overflow_tool', 'mcp_host_deferred_tool'] },
        },
      }),
    });
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { result: { content: Array<{ text: string }> } };
    const parsed = JSON.parse(payload.result.content[0]!.text) as Data;
    assert.equal(Array.isArray(parsed.tools), true);
    assert.equal((parsed.tools as Data[]).length, 1);
    assert.equal((parsed.tools as Data[])[0]?.name, 'bridge_overflow_tool');
    assert.equal(parsed.notFound, undefined);
    assert.equal((parsed.hostDescribeOverflow as Data | undefined)?.resultId, 'res_host123');

    // When host tool_describe cancels (409), hybrid describe returns isError: true with EXECUTION_CANCELLED.
    mode = 'cancel';
    const cancelResponse = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: describeExposed,
          arguments: { names: ['bridge_overflow_tool', 'mcp_host_deferred_tool'] },
        },
      }),
    });
    assert.equal(cancelResponse.status, 200);
    const cancelPayload = (await cancelResponse.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.equal(cancelPayload.result.isError, true);
    assert.equal(cancelPayload.result.content[0]?.text, 'EXECUTION_CANCELLED');
  } finally {
    bridge.close();
  }
});
