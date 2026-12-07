#!/usr/bin/env node
/**
 * Agent Context Byte-Budget & Prefix-Determinism CI Guard.
 *
 * Verifies two invariants on every PR without network or API calls:
 *  1. Prefix determinism: repeated assemblies of identical BOT, Flow, and Group Chat
 *     inputs produce byte-identical `stable` and `context` prompt tiers so wire-level
 *     prompt caches never churn unexpectedly.
 *  2. Byte/token budget ceilings: system prompt tiers and core direct-exposed tool
 *     schemas stay within ~2x baseline budgets so accidental prompt bloat fails CI.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateCapabilities } from '../src/main/capabilities/registry.ts';
import {
  assembleBotSystemContext,
  assembleFlowSystemContext,
  assembleGroupSystemContext,
} from '../src/main/context/assemblers.ts';
import { ASK_USER_SPEC } from '../src/main/domains/ask-user-tool.ts';
import { ATTACH_FILE_SPEC } from '../src/main/domains/attach-file-tool.ts';
import { BOT_LIFECYCLE_TOOL_SPECS } from '../src/main/domains/bot-lifecycle-tools.ts';
import { FLOW_LIFECYCLE_TOOL_SPECS } from '../src/main/domains/flow-lifecycle-tools.ts';
import { MEMORY_LIST_SPEC, MEMORY_SEARCH_SPEC } from '../src/main/domains/tools/memory-tools.ts';
import { RUN_SHELL_SPEC } from '../src/main/domains/shell-tool.ts';
import { SETTINGS_TOOL_SPECS } from '../src/main/domains/settings-tools.ts';
import { SKILL_LIFECYCLE_TOOL_SPECS } from '../src/main/domains/skill-lifecycle-tools.ts';
import { SKILL_REMOTE_TOOL_SPECS } from '../src/main/domains/skill-remote-tools.ts';
import { buildDiscoveryTools, toToolDefinition } from '../src/main/domains/tool-registry.ts';
import { WORKSPACE_READ_SPECS, WORKSPACE_WRITE_SPECS } from '../src/main/domains/workspace-tools.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const BUDGET_BASELINE_PATH = join(SCRIPT_DIR, 'agent-context-budget.json');

function loadRatchetBudgets() {
  const raw = JSON.parse(readFileSync(BUDGET_BASELINE_PATH, 'utf8'));
  return Object.freeze(raw.maxBytes);
}

export const CONTEXT_BUDGETS_BYTES = loadRatchetBudgets();

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function joinBlocks(blocks) {
  return blocks.join('\n\n');
}

function assertDeterministicTiers(label, a, b, failures) {
  if (joinBlocks(a.stableTier) !== joinBlocks(b.stableTier)) {
    failures.push(`${label} stableTier is non-deterministic across repeated assemblies.`);
  }
  if (joinBlocks(a.contextTier) !== joinBlocks(b.contextTier)) {
    failures.push(`${label} contextTier is non-deterministic across repeated assemblies.`);
  }
}

export function evaluateAgentContextBudgets() {
  const failures = [];

  const minimalSnapshot = evaluateCapabilities({
    executorKind: 'bot',
    executorId: 'bot-budget-min',
    trigger: 'bot_message',
    permissionPolicy: 'ask',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: false,
    hasWorkspaceRead: false,
    hasWorkspaceWrite: false,
    hasRunOutputDir: false,
    allowShell: false,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: false,
    browserProfileAvailable: false,
    platform: 'darwin',
  });

  const fullSnapshot = evaluateCapabilities({
    executorKind: 'bot',
    executorId: 'bot-budget-full',
    trigger: 'bot_message',
    permissionPolicy: 'workspace_auto',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: true,
    hasWorkspaceRead: true,
    hasWorkspaceWrite: true,
    hasRunOutputDir: true,
    allowShell: true,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: true,
    browserProfileAvailable: true,
    computerUse: {
      enabled: true,
      installed: true,
      running: true,
      optedOutForExecutor: false,
      hasExplicitFlowGrant: true,
      platform: 'darwin',
      permissions: { screenRecording: 'granted', accessibility: 'granted' },
    },
    platform: 'darwin',
  });

  const flowSnapshot = evaluateCapabilities({
    executorKind: 'flow',
    executorId: 'flow-budget',
    trigger: 'flow_manual',
    permissionPolicy: 'workspace_auto',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: true,
    hasWorkspaceRead: true,
    hasWorkspaceWrite: true,
    hasRunOutputDir: true,
    allowShell: true,
    memoryAllowed: false,
    allowHostMcpAndCua: true,
    browserEnabled: false,
    browserProfileAvailable: false,
    platform: 'darwin',
  });

  const botMinInput = {
    botName: 'Budget BOT',
    botRole: 'Assist with workspace engineering tasks concisely.',
    trigger: 'bot_message',
    planMode: false,
    snapshot: minimalSnapshot,
    runtimeEnvLines: ['Host OS: darwin'],
    memoryAllowed: true,
    searchableMemoryCount: 0,
  };
  const botMinA = assembleBotSystemContext(botMinInput);
  const botMinB = assembleBotSystemContext(botMinInput);
  assertDeterministicTiers('BOT minimal', botMinA, botMinB, failures);

  const botFullInput = {
    botName: 'Full Capability BOT',
    botRole: 'Assist with workspace engineering, browser, and desktop tasks safely.',
    trigger: 'bot_message',
    planMode: false,
    snapshot: fullSnapshot,
    workspacePath: '/workspace/demo',
    runtimeEnvLines: ['Host OS: darwin', 'Workspace: /workspace/demo'],
    memoryAllowed: true,
    searchableMemoryCount: 12,
  };
  const botFullA = assembleBotSystemContext(botFullInput);
  const botFullB = assembleBotSystemContext(botFullInput);
  assertDeterministicTiers('BOT full', botFullA, botFullB, failures);

  const flowInput = {
    flowName: 'Budget Flow',
    flowGoal: 'Summarize repository changes cleanly.',
    stepLines: ['1. Inspect changes', '2. Summarize findings'],
    flowOutput: 'Markdown summary',
    flowCompletion: 'Done when summary is produced',
    snapshot: flowSnapshot,
    hostClockLine: 'Current host time: 2026-12-06 12:00 UTC',
    workspacePath: '/workspace/demo',
    runOutputDir: '/tmp/run-out',
    allowWorkspaceWrite: true,
  };
  const flowA = assembleFlowSystemContext(flowInput);
  const flowB = assembleFlowSystemContext(flowInput);
  assertDeterministicTiers('Flow', flowA, flowB, failures);

  const groupInput = {
    botName: 'Group BOT',
    botRole: 'Collaborate in multi-BOT discussions.',
    groupName: 'Architecture Review',
    rosterLines: ['- Group BOT (You)', '- Reviewer BOT'],
    snapshot: fullSnapshot,
  };
  const groupA = assembleGroupSystemContext(groupInput);
  const groupB = assembleGroupSystemContext(groupInput);
  assertDeterministicTiers('Group Chat', groupA, groupB, failures);

  const deferredSpecs = [
    ...SETTINGS_TOOL_SPECS,
    ...BOT_LIFECYCLE_TOOL_SPECS,
    ...FLOW_LIFECYCLE_TOOL_SPECS,
    ...SKILL_LIFECYCLE_TOOL_SPECS,
    ...SKILL_REMOTE_TOOL_SPECS,
  ];
  const coreDirectTools = [
    ...WORKSPACE_READ_SPECS.map(toToolDefinition),
    ...WORKSPACE_WRITE_SPECS.map(toToolDefinition),
    toToolDefinition(RUN_SHELL_SPEC),
    toToolDefinition(MEMORY_SEARCH_SPEC),
    toToolDefinition(MEMORY_LIST_SPEC),
    toToolDefinition(ASK_USER_SPEC),
    toToolDefinition(ATTACH_FILE_SPEC),
    ...buildDiscoveryTools(deferredSpecs),
  ];
  const coreDirectToolsJson = JSON.stringify(coreDirectTools);
  const deferredCatalogSchemasJson = JSON.stringify(deferredSpecs.map((s) => s.inputSchema));
  const deferredCatalogDescriptionsJson = JSON.stringify(
    deferredSpecs.map((s) => ({ name: s.name, description: s.description, guidance: s.guidance ?? '' })),
  );

  const measurements = {
    botMinimalStable: utf8Bytes(joinBlocks(botMinA.stableTier)),
    botFullStable: utf8Bytes(joinBlocks(botFullA.stableTier)),
    flowStable: utf8Bytes(joinBlocks(flowA.stableTier)),
    groupStable: utf8Bytes(joinBlocks(groupA.stableTier)),
    coreDirectToolsJson: utf8Bytes(coreDirectToolsJson),
    deferredCatalogSchemasJson: utf8Bytes(deferredCatalogSchemasJson),
    deferredCatalogDescriptionsJson: utf8Bytes(deferredCatalogDescriptionsJson),
  };

  for (const [key, ceiling] of Object.entries(CONTEXT_BUDGETS_BYTES)) {
    const actual = measurements[key];
    if (actual > ceiling) {
      failures.push(`Context budget exceeded for ${key}: ${actual} bytes > ${ceiling} bytes ceiling.`);
    }
  }

  return { ok: failures.length === 0, measurements, ceilings: CONTEXT_BUDGETS_BYTES, failures };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const result = evaluateAgentContextBudgets();
  if (!result.ok) {
    console.error('[check:agent-context] FAILED:');
    for (const msg of result.failures) {
      console.error(`  - ${msg}`);
    }
    process.exit(1);
  }
  const summary = Object.entries(result.measurements)
    .map(([k, v]) => `${k}=${v}/${result.ceilings[k]}B`)
    .join(', ');
  console.log(`OK agent-context: deterministic prefixes & budgets verified (${summary}).`);
}
