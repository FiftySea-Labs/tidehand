import type { CapabilityId, CapabilitySnapshot } from './registry';
import {
  buildSignalGatedCapabilityBlocks,
  buildSignalGatedFlowCapabilityBlocks,
  FLOW_CORE_ANCHOR_PROMPT,
  GROUP_CHAT_BOUNDARY_NOTE,
  HOST_CORE_ANCHOR_PROMPT,
} from './prompt-blocks';

const NOTABLE_UNAVAILABLE_IDS: readonly CapabilityId[] = [
  'workspace',
  'shell',
  'browser',
  'computer_use',
  'ssh',
  'android',
];

export interface AssembleBotSystemContextInput {
  botName: string;
  botRole: string;
  trigger: string;
  planMode: boolean;
  snapshot: CapabilitySnapshot;
  workspacePath?: string;
  authorizedReadDirs?: readonly string[];
  workspaceDoc?: { fileName: string; content: string };
  runtimeEnvLines: readonly string[];
  workspaceRosterText?: string;
  openItemText?: string;
  handoffNotes?: readonly string[];
  recentDelegationLines?: readonly string[];
  scheduleRichOutputPrompt?: string;
  userProfileText?: string;
  frozenMemoryBlock?: string;
  memoryAllowed: boolean;
  searchableMemoryCount: number;
}

export interface AssembledSystemContext {
  stableTier: string[];
  contextTier: string[];
  volatileTier: string[];
  /** Ordered full system blocks: Stable -> Context -> Volatile (prefix-cache friendly). */
  allBlocks: string[];
}

function buildWorkspacePolicyBlock(snapshot: CapabilitySnapshot, workspacePath: string): string {
  const workspaceTools = 'list_files, search_files, read_file, write_file, and edit_file';
  const policyGuidance =
    snapshot.permissionPolicy === 'ask'
      ? 'Read/list/search calls inside this workspace execute directly; write and edit calls prompt the user for confirmation before executing.'
      : snapshot.trustedEffective
        ? 'In high-trust mode, read/list/search calls work inside this workspace and across local files on this machine; writes and edits inside this workspace execute directly, while edits to files outside this workspace prompt the user for confirmation.'
        : 'Read, list, search, write, and edit calls inside this workspace execute directly without additional prompts; edits to explicit files outside this workspace prompt the user for confirmation.';
  return [
    `Bound workspace directory: ${workspacePath}`,
    `Workspace file access: Use TideHand host tools (${workspaceTools}) with relative paths inside the bound workspace or explicit absolute paths. ${policyGuidance} Never assume this bound workspace is read-only; call write_file or edit_file directly when asked to create or update workspace files.`,
  ].join('\n');
}

/**
 * Formats a compact (~45 tokens) runtime capability & permission summary injected
 * regardless of whether a workspace folder is bound, so the model is never blind
 * to its active permission tier or disabled host switches.
 */
export function formatCompactRuntimeStateLines(snapshot: CapabilitySnapshot): string[] {
  const lines = [
    `Executor state: permissionPolicy=${snapshot.permissionPolicy}${snapshot.trustedEffective ? ' (high-trust active)' : ''}, allowShell=${snapshot.allowShell}, workspaceBound=${snapshot.workspaceBound}${snapshot.planMode ? ', planMode=true' : ''}.`,
  ];
  const unavailable = NOTABLE_UNAVAILABLE_IDS.map((id) => snapshot.byId[id]).filter(
    (entry) => entry && !entry.ready && entry.status !== 'unsupported_platform',
  );
  if (unavailable.length > 0) {
    const summary = unavailable.map((item) => `${item.id} (${item.status})`).join(', ');
    lines.push(
      `Unavailable host capabilities: ${summary}. Call app_capabilities({ scope: "runtime" }) for diagnostics and exact open_settings_link targets.`,
    );
  }
  return lines;
}

/**
 * Builds a concise `<turn-context>` delta line when permission policy or capability
 * readiness changes mid-session on a resumed owned conversation, preserving KV cache.
 */
export function formatCapabilityTurnDelta(
  snapshot: CapabilitySnapshot,
  previousFingerprint: string | undefined,
): string | undefined {
  if (!previousFingerprint || previousFingerprint === snapshot.fingerprint) return undefined;
  const readyIds = NOTABLE_UNAVAILABLE_IDS.filter((id) => snapshot.byId[id]?.ready).join(', ') || 'none';
  const blockedIds = NOTABLE_UNAVAILABLE_IDS.map((id) => snapshot.byId[id])
    .filter((entry) => entry && !entry.ready && entry.status !== 'unsupported_platform')
    .map((entry) => `${entry.id}=${entry.status}`)
    .join(', ');
  return `Capability & permission state updated: permissionPolicy=${snapshot.permissionPolicy}, allowShell=${snapshot.allowShell}, workspaceBound=${snapshot.workspaceBound}, ready=[${readyIds}]${blockedIds ? `, unavailable=[${blockedIds}]` : ''}.`;
}

/**
 * Assembles the BOT system prompt in three cache-aware tiers:
 * 1. Stable tier: identity -> core host anchor -> signal-gated capability blocks
 * 2. Context tier: Plan Mode, workspace & policy, runtime state snapshot, roster, handoffs
 * 3. Volatile tier: user profile & frozen memory (skills catalog and compaction summary append around this)
 */
export function assembleBotSystemContext(input: AssembleBotSystemContextInput): AssembledSystemContext {
  const { snapshot, trigger } = input;
  const stableTier: string[] = [`You are ${input.botName}.`, input.botRole];
  const isSchedule = trigger === 'schedule' || trigger === 'schedule_trial';

  if (trigger === 'bot_message') {
    stableTier.push(HOST_CORE_ANCHOR_PROMPT);
    stableTier.push(...buildSignalGatedCapabilityBlocks(snapshot, { includeRichOutput: true }));
  } else if (isSchedule) {
    if (input.scheduleRichOutputPrompt) stableTier.push(input.scheduleRichOutputPrompt);
    if (snapshot.byId.bot_collab?.ready) {
      stableTier.push(
        'Cross-BOT delegation: call list_bots, get_bot, and delegate_to_bot (via tool_search/tool_call) to delegate specialist subtasks to peer BOTs in this workspace.',
      );
    }
  } else if (trigger === 'object_call') {
    if (snapshot.byId.bot_collab?.ready) {
      stableTier.push(
        'Cross-BOT delegation: call list_bots, get_bot, and delegate_to_bot (via tool_search/tool_call) to delegate specialist subtasks to peer BOTs in this workspace (cycle and depth <= 3 protected).',
      );
    }
  }

  if (input.memoryAllowed && (input.searchableMemoryCount > 0 || trigger === 'bot_message')) {
    stableTier.push(
      'Memory tools: call memory_search, memory_list, and session_history_search to retrieve confirmed memories or past conversations on demand; proactively call propose_memory when the user states a lasting preference, recurring rule, personal/project fact, or correction of how you work (set optional `until` YYYY-MM-DD for temporary facts).',
    );
  } else if (!input.memoryAllowed && trigger === 'bot_message') {
    stableTier.push(
      'You can call read-only tool session_history_search to retrieve snippets from your own past conversations on demand.',
    );
  }

  const contextTier: string[] = [];
  if (input.planMode) {
    contextTier.push(
      '[Plan Mode Active: Read-only planning and analysis only. Do not modify workspace files, run mutating commands, change settings, or save memories until the user exits Plan Mode.]',
    );
  }
  if (input.workspacePath) {
    contextTier.push(buildWorkspacePolicyBlock(snapshot, input.workspacePath));
  }
  if (input.authorizedReadDirs?.length) {
    contextTier.push(`Authorized read-only folders: ${input.authorizedReadDirs.join(', ')}`);
  }
  if (input.workspaceDoc) {
    contextTier.push(`Workspace instructions (${input.workspaceDoc.fileName}):\n${input.workspaceDoc.content}`);
  }
  if (trigger !== 'follow_up') {
    contextTier.push(...input.runtimeEnvLines);
    contextTier.push(...formatCompactRuntimeStateLines(snapshot));
  }
  if (input.workspaceRosterText) {
    contextTier.push(input.workspaceRosterText);
  }
  if (input.openItemText) {
    contextTier.push(`Open item from the prior scheduled run:\n${input.openItemText}`);
  }
  if (input.handoffNotes?.length) {
    contextTier.push(
      ['Handoff context from previous conversation:', ...input.handoffNotes.map((t) => t.slice(0, 2000))].join('\n'),
    );
  }
  if (input.recentDelegationLines?.length) {
    contextTier.push(
      ['Recent background delegation results in this conversation:', ...input.recentDelegationLines].join('\n'),
    );
  }

  const volatileTier: string[] = [];
  if (input.userProfileText) {
    volatileTier.push(`Global user profile:\n${input.userProfileText}`);
  }
  if (input.memoryAllowed && input.frozenMemoryBlock) {
    volatileTier.push(input.frozenMemoryBlock);
  }

  return {
    stableTier,
    contextTier,
    volatileTier,
    allBlocks: [...stableTier, ...contextTier, ...volatileTier],
  };
}

const FLOW_NOTABLE_CAPABILITY_IDS: readonly CapabilityId[] = ['workspace', 'shell', 'browser', 'computer_use'];

/**
 * Formats a compact runtime capability & permission summary for unattended Flow runs,
 * placed in the Volatile tier so prefix caching stays warm across DAG steps.
 */
export function formatCompactFlowRuntimeStateLines(
  snapshot: CapabilitySnapshot,
  options?: { allowWorkspaceWrite?: boolean; hasRunOutputDir?: boolean },
): string[] {
  const allowWorkspaceWrite = options?.allowWorkspaceWrite === true;
  const lines = [
    `Flow runtime state: permissionPolicy=${snapshot.permissionPolicy}, allowShell=${snapshot.allowShell}, workspaceBound=${snapshot.workspaceBound}, allowWorkspaceWrite=${allowWorkspaceWrite}${options?.hasRunOutputDir ? ', isolatedRunOutputDir=true' : ''}, unattended=true.`,
  ];
  const unavailable = FLOW_NOTABLE_CAPABILITY_IDS.map((id) => snapshot.byId[id]).filter(
    (entry) => entry && !entry.ready && entry.status !== 'unsupported_platform',
  );
  if (unavailable.length > 0) {
    const summary = unavailable.map((item) => `${item.id} (${item.status})`).join(', ');
    lines.push(
      `Unavailable capabilities for this Flow: ${summary}. If a step requires an unavailable capability, do not retry blindly — report the exact missing Flow Inspector or Settings toggle clearly.`,
    );
  }
  return lines;
}

export interface AssembleFlowSystemContextInput {
  flowName: string;
  flowGoal: string;
  stepLines: readonly string[];
  flowOutput: string;
  flowCompletion: string;
  snapshot: CapabilitySnapshot;
  hostClockLine: string;
  workspacePath?: string;
  runOutputDir?: string;
  runDirectoryPaths?: readonly string[];
  fromStepId?: string;
  outputGuidance?: string;
  quietGuidance?: string;
  allowWorkspaceWrite: boolean;
  hasChannelBridge?: boolean;
}

/**
 * Assembles an unattended Flow system prompt in three cache-friendly tiers:
 * 1. Stable tier: core Flow discipline + signal-gated active capability blocks
 * 2. Context tier: Flow name, goal, workspace/run paths, ordered steps, output & completion
 * 3. Volatile tier: compact runtime permission/capability state + host clock line (at end)
 */
export function assembleFlowSystemContext(input: AssembleFlowSystemContextInput): AssembledSystemContext {
  const stableTier: string[] = [
    FLOW_CORE_ANCHOR_PROMPT,
    ...buildSignalGatedFlowCapabilityBlocks(input.snapshot, {
      hasRunOutputDir: Boolean(input.runOutputDir),
      allowWorkspaceWrite: input.allowWorkspaceWrite,
      hasChannelBridge: input.hasChannelBridge,
    }),
  ];

  const contextTier: string[] = [
    `Flow: ${input.flowName}`,
    `Goal: ${input.flowGoal}`,
    ...(input.workspacePath ? [`Bound workspace directory: ${input.workspacePath}`] : []),
    ...(input.runDirectoryPaths?.length
      ? [`Run-scoped authorized read directories: ${input.runDirectoryPaths.join(', ')}`]
      : []),
    ...(input.fromStepId ? [`Resume from step "${input.fromStepId}" (skip steps before it).`] : []),
    ...input.stepLines,
    `Output: ${input.flowOutput}`,
    ...(input.outputGuidance ? [input.outputGuidance] : []),
    ...(input.quietGuidance ? [input.quietGuidance] : []),
    `Completion condition: ${input.flowCompletion}`,
  ];

  const volatileTier: string[] = [
    ...formatCompactFlowRuntimeStateLines(input.snapshot, {
      allowWorkspaceWrite: input.allowWorkspaceWrite,
      hasRunOutputDir: Boolean(input.runOutputDir),
    }),
    ...(input.runOutputDir
      ? [
          `Isolated run output directory: ${input.runOutputDir} (write generated reports/CSV/JSON/ZIP here and call attach_file to deliver them to the user)`,
        ]
      : []),
    input.hostClockLine,
  ];

  return {
    stableTier,
    contextTier,
    volatileTier,
    allBlocks: [...stableTier, ...contextTier, ...volatileTier],
  };
}

/**
 * Builds signal-gated capability guidance and compact runtime state for a BOT
 * participating in a multi-BOT group chat, split into Stable and Context tiers
 * so the group system prompt stays strictly prefix-cache ordered.
 */
export function buildGroupBotCapabilitySections(snapshot: CapabilitySnapshot): {
  stableBlocks: string[];
  runtimeStateLines: string[];
} {
  return {
    stableBlocks: [
      HOST_CORE_ANCHOR_PROMPT,
      GROUP_CHAT_BOUNDARY_NOTE,
      ...buildSignalGatedCapabilityBlocks(snapshot, { includeRichOutput: true }),
    ],
    runtimeStateLines: formatCompactRuntimeStateLines(snapshot),
  };
}

export function buildGroupBotCapabilityBlocks(snapshot: CapabilitySnapshot): string[] {
  const { stableBlocks, runtimeStateLines } = buildGroupBotCapabilitySections(snapshot);
  return [...stableBlocks, ...runtimeStateLines];
}
