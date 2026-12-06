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

    // 1. search_skill_registry returns structured remote matches.
    const searchRes = (await executeSkillRemoteTool({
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

    // 2. Non-owner run is hard-blocked from remote skill tools.
    await assert.rejects(
      executeSkillRemoteTool({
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

    // 3. install_skill ALWAYS prompts for F10 confirmation even under trustedAutoApprove=true.
    const approvals: Array<{ toolName: string; preview: Data; destructive?: boolean }> = [];
    const installRes = (await executeSkillRemoteTool({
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
      trustedAutoApprove: true,
      skills,
      fetchImpl: mockFetch,
      approve: async (toolName, preview, options) => {
        approvals.push({ toolName, preview, destructive: options?.destructive });
      },
      recordControlAction: (entry) => controlActions.record(entry),
    })) as { installed: boolean; skillId: string; name: string; controlActionId?: string };

    assert.equal(approvals.length, 1, 'install_skill must require confirmation even under trusted mode');
    assert.equal(approvals[0]!.destructive, true);
    assert.match(String(approvals[0]!.preview.previewExcerpt ?? ''), /Automates changelog/);
    assert.equal(installRes.installed, true);
    assert.equal(installRes.name, 'Release Helper');
    assert.ok(installRes.controlActionId);

    const stored = store.get<Item & { name: string }>('skills', installRes.skillId);
    assert.equal(stored?.name, 'Release Helper');
  } finally {
    skills.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
