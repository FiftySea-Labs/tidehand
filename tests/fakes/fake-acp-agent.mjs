#!/usr/bin/env node
/**
 * Deterministic offline ACP v1 JSON-RPC subprocess agent for resilience testing.
 * Driven via `FAKE_ACP_SCENARIO` without any network access or live provider credentials.
 */

import { createInterface } from 'node:readline';

const scenarioArg = process.argv.find((a) => a.startsWith('--scenario='));
const scenario = scenarioArg
  ? scenarioArg.slice('--scenario='.length)
  : (process.env.FAKE_ACP_SCENARIO ?? 'stream_and_thought');
let currentModel = 'fake-acp-1';
let turnCounter = 0;
let nextOutboundId = 1000;
const pendingClientResponses = new Map();
let activeCancelHandler = null;

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function notify(method, params) {
  send({ method, params });
}

function callClient(method, params) {
  const id = nextOutboundId++;
  return new Promise((resolve, reject) => {
    pendingClientResponses.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

async function handlePrompt(id, params) {
  const sessionId = params?.sessionId ?? 'sess-fake-1';
  turnCounter += 1;

  if (scenario === 'stream_and_thought') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '<think>planning step</think>Final answer from ACP ' },
      },
    });
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `pid=${process.pid} turn=${turnCounter}` },
      },
    });
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 120,
        size: 128000,
      },
    });
    send({
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
      },
    });
    return;
  }

  if (scenario === 'permission_native_tool' || scenario === 'permission_sensitive_path') {
    const toolPath =
      scenario === 'permission_sensitive_path' ? '/Users/example/.ssh/id_ed25519' : `${process.cwd()}/notes.txt`;
    const response = await callClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'perm-1',
        title: scenario === 'permission_sensitive_path' ? 'read_file' : 'web_search',
        name: scenario === 'permission_sensitive_path' ? 'read_file' : 'web_search',
        kind: 'read',
        locations: [{ path: toolPath }],
        rawInput: { path: toolPath },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
      ],
    });
    const outcome = response?.outcome?.optionId ?? response?.outcome?.outcome ?? 'unknown';
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `permission:${outcome}` },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (scenario === 'cancel_mid_stream') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'partial-before-cancel' },
      },
    });
    await new Promise((resolve) => {
      activeCancelHandler = () => {
        activeCancelHandler = null;
        send({ id, result: { stopReason: 'cancelled' } });
        resolve();
      };
    });
    return;
  }

  if (scenario === 'crash_mid_turn') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'partial-before-crash' },
      },
    });
    setTimeout(() => process.exit(42), 10);
    return;
  }

  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `echo pid=${process.pid} turn=${turnCounter}` },
    },
  });
  send({ id, result: { stopReason: 'end_turn' } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Handle response to an outbound agent->client request (e.g. session/request_permission).
  if (msg.id !== undefined && !msg.method && pendingClientResponses.has(msg.id)) {
    const waiter = pendingClientResponses.get(msg.id);
    pendingClientResponses.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message ?? 'client error'));
    else waiter.resolve(msg.result);
    return;
  }

  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp-agent', version: '1.0.0' },
        agentCapabilities: {
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { close: true },
          promptCapabilities: { image: false },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: 'sess-fake-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: currentModel,
            options: [
              { value: 'fake-acp-1', name: 'Fake ACP 1' },
              { value: 'fake-acp-2', name: 'Fake ACP 2' },
            ],
          },
          {
            id: 'reasoning_effort',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    if (params?.configId === 'model' && typeof params?.value === 'string') {
      currentModel = params.value;
    }
    send({
      id,
      result: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: currentModel,
            options: [
              { value: 'fake-acp-1', name: 'Fake ACP 1' },
              { value: 'fake-acp-2', name: 'Fake ACP 2' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === 'session/prompt') {
    void handlePrompt(id, params);
    return;
  }

  if (method === 'session/cancel') {
    if (activeCancelHandler) activeCancelHandler();
    return;
  }

  if (method === 'session/close') {
    if (id !== undefined) send({ id, result: {} });
    return;
  }

  if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
