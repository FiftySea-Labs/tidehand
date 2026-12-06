#!/usr/bin/env node
/**
 * Agent Context Byte-Budget & Prefix-Determinism CI Guard.
 *
 * Verifies two invariants on every PR without network or API calls:
 *  1. Prefix determinism: repeated assemblies of identical BOT, Flow, and Group Chat
 *     inputs produce byte-identical `stable` and `context` prompt tiers so wire-level
 *     prompt caches never churn unexpectedly.
 *  2. Byte/token budget ceilings: system prompt tiers and direct-exposed tool schemas
 *     stay within explicit budgets so accidental prompt bloat is caught in CI.
 */
import { pathToFileURL } from 'node:url';
import { evaluateCapabilities } from '../src/main/capabilities/registry.ts';
import {
  assembleBotSystemContext,
  assembleFlowSystemContext,
  assembleGroupSystemContext,
} from '../src/main/context/assemblers.ts';
import { buildDiscoveryTools, toToolDefinition } from '../src/main/domains/tool-registry.ts';
import { WORKSPACE_READ_SPECS, WORKSPACE_WRITE_SPECS } from '../src/main/domains/workspace-tools.ts';

export const CONTEXT_BUDGETS_BYTES = Object.freeze({
  botMinimalStable: 18 * 1024,
  botFullStable: 32 * 1024,
  flowStable: 18 * 1024,
  groupStable: 16 * 1024,
  coreDirectToolsJson: 48 * 1024,
});

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function joinBlocks(blocks) {
  return blocks.join('\n\n');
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
  const botMinStableText = joinBlocks(botMinA.stableTier);
  if (botMinStableText !== joinBlocks(botMinB.stableTier)) {
    failures.push('BOT minimal stableTier is non-deterministic across repeated assemblies.');
  }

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
  const botFullStableText = joinBlocks(botFullA.stableTier);
  if (botFullStableText !== joinBlocks(botFullB.stableTier)) {
    failures.push('BOT full stableTier is non-deterministic across repeated assemblies.');
  }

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
  const flowStableText = joinBlocks(flowA.stableTier);
  if (flowStableText !== joinBlocks(flowB.stableTier)) {
    failures.push('Flow stableTier is non-deterministic across repeated assemblies.');
  }

  const groupInput = {
    botName: 'Group BOT',
    botRole: 'Collaborate in multi-BOT discussions.',
    groupName: 'Architecture Review',
    rosterLines: ['- Group BOT (You)', '- Reviewer BOT'],
    snapshot: fullSnapshot,
  };
  const groupA = assembleGroupSystemContext(groupInput);
  const groupB = assembleGroupSystemContext(groupInput);
  const groupStableText = joinBlocks(groupA.stableTier);
  if (groupStableText !== joinBlocks(groupB.stableTier)) {
    failures.push('Group Chat stableTier is non-deterministic across repeated assemblies.');
  }

  const coreDirectTools = [
    ...WORKSPACE_READ_SPECS.map(toToolDefinition),
    ...WORKSPACE_WRITE_SPECS.map(toToolDefinition),
    ...buildDiscoveryTools([]),
  ];
  const coreDirectToolsJson = JSON.stringify(coreDirectTools);

  const measurements = {
    botMinimalStable: utf8Bytes(botMinStableText),
    botFullStable: utf8Bytes(botFullStableText),
    flowStable: utf8Bytes(flowStableText),
    groupStable: utf8Bytes(groupStableText),
    coreDirectToolsJson: utf8Bytes(coreDirectToolsJson),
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
