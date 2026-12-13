import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type PromptMessage, type SystemSegments } from '../../shared/host';
import { createSystemSegments, promptBlock, renderSystemSegments } from '../context/segments';
import { computeHarnessSessionKey } from '../context/session-keys';
import { createDomains } from '../domains/index';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { inspectToolTccRequirement } from '../platform/system-permissions/tcc-error-classifier';
import { buildRedactedInputPreview, unwrapDeferredToolCall } from '../tools/redaction';
import { clearSessionHandoffApprovals, dispatch, rememberSessionHandoffApproval } from './dispatch';
import { resolveLogicalToolName } from './dispatch-handoff';
import { destination, TABLE } from './routes';
import { attachStepRelaySnapshot, buildStepRelaySnapshot } from './step-relay';
import { resolveToolEffectClass } from './tool-effect';
import {
  RunError,
  type Connection,
  type Kind,
  type Model,
  type OwnedSession,
  type Runtime,
  type Secrets,
} from './types';

const dummySecrets: Secrets = {
  async get() {
    return JSON.stringify({ apiKey: 'sk-test-batch1' });
  },
  async set() {},
  async remove() {},
};

function makeConnection(overrides: Partial<Connection> & { id: string }): Connection {
  return {
    version: 1,
    identityEpoch: 1,
    kind: 'pi',
    name: overrides.id,
    enabled: true,
    authMode: 'api-key',
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    baseUrl: 'https://api.example.com/v1',
    protocol: 'openai-chat',
    ...overrides,
  };
}

function makeModel(overrides: Partial<Model> & { id: string; connectionId: string; modelId: string }): Model {
  return {
    identityEpoch: 1,
    modelKey: overrides.modelId,
    name: overrides.modelId,
    available: true,
    verified: true,
    source: 'manual',
    tools: true,
    vision: false,
    reasoning: false,
    efforts: [],
    contextWindow: 128_000,
    maxOutput: 8_192,
    ...overrides,
  };
}

function makeStubRuntimes(piRuntime: Runtime): Record<Kind, Runtime> {
  const unavailable: Runtime = {
    tools: false,
    async run() {
      throw new Error('unexpected runtime call');
    },
  };
  return {
    pi: piRuntime,
    claude: unavailable,
    codex: unavailable,
    opencode: unavailable,
    antigravity: unavailable,
    'acp-plugin': unavailable,
  };
}

function buildRichBotSegments(): SystemSegments {
  return createSystemSegments({
    stable: [
      promptBlock('bot:name', 'identity', 'You are Architect Bot.'),
      promptBlock('bot:role', 'identity', 'Design and verify reliable systems.'),
      promptBlock('host:anchor', 'anchor', 'Follow tool safety and accuracy discipline.'),
      promptBlock('cap:bot:0', 'capability', 'Workspace and code navigation capabilities enabled.'),
      promptBlock('skill:required:audit', 'skill_required', 'Required skill: always cite file paths.'),
    ],
    context: [
      promptBlock('bot:plan_mode', 'plan_mode', '[Plan Mode Active: Read-only planning and analysis only.]'),
      promptBlock('bot:workspace', 'workspace', 'Bound workspace directory: /workspace/tidehand-app'),
      promptBlock(
        'bot:workspace_doc',
        'workspace_instructions',
        'Workspace instructions (AGENTS.md):\nAlways write English comments.',
      ),
      promptBlock('bot:handoff_notes', 'handoff', 'Handoff context: SECRET_PRIOR_HANDOFF_NOTE'),
      promptBlock('bot:user_profile', 'user_profile', 'Global user profile:\nSECRET_OWNER_PROFILE'),
      promptBlock('bot:memory', 'memory', 'Confirmed memories:\nSECRET_OWNER_MEMORY'),
      promptBlock('bot:compaction_summary', 'compaction_summary', 'Earlier summary:\nSECRET_COMPACTION_SUMMARY'),
    ],
    volatile: [
      promptBlock('bot:runtime_state:0', 'runtime_state', 'Workspace ready.'),
      promptBlock('bot:delegations', 'delegations', 'Recent delegation:\nSECRET_DELEGATION_RESULT'),
    ],
  });
}

// =============================================================================
// Item 1-1: Preserve full BOT SystemSegments on model switch, restrictHistory,
// and step_relay; minimize ONLY private segments on untrusted cross-provider boundary
// =============================================================================

test('Item 1-1a: explicit switch, route-trusted fallback, and step_relay preserve full BOT SystemSegments and KV cache segments', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b1-1-1a-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const connA = makeConnection({
      id: 'conn-a',
      name: 'OpenAI Primary',
      presetId: 'openai-api',
      baseUrl: 'https://api.openai.com/v1',
      protocol: 'openai-responses',
    });
    const connB = makeConnection({
      id: 'conn-b',
      name: 'Anthropic Backup',
      presetId: 'anthropic-api',
      baseUrl: 'https://api.anthropic.com',
      protocol: 'anthropic-messages',
    });
    const modelA = makeModel({ id: 'm-a', connectionId: connA.id, modelId: 'gpt-5', protocol: 'openai-responses' });
    const modelB = makeModel({
      id: 'm-b',
      connectionId: connB.id,
      modelId: 'claude-sonnet-4-5',
      protocol: 'anthropic-messages',
    });
    store.put(TABLE.connection, connA);
    store.put(TABLE.connection, connB);
    store.put(TABLE.model, modelA);
    store.put(TABLE.model, modelB);
    store.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: 'trust_configured_routes' });

    const sessionId = 'sess-1-1a';
    store.put<OwnedSession>(TABLE.session, {
      id: computeHarnessSessionKey('bot-1', sessionId),
      connectionId: connA.id,
      identityEpoch: 1,
      modelId: modelA.modelId,
      fingerprint: 'fp-1',
      handle: 'h-a',
    });

    const segments = buildRichBotSegments();
    const fullRendered = renderSystemSegments(segments);

    let capturedMessages: PromptMessage[] = [];
    let capturedSegments: SystemSegments | undefined;
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        capturedMessages = input.messages;
        capturedSegments = input.systemSegments;
        input.accepted();
        input.delta('Switched ok');
        return { text: 'Switched ok', handle: 'h-b' };
      },
    };

    const exec: Execution = {
      run: {
        id: 'run-switch',
        request: {
          requestId: 'req-switch',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId },
          modelOverride: { kind: 'direct', connectionId: connB.id, modelId: modelB.modelId },
          input: { text: 'Continue architecture review.' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'direct', connectionId: connB.id, modelId: modelB.modelId },
        systemSegments: segments,
        messages: [
          { role: 'system', content: fullRendered },
          { role: 'user', content: 'Earlier turn' },
          { role: 'assistant', content: 'Earlier answer' },
          { role: 'user', content: 'Continue architecture review.' },
        ],
        tools: [],
        sessionMode: 'resume_owned',
        sessionRef: sessionId,
        contextFingerprint: 'fp-1',
        metadata: { handoffSystem: 'You are Architect Bot.\nDesign and verify reliable systems.' },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-switch',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    await dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec);
    const sysText = capturedMessages.find((m) => m.role === 'system')?.content ?? '';
    assert.ok(sysText.includes('/workspace/tidehand-app'), 'explicit switch must preserve workspace path');
    assert.ok(sysText.includes('AGENTS.md'), 'explicit switch must preserve AGENTS.md instructions');
    assert.ok(sysText.includes('[Plan Mode Active:'), 'explicit switch must preserve Plan Mode');
    assert.ok(sysText.includes('Required skill: always cite file paths.'), 'explicit switch must preserve skills');
    assert.ok(sysText.includes('SECRET_OWNER_MEMORY'), 'explicit switch must preserve BOT memories');
    assert.ok(capturedSegments, 'explicit switch must preserve structured SystemSegments for KV cache');
    assert.equal(renderSystemSegments(capturedSegments!), sysText);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 1-1b: untrusted strict_always_ask cross-provider handoff and subsequent historySince turn preserve operational BOT instructions while keeping private segments stripped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b1-1-1b-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    store.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: 'strict_always_ask' });
    const connA = makeConnection({
      id: 'conn-strict-a',
      name: 'OpenAI A',
      presetId: 'openai-api',
      baseUrl: 'https://api.openai.com/v1',
    });
    const connB = makeConnection({
      id: 'conn-strict-b',
      name: 'Anthropic B',
      presetId: 'anthropic-api',
      baseUrl: 'https://api.anthropic.com',
    });
    const modelA = makeModel({ id: 'ms-a', connectionId: connA.id, modelId: 'gpt-5' });
    const modelB = makeModel({ id: 'ms-b', connectionId: connB.id, modelId: 'claude-sonnet-4-5' });
    store.put(TABLE.connection, connA);
    store.put(TABLE.connection, connB);
    store.put(TABLE.model, modelA);
    store.put(TABLE.model, modelB);

    const sessionId = 'sess-strict';
    store.put<OwnedSession>(TABLE.session, {
      id: computeHarnessSessionKey('bot-strict', sessionId),
      connectionId: connA.id,
      identityEpoch: 1,
      modelId: modelA.modelId,
      fingerprint: 'fp-strict',
      handle: 'h-strict-a',
    });
    // Seed persisted messages for historySince sequence checks on Turn 3.
    store.put('messages', { id: 'm1', sessionId, seq: 1, role: 'user', content: 'PRIOR_TURN_1' });
    store.put('messages', { id: 'm2', sessionId, seq: 2, role: 'user', content: 'TURN_2_ON_B' });
    store.put('messages', { id: 'm3', sessionId, seq: 3, role: 'user', content: 'TURN_3_ON_B' });

    const segments = buildRichBotSegments();
    const fullRendered = renderSystemSegments(segments);
    const seenCalls: Array<{ messages: PromptMessage[]; systemSegments?: SystemSegments }> = [];
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        seenCalls.push({ messages: input.messages, systemSegments: input.systemSegments });
        input.accepted();
        input.delta('ok');
        return { text: 'ok', handle: 'h-strict-b' };
      },
    };

    // Turn 2: strict_always_ask cross-provider switch from A -> B (approved, sets restrictHistory=true, historyFloor=2).
    const turn2: Execution = {
      run: {
        id: 'run-strict-2',
        request: {
          requestId: 'req-strict-2',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-strict' },
          target: { sessionId },
          input: { text: 'TURN_2_ON_B' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'direct', connectionId: connB.id, modelId: modelB.modelId },
        systemSegments: segments,
        messages: [
          { role: 'system', content: fullRendered },
          { role: 'user', content: 'PRIOR_TURN_1' },
          { role: 'user', content: 'TURN_2_ON_B' },
        ],
        tools: [],
        sessionMode: 'resume_owned',
        sessionRef: sessionId,
        contextFingerprint: 'fp-strict',
        metadata: {
          handoffSystem: 'You are Architect Bot.\nDesign and verify reliable systems.',
          userMessageId: 'm2',
          historyIds: ['m1'],
        },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-strict-2',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    await dispatch(store, dummySecrets, makeStubRuntimes(runtime), turn2);
    assert.equal(seenCalls.length, 1);
    const turn2Sys = seenCalls[0]!.messages.find((m) => m.role === 'system')?.content ?? '';
    // Operational instructions MUST remain intact even under strict_always_ask handoff:
    assert.ok(turn2Sys.includes('/workspace/tidehand-app'), 'strict handoff must preserve workspace path');
    assert.ok(turn2Sys.includes('AGENTS.md'), 'strict handoff must preserve AGENTS.md');
    assert.ok(turn2Sys.includes('[Plan Mode Active:'), 'strict handoff must preserve Plan Mode');
    assert.ok(turn2Sys.includes('Required skill: always cite file paths.'), 'strict handoff must preserve skills');
    // Private owner memory / profile / compaction / handoff / delegations MUST be stripped:
    assert.ok(!turn2Sys.includes('SECRET_OWNER_PROFILE'), 'strict handoff must strip user_profile');
    assert.ok(!turn2Sys.includes('SECRET_OWNER_MEMORY'), 'strict handoff must strip memory');
    assert.ok(!turn2Sys.includes('SECRET_COMPACTION_SUMMARY'), 'strict handoff must strip compaction_summary');
    assert.ok(!turn2Sys.includes('SECRET_PRIOR_HANDOFF_NOTE'), 'strict handoff must strip handoff notes');
    assert.ok(!turn2Sys.includes('SECRET_DELEGATION_RESULT'), 'strict handoff must strip delegations');
    assert.ok(
      !seenCalls[0]!.messages.some((m) => m.content.includes('PRIOR_TURN_1')),
      'strict handoff must not transmit prior user messages',
    );
    assert.ok(seenCalls[0]!.systemSegments, 'strict handoff must still pass filtered SystemSegments for KV cache');
    assert.equal(renderSystemSegments(seenCalls[0]!.systemSegments!), turn2Sys);

    // Turn 3: subsequent turn on B with persisted restrictHistory=true -> calls buildHistorySince.
    const turn3: Execution = {
      ...turn2,
      run: {
        ...turn2.run,
        id: 'run-strict-3',
        request: { ...turn2.run.request, requestId: 'req-strict-3', input: { text: 'TURN_3_ON_B' } },
      },
      prepared: {
        ...turn2.prepared,
        messages: [
          { role: 'system', content: fullRendered },
          { role: 'user', content: 'PRIOR_TURN_1' },
          { role: 'user', content: 'TURN_2_ON_B' },
          { role: 'user', content: 'TURN_3_ON_B' },
        ],
        metadata: {
          handoffSystem: 'You are Architect Bot.\nDesign and verify reliable systems.',
          userMessageId: 'm3',
          historyIds: ['m1', 'm2'],
        },
      },
      attempt: () => 'att-strict-3',
    };

    await dispatch(store, dummySecrets, makeStubRuntimes(runtime), turn3);
    assert.equal(seenCalls.length, 2);
    const turn3Sys = seenCalls[1]!.messages.find((m) => m.role === 'system')?.content ?? '';
    assert.ok(turn3Sys.includes('/workspace/tidehand-app'), 'historySince turn must preserve workspace path');
    assert.ok(turn3Sys.includes('AGENTS.md'), 'historySince turn must preserve AGENTS.md');
    assert.ok(turn3Sys.includes('[Plan Mode Active:'), 'historySince turn must preserve Plan Mode');
    assert.ok(turn3Sys.includes('Required skill: always cite file paths.'), 'historySince turn must preserve skills');
    // Under restrictHistory, private owner memory / profile / compaction / handoff / delegations MUST stay stripped:
    assert.ok(!turn3Sys.includes('SECRET_OWNER_PROFILE'), 'historySince turn must keep user_profile stripped');
    assert.ok(!turn3Sys.includes('SECRET_OWNER_MEMORY'), 'historySince turn must keep memory stripped');
    assert.ok(
      !turn3Sys.includes('SECRET_COMPACTION_SUMMARY'),
      'historySince turn must keep compaction_summary stripped',
    );
    assert.ok(!turn3Sys.includes('SECRET_PRIOR_HANDOFF_NOTE'), 'historySince turn must keep handoff notes stripped');
    assert.ok(!turn3Sys.includes('SECRET_DELEGATION_RESULT'), 'historySince turn must keep delegations stripped');
    assert.ok(seenCalls[1]!.systemSegments, 'historySince turn must preserve structured SystemSegments');
    assert.equal(renderSystemSegments(seenCalls[1]!.systemSegments!), turn3Sys);
    // Prior pre-floor message m1 MUST still be excluded; post-floor m2 and m3 included.
    assert.ok(!seenCalls[1]!.messages.some((m) => m.content.includes('PRIOR_TURN_1')));
    assert.ok(seenCalls[1]!.messages.some((m) => m.content.includes('TURN_2_ON_B')));
    assert.ok(seenCalls[1]!.messages.some((m) => m.content.includes('TURN_3_ON_B')));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 1-1c: strict_always_ask with activeStepRelay keeps private user_profile and compaction_summary stripped while preserving operational segments and step_relay_handoff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b1-1-1c-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const sessionId = 'sess-strict-relay';
  const harnessSessionKey = computeHarnessSessionKey('bot-strict-relay', sessionId);
  try {
    store.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: 'strict_always_ask' });
    const connA = makeConnection({
      id: 'conn-strict-relay-a',
      name: 'OpenAI Strict Primary',
      presetId: 'openai-api',
      baseUrl: 'https://api.openai.com/v1',
    });
    const connB = makeConnection({
      id: 'conn-strict-relay-b',
      name: 'Anthropic Strict Backup',
      presetId: 'anthropic-api',
      baseUrl: 'https://api.anthropic.com',
    });
    const modelA = makeModel({ id: 'msr-a', connectionId: connA.id, modelId: 'gpt-5' });
    const modelB = makeModel({ id: 'msr-b', connectionId: connB.id, modelId: 'claude-sonnet-4-5' });
    store.put(TABLE.connection, connA);
    store.put(TABLE.connection, connB);
    store.put(TABLE.model, modelA);
    store.put(TABLE.model, modelB);
    store.put(TABLE.route, {
      id: 'route-strict-relay',
      kind: 'modelRoute',
      version: 1,
      name: 'Strict Relay Route',
      enabled: true,
      automatic: false,
      autoFallback: true,
      strategy: 'order',
      candidates: [
        { connectionId: connA.id, modelId: modelA.modelId, enabled: true },
        { connectionId: connB.id, modelId: modelB.modelId, enabled: true },
      ],
    });
    // Pre-approve connB for this session so evaluateStepRelayFallbackDecision permits step_relay under strict_always_ask.
    rememberSessionHandoffApproval(harnessSessionKey, destination(connB));

    const segments = buildRichBotSegments();
    const fullRendered = renderSystemSegments(segments);
    let attempts = 0;
    let relayMessages: PromptMessage[] = [];
    let relaySegments: SystemSegments | undefined;
    const attemptRecords: Data[] = [];

    const runtime: Runtime = {
      tools: true,
      async run(input) {
        attempts += 1;
        input.sent();
        input.accepted();
        if (attempts === 1) {
          input.delta('Inspecting config.');
          input.archiveInterimText?.();
          await input.callTool('call-strict-ro-1', 'read_file', { path: 'package.json' });
          const cutoffErr = new RunError('MODEL_TOOL_LOOP_DETECTED', 'failed', false);
          attachStepRelaySnapshot(
            cutoffErr,
            buildStepRelaySnapshot([
              {
                stepSeq: 1,
                id: 'call-strict-ro-1',
                name: 'read_file',
                logicalName: 'read_file',
                arguments: { path: 'package.json' },
                resultSummary: '{"name":"tidehand"}',
                isError: false,
                mutatingConfirmed: false,
              },
            ]),
          );
          throw cutoffErr;
        }
        relayMessages = input.messages;
        relaySegments = input.systemSegments;
        input.delta('Relayed under strict policy.');
        return { text: 'Relayed under strict policy.' };
      },
    };

    const exec: Execution = {
      run: {
        id: 'run-strict-relay',
        request: {
          requestId: 'req-strict-relay',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-strict-relay' },
          target: { sessionId },
          input: { text: 'Inspect package.json under strict policy.' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'modelRoute', routeId: 'route-strict-relay' },
        systemSegments: segments,
        messages: [
          { role: 'system', content: fullRendered },
          { role: 'user', content: 'Inspect package.json under strict policy.' },
        ],
        tools: [
          {
            name: 'read_file',
            description: 'Read file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            annotations: { readOnlyHint: true },
          },
        ],
        sessionMode: 'new_owned',
        sessionRef: sessionId,
        contextFingerprint: 'fp-strict-relay',
        metadata: { handoffSystem: 'You are Architect Bot.\nDesign and verify reliable systems.' },
      },
      signal: new AbortController().signal,
      attempt(record) {
        attemptRecords.push(record);
        return `att-strict-relay-${attemptRecords.length}`;
      },
      delta: () => {},
      phase: () => {},
      callTool: async () => ({ content: '{"name":"tidehand"}' }),
      ask: async () => ({ decision: 'deny' }),
    };

    const result = await dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec);
    assert.equal(result.text, 'Relayed under strict policy.');
    assert.equal(attempts, 2);
    assert.equal(attemptRecords[1]?.decision, 'step_relay');
    assert.ok(
      relayMessages.some((m) => m.content.includes('<step_relay_handoff>')),
      'strict_always_ask step_relay must include <step_relay_handoff>',
    );
    const relaySys = relayMessages.find((m) => m.role === 'system')?.content ?? '';
    assert.ok(relaySys.includes('/workspace/tidehand-app'), 'strict step_relay must preserve workspace path');
    assert.ok(relaySys.includes('AGENTS.md'), 'strict step_relay must preserve AGENTS.md');
    assert.ok(relaySys.includes('[Plan Mode Active:'), 'strict step_relay must preserve Plan Mode');
    assert.ok(relaySys.includes('Required skill: always cite file paths.'), 'strict step_relay must preserve skills');
    assert.ok(!relaySys.includes('SECRET_OWNER_PROFILE'), 'strict step_relay must strip user_profile');
    assert.ok(!relaySys.includes('SECRET_OWNER_MEMORY'), 'strict step_relay must strip memory');
    assert.ok(!relaySys.includes('SECRET_COMPACTION_SUMMARY'), 'strict step_relay must strip compaction_summary');
    assert.ok(!relaySys.includes('SECRET_PRIOR_HANDOFF_NOTE'), 'strict step_relay must strip handoff notes');
    assert.ok(!relaySys.includes('SECRET_DELEGATION_RESULT'), 'strict step_relay must strip delegations');
    assert.ok(relaySegments, 'strict step_relay must preserve filtered SystemSegments for KV cache');
    assert.equal(renderSystemSegments(relaySegments!), relaySys);
  } finally {
    clearSessionHandoffApprovals(harnessSessionKey);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// Item 1-4: Do not skip tryScheduleStepRelay() on read-only deterministic cutoffs
// after archived pre-tool narration
// =============================================================================

test('Item 1-4: deterministic read-only cutoff after archived pre-tool narration schedules step_relay and preserves full SystemSegments', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b1-1-4-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    store.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: 'trust_configured_routes' });
    const connA = makeConnection({
      id: 'conn-relay-a',
      name: 'Primary Pi',
      presetId: 'openai-api',
      baseUrl: 'https://api.openai.com/v1',
    });
    const connB = makeConnection({
      id: 'conn-relay-b',
      name: 'Backup Pi',
      presetId: 'anthropic-api',
      baseUrl: 'https://api.anthropic.com',
    });
    const modelA = makeModel({ id: 'mr-a', connectionId: connA.id, modelId: 'gpt-5' });
    const modelB = makeModel({ id: 'mr-b', connectionId: connB.id, modelId: 'claude-sonnet-4-5' });
    store.put(TABLE.connection, connA);
    store.put(TABLE.connection, connB);
    store.put(TABLE.model, modelA);
    store.put(TABLE.model, modelB);
    store.put(TABLE.route, {
      id: 'route-relay-ro',
      kind: 'modelRoute',
      version: 1,
      name: 'Pi Relay Route',
      enabled: true,
      automatic: false,
      autoFallback: true,
      strategy: 'order',
      candidates: [
        { connectionId: connA.id, modelId: modelA.modelId, enabled: true },
        { connectionId: connB.id, modelId: modelB.modelId, enabled: true },
      ],
    });

    const segments = buildRichBotSegments();
    const fullRendered = renderSystemSegments(segments);
    let attempts = 0;
    let relayMessages: PromptMessage[] = [];
    let relaySegments: SystemSegments | undefined;
    const attemptRecords: Data[] = [];

    const runtime: Runtime = {
      tools: true,
      async run(input) {
        attempts += 1;
        input.sent();
        input.accepted();
        if (attempts === 1) {
          // 1. Emit pre-tool narration (sets output=true, unarchivedTextOutput=true)
          input.delta('Let me inspect the repository config first.');
          // 2. Archive interim narration when tool execution starts (clears unarchivedTextOutput=false, keeps output=true)
          input.archiveInterimText?.();
          // 3. Complete a read-only tool call (requiresVerification stays false)
          await input.callTool('call-ro-1', 'read_file', { path: 'package.json' });
          // 4. Hit deterministic read-only-safe cutoff with a valid StepRelaySnapshot
          const cutoffErr = new RunError('MODEL_TOOL_LOOP_DETECTED', 'failed', false, {
            reason: 'repeated identical tool call',
          });
          attachStepRelaySnapshot(
            cutoffErr,
            buildStepRelaySnapshot([
              {
                stepSeq: 1,
                id: 'call-ro-1',
                name: 'read_file',
                logicalName: 'read_file',
                arguments: { path: 'package.json' },
                resultSummary: '{"name":"tidehand"}',
                isError: false,
                mutatingConfirmed: false,
              },
            ]),
          );
          throw cutoffErr;
        }
        relayMessages = input.messages;
        relaySegments = input.systemSegments;
        input.delta('Completed cleanly via step relay.');
        return { text: 'Completed cleanly via step relay.' };
      },
    };

    const exec: Execution = {
      run: {
        id: 'run-relay-ro',
        request: {
          requestId: 'req-relay-ro',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-relay' },
          target: { sessionId: 'sess-relay-ro' },
          input: { text: 'Inspect package.json and summarize.' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'modelRoute', routeId: 'route-relay-ro' },
        systemSegments: segments,
        messages: [
          { role: 'system', content: fullRendered },
          { role: 'user', content: 'Inspect package.json and summarize.' },
        ],
        tools: [
          {
            name: 'read_file',
            description: 'Read file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            annotations: { readOnlyHint: true },
          },
        ],
        sessionMode: 'new_owned',
        sessionRef: 'sess-relay-ro',
        contextFingerprint: 'fp-relay',
        metadata: { handoffSystem: 'You are Architect Bot.\nDesign and verify reliable systems.' },
      },
      signal: new AbortController().signal,
      attempt(record) {
        attemptRecords.push(record);
        return `att-${attemptRecords.length}`;
      },
      delta: () => {},
      phase: () => {},
      callTool: async () => ({ content: '{"name":"tidehand"}' }),
      ask: async () => ({ decision: 'deny' }),
    };

    const result = await dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec);
    assert.equal(result.text, 'Completed cleanly via step relay.');
    assert.equal(attempts, 2, 'must relay to backup Pi candidate instead of failing immediately');
    assert.equal(attemptRecords[1]?.decision, 'step_relay');
    assert.ok(
      relayMessages.some((m) => m.content.includes('<step_relay_handoff>')),
      'relayed attempt must include <step_relay_handoff>',
    );
    const relaySys = relayMessages.find((m) => m.role === 'system')?.content ?? '';
    assert.ok(relaySys.includes('/workspace/tidehand-app'), 'step_relay must preserve workspace path');
    assert.ok(relaySys.includes('AGENTS.md'), 'step_relay must preserve AGENTS.md');
    assert.ok(relaySys.includes('[Plan Mode Active:'), 'step_relay must preserve Plan Mode');
    assert.ok(relaySegments, 'step_relay must preserve structured SystemSegments');
    assert.equal(renderSystemSegments(relaySegments!), relaySys);

    // Negative control: unarchived final output MUST NOT schedule step_relay.
    let unarchivedAttempts = 0;
    const unarchivedRuntime: Runtime = {
      tools: true,
      async run(input) {
        unarchivedAttempts += 1;
        input.sent();
        input.accepted();
        await input.callTool('call-ro-2', 'read_file', { path: 'package.json' });
        input.delta('Committed visible answer fragment that was NOT archived.');
        const cutoffErr = new RunError('MODEL_PROTOCOL_TIMEOUT', 'failed', false);
        attachStepRelaySnapshot(
          cutoffErr,
          buildStepRelaySnapshot([
            {
              stepSeq: 1,
              id: 'call-ro-2',
              name: 'read_file',
              logicalName: 'read_file',
              arguments: { path: 'package.json' },
              resultSummary: '{"name":"tidehand"}',
              isError: false,
              mutatingConfirmed: false,
            },
          ]),
        );
        throw cutoffErr;
      },
    };
    await assert.rejects(
      () =>
        dispatch(store, dummySecrets, makeStubRuntimes(unarchivedRuntime), {
          ...exec,
          run: { ...exec.run, id: 'run-relay-unarchived' },
          attempt: () => 'att-unarchived',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT',
    );
    assert.equal(unarchivedAttempts, 1, 'unarchived final output must still block step_relay');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// Item 1-10: Unwrap invoke_flow_tool uniformly across tool-effect, dispatch-handoff,
// redaction, and domains/tools + forward TCC guard
// =============================================================================

test('Item 1-10a: resolveToolEffectClass and resolveLogicalToolName unwrap invoke_flow_tool consistently', () => {
  assert.equal(
    resolveToolEffectClass(undefined, 'invoke_flow_tool', {
      stepId: 's1',
      toolName: 'read_file',
      arguments: { path: 'README.md' },
    }),
    'readonly',
  );
  assert.equal(
    resolveToolEffectClass(undefined, 'invoke_flow_tool', {
      stepId: 's1',
      toolName: 'http_request',
      arguments: { method: 'GET', url: 'https://example.com' },
    }),
    'readonly',
  );
  assert.equal(
    resolveToolEffectClass(undefined, 'invoke_flow_tool', {
      stepId: 's1',
      toolName: 'http_request',
      arguments: { method: 'POST', url: 'https://example.com' },
    }),
    'external_mutation',
  );
  assert.equal(
    resolveToolEffectClass(undefined, 'invoke_flow_tool', {
      stepId: 's1',
      toolName: 'browser_evaluate',
      arguments: { expression: 'document.title' },
    }),
    'ephemeral_ui',
  );
  const safeMcp = new Set(['mcp_0123456789abcdef0123456789abcdef']);
  assert.equal(
    resolveToolEffectClass(
      undefined,
      'invoke_flow_tool',
      { stepId: 's1', toolName: 'mcp_0123456789abcdef0123456789abcdef', arguments: {} },
      undefined,
      safeMcp,
    ),
    'readonly',
  );
  assert.equal(
    resolveToolEffectClass(
      undefined,
      'invoke_flow_tool',
      { stepId: 's1', toolName: 'mcp_ffffffffffffffffffffffffffffffff', arguments: {} },
      undefined,
      safeMcp,
    ),
    'external_mutation',
  );
  // Self/cross-wrapper nesting must fail closed.
  assert.equal(
    resolveToolEffectClass(undefined, 'invoke_flow_tool', {
      stepId: 's1',
      toolName: 'tool_call',
      arguments: { name: 'read_file', arguments: { path: 'a.txt' } },
    }),
    'external_mutation',
  );
  assert.equal(
    resolveLogicalToolName('invoke_flow_tool', {
      stepId: 's1',
      toolName: 'browser_evaluate',
      arguments: { expression: '1+1' },
    }),
    'browser_evaluate',
  );
  assert.equal(
    resolveLogicalToolName('invoke_flow_tool', {
      stepId: 's1',
      toolName: 'attach_file',
      arguments: { path: 'report.pdf' },
    }),
    'attach_file',
  );
  // stepId-only invoke_flow_tool (omitting optional toolName) resolves via resolveFlowStepToolName.
  const resolveFlowStepToolName = (stepId: string): string | undefined =>
    stepId === 'step_read' ? 'read_file' : stepId === 'step_eval' ? 'browser_evaluate' : undefined;
  assert.equal(
    resolveToolEffectClass(
      undefined,
      'invoke_flow_tool',
      { stepId: 'step_read', arguments: { path: 'README.md' } },
      undefined,
      undefined,
      resolveFlowStepToolName,
    ),
    'readonly',
  );
  assert.equal(
    resolveLogicalToolName(
      'invoke_flow_tool',
      { stepId: 'step_read', arguments: { path: 'README.md' } },
      resolveFlowStepToolName,
    ),
    'read_file',
  );
  assert.equal(
    resolveToolEffectClass(
      undefined,
      'invoke_flow_tool',
      { stepId: 'step_eval', arguments: { expression: 'document.title' } },
      undefined,
      undefined,
      resolveFlowStepToolName,
    ),
    'ephemeral_ui',
  );
  assert.equal(
    resolveLogicalToolName(
      'invoke_flow_tool',
      { stepId: 'step_eval', arguments: { expression: 'document.title' } },
      resolveFlowStepToolName,
    ),
    'browser_evaluate',
  );
  // JSON-string `arguments` / `args` on invoke_flow_tool parse into real effectiveInput for TCC & previews.
  const jsonStringFlowCall = unwrapDeferredToolCall('invoke_flow_tool', {
    stepId: 's_shell',
    toolName: 'run_shell',
    arguments: '{"command":"osascript -e \'tell application \\"Calendar\\" to get name\'"}',
  });
  assert.equal(jsonStringFlowCall.effectiveName, 'run_shell');
  assert.equal(jsonStringFlowCall.malformedArguments, undefined);
  assert.equal(
    typeof jsonStringFlowCall.effectiveInput.command,
    'string',
    'JSON-string invoke_flow_tool arguments must unwrap into parsed object',
  );
  const calendarTcc = inspectToolTccRequirement({
    toolName: jsonStringFlowCall.effectiveName,
    input: jsonStringFlowCall.effectiveInput,
    platform: 'darwin',
  });
  assert.equal(calendarTcc?.permissionId, 'calendar');
  const preview = buildRedactedInputPreview(jsonStringFlowCall.effectiveInput);
  assert.ok(preview?.includes('"command"'), 'redacted preview must show unwrapped command field');
  assert.ok(!preview?.includes('"stepId"'), 'redacted preview must not show outer wrapper stepId');

  const jsonStringArgsAlias = unwrapDeferredToolCall('invoke_flow_tool', {
    stepId: 's_shell',
    toolName: 'run_shell',
    args: '{"command":"osascript -e \'tell application \\"Calendar\\" to get name\'"}',
  });
  assert.equal(jsonStringArgsAlias.effectiveName, 'run_shell');
  assert.equal(
    inspectToolTccRequirement({
      toolName: jsonStringArgsAlias.effectiveName,
      input: jsonStringArgsAlias.effectiveInput,
      platform: 'darwin',
    })?.permissionId,
    'calendar',
  );
});

test('Item 1-10c: dispatch resolves stepId-only invoke_flow_tool via prepared.metadata.steps for read-only effect classification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b1-1-10c-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const conn = makeConnection({ id: 'conn-flow-stepid', name: 'Flow Pi' });
    const model = makeModel({ id: 'mf-stepid', connectionId: conn.id, modelId: 'gpt-5' });
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    let observedMutating: boolean | undefined;
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        input.accepted();
        observedMutating = input.isMutatingTool?.('invoke_flow_tool', {
          stepId: 's_read_only',
          arguments: { path: 'README.md' },
        });
        await input.callTool('c-flow-ro', 'invoke_flow_tool', {
          stepId: 's_read_only',
          arguments: { path: 'README.md' },
        });
        throw new RunError('MODEL_PROTOCOL_TIMEOUT', 'failed', false);
      },
    };

    const exec: Execution = {
      run: {
        id: 'run-flow-stepid',
        request: {
          requestId: 'req-flow-stepid',
          trigger: 'flow_manual',
          executor: { kind: 'flow', id: 'flow-stepid' },
          target: {},
          input: {},
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'direct', connectionId: conn.id, modelId: model.modelId },
        messages: [
          { role: 'system', content: 'Run flow step.' },
          { role: 'user', content: 'Execute step.' },
        ],
        tools: [
          {
            name: 'invoke_flow_tool',
            description: 'Execute flow tool step',
            inputSchema: { type: 'object', properties: { stepId: { type: 'string' } }, required: ['stepId'] },
          },
        ],
        sessionMode: 'new_ephemeral',
        metadata: {
          steps: [{ id: 's_read_only', kind: 'tool', toolName: 'read_file', required: true }],
        },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-flow-stepid',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({ content: '# README' }),
      ask: async () => ({ decision: 'deny' }),
    };

    // Read-only stepId-only invoke_flow_tool must preserve MODEL_PROTOCOL_TIMEOUT (not escalate to EXECUTION_UNKNOWN).
    await assert.rejects(
      () => dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT',
    );
    assert.equal(
      observedMutating,
      false,
      'isMutatingTool must classify stepId-only read_file flow step as non-mutating',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 1-10b: domains.callTool unwraps invoke_flow_tool for 2.1MB write limit, 24KB spill cache, and macOS TCC guard forwarding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b1-1-10b-'));
  const dataRoot = join(dir, 'data');
  const workspaceDir = join(dir, 'ws');
  const store = openWorkspace(join(dataRoot, 'state.sqlite'));
  const runtime = createRuntime(store);
  const tccProbes: string[] = [];

  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'big.txt'), 'X'.repeat(32_000), 'utf8');

    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataRoot });
    domains.bindRuntimePorts({
      tccGuard: {
        platform: 'darwin',
        isDesktopWindowFocused: () => true,
        systemPermissions: {
          probeForPreflight: ({ permissionId }) => {
            tccProbes.push(permissionId);
            return 'denied';
          },
          requestPermission: async () => ({
            id: 'automationNotes',
            status: 'denied',
            canRequest: false,
            requiresRestart: false,
            checkedAt: Date.now(),
          }),
        },
      },
    });

    const flow = (await domains.handlers['flows.save']({
      name: 'Flow Tool Unwrap Test',
      goal: 'Exercise write_file, read_file spill, and run_shell TCC via invoke_flow_tool',
      workspacePath: workspaceDir,
      permissionPolicy: 'trusted',
      allowShell: true,
      steps: [
        {
          id: 's_write',
          kind: 'tool',
          title: 'Write large file',
          instruction: 'Write large output file.',
          toolName: 'write_file',
          required: true,
        },
        {
          id: 's_read',
          kind: 'tool',
          title: 'Read large file',
          instruction: 'Read big.txt from workspace.',
          toolName: 'read_file',
          required: true,
        },
        {
          id: 's_shell',
          kind: 'tool',
          title: 'Run osascript',
          instruction: 'Run AppleScript via run_shell.',
          toolName: 'run_shell',
          required: false,
        },
        {
          id: 's_shell_json',
          kind: 'tool',
          title: 'Run osascript with JSON-string args',
          instruction: 'Run Calendar AppleScript via run_shell.',
          toolName: 'run_shell',
          required: false,
        },
      ],
      output: 'Done',
      completion: 'All done',
    })) as { id: string };

    const { runId } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-flow-unwrap',
      input: {},
    }) as { runId: string };
    const run = runtime.runs.get(runId)!;
    const prepared = await domains.prepare(run);
    const exec: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    // 1. write_file > 32 KB via invoke_flow_tool MUST NOT fail with INVALID_TOOL_INPUT (uses MAX_WRITE_INPUT_CHARS).
    const largeContent = 'A'.repeat(40_000);
    const writeRes = await domains.callTool(exec, 'att-1', 'c-write-large', 'invoke_flow_tool', {
      stepId: 's_write',
      toolName: 'write_file',
      arguments: { path: 'large-out.txt', content: largeContent },
    });
    assert.ok(writeRes, '40KB write_file via invoke_flow_tool must succeed');

    // 2. read_file > 24 KB via invoke_flow_tool MUST spill to tool result cache (overflowTruncated + resultId).
    const readRes = (await domains.callTool(exec, 'att-1', 'c-read-large', 'invoke_flow_tool', {
      stepId: 's_read',
      toolName: 'read_file',
      arguments: { path: 'big.txt' },
    })) as Data;
    assert.equal(readRes.overflowTruncated, true, '32KB read_file via invoke_flow_tool must spill to result cache');
    assert.equal(typeof readRes.resultId, 'string', 'spilled read_file via invoke_flow_tool must return resultId');

    // 3. run_shell targeting macOS Notes via invoke_flow_tool MUST trigger TCC preflight gate and fail with OS_PERMISSION_REQUIRED.
    await assert.rejects(
      () =>
        domains.callTool(exec, 'att-1', 'c-shell-tcc', 'invoke_flow_tool', {
          stepId: 's_shell',
          toolName: 'run_shell',
          arguments: { command: 'osascript -e \'tell application "Notes" to get name\'' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'OS_PERMISSION_REQUIRED',
      'run_shell via invoke_flow_tool must forward tccBeforeExecute and enforce TCC preflight',
    );
    // 4. JSON-string arguments on invoke_flow_tool MUST also unwrap for TCC preflight inspection (Calendar).
    await assert.rejects(
      () =>
        domains.callTool(exec, 'att-1', 'c-shell-tcc-json-str', 'invoke_flow_tool', {
          stepId: 's_shell_json',
          toolName: 'run_shell',
          arguments: '{"command":"osascript -e \'tell application \\"Calendar\\" to get name\'"}',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'OS_PERMISSION_REQUIRED',
      'run_shell via invoke_flow_tool with JSON-string arguments must enforce TCC preflight',
    );
    assert.deepEqual(tccProbes, ['automationNotes', 'calendar']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
