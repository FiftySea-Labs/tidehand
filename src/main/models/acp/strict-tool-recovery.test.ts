import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChildProcesses } from '../process';
import type { Connection } from '../types';
import { executeAcpTurn } from './driver';
import {
  buildStrictNativeToolGuardrailPrefix,
  buildStrictNativeToolRecoveryPrompt,
  isRecoverableStrictNativeRejection,
} from './strict-tool-recovery';

test('strict-tool-recovery helpers allow recovery only for disabled native tool mismatches', () => {
  assert.equal(isRecoverableStrictNativeRejection([]), false);
  assert.equal(isRecoverableStrictNativeRejection([{ toolName: 'run_command', reason: 'unauthorized_tool' }]), true);
  assert.equal(
    isRecoverableStrictNativeRejection([
      { toolName: 'run_command', reason: 'strict_mode_disabled' },
      { toolName: 'schedule', reason: 'suppressed_tool' },
    ]),
    true,
  );
  // Security & user denials must NEVER trigger automatic recovery.
  for (const blockedReason of [
    'user_denied',
    'sensitive_path_protected',
    'data_root_protected',
    'runtime_dir_protected',
    'project_metadata_protected',
    'immutable_dir_protected',
    'group_sharing_changed',
    'approval_unavailable',
    'policy_denied',
  ]) {
    assert.equal(
      isRecoverableStrictNativeRejection([{ toolName: 'run_command', reason: blockedReason }]),
      false,
      `reason=${blockedReason} must not auto-recover`,
    );
  }

  const fakeBridge = { exposedNames: new Set(['run_shell', 'read_file', 'http_request']) } as never;
  const prefix = buildStrictNativeToolGuardrailPrefix({ mode: 'host_controlled_strict' } as never, fakeBridge);
  assert.ok(prefix?.includes('run_shell') && prefix?.includes('read_file'));
  assert.equal(buildStrictNativeToolGuardrailPrefix(undefined, fakeBridge), undefined);
  assert.equal(buildStrictNativeToolGuardrailPrefix({ mode: 'native_owner' } as never, fakeBridge), undefined);

  const recovery = buildStrictNativeToolRecoveryPrompt(
    [{ toolName: 'run_command', reason: 'unauthorized_tool' }],
    fakeBridge,
  );
  assert.ok(recovery.includes('run_command') && recovery.includes('run_shell'));
});

test('executeAcpTurn performs single-shot recovery on strict-mode unauthorized_tool cancellation and caps at 1 attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acp-recovery-'));
  const mockBin = join(dir, 'mock-acp.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let promptCount = 0;
let mode = 'recover';
let nextReqId = 100;
const pending = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const askHost = (method, params) => new Promise((resolve) => {
  const id = nextReqId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-recovery-1', configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }] } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    promptCount += 1;
    const text = (msg.params?.prompt?.[0]?.text ?? '');
    if (promptCount === 1) {
      if (!text.startsWith('TideHand conversation payload')) {
        throw new Error('Envelope prefix broken: ' + text.slice(0, 60));
      }
      if (text.includes('ALWAYS_FAIL_TWICE')) mode = 'fail_twice';
      else if (text.includes('EMPTY_SECOND_TURN')) mode = 'empty_second';
      else if (text.includes('PRE_TOOL_NARRATION')) {
        // Emit brief pre-tool narration + tool_call before permission denial (real-world ACP behavior)
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-recovery-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me check that first.' } },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-recovery-1',
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', kind: 'execute', status: 'in_progress' },
          },
        });
      }
      await askHost('session/request_permission', {
        sessionId: 'sess-recovery-1',
        toolCall: { toolCallId: 'tc-1', name: 'run_command', kind: 'execute', rawInput: { command: 'python3 -c 1' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      return;
    }
    if (mode === 'fail_twice') {
      await askHost('session/request_permission', {
        sessionId: 'sess-recovery-1',
        toolCall: { toolCallId: 'tc-2', name: 'run_command', kind: 'execute', rawInput: { command: 'python3 -c 2' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      return;
    }
    if (mode === 'empty_second') {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-recovery-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered using gathered context.' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );
  chmodSync(mockBin, 0o755);

  const processes = new ChildProcesses();
  const baseExecutionProfile = {
    mode: 'host_controlled_strict' as const,
    permissionPolicy: 'trusted' as const,
    planMode: false,
    allowNativeFileTools: false,
    allowNativeFileWrites: false,
    allowNativeShell: false,
    allowNativeWeb: false,
    nonOwner: true,
    isGroupChannel: false,
    failClosedOnApproval: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
  };
  const makeInput = (
    userText: string,
    executionProfile: typeof baseExecutionProfile | null = baseExecutionProfile,
  ) => ({
    connection: {
      id: 'conn-1',
      kind: 'antigravity',
      name: 'Test',
      version: 1,
      identityEpoch: 1,
      enabled: true,
      configStatus: 'ok',
      catalogStatus: 'ok',
      authStatus: 'ok',
      createdAt: 1,
      updatedAt: 1,
    } as unknown as Connection,
    credentials: {},
    modelId: 'gemini-4-neon',
    messages: [{ role: 'user' as const, content: userText }],
    tools: [{ name: 'run_shell', description: 'Controlled shell', inputSchema: { type: 'object' } }],
    signal: new AbortController().signal,
    sessionMode: 'new_ephemeral' as const,
    ...(executionProfile ? { executionProfile } : {}),
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({ ok: true }),
    ask: async () => ({}),
  });
  const makeProfile = () => ({
    profileId: 'test-strict-recovery',
    poolable: false,
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [mockBin],
      cwd: dir,
      env: process.env as Record<string, string>,
    }),
  });

  try {
    // 1. First prompt triggers unauthorized `run_command` -> single recovery prompt succeeds cleanly
    //    while keeping the TideHand prompt envelope prefix intact.
    const recovered = await executeAcpTurn(processes, makeInput('Analyze records'), makeProfile());
    assert.equal(recovered.text, 'Recovered using gathered context.');

    // 1b. Pre-tool narration archived before tool_call must NOT block single-shot strict-mode recovery.
    const recoveredAfterNarration = await executeAcpTurn(processes, makeInput('PRE_TOOL_NARRATION'), makeProfile());
    assert.equal(recoveredAfterNarration.text, 'Recovered using gathered context.');

    // 2. If recovery prompt ALSO calls unauthorized `run_command`, cap at 1 recovery and fail with MODEL_TOOL_DENIED.
    await assert.rejects(executeAcpTurn(processes, makeInput('ALWAYS_FAIL_TWICE'), makeProfile()), (err: unknown) =>
      Boolean(
        err &&
          typeof err === 'object' &&
          (err as { code?: string }).code === 'MODEL_TOOL_DENIED' &&
          (err as { details?: { reason?: string } }).details?.reason === 'ACP_PERMISSION_REJECTED',
      ),
    );

    // 3. If recovery prompt finishes with empty end_turn and zero bridge calls, NEVER silently resolve empty text.
    await assert.rejects(executeAcpTurn(processes, makeInput('EMPTY_SECOND_TURN'), makeProfile()), (err: unknown) =>
      Boolean(
        err &&
          typeof err === 'object' &&
          (err as { code?: string }).code === 'MODEL_TOOL_DENIED' &&
          (err as { details?: { reason?: string } }).details?.reason === 'ACP_PERMISSION_REJECTED',
      ),
    );

    // 4. Non-strict runs (no host_controlled_strict executionProfile) never auto-recover; they fail immediately.
    await assert.rejects(executeAcpTurn(processes, makeInput('Analyze records', null), makeProfile()), (err: unknown) =>
      Boolean(
        err &&
          typeof err === 'object' &&
          (err as { code?: string }).code === 'MODEL_TOOL_DENIED' &&
          (err as { details?: { reason?: string } }).details?.reason === 'ACP_PERMISSION_REJECTED',
      ),
    );
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
