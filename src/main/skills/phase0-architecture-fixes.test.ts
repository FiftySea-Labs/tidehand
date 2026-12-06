import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Models, type PreparedRun } from '../../shared/host';
import { createDomains } from '../domains';
import { isSafeSshConfigOrPublicKeyPath, isSensitiveWorkspacePath } from '../policy/sensitive-paths';
import { redactInlineSecrets } from '../policy/redact';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { extractSkillMetadata, parseSkillFrontmatter } from './frontmatter';

function setupHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase0-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const executedPrompts: PreparedRun[] = [];
  let onExecute: ((execution: Execution, attemptId: string) => Promise<void>) | undefined;

  runtime.onAttention({
    onCreated(record) {
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']?.({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `allow-${current.id}`,
        decision: 'allow',
      });
    },
  });

  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root: dir,
    browserProfileRoot: dir,
  });

  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      executedPrompts.push(execution.prepared);
      const attemptId = execution.attempt({ model: 'stub' });
      if (onExecute) {
        await onExecute(execution, attemptId);
      }
      return { text: 'done' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  return {
    dir,
    store,
    runtime,
    domains,
    executedPrompts,
    setOnExecute(fn: ((execution: Execution, attemptId: string) => Promise<void>) | undefined) {
      onExecute = fn;
    },
    async waitRun(runId: string) {
      return runtime.runs.wait(runId);
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('B1: read_skill resolves built-in system:* skills cleanly and respects opt-out rules', async () => {
  const h = setupHarness();
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'System Skill Reader',
      role: 'Assistant',
    }) as { id: string };

    let readResult: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      readResult = (await execution.callTool(attemptId, 'call-read-sys', 'read_skill', {
        skillId: 'system:tidehand-skill-manager',
      })) as Data;
    });

    const submitted = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-b1-read',
      text: 'Inspect skill manager',
    }) as { runId: string };
    const run = await h.waitRun(submitted.runId);
    assert.equal(run.status, 'succeeded');

    const skill = readResult?.skill as Data;
    assert.equal(skill.id, 'system:tidehand-skill-manager');
    assert.equal(skill.origin, 'system');
    assert.equal(skill.readOnly, true);
    assert.equal(skill.activeForCurrentExecutor, true);
    assert.match(String(skill.content), /TideHand Skill Manager/i);

    // Opt out for this BOT; interactive owner inspection still works with activeForCurrentExecutor: false
    h.domains.handlers['skills.unbind']!({
      skillId: 'system:tidehand-skill-manager',
      executor: { kind: 'bot', id: bot.id },
    });
    let optedOutResult: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      optedOutResult = (await execution.callTool(attemptId, 'call-read-sys-opted-out', 'read_skill', {
        skillId: 'system:tidehand-skill-manager',
      })) as Data;
    });
    const submitted2 = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-b1-read-opted-out',
      text: 'Inspect opted out system skill',
    }) as { runId: string };
    const run2 = await h.waitRun(submitted2.runId);
    assert.equal(run2.status, 'succeeded');
    assert.equal((optedOutResult?.skill as Data | undefined)?.activeForCurrentExecutor, false);
  } finally {
    await h.cleanup();
  }
});

test('B2: app_settings_update(section="skills"), bind_skill, and controlActions.undo support system:* and ws:* skills', async () => {
  const h = setupHarness();
  try {
    const wsDir = join(h.dir, 'bot-ws');
    const wsSkillDir = join(wsDir, '.agents', 'skills', 'local-helper');
    mkdirSync(wsSkillDir, { recursive: true });
    writeFileSync(
      join(wsSkillDir, 'SKILL.md'),
      '---\nname: "Local Helper"\ndescription: |\n  Helps with local\n  workspace checks.\n---\n# Local Helper\nRun checks.\n',
      'utf8',
    );

    const bot = h.domains.handlers['bots.save']!({
      name: 'Skill Toggle Bot',
      role: 'Assistant',
      workspacePath: wsDir,
    }) as { id: string };
    const botSkillsRes = h.domains.handlers['skills.listForExecutor']!({
      executor: { kind: 'bot', id: bot.id },
    }) as { workspaceSkills?: Array<{ id: string }> };
    const wsSkillId = botSkillsRes.workspaceSkills?.[0]?.id;
    assert.ok(wsSkillId?.startsWith('ws:'), 'expected discovered workspace skill ID');

    let unbindSysRes: Data | undefined;
    let setEnabledSysError: unknown;
    let bindWsRes: Data | undefined;

    h.setOnExecute(async (execution, attemptId) => {
      unbindSysRes = (await execution.callTool(attemptId, 'call-unbind-sys', 'app_settings_update', {
        section: 'skills',
        patch: {
          skillId: 'system:tidehand-skill-manager',
          action: 'unbind',
        },
      })) as Data;

      try {
        await execution.callTool(attemptId, 'call-toggle-sys', 'app_settings_update', {
          section: 'skills',
          patch: {
            skillId: 'system:tidehand-skill-manager',
            action: 'set_enabled',
            enabled: false,
          },
        });
      } catch (error) {
        setEnabledSysError = error;
      }

      // Unbind and re-bind workspace skill via bind_skill
      await execution.callTool(attemptId, 'call-unbind-ws', 'bind_skill', {
        skillId: wsSkillId,
        target: { kind: 'bot', id: bot.id },
        bound: false,
      });
      bindWsRes = (await execution.callTool(attemptId, 'call-bind-ws', 'bind_skill', {
        skillId: wsSkillId,
        target: { kind: 'bot', id: bot.id },
        bound: true,
      })) as Data;
    });

    const submitted = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-b2',
      text: 'Toggle system and workspace skills',
    }) as { runId: string };
    const run = await h.waitRun(submitted.runId);
    assert.equal(run.status, 'succeeded');

    assert.equal(unbindSysRes?.ok, true);
    assert.equal(unbindSysRes?.skillId, 'system:tidehand-skill-manager');
    assert.ok(setEnabledSysError instanceof HostError);
    assert.equal((setEnabledSysError as HostError).code, 'SYSTEM_SKILL_READ_ONLY');
    assert.equal(bindWsRes?.ok, true);
    assert.equal(bindWsRes?.bound, true);

    // Undo the system skill unbind via controlActions.undo
    const controlActionId = String(unbindSysRes?.controlActionId ?? '');
    assert.ok(controlActionId, 'expected controlActionId for system skill unbind');
    const undone = h.domains.handlers['controlActions.undo']!({ id: controlActionId }) as Data;
    assert.equal(undone.ok, true);
    const optOuts = h.store.list('skill_optouts');
    assert.equal(
      optOuts.some((row) => row.id === `bot:${bot.id}:system:tidehand-skill-manager`),
      false,
    );
  } finally {
    await h.cleanup();
  }
});

test('B3: DAG Flow delivers required pinned skills into every DAG step system prompt', async () => {
  const h = setupHarness();
  try {
    const skillDir = join(h.dir, 'pinned-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: Pinned Compliance\ndescription: Must always be followed.\n---\n# Pinned Compliance\nALWAYS_INCLUDE_TOKEN_42\n',
      'utf8',
    );
    const registered = h.domains.handlers['skills.add']!({ path: skillDir }) as { id: string };

    const flow = h.domains.handlers['flows.save']!({
      name: 'DAG Required Skill Flow',
      goal: 'Verify required pinned skill reaches DAG steps',
      steps: [
        { id: 's1', title: 'Step One', kind: 'instruction', instruction: 'Do step one.' },
        { id: 's2', title: 'Step Two', kind: 'instruction', instruction: 'Do step two.' },
      ],
      edges: [{ id: 'e1', from: 's1', to: 's2' }],
      output: 'Summary',
      completion: 'Both steps done',
    }) as { id: string };
    h.domains.handlers['skills.bind']!({
      skillId: registered.id,
      executor: { kind: 'flow', id: flow.id },
      required: true,
    });

    h.setOnExecute(undefined);
    const started = h.domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-b3-dag',
    }) as { runId: string };
    const run = await h.waitRun(started.runId);
    assert.equal(run.status, 'succeeded');
    assert.equal(h.executedPrompts.length, 2);
    for (const stepPrepared of h.executedPrompts) {
      const systemText = stepPrepared.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      assert.match(systemText, /ALWAYS_INCLUDE_TOKEN_42/);
    }
  } finally {
    await h.cleanup();
  }
});

test('B4 & B5: mid-run create_skill and app_settings_update keep skillBindingDigest aligned and preserve system skills', async () => {
  const h = setupHarness();
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Midrun Skill Digest Bot',
      role: 'Assistant',
    }) as { id: string };

    // Pre-create an opt-out so naive capability_refs-only digest would diverge from computeSkillBindingDigest
    h.domains.handlers['skills.unbind']!({
      skillId: 'system:tidehand-theme-author',
      executor: { kind: 'bot', id: bot.id },
    });

    let secondCallSucceeded = false;
    let preservedSystemSkill = false;

    h.setOnExecute(async (execution, attemptId) => {
      await execution.callTool(attemptId, 'call-create-skill', 'create_skill', {
        slug: 'midrun-check-skill',
        name: 'Midrun Check Skill',
        content:
          '---\nname: Midrun Check Skill\ndescription: Created during a live turn.\n---\n# Midrun Check\nInstructions.',
      });

      // Immediately run another tool in the same turn; validatePrepared must NOT throw TOOL_GRANT_CHANGED
      await execution.callTool(attemptId, 'call-unbind-another', 'app_settings_update', {
        section: 'skills',
        patch: {
          skillId: 'system:tidehand-flow-author',
          action: 'unbind',
        },
      });
      secondCallSucceeded = true;

      const activeSkills = (execution.prepared.metadata?.skills ?? []) as Array<{ id: string }>;
      preservedSystemSkill = activeSkills.some((entry) => entry.id === 'system:tidehand-skill-manager');
    });

    const submitted = h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-b4-b5',
      text: 'Create skill and toggle another skill mid-run',
    }) as { runId: string };
    const run = await h.waitRun(submitted.runId);
    assert.equal(run.status, 'succeeded');
    assert.equal(secondCallSucceeded, true);
    assert.equal(preservedSystemSkill, true);
  } finally {
    await h.cleanup();
  }
});

test('Canonical leaf modules: frontmatter parser, inline secret redactor, and sensitive path policy', () => {
  const md = [
    '---',
    'name: "Quoted Skill Name"',
    'description: >-',
    '  First line of folded',
    '  YAML block description.',
    '---',
    '# Heading Fallback',
  ].join('\n');
  const parsed = parseSkillFrontmatter(md);
  assert.equal(parsed.name, 'Quoted Skill Name');
  assert.equal(parsed.description, 'First line of folded YAML block description.');

  const meta = extractSkillMetadata(md, '/tmp/fallback-dir', { maxDescriptionChars: 24 });
  assert.equal(meta.name, 'Quoted Skill Name');
  assert.ok(meta.description && meta.description.length <= 24 && meta.description.endsWith('…'));

  const redacted = redactInlineSecrets(
    'keys: sk-1234567890abcdef1234 ghp_1234567890123456789012 xoxb-123456789012 AIzaSyD12345678901234567890 Bearer eyJhbGciOiJIUzI1NiJ9.token',
  );
  assert.equal(redacted, 'keys: [redacted] [redacted] [redacted] [redacted] [redacted]');

  assert.equal(isSensitiveWorkspacePath('.ssh/id_ed25519'), true);
  assert.equal(isSensitiveWorkspacePath('src/app.ts'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/config'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/id_ed25519.pub'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/id_ed25519'), false);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/config.d/credentials.json'), false);
});
