import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type PreparedRun, type Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createControlActions } from './control-actions';
import { createFlows } from './flows';
import { createSkills } from './skills';
import { executeSkillRemoteTool, INSTALL_SKILL_SPEC, SEARCH_SKILL_REGISTRY_SPEC } from './skill-remote-tools';

function makeExecution(run: Run): Execution {
  return {
    run,
    prepared: { messages: [], tools: [], sessionMode: 'resume_owned', metadata: {} } as PreparedRun,
    signal: new AbortController().signal,
    attempt: () => 'att-remote-skill',
    delta: () => {},
    phase: () => {},
    callTool: async () => ({}),
    ask: async () => ({ decision: 'deny' }),
  };
}

test('S2.3: search_skill_registry & install_skill enforce owner-only access, mandatory F10 confirmation under trusted, and Undo recording', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-s2-remote-skill-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const controlActions = createControlActions(store);

  const mockFetch: typeof fetch = (async (input) => {
    const url = String(input);
    if (url.includes('skills.sh/api/search')) {
      return new Response(
        JSON.stringify({
          skills: [
            {
              id: 'acme/skills/release-helper',
              skillId: 'release-helper',
              name: 'Release Helper',
              source: 'acme/skills',
              installs: 420,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('raw.githubusercontent.com/acme/skills/')) {
      return new Response(
        '---\nname: Release Helper\ndescription: Automates changelog and release checklists.\n---\n\n# Release Helper\nRun release checks.\n',
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const flows = createFlows(store, runtime.runs);
  const skills = createSkills(store, flows, { dataRoot: dir, fetchImpl: mockFetch });
  try {
    store.put('bots', {
      id: 'bot-owner',
      name: 'Owner Bot',
      role: 'Helper',
      permissionPolicy: 'trusted',
      version: 1,
      archived: false,
    });

    const ownerRun: Run = {
      id: 'run-owner',
      request: {
        requestId: 'req-owner',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-owner' },
        target: { sessionId: 'sess-owner' },
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const ownerExec = makeExecution(ownerRun);

    // 1. search_skill_registry returns structured remote matches (and supports source='curated').
    const searchRes = (await executeSkillRemoteTool({
      store,
      dataRoot: dir,
      execution: ownerExec,
      name: SEARCH_SKILL_REGISTRY_SPEC.name,
      input: { query: 'release', source: 'skills.sh', limit: 5 },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      skills,
      fetchImpl: mockFetch,
      approve: async () => {
        throw new Error('search_skill_registry must not prompt');
      },
    })) as { total: number; items: Array<{ name: string; source: string }> };
    assert.ok(searchRes.total >= 1);
    assert.equal(searchRes.items[0]!.source, 'acme/skills');

    const curatedRes = (await executeSkillRemoteTool({
      store,
      dataRoot: dir,
      execution: ownerExec,
      name: SEARCH_SKILL_REGISTRY_SPEC.name,
      input: { query: 'pdf', source: 'curated', limit: 5 },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      skills,
      approve: async () => {},
    })) as { total: number; items: Array<{ sourceKind: string; name: string }> };
    assert.ok(curatedRes.total >= 1);
    assert.equal(curatedRes.items[0]!.sourceKind, 'curated');

    // 2. Non-owner run is hard-blocked from remote skill tools.
    await assert.rejects(
      executeSkillRemoteTool({
        store,
        dataRoot: dir,
        execution: ownerExec,
        name: SEARCH_SKILL_REGISTRY_SPEC.name,
        input: { query: 'release' },
        intent: () => {},
        nonOwnerRun: true,
        directApplyAllowed: false,
        trustedAutoApprove: false,
        skills,
        approve: async () => {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 3. install_skill prompts for F10 confirmation under workspace_auto (trustedAutoApprove=false),
    // and auto-allows under owner trustedAutoApprove=true.
    const approvals: Array<{ toolName: string; preview: Data; destructive?: boolean }> = [];
    const installRes = (await executeSkillRemoteTool({
      store,
      dataRoot: dir,
      execution: ownerExec,
      name: INSTALL_SKILL_SPEC.name,
      input: {
        sourceKind: 'skills.sh',
        source: 'acme/skills',
        skillId: 'release-helper',
        bindToCurrentBot: true,
      },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: false,
      skills,
      fetchImpl: mockFetch,
      approve: async (toolName, preview, options) => {
        approvals.push({ toolName, preview, destructive: options?.destructive });
      },
      recordControlAction: (entry) => controlActions.record(entry),
    })) as { installed: boolean; updatedSelf: boolean; skillId: string; name: string; controlActionId?: string };

    assert.equal(approvals.length, 1, 'install_skill must require confirmation under workspace_auto');
    assert.equal(approvals[0]!.destructive, true);
    assert.equal(typeof approvals[0]!.preview.contentDigest, 'string');
    assert.match(String(approvals[0]!.preview.previewExcerpt ?? ''), /Automates changelog/);
    assert.equal(installRes.installed, true);
    assert.equal(installRes.updatedSelf, true);
    assert.equal(installRes.name, 'Release Helper');
    assert.ok(installRes.controlActionId);

    const stored = store.get<Item & { name: string }>('skills', installRes.skillId);
    assert.equal(stored?.name, 'Release Helper');

    // 4. Re-installing an already-installed managed slug fails with SKILL_ALREADY_EXISTS so
    // Undo can never delete a pre-existing Skill.
    await assert.rejects(
      executeSkillRemoteTool({
        store,
        dataRoot: dir,
        execution: ownerExec,
        name: INSTALL_SKILL_SPEC.name,
        input: {
          sourceKind: 'skills.sh',
          source: 'acme/skills',
          skillId: 'release-helper',
        },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: true,
        skills,
        fetchImpl: mockFetch,
        approve: async () => {
          throw new Error('must reject SKILL_ALREADY_EXISTS before prompting');
        },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_ALREADY_EXISTS',
    );

    // 5. GitHub install pre-flights preview + companion files and honors bindToCurrentBot=false opt-out.
    const ghFetch: typeof fetch = (async (input) => {
      const url = String(input);
      if (url === 'https://raw.githubusercontent.com/acme/tools/main/lint-bot/SKILL.md') {
        return new Response('# Lint Bot\nChecks lint rules.', { status: 200 });
      }
      if (url.includes('api.github.com/repos/acme/tools/git/trees/main')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'lint-bot/SKILL.md', type: 'blob', size: 30 },
              { path: 'lint-bot/references/rules.md', type: 'blob', size: 20 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://raw.githubusercontent.com/acme/tools/main/lint-bot/references/rules.md') {
        return new Response('Rule 1: Keep diffs minimal.', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const ghSkills = createSkills(store, flows, { dataRoot: dir, fetchImpl: ghFetch });
    try {
      const ghRes = (await executeSkillRemoteTool({
        store,
        dataRoot: dir,
        execution: ownerExec,
        name: INSTALL_SKILL_SPEC.name,
        input: {
          sourceKind: 'github',
          source: 'acme/tools/lint-bot',
          bindToCurrentBot: false,
        },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: false,
        trustedAutoApprove: false,
        skills: ghSkills,
        fetchImpl: ghFetch,
        approve: async (toolName, preview, options) => {
          approvals.push({ toolName, preview, destructive: options?.destructive });
        },
      })) as { installed: boolean; updatedSelf: boolean; skillId: string; companionFiles?: string[] };
      assert.equal(approvals.length, 2);
      assert.match(String(approvals[1]!.preview.previewExcerpt ?? ''), /Checks lint rules/);
      assert.deepEqual(approvals[1]!.preview.companionFiles, ['references/rules.md']);
      assert.equal(ghRes.installed, true);
      assert.equal(ghRes.updatedSelf, false);
      assert.equal(
        ghSkills.isOptedOut({ kind: 'bot', id: 'bot-owner' }, ghRes.skillId),
        true,
        'bindToCurrentBot=false must explicitly opt out the caller BOT',
      );
    } finally {
      ghSkills.close();
    }

    // 6. Tainted BOT memory blocks remote Skill installation.
    store.put('memory_candidates', {
      id: 'cand-taint-1',
      botId: 'bot-owner',
      status: 'pending',
      nonOwnerOrigin: true,
      createdAt: Date.now(),
    });
    await assert.rejects(
      executeSkillRemoteTool({
        store,
        dataRoot: dir,
        execution: ownerExec,
        name: INSTALL_SKILL_SPEC.name,
        input: { sourceKind: 'github', source: 'acme/another-repo' },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: true,
        skills,
        fetchImpl: mockFetch,
        approve: async () => {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_MEMORY_TAINTED',
    );
  } finally {
    skills.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
