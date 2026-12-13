import { z } from 'zod';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type ObjectRef,
  type Run,
  type Runs,
  type Store,
  type ToolDefinition,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../diagnostics/redact';
import {
  recordRunBrowserAuthRequired,
  recordRunMcpAuthRequired,
  recordRunUnattendedBlock,
  type RunBrowserAuthRequiredRecord,
  type RunMcpAuthRequiredRecord,
  type RunUnattendedBlockRecord,
} from '../policy/run-guardrails';
import { permissionPolicyRank } from '../policy/trusted-policy';
import {
  getBotGrantMode,
  getFlowGrantMode,
  isBotReadable,
  isBotWritable,
  isExternalChannelGuestPolicy,
  resolveEffectiveRunPolicy,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import { buildBotRuntimeSnapshots, type BotLiveRuntimeSummary } from './bot-observability';
import type { Attachments } from './attachments';
import { buildChildResultUnknownDetails } from './delegation-error-format';
import {
  appendRunReadFilePaths,
  cleanupUnboundHandoffFiles,
  finalizeStagedHandoffFiles,
  MAX_HANDOFF_FILES,
  mirrorChildDeliverablesToCaller,
  recordSessionDelegationAttachments,
  stageOutboundHandoffFiles,
  type DelegationArtifactSummary,
  type ValidatedHandoffFile,
} from './delegation-artifacts';
import { BOT_GROUPS_TABLE, type BotGroup } from './bot-groups';
import { digest, object, optionalText, text, terminal } from './common';
import type { Bot, Bots } from './bots';
import { recordFlowStep, type Flow, type Flows } from './flows';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import {
  extractPreservedParentOrigin,
  formatDelegationSessionTitle,
  isNonOwnerRun,
  isUnattendedFailClosedRun,
  resolveDelegationScope,
  resolveDelegationSessionRef,
  resolveNonOwnerAclPolicy,
} from './trusted-policy';

type Call = Item & {
  rootRunId: string;
  parentRunId: string;
  childRunId: string;
  executor: ObjectRef;
  target: ObjectRef;
  required: boolean;
  stepId?: string;
  status: string;
  createdAt: number;
};
const table = 'object_calls';

// Complete JSON Schema mirroring `flows.save` / `validateFlowDefinition` so strict-schema
// model runtimes (including Codex dynamicTools) generate a valid nested object on the first try.
export const FLOW_DEFINITION_SCHEMA: Data = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    goal: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          instruction: { type: 'string' },
          required: { type: 'boolean' },
          kind: { type: 'string', enum: ['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call'] },
          targetBotId: { type: 'string' },
          targetFlowId: { type: 'string' },
          toolName: { type: 'string' },
          repeatable: { type: 'boolean' },
          conditionExpr: { type: 'string' },
          onTrueStepId: { type: 'string' },
          onFalseStepId: { type: 'string' },
          approvalPrompt: { type: 'string' },
          answerSpec: { type: 'string' },
          maxIterations: { type: 'integer' },
        },
        required: ['instruction'],
        additionalProperties: false,
      },
    },
    output: { type: 'string' },
    completion: { type: 'string' },
    edges: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          branch: { type: 'string', enum: ['yes', 'no'] },
        },
        required: ['from', 'to'],
        additionalProperties: false,
      },
    },
    executionMode: { type: 'string', enum: ['single_turn', 'dag'] },
    inputFields: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: {
            type: 'string',
            enum: ['text', 'textarea', 'select', 'number', 'boolean', 'json', 'file', 'image', 'directory'],
          },
          required: { type: 'boolean' },
          placeholder: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          multiple: { type: 'boolean' },
          defaultValue: {},
        },
        required: ['name', 'type'],
        additionalProperties: false,
      },
    },
    outputMode: { type: 'string', enum: ['markdown', 'json', 'table'] },
    inputPresets: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          values: { type: 'object', properties: {}, additionalProperties: true },
        },
        required: ['name', 'values'],
        additionalProperties: false,
      },
    },
    notifyPolicy: { type: 'string', enum: ['always', 'on_error_only', 'never'] },
    silentWhenNoUpdate: { type: 'boolean' },
    allowWorkspaceWrite: { type: 'boolean' },
    preRunGuard: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['none', 'workspace_changed', 'git_dirty', 'file_exists'] },
        path: { type: 'string' },
        applyOnManual: { type: 'boolean' },
      },
      required: ['mode'],
      additionalProperties: false,
    },
    workspacePath: { type: 'string' },
    permissionPolicy: { type: 'string', enum: ['ask', 'workspace_auto', 'trusted'] },
    browserProfile: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['default', 'own', 'named', 'disabled'] },
        profileId: { type: 'string' },
      },
      required: ['mode'],
      additionalProperties: false,
    },
    selection: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['direct', 'modelRoute', 'providerRoute'] },
        connectionId: { type: 'string' },
        modelId: { type: 'string' },
        routeId: { type: 'string' },
        modelKey: { type: 'string' },
        effort: { type: 'string' },
        fast: { type: 'boolean' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  required: ['name', 'goal', 'steps', 'output'],
  additionalProperties: false,
};

export const botCallTools: ToolDefinition[] = [
  {
    name: 'create_flow',
    description: 'Create a Flow template (use schedule_create for timers).',
    inputSchema: {
      type: 'object',
      properties: {
        definition: FLOW_DEFINITION_SCHEMA,
        skillIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Skill IDs.',
        },
      },
      required: ['definition'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'invoke_flow',
    description: 'Run a Flow by flowId (from list_flows).',
    inputSchema: {
      type: 'object',
      properties: {
        flowId: { type: 'string' },
        input: {
          type: 'object',
          properties: {},
          additionalProperties: true,
        },
        fromStepId: { type: 'string' },
        stepId: { type: 'string' },
      },
      required: ['flowId', 'input'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

export const flowRequestApprovalSchema = z.strictObject({
  stepId: z.string().trim().min(1).max(120).describe('Declared Flow step ID with kind="approval".'),
  prompt: z.string().trim().min(1).max(1000).describe('Approval question or checkpoint summary shown to the user.'),
  details: z.string().trim().max(2000).optional().describe('Optional supporting context for the reviewer.'),
});

export const FLOW_REQUEST_APPROVAL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'flow_request_approval',
  domain: 'flow_bot',
  description:
    'Pause the current Flow at a declared kind="approval" checkpoint step to wait for human approval or rejection before continuing.',
  schema: flowRequestApprovalSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const delegateToBotSchema = z.strictObject({
  botId: z.string().trim().min(1).max(200).describe('Target active BOT ID from list_bots (cannot be your own BOT ID).'),
  request: z
    .string()
    .trim()
    .min(1)
    .max(24_000)
    .describe('Clear, self-contained task or question delegated to the target BOT.'),
  attachmentPaths: z
    .array(z.string().trim().min(1).max(1024))
    .min(1)
    .max(MAX_HANDOFF_FILES)
    .optional()
    .describe(
      'Optional workspace-relative (or authorized) file paths from your own workspace to hand off read-only to the target BOT (max 10 files, <= 50 MiB total). Never pass credentials or sensitive files.',
    ),
});

export const DELEGATE_TO_BOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'delegate_to_bot',
  domain: 'flow_bot',
  description:
    'Delegate a focused task or question to another active specialist BOT and return its result (runs in an isolated call session with cycle and depth <= 3 protection).',
  guidance:
    'Call list_bots first to pick the best specialist BOT by its summary. Provide all necessary context in request; never delegate to yourself. When reporting delegated findings back to the user, lead with items requiring user decision, action, or attention (one line each), followed by at most 3 brief points on what is new, omitting routine checks that found nothing and unchanged "all OK" boilerplate unless a full report was requested.',
  searchAlias: 'delegate_to_bot call_bot invoke_bot ask_bot send_message teammate 委托 交给其他bot 协作 调用助手',
  schema: delegateToBotSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const flowCallTool: ToolDefinition = {
  name: 'invoke_bot',
  description: 'Request a result from a specific BOT for a declared Flow step.',
  inputSchema: {
    type: 'object',
    properties: {
      botId: { type: 'string', description: 'Target active BOT ID.' },
      request: { type: 'string', description: 'Explicit request prompt passed to the target BOT.' },
      stepId: { type: 'string', description: 'Declared Flow step id with kind="object_call".' },
    },
    required: ['botId', 'request', 'stepId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const listFlowsSchema = z.strictObject({
  query: z.string().trim().min(1).max(160).optional().describe('Optional keyword filter matching Flow name or goal.'),
  limit: z.number().int().min(1).max(50).optional().describe('Max active Flows returned (default 20, max 50).'),
});

export const getFlowSchema = z.strictObject({
  flowId: z.string().trim().min(1).max(180).describe('Active Flow ID returned by list_flows.'),
});

export const deleteFlowSchema = z.strictObject({
  flowId: z.string().trim().min(1).max(180).describe('Active Flow ID returned by list_flows.'),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .optional()
    .describe('Optional brief reason for deleting/archiving this Flow.'),
});

export const listBotsSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .optional()
    .describe('Optional keyword filter matching BOT name, group name, or responsibilities.'),
  groupId: z
    .string()
    .trim()
    .min(1)
    .max(180)
    .optional()
    .describe('Optional BOT group ID filter (or "ungrouped" for ungrouped BOTs).'),
  limit: z.number().int().min(1).max(50).optional().describe('Max active BOTs returned (default 30, max 50).'),
});

export const LIST_FLOWS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'list_flows',
  domain: 'flow_bot',
  description:
    'List active reusable Flows (id, name, goal, inputFields summary, outputMode) so you can invoke, inspect, delete, or schedule an existing Flow without guessing IDs (read-only).',
  guidance:
    'Use list_flows before invoke_flow, delete_flow, or schedule_create(mode="flow") when you do not already know the exact flowId.',
  schema: listFlowsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const GET_FLOW_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'get_flow',
  domain: 'flow_bot',
  description:
    'Read the full definition of an active Flow including its ordered steps, inputFields, presets, and output contract (read-only).',
  schema: getFlowSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const DELETE_FLOW_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'delete_flow',
  domain: 'flow_bot',
  description:
    'Delete (archive) an active Flow by flowId and pause any schedules attached to it. Requires user confirmation and can be undone (owner-only).',
  guidance:
    'Use list_flows first to find the exact flowId, then call delete_flow when the user asks to remove/delete a Flow (formerly Task).',
  searchAlias: 'delete_flow remove archive task flow 删除 移除 归档 任务 流程',
  schema: deleteFlowSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L3_destructive',
  exposure: 'deferred',
});

export const LIST_BOTS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'list_bots',
  domain: 'flow_bot',
  description:
    'List active BOTs and BOT groups (id, name, groupId, groupName, and brief responsibility summary — never private prompts or memories) so you understand workspace groups and what other BOTs do (read-only).',
  searchAlias: 'list_bots bot_groups groups peers team roster 分组 其他bot 协作',
  schema: listBotsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const OBJECT_DISCOVERY_SPECS: readonly BuiltinToolSpec[] = [LIST_FLOWS_SPEC, GET_FLOW_SPEC, LIST_BOTS_SPEC];
export const OBJECT_DISCOVERY_TOOL_NAMES = new Set(OBJECT_DISCOVERY_SPECS.map((spec) => spec.name));

function sanitizeRosterExcerpt(raw?: string, maxLength = 160): string | undefined {
  if (!raw) return undefined;
  const compact = raw
    .replace(
      /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g,
      '[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return undefined;
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 1)}…` : compact;
}

export interface WorkspaceRosterGroupView {
  id: string;
  name: string;
  memberBotIds: string[];
}

export interface WorkspaceRosterBotView {
  id: string;
  name: string;
  isSelf?: boolean;
  groupId?: string;
  groupName?: string;
  summary?: string;
  description?: string;
  runtime?: BotLiveRuntimeSummary;
}

export function buildVisibleWorkspaceRoster(
  store: Store,
  options: { selfBotId?: string; principalPolicy?: PrincipalAclPolicy; nonOwnerRun?: boolean } = {},
): {
  selfGroup?: { id: string; name: string };
  groups: WorkspaceRosterGroupView[];
  bots: WorkspaceRosterBotView[];
} {
  const { selfBotId, principalPolicy, nonOwnerRun } = options;
  const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
  const isExternalGuest = isExternalChannelGuestPolicy(memberAcl);
  const isRestricted = Boolean(nonOwnerRun || memberAcl);
  const isSelfOnlyIsolation = Boolean(isExternalGuest || (nonOwnerRun && !memberAcl));
  const rawGroups = store
    .list<BotGroup>(BOT_GROUPS_TABLE)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const groupById = new Map(rawGroups.map((g) => [g.id, g]));

  const visibleBots = store
    .list<Bot>('bots')
    .filter((bot) => !bot.archived && !bot.deleted)
    .filter((bot) => {
      if (!isRestricted) return true;
      if (memberAcl && !isExternalGuest) return isBotReadable(getBotGrantMode(memberAcl, bot.id));
      // External IM non-owner guests and external IM groups only expose the current BOT.
      return Boolean(selfBotId && bot.id === selfBotId);
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  const memberIdsByGroup = new Map<string, string[]>();
  for (const bot of visibleBots) {
    if (bot.groupId && groupById.has(bot.groupId)) {
      const list = memberIdsByGroup.get(bot.groupId) ?? [];
      list.push(bot.id);
      memberIdsByGroup.set(bot.groupId, list);
    }
  }

  // M18 zero-existence-leakage: non-owners only see groups that contain >= 1 readable BOT;
  // external IM guests and external IM groups hide host workspace group topology entirely.
  const groups: WorkspaceRosterGroupView[] = isSelfOnlyIsolation
    ? []
    : rawGroups
        .filter((group) => !isRestricted || (memberIdsByGroup.get(group.id)?.length ?? 0) > 0)
        .map((group) => ({
          id: group.id,
          name: group.name,
          memberBotIds: memberIdsByGroup.get(group.id) ?? [],
        }));
  const visibleGroupIds = new Set(groups.map((g) => g.id));

  let selfGroup: { id: string; name: string } | undefined;
  const bots: WorkspaceRosterBotView[] = visibleBots.map((bot) => {
    const group = bot.groupId && visibleGroupIds.has(bot.groupId) ? groupById.get(bot.groupId) : undefined;
    const isSelf = Boolean(selfBotId && bot.id === selfBotId);
    if (isSelf && group) {
      selfGroup = { id: group.id, name: group.name };
    }
    // Respect F14 prompt isolation: only share public `summary` (never private `role` instructions).
    const summary = sanitizeRosterExcerpt(bot.summary, 200);
    return {
      id: bot.id,
      name: bot.name,
      ...(isSelf ? { isSelf: true } : {}),
      ...(group ? { groupId: group.id, groupName: group.name } : {}),
      ...(summary ? { summary, description: summary } : {}),
    };
  });

  return { selfGroup, groups, bots };
}

export function formatWorkspaceRosterPrompt(
  store: Store,
  selfBotId: string,
  principalPolicy?: PrincipalAclPolicy,
  maxBots = 25,
  nonOwnerRun = false,
): { text?: string; fingerprint: string } {
  const roster = buildVisibleWorkspaceRoster(store, { selfBotId, principalPolicy, nonOwnerRun });
  const peerCount = roster.bots.filter((b) => b.id !== selfBotId).length;
  if (peerCount === 0 && roster.groups.length === 0) {
    return { fingerprint: 'solo' };
  }

  const lines: string[] = [
    'Workspace BOTs & groups (read-only overview; call list_bots for full list):',
    roster.selfGroup ? `- Your current group: ${roster.selfGroup.name}` : '- Your current group: Ungrouped',
  ];

  const byId = new Map(roster.bots.map((b) => [b.id, b]));
  let rendered = 0;
  let truncated = false;

  const formatBotLine = (bot: WorkspaceRosterBotView): string => {
    const selfTag = bot.isSelf ? ' (you)' : '';
    const desc = bot.description ? `: ${bot.description}` : '';
    return `  - ${bot.name}${selfTag}${desc}`;
  };

  for (const group of roster.groups) {
    const members = group.memberBotIds.map((id) => byId.get(id)).filter((b): b is WorkspaceRosterBotView => Boolean(b));
    if (members.length === 0) {
      lines.push(`- [Group: ${group.name}] (empty)`);
      continue;
    }
    lines.push(`- [Group: ${group.name}]`);
    for (const member of members) {
      if (rendered >= maxBots) {
        truncated = true;
        break;
      }
      lines.push(formatBotLine(member));
      rendered += 1;
    }
    if (truncated) break;
  }

  if (!truncated) {
    const ungrouped = roster.bots.filter((b) => !b.groupId);
    if (ungrouped.length > 0) {
      lines.push(roster.groups.length > 0 ? '- [Ungrouped]' : '- [Workspace BOTs]');
      for (const bot of ungrouped) {
        if (rendered >= maxBots) {
          truncated = true;
          break;
        }
        lines.push(formatBotLine(bot));
        rendered += 1;
      }
    }
  }

  if (truncated) {
    lines.push(`- (... ${roster.bots.length - rendered} more BOTs available via list_bots)`);
  }

  const textBlock = lines.join('\n');
  return {
    text: textBlock,
    fingerprint: digest({
      selfGroup: roster.selfGroup?.id ?? null,
      groups: roster.groups.map((g) => [g.id, g.name]),
      bots: roster.bots.map((b) => [b.id, b.name, b.groupId ?? null, b.description ?? null]),
    }),
  };
}

export function executeListBots(
  store: Store,
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  selfBotId?: string,
  nonOwnerRun = false,
): Data {
  const input = parseToolArguments(LIST_BOTS_SPEC.name, listBotsSchema, rawInput, LIST_BOTS_SPEC.inputSchema);
  const needle = input.query?.toLowerCase();
  const groupFilter = input.groupId;
  const limit = input.limit ?? 30;
  const roster = buildVisibleWorkspaceRoster(store, { selfBotId, principalPolicy, nonOwnerRun });

  const filtered = roster.bots.filter((bot) => {
    if (groupFilter) {
      if (groupFilter.toLowerCase() === 'ungrouped') {
        if (bot.groupId) return false;
      } else if (bot.groupId !== groupFilter) {
        return false;
      }
    }
    if (!needle) return true;
    return (
      bot.name.toLowerCase().includes(needle) ||
      (bot.description ?? '').toLowerCase().includes(needle) ||
      (bot.groupName ?? '').toLowerCase().includes(needle)
    );
  });

  const slice = filtered.slice(0, limit);
  const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
  const isExternalGuest = isExternalChannelGuestPolicy(memberAcl);
  const isSelfOnlyIsolation = Boolean(isExternalGuest || (nonOwnerRun && !memberAcl));
  const runtimeByBotId = !isSelfOnlyIsolation
    ? buildBotRuntimeSnapshots(
        store,
        slice.map((bot) => bot.id),
        { principalPolicy: memberAcl },
      )
    : undefined;
  const enrichedSlice = runtimeByBotId
    ? slice.map((bot) => {
        const runtime = runtimeByBotId.get(bot.id);
        return runtime ? { ...bot, runtime } : bot;
      })
    : slice;
  return {
    ...(roster.selfGroup ? { currentGroup: roster.selfGroup } : {}),
    groups: roster.groups,
    bots: enrichedSlice,
    total: filtered.length,
    hasMore: filtered.length > slice.length,
  };
}

export function executeListFlows(
  store: Store,
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  nonOwnerRun = false,
): Data {
  const input = parseToolArguments(LIST_FLOWS_SPEC.name, listFlowsSchema, rawInput, LIST_FLOWS_SPEC.inputSchema);
  const needle = input.query?.toLowerCase();
  const limit = input.limit ?? 20;
  const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
  const activeFlows = store
    .list<Flow>('flows')
    .filter((flow) => !flow.archived && !flow.deleted)
    .filter((flow) => {
      if (nonOwnerRun && !memberAcl) return false;
      return !memberAcl || getFlowGrantMode(memberAcl, flow.id) !== 'none';
    })
    .filter((flow) => !needle || flow.name.toLowerCase().includes(needle) || flow.goal.toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit);

  return {
    flows: activeFlows.map((flow) => ({
      id: flow.id,
      version: flow.version,
      name: flow.name,
      goal: flow.goal.slice(0, 240),
      stepCount: flow.steps.length,
      outputMode: flow.outputMode ?? 'markdown',
      inputFields: (flow.inputFields ?? []).map((field) => ({
        name: field.name,
        type: field.type,
        required: field.required === true,
      })),
    })),
    count: activeFlows.length,
  };
}

export function executeGetFlow(
  flows: Flows,
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  nonOwnerRun = false,
): Data {
  const input = parseToolArguments(GET_FLOW_SPEC.name, getFlowSchema, rawInput, GET_FLOW_SPEC.inputSchema);
  const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
  if ((nonOwnerRun && !memberAcl) || (memberAcl && getFlowGrantMode(memberAcl, input.flowId) === 'none')) {
    throw new HostError('FLOW_NOT_FOUND');
  }
  const flow = flows.active(input.flowId);
  return {
    flow: {
      id: flow.id,
      version: flow.version,
      name: flow.name,
      goal: flow.goal,
      steps: flow.steps,
      output: flow.output,
      ...(flow.completion ? { completion: flow.completion } : {}),
      outputMode: flow.outputMode ?? 'markdown',
      inputFields: flow.inputFields ?? [],
      inputPresets: flow.inputPresets ?? [],
      notifyPolicy: flow.notifyPolicy ?? 'always',
      silentWhenNoUpdate: flow.silentWhenNoUpdate === true,
      allowWorkspaceWrite: flow.allowWorkspaceWrite === true,
      ...(flow.workspacePath ? { workspacePath: flow.workspacePath } : {}),
    },
  };
}

export function createCalls(
  store: Store,
  runs: Runs,
  bots: Bots,
  flows: Flows,
  aclStore?: RemoteAclStore,
  attachments?: Attachments,
) {
  function resolvePolicy(execution: Execution): PrincipalAclPolicy | undefined {
    return resolveEffectiveRunPolicy(aclStore, execution.run);
  }

  function target(execution: Execution, name: string, input: Data): ObjectRef | undefined {
    const parent = execution.run.request.executor;
    const policy = resolvePolicy(execution);
    const memberAcl = resolveNonOwnerAclPolicy(policy);
    const nonOwner = isNonOwnerRun(execution.run, policy);
    if (name === 'create_flow' && parent.kind === 'bot') {
      if (nonOwner) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      // Validate the full Flow definition before prompting user approval so invalid proposals fail fast.
      flows.validateDefinition(input.definition, { strictKeys: true });
      if (input.skillIds !== undefined) {
        if (
          !Array.isArray(input.skillIds) ||
          input.skillIds.length > 20 ||
          !input.skillIds.every((item) => typeof item === 'string' && item.trim().length > 0)
        ) {
          throw new HostError('INVALID_FIELD', { field: 'skillIds', reason: 'Expected array of up to 20 Skill IDs.' });
        }
        for (const skillId of new Set(input.skillIds.map((s) => s.trim()))) {
          const row = store.get<Item & { enabled?: boolean; status?: string }>('skills', skillId);
          if (!row || row.status === 'removed') throw new HostError('SKILL_NOT_FOUND', { skillId });
          if (row.enabled !== true) throw new HostError('SKILL_DISABLED', { skillId });
        }
      }
      return;
    }
    if (name === 'delegate_to_bot' && parent.kind === 'bot') {
      const parsed = parseToolArguments(
        DELEGATE_TO_BOT_SPEC.name,
        delegateToBotSchema,
        input,
        DELEGATE_TO_BOT_SPEC.inputSchema,
      );
      if (parsed.botId === parent.id) {
        throw new HostError('OBJECT_CALL_CYCLE', { botId: parsed.botId });
      }
      if (nonOwner) {
        if (!memberAcl || !isBotWritable(getBotGrantMode(memberAcl, parsed.botId))) {
          throw new HostError('BOT_NOT_FOUND');
        }
      }
      const item = bots.active(parsed.botId);
      return { kind: 'bot', id: item.id };
    }
    if (name === 'invoke_flow' && (parent.kind === 'bot' || parent.kind === 'flow')) {
      const flowId = text(input.flowId, 'flowId', 200);
      if (nonOwner) {
        if (!memberAcl) throw new HostError('FLOW_NOT_FOUND');
        const mode = getFlowGrantMode(memberAcl, flowId);
        if (mode === 'none') throw new HostError('FLOW_NOT_FOUND');
        if (mode !== 'run') throw new HostError('ACL_FORBIDDEN');
      }
      const item = flows.active(flowId);
      const fromStepId = optionalText(input.fromStepId, 'fromStepId', 120);
      if (fromStepId && !item.steps.some((s) => s.id === fromStepId)) {
        throw new HostError('INVALID_FLOW_STEP', { stepId: fromStepId, field: 'fromStepId' });
      }
      if (parent.kind === 'flow') {
        const stepId = text(input.stepId, 'stepId', 120);
        const planned = stepOfKind(execution, stepId, 'flow_call');
        if (!planned || (planned.targetFlowId && planned.targetFlowId !== item.id)) {
          throw new HostError('FLOW_STEP_NOT_ALLOWED', { stepId });
        }
      }
      flows.prepareInput(item, object(input.input, 'input'));
      return { kind: 'flow', id: item.id };
    }
    if (name === 'invoke_bot' && parent.kind === 'flow') {
      const botId = text(input.botId, 'botId', 200);
      if (nonOwner) {
        if (!memberAcl || !isBotWritable(getBotGrantMode(memberAcl, botId))) {
          throw new HostError('BOT_NOT_FOUND');
        }
      }
      const item = bots.active(botId);
      text(input.request, 'request');
      const stepId = text(input.stepId, 'stepId', 120);
      const planned = stepOfKind(execution, stepId, 'object_call');
      if (!planned || (planned.targetBotId && planned.targetBotId !== item.id)) {
        throw new HostError('FLOW_STEP_NOT_ALLOWED', { stepId });
      }
      return { kind: 'bot', id: item.id };
    }
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  function stepOfKind(execution: Execution, stepId: string, kind: 'object_call' | 'flow_call') {
    const steps = execution.prepared.metadata?.steps;
    return Array.isArray(steps)
      ? (steps.find((item) => item && item.id === stepId && item.kind === kind) as
          | { id: string; required: boolean; targetBotId?: string; targetFlowId?: string }
          | undefined)
      : undefined;
  }
  function step(execution: Execution, stepId: string) {
    return stepOfKind(execution, stepId, 'object_call') ?? stepOfKind(execution, stepId, 'flow_call');
  }
  function isPinnedFlowStepTarget(
    execution: Execution,
    name: string,
    input: Data,
    child: ObjectRef | undefined,
  ): boolean {
    if (!child || execution.run.request.executor.kind !== 'flow') return false;
    const stepId = typeof input.stepId === 'string' ? input.stepId.trim() : '';
    if (!stepId) return false;
    if (name === 'invoke_bot' && child.kind === 'bot') {
      const planned = stepOfKind(execution, stepId, 'object_call');
      return Boolean(planned?.targetBotId && planned.targetBotId === child.id);
    }
    if (name === 'invoke_flow' && child.kind === 'flow') {
      const planned = stepOfKind(execution, stepId, 'flow_call');
      return Boolean(planned?.targetFlowId && planned.targetFlowId === child.id);
    }
    return false;
  }
  function lineage(execution: Execution, child: ObjectRef) {
    let current = runs.get(execution.run.id);
    let depth = 0;
    const seen = new Set<string>();
    if (!current || terminal.has(current.status) || current.status === 'cancelling')
      throw new HostError('RUN_CANCELLED');
    let root = current.id;
    while (current) {
      if (seen.has(current.id)) throw new HostError('OBJECT_CALL_CYCLE');
      seen.add(current.id);
      const previous = current.request.executor;
      if (previous.kind === child.kind && previous.id === child.id) throw new HostError('OBJECT_CALL_CYCLE');
      root = current.id;
      depth++;
      if (depth > 3) throw new HostError('OBJECT_CALL_DEPTH');
      current = current.request.parentRunId ? runs.get(current.request.parentRunId) : undefined;
    }
    return root;
  }
  function create(execution: Execution, key: string, input: Data) {
    return store.transaction(() => {
      const existing = store.get<Item & { flowId: string; version: number }>('flow_creation_receipts', key);
      if (existing) return { flowId: existing.flowId, version: existing.version };
      const activeRun = runs.get(execution.run.id);
      if (!activeRun || terminal.has(activeRun.status) || activeRun.status === 'cancelling')
        throw new HostError('RUN_CANCELLED');
      const definition = object(input.definition, 'definition');
      flows.validateDefinition(definition, { strictKeys: true });
      const flow = flows.save(
        { definition },
        { kind: 'bot', id: execution.run.request.executor.id, runId: execution.run.id },
      );
      store.put('flow_creation_receipts', { id: key, flowId: flow.id, version: flow.version });
      return { flowId: flow.id, version: flow.version };
    });
  }

  async function invoke(
    execution: Execution,
    key: string,
    child: ObjectRef,
    input: Data,
    options?: { validatedHandoffFiles?: readonly ValidatedHandoffFile[]; attachments?: Attachments },
  ) {
    const activeAttachments = options?.attachments ?? attachments;
    const { childRunId } = store.transaction(() => {
      const previous = store.get<Call>(table, key);
      if (previous) return previous;
      const rootRunId = lineage(execution, child);
      const stepId = optionalText(input.stepId, 'stepId', 120);
      const isDagExecution = execution.prepared.metadata?.executionMode === 'dag';
      if (
        stepId &&
        store.list<Call>(table).some((row) => {
          if (row.parentRunId !== execution.run.id || row.stepId !== stepId) return false;
          if (!isDagExecution) return true;
          const childStatus = runs.get(row.childRunId)?.status ?? row.status;
          return !terminal.has(childStatus);
        })
      ) {
        throw new HostError('FLOW_STEP_ALREADY_STARTED', { stepId });
      }
      const parentOrigin = execution.run.request.origin ?? {};
      const fromStepId = child.kind === 'flow' ? optionalText(input.fromStepId, 'fromStepId', 120) : undefined;
      let stepCapRank: number | undefined;
      if (execution.run.request.executor.kind === 'flow' && stepId) {
        const parentFlowRecord = store.get<
          Item & { permissionPolicy?: string; steps?: Array<{ id?: string; capChildPolicyToFlow?: boolean }> }
        >(STORE_TABLES.flows, execution.run.request.executor.id);
        const matchedStep = Array.isArray(parentFlowRecord?.steps)
          ? parentFlowRecord.steps.find((s) => s?.id === stepId)
          : undefined;
        if (matchedStep?.capChildPolicyToFlow === true) {
          const parentFlowRank = permissionPolicyRank(parentFlowRecord?.permissionPolicy, 'flow');
          const inheritedCap =
            typeof parentOrigin.maxPermissionPolicyRank === 'number' ? parentOrigin.maxPermissionPolicyRank : 2;
          stepCapRank = Math.min(parentFlowRank, inheritedCap);
        }
      }
      const propagatedOrigin: Data = {
        ...extractPreservedParentOrigin(parentOrigin),
        ...(isUnattendedFailClosedRun(execution.run) ? { unattended: true } : {}),
        ...(stepCapRank !== undefined ? { maxPermissionPolicyRank: stepCapRank } : {}),
        callId: key,
        caller: execution.run.request.executor,
        ...(fromStepId ? { fromStepId } : {}),
      };
      const callerRef = execution.run.request.executor;
      const callerRecord = store.get<Item & { name?: string }>(
        callerRef.kind === 'bot' ? 'bots' : 'flows',
        callerRef.id,
      );
      const callerName =
        typeof callerRecord?.name === 'string' && callerRecord.name.trim() ? callerRecord.name.trim() : callerRef.id;
      const isUnattendedParent = isUnattendedFailClosedRun(execution.run);
      const callSessionTitle = formatDelegationSessionTitle(callerRef.kind, callerName, isUnattendedParent);
      const delegationScope = resolveDelegationScope(execution.run);
      const callPurposeRef = resolveDelegationSessionRef(callerRef.id, delegationScope, isUnattendedParent);
      const callOwnership = delegationScope.isIsolatedFromOwner
        ? { ownerPrincipalId: delegationScope.principalId, visibility: 'private' as const }
        : undefined;
      const callSessionId =
        child.kind === 'bot'
          ? bots.ensureSession(child.id, 'call', callPurposeRef, callSessionTitle, callOwnership)
          : undefined;
      const handoffFiles = options?.validatedHandoffFiles ?? [];
      if (handoffFiles.length > 0 && child.kind === 'bot' && !activeAttachments) {
        throw new HostError('TOOL_NOT_AVAILABLE', {
          toolName: 'delegate_to_bot',
          reason: 'Attachment storage is unavailable for cross-BOT file handoff.',
        });
      }
      const stagedHandoff =
        child.kind === 'bot' && callSessionId && handoffFiles.length > 0 && activeAttachments
          ? stageOutboundHandoffFiles({
              attachments: activeAttachments,
              files: handoffFiles,
              targetBotId: child.id,
              callerBotName: callerName,
              principalId: delegationScope.principalId,
            })
          : [];
      let run: Run;
      try {
        run = runs.start({
          requestId: 'call:' + digest(key),
          trigger: 'object_call',
          executor: child,
          target: child.kind === 'flow' ? { flowId: child.id } : { sessionId: callSessionId! },
          input: child.kind === 'flow' ? object(input.input, 'input') : { text: text(input.request, 'request') },
          ...(stagedHandoff.length > 0 ? { inputRefs: stagedHandoff.map((m) => m.id) } : {}),
          parentRunId: execution.run.id,
          origin: propagatedOrigin,
        });
      } catch (err) {
        if (stagedHandoff.length > 0 && activeAttachments && child.kind === 'bot') {
          cleanupUnboundHandoffFiles(activeAttachments, child.id, stagedHandoff);
        }
        throw err;
      }
      if (stagedHandoff.length > 0 && activeAttachments && child.kind === 'bot' && callSessionId) {
        finalizeStagedHandoffFiles({
          attachments: activeAttachments,
          targetBotId: child.id,
          staged: stagedHandoff,
          acceptedInputRefs: run.request.inputRefs,
          sessionId: callSessionId,
          childRunId: run.id,
        });
      }
      return store.put<Call>(table, {
        id: key,
        rootRunId,
        parentRunId: execution.run.id,
        childRunId: run.id,
        executor: execution.run.request.executor,
        target: child,
        required: stepId ? step(execution, stepId)?.required !== false : true,
        stepId,
        status: run.status,
        createdAt: Date.now(),
      });
    });
    const childRun = await runs.wait(childRunId, execution.signal);
    const childUnattendedBlocked = childRun.result?.unattendedBlocked;
    if (
      isUnattendedFailClosedRun(execution.run) &&
      childUnattendedBlocked &&
      typeof childUnattendedBlocked === 'object' &&
      !Array.isArray(childUnattendedBlocked)
    ) {
      recordRunUnattendedBlock(store, execution.run.id, childUnattendedBlocked as RunUnattendedBlockRecord);
    }
    const childMcpAuthRequired = childRun.result?.mcpAuthRequired;
    if (
      childMcpAuthRequired &&
      typeof childMcpAuthRequired === 'object' &&
      !Array.isArray(childMcpAuthRequired) &&
      typeof (childMcpAuthRequired as Partial<RunMcpAuthRequiredRecord>).serverId === 'string' &&
      typeof (childMcpAuthRequired as Partial<RunMcpAuthRequiredRecord>).serverName === 'string' &&
      ((childMcpAuthRequired as Partial<RunMcpAuthRequiredRecord>).code === 'MCP_AUTH_REQUIRED' ||
        (childMcpAuthRequired as Partial<RunMcpAuthRequiredRecord>).code === 'MCP_AUTH_EXPIRED')
    ) {
      const authRecord = childMcpAuthRequired as RunMcpAuthRequiredRecord;
      recordRunMcpAuthRequired(store, execution.run.id, {
        serverId: authRecord.serverId,
        serverName: authRecord.serverName,
        code: authRecord.code,
        detectedAt: typeof authRecord.detectedAt === 'number' ? authRecord.detectedAt : Date.now(),
      });
    }
    const childBrowserAuthRequired = childRun.result?.browserAuthRequired;
    if (
      childBrowserAuthRequired &&
      typeof childBrowserAuthRequired === 'object' &&
      !Array.isArray(childBrowserAuthRequired) &&
      typeof (childBrowserAuthRequired as Partial<RunBrowserAuthRequiredRecord>).profileKey === 'string' &&
      typeof (childBrowserAuthRequired as Partial<RunBrowserAuthRequiredRecord>).profileName === 'string'
    ) {
      const browserAuth = childBrowserAuthRequired as RunBrowserAuthRequiredRecord;
      recordRunBrowserAuthRequired(
        store,
        execution.run.id,
        {
          profileKey: browserAuth.profileKey,
          profileName: browserAuth.profileName,
          ...(browserAuth.url ? { url: browserAuth.url } : {}),
          ...(browserAuth.domain ? { domain: browserAuth.domain } : {}),
          ...(browserAuth.source ? { source: browserAuth.source } : {}),
          detectedAt: typeof browserAuth.detectedAt === 'number' ? browserAuth.detectedAt : Date.now(),
        },
        { explicitHandoff: browserAuth.source === 'browser_handoff' },
      );
    }
    const row = store.get<Call>(table, key);
    if (row)
      store.put<Call>(table, {
        ...row,
        status: childRun.status,
        needsVerification: childRun.needsVerification === true,
      });
    if (childRun.needsVerification)
      throw new HostError('CHILD_RESULT_UNKNOWN', buildChildResultUnknownDetails(childRun));
    if (
      execution.run.request.executor.kind === 'flow' &&
      row?.stepId &&
      execution.prepared.metadata?.executionMode !== 'dag'
    ) {
      recordFlowStep(execution.prepared, row.stepId, row.required, childRun.status, childRun.error);
    }
    let artifacts: DelegationArtifactSummary[] = [];
    const canMirrorDeliverables = childRun.status === 'succeeded' || childRun.status === 'partial';
    if (
      canMirrorDeliverables &&
      child.kind === 'bot' &&
      execution.run.request.executor.kind === 'bot' &&
      activeAttachments
    ) {
      const delegationScope = resolveDelegationScope(execution.run);
      const callerSessionId =
        typeof execution.run.request.target.sessionId === 'string' && execution.run.request.target.sessionId.trim()
          ? execution.run.request.target.sessionId.trim()
          : undefined;
      const allowHostAttachmentPaths = !delegationScope.isIsolatedFromOwner;
      const mirrored = mirrorChildDeliverablesToCaller({
        store,
        attachments: activeAttachments,
        childRunId,
        callerBotId: execution.run.request.executor.id,
        callerSessionId,
        principalId: delegationScope.principalId,
        allowHostAttachmentPaths,
      });
      artifacts = mirrored.artifacts;
      if (artifacts.length > 0) {
        appendRunReadFilePaths(execution, artifacts);
      }
      if (allowHostAttachmentPaths && mirrored.mirroredMetas.length > 0) {
        recordSessionDelegationAttachments(
          store,
          execution.run.request.executor.id,
          callerSessionId,
          mirrored.mirroredMetas,
        );
      }
    }
    return {
      status: childRun.status,
      result: childRun.text.slice(0, 24_000),
      error: childRun.error,
      ...(childRun.errorDetail ? { errorDetail: childRun.errorDetail } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  }
  return {
    target,
    isPinnedFlowStepTarget,
    lineage,
    create,
    invoke,
    handlers: {
      'runs.children': (input: Data) => {
        const runId = text(input.runId, 'runId', 200);
        if (!runs.get(runId)) throw new HostError('RUN_NOT_FOUND');
        return store
          .list<Call>(table)
          .filter((row) => row.parentRunId === runId)
          .map((row) => {
            const childRun = runs.get(row.childRunId);
            const targetRecord = store.get<Item & { name?: string }>(
              row.target.kind === 'bot' ? 'bots' : 'flows',
              row.target.id,
            );
            const targetName =
              typeof targetRecord?.name === 'string' && targetRecord.name.trim() ? targetRecord.name.trim() : undefined;
            const durationMs =
              childRun?.timing?.durationMs ??
              (childRun?.endedAt
                ? Math.max(0, childRun.endedAt - (childRun.startedAt ?? childRun.createdAt))
                : undefined);
            const trimmedText = childRun?.text?.trim();
            const resultExcerpt = trimmedText
              ? redactOutboundText(trimmedText.replace(/\s+/g, ' ').slice(0, 480)).slice(0, 240)
              : undefined;
            const redactedError = childRun?.error ? redactOutboundText(childRun.error) : undefined;
            return {
              ...row,
              status: childRun?.status ?? row.status,
              ...(targetName ? { targetName } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(resultExcerpt ? { resultExcerpt } : {}),
              ...(redactedError ? { error: redactedError } : {}),
              ...(childRun?.errorDetail ? { errorDetail: childRun.errorDetail } : {}),
              ...(childRun?.needsVerification ? { needsVerification: true } : {}),
            };
          });
      },
    },
  };
}
