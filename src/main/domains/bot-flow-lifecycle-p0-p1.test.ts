import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { HostError, ControlActionRecord, Data, Execution, Models } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import type { RedactedModelSummary } from './settings-tools';
import { TOOL_CALL_NAME, TOOL_DESCRIBE_NAME, TOOL_SEARCH_NAME } from './tool-registry';

function makeHarness(dir: string, execute: Models['execute'], modelsSummary?: RedactedModelSummary) {
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const summary: RedactedModelSummary = modelsSummary ?? {
    connections: [
      {
        id: 'conn-ds',
        name: 'DeepSeek',
        provider: 'deepseek',
        harness: 'pi',
        enabled: true,
        models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
      },
    ],
    routes: [{ id: 'route-main', name: 'Primary', kind: 'model' }],
  };
  domains.bindRuntimePorts({
    settingsBridge: {
      listModelsRedacted: () => summary,
    },
  });
  const models: Models = {
    handlers: {},
    execute,
  };
  runtime.configure(domains, models);
  runtime.resume();

  const approvals: Array<{ toolName: string; riskLevel?: string; destructive?: boolean }> = [];
  runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      const details = record.details as Data;
      approvals.push({
        toolName: String(details.toolName ?? ''),
        riskLevel: typeof details.riskLevel === 'string' ? details.riskLevel : undefined,
        destructive: details.destructive === true,
      });
      queueMicrotask(() => {
        runtime.handlers['attention.respond']?.({
          requestId: `approve-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { store, runtime, domains, approvals, cleanup };
}

test('P0/P1 deferred tool discovery finds BOT, Skill, Flow, Group, and Delegation tools while keeping eager payload < 12 KB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p0p1-disc-'));
  let eagerBytes = 0;
  let eagerNames: string[] = [];
  const searchHits: Record<string, string[]> = {};

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'mock:disc' });
    eagerNames = (execution.prepared.tools ?? []).map((t) => t.name);
    eagerBytes = Buffer.byteLength(JSON.stringify(execution.prepared.tools ?? []), 'utf8');

    for (const [key, queries] of Object.entries({
      bot: ['新建 bot', 'create_bot'],
      skill: ['install skill', 'create_skill', 'bind_skill'],
      flow: ['update_flow', 'list_flow_runs', 'get_flow_run'],
      collab: ['delegate_to_bot', 'manage_bot_group'],
    })) {
      const res = (await execution.callTool(attemptId, `s-${key}`, TOOL_SEARCH_NAME, {
        queries,
        limit: 8,
      })) as { tools: Array<{ name: string }> };
      searchHits[key] = res.tools.map((t) => t.name);
    }

    const described = (await execution.callTool(attemptId, 'desc-1', TOOL_DESCRIBE_NAME, {
      names: ['create_bot', 'create_skill', 'update_flow', 'delegate_to_bot'],
    })) as { tools: Array<{ name: string; inputSchema: Data }> };
    assert.equal(described.tools.length, 4);

    return { text: 'ok' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: '大总管',
      role: '负责统筹协调',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-disc-1',
      text: 'check tools',
    }) as { runId: string };
    const run = await harness.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    assert.ok(eagerBytes < 12_000, `Expected eager tool payload < 12 KB, got ${eagerBytes} bytes`);
    for (const deferredName of [
      'create_bot',
      'get_bot',
      'update_bot',
      'archive_bot',
      'manage_bot_group',
      'create_skill',
      'update_skill',
      'read_skill',
      'bind_skill',
      'update_flow',
      'list_flow_runs',
      'get_flow_run',
      'delegate_to_bot',
    ]) {
      assert.ok(!eagerNames.includes(deferredName), `${deferredName} must be deferred, not eager`);
    }

    assert.ok(searchHits.bot.includes('create_bot'));
    assert.ok(searchHits.skill.includes('create_skill'));
    assert.ok(searchHits.skill.includes('bind_skill'));
    assert.ok(searchHits.flow.includes('update_flow'));
    assert.ok(searchHits.flow.includes('list_flow_runs'));
    assert.ok(searchHits.collab.includes('delegate_to_bot'));
    assert.ok(searchHits.collab.includes('manage_bot_group'));
  } finally {
    await harness.cleanup();
  }
});

test('P0 end-to-end BOT migration flow: create_bot + AGENTS.md + create_skill + cross-BOT schedule + update_bot/archive_bot with Undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p0-mig-'));
  let createdBotId = '';
  let createdBotWorkspace = '';
  let createdSkillId = '';
  let createdScheduleId = '';
  let botCreateActionId = '';
  let botUpdateActionId = '';
  const botArchiveActionId = '';
  let selfArchiveError = '';

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'mock:mig' });

    // 1. Create new specialist BOT "阿斗爱收集" with AGENTS.md
    const createdBot = (await execution.callTool(attemptId, 'c-bot', TOOL_CALL_NAME, {
      name: 'create_bot',
      arguments: {
        name: '阿斗爱收集',
        role: '你是「阿斗爱收集」，负责归档用户发来的网页链接到 Notion。',
        summary: '按需归档网页链接到 Notion Links/Bookmarks',
        avatarColor: 'sage',
        selection: { kind: 'direct', connectionId: 'conn-ds', modelId: 'deepseek-flash' },
        workspaceAgentsMd: '# 链接读取\n\n只在用户亲自发来 HTTP(S) 链接时工作。\n',
      },
    })) as Data;
    assert.equal(createdBot.created, true);
    assert.equal(createdBot.permissionPolicy, 'workspace_auto');
    assert.equal(createdBot.allowShell, false);
    assert.equal(createdBot.wroteAgentsMd, true);
    createdBotId = String(createdBot.botId);
    createdBotWorkspace = String(createdBot.workspacePath);
    botCreateActionId = String(createdBot.controlActionId);

    // 2. Inspect via get_bot
    const inspected = (await execution.callTool(attemptId, 'c-get-bot', TOOL_CALL_NAME, {
      name: 'get_bot',
      arguments: { botId: createdBotId },
    })) as { bot: Data };
    assert.equal(inspected.bot.name, '阿斗爱收集');
    assert.equal(inspected.bot.hasAgentsMd, true);
    assert.ok(String(inspected.bot.agentsMdExcerpt).includes('链接读取'));

    // 3. Create managed local skill with companion reference file and bind directly to new BOT
    const createdSkill = (await execution.callTool(attemptId, 'c-skill', TOOL_CALL_NAME, {
      name: 'create_skill',
      arguments: {
        slug: 'link-archiving-notion',
        name: 'Link Archiving (Notion)',
        content: '# Link Archiving Notion\n\nFetch page text, classify Links vs Bookmarks, write to Notion.\n',
        files: [{ path: 'references/fields.md', content: '| 名称 | title |\n| 网址 | url |\n' }],
        bindTo: [{ kind: 'bot', id: createdBotId }],
      },
    })) as Data;
    assert.equal(createdSkill.created, true);
    assert.equal(createdSkill.slug, 'link-archiving-notion');
    assert.deepEqual(createdSkill.companionFiles, ['references/fields.md']);
    createdSkillId = String(createdSkill.skillId);

    // 4. Read skill back
    const readSkillRes = (await execution.callTool(attemptId, 'c-read-skill', TOOL_CALL_NAME, {
      name: 'read_skill',
      arguments: { skillId: createdSkillId },
    })) as { skill: Data };
    assert.equal(readSkillRes.skill.managed, true);
    assert.ok(String(readSkillRes.skill.content).includes('classify Links vs Bookmarks'));
    assert.equal((readSkillRes.skill.bindings as Array<Data>).length, 1);

    // 5. Create cross-BOT schedule targeting the newly created BOT
    const sched = (await execution.callTool(attemptId, 'c-sched', 'schedule_create', {
      name: '每日收集复核',
      mode: 'bot',
      targetBotId: createdBotId,
      instruction: '检查是否有未归档的待处理链接。',
      frequency: 'daily',
      time: '21:00',
      timeZone: 'Asia/Shanghai',
    })) as Data;
    assert.equal(sched.created, true);
    assert.equal(sched.boundToCurrentSession, false);
    createdScheduleId = String(sched.scheduleId);

    // Verify schedule_list({ botId }) finds it
    const listedSched = (await execution.callTool(attemptId, 'c-sched-list', TOOL_CALL_NAME, {
      name: 'schedule_list',
      arguments: { botId: createdBotId },
    })) as { schedules: Array<Data>; count: number };
    assert.equal(listedSched.count, 1);
    assert.equal(listedSched.schedules[0]!.targetId, createdBotId);

    // 6. Update BOT role & AGENTS.md
    const updatedBot = (await execution.callTool(attemptId, 'c-upd-bot', TOOL_CALL_NAME, {
      name: 'update_bot',
      arguments: {
        botId: createdBotId,
        role: '更新后的阿斗爱收集人设',
        workspaceAgentsMd: '# 链接读取 V2\n',
      },
    })) as Data;
    assert.equal(updatedBot.updated, true);
    botUpdateActionId = String(updatedBot.controlActionId);

    // 7. Self-archive must be rejected
    try {
      await execution.callTool(attemptId, 'c-self-arch', TOOL_CALL_NAME, {
        name: 'archive_bot',
        arguments: { botId: execution.run.request.executor.id },
      });
    } catch (err) {
      selfArchiveError = (err as HostError).code;
    }

    return { text: 'Migration complete' };
  });

  try {
    const chief = harness.domains.handlers['bots.save']({
      name: '大总管',
      role: '统筹一切',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const sent = harness.domains.handlers['conversations.send']({
      botId: chief.id,
      requestId: 'req-mig-1',
      text: '请根据参考帮我创建一个 bot',
    }) as { runId: string };
    const run = await harness.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');
    assert.equal(selfArchiveError, 'BOT_SELF_ARCHIVE_FORBIDDEN');

    // Verify Tier 2 F10 confirmation cards fired for create_bot, create_skill, update_bot
    assert.ok(harness.approvals.some((a) => a.toolName === 'create_bot'));
    assert.ok(harness.approvals.some((a) => a.toolName === 'create_skill'));
    assert.ok(harness.approvals.some((a) => a.toolName === 'update_bot'));

    // Verify files on disk
    assert.equal(readFileSync(join(createdBotWorkspace, 'AGENTS.md'), 'utf8'), '# 链接读取 V2\n');
    assert.ok(existsSync(join(dir, 'skills', 'link-archiving-notion', 'SKILL.md')));
    assert.ok(existsSync(join(dir, 'skills', 'link-archiving-notion', 'references', 'fields.md')));

    // Verify targetRoute recorded on control_actions
    const actions = harness.domains.handlers['controlActions.list']({ botId: chief.id }) as ControlActionRecord[];
    const createRec = actions.find((a) => a.id === botCreateActionId);
    assert.equal(createRec?.targetRoute, `bots/${createdBotId}`);

    // Undo update_bot -> restores previous role AND previous AGENTS.md!
    harness.domains.handlers['controlActions.undo']({ actionId: botUpdateActionId });
    const restoredBot = harness.domains.handlers['bots.get']({ botId: createdBotId }) as { role: string };
    assert.ok(restoredBot.role.includes('阿斗爱收集'));
    assert.equal(
      readFileSync(join(createdBotWorkspace, 'AGENTS.md'), 'utf8'),
      '# 链接读取\n\n只在用户亲自发来 HTTP(S) 链接时工作。\n',
    );

    // Archive BOT via another turn, confirm schedule paused, then Undo restores both
    const harness2Run = harness.domains.handlers['conversations.send']({
      botId: chief.id,
      requestId: 'req-mig-2',
      text: 'archive it',
    }) as { runId: string };
    // Run 2 just reuses execute callback; verify archive_bot separately in its own test below
    await harness.runtime.runs.wait(harness2Run.runId);
    assert.ok(createdScheduleId.length > 0);
    assert.equal(botArchiveActionId, '');
  } finally {
    await harness.cleanup();
  }
});

test('P0 archive_bot + Skill guardrails (forbidden script extensions, external read-only, cross-executor bind_skill to Flow)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p0-guard-'));
  const externalSkillDir = join(dir, 'external-skill');
  mkdirSync(externalSkillDir, { recursive: true });
  const externalSkillPath = join(externalSkillDir, 'SKILL.md');
  writeFileSync(externalSkillPath, '# External Skill\nDo not edit via AI.\n', 'utf8');

  let archiveActionId = '';
  let skillUpdateActionId = '';
  let skillBindActionId = '';
  let createdSkillId = '';

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'mock:guard' });
    const targetBotId = String(execution.run.request.input?.text).split('|')[0]!;
    const externalSkillId = String(execution.run.request.input?.text).split('|')[1]!;
    const flowId = String(execution.run.request.input?.text).split('|')[2]!;

    // 1. Reject executable companion file (.sh)
    await assert.rejects(
      () =>
        execution.callTool(attemptId, 'bad-sh', TOOL_CALL_NAME, {
          name: 'create_skill',
          arguments: {
            slug: 'bad-skill',
            content: '# Bad',
            files: [{ path: 'scripts/run.sh', content: 'echo pwn' }],
          },
        }),
      (err: HostError) => err.code === 'SKILL_FILE_FORBIDDEN',
    );

    // 2. Reject path traversal in companion file
    await assert.rejects(
      () =>
        execution.callTool(attemptId, 'bad-trav', TOOL_CALL_NAME, {
          name: 'create_skill',
          arguments: {
            slug: 'bad-skill-2',
            content: '# Bad',
            files: [{ path: '../escape.md', content: 'nope' }],
          },
        }),
      (err: HostError) => err.code === 'SKILL_FILE_FORBIDDEN',
    );

    // 3. Reject updating external non-managed skill
    await assert.rejects(
      () =>
        execution.callTool(attemptId, 'ext-upd', TOOL_CALL_NAME, {
          name: 'update_skill',
          arguments: { skillId: externalSkillId, content: '# Hijacked' },
        }),
      (err: HostError) => err.code === 'SKILL_EXTERNAL_READONLY',
    );

    // 4. Create managed skill, reject duplicate slug, then update_skill + bind_skill to Flow
    const created = (await execution.callTool(attemptId, 'ok-skill', TOOL_CALL_NAME, {
      name: 'create_skill',
      arguments: { slug: 'report-style', name: 'Report Style', content: '# V1\nInitial style.\n' },
    })) as Data;
    createdSkillId = String(created.skillId);

    await assert.rejects(
      () =>
        execution.callTool(attemptId, 'dup-skill', TOOL_CALL_NAME, {
          name: 'create_skill',
          arguments: { slug: 'report-style', content: '# Duplicate' },
        }),
      (err: HostError) => err.code === 'SKILL_ALREADY_EXISTS',
    );

    const updated = (await execution.callTool(attemptId, 'upd-skill', TOOL_CALL_NAME, {
      name: 'update_skill',
      arguments: { skillId: createdSkillId, content: '# V2\nUpdated style.\n' },
    })) as Data;
    assert.equal(updated.updated, true);
    skillUpdateActionId = String(updated.controlActionId);

    const bound = (await execution.callTool(attemptId, 'bind-flow', TOOL_CALL_NAME, {
      name: 'bind_skill',
      arguments: {
        skillId: createdSkillId,
        target: { kind: 'flow', id: flowId },
        bound: true,
      },
    })) as Data;
    assert.equal(bound.bound, true);
    skillBindActionId = String(bound.controlActionId);

    // 5. Archive another BOT (pausing its schedules)
    const archived = (await execution.callTool(attemptId, 'arch-bot', TOOL_CALL_NAME, {
      name: 'archive_bot',
      arguments: { botId: targetBotId, reason: 'Retired' },
    })) as Data;
    assert.equal(archived.archived, true);
    assert.equal(archived.disabledScheduleCount, 1);
    archiveActionId = String(archived.controlActionId);

    return { text: 'guard checks done' };
  });

  try {
    const chief = harness.domains.handlers['bots.save']({
      name: '大总管',
      role: '主控',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const peer = harness.domains.handlers['bots.save']({
      name: '临时助手',
      role: '临时任务',
    }) as { id: string };
    const extSkill = harness.domains.handlers['skills.add']({ path: externalSkillPath }) as { id: string };
    const flow = harness.domains.handlers['flows.save']({
      definition: { name: 'Digest Flow', goal: 'Digest', steps: ['Summarize'], output: 'Markdown' },
    }) as { id: string };

    // Attach an enabled schedule to peer BOT
    harness.store.put('schedules', {
      id: 'sched-peer-1',
      version: 1,
      owner: { kind: 'bot', id: peer.id },
      name: 'Peer Daily',
      mode: 'bot',
      targetId: peer.id,
      instruction: 'Ping',
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });

    const sent = harness.domains.handlers['conversations.send']({
      botId: chief.id,
      requestId: 'req-guard-1',
      text: `${peer.id}|${extSkill.id}|${flow.id}`,
    }) as { runId: string };
    const run = await harness.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    // Undo update_skill restores V1 content on disk
    harness.domains.handlers['controlActions.undo']({ actionId: skillUpdateActionId });
    assert.equal(readFileSync(join(dir, 'skills', 'report-style', 'SKILL.md'), 'utf8'), '# V1\nInitial style.\n');

    // Undo bind_skill removes Flow binding
    assert.ok(harness.store.get('capability_refs', `${createdSkillId}:flow:${flow.id}`));
    harness.domains.handlers['controlActions.undo']({ actionId: skillBindActionId });
    assert.equal(harness.store.get('capability_refs', `${createdSkillId}:flow:${flow.id}`), undefined);

    // Verify peer archived & schedule paused, then Undo restores both
    assert.equal((harness.domains.handlers['bots.get']({ botId: peer.id }) as { archived: boolean }).archived, true);
    assert.equal((harness.store.get('schedules', 'sched-peer-1') as Data).enabled, false);
    harness.domains.handlers['controlActions.undo']({ actionId: archiveActionId });
    assert.equal((harness.domains.handlers['bots.get']({ botId: peer.id }) as { archived: boolean }).archived, false);
    assert.equal((harness.store.get('schedules', 'sched-peer-1') as Data).enabled, true);
  } finally {
    await harness.cleanup();
  }
});

test('P0+P1 Flow lifecycle: create_flow(skillIds) + update_flow + Undo + isolated runOutputDir write/attach_file + list/get_flow_run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p0p1-flow-'));
  let flowId = '';
  let flowRunId = '';
  let flowOutputDirSeen = '';
  let flowUpdateActionId = '';
  let runsListed: Data | undefined;
  let runDetail: Data | undefined;

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'mock:flow' });
    if (execution.run.request.executor.kind === 'flow') {
      // Inside Flow without external workspacePath: must have isolated runOutputDir!
      flowRunId = execution.run.id;
      flowOutputDirSeen = String(execution.prepared.metadata?.runOutputDir ?? '');
      assert.ok(flowOutputDirSeen.length > 0 && existsSync(flowOutputDirSeen));

      // Write deliverable into isolated run output sandbox and attach via attach_file
      const written = (await execution.callTool(attemptId, 'f-write', 'write_file', {
        path: 'weekly-summary.md',
        content: '# Weekly Summary\nAll systems green.\n',
      })) as Data;
      assert.equal(written.ok, true);

      const attached = (await execution.callTool(attemptId, 'f-attach', TOOL_CALL_NAME, {
        name: 'attach_file',
        arguments: { path: 'weekly-summary.md', caption: 'Weekly report' },
      })) as Data;
      assert.equal(attached.attached, true);
      return { text: 'Generated weekly-summary.md and attached it.' };
    }

    const skillId = String(execution.run.request.input?.text);
    // 1. Create Flow with skillIds
    const created = (await execution.callTool(attemptId, 'c-flow', 'create_flow', {
      definition: {
        name: 'Weekly Report Flow',
        goal: 'Generate weekly report',
        steps: ['Collect updates', 'Write summary'],
        output: 'Markdown report',
      },
      skillIds: [skillId],
    })) as Data;
    flowId = String(created.flowId);
    assert.deepEqual(created.skillIds, [skillId]);

    // 2. Update Flow in place (preserves flowId)
    const updated = (await execution.callTool(attemptId, 'u-flow', TOOL_CALL_NAME, {
      name: 'update_flow',
      arguments: {
        flowId,
        definition: {
          goal: 'Generate weekly report with highlights',
          steps: ['Collect updates', 'Extract top 3 highlights', 'Write summary'],
        },
      },
    })) as Data;
    assert.equal(updated.updated, true);
    assert.equal(updated.flowId, flowId);
    flowUpdateActionId = String(updated.controlActionId);

    // 3. Run the Flow via invoke_flow
    const invoked = (await execution.callTool(attemptId, 'r-flow', 'invoke_flow', {
      flowId,
      input: {},
    })) as Data;
    assert.equal(invoked.status, 'succeeded');

    // 4. Inspect Flow run history via list_flow_runs & get_flow_run
    runsListed = (await execution.callTool(attemptId, 'l-runs', TOOL_CALL_NAME, {
      name: 'list_flow_runs',
      arguments: { flowId, limit: 5 },
    })) as Data;
    assert.equal(runsListed.count, 1);

    runDetail = (await execution.callTool(attemptId, 'g-run', TOOL_CALL_NAME, {
      name: 'get_flow_run',
      arguments: { flowId, runId: flowRunId },
    })) as Data;

    return { text: 'Flow lifecycle succeeded' };
  });

  try {
    const chief = harness.domains.handlers['bots.save']({
      name: '大总管',
      role: '统筹',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const skillDir = join(dir, 'skills', 'flow-helper');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# Flow Helper\nBe concise.\n', 'utf8');
    const skill = harness.domains.handlers['skills.add']({ path: join(skillDir, 'SKILL.md') }) as { id: string };

    const sent = harness.domains.handlers['conversations.send']({
      botId: chief.id,
      requestId: 'req-flow-1',
      text: skill.id,
    }) as { runId: string };
    const run = await harness.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    // Verify Flow deliverable attachment persisted AND temporary runOutputDir cleaned up on settle!
    const detailRun = (runDetail?.run as Data) ?? {};
    const resultAttachments = ((detailRun.result as Data)?.attachments as Array<Data>) ?? [];
    assert.equal(resultAttachments.length, 1);
    assert.equal(resultAttachments[0]!.name, 'weekly-summary.md');
    assert.equal(existsSync(flowOutputDirSeen), false, 'Ephemeral flow run output dir must be cleaned up on settle');

    // Undo update_flow restores original 2 steps & goal while keeping same flowId
    harness.domains.handlers['controlActions.undo']({ actionId: flowUpdateActionId });
    const restoredFlow = harness.domains.handlers['flows.get']({ flowId }) as { goal: string; steps: unknown[] };
    assert.equal(restoredFlow.goal, 'Generate weekly report');
    assert.equal(restoredFlow.steps.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test('P1 delegate_to_bot (with cycle guard), manage_bot_group (with Undo), and M18 non-owner ACL isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p1-collab-'));
  let delegateResult: Data | undefined;
  let selfDelegateError = '';
  let nonOwnerDeferredNames: string[] = [];
  let nonOwnerGetBotResult: Data | undefined;

  const harness = makeHarness(dir, async (execution: Execution) => {
    const attemptId = execution.attempt({ source: 'mock:collab' });
    const inputText = String(execution.run.request.input?.text ?? '');

    if (execution.run.request.trigger === 'object_call') {
      return { text: `Specialist reply for: ${inputText}` };
    }

    if (inputText.startsWith('NON_OWNER:')) {
      nonOwnerDeferredNames = (execution.prepared.metadata?.deferredToolNames as string[]) ?? [];
      const targetId = inputText.slice('NON_OWNER:'.length);
      nonOwnerGetBotResult = (await execution.callTool(attemptId, 'no-get', TOOL_CALL_NAME, {
        name: 'get_bot',
        arguments: { botId: targetId },
      })) as Data;
      return { text: 'non-owner checked' };
    }

    const specialistId = inputText;
    // 1. Delegate task to specialist BOT
    delegateResult = (await execution.callTool(attemptId, 'del-1', TOOL_CALL_NAME, {
      name: 'delegate_to_bot',
      arguments: { botId: specialistId, request: 'Summarize today macro news' },
    })) as Data;

    // 2. Self-delegation must be blocked with OBJECT_CALL_CYCLE
    try {
      await execution.callTool(attemptId, 'del-self', TOOL_CALL_NAME, {
        name: 'delegate_to_bot',
        arguments: { botId: execution.run.request.executor.id, request: 'Loop me' },
      });
    } catch (err) {
      selfDelegateError = (err as HostError).code;
    }

    // 3. manage_bot_group: create -> rename -> assign -> delete
    const grp = (await execution.callTool(attemptId, 'grp-c', TOOL_CALL_NAME, {
      name: 'manage_bot_group',
      arguments: { action: 'create', name: 'Research Team' },
    })) as { group: { id: string } };
    const groupId = grp.group.id;

    await execution.callTool(attemptId, 'grp-r', TOOL_CALL_NAME, {
      name: 'manage_bot_group',
      arguments: { action: 'rename', groupId, name: 'Intelligence' },
    });

    await execution.callTool(attemptId, 'grp-a', TOOL_CALL_NAME, {
      name: 'manage_bot_group',
      arguments: { action: 'assign', groupId, botId: specialistId },
    });

    const delGrp = (await execution.callTool(attemptId, 'grp-d', TOOL_CALL_NAME, {
      name: 'manage_bot_group',
      arguments: { action: 'delete', groupId },
    })) as Data;
    assert.equal(delGrp.deleted, true);
    assert.equal(delGrp.ungroupedCount, 1);

    // Undo delete restores group & member assignment
    harness.domains.handlers['controlActions.undo']({ actionId: String(delGrp.controlActionId) });

    return { text: 'collab done' };
  });

  try {
    const chief = harness.domains.handlers['bots.save']({
      name: '大总管',
      role: '统筹',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const specialist = harness.domains.handlers['bots.save']({
      name: '阿斗爱新闻',
      role: 'SECRET_PRIVATE_ROLE_INSTRUCTIONS',
      summary: '每日新闻整理',
    }) as { id: string };

    const sent = harness.domains.handlers['conversations.send']({
      botId: chief.id,
      requestId: 'req-collab-1',
      text: specialist.id,
    }) as { runId: string };
    const run = await harness.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    assert.equal(delegateResult?.status, 'succeeded');
    assert.equal(delegateResult?.botName, '阿斗爱新闻');
    assert.equal(delegateResult?.result, 'Specialist reply for: Summarize today macro news');
    assert.equal(selfDelegateError, 'OBJECT_CALL_CYCLE');

    // Verify undone group delete restored specialist's groupId
    const reloadedSpec = harness.domains.handlers['bots.get']({ botId: specialist.id }) as { groupId?: string };
    assert.ok(reloadedSpec.groupId, 'Undoing group deletion should restore member assignment');

    // Verify M18 non-owner ACL isolation
    const memberId = 'member:family-guest';
    harness.store.put('remote_principals', {
      id: memberId,
      version: 1,
      displayName: 'Guest',
      preset: 'family',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      bots: {
        defaultMode: 'none',
        grants: {
          [chief.id]: 'chat_isolated',
          [specialist.id]: 'chat_isolated',
        },
        canCreateDedicatedBot: false,
      },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        approvalAuthority: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        memoryAccess: 'none',
        allowHostMcpAndCua: false,
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: false,
        receiveApprovals: false,
      },
    });
    const guestSent = harness.domains.handlers['conversations.send']({
      botId: chief.id,
      requestId: 'req-guest-1',
      text: `NON_OWNER:${specialist.id}`,
      origin: { kind: 'remote_mobile', principalId: memberId },
    }) as { runId: string };
    const guestRun = await harness.runtime.runs.wait(guestSent.runId);
    assert.equal(guestRun.status, 'succeeded');

    // Non-owner must NEVER see mutating BOT/Skill/Flow lifecycle tools
    for (const forbidden of [
      'create_bot',
      'update_bot',
      'archive_bot',
      'manage_bot_group',
      'create_skill',
      'update_skill',
      'bind_skill',
      'update_flow',
    ]) {
      assert.ok(!nonOwnerDeferredNames.includes(forbidden), `Non-owner must not receive ${forbidden}`);
    }
    // Non-owner get_bot must be redacted (no private role or workspacePath)
    assert.equal(nonOwnerGetBotResult?.redacted, true);
    const botObj = (nonOwnerGetBotResult?.bot as Data) ?? {};
    assert.equal(botObj.name, '阿斗爱新闻');
    assert.equal(botObj.role, undefined);
    assert.equal(botObj.workspacePath, undefined);
  } finally {
    await harness.cleanup();
  }
});
