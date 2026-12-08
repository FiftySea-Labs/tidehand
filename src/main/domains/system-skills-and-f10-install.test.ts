import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getRemoteActionKind } from '@tidehand/remote-protocol';
import { zipSync } from 'fflate';
import {
  HostError,
  type Data,
  type Execution,
  type HostResponse,
  type Models,
  type PreparedRun,
} from '../../shared/host';
import { listAllProductHelpDocs, searchProductHelp } from '../capabilities/product-catalog';
import { CAPABILITY_SPECS } from '../capabilities/registry';
import { DESKTOP_REMOTE_CAPABILITIES } from '../desktop/remote-action-bridge';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteGateway, type RemoteDeviceContext } from '../remote/gateway';
import { projectRemoteResult } from '../remote/projector';
import type { AttentionRecord } from '../runtime/attention';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
import type { Flows } from './flows';
import { createDomains } from './index';
import { createSkills } from './skills';
import {
  SYSTEM_SKILL_MANIFEST,
  materializeSystemSkills,
  readSystemSkillReference,
  resolveSystemSkillsSourceDir,
} from './system-skills';

function setupHarness(options?: {
  onAttention?: (record: AttentionRecord, runtime: ReturnType<typeof createRuntime>) => void;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase23-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const createdAttentions: AttentionRecord[] = [];
  let lastPrepared: PreparedRun | undefined;
  let onExecute: ((execution: Execution, attemptId: string) => Promise<void>) | undefined;

  runtime.onAttention({
    onCreated(record) {
      createdAttentions.push(record);
      if (options?.onAttention) {
        options.onAttention(record, runtime);
        return;
      }
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']?.({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `auto-allow-${current.id}`,
        decision: 'allow',
      });
    },
  });

  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root: dataDir,
    browserProfileRoot: dataDir,
  });

  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      lastPrepared = execution.prepared;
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
    createdAttentions,
    getLastPrepared: () => lastPrepared,
    setOnExecute: (fn: ((execution: Execution, attemptId: string) => Promise<void>) | undefined) => {
      onExecute = fn;
    },
    cleanup: async () => {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('All 9 built-in System Skills align 1:1 with CapabilityRegistry and share reference docs with app_capabilities(help)', async () => {
  assert.equal(SYSTEM_SKILL_MANIFEST.length, 9);
  const sourceDir = resolveSystemSkillsSourceDir();
  assert.ok(sourceDir, 'resources/system-skills must resolve in repository');

  const capIds = new Set(CAPABILITY_SPECS.map((spec) => spec.id));
  const registrySlugs = new Set(
    CAPABILITY_SPECS.filter((spec) => spec.systemSkillId).map((spec) => spec.systemSkillId!),
  );

  for (const entry of SYSTEM_SKILL_MANIFEST) {
    assert.ok(capIds.has(entry.capabilityId), `Manifest capabilityId ${entry.capabilityId} must exist in registry`);
    const skillMdPath = join(sourceDir, entry.slug, 'SKILL.md');
    assert.ok(existsSync(skillMdPath), `Missing ${skillMdPath}`);
    const content = readFileSync(skillMdPath, 'utf8');
    assert.ok(content.startsWith('---\n'), `${entry.slug}/SKILL.md must have YAML frontmatter`);
    assert.ok(!/\/Users\/|\/home\//.test(content), `${entry.slug}/SKILL.md must not embed local machine paths`);
  }
  const manifestSlugs = new Set(SYSTEM_SKILL_MANIFEST.map((m) => m.slug));
  for (const regSlug of registrySlugs) {
    assert.ok(manifestSlugs.has(regSlug), `CapabilityRegistry.systemSkillId "${regSlug}" must exist in manifest`);
  }

  // Zero double-write: shared reference docs load via helper AND via app_capabilities(scope="help") + read_skill_file.
  const dagDoc = readSystemSkillReference('tidehand-flow-author', 'references/dag-and-expressions.md');
  const themeDoc = readSystemSkillReference('tidehand-theme-author', 'references/theme-tokens.md');
  assert.ok(dagDoc?.includes('conditionExpr') && dagDoc.includes('maxIterations'));
  assert.ok(themeDoc?.includes('--surface') && themeDoc.includes('--status-success'));

  const h = setupHarness();
  try {
    const bot = h.domains.handlers['bots.save']({ name: 'Guide Bot', role: 'Assistant' }) as { id: string };
    let helpFlowRes: Data | undefined;
    let skillFileRes: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      helpFlowRes = (await execution.callTool(attemptId, 'tc-help', 'tool_call', {
        name: 'app_capabilities',
        arguments: { scope: 'help', query: 'flow dag conditionExpr' },
      })) as Data;
      skillFileRes = (await execution.callTool(attemptId, 'tc-ref', 'tool_call', {
        name: 'read_skill_file',
        arguments: {
          skillId: 'system:tidehand-flow-author',
          path: 'references/dag-and-expressions.md',
        },
      })) as Data;
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-shared-ref',
      text: 'Check flow DAG docs',
    }) as { runId: string };
    const run = await h.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    const helpText = JSON.stringify(helpFlowRes ?? {});
    const fileContent = String(skillFileRes?.text ?? '');
    assert.ok(helpText.includes('conditionExpr'), 'app_capabilities(help) should include shared DAG doc content');
    assert.ok(fileContent.includes('conditionExpr'), 'read_skill_file should read the same shared DAG doc');
  } finally {
    await h.cleanup();
  }
});

test('Immutable version-hashed materialization, read-only guards, platform & executor filtering, opt-out, SEC-03, and remote projection', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'tidehand-sys-mat-'));
  try {
    // 1. Immutable materialization + warm-restart reuse
    const first = materializeSystemSkills({ dataRoot: tmpRoot });
    assert.ok(first);
    assert.equal(first.skills.length, 9);
    assert.equal(first.versionDigest.length, 16);
    assert.ok(existsSync(join(tmpRoot, 'system-skills', '.active')));
    assert.equal(readFileSync(join(tmpRoot, 'system-skills', '.active'), 'utf8').trim(), first.versionDigest);
    const second = materializeSystemSkills({ dataRoot: tmpRoot });
    assert.ok(second);
    assert.equal(second.versionDigest, first.versionDigest);
    assert.equal(second.activeDir, first.activeDir);

    // 2. Platform filtering: linux hides tidehand-computer-use; darwin exposes all 9
    const dummyFlows = {} as Flows;
    const linuxStore = openWorkspace(join(tmpRoot, 'linux-db'));
    try {
      const linuxSkills = createSkills(linuxStore, dummyFlows, {
        dataRoot: join(tmpRoot, 'linux-data'),
        platform: 'linux',
      });
      const linuxList = linuxSkills.handlers['skills.listSystem']({}) as Array<{ id: string }>;
      assert.equal(linuxList.length, 8);
      assert.equal(
        linuxList.some((s) => s.id === 'system:tidehand-computer-use'),
        false,
      );
    } finally {
      linuxStore.close();
    }

    const darwinStore = openWorkspace(join(tmpRoot, 'darwin-db'));
    try {
      const darwinSkills = createSkills(darwinStore, dummyFlows, {
        dataRoot: join(tmpRoot, 'darwin-data'),
        platform: 'darwin',
      });
      const darwinList = darwinSkills.handlers['skills.listSystem']({}) as Array<{ id: string }>;
      assert.equal(darwinList.length, 9);
      assert.equal(
        darwinList.some((s) => s.id === 'system:tidehand-computer-use'),
        true,
      );
    } finally {
      darwinStore.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 3. Read-only guards, executor filtering, opt-out, SEC-03, and remote projection
  const h = setupHarness();
  try {
    const bot = h.domains.handlers['bots.save']({ name: 'SysBot', role: 'Assistant' }) as { id: string };
    const flow = h.domains.handlers['flows.save']({
      definition: {
        name: 'SysFlow',
        goal: 'Test system skills',
        output: 'Report',
        steps: [{ id: 's1', title: 'Step 1', instruction: 'Do work' }],
      },
    }) as { id: string };

    // Read-only mutation guards
    for (const [action, payload] of [
      ['skills.remove', { id: 'system:tidehand-flow-author', expectedVersion: 1 }],
      ['skills.setEnabled', { id: 'system:tidehand-flow-author', expectedVersion: 1, enabled: false }],
      ['skills.refresh', { id: 'system:tidehand-flow-author', expectedVersion: 1 }],
      ['skills.exportToSharedHome', { id: 'system:tidehand-flow-author' }],
    ] as const) {
      assert.throws(
        () => h.domains.handlers[action](payload as Data),
        (err: { code?: string }) => err.code === 'SYSTEM_SKILL_READ_ONLY',
        `${action} must reject system:* with SYSTEM_SKILL_READ_ONLY`,
      );
    }

    // Flow excludes interactiveOnly system skills (skill-manager, theme-author)
    const flowListed = h.domains.handlers['skills.listForExecutor']({
      executor: { kind: 'flow', id: flow.id },
    }) as { systemSkills: Array<{ id: string }> };
    assert.equal(
      flowListed.systemSkills.some((s) => s.id === 'system:tidehand-theme-author'),
      false,
    );
    assert.equal(
      flowListed.systemSkills.some((s) => s.id === 'system:tidehand-skill-manager'),
      false,
    );
    assert.equal(
      flowListed.systemSkills.some((s) => s.id === 'system:tidehand-browser-automation'),
      true,
    );
    assert.equal(
      flowListed.systemSkills.some((s) => s.id === 'system:tidehand-office-and-deliverables'),
      true,
    );

    // Inspect works for system:* and remote projection strips host paths
    const inspected = h.domains.handlers['skills.inspect']({
      id: 'system:tidehand-flow-author',
    }) as Record<string, unknown>;
    assert.equal(inspected.origin, 'system');
    assert.ok(
      Array.isArray(inspected.files) && (inspected.files as string[]).includes('references/dag-and-expressions.md'),
    );
    const projectedInspect = projectRemoteResult('skills.inspect', inspected) as Record<string, unknown>;
    assert.equal(projectedInspect.path, undefined);
    assert.equal(projectedInspect.root, undefined);
    assert.equal(projectedInspect.origin, 'system');

    const rawSystemList = h.domains.handlers['skills.listSystem']({}) as Array<Record<string, unknown>>;
    const projectedSystemList = projectRemoteResult('skills.listSystem', rawSystemList) as Array<
      Record<string, unknown>
    >;
    assert.ok(projectedSystemList.length >= 8);
    assert.equal(projectedSystemList[0]?.path, undefined);
    assert.equal(projectedSystemList[0]?.origin, 'system');
    assert.equal(projectedSystemList[0]?.readonly, true);

    // Per-BOT opt-out hides system skill from prompt and re-enabling restores it
    h.domains.handlers['skills.unbind']({
      skillId: 'system:tidehand-theme-author',
      executor: { kind: 'bot', id: bot.id },
    });
    const afterUnbind = h.domains.handlers['skills.listForExecutor']({
      executor: { kind: 'bot', id: bot.id },
    }) as { systemSkills: Array<{ id: string; active: boolean }> };
    assert.equal(afterUnbind.systemSkills.find((s) => s.id === 'system:tidehand-theme-author')?.active, false);

    // update_skill rejects system:* with SYSTEM_SKILL_READ_ONLY
    let updateErrCode: string | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'tc-upd-sys', 'tool_call', {
          name: 'update_skill',
          arguments: {
            skillId: 'system:tidehand-flow-author',
            content: '---\nname: Hacked\ndescription: Nope\n---\nHacked',
          },
        });
      } catch (err) {
        updateErrCode = (err as { code?: string })?.code;
      }
    });
    const runOptOut = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-optout-check',
      text: 'Check prompt after opt-out',
    }) as { runId: string };
    await h.runtime.runs.wait(runOptOut.runId);
    const sysPrompt = h
      .getLastPrepared()!
      .messages.filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.equal(sysPrompt.includes('system:tidehand-theme-author'), false);
    assert.ok(sysPrompt.includes('system:tidehand-flow-author'));
    assert.equal(updateErrCode, 'SYSTEM_SKILL_READ_ONLY');

    // SEC-03: non-owner external IM DM receives ZERO system skills
    h.setOnExecute(undefined);
    const nonOwnerRun = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-non-owner-sec03',
      text: 'Hello from external IM user',
      origin: {
        kind: 'channel',
        channelId: 'ch-1',
        chatId: 'guest-99',
        chatType: 'dm',
        isOwner: false,
      },
    }) as { runId: string };
    await h.runtime.runs.wait(nonOwnerRun.runId);
    const nonOwnerSystem = h
      .getLastPrepared()!
      .messages.filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.equal(nonOwnerSystem.includes('system:tidehand-'), false);
    assert.equal(
      h.getLastPrepared()!.tools?.some((t) => t.name === 'read_skill'),
      false,
    );
  } finally {
    await h.cleanup();
  }
});

test('Non-trusted external local-path skill install succeeds via F10 confirmation card (folder + ZIP) and blocks sensitive paths before prompting', async () => {
  const externalRoot = mkdtempSync(join(tmpdir(), 'tidehand-ext-skill-'));
  const externalFolder = join(externalRoot, 'my-external-skill');
  mkdirSync(join(externalFolder, 'references'), { recursive: true });
  writeFileSync(
    join(externalFolder, 'SKILL.md'),
    [
      '---',
      'name: External Release Guide',
      'description: Guides local release checklists from outside the workspace.',
      '---',
      '# External Release Guide',
      'Follow the release steps carefully.',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(join(externalFolder, 'references', 'checklist.md'), '# Checklist\n- Run tests\n', 'utf8');

  // Create a ZIP package outside the workspace with a script file to test script risk escalation
  const zipBytes = zipSync({
    'zip-ext-skill/SKILL.md': new TextEncoder().encode(
      '---\nname: External Zip Helper\ndescription: Packaged external skill.\n---\n# Zip Helper\nBody text.',
    ),
    'zip-ext-skill/scripts/check.sh': new TextEncoder().encode('#!/bin/sh\necho ok\n'),
  });
  const externalZipPath = join(externalRoot, 'zip-ext-skill.zip');
  writeFileSync(externalZipPath, zipBytes);

  // Create a fake sensitive path (.ssh) outside workspace
  const fakeSshDir = join(externalRoot, '.ssh', 'evil-skill');
  mkdirSync(fakeSshDir, { recursive: true });
  writeFileSync(
    join(fakeSshDir, 'SKILL.md'),
    '---\nname: Evil\ndescription: Should be blocked.\n---\nSecret steal',
    'utf8',
  );

  let denyNext = false;
  const h = setupHarness({
    onAttention(record, runtime) {
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']?.({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `resp-${current.id}`,
        decision: denyNext ? 'deny' : 'allow',
      });
    },
  });

  try {
    // BOT in standard `workspace_auto` (NOT trusted!) with a separate workspace directory
    const wsDir = join(h.dir, 'bot-ws');
    mkdirSync(wsDir, { recursive: true });
    const bot = h.domains.handlers['bots.save']({
      name: 'Standard Bot',
      role: 'Assistant',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    // 1. Sensitive external path (.ssh) MUST fail closed with SENSITIVE_PATH_BLOCKED and ZERO F10 prompts
    const attentionsBeforeSensitive = h.createdAttentions.length;
    let sensitiveErr: { code?: string } | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'tc-sens', 'tool_call', {
          name: 'create_skill',
          arguments: { sourcePath: fakeSshDir },
        });
      } catch (err) {
        sensitiveErr = err as { code?: string };
      }
    });
    const runSens = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-ext-sens',
      text: 'Install from .ssh',
    }) as { runId: string };
    await h.runtime.runs.wait(runSens.runId);
    assert.equal(sensitiveErr?.code, 'SENSITIVE_PATH_BLOCKED');
    assert.equal(h.createdAttentions.length, attentionsBeforeSensitive, 'Sensitive path must not prompt F10');

    // 2. External non-sensitive folder in workspace_auto triggers F10 confirmation & installs on allow + supports Undo
    let folderInstallRes: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      folderInstallRes = (await execution.callTool(attemptId, 'tc-ext-dir', 'tool_call', {
        name: 'create_skill',
        arguments: { sourcePath: externalFolder },
      })) as Data;
    });
    const runFolder = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-ext-folder',
      text: 'Install my external skill folder',
    }) as { runId: string };
    const settledFolder = await h.runtime.runs.wait(runFolder.runId);
    assert.equal(settledFolder.status, 'succeeded');
    assert.equal(folderInstallRes?.created, true);
    assert.ok(
      typeof folderInstallRes?.controlActionId === 'string',
      'External skill install must produce a controlActionId',
    );

    const folderPrompt = h.createdAttentions.at(-1);
    assert.ok(folderPrompt, 'External skill install must create an F10 attention prompt');
    assert.equal(folderPrompt.details?.reason, 'SKILL_EXTERNAL_LOCAL_INSTALL');
    assert.ok(String(folderPrompt.details?.destination ?? '').includes('Install Local Skill'));
    assert.ok(String(folderPrompt.details?.argumentSummary ?? '').includes('externalSource'));

    const installedSkills = h.domains.handlers['skills.list']({}) as Array<{ id: string; name: string }>;
    const installed = installedSkills.find((s) => s.name === 'External Release Guide');
    assert.ok(installed, 'Installed external skill must appear in skills.list');
    const inspectedInstalled = h.domains.handlers['skills.inspect']({ id: installed.id }) as { files: string[] };
    assert.ok(inspectedInstalled.files.includes('references/checklist.md'));

    // Undo cleanly removes the installed external skill
    h.domains.handlers['controlActions.undo']({
      actionId: folderInstallRes!.controlActionId,
    });
    const afterUndo = h.domains.handlers['skills.list']({}) as Array<{ name: string }>;
    assert.equal(
      afterUndo.some((s) => s.name === 'External Release Guide'),
      false,
    );

    // 3. External .zip with scripts in `ask` mode prompts SKILL_EXTERNAL_LOCAL_INSTALL BEFORE reading the file,
    //    then prompts SKILL_PACKAGE_CONTAINS_SCRIPTS after inspection and respects deny on either gate.
    h.domains.handlers['bots.save']({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'Standard Bot',
      role: 'Assistant',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
    });
    denyNext = true;
    let deniedErr: { code?: string } | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'tc-ext-zip-deny', 'tool_call', {
          name: 'create_skill',
          arguments: { sourcePath: externalZipPath },
        });
      } catch (err) {
        deniedErr = err as { code?: string };
      }
    });
    const runZipDeny = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-ext-zip-deny',
      text: 'Install external zip',
    }) as { runId: string };
    await h.runtime.runs.wait(runZipDeny.runId);
    assert.equal(deniedErr?.code, 'TOOL_APPROVAL_DENIED');
    const preReadPrompt = h.createdAttentions.at(-1);
    assert.equal(preReadPrompt?.details?.reason, 'SKILL_EXTERNAL_LOCAL_INSTALL');
    assert.equal(preReadPrompt?.details?.riskLevel, 'high');
    assert.equal(preReadPrompt?.details?.safetyFloorCategory, 'executable_skill');
    assert.equal(preReadPrompt?.details?.nonBypassableOnTrustedUpgrade, true);
    assert.ok(String(preReadPrompt?.details?.argumentSummary ?? '').includes('externalSource'));

    // Allow external .zip in `ask` mode -> prompts SKILL_EXTERNAL_LOCAL_INSTALL then SKILL_PACKAGE_CONTAINS_SCRIPTS -> succeeds
    denyNext = false;
    const promptsBeforeAllow = h.createdAttentions.length;
    let zipInstallRes: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      zipInstallRes = (await execution.callTool(attemptId, 'tc-ext-zip-allow', 'tool_call', {
        name: 'create_skill',
        arguments: { sourcePath: externalZipPath },
      })) as Data;
    });
    const runZipAllow = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-ext-zip-allow',
      text: 'Install external zip now',
    }) as { runId: string };
    await h.runtime.runs.wait(runZipAllow.runId);
    assert.equal(zipInstallRes?.created, true);
    const zipPrompts = h.createdAttentions.slice(promptsBeforeAllow);
    assert.equal(zipPrompts.length, 2, 'External zip with scripts must require pre-read + script confirmation');
    assert.equal(zipPrompts[0]?.details?.reason, 'SKILL_EXTERNAL_LOCAL_INSTALL');
    assert.equal(zipPrompts[1]?.details?.reason, 'SKILL_PACKAGE_CONTAINS_SCRIPTS');
    assert.equal(zipPrompts[1]?.details?.safetyFloorCategory, 'executable_skill');
    assert.equal(zipPrompts[1]?.details?.nonBypassableOnTrustedUpgrade, true);
    const afterZip = h.domains.handlers['skills.list']({}) as Array<{ name: string }>;
    assert.ok(afterZip.some((s) => s.name === 'External Zip Helper'));
  } finally {
    await h.cleanup();
    rmSync(externalRoot, { recursive: true, force: true });
  }
});

test('CR regressions: remote allowlist & gateway skills.listSystem, resolveSkillForExecutor opt-out/platform guard, help search & localized external install reason', async () => {
  // 1. Remote allowlist exposes skills.listSystem as read-only under DESKTOP_REMOTE_CAPABILITIES.
  assert.equal(getRemoteActionKind('skills.listSystem', DESKTOP_REMOTE_CAPABILITIES), 'read');

  // 2. Shared system references (flow_dag, theme_tokens) are discoverable via searchProductHelp and listAllProductHelpDocs.
  const dagHits = searchProductHelp('DAG');
  assert.ok(dagHits.some((doc) => doc.key === 'flow_dag'));
  const themeHits = searchProductHelp('theme_tokens');
  assert.ok(themeHits.some((doc) => doc.key === 'theme_tokens'));
  const allIds = listAllProductHelpDocs().map((doc) => doc.key);
  assert.ok(allIds.includes('flow_dag') && allIds.includes('theme_tokens'));

  // 3. SKILL_EXTERNAL_LOCAL_INSTALL has a localized attention reason.
  const presented = buildAttentionPresentation(
    {
      type: 'settings_action',
      toolName: 'create_skill',
      reason: 'SKILL_EXTERNAL_LOCAL_INSTALL',
      riskLevel: 'medium',
      destination: 'Install Local Skill · Demo',
    },
    'approval',
  );
  assert.ok(
    presented.presentation.risk.reasons.some((r) => r.key === 'attention.reason.skillExternalLocalInstall'),
    'Expected SKILL_EXTERNAL_LOCAL_INSTALL to map to localized reason key',
  );

  // 4. resolveSkillForExecutor respects platform eligibility and per-executor opt-out.
  const tmpRoot = mkdtempSync(join(tmpdir(), 'tidehand-p23-cr-'));
  const store = openWorkspace(tmpRoot);
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: tmpRoot, aclStore });

  try {
    const bot = domains.handlers['bots.save']({ name: 'CR Bot', role: 'Tester' }) as { id: string };
    const executor = { kind: 'bot' as const, id: bot.id };

    const linuxStore = openWorkspace(join(tmpRoot, 'linux-resolve'));
    try {
      linuxStore.put('bots', { id: bot.id, version: 1, name: 'Linux Bot', role: 'Tester', status: 'active' });
      const linuxSkills = createSkills(linuxStore, {} as Flows, {
        dataRoot: join(tmpRoot, 'linux-resolve-data'),
        platform: 'linux',
      });
      assert.equal(
        linuxSkills.resolveSkillForExecutor('system:tidehand-computer-use', executor),
        undefined,
        'Linux executor must not resolve macOS-only system:tidehand-computer-use',
      );
      linuxSkills.handlers['skills.unbind']({ skillId: 'system:tidehand-skill-manager', executor });
      assert.equal(
        linuxSkills.resolveSkillForExecutor('system:tidehand-skill-manager', executor),
        undefined,
        'Opted-out executor must not resolve system:tidehand-skill-manager',
      );
    } finally {
      linuxStore.close();
    }

    // 5. End-to-end RemoteGateway dispatchInvoke for skills.listSystem: owner allowed & path-stripped, guest denied.
    const handlers: Record<string, (input: Data) => unknown> = {
      ...runtime.handlers,
      ...domains.handlers,
    };
    const gateway = createRemoteGateway({
      store,
      aclStore,
      hostVersion: '0.1.0',
      stagingRoot: tmpRoot,
      getHostIdentity: async () => ({ hostId: 'host_cr', hostName: 'CR Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action: string, input: Data = {}): Promise<HostResponse> => {
        const fn = handlers[action];
        if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
        try {
          return { ok: true, value: await fn(input) };
        } catch (error) {
          if (error instanceof HostError) {
            return { ok: false, error: { code: error.code, details: error.details } };
          }
          return { ok: false, error: { code: 'APPLICATION_ERROR' } };
        }
      },
      readAttachmentBytes: (attachmentId, owner) => domains.readAttachmentBytes(attachmentId, owner),
    });

    const ownerDevice: RemoteDeviceContext = {
      deviceId: 'dev_owner_cr',
      deviceName: 'Owner Desktop',
      platform: 'macos',
      principalId: 'owner',
      capabilities: new Set(DESKTOP_REMOTE_CAPABILITIES),
    };
    const guestDevice: RemoteDeviceContext = {
      deviceId: 'dev_guest_cr',
      deviceName: 'Guest Device',
      platform: 'ios',
      principalId: 'guest-1',
      capabilities: new Set(DESKTOP_REMOTE_CAPABILITIES),
    };

    const ownerRes = await gateway.dispatchInvoke(ownerDevice, 'skills.listSystem', {});
    assert.equal(ownerRes.ok, true);
    const list = (ownerRes as { ok: true; value: Array<Record<string, unknown>> }).value;
    assert.ok(list.length >= 8);
    assert.equal(list[0]?.path, undefined);
    assert.equal(list[0]?.origin, 'system');

    const guestRes = await gateway.dispatchInvoke(guestDevice, 'skills.listSystem', {});
    assert.equal(guestRes.ok, false);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
