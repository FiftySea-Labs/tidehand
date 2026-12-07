import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type Models,
  type PreparedRun,
  type Run,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createCoreHost } from '../core/host';
import { createHostSkillLearningSynthesizer } from '../core/host/skill-learning-synthesizer';
import { createAcpToolBridge } from '../models/acp/http-mcp-bridge';
import { createRuntime } from '../runtime/runs';
import { MAX_SKILL_MANIFEST_BYTES } from '../skills/limits';
import { openWorkspace } from '../storage/sqlite';
import { createFlows } from './flows';
import { createUnifiedInbox } from './inbox';
import { createDomains } from './index';
import { MAX_SKILL_MANIFEST_BYTES as FILES_LIMIT, prepareManagedSkillDir } from './skill-files';
import { createSkillLearningSuggestions } from './skill-learning-suggestions';
import { MAX_SKILL_MD_BYTES as LEARNING_LIMIT, validateSkillRevisionQuality } from './skill-learning-tools';
import { MAX_SKILL_MD_PACKAGE_BYTES as PACKAGE_LIMIT } from './skill-package';
import { executeSkillRemoteTool, INSTALL_SKILL_SPEC } from './skill-remote-tools';
import { createSkills } from './skills';

test('ACP HTTP & Stdio bridges disable 300s timeouts, stream SSE progress keepalives, cancel in-flight calls, and support flattened tool_call + plural tool_describe + joint tool_search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bridge-parity-'));
  const calls: Array<{ name: string; input: Data }> = [];

  const canonicalTools = [
    {
      name: 'tool_search',
      description: 'Search host deferred tools',
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
    },
    {
      name: 'tool_describe',
      description: 'Describe host deferred tools',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, names: { type: 'array', items: { type: 'string' } } },
      },
    },
    {
      name: 'tool_call',
      description: 'Run host deferred tool',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
    },
    {
      name: 'alpha_eager',
      description: 'Alpha eager tool ' + 'x'.repeat(200),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    },
    {
      name: 'overflow_deploy_helper',
      description: 'Overflow deployment tool for staging release ' + 'y'.repeat(600),
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, dryRun: { type: 'boolean' } },
        required: ['path'],
      },
    },
    {
      name: 'slow_approval_tool',
      description: 'Slow tool awaiting approval ' + 'z'.repeat(600),
      inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
    },
  ];

  const bridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools: canonicalTools,
      async callTool(_callId, name, input) {
        calls.push({ name, input });
        if (name === 'tool_describe') {
          const requested = Array.isArray(input.names) ? (input.names as string[]) : [];
          return {
            tools: requested
              .filter((n) => n === 'host_deferred_billing')
              .map((n) => ({
                name: n,
                description: 'Host-level deferred billing tool',
                inputSchema: { type: 'object', properties: { invoiceId: { type: 'string' } } },
              })),
          };
        }
        if (name === 'tool_search') {
          return {
            tools: [{ name: 'host_deferred_billing', description: 'Billing lookup' }],
            totalDeferred: 1,
          };
        }
        if (name === 'slow_approval_tool') {
          // real-wait: lets the 40ms SSE progress keepalive emit at least one frame before completion.
          await new Promise((r) => setTimeout(r, 150));
          return { approved: true, note: input.note };
        }
        return { invoked: name, received: input };
      },
    },
    { maxEagerBytes: 1_200, progressKeepaliveMs: 40 },
  );

  try {
    // 1. T-BRG-01a: HTTP bridge disables Node 300s requestTimeout / headersTimeout.
    const timeouts = bridge.getServerTimeouts();
    assert.equal(timeouts.requestTimeout, 0);
    assert.equal(timeouts.headersTimeout, 0);
    assert.equal(timeouts.keepAliveTimeout, 95_000);
    assert.ok(bridge.deferredCount >= 1, 'expected overflow tools to be deferred by maxEagerBytes');

    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${bridge.token}`,
    };
    const canonicalCallName = bridge.exposedNameFor('tool_call')!;
    const canonicalDescribeName = bridge.exposedNameFor('tool_describe')!;
    const canonicalSearchName = bridge.exposedNameFor('tool_search')!;

    // 2. T-BRG-01b: SSE progress keepalive streams notifications/progress during slow tools/call.
    const sseRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: { ...headers, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: canonicalCallName,
          arguments: { name: 'slow_approval_tool', note: 'wait-for-human' },
          _meta: { progressToken: 'tok-approve-1' },
        },
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') ?? '').includes('text/event-stream'));
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"notifications/progress"'), 'expected progress keepalive frame');
    assert.ok(sseText.includes('"tok-approve-1"'));
    assert.ok(sseText.includes('wait-for-human'));

    // 3. T-BRG-02a: Flattened tool_call args and `input` alias survive bridge overflow dispatch!
    const flatRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: canonicalCallName,
          arguments: { name: 'overflow_deploy_helper', path: '/srv/app', dryRun: true },
        },
      }),
    });
    const flatJson = (await flatRes.json()) as { result: { content: Array<{ text: string }> } };
    const flatPayload = JSON.parse(flatJson.result.content[0]!.text) as { invoked: string; received: Data };
    assert.equal(flatPayload.invoked, 'overflow_deploy_helper');
    assert.deepEqual(flatPayload.received, { path: '/srv/app', dryRun: true });

    // 4. T-BRG-02b: Plural tool_describe({ names: [bridgeOverflow, hostDeferred] }) merges BOTH!
    const descRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: {
          name: canonicalDescribeName,
          arguments: { names: ['overflow_deploy_helper', 'host_deferred_billing'] },
        },
      }),
    });
    const descJson = (await descRes.json()) as { result: { content: Array<{ text: string }> } };
    const descPayload = JSON.parse(descJson.result.content[0]!.text) as { tools: Array<{ name: string }> };
    assert.deepEqual(
      descPayload.tools.map((t) => t.name),
      ['overflow_deploy_helper', 'host_deferred_billing'],
    );

    // 5. T-BRG-02c: tool_search finds bridge-overflow tool AND merges host deferred tools!
    const searchRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: {
          name: canonicalSearchName,
          arguments: { query: 'deploy', limit: 5 },
        },
      }),
    });
    const searchJson = (await searchRes.json()) as { result: { content: Array<{ text: string }> } };
    const searchPayload = JSON.parse(searchJson.result.content[0]!.text) as { tools: Array<{ name: string }> };
    assert.ok(searchPayload.tools.some((t) => t.name === 'overflow_deploy_helper'));
    assert.ok(searchPayload.tools.some((t) => t.name === 'host_deferred_billing'));

    // 6. T-BRG-01c + T-BRG-02d: Real stdio-mcp-bridge.mjs uses node:http (no Undici fetch), supports
    // flattened args, plural describe, joint search, and aborts in-flight HTTP on notifications/cancelled.
    const scriptPath = await bridge.ensureStdioScript(dir);
    const shimSource = readFileSync(scriptPath, 'utf8');
    assert.equal(/\bfetch\s*\(/.test(shimSource), false, 'stdio-mcp-bridge.mjs must use node:http, not Undici fetch');

    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: child.stdout });
    const responses = new Map<number, Data>();
    const waiters = new Map<number, (frame: Data) => void>();
    rl.on('line', (line) => {
      const frame = JSON.parse(line) as Data;
      if (typeof frame.id === 'number') {
        const waiter = waiters.get(frame.id);
        if (waiter) {
          waiters.delete(frame.id);
          waiter(frame);
        } else {
          responses.set(frame.id, frame);
        }
      }
    });
    const rpc = (id: number, method: string, params?: Data) =>
      new Promise<Data>((resolve) => {
        waiters.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      const flatStdio = await rpc(1, 'tools/call', {
        name: canonicalCallName,
        arguments: { name: 'overflow_deploy_helper', input: { path: '/stdio/app' } },
      });
      const flatStdioPayload = JSON.parse(((flatStdio.result as Data).content as Array<{ text: string }>)[0]!.text) as {
        invoked: string;
        received: Data;
      };
      assert.equal(flatStdioPayload.invoked, 'overflow_deploy_helper');
      assert.deepEqual(flatStdioPayload.received, { path: '/stdio/app' });

      const descStdio = await rpc(2, 'tools/call', {
        name: canonicalDescribeName,
        arguments: { names: ['overflow_deploy_helper', 'host_deferred_billing'] },
      });
      const descStdioPayload = JSON.parse(((descStdio.result as Data).content as Array<{ text: string }>)[0]!.text) as {
        tools: Array<{ name: string }>;
      };
      assert.deepEqual(
        descStdioPayload.tools.map((t) => t.name),
        ['overflow_deploy_helper', 'host_deferred_billing'],
      );

      const searchStdio = await rpc(3, 'tools/call', {
        name: canonicalSearchName,
        arguments: { query: 'deploy', limit: 5 },
      });
      const searchStdioPayload = JSON.parse(
        ((searchStdio.result as Data).content as Array<{ text: string }>)[0]!.text,
      ) as { tools: Array<{ name: string }> };
      assert.ok(searchStdioPayload.tools.some((t) => t.name === 'overflow_deploy_helper'));

      // Send slow call and cancel immediately via notifications/cancelled -> fails promptly with cancelled error.
      const cancelPromise = rpc(4, 'tools/call', {
        name: canonicalCallName,
        arguments: { name: 'slow_approval_tool', note: 'cancel-me' },
      });
      setTimeout(() => {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4 } })}\n`,
        );
      }, 25);
      const cancelReply = await cancelPromise;
      assert.equal((cancelReply.result as Data).isError, true);
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }

    // 7. After unbindTurn(), tool_search and tool_describe MUST fail closed with MODEL_TOOL_DENIED (zero metadata leak).
    bridge.unbindTurn();
    for (const [reqId, toolName, args] of [
      [105, canonicalSearchName, { query: 'deploy' }],
      [106, canonicalDescribeName, { names: ['overflow_deploy_helper'] }],
    ] as const) {
      const unboundRes = await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: reqId,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
      });
      const unboundJson = (await unboundRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(unboundJson.result.isError, true, `${toolName} must fail closed after unbindTurn()`);
      assert.equal(unboundJson.result.content[0]?.text, 'MODEL_TOOL_DENIED');
    }
  } finally {
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Skill manifest 24 KB SSOT rejects oversized GitHub/registry installs including verifiedPreview with zero leftover files (B-27)', async () => {
  assert.equal(MAX_SKILL_MANIFEST_BYTES, 24_000);
  assert.equal(FILES_LIMIT, MAX_SKILL_MANIFEST_BYTES);
  assert.equal(PACKAGE_LIMIT, MAX_SKILL_MANIFEST_BYTES);
  assert.equal(LEARNING_LIMIT, MAX_SKILL_MANIFEST_BYTES);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-24kb-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const hugeContent = `---\nname: Huge Skill\n---\n${'A'.repeat(40_000)}\n`;

  const mockFetch: typeof fetch = (async () =>
    new Response(hugeContent, { status: 200, headers: { 'content-type': 'text/plain' } })) as typeof fetch;

  const flows = createFlows(store, runtime.runs);
  const skills = createSkills(store, flows, { dataRoot: dir, fetchImpl: mockFetch, watchEnabled: false });

  try {
    store.put(STORE_TABLES.bots, { id: 'bot-1', version: 1, name: 'Bot', role: 'Helper', archived: false });
    const run: Run = {
      id: 'run-1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: {},
      },
    };
    const exec: Execution = {
      run,
      prepared: { messages: [], tools: [], sessionMode: 'resume_owned', metadata: {} } as PreparedRun,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    // 1. Remote install_skill preview rejects 40 KB GitHub SKILL.md at 24 KB limit.
    await assert.rejects(
      executeSkillRemoteTool({
        store,
        dataRoot: dir,
        execution: exec,
        name: INSTALL_SKILL_SPEC.name,
        input: { sourceKind: 'github', source: 'acme/huge-skill' },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: true,
        skills,
        fetchImpl: mockFetch,
        approve: async () => {},
      }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE' && err.details?.maxBytes === 24_000,
    );

    // 2. Direct skills.installFromGitHub with oversized verifiedPreview rejects BEFORE writing to disk.
    await assert.rejects(
      skills.handlers['skills.installFromGitHub']!({
        source: 'acme/huge-skill',
        verifiedPreview: {
          content: hugeContent,
          resolvedUrl: 'https://raw.githubusercontent.com/acme/huge-skill/main/SKILL.md',
        },
      }) as Promise<unknown>,
      (err: unknown) =>
        err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE' && err.details?.maxBytes === 24_000,
    );
    assert.equal(existsSync(join(dir, 'skills', 'huge-skill')), false);

    // 3. Direct skills.installFromRegistry with oversized verifiedPreview rejects BEFORE writing to disk.
    await assert.rejects(
      skills.handlers['skills.installFromRegistry']!({
        sourceKind: 'skills.sh',
        source: 'acme/skills',
        slug: 'huge-reg-skill',
        verifiedPreview: {
          content: hugeContent,
          resolvedUrl: 'https://raw.githubusercontent.com/acme/skills/main/SKILL.md',
          slug: 'huge-reg-skill',
        },
      }) as Promise<unknown>,
      (err: unknown) =>
        err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE' && err.details?.maxBytes === 24_000,
    );
    assert.equal(existsSync(join(dir, 'skills', 'huge-reg-skill')), false);

    // 4. prepareManagedSkillDir rejects nested/traversal slugs BEFORE mkdirSync so symlinks never create outside dirs.
    const outsideDir = join(dir, 'outside-target');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(dir, 'skills'), { recursive: true });
    symlinkSync(outsideDir, join(dir, 'skills', 'link'));
    assert.throws(
      () => prepareManagedSkillDir(dir, 'link/created-outside'),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );
    assert.equal(
      existsSync(join(outsideDir, 'created-outside')),
      false,
      'prepareManagedSkillDir must reject nested slugs before creating any directory outside skills root',
    );
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Skill learning synthesizer feeds full 8KB/15KB skills without truncation, skips >22KB near-cap skills, enforces 25% strict learning guard, and stales suggestions across all update paths (B-26)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-b26-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const flows = createFlows(store, runtime.runs);
  const skills = createSkills(store, flows, { dataRoot: dir, watchEnabled: false });

  try {
    // 1. Strict learning quality guard rejects >25% shrinkage and truncation sentinel.
    const prev = 'Step 1: validate inputs carefully.\n'.repeat(20);
    const shrunk30Pct = prev.slice(0, Math.floor(prev.length * 0.65));
    assert.equal(validateSkillRevisionQuality(prev, shrunk30Pct).ok, true, 'manual update_skill allows up to 60% drop');
    assert.equal(
      validateSkillRevisionQuality(prev, shrunk30Pct, { strictLearning: true }).ok,
      false,
      'strictLearning rejects >25% shrinkage',
    );
    assert.equal(
      validateSkillRevisionQuality(prev, `${prev}\n…(truncated)`).ok,
      false,
      'truncation sentinel must always be rejected',
    );

    // 2. Setup 8 KB, 15 KB, and 23 KB managed skills.
    const makeManaged = (slug: string, bodyLen: number, tailMarker: string) => {
      const folder = join(dir, 'skills', slug);
      mkdirSync(folder, { recursive: true });
      const file = join(folder, 'SKILL.md');
      const content = `---\nname: ${slug}\n---\n${'Instruction line.\n'.repeat(Math.ceil(bodyLen / 18))}\n${tailMarker}\n`;
      writeFileSync(file, content, 'utf8');
      const added = skills.handlers['skills.add']!({ path: file }) as Item & { id: string; version: number };
      return { id: added.id, version: added.version, file, content };
    };

    const skill8k = makeManaged('skill-8k', 8_000, 'TAIL_MARKER_8K_PRESERVED');
    const skill15k = makeManaged('skill-15k', 15_000, 'TAIL_MARKER_15K_PRESERVED');
    const skill23k = makeManaged('skill-23k', 22_800, 'TAIL_MARKER_23K_SKIP');

    const botId = 'bot-learn';
    const sessionId = 'sess-learn';
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Learner',
      role: 'Helper',
      archived: false,
      selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'mock-1' },
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      updatedAt: Date.now(),
    });
    store.put(STORE_TABLES.messages, {
      id: 'm1',
      botId,
      sessionId,
      seq: 1,
      role: 'user',
      text: 'Remember to preserve all trailing sections!',
    });

    const capturedPrompts: string[] = [];
    const mockModels = {
      async execute(execution: Execution) {
        capturedPrompts.push(String(execution.prepared.messages[1]?.content ?? ''));
        return { text: '{"skip": true}' };
      },
    } as unknown as Models;

    const synth = createHostSkillLearningSynthesizer({ store, models: mockModels, dataRoot: dir });

    // 8 KB + 15 KB fit together under 32 KB total prompt budget with zero truncation!
    await synth({
      botId,
      sessionId,
      signals: {
        userCorrectionCount: 2,
        toolFailureRecoveryCount: 0,
        activeManagedSkillIds: [skill8k.id, skill15k.id, skill23k.id],
      },
    });
    assert.equal(capturedPrompts.length, 1);
    const promptText = capturedPrompts[0]!;
    assert.ok(promptText.includes('TAIL_MARKER_8K_PRESERVED'), '8 KB skill must be fed in full');
    assert.ok(promptText.includes('TAIL_MARKER_15K_PRESERVED'), '15 KB skill must be fed in full');
    assert.equal(promptText.includes('TAIL_MARKER_23K_SKIP'), false, '>22 KB skill must be skipped without truncation');
    assert.equal(promptText.includes('…(truncated)'), false, 'existing SKILL.md must never be truncated');

    // 3. T-SKL-03: Sibling suggestion staling on apply + skills.setEnabled + Inbox version-drift filtering.
    const suggestions = createSkillLearningSuggestions(store, { skills, dataRoot: dir });
    const inbox = createUnifiedInbox({ store });
    const enqA = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: skill8k.id,
        targetSkillName: 'skill-8k',
        summary: 'Lesson A appended cleanly',
        rationale: 'Learned lesson A.',
        draftContent: `${skill8k.content}\n## Lesson A\nAlways verify checksums.\n`,
      },
    });
    const enqB = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: skill8k.id,
        targetSkillName: 'skill-8k',
        summary: 'Lesson B appended cleanly',
        rationale: 'Learned lesson B.',
        draftContent: `${skill8k.content}\n## Lesson B\nAlways verify signatures.\n`,
      },
    });
    assert.equal(enqA.enqueued, true);
    assert.equal(enqB.enqueued, true);

    // Apply A -> sibling B automatically turns stale and disappears from Inbox!
    suggestions.applySuggestion({ id: enqA.suggestion!.id });
    const rowA = store.get<Item & { status: string }>(STORE_TABLES.skill_learning_suggestions, enqA.suggestion!.id);
    const rowB = store.get<Item & { status: string }>(STORE_TABLES.skill_learning_suggestions, enqB.suggestion!.id);
    assert.equal(rowA?.status, 'applied');
    assert.equal(rowB?.status, 'stale');
    const inboxAfterApply = inbox.collectSnapshot({});
    assert.equal(
      inboxAfterApply.items.some((item) => item.ref === enqB.suggestion!.id),
      false,
      'stale sibling suggestion must immediately vanish from Unified Inbox',
    );

    // Enqueue C, then toggle skills.setEnabled -> C becomes stale.
    const updatedSkill8k = store.get<Item & { version: number }>(STORE_TABLES.skills, skill8k.id)!;
    const enqC = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: skill8k.id,
        targetSkillName: 'skill-8k',
        summary: 'Lesson C appended cleanly',
        rationale: 'Learned lesson C.',
        draftContent: `${readFileSync(skill8k.file, 'utf8')}\n## Lesson C\nCheck lockfiles.\n`,
      },
    });
    assert.equal(enqC.enqueued, true);
    skills.handlers['skills.setEnabled']!({ id: skill8k.id, expectedVersion: updatedSkill8k.version, enabled: false });
    const rowC = store.get<Item & { status: string }>(STORE_TABLES.skill_learning_suggestions, enqC.suggestion!.id);
    assert.equal(rowC?.status, 'stale');

    // Defensive Inbox filter: even if a pending suggestion has expectedRevision !== targetSkill.version, Inbox hides it.
    const latestSkill15k = store.get<Item & { version: number }>(STORE_TABLES.skills, skill15k.id)!;
    const enqD = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: skill15k.id,
        targetSkillName: 'skill-15k',
        summary: 'Lesson D',
        rationale: 'Learned lesson D.',
        draftContent: `${skill15k.content}\n## Lesson D\nKeep logs structured.\n`,
      },
    });
    assert.equal(enqD.enqueued, true);
    // Simulate direct out-of-band version bump in DB without staling.
    store.put(STORE_TABLES.skills, { ...latestSkill15k, version: latestSkill15k.version + 5 });
    const inboxAfterDrift = inbox.collectSnapshot({});
    assert.equal(
      inboxAfterDrift.items.some((item) => item.ref === enqD.suggestion!.id),
      false,
      'Unified Inbox must filter out version-drifted pending suggestions',
    );
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skills.onHotReload wires disk changes through domains -> host onChange scopes, remote syncRevision, and updated contextFingerprint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-hotreload-'));
  const skillDir = join(dir, 'skills', 'live-skill');
  mkdirSync(skillDir, { recursive: true });
  const manifestPath = join(skillDir, 'SKILL.md');
  writeFileSync(
    manifestPath,
    '---\nname: Live Skill\ndescription: Version one instructions\n---\n# Live\nV1\n',
    'utf8',
  );

  const changeEvents: Array<{ scopes?: string[] } | undefined> = [];
  let domainsRef: ReturnType<typeof createDomains> | undefined;
  let runsRef: ReturnType<typeof createRuntime>['runs'] | undefined;
  const host = createCoreHost(
    dir,
    {
      domains: (store, runs, secrets, track, opts) => {
        runsRef = runs;
        domainsRef = createDomains(store, runs, secrets, track, opts);
        return domainsRef;
      },
      models: () =>
        ({
          handlers: {},
          execute: async () => ({ text: 'ok' }),
          close: () => {},
        }) as unknown as Models,
      platform: {
        secretBackend: {
          isAvailable: async () => true,
          encrypt: async (plain: string) => Buffer.from(plain, 'utf8'),
          decrypt: async (buf: Buffer) => ({ result: buf.toString('utf8'), shouldReEncrypt: false }),
        },
      },
    },
    (detail) => {
      changeEvents.push(detail);
    },
    () => {},
  );

  const unwrap = async <T>(action: string, input: Data): Promise<T> => {
    const res = (await host.invoke(action, input)) as { ok: boolean; value?: T; error?: unknown };
    assert.equal(res.ok, true, `${action} failed: ${JSON.stringify(res.error)}`);
    return res.value as T;
  };

  try {
    const added = await unwrap<Item & { id: string; version: number; description?: string }>('skills.add', {
      path: manifestPath,
    });
    const bot = await unwrap<Item>('bots.save', { name: 'Watch Bot', role: 'Helper' });
    await unwrap('skills.bind', { skillId: added.id, executor: { kind: 'bot', id: bot.id }, required: true });

    const beforeSyncRev = host.remote.gateway.bumpSyncRevision();
    const sent1 = await unwrap<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'hr-1',
      text: 'Turn 1',
    });
    const fp1 = (await domainsRef!.prepare(runsRef!.get(sent1.runId)!)).contextFingerprint;

    changeEvents.length = 0;

    // Modify SKILL.md on disk -> fs.watch debounce (120ms) reconciles and fires onSkillsHotReload!
    writeFileSync(
      manifestPath,
      '---\nname: Live Skill\ndescription: Version two updated instructions\n---\n# Live\nV2\n',
      'utf8',
    );

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const hasHotReloadScope = changeEvents.some(
        (evt) =>
          Array.isArray(evt?.scopes) &&
          evt.scopes.includes('skills') &&
          evt.scopes.includes('skill_learning_suggestions'),
      );
      if (hasHotReloadScope) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.ok(
      changeEvents.some(
        (evt) =>
          Array.isArray(evt?.scopes) &&
          evt.scopes.includes('skills') &&
          evt.scopes.includes('skill_learning_suggestions'),
      ),
      'expected onSkillsHotReload to emit host onChange with skills + skill_learning_suggestions scopes',
    );
    assert.ok(
      host.remote.gateway.bumpSyncRevision() > beforeSyncRev + 1,
      'expected onSkillsHotReload to bump remoteGateway syncRevision',
    );

    const sent2 = await unwrap<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'hr-2',
      text: 'Turn 2',
    });
    const fp2 = (await domainsRef!.prepare(runsRef!.get(sent2.runId)!)).contextFingerprint;
    assert.notEqual(fp1, fp2, 'next turn contextFingerprint must advance after SKILL.md hot reload');
  } finally {
    await host.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
