import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, PreparedRun } from '../../shared/host';
import { inspectSessionContext } from '../domains/context';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { computeSegmentTokenBreakdown, renderSystemSegments, splitSystemSegmentsForCache } from './segments';
import { estimateTokens } from './tokens';
import { prependTurnContext, renderTurnContextBlock } from './turn-context';

function setupPhase1Harness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase1-ctx-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const captured: PreparedRun[] = [];

  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root: dataDir,
    browserProfileRoot: dataDir,
  });

  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      captured.push(execution.prepared);
      execution.attempt({ model: 'stub' });
      return { text: 'ok' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  return {
    dir,
    store,
    runtime,
    domains,
    captured,
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Phase 1: BOT systemSegments keep required & catalog skills in context tier ahead of volatile even when AGENTS.md contains Executor state marker', async () => {
  const h = setupPhase1Harness();
  try {
    const wsDir = join(h.dir, 'bot-ws');
    mkdirSync(wsDir, { recursive: true });
    // Intentionally include the old hardcoded marker inside AGENTS.md to prove zero string-surgery fragility.
    writeFileSync(
      join(wsDir, 'AGENTS.md'),
      '# Repo Instructions\n\nExecutor state: fake marker inside workspace instructions\nAlways run unit tests.\n',
      'utf8',
    );

    const skillDir = join(h.dir, 'req-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: Required Protocol\ndescription: Must be inlined in context tier.\n---\n# Required Protocol\nREQ_SKILL_BODY_99\n',
      'utf8',
    );
    const added = h.domains.handlers['skills.add']!({ path: skillDir }) as { id: string };

    const bot = h.domains.handlers['bots.save']!({
      name: 'Context Segment Bot',
      role: 'Architect',
      workspacePath: wsDir,
    }) as { id: string };
    h.domains.handlers['skills.bind']!({
      skillId: added.id,
      executor: { kind: 'bot', id: bot.id },
      required: true,
    });

    const sent = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-p1-bot',
      text: 'Hello structured context',
    }) as { runId: string };
    const run = await h.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    const prepared = h.captured.at(-1)!;
    assert.ok(prepared.systemSegments, 'BOT PreparedRun must carry structured systemSegments');

    // Exactly ONE role:'system' message — required skill no longer creates messages[1]
    const systemMessages = prepared.messages.filter((m) => m.role === 'system');
    assert.equal(systemMessages.length, 1);
    assert.equal(prepared.messages[1]?.role, 'user');

    // Required skill and catalog live inside context tier, strictly before volatile tier
    assert.ok(prepared.systemSegments.context.some((b) => b.source === 'skill_required'));
    assert.ok(prepared.systemSegments.context.some((b) => b.source === 'skill_catalog'));
    assert.ok(prepared.systemSegments.volatile.some((b) => b.source === 'runtime_state'));

    const rendered = renderSystemSegments(prepared.systemSegments);
    assert.equal(systemMessages[0]?.content, rendered);
    const agentsEnd = rendered.indexOf('Always run unit tests.');
    const requiredIdx = rendered.indexOf('REQ_SKILL_BODY_99');
    const catalogIdx = rendered.indexOf('Available local Skills');
    const runtimeStateIdx = rendered.lastIndexOf('Executor state: permissionPolicy=');
    assert.ok(agentsEnd > 0 && requiredIdx > agentsEnd, 'required skill must follow AGENTS.md intact');
    assert.ok(catalogIdx > requiredIdx, 'catalog must follow required skill');
    assert.ok(runtimeStateIdx > catalogIdx, 'volatile runtime_state must stay strictly after skills');

    const breakdown = computeSegmentTokenBreakdown(prepared.systemSegments, estimateTokens);
    assert.ok(breakdown.system > 0);
    assert.ok(breakdown.skills > 0);
    assert.equal(breakdown.total, breakdown.system + breakdown.skills + breakdown.memory + breakdown.compaction);
  } finally {
    await h.cleanup();
  }
});

test('Phase 1: Flow splitSystemSegmentsForCache keeps cacheablePrefix identical across runs while volatile tail varies', async () => {
  const h = setupPhase1Harness();
  try {
    const flow = h.domains.handlers['flows.save']!({
      name: 'Cache Split Flow',
      goal: 'Verify cacheablePrefix stability',
      steps: [{ id: 's1', title: 'Run step', kind: 'instruction', instruction: 'Summarize status.' }],
      output: 'Markdown summary',
      completion: 'Done',
    }) as { id: string };

    const r1 = h.domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-p1-flow-1' }) as { runId: string };
    await h.runtime.runs.wait(r1.runId);
    const r2 = h.domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-p1-flow-2' }) as { runId: string };
    await h.runtime.runs.wait(r2.runId);

    assert.equal(h.captured.length, 2);
    const seg1 = h.captured[0]!.systemSegments!;
    const seg2 = h.captured[1]!.systemSegments!;
    assert.ok(seg1 && seg2);

    const split1 = splitSystemSegmentsForCache(seg1);
    const split2 = splitSystemSegmentsForCache(seg2);
    assert.equal(
      split1.cacheablePrefix,
      split2.cacheablePrefix,
      'Stable+Context prefix must be byte-identical across runs',
    );
    assert.match(split1.volatileSuffix, /Host clock at run start:/);
    assert.match(split1.volatileSuffix, /Isolated run output directory:/);
    assert.notEqual(
      split1.volatileSuffix,
      split2.volatileSuffix,
      'Each Flow run has its own isolated output dir in volatile tier',
    );
  } finally {
    await h.cleanup();
  }
});

test('Phase 1: Group Chat uses assembleGroupSystemContext with systemSegments and aligned BOT metadata', async () => {
  const h = setupPhase1Harness();
  try {
    const wsDir = join(h.dir, 'group-bot-ws');
    mkdirSync(wsDir, { recursive: true });
    const botA = h.domains.handlers['bots.save']!({
      name: 'Alpha',
      role: 'Planner',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const botB = h.domains.handlers['bots.save']!({
      name: 'Beta',
      role: 'Reviewer',
    }) as { id: string };
    const group = h.domains.handlers['groupChats.save']!({
      name: 'Architecture Council',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
      defaultResponder: 'lead',
    }) as { id: string };
    const session = h.domains.handlers['groupChats.sessions.create']!({
      groupChatId: group.id,
      title: 'Design Sync',
    }) as { id: string };

    const sendRes = h.domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: session.id,
      requestId: 'req-p1-group',
      text: '@Alpha review context architecture',
    }) as { runIds?: string[]; runs?: Array<{ runId: string }> };
    const runId = sendRes.runIds?.[0] ?? sendRes.runs?.[0]?.runId;
    assert.ok(runId, 'expected group chat runId');
    const run = await h.runtime.runs.wait(runId);
    assert.equal(run.status, 'succeeded');

    const prepared = h.captured.at(-1)!;
    assert.ok(prepared.systemSegments, 'Group Chat PreparedRun must carry structured systemSegments');
    assert.ok(prepared.systemSegments.stable.some((b) => b.source === 'group_rules'));
    assert.ok(prepared.systemSegments.context.some((b) => b.source === 'workspace'));
    assert.ok(prepared.systemSegments.context.some((b) => b.source === 'skill_catalog'));
    assert.ok(prepared.systemSegments.volatile.some((b) => b.source === 'runtime_state'));

    const meta = prepared.metadata as Data;
    assert.equal(typeof meta.handoffSystem, 'string');
    assert.equal(typeof meta.capabilityFingerprint, 'string');
    assert.equal(meta.workspacePath, realpathSync(wsDir));
    assert.equal(meta.permissionPolicy, 'workspace_auto');
    assert.equal(typeof meta.allowShell, 'boolean');
    assert.equal(typeof meta.computerUseEnabled, 'boolean');
  } finally {
    await h.cleanup();
  }
});

test('Phase 1: inspectSessionContext aligns with window memory fitting, built-in system skills, and baseline eager tools', () => {
  const h = setupPhase1Harness();
  try {
    const bot = h.domains.handlers['bots.save']!({ name: 'Inspector Bot', role: 'Assistant' }) as { id: string };
    const breakdown = inspectSessionContext(h.store, {
      botId: bot.id,
      botName: 'Inspector Bot',
      botRole: 'Assistant',
      memories: [{ id: 'm1', text: 'Prefer concise technical answers.' }],
      messages: [{ id: 'u1', seq: 1, role: 'user', text: 'Hi', createdAt: Date.now() }],
    });
    assert.ok(breakdown.categories.system > 0);
    assert.ok(breakdown.categories.memory > 0);
    assert.ok(breakdown.categories.skills > 0, 'built-in system skills should be reflected in skills token estimate');
    assert.ok(
      breakdown.categories.tools >= 1000,
      'baseline eager built-in tools should be reflected in tools token estimate',
    );

    const block = renderTurnContextBlock([
      { kind: 'memory_delta', lines: ['<memory-delta>+ m1</memory-delta>'] },
      { kind: 'capability_delta', lines: ['Capability updated'] },
    ]);
    assert.equal(
      prependTurnContext('User ask', block),
      '<turn-context>\n<memory-delta>+ m1</memory-delta>\nCapability updated\n</turn-context>\n\nUser ask',
    );
    assert.equal(prependTurnContext('User ask', renderTurnContextBlock([])), 'User ask');
  } finally {
    void h.cleanup();
  }
});
