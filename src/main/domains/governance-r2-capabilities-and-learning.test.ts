import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item } from '../../shared/host';
import { TurnContextState } from '../context/turn-context';
import { decodeToolWireName, encodeToolWireName } from '../models/tool-wire-names';
import { evaluateCapabilityRoutingPolicy } from '../policy/capability-routing';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { validateSkillRevisionQuality } from './skill-lifecycle-tools';

test('R2.2: CapabilityRoutingPolicy suppresses conflicting harness plugins/MCPs and respects explicit overrides', () => {
  const decision = evaluateCapabilityRoutingPolicy({
    harness: 'claude',
    hostOwnedDomains: new Set(['computer_use', 'browser', 'user_deliverables']),
    candidatePlugins: ['computer-use@openai-bundled', 'playwright@community', 'linter@local'],
    candidateExternalMcps: ['cua-driver', 'playwright_mcp', 'linear'],
  });

  assert.deepEqual(decision.suppressedPlugins, ['computer-use@openai-bundled', 'playwright@community']);
  assert.deepEqual(decision.suppressedExternalMcps, ['cua-driver', 'playwright_mcp']);
  assert.ok(decision.disallowedNativeTools.includes('SendUserFile'));
  assert.ok(decision.disallowedNativeTools.includes('Artifact'));
  assert.ok(decision.disallowedNativeTools.includes('computer'));

  const overridden = evaluateCapabilityRoutingPolicy({
    harness: 'claude',
    hostOwnedDomains: new Set(['computer_use', 'browser']),
    explicitOverrides: new Set(['browser']),
    candidatePlugins: ['computer-use@openai-bundled', 'playwright@community'],
    candidateExternalMcps: ['cua-driver', 'playwright_mcp'],
  });
  assert.deepEqual(overridden.suppressedPlugins, ['computer-use@openai-bundled']);
  assert.deepEqual(overridden.suppressedExternalMcps, ['cua-driver']);
});

test('R2.2: canonical wire-name codec round-trips canonical, claude_mcp, and acp_hashed dialects', () => {
  assert.equal(encodeToolWireName('read_file', 'canonical'), 'read_file');
  assert.equal(encodeToolWireName('read_file', 'claude_mcp'), 'mcp__tidehand__read_file');
  assert.equal(decodeToolWireName('mcp__tidehand__read_file'), 'read_file');

  const hashed = encodeToolWireName('mcp_server_very_long_tool_name', 'acp_hashed');
  assert.ok(hashed.length <= 64);
  assert.match(hashed, /^tidehand_[a-z0-9_]+_[0-9a-f]{8}$/);
  assert.equal(
    decodeToolWireName(hashed, new Map([[hashed, 'mcp_server_very_long_tool_name']])),
    'mcp_server_very_long_tool_name',
  );
});

test('R2.3: Skill expectedRevision optimistic lock, non-degradation guard, and propose_skill_learning flow', async () => {
  const prev = '# Deploy SOP\n\n' + 'Always check staging metrics before rollout.\n'.repeat(12);
  const badShrink = validateSkillRevisionQuality(prev, '# Deploy SOP\nShort.');
  assert.equal(badShrink.ok, false);
  if (!badShrink.ok) assert.equal(badShrink.code, 'SKILL_REVISION_DEGRADATION');

  const badSecret = validateSkillRevisionQuality(prev, `${prev}\nToken: sk-1234567890abcdefghijklmnop`);
  assert.equal(badSecret.ok, false);
  if (!badSecret.ok) assert.equal(badSecret.code, 'SKILL_SECRET_REDACTED');

  const good = validateSkillRevisionQuality(prev, `${prev}\n- New lesson: verify rollback hash.`);
  assert.equal(good.ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r2-skill-learn-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Learn Bot',
      role: 'Helper',
      permissionPolicy: 'trusted',
    }) as Item;
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-r2-learn',
      text: 'Refine my skill',
    }) as { runId: string };
    const run = runtime.runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);

    const approvals: Data[] = [];
    const exec: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-learn',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async (_kind, details) => {
        approvals.push(details);
        return { decision: 'allow' };
      },
    };

    // Create initial managed skill.
    const created = (await domains.callTool(exec, 'att-learn', 'c-create', 'tool_call', {
      name: 'create_skill',
      arguments: {
        slug: 'deploy-sop',
        name: 'Deploy SOP',
        content: prev,
      },
    })) as { skillId: string; version: number };

    // Stale expectedRevision MUST fail with SKILL_VERSION_CONFLICT.
    await assert.rejects(
      domains.callTool(exec, 'att-learn', 'c-stale', 'tool_call', {
        name: 'propose_skill_learning',
        arguments: {
          skillId: created.skillId,
          expectedRevision: created.version + 99,
          summary: 'Add canary check',
          content: `${prev}\n- Always run canary check first.`,
        },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_VERSION_CONFLICT',
    );

    // Valid propose_skill_learning MUST require explicit owner confirmation even under trusted mode!
    const beforeApprovals = approvals.length;
    const learned = (await domains.callTool(exec, 'att-learn', 'c-learn', 'tool_call', {
      name: 'propose_skill_learning',
      arguments: {
        skillId: created.skillId,
        expectedRevision: created.version,
        summary: 'Add canary check lesson from this run',
        content: `${prev}\n- Always run canary check first.`,
      },
    })) as { updated: boolean; version: number };
    assert.equal(learned.updated, true);
    assert.ok(learned.version > created.version);
    assert.equal(approvals.length, beforeApprovals + 1, 'propose_skill_learning must always confirm with owner');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2.4: TurnContextState tracks { current, delivered } idempotently and resets cleanly on compaction', () => {
  const state = new TurnContextState();
  state.set('memory_delta', ['Memory updated: prefer pnpm']);
  state.set('roster_delta', ['Teammate added: QA Bot']);

  const first = state.take();
  assert.equal(first.length, 2);
  // Repeating take() without state changes emits nothing.
  assert.deepEqual(state.take(), []);

  // Changing only capability_delta emits only capability_delta.
  state.set('capability_delta', ['Shell enabled']);
  const second = state.take();
  assert.deepEqual(
    second.map((s) => s.kind),
    ['capability_delta'],
  );

  // Resetting on compaction with seeded baseline suppresses unchanged baseline items.
  state.resetOnCompaction({
    memory_delta: ['Memory updated: prefer pnpm'],
    roster_delta: ['Teammate added: QA Bot'],
    capability_delta: ['Shell enabled'],
  });
  assert.deepEqual(state.take(), []);
  assert.ok(state.snapshot().memory_delta);
});
