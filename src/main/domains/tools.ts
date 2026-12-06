import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type ObjectRef,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
  type ToolAnnotations,
  type ToolApprovalTier,
  type ToolDefinition,
  type ToolExposureTier,
  type ValidatePreparedContext,
} from '../../shared/host';
import { normalizeBrowserProfileBinding } from '../../shared/browser';
import { formatToolStepErrorDetail } from '../../shared/tool-errors';
import { redactOutboundText, redactValue } from '../diagnostics/redact';
import { buildAttentionPresentation, truncateUtf8Safe } from './attention-presenter';
import { digest, id, integer, object, optionalText, terminal, text, version } from './common';
import { isWorkspaceSkillId } from './skill-files';
import { checkExecutor, executorRef, type createSkills } from './skills';
import { isSystemSkillId } from './system-skills';
import {
  botCallTools,
  type createCalls,
  DELEGATE_TO_BOT_SPEC,
  DELETE_FLOW_SPEC,
  deleteFlowSchema,
  executeGetFlow,
  executeListBots,
  executeListFlows,
  FLOW_REQUEST_APPROVAL_SPEC,
  flowRequestApprovalSchema,
  LIST_BOTS_SPEC,
  OBJECT_DISCOVERY_SPECS,
  OBJECT_DISCOVERY_TOOL_NAMES,
  flowCallTool,
} from './object-calls';
import type { Bots } from './bots';
import type { createBotGroups } from './bot-groups';
import type { createGroupChats } from './group-chats';
import { ASK_USER_SPEC, executeAskUser } from './ask-user-tool';
import { executeRequestUserLocation, REQUEST_USER_LOCATION_SPEC } from './device-location-tool';
import { executeOfferMobileActions, OFFER_MOBILE_ACTIONS_SPEC } from './mobile-action-tools';
import type { ProactiveDomain } from './proactive';
import {
  executeProactiveTool,
  isBackgroundProactiveEligibleRun,
  PROACTIVE_CHECKLIST_MANAGE_SPEC,
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_RECENT_ACTIVITY_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
  PROACTIVE_TOOL_NAMES,
} from './proactive-tools';
import {
  AWAIT_EVENT_SPEC,
  CLOSE_WAIT_SPEC,
  LIST_WAITS_SPEC,
  WAIT_TOOL_NAMES,
  WAIT_TOOL_SPECS,
  type WaitsDomain,
} from './waits';
import {
  WATCHER_CREATE_SPEC,
  WATCHER_LIST_SPEC,
  WATCHER_SET_ENABLED_SPEC,
  WATCHER_TOOL_NAMES,
  WATCHER_TOOL_SPECS,
  type WatchersDomain,
} from './watchers';
import {
  WEBHOOK_CREATE_SPEC,
  WEBHOOK_LIST_SPEC,
  WEBHOOK_SET_ENABLED_SPEC,
  WEBHOOK_TOOL_NAMES,
  WEBHOOK_TOOL_SPECS,
  type createInboundWebhooks,
} from './webhooks';
import {
  executeSecretHandoffTool,
  REQUEST_MCP_SETUP_SPEC,
  REQUEST_SECRET_HANDOFF_SPEC,
  SECRET_HANDOFF_TOOL_NAMES,
  VAULT_LIST_SPEC,
} from './secret-handoff-tools';
import {
  BOT_COLLAB_TOOL_NAMES,
  CANCEL_BOT_TASK_SPEC,
  executeBotCollabTool,
  GET_BOT_TASK_SPEC,
  MANAGE_GROUP_CHAT_SPEC,
  START_BOT_TASK_SPEC,
  START_SIDE_TASK_SPEC,
} from './bot-collab-tools';
import {
  executeSessionLifecycleTool,
  SESSION_LIFECYCLE_TOOL_NAMES,
  SESSION_LIFECYCLE_TOOL_SPECS,
  SESSION_MANAGE_SPEC,
} from './session-tools';
import {
  CHANNEL_LIST_TARGETS_SPEC,
  CHANNEL_OUTBOUND_TOOL_NAMES,
  CHANNEL_SEND_MESSAGE_SPEC,
  executeChannelOutboundTool,
  type ChannelBridge,
} from './channel-outbound-tools';
import {
  DOCS_INSPECT_PDF_SPEC,
  DOCS_MAKE_DOCX_SPEC,
  DOCS_MAKE_PPTX_SPEC,
  DOCS_MAKE_XLSX_SPEC,
  DOCS_READ_SHEET_SPEC,
  executeOfficeDocsTool,
  OFFICE_DOCS_TOOL_NAMES,
} from './office-docs-tools';
import {
  ANDROID_TOOL_SPECS,
  CODE_NAV_SPECS,
  ENGINEERING_TOOL_NAMES,
  executeEngineeringTool,
  SSH_TOOL_SPECS,
  type EngineeringCapabilities,
  type EngineeringCommandRunner,
  type SshConfigDiscoverer,
} from './engineering-tools';
import {
  ARCHIVE_BOT_SPEC,
  BOT_LIFECYCLE_TOOL_NAMES,
  CREATE_BOT_SPEC,
  executeBotLifecycleTool,
  GET_BOT_SPEC,
  MANAGE_BOT_GROUP_SPEC,
  UPDATE_BOT_SPEC,
} from './bot-lifecycle-tools';
import {
  BIND_SKILL_SPEC,
  CREATE_SKILL_SPEC,
  executeSkillLifecycleTool,
  READ_SKILL_FILE_SPEC,
  READ_SKILL_SPEC,
  SKILL_LIFECYCLE_TOOL_NAMES,
  UPDATE_SKILL_SPEC,
} from './skill-lifecycle-tools';
import {
  executeFlowLifecycleTool,
  FLOW_LIFECYCLE_TOOL_NAMES,
  GET_FLOW_RUN_SPEC,
  LIST_FLOW_RUNS_SPEC,
  UPDATE_FLOW_SPEC,
} from './flow-lifecycle-tools';
import type { createAvatars } from './avatars';
import type { ApprovalRules } from './approval-rules';
import type { ControlActions } from './control-actions';
import type { Memories } from './memory';
import { clearSessionHandoffApprovals } from '../models/dispatch';
import type { createMcp, McpServerRecord } from './mcp';
import { extractToolUiBlocks } from './mcp-apps';
import type { createReviews } from './memory-reviews';
import { markFlowEarlyExit, recordFlowStep, type Flows, type FlowStep } from './flows';
import type { TurnChanges } from './turn-changes';
import { compileInteractiveCard, RENDER_INTERACTIVE_CARD_TOOL } from './interactive-card';
import {
  BROWSER_ACT_SPEC,
  BROWSER_CONSOLE_NETWORK_SPEC,
  BROWSER_DIALOG_SPEC,
  BROWSER_EVALUATE_SPEC,
  BROWSER_EXPORT_PDF_SPEC,
  BROWSER_FILL_SECRET_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BROWSER_READ_SPEC,
  BROWSER_RUN_SCRIPT_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  BROWSER_TABS_SPEC,
  BROWSER_UPLOAD_SPEC,
  BUILTIN_BROWSER_SPECS,
  isAnyBrowserToolName,
  LEGACY_BROWSER_TOOL_NAMES,
  resolveRunBrowserProfile,
  type BrowserRunContext,
  type createControlledBrowser,
} from '../integrations/browser';
import { canAccessBotMemory, resolveRunPrincipalId, type PrincipalAclPolicy, type RemoteAclStore } from '../remote/acl';
import { COMPUTER_USE_GRANT_NAME, isComputerToolName, type createComputerUse } from '../integrations/computer-use';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import {
  APP_CAPABILITIES_SPEC,
  APP_SETTINGS_RESET_SPEC,
  APP_SETTINGS_UPDATE_SPEC,
  executeSettingsTool,
  OPEN_SETTINGS_LINK_SPEC,
  SETTINGS_TOOL_NAMES,
  SETTINGS_TOOL_SPECS,
  type SettingsBridge,
} from './settings-tools';
import {
  advertisedJsonSchema,
  buildDiscoveryTools,
  defineBuiltinTool,
  DISCOVERY_TOOL_NAMES,
  executeToolDescribe,
  normalizeDomainPrefixedToolName,
  normalizeToolCallInput,
  executeToolSearch,
  parseToolArguments,
  TOOL_CALL_NAME,
  TOOL_DESCRIBE_NAME,
  TOOL_SEARCH_NAME,
  toolCallSchema,
  toToolDefinition,
  type BuiltinToolDomain,
  type BuiltinToolSpec,
} from './tool-registry';
import {
  directoryIdentity,
  EDIT_FILE_SPEC,
  executeListFiles,
  executeReadFile,
  executeReadImage,
  executeSearchFiles,
  executeWorkspaceWrite,
  hasWorkspaceReadAccess,
  LIST_FILES_SPEC,
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  resolveExecutorWorkspace,
  SEARCH_FILES_SPEC,
  WORKSPACE_READ_SPECS,
  WORKSPACE_WRITE_SPECS,
  WRITE_FILE_SPEC,
} from './workspace-tools';
import { executeRunShell, isShellAllowed, RUN_SHELL_SPEC } from './shell-tool';
import {
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isInteractiveOwnerTurn,
  isNonOwnerRun,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
} from './trusted-policy';
import {
  clearRunBrowserAuthForOrigin,
  extractDomainFromUrl,
  recordRunBrowserAuthRequired,
  recordRunUnattendedBlock,
} from './run-guardrails';
import { executeHttpRequest, HTTP_REQUEST_SPEC } from './http-request-tool';
import { executeWebFetch, WEB_FETCH_SPEC } from './web-fetch';
import { WEB_SEARCH_SPEC, type createWebSearch } from './web-search';
import {
  ATTACH_FILE_SPEC,
  executeAttachFile,
  recordRunDeliverableAttachment,
  resolveAuthorizedFileForExport,
} from './attach-file-tool';
import { createToolResultCache, READ_TOOL_RESULT_SPEC } from './tool-result-cache';
import { isVaultExecutorAllowed, type Vault } from './vault';
import {
  executeScheduleTool,
  SCHEDULE_TOOL_NAMES,
  scheduleSpecsForRun,
  type ScheduleToolHooks,
} from './schedule-tools';

type Grant = Item & {
  version: number;
  executor: ObjectRef;
  toolName: string;
  resourcePath?: string;
  resourceIdentity?: string;
  ruleId?: string;
  purpose?: string;
  access: 'read' | 'write';
  expiresAt?: number;
  revoked: boolean;
  schemaDigest?: string;
  serverIdentity?: string;
  updatedAt: number;
};

type Receipt = Item & {
  runId: string;
  attemptId: string;
  toolCallId: string;
  toolName: string;
  fingerprint: string;
  status: 'waiting' | 'intent' | 'confirmed' | 'failed' | 'unknown';
  error?: string;
  updatedAt: number;
};

type Outcome = { ok: true; result: unknown } | { ok: false; error: HostError };

type PreparedToolIndex = {
  deferred: BuiltinToolSpec[];
  all: BuiltinToolSpec[];
};

const ledger = 'tool_receipts';
const grantsTable = 'grants';
const mcpOptOutsTable = 'mcp_server_optouts';
const computerOptOutsTable = 'computer_use_optouts';

type McpServerOptOut = Item & {
  executor: ObjectRef;
  serverId: string;
  disabledAt: number;
};

type ComputerUseOptOut = Item & {
  executor: ObjectRef;
  disabledAt: number;
};

function mcpOptOutKey(executor: ObjectRef, serverId: string): string {
  return `${executor.kind}:${executor.id}:${serverId}`;
}

function computerOptOutKey(executor: ObjectRef): string {
  return `${executor.kind}:${executor.id}`;
}
const MAX_HTML_PREVIEW_BYTES = 512_000;
const MAX_WRITE_INPUT_CHARS = 2_100_000;
export const MCP_PROGRESSIVE_DISCOVERY_THRESHOLD = 12;
const MAX_SESSION_APPROVAL_BUCKETS = 200;
const RETRYABLE_PRE_INTENT_VALIDATION_ERRORS = new Set([
  'INVALID_TOOL_ARGUMENTS',
  'MCP_INVALID_TOOL_INPUT',
  'INVALID_TOOL_INPUT',
  'INVALID_FIELD',
]);
const REMOTE_VALIDATION_ERROR_RE =
  /\b(validation_error|validation failed|invalid[_\s]+(params|parameters|arguments|input|property|properties|field|schema|request)|body failed validation|is not a property that exists|unexpected property|unknown property|missing required (property|field|parameter)|schema validation)\b/iu;
const NON_RECONCILABLE_STEP_ERRORS = new Set([
  'TOOL_APPROVAL_DENIED',
  'TOOL_PERMISSION_REQUIRED',
  'RESOURCE_OUT_OF_SCOPE',
  'UNATTENDED_ACTION_BLOCKED',
  'PROACTIVE_READ_ONLY_BLOCKED',
  'PLAN_MODE_WRITE_BLOCKED',
]);

function isRetryableRemoteValidationError(cause: unknown): boolean {
  if (!(cause instanceof HostError)) return false;
  if (cause.details?.needsVerification === true) return false;
  if (cause.code !== 'MCP_TOOL_ERROR') return false;
  if (cause.details?.rpcCode === -32602) return true;
  const message = typeof cause.details?.message === 'string' ? cause.details.message : '';
  return Boolean(message) && REMOTE_VALIDATION_ERROR_RE.test(message);
}

function reconcileDirectFlowToolSuccess(execution: Execution, effectiveName: string, availableNames: Set<string>) {
  if (execution.run.request.executor.kind !== 'flow') return;
  const metadata = execution.prepared.metadata;
  if (!metadata || metadata.dagExecution === true) return;
  const declaredSteps = Array.isArray(metadata.steps)
    ? (metadata.steps as Array<{ id?: unknown; kind?: unknown; toolName?: unknown; required?: unknown }>)
    : [];
  const matchingSteps = declaredSteps.filter(
    (step) =>
      step?.kind === 'tool' &&
      typeof step.id === 'string' &&
      typeof step.toolName === 'string' &&
      step.toolName.trim().length > 0 &&
      normalizeDomainPrefixedToolName(step.toolName.trim(), availableNames) === effectiveName,
  );
  // Only auto-reconcile when a single declared tool step uniquely binds this toolName.
  if (matchingSteps.length !== 1) return;
  const step = matchingSteps[0]!;
  const stepId = step.id as string;
  const stepResults = metadata.stepResults as
    | Record<string, { status?: string; required?: boolean; error?: string }>
    | undefined;
  const existing = stepResults?.[stepId];
  if (existing?.status === 'succeeded') return;
  if (existing?.status === 'failed' && NON_RECONCILABLE_STEP_ERRORS.has(existing.error ?? '')) return;
  recordFlowStep(execution.prepared, stepId, step.required === true, 'succeeded');
}

// ---------------------------------------------------------------------------
// Built-in Zod Tool Specifications (Memory, Presentation, Flow/Schedule Hooks)
// ---------------------------------------------------------------------------

const memorySearchSchema = z.strictObject({
  query: z.string().trim().min(1).max(200).describe('Lookup query.'),
  limit: z.number().int().min(1).max(10).optional(),
});

const memoryListSchema = z.strictObject({
  cursor: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const sessionHistorySearchSchema = z.strictObject({
  query: z.string().trim().min(1).max(200).describe('Search keywords.'),
  sessionId: z.string().trim().min(1).max(200).optional(),
  excludeCurrentSession: z.boolean().optional(),
  after: z.string().trim().min(1).max(40).optional().describe('24h, 7d, 30d, or ISO date.'),
  limit: z.number().int().min(1).max(10).optional(),
});

const sessionHistoryReadSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(200).describe('Conversation session ID from session_history_search.'),
  aroundMessageId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional message ID to center the window around.'),
  offset: z.number().int().min(0).max(50_000).optional(),
  limit: z.number().int().min(1).max(30).optional().describe('Number of messages to read (default 12, max 30).'),
});

const proposeMemorySchema = z.strictObject({
  text: z.string().trim().min(1).max(2000).describe('Preference or fact.'),
  targetMemoryId: z.string().trim().min(1).max(200).optional().describe('ID to update.'),
  until: z.string().trim().max(10).optional().describe('YYYY-MM-DD.'),
});

const forgetMemorySchema = z.strictObject({
  memoryId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Confirmed memory ID from memory_search or memory_list to disable.'),
  reason: z.string().trim().max(400).optional(),
});

const renderHtmlPreviewSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).describe('Preview title.'),
  html: z.string().min(1).describe('Self-contained offline HTML/SVG (<=512 KB).'),
  height: z.number().int().min(120).max(720).optional().describe('Initial height px.'),
});

const scheduleOpenItemSchema = z.strictObject({
  text: z.string().max(4000).describe('Unresolved item text, or empty string when resolved.'),
});

const flowNoUpdateSchema = z.strictObject({
  reason: z.string().max(400).optional(),
});

const MEMORY_SEARCH_SPEC = defineBuiltinTool({
  name: 'memory_search',
  domain: 'memory_history',
  description: 'Search confirmed memories of this BOT.',
  schema: memorySearchSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const MEMORY_LIST_SPEC = defineBuiltinTool({
  name: 'memory_list',
  domain: 'memory_history',
  description: 'List confirmed active memories for this BOT.',
  schema: memoryListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

const SESSION_HISTORY_SEARCH_SPEC = defineBuiltinTool({
  name: 'session_history_search',
  domain: 'memory_history',
  description: 'Search prior conversation messages of this BOT.',
  schema: sessionHistorySearchSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const SESSION_HISTORY_READ_SPEC = defineBuiltinTool({
  name: 'session_history_read',
  domain: 'memory_history',
  description:
    'Read full messages from a specific prior conversation session of this BOT (supports aroundMessageId or offset/limit).',
  schema: sessionHistoryReadSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

const PROPOSE_MEMORY_SPEC = defineBuiltinTool({
  name: 'propose_memory',
  domain: 'memory_history',
  description: 'Save or update BOT memory.',
  guidance:
    'Proactively call propose_memory when the user shares a lasting preference, standing instruction, correction, or durable project fact. Pass targetMemoryId when updating an existing memory. Never store temporary chatter or secrets.',
  searchAlias: 'propose_memory save_memory remember memory preference rule habit',
  schema: proposeMemorySchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const FORGET_MEMORY_SPEC = defineBuiltinTool({
  name: 'forget_memory',
  domain: 'memory_history',
  description:
    'Disable an existing confirmed memory of this BOT with explicit user confirmation (preserves revision history).',
  schema: forgetMemorySchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

const RENDER_HTML_PREVIEW_SPEC = defineBuiltinTool({
  name: 'render_html_preview',
  domain: 'presentation',
  description: 'Render offline HTML/SVG/JS in sandbox iframe.',
  schema: renderHtmlPreviewSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const SCHEDULE_OPEN_ITEM_SPEC = defineBuiltinTool({
  name: 'schedule_set_open_item',
  domain: 'schedule',
  description:
    'Persist one explicit unresolved item for the next run of this same schedule. Pass an empty string when resolved.',
  schema: scheduleOpenItemSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const SCHEDULE_NO_UPDATE_SPEC = defineBuiltinTool({
  name: 'schedule_report_no_update',
  domain: 'schedule',
  description:
    'Mark this scheduled BOT run as having no substantive update so it stays quiet without posting a redundant chat message or desktop notification.',
  schema: flowNoUpdateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const FLOW_NO_UPDATE_SPEC = defineBuiltinTool({
  name: 'flow_report_no_update',
  domain: 'flow_bot',
  description:
    'Mark this Flow run as cleanly concluded without downstream writes (e.g. zero new updates or an upstream blocker such as login required), clearing unexecuted required write steps instead of failing the run.',
  schema: flowNoUpdateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

const flowTool: ToolDefinition = {
  name: 'invoke_flow_tool',
  description: 'Execute an authorized tool for a declared Flow step with kind="tool".',
  inputSchema: {
    type: 'object',
    properties: {
      stepId: { type: 'string', description: 'Declared Flow step id with kind="tool".' },
      toolName: { type: 'string', description: 'Exact authorized tool name to execute for this step.' },
      arguments: {
        type: 'object',
        description:
          'JSON object of arguments matching the target tool inputSchema (pass {} if the tool takes no arguments).',
        properties: {},
        additionalProperties: true,
      },
    },
    required: ['stepId'],
    additionalProperties: true,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

function buildFlowToolDefinition(explicitToolSteps: readonly FlowStep[]): ToolDefinition {
  const stepIds = explicitToolSteps.map((step) => step.id);
  const mapping = explicitToolSteps
    .map((step) => `${step.id}${step.toolName ? ` -> ${step.toolName}` : ''}`)
    .join('; ');
  return {
    ...flowTool,
    description:
      `Execute an authorized tool for a declared Flow tool step. Valid stepId values: ${mapping}. ` +
      'Never pass instruction step IDs to invoke_flow_tool.',
    inputSchema: {
      ...flowTool.inputSchema,
      properties: {
        ...(flowTool.inputSchema.properties as Data),
        stepId: {
          type: 'string',
          ...(stepIds.length > 0 ? { enum: stepIds } : {}),
          description: `Declared Flow step id with kind="tool" (${stepIds.join(', ')}).`,
        },
      },
    },
  };
}

function extractMcpErrorText(result: Data): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && typeof block === 'object' && typeof (block as Data).text === 'string') {
        const cleaned = ((block as Data).text as string).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
        if (cleaned) parts.push(cleaned);
      }
      if (parts.join(' ').length >= 600) break;
    }
  }
  if (parts.length === 0 && typeof result.message === 'string') {
    parts.push(result.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim());
  }
  const combined = parts.join(' ').trim();
  return combined ? redactOutboundText(combined).slice(0, 600) : 'Tool returned isError=true';
}

function wrapStaticSpec(
  def: ToolDefinition,
  domain: BuiltinToolDomain,
  approvalTier: ToolApprovalTier,
  exposure: ToolExposureTier,
  annotations: ToolAnnotations,
  guidance?: string,
): BuiltinToolSpec {
  return {
    name: def.name,
    domain,
    description: def.description ?? def.name,
    guidance,
    schema: z.record(z.string(), z.unknown()),
    inputSchema: def.inputSchema ?? { type: 'object', properties: {} },
    annotations: def.annotations ?? annotations,
    approvalTier,
    exposure,
  };
}

const CREATE_FLOW_TOOL = botCallTools.find((tool) => tool.name === 'create_flow')!;
const INVOKE_FLOW_TOOL = botCallTools.find((tool) => tool.name === 'invoke_flow')!;

const CREATE_FLOW_SPEC = wrapStaticSpec(
  CREATE_FLOW_TOOL,
  'flow_bot',
  'L2_confirm',
  'direct',
  { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  'Pass definition as a JSON object (never a JSON string). Use schedule_create instead for simple timed reminders.',
);
const INVOKE_FLOW_SPEC = wrapStaticSpec(INVOKE_FLOW_TOOL, 'flow_bot', 'L2_confirm', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});
const INVOKE_BOT_SPEC = wrapStaticSpec(flowCallTool, 'flow_bot', 'L2_confirm', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});
function supportsInteractiveCard(run: Run): boolean {
  return (
    run.request.executor.kind === 'bot' &&
    (run.request.trigger === 'bot_message' ||
      run.request.trigger === 'schedule' ||
      run.request.trigger === 'schedule_trial')
  );
}

const RENDER_INTERACTIVE_CARD_SPEC = wrapStaticSpec(
  {
    ...RENDER_INTERACTIVE_CARD_TOOL,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  'presentation',
  'L0_auto',
  'direct',
  { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
);

const builtInMemoryTools = new Set([
  MEMORY_SEARCH_SPEC.name,
  MEMORY_LIST_SPEC.name,
  PROPOSE_MEMORY_SPEC.name,
  FORGET_MEMORY_SPEC.name,
  SESSION_HISTORY_SEARCH_SPEC.name,
  SESSION_HISTORY_READ_SPEC.name,
]);
const workspaceReadTools = new Set(WORKSPACE_READ_SPECS.map((spec) => spec.name));
const workspaceWriteTools = new Set(WORKSPACE_WRITE_SPECS.map((spec) => spec.name));
const crossTools = new Set(['create_flow', 'invoke_flow', 'invoke_bot', 'delegate_to_bot']);
const LARGE_LIFECYCLE_TOOLS = new Set([
  CREATE_BOT_SPEC.name,
  UPDATE_BOT_SPEC.name,
  CREATE_SKILL_SPEC.name,
  UPDATE_SKILL_SPEC.name,
  HTTP_REQUEST_SPEC.name,
  'create_flow',
  UPDATE_FLOW_SPEC.name,
  DOCS_MAKE_XLSX_SPEC.name,
  DOCS_MAKE_DOCX_SPEC.name,
  DOCS_MAKE_PPTX_SPEC.name,
]);
const MAX_LIFECYCLE_INPUT_CHARS = 256_000;
const browserSpecByName = new Map(BUILTIN_BROWSER_SPECS.map((spec) => [spec.name, spec]));
const destructiveToolPattern = /(?:delete|remove|unlink|rmdir|trash|erase|drop|destroy|purge)/i;
const toolCallInputSchema = advertisedJsonSchema(toolCallSchema);

function stepLabel(name: string, input: Data, serverName?: string, toolLabel?: string): string {
  if (name === TOOL_CALL_NAME) {
    const inner = typeof input.name === 'string' ? input.name : '';
    const innerArgs =
      input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Data)
        : {};
    if (inner) return stepLabel(inner, innerArgs, serverName, toolLabel);
    return 'Run deferred tool';
  }
  if (name === flowTool.name) {
    const inner = typeof input.toolName === 'string' ? input.toolName : '';
    const innerArgs =
      input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Data)
        : {};
    if (inner) return stepLabel(inner, innerArgs, serverName, toolLabel);
    return 'Run step tool';
  }
  if (name === TOOL_SEARCH_NAME) return 'Search built-in tools';
  if (name === TOOL_DESCRIBE_NAME) return 'Inspect tool schema';
  if (name === READ_FILE_SPEC.name) {
    const raw = typeof input.path === 'string' ? input.path : '';
    const file = raw.split(/[\\/]/).filter(Boolean).pop() || raw;
    return file ? `Read ${file}` : 'Read file';
  }
  if (name === LIST_FILES_SPEC.name) return 'List workspace files';
  if (name === SEARCH_FILES_SPEC.name) return 'Search workspace files';
  if (name === WRITE_FILE_SPEC.name || name === EDIT_FILE_SPEC.name) {
    const raw = typeof input.path === 'string' ? input.path : '';
    const file = raw.split(/[\\/]/).filter(Boolean).pop() || raw;
    const verb = name === WRITE_FILE_SPEC.name ? 'Write' : 'Edit';
    return file ? `${verb} ${file}` : `${verb} file`;
  }
  if (name === WEB_SEARCH_SPEC.name) {
    const query = typeof input.query === 'string' ? input.query.trim().slice(0, 60) : '';
    return query ? `Search web: ${query}` : 'Search web';
  }
  if (name === WEB_FETCH_SPEC.name) {
    const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
    try {
      const host = rawUrl ? new URL(rawUrl).hostname : '';
      return host ? `Read ${host}` : 'Read webpage';
    } catch {
      return 'Read webpage';
    }
  }
  if (name === HTTP_REQUEST_SPEC.name) {
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
    const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
    try {
      const host = rawUrl ? new URL(rawUrl).hostname : '';
      return host ? `${method} ${host}` : `HTTP ${method}`;
    } catch {
      return `HTTP ${method}`;
    }
  }
  if (name === BROWSER_OPEN_SPEC.name || name === 'browser_navigate') {
    const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
    try {
      const host = rawUrl ? new URL(rawUrl).hostname : '';
      return host ? `Open ${host} in browser` : 'Open page in browser';
    } catch {
      return 'Open page in browser';
    }
  }
  if (name === BROWSER_SNAPSHOT_SPEC.name) return 'Inspect browser page';
  if (name === BROWSER_ACT_SPEC.name) {
    const action = typeof input.action === 'string' ? input.action : 'act';
    return `Browser ${action}`;
  }
  if (name === BROWSER_READ_SPEC.name) return 'Read browser page text';
  if (name === BROWSER_SCREENSHOT_SPEC.name) return 'Capture browser screenshot';
  if (name === BROWSER_TABS_SPEC.name) return 'Manage browser tabs';
  if (name === BROWSER_DIALOG_SPEC.name) return 'Handle browser dialog';
  if (name === BROWSER_CONSOLE_NETWORK_SPEC.name) return 'Inspect browser diagnostics';
  if (name === BROWSER_EVALUATE_SPEC.name) return 'Evaluate browser script';
  if (name === BROWSER_HANDOFF_SPEC.name) return 'Hand off browser to user';
  if (name === BROWSER_UPLOAD_SPEC.name) return 'Upload file in browser';
  if (name === BROWSER_FILL_SECRET_SPEC.name) return 'Fill Vault secret in browser';
  if (name === BROWSER_RUN_SCRIPT_SPEC.name) return 'Run browser automation script';
  if (name === BROWSER_EXPORT_PDF_SPEC.name) return 'Export browser page to PDF';
  if (name === ATTACH_FILE_SPEC.name) {
    const raw =
      typeof input.name === 'string' && input.name.trim()
        ? input.name.trim()
        : typeof input.path === 'string'
          ? (input.path.split(/[\\/]/).filter(Boolean).pop() ?? '')
          : '';
    return raw ? `Attach ${raw}` : 'Attach file';
  }
  if (name === READ_TOOL_RESULT_SPEC.name) return 'Read cached tool output';
  if (name === 'browser_click') return 'Click in browser';
  if (name === 'browser_type') return 'Type in browser';
  if (name === MEMORY_SEARCH_SPEC.name) return 'Search BOT memories';
  if (name === MEMORY_LIST_SPEC.name) return 'List BOT memories';
  if (name === PROPOSE_MEMORY_SPEC.name) return 'Propose BOT memory';
  if (name === FORGET_MEMORY_SPEC.name) return 'Forget BOT memory';
  if (name === SESSION_HISTORY_SEARCH_SPEC.name) return 'Search past conversations';
  if (name === SESSION_HISTORY_READ_SPEC.name) return 'Read past conversation';
  if (name === RENDER_HTML_PREVIEW_SPEC.name) {
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 60) : '';
    return title ? `Preview ${title}` : 'Render HTML preview';
  }
  if (name === RENDER_INTERACTIVE_CARD_TOOL.name) {
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 60) : '';
    return title ? `Card: ${title}` : 'Render interactive card';
  }
  if (name === 'create_flow') return 'Create Flow';
  if (name === UPDATE_FLOW_SPEC.name) return 'Update Flow';
  if (name === 'delete_flow') return 'Delete Flow';
  if (name === LIST_FLOW_RUNS_SPEC.name) return 'List Flow runs';
  if (name === GET_FLOW_RUN_SPEC.name) return 'Inspect Flow run';
  if (name === 'invoke_flow') return 'Run Flow';
  if (name === 'invoke_bot') return 'Call BOT';
  if (name === DELEGATE_TO_BOT_SPEC.name) return 'Delegate to BOT';
  if (name === 'list_flows') return 'List Flows';
  if (name === 'get_flow') return 'Inspect Flow';
  if (name === 'list_bots') return 'List BOTs';
  if (name === CREATE_BOT_SPEC.name) {
    const label = typeof input.name === 'string' ? input.name.trim().slice(0, 50) : '';
    return label ? `Create BOT: ${label}` : 'Create BOT';
  }
  if (name === GET_BOT_SPEC.name) return 'Inspect BOT';
  if (name === UPDATE_BOT_SPEC.name) return 'Update BOT';
  if (name === ARCHIVE_BOT_SPEC.name) return 'Archive BOT';
  if (name === MANAGE_BOT_GROUP_SPEC.name) return 'Manage BOT group';
  if (name === CREATE_SKILL_SPEC.name) {
    const label =
      typeof input.name === 'string' && input.name.trim()
        ? input.name.trim().slice(0, 50)
        : typeof input.slug === 'string'
          ? input.slug.trim().slice(0, 50)
          : '';
    return label ? `Create skill: ${label}` : 'Create skill';
  }
  if (name === UPDATE_SKILL_SPEC.name) return 'Update skill';
  if (name === READ_SKILL_SPEC.name) return 'Read skill';
  if (name === READ_SKILL_FILE_SPEC.name) return 'Read skill file';
  if (name === BIND_SKILL_SPEC.name) return input.bound === false ? 'Unbind skill' : 'Bind skill';
  if (name === 'schedule_create') {
    const label = typeof input.name === 'string' ? input.name.trim().slice(0, 50) : '';
    return label ? `Create schedule: ${label}` : 'Create schedule';
  }
  if (name === 'schedule_list') return 'List schedules';
  if (name === 'schedule_get') return 'Inspect schedule';
  if (name === 'schedule_update') return 'Update schedule';
  if (name === 'schedule_set_enabled') return input.enabled === false ? 'Pause schedule' : 'Resume schedule';
  if (name === 'schedule_delete') return 'Delete schedule';
  if (name === 'schedule_run_now') return 'Run schedule now';
  if (name === SCHEDULE_OPEN_ITEM_SPEC.name) return 'Record open item';
  if (name === SCHEDULE_NO_UPDATE_SPEC.name || name === FLOW_NO_UPDATE_SPEC.name) return 'Report no update';
  if (name === APP_CAPABILITIES_SPEC.name) return 'Inspect TideHand capabilities & settings';
  if (name === APP_SETTINGS_UPDATE_SPEC.name) {
    const section = typeof input.section === 'string' ? input.section.trim().slice(0, 40) : '';
    return section ? `Update setting: ${section}` : 'Update TideHand setting';
  }
  if (name === APP_SETTINGS_RESET_SPEC.name) {
    const section = typeof input.section === 'string' ? input.section.trim().slice(0, 40) : '';
    return section ? `Reset setting: ${section}` : 'Reset TideHand setting';
  }
  if (name === OPEN_SETTINGS_LINK_SPEC.name) return 'Link to Settings';
  if (name === ASK_USER_SPEC.name) return 'Ask user for clarification';
  if (name === REQUEST_USER_LOCATION_SPEC.name) return 'Request user location';
  if (name === OFFER_MOBILE_ACTIONS_SPEC.name) return 'Offer mobile quick actions';
  if (name === VAULT_LIST_SPEC.name) return 'List Vault credentials';
  if (name === REQUEST_SECRET_HANDOFF_SPEC.name) return 'Request Vault secret';
  if (name === REQUEST_MCP_SETUP_SPEC.name) return 'Set up MCP server';
  if (name === FLOW_REQUEST_APPROVAL_SPEC.name) return 'Flow approval checkpoint';
  if (name === START_BOT_TASK_SPEC.name) return 'Start background BOT task';
  if (name === GET_BOT_TASK_SPEC.name) return 'Check background BOT task';
  if (name === CANCEL_BOT_TASK_SPEC.name) return 'Cancel background BOT task';
  if (name === MANAGE_GROUP_CHAT_SPEC.name) return 'Manage group chat';
  if (name === CHANNEL_LIST_TARGETS_SPEC.name) return 'List external IM targets';
  if (name === CHANNEL_SEND_MESSAGE_SPEC.name) return 'Send external IM message';
  if (name === PROACTIVE_EMIT_FEEDBACK_SPEC.name) return 'Emit proactive feedback';
  if (name === PROACTIVE_STAY_SILENT_SPEC.name) return 'Stay silent (no update)';
  if (name === PROACTIVE_RECENT_ACTIVITY_SPEC.name) return 'Inspect proactive audit log';
  if (name === PROACTIVE_CHECKLIST_MANAGE_SPEC.name) return 'Update proactive checklist';
  if (name === AWAIT_EVENT_SPEC.name) return 'Register async event wait';
  if (name === LIST_WAITS_SPEC.name) return 'List pending event waits';
  if (name === CLOSE_WAIT_SPEC.name) return 'Close event wait';
  if (name === WATCHER_LIST_SPEC.name) return 'List workspace watchers';
  if (name === WATCHER_CREATE_SPEC.name) return 'Create workspace watcher';
  if (name === WATCHER_SET_ENABLED_SPEC.name) return 'Toggle workspace watcher';
  if (name === WEBHOOK_LIST_SPEC.name) return 'List inbound webhooks';
  if (name === WEBHOOK_CREATE_SPEC.name) return 'Create inbound webhook';
  if (name === WEBHOOK_SET_ENABLED_SPEC.name) return 'Toggle inbound webhook';
  if (name === DOCS_INSPECT_PDF_SPEC.name) return 'Inspect PDF document';
  if (name === DOCS_READ_SHEET_SPEC.name) return 'Read spreadsheet';
  if (name === DOCS_MAKE_XLSX_SPEC.name) return 'Create Excel spreadsheet';
  if (name === DOCS_MAKE_DOCX_SPEC.name) return 'Create Word document';
  if (name === DOCS_MAKE_PPTX_SPEC.name) return 'Create PowerPoint deck';
  if (name === 'code_outline') return 'Extract code outline';
  if (name === 'code_references') return 'Find code references';
  if (name === 'ssh_list_hosts') return 'List SSH hosts';
  if (name === 'ssh_manage_host') return 'Manage SSH host';
  if (name === 'ssh_exec') return 'Run SSH command';
  if (name === 'android_list_devices') return 'List Android devices';
  if (name === 'android_device_state') return 'Inspect Android screen';
  if (name === 'android_act') return 'Control Android device';
  if (serverName && toolLabel) return `${serverName} · ${toolLabel}`;
  return toolLabel ?? name;
}

const MAX_STEP_PREVIEW_CHARS = 4_096;

function redactSummary(input: Data): string | undefined {
  const summary = JSON.stringify(input, (key, value) =>
    /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '…' : value,
  );
  return summary === '{}' ? undefined : summary.slice(0, 400);
}

/**
 * Produces a bounded, secret-redacted JSON preview of tool arguments for run inspection.
 */
export function buildRedactedInputPreview(input: Data | undefined): string | undefined {
  if (!input || Object.keys(input).length === 0) return undefined;
  try {
    const cleaned = redactValue(input, { maxLength: MAX_STEP_PREVIEW_CHARS });
    const serialized = JSON.stringify(cleaned, null, 2);
    if (!serialized || serialized === '{}') return undefined;
    const redacted = redactOutboundText(serialized);
    return redacted.length > MAX_STEP_PREVIEW_CHARS ? `${redacted.slice(0, MAX_STEP_PREVIEW_CHARS)}…` : redacted;
  } catch {
    return undefined;
  }
}

/**
 * Produces a bounded, secret-redacted preview and byte size metadata for a tool output.
 */
export function buildRedactedOutputPreview(
  rawResult: unknown,
  spilled = false,
): { outputPreview?: string; outputBytes?: number; outputTruncated?: boolean } {
  if (rawResult === undefined || rawResult === null) return {};
  try {
    if (typeof rawResult === 'string') {
      if (!rawResult) return {};
      const outputBytes = Buffer.byteLength(rawResult, 'utf8');
      const bounded =
        rawResult.length > MAX_STEP_PREVIEW_CHARS * 2 ? rawResult.slice(0, MAX_STEP_PREVIEW_CHARS * 2) : rawResult;
      const cleanedText = redactOutboundText(bounded);
      const truncated =
        rawResult.length > MAX_STEP_PREVIEW_CHARS || cleanedText.length > MAX_STEP_PREVIEW_CHARS || spilled;
      const outputPreview =
        cleanedText.length > MAX_STEP_PREVIEW_CHARS ? `${cleanedText.slice(0, MAX_STEP_PREVIEW_CHARS)}…` : cleanedText;
      return {
        outputPreview,
        outputBytes,
        ...(truncated ? { outputTruncated: true } : {}),
      };
    }

    const compactRaw = JSON.stringify(rawResult);
    if (!compactRaw) return {};
    const outputBytes = Buffer.byteLength(compactRaw, 'utf8');
    const cleanedText = redactOutboundText(
      JSON.stringify(redactValue(rawResult, { maxLength: MAX_STEP_PREVIEW_CHARS }), null, 2),
    );
    const truncated =
      compactRaw.length > MAX_STEP_PREVIEW_CHARS || cleanedText.length > MAX_STEP_PREVIEW_CHARS || spilled;
    const outputPreview =
      cleanedText.length > MAX_STEP_PREVIEW_CHARS ? `${cleanedText.slice(0, MAX_STEP_PREVIEW_CHARS)}…` : cleanedText;
    return {
      outputPreview,
      outputBytes,
      ...(truncated ? { outputTruncated: true } : {}),
    };
  } catch {
    return {};
  }
}

export function createTools(
  store: Store,
  runs: Runs,
  mcp: ReturnType<typeof createMcp>,
  calls: ReturnType<typeof createCalls>,
  reviews: ReturnType<typeof createReviews>,
  browser?: ReturnType<typeof createControlledBrowser>,
  computer?: ReturnType<typeof createComputerUse>,
  extras?: {
    memory?: Memories;
    bots?: () => Bots;
    avatars?: ReturnType<typeof createAvatars>;
    botGroups?: ReturnType<typeof createBotGroups>;
    groupChats?: ReturnType<typeof createGroupChats>;
    flows?: () => Flows;
    turnChanges?: TurnChanges;
    scheduleHooks?: ScheduleToolHooks;
    webSearch?: ReturnType<typeof createWebSearch>;
    aclStore?: RemoteAclStore;
    dataRoot?: string;
    approvalRules?: ApprovalRules;
    controlActions?: ControlActions;
    skills?: ReturnType<typeof createSkills>;
    vault?: Vault;
    stageRunAttachment?: (
      run: Run,
      params: {
        name: string;
        mimeType?: string;
        bytes: Buffer;
        caption?: string;
        origin?: import('../../shared/host').AttachmentOrigin;
      },
    ) => AttachmentMeta;
    getSettingsBridge?: () => SettingsBridge | undefined;
    getChannelBridge?: () => ChannelBridge | undefined;
    getEngineeringCapabilities?: () => EngineeringCapabilities | undefined;
    engineeringCommandRunner?: EngineeringCommandRunner;
    sshConfigDiscover?: SshConfigDiscoverer;
    onSessionBoundary?: (botId: string) => void;
    proactive?: ProactiveDomain;
    waits?: WaitsDomain;
    watchers?: WatchersDomain;
    webhooks?: ReturnType<typeof createInboundWebhooks>;
  },
) {
  const active = new Map<string, Promise<Outcome>>();
  const completed = new Map<string, Outcome>();
  const preparedIndices = new WeakMap<PreparedRun, PreparedToolIndex>();
  const toolResultCache = createToolResultCache();
  const primedBrowserRuns = new Set<string>();

  function resolveRunPolicy(run: Run): PrincipalAclPolicy | undefined {
    if (!extras?.aclStore) return undefined;
    return extras.aclStore.resolvePolicy(resolveRunPrincipalId(run));
  }

  function remember(key: string, outcome: Outcome) {
    completed.set(key, outcome);
    if (completed.size > 120) {
      const first = completed.keys().next().value;
      if (first) completed.delete(first);
    }
    return outcome;
  }

  function relevant(grant: Grant, run: Run) {
    const { executor, origin, trigger } = run.request;
    const ruleId = typeof origin?.scheduleId === 'string' ? origin.scheduleId : undefined;
    return (
      !grant.revoked &&
      (grant.expiresAt === undefined || grant.expiresAt > Date.now()) &&
      grant.executor.kind === executor.kind &&
      grant.executor.id === executor.id &&
      (!grant.purpose || grant.purpose === trigger) &&
      grant.ruleId === ruleId
    );
  }

  function grants(run: Run) {
    return store.list<Grant>(grantsTable).filter((row) => relevant(row, run));
  }

  function isMcpServerOptedOut(executor: ObjectRef, serverId: string): boolean {
    return Boolean(store.get<McpServerOptOut>(mcpOptOutsTable, mcpOptOutKey(executor, serverId)));
  }

  function isComputerUseOptedOut(executor: ObjectRef): boolean {
    return Boolean(store.get<ComputerUseOptOut>(computerOptOutsTable, computerOptOutKey(executor)));
  }

  const handlers: Handlers = {
    'grants.list': () => store.list<Grant>(grantsTable).filter((row) => !row.revoked),
    'tools.listOptOuts': (input) => {
      const all = store.list<McpServerOptOut>(mcpOptOutsTable);
      if (input.executor && typeof input.executor === 'object') {
        const exec = executorRef(input.executor);
        return all.filter((row) => row.executor.kind === exec.kind && row.executor.id === exec.id);
      }
      return all;
    },
    'tools.clearOptOuts': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        let cleared = 0;
        for (const row of store.list<McpServerOptOut>(mcpOptOutsTable)) {
          if (row.executor.kind === executor.kind && row.executor.id === executor.id) {
            store.remove(mcpOptOutsTable, row.id);
            cleared++;
          }
        }
        return { cleared };
      }),
    'computer.listOptOuts': (input) => {
      const all = store.list<ComputerUseOptOut>(computerOptOutsTable);
      if (input.executor && typeof input.executor === 'object') {
        const exec = executorRef(input.executor);
        return all.filter((row) => row.executor.kind === exec.kind && row.executor.id === exec.id);
      }
      return all;
    },
    'grants.save': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const previousId = optionalText(input.id, 'grantId', 200);
        const previous = previousId ? store.get<Grant>(grantsTable, previousId) : undefined;
        if (previousId && !previous) throw new HostError('GRANT_NOT_FOUND');
        if (previous) version(previous, input.expectedVersion);
        const toolName = text(input.toolName, 'toolName', 200);
        const resource = optionalText(input.resourcePath ?? input.path, 'resourcePath', 4096);
        const access = input.access ?? 'read';
        if (access !== 'read' && access !== 'write') throw new HostError('INVALID_FIELD', { field: 'access' });
        let resourcePath: string | undefined;
        let resourceIdentity: string | undefined;
        if (resource) {
          if (!isAbsolute(resource)) throw new HostError('INVALID_FIELD', { field: 'resourcePath' });
          try {
            resourcePath = realpathSync(resource);
            resourceIdentity = directoryIdentity(resourcePath);
          } catch {
            throw new HostError('INVALID_DIRECTORY');
          }
        }
        const found = mcp.find(toolName);
        const isBrowser = isAnyBrowserToolName(toolName);
        const isComputer = toolName === COMPUTER_USE_GRANT_NAME || isComputerToolName(toolName);
        if (toolName === READ_FILE_SPEC.name && (!resourcePath || access !== 'read'))
          throw new HostError('GRANT_SCOPE_REQUIRED');
        if (toolName !== READ_FILE_SPEC.name && !found && !isBrowser && !isComputer)
          throw new HostError('TOOL_NOT_AVAILABLE');
        if ((found || isBrowser || isComputer) && resourcePath) throw new HostError('MCP_PATH_CONSTRAINT_UNSUPPORTED');
        const ruleId = optionalText(input.ruleId, 'ruleId', 200);
        if (ruleId && !store.get('schedules', ruleId)) throw new HostError('SCHEDULE_NOT_FOUND');
        return store.put<Grant>(grantsTable, {
          id: previous?.id ?? id(),
          version: (previous?.version ?? 0) + 1,
          executor,
          toolName,
          resourcePath,
          resourceIdentity,
          ruleId,
          purpose: optionalText(input.purpose, 'purpose', 100),
          access,
          schemaDigest: found?.tool.schemaDigest,
          serverIdentity: found?.server.environmentIdentity,
          revoked: false,
          updatedAt: Date.now(),
          expiresAt:
            input.expiresAt === undefined
              ? undefined
              : integer(input.expiresAt, 'expiresAt', Date.now(), Number.MAX_SAFE_INTEGER),
        });
      }),
    'grants.revoke': (input) => {
      const key = text(input.id ?? input.grantId, 'grantId', 200);
      const grant = store.get<Grant>(grantsTable, key);
      if (!grant) throw new HostError('GRANT_NOT_FOUND');
      version(grant, input.expectedVersion);
      return store.put<Grant>(grantsTable, {
        ...grant,
        revoked: true,
        version: grant.version + 1,
        updatedAt: Date.now(),
      });
    },
    'tools.bindServer': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const serverId = text(input.serverId ?? input.id, 'serverId', 200);
        const access = input.access ?? 'write';
        if (access !== 'read' && access !== 'write') throw new HostError('INVALID_FIELD', { field: 'access' });
        const serverTools = mcp.listTools().filter((item) => item.server.id === serverId);
        if (!serverTools.length) throw new HostError('TOOL_NOT_AVAILABLE');
        // Remove any explicit opt-out so this ready MCP app is active for the executor.
        store.remove(mcpOptOutsTable, mcpOptOutKey(executor, serverId));
        const existing = store
          .list<Grant>(grantsTable)
          .filter(
            (row) =>
              !row.revoked &&
              row.executor.kind === executor.kind &&
              row.executor.id === executor.id &&
              !row.ruleId &&
              !row.purpose,
          );
        const saved: Grant[] = [];
        for (const item of serverTools) {
          const current = existing.find((grant) => grant.toolName === item.tool.qualifiedName);
          if (
            current &&
            current.schemaDigest === item.tool.schemaDigest &&
            current.serverIdentity === item.server.environmentIdentity
          ) {
            saved.push(current);
            continue;
          }
          saved.push(
            store.put<Grant>(grantsTable, {
              id: current?.id ?? id(),
              version: (current?.version ?? 0) + 1,
              executor,
              toolName: item.tool.qualifiedName,
              access,
              schemaDigest: item.tool.schemaDigest,
              serverIdentity: item.server.environmentIdentity,
              revoked: false,
              updatedAt: Date.now(),
            }),
          );
        }
        return { serverId, count: saved.length, grants: saved };
      }),
    'tools.unbindServer': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const serverId = text(input.serverId ?? input.id, 'serverId', 200);
        const server = mcp.getServer(serverId);
        const optKey = mcpOptOutKey(executor, serverId);
        const newlyOptedOut = !store.get<McpServerOptOut>(mcpOptOutsTable, optKey);
        store.put<McpServerOptOut>(mcpOptOutsTable, {
          id: optKey,
          executor,
          serverId,
          disabledAt: Date.now(),
        });
        const names = new Set(server.tools.map((tool) => tool.qualifiedName));
        let revoked = 0;
        for (const grant of store.list<Grant>(grantsTable)) {
          if (
            !grant.revoked &&
            grant.executor.kind === executor.kind &&
            grant.executor.id === executor.id &&
            names.has(grant.toolName)
          ) {
            store.put<Grant>(grantsTable, {
              ...grant,
              revoked: true,
              version: grant.version + 1,
              updatedAt: Date.now(),
            });
            revoked++;
          }
        }
        return { serverId, revoked: Math.max(revoked, newlyOptedOut ? 1 : 0) };
      }),
    'browser.bindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const table = executor.kind === 'bot' ? 'bots' : 'flows';
        const entity = store.get<Item & { version: number; browserProfile?: { mode?: string; profileId?: string } }>(
          table,
          executor.id,
        );
        if (entity && entity.browserProfile?.mode === 'disabled') {
          store.put(table, {
            ...entity,
            version: (entity.version ?? 0) + 1,
            browserProfile: { mode: 'default' },
            updatedAt: Date.now(),
          });
        }
        return { count: BUILTIN_BROWSER_SPECS.length };
      }),
    'browser.unbindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const table = executor.kind === 'bot' ? 'bots' : 'flows';
        const entity = store.get<Item & { version: number; browserProfile?: { mode?: string; profileId?: string } }>(
          table,
          executor.id,
        );
        if (entity) {
          store.put(table, {
            ...entity,
            version: (entity.version ?? 0) + 1,
            browserProfile: { mode: 'disabled' },
            updatedAt: Date.now(),
          });
        }
        let revoked = 0;
        for (const grant of store.list<Grant>(grantsTable)) {
          if (
            !grant.revoked &&
            grant.executor.kind === executor.kind &&
            grant.executor.id === executor.id &&
            isAnyBrowserToolName(grant.toolName)
          ) {
            store.put<Grant>(grantsTable, {
              ...grant,
              revoked: true,
              version: grant.version + 1,
              updatedAt: Date.now(),
            });
            revoked++;
          }
        }
        return { revoked };
      }),
    'computer.bindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        // Clear any explicit opt-out so globally enabled Computer Use is active for this executor.
        store.remove(computerOptOutsTable, computerOptOutKey(executor));
        const existing = store
          .list<Grant>(grantsTable)
          .find(
            (row) =>
              !row.revoked &&
              row.executor.kind === executor.kind &&
              row.executor.id === executor.id &&
              !row.ruleId &&
              !row.purpose &&
              row.toolName === COMPUTER_USE_GRANT_NAME,
          );
        if (existing) return { count: 1, grant: existing };
        const saved = store.put<Grant>(grantsTable, {
          id: id(),
          version: 1,
          executor,
          toolName: COMPUTER_USE_GRANT_NAME,
          access: 'write',
          revoked: false,
          updatedAt: Date.now(),
        });
        return { count: 1, grant: saved };
      }),
    'computer.unbindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        store.put<ComputerUseOptOut>(computerOptOutsTable, {
          id: computerOptOutKey(executor),
          executor,
          disabledAt: Date.now(),
        });
        let revoked = 0;
        for (const grant of store.list<Grant>(grantsTable)) {
          if (
            !grant.revoked &&
            grant.executor.kind === executor.kind &&
            grant.executor.id === executor.id &&
            (grant.toolName === COMPUTER_USE_GRANT_NAME || isComputerToolName(grant.toolName))
          ) {
            store.put<Grant>(grantsTable, {
              ...grant,
              revoked: true,
              version: grant.version + 1,
              updatedAt: Date.now(),
            });
            revoked++;
          }
        }
        return { revoked };
      }),
    'tools.receipts': (input) => {
      const runId = text(input.runId, 'runId', 200);
      if (!runs.get(runId)) throw new HostError('RUN_NOT_FOUND');
      return store.list<Receipt>(ledger).filter((row) => row.runId === runId);
    },
    'attention.sessionApprovals': (input) => {
      const sid = optionalText(input.sessionId, 'sessionId', 200);
      if (!sid) return { scopes: [] as Array<{ key: string; label: string }> };
      const bucket = sessionApprovals.get(`session:${sid}`);
      if (!bucket) return { scopes: [] as Array<{ key: string; label: string }> };
      return {
        scopes: [...bucket.entries()].map(([key, label]) => ({ key, label })),
      };
    },
    'attention.clearSessionApprovals': (input) => {
      const sid = text(input.sessionId, 'sessionId', 200);
      const removed = sessionApprovals.get(`session:${sid}`)?.size ?? 0;
      sessionApprovals.delete(`session:${sid}`);
      clearSessionHandoffApprovals(sid);
      return { cleared: removed };
    },
  };

  function decorate(run: Run, prepared: PreparedRun) {
    const policy = resolveRunPolicy(run);
    const nonOwner = isNonOwnerRun(run, policy);
    const allowHostMcpAndCua = !nonOwner || policy?.capabilities.allowHostMcpAndCua === true;
    const available = grants(run);
    const used = new Set(available.map((row) => row.toolName));
    const tools: ToolDefinition[] = [];
    const deferredSpecs: BuiltinToolSpec[] = [];
    const allBuiltinSpecs: BuiltinToolSpec[] = [];
    const mcpToolServerMap: Record<string, string> = {};
    const trackedToolsByServer = new Map<string, string[]>();

    const registerSpec = (spec: BuiltinToolSpec) => {
      allBuiltinSpecs.push(spec);
      if (spec.exposure === 'deferred') {
        deferredSpecs.push(spec);
      } else {
        tools.push(toToolDefinition(spec));
      }
    };

    if (run.request.trigger !== 'follow_up') {
      // Foundational read-only web access tools available to all normal BOT & Flow runs.
      // Native-search runtimes (Codex/Claude/OpenCode/Antigravity) suppress duplicate
      // `web_search` at dispatch time when no custom BYO search provider is configured.
      if (extras?.webSearch) {
        registerSpec(WEB_SEARCH_SPEC);
      }
      registerSpec(WEB_FETCH_SPEC);
      registerSpec(HTTP_REQUEST_SPEC);
      if (extras?.vault && !nonOwner && !isExternalGroupChannel(run)) {
        registerSpec(VAULT_LIST_SPEC);
      }
      // Paginated reader for spilled >24KB tool outputs (deferred, 0 eager bytes).
      registerSpec(READ_TOOL_RESULT_SPEC);
      // Deliverable attachment exporter for both BOT replies and Flow results (deferred, 0 eager bytes).
      if (extras?.stageRunAttachment) {
        registerSpec(ATTACH_FILE_SPEC);
      }
      // Allow both BOT and Flow runs to render offline HTML/SVG sandbox previews.
      registerSpec(RENDER_HTML_PREVIEW_SPEC);
      const isReadOnlyHeartbeat = run.request.trigger === 'proactive' && run.request.origin?.readOnlyOnly === true;
      const interactiveBotMessage = isInteractiveBotMessage(run);
      const interactiveOwner = isInteractiveOwnerTurn(run, policy);
      if (run.request.executor.kind === 'bot') {
        // SEC-01: Non-owner runs never get create_flow, update_flow, or delete_flow.
        if (interactiveBotMessage && !nonOwner) {
          registerSpec(CREATE_FLOW_SPEC);
          if (extras?.flows) {
            registerSpec(UPDATE_FLOW_SPEC);
            registerSpec(DELETE_FLOW_SPEC);
          }
        }
        if (!isReadOnlyHeartbeat) {
          registerSpec(INVOKE_FLOW_SPEC);
        }
        if (
          extras?.flows &&
          (run.request.trigger === 'bot_message' ||
            run.request.trigger === 'group_message' ||
            run.request.trigger === 'schedule' ||
            run.request.trigger === 'schedule_trial' ||
            run.request.trigger === 'object_call')
        ) {
          for (const spec of OBJECT_DISCOVERY_SPECS) registerSpec(spec);
          registerSpec(LIST_FLOW_RUNS_SPEC);
          registerSpec(GET_FLOW_RUN_SPEC);
        }
        if (supportsInteractiveCard(run)) {
          registerSpec(RENDER_INTERACTIVE_CARD_SPEC);
        }
        if (interactiveBotMessage) {
          const isExternalChannel = run.request.origin?.kind === 'channel';
          const isGroupChannel = isExternalChannel && run.request.origin?.chatType === 'group';
          const isNativeGroupChat = run.request.origin?.isGroupChat === true;
          if (!isExternalChannel) {
            registerSpec(OFFER_MOBILE_ACTIONS_SPEC);
          }
          for (const spec of SETTINGS_TOOL_SPECS) registerSpec(spec);
          if (!isGroupChannel && !isNativeGroupChat) {
            registerSpec(ASK_USER_SPEC);
            const targetSessionId =
              typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId : '';
            const targetSession = targetSessionId
              ? store.get<Item & { visibility?: 'private' | 'shared' }>('bot_sessions', targetSessionId)
              : undefined;
            if (!isExternalChannel && targetSession?.visibility !== 'shared') {
              registerSpec(REQUEST_USER_LOCATION_SPEC);
            }
            if (!nonOwner) {
              if (extras?.vault) registerSpec(REQUEST_SECRET_HANDOFF_SPEC);
              registerSpec(REQUEST_MCP_SETUP_SPEC);
            }
          }
          if (extras?.bots) {
            if (interactiveOwner) {
              registerSpec(START_SIDE_TASK_SPEC);
              for (const spec of SESSION_LIFECYCLE_TOOL_SPECS) registerSpec(spec);
            }
            if (!nonOwner) {
              registerSpec(CREATE_BOT_SPEC);
              registerSpec(UPDATE_BOT_SPEC);
              registerSpec(ARCHIVE_BOT_SPEC);
              if (extras?.botGroups) registerSpec(MANAGE_BOT_GROUP_SPEC);
              if (extras?.groupChats) registerSpec(MANAGE_GROUP_CHAT_SPEC);
            }
          }
          if (extras?.skills && !nonOwner) {
            registerSpec(CREATE_SKILL_SPEC);
            registerSpec(UPDATE_SKILL_SPEC);
            if (!extras.skills.hasActiveSkillsFor(run.request.executor)) {
              registerSpec(READ_SKILL_SPEC);
              registerSpec(READ_SKILL_FILE_SPEC);
            }
            registerSpec(BIND_SKILL_SPEC);
          }
          if (!nonOwner && extras?.getChannelBridge?.()) {
            registerSpec(CHANNEL_LIST_TARGETS_SPEC);
            registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
          }
          if (interactiveOwner) {
            const engCaps = extras?.getEngineeringCapabilities?.();
            if (engCaps?.ssh === true) {
              for (const spec of SSH_TOOL_SPECS) registerSpec(spec);
            }
            if (engCaps?.android === true) {
              for (const spec of ANDROID_TOOL_SPECS) registerSpec(spec);
            }
            if (extras?.proactive) {
              registerSpec(PROACTIVE_RECENT_ACTIVITY_SPEC);
              registerSpec(PROACTIVE_CHECKLIST_MANAGE_SPEC);
            }
            if (extras?.waits) {
              for (const spec of WAIT_TOOL_SPECS) registerSpec(spec);
            }
            if (extras?.watchers) {
              for (const spec of WATCHER_TOOL_SPECS) registerSpec(spec);
            }
            if (extras?.webhooks) {
              for (const spec of WEBHOOK_TOOL_SPECS) registerSpec(spec);
            }
          }
        }
        // Synchronous BOT-to-BOT delegation (with cycle, depth <= 3, ACL, and unattended
        // provenance propagation) is available to direct chats, delegated object_call runs,
        // and scheduled coordinator runs, while remaining blocked for Read-Only Heartbeats.
        if (
          extras?.bots &&
          !isReadOnlyHeartbeat &&
          (run.request.trigger === 'bot_message' ||
            run.request.trigger === 'object_call' ||
            run.request.trigger === 'schedule' ||
            run.request.trigger === 'schedule_trial')
        ) {
          registerSpec(GET_BOT_SPEC);
          registerSpec(DELEGATE_TO_BOT_SPEC);
        }
        // Async background BOT task tools wake back into a user-facing conversation session,
        // so keep them scoped to bot_message runs (including webhook/wait_wake coordinators).
        if (extras?.bots && !isReadOnlyHeartbeat && run.request.trigger === 'bot_message') {
          registerSpec(START_BOT_TASK_SPEC);
          registerSpec(GET_BOT_TASK_SPEC);
          registerSpec(CANCEL_BOT_TASK_SPEC);
        }
        if (extras?.proactive && isBackgroundProactiveEligibleRun(run)) {
          registerSpec(PROACTIVE_EMIT_FEEDBACK_SPEC);
          registerSpec(PROACTIVE_STAY_SILENT_SPEC);
        }
        if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
          if (!nonOwner && extras?.getChannelBridge?.()) {
            registerSpec(CHANNEL_LIST_TARGETS_SPEC);
            registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
          }
        }
        if (run.request.trigger === 'schedule') {
          registerSpec(SCHEDULE_NO_UPDATE_SPEC);
        }
        // SEC-02: Only expose memory tools when caller policy permits memory access on this BOT.
        const memoryAllowed = !policy || canAccessBotMemory(policy, run.request.executor.id);
        if (extras?.memory && memoryAllowed) {
          registerSpec(MEMORY_SEARCH_SPEC);
          registerSpec(MEMORY_LIST_SPEC);
          if (interactiveBotMessage) {
            registerSpec(PROPOSE_MEMORY_SPEC);
            registerSpec(FORGET_MEMORY_SPEC);
          }
        }
        if (extras?.bots && run.request.trigger !== 'object_call') {
          registerSpec(SESSION_HISTORY_SEARCH_SPEC);
          registerSpec(SESSION_HISTORY_READ_SPEC);
        }
      }

      const steps = prepared.metadata?.steps;
      if (run.request.executor.kind === 'flow') {
        registerSpec(LIST_BOTS_SPEC);
        if (Array.isArray(steps) && steps.some((step) => step?.kind === 'object_call')) {
          registerSpec(INVOKE_BOT_SPEC);
        }
        if (Array.isArray(steps) && steps.some((step) => step?.kind === 'approval')) {
          registerSpec(FLOW_REQUEST_APPROVAL_SPEC);
        }
        if (Array.isArray(steps) && steps.some((step) => step?.kind === 'flow_call')) {
          registerSpec(INVOKE_FLOW_SPEC);
        }
        if (!nonOwner && extras?.getChannelBridge?.()) {
          registerSpec(CHANNEL_LIST_TARGETS_SPEC);
          registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
        }
      }

      if (extras?.flows) {
        for (const spec of scheduleSpecsForRun(run, policy)) {
          registerSpec(spec);
        }
      }

      const runOutputDir =
        typeof prepared.metadata?.runOutputDir === 'string' ? prepared.metadata.runOutputDir : undefined;
      const ws = resolveExecutorWorkspace(store, run, policy, extras?.dataRoot, runOutputDir);
      const runDirs = Array.isArray(prepared.metadata?.runDirectoryPaths)
        ? (prepared.metadata.runDirectoryPaths as string[])
        : [];
      const runReadFilePaths = Array.isArray(prepared.metadata?.runReadFilePaths)
        ? (prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
        : [];
      const hasWsRead = hasWorkspaceReadAccess(
        run,
        ws,
        !nonOwner && used.has(READ_FILE_SPEC.name),
        runDirs,
        runReadFilePaths,
        policy,
      );
      const hasRunBrowserAccess =
        allowHostMcpAndCua && Boolean(browser?.isEnabled() && resolveRunBrowserProfile(store, run, nonOwner));
      if (hasWsRead) {
        for (const spec of WORKSPACE_READ_SPECS) registerSpec(spec);
        registerSpec(DOCS_INSPECT_PDF_SPEC);
        registerSpec(DOCS_READ_SHEET_SPEC);
        for (const spec of CODE_NAV_SPECS) registerSpec(spec);
      } else if (runOutputDir || hasRunBrowserAccess) {
        // Expose bounded read_image for inspecting run output images and this run's managed
        // browser screenshots even when the executor has no bound workspace folder.
        registerSpec(READ_IMAGE_SPEC);
      }
      if (ws.allowWorkspaceWrite && !isReadOnlyHeartbeat) {
        for (const spec of WORKSPACE_WRITE_SPECS) registerSpec(spec);
        registerSpec(DOCS_MAKE_XLSX_SPEC);
        registerSpec(DOCS_MAKE_DOCX_SPEC);
        registerSpec(DOCS_MAKE_PPTX_SPEC);
      }
      // Expose read_skill directly when user/workspace Skills are active; when only built-in
      // System Skills are active, keep read_skill and read_skill_file deferred (0 eager bytes,
      // callable via tool_call or directly by name) to protect the <12 KB eager tool budget.
      // SEC-03: Never expose local, system, or workspace host skills to non-owner principals.
      if (!nonOwner && extras?.skills && extras.skills.hasActiveSkillsFor(run.request.executor)) {
        if (extras.skills.hasActiveUserSkillsFor(run.request.executor)) {
          registerSpec({ ...READ_SKILL_SPEC, exposure: 'direct' });
        } else {
          registerSpec(READ_SKILL_SPEC);
        }
        registerSpec(READ_SKILL_FILE_SPEC);
      }
      // Controlled run_shell: default ON (opt-out) for interactive BOTs with a workspace;
      // default OFF (opt-in) for unattended Flows; ALWAYS disabled for read-only proactive heartbeats.
      if (!nonOwner && !isReadOnlyHeartbeat && ws.workspacePath) {
        const entityTable = run.request.executor.kind === 'bot' ? 'bots' : 'flows';
        const entity = store.get<Item & { allowShell?: boolean }>(entityTable, run.request.executor.id);
        const shellAllowed = isShellAllowed(run.request.executor.kind, entity);
        if (shellAllowed) {
          registerSpec(RUN_SHELL_SPEC);
        }
      }
      if (run.request.executor.kind === 'flow') {
        registerSpec(FLOW_NO_UPDATE_SPEC);
      }
      // SEC-03: Block host global Browser, Computer Use, and MCP tools for non-owners unless explicitly allowed.
      if (allowHostMcpAndCua) {
        if (browser?.isEnabled()) {
          const browserProfile = resolveRunBrowserProfile(store, run, nonOwner);
          if (browserProfile) {
            const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
            const isNativeGroupChat =
              run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
            const unattended =
              run.request.executor.kind === 'flow' ||
              isUnattendedFailClosedRun(run) ||
              isGroupChannel ||
              isNativeGroupChat ||
              nonOwner;
            for (const spec of BUILTIN_BROWSER_SPECS) {
              if (unattended && spec.name === BROWSER_HANDOFF_SPEC.name) continue;
              if (isReadOnlyHeartbeat && spec.annotations.readOnlyHint !== true) continue;
              registerSpec(spec);
            }
          }
        }
        if (computer?.isReady() && !isReadOnlyHeartbeat) {
          const hasWildcard = used.has(COMPUTER_USE_GRANT_NAME);
          // Once globally enabled & authorized by the user, Computer Use defaults ON (opt-out) for BOTs
          // while remaining explicit opt-in for unattended Flows.
          const botDefaultComputerUse =
            run.request.executor.kind === 'bot' && !isComputerUseOptedOut(run.request.executor);
          for (const item of computer.listToolDefinitions()) {
            if (botDefaultComputerUse || hasWildcard || used.has(item.name)) tools.push(item);
          }
        }
        // Apps (MCP servers) are enabled by default for all executors once ready, unless explicitly opted out.
        // For Read-Only-First Heartbeat check-ins, expose only MCP tools explicitly marked `readOnlyHint: true`.
        const authorizedMcp = mcp
          .listTools()
          .filter(
            (item) =>
              !isMcpServerOptedOut(run.request.executor, item.server.id) &&
              (!isReadOnlyHeartbeat || item.tool.annotations?.readOnlyHint === true),
          );
        const autoDeferMcp = authorizedMcp.length > MCP_PROGRESSIVE_DISCOVERY_THRESHOLD;
        for (const item of authorizedMcp) {
          mcpToolServerMap[item.tool.qualifiedName] = item.server.id;
          const tracked = trackedToolsByServer.get(item.server.id) ?? [];
          tracked.push(item.tool.qualifiedName);
          trackedToolsByServer.set(item.server.id, tracked);
          const mode = item.server.progressiveDiscovery ?? 'auto';
          const shouldDefer = mode === 'always' || (mode !== 'never' && autoDeferMcp);
          const destructive =
            item.tool.annotations?.destructiveHint === true || destructiveToolPattern.test(item.tool.name);
          if (shouldDefer) {
            const mcpSpec: BuiltinToolSpec = {
              name: item.tool.qualifiedName,
              domain: 'mcp',
              description: `[${item.server.name} · ${item.tool.name}] ${item.tool.description ?? item.tool.name}`,
              guidance: `MCP app "${item.server.name}" tool "${item.tool.name}". Invoke via ${TOOL_CALL_NAME}({ name: "${item.tool.qualifiedName}", arguments: ... }).`,
              searchAlias: `${item.server.name} ${item.tool.name}`,
              schema: z.record(z.string(), z.unknown()),
              inputSchema: item.tool.inputSchema ?? { type: 'object', properties: {} },
              annotations: item.tool.annotations ?? {
                readOnlyHint: false,
                destructiveHint: destructive,
                openWorldHint: true,
              },
              approvalTier: destructive ? 'L3_destructive' : 'L2_confirm',
              exposure: 'deferred',
            };
            registerSpec(mcpSpec);
          } else {
            tools.push({
              name: item.tool.qualifiedName,
              description: item.tool.description,
              inputSchema: item.tool.inputSchema,
              ...(item.tool.annotations ? { annotations: item.tool.annotations } : {}),
            });
          }
        }
      }
    }

    if (
      (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') &&
      run.request.executor.kind === 'bot' &&
      typeof run.request.origin?.scheduleId === 'string'
    ) {
      registerSpec(SCHEDULE_OPEN_ITEM_SPEC);
    }

    const steps = prepared.metadata?.steps;
    if (Array.isArray(steps)) {
      const explicit = (steps as FlowStep[]).filter((step) => step.kind === 'tool');
      const allAuthorizedToolNames = new Set([...tools.map((t) => t.name), ...deferredSpecs.map((s) => s.name)]);
      const supported = [...allAuthorizedToolNames].filter(
        (toolName) =>
          workspaceReadTools.has(toolName) ||
          workspaceWriteTools.has(toolName) ||
          OFFICE_DOCS_TOOL_NAMES.has(toolName) ||
          CHANNEL_OUTBOUND_TOOL_NAMES.has(toolName) ||
          toolName === 'code_outline' ||
          toolName === 'code_references' ||
          toolName === RUN_SHELL_SPEC.name ||
          toolName === WEB_SEARCH_SPEC.name ||
          toolName === WEB_FETCH_SPEC.name ||
          toolName === HTTP_REQUEST_SPEC.name ||
          toolName === VAULT_LIST_SPEC.name ||
          toolName.startsWith('mcp_') ||
          isAnyBrowserToolName(toolName) ||
          isComputerToolName(toolName),
      );
      const missing = explicit.find(
        (step) =>
          step.required &&
          !supported.some(
            (toolName) =>
              !step.toolName ||
              toolName === step.toolName ||
              (LEGACY_BROWSER_TOOL_NAMES.has(step.toolName) && toolName === BROWSER_OPEN_SPEC.name),
          ),
      );
      if (missing) {
        let details: Data = { stepId: missing.id };
        if (missing.toolName) {
          details.toolName = missing.toolName;
          if (missing.toolName.startsWith('mcp_')) {
            const ownerServer = store
              .list<McpServerRecord>('mcp_servers')
              .find(
                (srv) => srv.status !== 'removed' && srv.tools.some((tool) => tool.qualifiedName === missing.toolName),
              );
            if (ownerServer) {
              const matchedTool = ownerServer.tools.find((tool) => tool.qualifiedName === missing.toolName);
              const label = matchedTool ? `"${matchedTool.name}" from "${ownerServer.name}"` : `"${ownerServer.name}"`;
              details = {
                ...details,
                serverName: ownerServer.name,
                serverStatus: ownerServer.enabled ? ownerServer.status : 'paused',
                ...(matchedTool ? { toolDisplayName: matchedTool.name } : {}),
                reason: !ownerServer.enabled
                  ? `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is paused.`
                  : isMcpServerOptedOut(run.request.executor, ownerServer.id)
                    ? `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is turned off for this Flow.`
                    : matchedTool && ownerServer.disabledTools?.includes(matchedTool.name)
                      ? `Tool ${label} is disabled in Settings.`
                      : `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is not ready (status: ${ownerServer.status}).`,
              };
            } else {
              const unreadyServers = store
                .list<McpServerRecord>('mcp_servers')
                .filter(
                  (srv) =>
                    srv.status !== 'removed' &&
                    (!srv.enabled ||
                      srv.status !== 'ready' ||
                      srv.tools.length === 0 ||
                      isMcpServerOptedOut(run.request.executor, srv.id)),
                );
              if (unreadyServers.length > 0) {
                const summary = unreadyServers
                  .map((srv) => {
                    const effectiveStatus = !srv.enabled
                      ? 'paused'
                      : isMcpServerOptedOut(run.request.executor, srv.id)
                        ? 'opted_out'
                        : srv.status;
                    return `"${srv.name}" (${effectiveStatus})`;
                  })
                  .join(', ');
                details = {
                  ...details,
                  unreadyServers: unreadyServers.map((srv) => srv.name),
                  reason: `Required MCP tool is unavailable; unready or disconnected MCP app(s): ${summary}. Please reconnect or enable the app in Settings → Apps.`,
                };
              } else {
                details = {
                  ...details,
                  reason:
                    'Required MCP tool is unavailable; please verify the MCP app is connected and enabled in Settings → Apps.',
                };
              }
            }
          }
        }
        throw new HostError('FLOW_REQUIRED_TOOL_UNAVAILABLE', details);
      }
      const supportedExplicit = explicit.filter((step) =>
        supported.some(
          (toolName) =>
            !step.toolName ||
            toolName === step.toolName ||
            (LEGACY_BROWSER_TOOL_NAMES.has(step.toolName) && toolName === BROWSER_OPEN_SPEC.name),
        ),
      );
      if (supportedExplicit.length && supported.length) tools.push(buildFlowToolDefinition(supportedExplicit));
    }

    if (deferredSpecs.length > 0) {
      tools.push(...buildDiscoveryTools(deferredSpecs));
    }

    preparedIndices.set(prepared, { deferred: deferredSpecs, all: allBuiltinSpecs });
    prepared.tools = tools;
    // Only runs with explicit required flow steps enforce hard tool capability gating at model routing time.
    // Normal BOT conversations expose authorized workspace/folder/MCP tools opportunistically without rejecting
    // otherwise working models when folders or capabilities are attached.
    (prepared as PreparedRun & { requiresTools?: boolean }).requiresTools =
      Array.isArray(steps) &&
      steps.some(
        (step) =>
          step?.required &&
          (step.kind === 'tool' ||
            step.kind === 'object_call' ||
            step.kind === 'flow_call' ||
            step.kind === 'approval'),
      );
    prepared.resourceKeys = available.flatMap((row) =>
      row.resourcePath ? [{ path: row.resourcePath, write: row.access === 'write' }] : [],
    );
    const authMeta = buildAuthorizationMetadata(run);
    const mcpServerStamps: Record<string, string> = {};
    for (const serverId of [...trackedToolsByServer.keys()].sort()) {
      mcpServerStamps[serverId] = mcpServerSecurityStamp(run, serverId, trackedToolsByServer.get(serverId) ?? []);
    }
    const deferredToolNames = deferredSpecs.map((spec) => spec.name);
    const isReadOnlyProactive = run.request.trigger === 'proactive' && run.request.origin?.readOnlyOnly === true;
    const runtimeComputerReady =
      allowHostMcpAndCua &&
      !isReadOnlyProactive &&
      Boolean(
        computer?.isReady() &&
          (run.request.executor.kind === 'bot'
            ? !isComputerUseOptedOut(run.request.executor)
            : used.has(COMPUTER_USE_GRANT_NAME)),
      );
    const computerUseEnabledForRun =
      typeof prepared.metadata?.computerUseEnabled === 'boolean'
        ? prepared.metadata.computerUseEnabled && runtimeComputerReady
        : runtimeComputerReady;
    prepared.metadata = {
      ...prepared.metadata,
      ...authMeta,
      mcpServerStamps,
      mcpToolServerMap,
      deferredToolNames,
      computerUseEnabled: computerUseEnabledForRun,
    };
    prepared.contextFingerprint = digest([
      prepared.contextFingerprint,
      tools.map((tool) => tool.name),
      deferredToolNames,
      authMeta.authorizationStamp,
      Object.entries(authMeta.nonMcpGrantsSnapshot).sort(),
      authMeta.capabilityStamps.browserProfileDigest,
      mcpServerStamps,
    ]);
  }

  const SSH_TOOL_NAMES = new Set(SSH_TOOL_SPECS.map((spec) => spec.name));
  const ANDROID_TOOL_NAMES = new Set(ANDROID_TOOL_SPECS.map((spec) => spec.name));

  type CapabilityStamps = {
    shellAllowed: boolean;
    browserEnabled: boolean;
    browserProfileDigest: string;
    computerUseAllowed: boolean;
    sshAllowed: boolean;
    androidAllowed: boolean;
  };

  function coreGrantStamp(run: Run) {
    const policy = resolveRunPolicy(run);
    return digest([policy ? [policy.id, policy.version] : null]);
  }

  function nonMcpGrantsSnapshot(run: Run): Record<string, string> {
    const snapshot: Record<string, string> = {};
    for (const row of grants(run)) {
      if (row.toolName.startsWith('mcp_')) continue;
      snapshot[row.id] = digest([
        row.id,
        row.version,
        row.toolName,
        row.resourcePath ?? null,
        row.resourceIdentity ?? null,
        row.access,
        row.schemaDigest ?? null,
      ]);
    }
    return snapshot;
  }

  function capabilitySecurityStamps(run: Run): CapabilityStamps {
    const entityTable = run.request.executor.kind === 'bot' ? 'bots' : 'flows';
    const entity = store.get<Item & { allowShell?: boolean; browserProfile?: unknown }>(
      entityTable,
      run.request.executor.id,
    );
    return {
      shellAllowed: isShellAllowed(run.request.executor.kind, entity),
      browserEnabled: browser?.isEnabled() === true,
      browserProfileDigest: digest(normalizeBrowserProfileBinding(entity?.browserProfile) ?? { mode: 'default' }),
      computerUseAllowed: !isComputerUseOptedOut(run.request.executor),
      sshAllowed: extras?.getEngineeringCapabilities?.()?.ssh === true,
      androidAllowed: extras?.getEngineeringCapabilities?.()?.android === true,
    };
  }

  function buildAuthorizationMetadata(run: Run) {
    return {
      authorizationStamp: coreGrantStamp(run),
      nonMcpGrantsSnapshot: nonMcpGrantsSnapshot(run),
      capabilityStamps: capabilitySecurityStamps(run),
    };
  }

  function validateNonMcpGrantsPrepared(run: Run, prepared: PreparedRun, details?: Data) {
    const rawSnapshot = prepared.metadata?.nonMcpGrantsSnapshot;
    if (!rawSnapshot || typeof rawSnapshot !== 'object' || Array.isArray(rawSnapshot)) return;
    const prevSnapshot = rawSnapshot as Record<string, string>;
    const currentSnapshot = nonMcpGrantsSnapshot(run);
    for (const [grantId, prevDigest] of Object.entries(prevSnapshot)) {
      if (currentSnapshot[grantId] !== prevDigest) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
    }
  }

  function validateCapabilityTargetPrepared(run: Run, prepared: PreparedRun, targetName: string) {
    const rawStamps = prepared.metadata?.capabilityStamps;
    const stamped =
      rawStamps && typeof rawStamps === 'object' && !Array.isArray(rawStamps)
        ? (rawStamps as Partial<CapabilityStamps>)
        : undefined;
    const current = capabilitySecurityStamps(run);
    const details = { toolName: targetName };

    if (targetName === RUN_SHELL_SPEC.name) {
      if (stamped?.shellAllowed === true && !current.shellAllowed) throw new HostError('TOOL_GRANT_CHANGED', details);
      return;
    }
    if (isAnyBrowserToolName(targetName)) {
      if (stamped?.browserEnabled === true && !current.browserEnabled) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
      if (stamped?.browserProfileDigest && current.browserProfileDigest !== stamped.browserProfileDigest) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
      return;
    }
    if (isComputerToolName(targetName)) {
      if (stamped?.computerUseAllowed === true && !current.computerUseAllowed) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
      return;
    }
    if (SSH_TOOL_NAMES.has(targetName)) {
      if (stamped?.sshAllowed === true && !current.sshAllowed) throw new HostError('TOOL_GRANT_CHANGED', details);
      return;
    }
    if (ANDROID_TOOL_NAMES.has(targetName)) {
      if (stamped?.androidAllowed === true && !current.androidAllowed) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
    }
  }

  function mcpServerSecurityStamp(run: Run, serverId: string, trackedToolNames: string[]) {
    const raw = store.get<McpServerRecord>('mcp_servers', serverId);
    const active = Boolean(raw && raw.status !== 'removed' && raw.enabled && raw.status === 'ready');
    const disabledTools = active ? [...(raw!.disabledTools ?? [])].sort() : [];
    const trackedSet = new Set(trackedToolNames);
    const serverGrants = grants(run)
      .filter((row) => trackedSet.has(row.toolName))
      .map((row) => [row.id, row.version, row.toolName, row.serverIdentity ?? null])
      .sort();
    return digest([
      serverId,
      isMcpServerOptedOut(run.request.executor, serverId),
      active,
      active ? raw!.version : null,
      active ? raw!.environmentIdentity : null,
      active ? raw!.trustReadOnlyHint === true : false,
      disabledTools,
      serverGrants,
    ]);
  }

  function mcpToolSecurityStamp(run: Run, item: NonNullable<ReturnType<typeof mcp.find>>) {
    const matchingGrants = toolGrants(run, item)
      .map((grant) => [grant.id, grant.version, grant.serverIdentity ?? null])
      .sort();
    return [
      item.server.id,
      item.server.version,
      item.server.enabled,
      item.server.status,
      item.server.environmentIdentity,
      item.server.trustReadOnlyHint === true,
      item.tool.qualifiedName,
      matchingGrants,
    ];
  }

  function resolveTargetToolName(prepared: PreparedRun, toolName?: string, input?: Data): string | undefined {
    if (!toolName) return undefined;
    const availableNames = new Set([
      ...(prepared.tools ?? []).map((tool) => tool.name),
      ...(Array.isArray(prepared.metadata?.deferredToolNames) ? (prepared.metadata.deferredToolNames as string[]) : []),
    ]);
    const normalizedOuter = normalizeDomainPrefixedToolName(toolName, availableNames);
    if (normalizedOuter === TOOL_CALL_NAME && typeof input?.name === 'string' && input.name.trim()) {
      return normalizeDomainPrefixedToolName(input.name.trim(), availableNames);
    }
    if (normalizedOuter === flowTool.name) {
      const explicitToolName =
        typeof input?.toolName === 'string' && input.toolName.trim() ? input.toolName.trim() : '';
      if (explicitToolName) {
        return normalizeDomainPrefixedToolName(explicitToolName, availableNames);
      }
      const stepId = typeof input?.stepId === 'string' ? input.stepId.trim() : '';
      if (stepId && Array.isArray(prepared.metadata?.steps)) {
        const matchedStep = (prepared.metadata.steps as Array<{ id?: unknown; toolName?: unknown }>).find(
          (step) => step?.id === stepId && typeof step.toolName === 'string' && step.toolName.trim(),
        );
        if (matchedStep && typeof matchedStep.toolName === 'string') {
          return normalizeDomainPrefixedToolName(matchedStep.toolName.trim(), availableNames);
        }
      }
    }
    return normalizedOuter;
  }

  function validateMcpTargetPrepared(run: Run, prepared: PreparedRun, targetName: string) {
    const toolServerMap =
      prepared.metadata?.mcpToolServerMap &&
      typeof prepared.metadata.mcpToolServerMap === 'object' &&
      !Array.isArray(prepared.metadata.mcpToolServerMap)
        ? (prepared.metadata.mcpToolServerMap as Record<string, string>)
        : undefined;
    const serverStamps =
      prepared.metadata?.mcpServerStamps &&
      typeof prepared.metadata.mcpServerStamps === 'object' &&
      !Array.isArray(prepared.metadata.mcpServerStamps)
        ? (prepared.metadata.mcpServerStamps as Record<string, string>)
        : undefined;
    const mappedServerId = toolServerMap?.[targetName];
    const isMcpTarget = Boolean(mappedServerId) || targetName.startsWith('mcp_');
    if (!isMcpTarget) return;
    const serverId = mappedServerId ?? mcp.find(targetName)?.server.id;
    const details = { toolName: targetName };
    if (!serverId || !serverStamps || typeof serverStamps[serverId] !== 'string') {
      throw new HostError('TOOL_GRANT_CHANGED', details);
    }
    const trackedToolNames = Object.entries(toolServerMap ?? {})
      .filter(([, id]) => id === serverId)
      .map(([name]) => name);
    if (mcpServerSecurityStamp(run, serverId, trackedToolNames) !== serverStamps[serverId]) {
      throw new HostError('TOOL_GRANT_CHANGED', details);
    }
  }

  function validatePrepared(run: Run, prepared: PreparedRun, context?: ValidatePreparedContext) {
    const targetName = resolveTargetToolName(prepared, context?.toolName, context?.input);
    const grantDetails = targetName ? { toolName: targetName } : undefined;
    if (prepared.metadata?.authorizationStamp !== coreGrantStamp(run)) {
      throw new HostError('TOOL_GRANT_CHANGED', grantDetails);
    }
    validateNonMcpGrantsPrepared(run, prepared, grantDetails);
    if (targetName) {
      validateCapabilityTargetPrepared(run, prepared, targetName);
      validateMcpTargetPrepared(run, prepared, targetName);
    }
  }

  function enforceLive(execution: Execution) {
    if (execution.signal.aborted) throw new HostError('RUN_CANCELLED');
    const latest = runs.get(execution.run.id);
    if (!latest || terminal.has(latest.status) || latest.status === 'cancelling') throw new HostError('RUN_CANCELLED');
    checkExecutor(store, latest.request.executor);
  }

  // Ephemeral in-memory session-level pre-authorization buckets (cleared on host restart).
  // Maps `bucketKey -> Map<scopeKey, scopeLabel>`. Destructive tools, high-risk shell commands,
  // non-owner runs, and group chats are NEVER remembered.
  const sessionApprovals = new Map<string, Map<string, string>>();

  function sessionBucketKey(run: Run): string {
    if (run.request.trigger === 'group_message') {
      const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
      return groupSessionId ? `group:${groupSessionId}:${run.request.executor.id}` : `run:${run.id}`;
    }
    return typeof run.request.target.sessionId === 'string' && run.request.target.sessionId
      ? `session:${run.request.target.sessionId}`
      : `run:${run.id}`;
  }

  function rememberSessionApproval(bucketKey: string, scopeKey: string, scopeLabel: string) {
    let bucket = sessionApprovals.get(bucketKey);
    if (!bucket) {
      if (sessionApprovals.size >= MAX_SESSION_APPROVAL_BUCKETS) {
        const oldest = sessionApprovals.keys().next().value;
        if (oldest) sessionApprovals.delete(oldest);
      }
      bucket = new Map<string, string>();
      sessionApprovals.set(bucketKey, bucket);
    }
    bucket.set(scopeKey, scopeLabel);
  }

  function canDirectApplyControlAction(
    run: Run,
    policy: 'ask' | 'workspace_auto' | 'trusted',
    nonOwner: boolean,
  ): boolean {
    const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
    const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
    return (
      run.request.executor.kind === 'bot' &&
      run.request.trigger === 'bot_message' &&
      !nonOwner &&
      !isGroupChannel &&
      !isNativeGroupChat &&
      (policy === 'workspace_auto' || policy === 'trusted')
    );
  }

  async function approve(
    execution: Execution,
    name: string,
    input: Data,
    target?: ObjectRef,
    options?: {
      sensitiveReason?: string;
      redactText?: boolean;
      destinationOverride?: string;
      approvalType?: string;
      destructive?: boolean;
      riskLevel?: 'low' | 'medium' | 'high';
      sessionScopeKey?: string;
      sessionScopeLabel?: string;
      extraDetails?: Data;
      presenterRawInput?: Data;
    },
  ) {
    const local = mcp.find(name);
    const isBrowser = isAnyBrowserToolName(name);
    const isComputer = isComputerToolName(name);
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const isRemoteOrigin =
      execution.run.request.origin?.kind === 'remote' || execution.run.request.origin?.kind === 'remote_mobile';
    const runPolicy = resolveRunPolicy(execution.run);
    const nonOwner = isNonOwnerRun(execution.run, runPolicy);
    const bucketKey = sessionBucketKey(execution.run);
    const sessionApprovalEligible = Boolean(
      options?.sessionScopeKey && !options?.destructive && !nonOwner && !isGroupChannel,
    );
    if (sessionApprovalEligible && options?.sessionScopeKey) {
      if (sessionApprovals.get(bucketKey)?.has(options.sessionScopeKey)) {
        enforceLive(execution);
        return;
      }
      if (extras?.approvalRules?.matches(execution.run.request.executor, options.sessionScopeKey)) {
        enforceLive(execution);
        return;
      }
    }

    const riskLevel: 'low' | 'medium' | 'high' =
      options?.riskLevel ??
      (options?.destructive ||
      isGroupChannel ||
      options?.sensitiveReason === 'SHELL_DANGEROUS_COMMAND_REVIEW' ||
      options?.sensitiveReason === 'SHELL_NETWORK_ACCESS_REVIEW' ||
      options?.sensitiveReason === 'SHELL_UNSANDBOXED_REVIEW' ||
      options?.sensitiveReason === 'SENSITIVE_DESKTOP_APP' ||
      options?.sensitiveReason === 'PASSWORD_FIELD' ||
      options?.sensitiveReason === 'PAYMENT_FIELD' ||
      options?.sensitiveReason === 'PAYMENT_ACTION' ||
      options?.sensitiveReason === 'BROWSER_EVAL_PASSWORD_ACCESS' ||
      options?.sensitiveReason === 'BROWSER_EVAL_PAYMENT_ACCESS' ||
      options?.sensitiveReason === 'BROWSER_EVAL_PAYMENT_PAGE' ||
      options?.sensitiveReason === 'DELETE_ACTION' ||
      options?.sensitiveReason === 'OAUTH_AUTHORIZE_PAGE' ||
      options?.sensitiveReason === 'LOCALHOST_ACCESS_REVIEW' ||
      options?.sensitiveReason === 'PRIVATE_NETWORK_REVIEW' ||
      options?.sensitiveReason === 'SCHEDULE_DELETE_CONFIRMATION' ||
      options?.sensitiveReason === 'FLOW_DELETE_CONFIRMATION'
        ? 'high'
        : 'medium');
    const ruleEligible = Boolean(sessionApprovalEligible && riskLevel !== 'high' && !isRemoteOrigin);

    if (isUnattendedFailClosedRun(execution.run)) {
      const effectiveReason =
        options?.sensitiveReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED');
      const extraUrl =
        typeof options?.extraDetails?.url === 'string'
          ? options.extraDetails.url
          : typeof input.url === 'string'
            ? input.url
            : undefined;
      const domain = extractDomainFromUrl(extraUrl);
      const profileKey =
        typeof options?.extraDetails?.profileKey === 'string' ? options.extraDetails.profileKey : undefined;
      const profileName =
        typeof options?.extraDetails?.profileName === 'string' ? options.extraDetails.profileName : undefined;
      recordRunUnattendedBlock(store, execution.run.id, {
        toolName: name,
        reason: effectiveReason,
        ...(domain ? { domain } : {}),
        ...(profileKey ? { profileKey } : {}),
        ...(profileName ? { profileName } : {}),
        riskLevel,
        blockedAt: Date.now(),
      });
      throw new HostError('TOOL_APPROVAL_UNATTENDED_BLOCKED', {
        toolName: name,
        reason: effectiveReason,
        ...(domain ? { domain } : {}),
        ...(profileName ? { profileName } : {}),
        hint: 'This run is executing unattended (scheduled/webhook) and cannot pause for interactive approval. Do not retry this blocked tool call. Use a safe read-only alternative if available, or stop and report clearly what requires owner action.',
      });
    }

    const subject = target ? store.get(target.kind === 'bot' ? 'bots' : 'flows', target.id) : undefined;
    const summary = JSON.stringify(input, (key, value) => {
      if (options?.redactText && (key === 'text' || key === 'value')) return '[REDACTED]';
      return /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '…' : value;
    });
    const isNativeGroupChat =
      execution.run.request.trigger === 'group_message' || execution.run.request.origin?.isGroupChat === true;
    const executorBot =
      execution.run.request.executor.kind === 'bot'
        ? store.get<Item & { name?: string }>('bots', execution.run.request.executor.id)
        : undefined;
    const executorFlow =
      execution.run.request.executor.kind === 'flow'
        ? store.get<Item & { name?: string; definition?: { name?: string } }>(
            'flows',
            execution.run.request.executor.id,
          )
        : undefined;
    const flowName =
      typeof executorFlow?.definition?.name === 'string'
        ? executorFlow.definition.name
        : typeof executorFlow?.name === 'string'
          ? executorFlow.name
          : undefined;
    const targetSessionId =
      typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined;
    const groupChatId = execution.run.request.target.groupChatId;
    const groupChatName =
      typeof execution.run.request.origin?.groupChatName === 'string'
        ? execution.run.request.origin.groupChatName
        : groupChatId
          ? store.get<Item & { name?: string }>('group_chats', groupChatId)?.name
          : undefined;
    const baseDetails: Data = {
      type:
        options?.approvalType ??
        (local ? 'local_mcp_tool' : isBrowser ? 'controlled_browser' : isComputer ? 'computer_use' : 'object_action'),
      toolName: name,
      toolLabel: local?.tool.name ?? name,
      destination:
        options?.destinationOverride ??
        local?.server.name ??
        (isBrowser
          ? 'Controlled Browser'
          : isComputer
            ? 'cua-driver (macOS Desktop)'
            : typeof subject?.name === 'string'
              ? subject.name
              : undefined),
      argumentDigest: digest(input),
      argumentSummary: summary === '{}' ? undefined : summary.slice(0, 1200),
      executor: execution.run.request.executor,
      ...(executorBot?.name ? { botId: executorBot.id, botName: executorBot.name } : {}),
      ...(executorFlow ? { flowId: executorFlow.id, ...(flowName ? { flowName } : {}) } : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(isNativeGroupChat && groupChatId ? { groupChatId, ...(groupChatName ? { groupChatName } : {}) } : {}),
      scheduleId: execution.run.request.origin?.scheduleId,
      target,
      riskLevel,
      ...(isGroupChannel ? { approvalRoute: 'owner_dm_only' } : {}),
      ...(sessionApprovalEligible
        ? {
            sessionApprovalEligible: true,
            sessionScopeKey: options?.sessionScopeKey,
            sessionScopeLabel: options?.sessionScopeLabel,
          }
        : {}),
      ...(ruleEligible ? { ruleApprovalEligible: true } : {}),
      ...(options?.destructive ? { destructive: true } : {}),
      ...(options?.extraDetails ?? {}),
      reason: options?.sensitiveReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED'),
    };
    const presented = buildAttentionPresentation(baseDetails, 'approval', {
      executor: execution.run.request.executor,
      executorName: executorBot?.name ?? flowName,
      rawInput: options?.presenterRawInput ?? input,
      redactText: options?.redactText,
      sessionScopeKey: options?.sessionScopeKey,
    });
    const response = await execution.ask('approval', {
      ...baseDetails,
      presentation: presented.presentation,
      ...(presented.fullRawArguments && presented.presentation.technical.truncated
        ? { __fullRawArguments: presented.fullRawArguments }
        : {}),
    });
    if (response.decision !== 'allow') throw new HostError('TOOL_APPROVAL_DENIED');
    if (sessionApprovalEligible && options?.sessionScopeKey) {
      const label = options.sessionScopeLabel ?? name;
      if (response.rememberForSession === true) {
        rememberSessionApproval(bucketKey, options.sessionScopeKey, label);
      }
      if (ruleEligible && response.rememberRule === true && extras?.approvalRules) {
        extras.approvalRules.save({
          executor: execution.run.request.executor,
          scopeKey: options.sessionScopeKey,
          scopeLabel: label,
          toolName: name,
        });
      }
    }
    enforceLive(execution);
  }

  function toolGrants(run: Run, item: NonNullable<ReturnType<typeof mcp.find>>) {
    return grants(run).filter(
      (grant) =>
        grant.toolName === item.tool.qualifiedName &&
        grant.schemaDigest === item.tool.schemaDigest &&
        grant.serverIdentity === item.server.environmentIdentity,
    );
  }

  async function perform(
    execution: Execution,
    key: string,
    name: string,
    input: Data,
    intent: () => void,
  ): Promise<unknown> {
    enforceLive(execution);

    // Progressive tool discovery meta-tools
    if (name === TOOL_SEARCH_NAME) {
      const index = preparedIndices.get(execution.prepared);
      if (!index || index.deferred.length === 0) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return executeToolSearch(index.deferred, input);
    }
    if (name === TOOL_DESCRIBE_NAME) {
      const index = preparedIndices.get(execution.prepared);
      if (!index || index.all.length === 0) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return executeToolDescribe(index.all, input);
    }
    if (name === TOOL_CALL_NAME) {
      const index = preparedIndices.get(execution.prepared);
      if (!index) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const parsed = parseToolArguments(
        TOOL_CALL_NAME,
        toolCallSchema,
        normalizeToolCallInput(input),
        toolCallInputSchema,
      );
      const availableSet = new Set(index.all.map((spec) => spec.name));
      const normalizedTarget = normalizeDomainPrefixedToolName(parsed.name, availableSet);
      if (
        DISCOVERY_TOOL_NAMES.has(normalizedTarget) ||
        normalizedTarget === flowTool.name ||
        normalizedTarget === 'review_propose_memory'
      ) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: parsed.name });
      }
      if (!availableSet.has(normalizedTarget)) {
        throw new HostError('TOOL_NOT_AVAILABLE', {
          toolName: parsed.name,
          hint: `Available deferred tools: ${index.deferred.map((spec) => spec.name).join(', ')}`,
        });
      }
      const targetArgs = (parsed.arguments ?? {}) as Data;
      return perform(execution, key, normalizedTarget, targetArgs, intent);
    }

    // Session-level Plan Mode hard read-only guard: blocks all mutating tools until exited.
    if (execution.prepared.metadata?.planMode === true) {
      const index = preparedIndices.get(execution.prepared);
      const spec = index?.all.find((item) => item.name === name);
      const isReadOnlyManageAction =
        (name === SESSION_MANAGE_SPEC.name || name === MANAGE_GROUP_CHAT_SPEC.name) && input.action === 'list';
      const isReadOnlyBrowserAct =
        name === BROWSER_ACT_SPEC.name &&
        (input.action === 'scroll' || input.action === 'wait' || input.action === 'hover');
      const allowedInPlanMode =
        DISCOVERY_TOOL_NAMES.has(name) ||
        isReadOnlyManageAction ||
        isReadOnlyBrowserAct ||
        (spec !== undefined && spec.annotations.readOnlyHint === true);
      if (!allowedInPlanMode) {
        throw new HostError('PLAN_MODE_READ_ONLY', {
          toolName: name,
          hint: 'Plan Mode is enabled on this conversation. Only read-only analysis and inspection tools are allowed until Plan Mode is turned off.',
        });
      }
    }

    // Read-Only-First Heartbeat hard allowlist / default-deny guard: blocks all mutating,
    // delegation, Flow invocation, CUA, browser write, and non-read-only MCP tools.
    if (execution.run.request.trigger === 'proactive' && execution.run.request.origin?.readOnlyOnly === true) {
      const index = preparedIndices.get(execution.prepared);
      const spec = index?.all.find((item) => item.name === name);
      const mcpFound = name.startsWith('mcp_') ? mcp.find(name) : undefined;
      const isReadOnlyHeartbeatAllowed =
        DISCOVERY_TOOL_NAMES.has(name) ||
        name === PROACTIVE_EMIT_FEEDBACK_SPEC.name ||
        name === PROACTIVE_STAY_SILENT_SPEC.name ||
        (mcpFound !== undefined && mcpFound.tool.annotations?.readOnlyHint === true) ||
        (spec !== undefined &&
          spec.annotations.readOnlyHint === true &&
          name !== INVOKE_FLOW_SPEC.name &&
          name !== INVOKE_BOT_SPEC.name &&
          name !== DELEGATE_TO_BOT_SPEC.name &&
          name !== START_BOT_TASK_SPEC.name &&
          name !== START_SIDE_TASK_SPEC.name);
      if (!isReadOnlyHeartbeatAllowed) {
        throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
          toolName: name,
          reason:
            'Proactive check-ins run in read-only mode. Emit a proposal action via proactive_emit_feedback so the owner can approve and run it interactively.',
        });
      }
    }

    if (name === flowTool.name) {
      const stepId = text(input.stepId, 'stepId', 120);
      const steps = execution.prepared.metadata?.steps;
      const step = Array.isArray(steps)
        ? (steps as FlowStep[]).find((item) => item.id === stepId && item.kind === 'tool')
        : undefined;
      const rawTargetCandidate =
        typeof input.toolName === 'string' && input.toolName.trim()
          ? input.toolName
          : step?.toolName && step.toolName.trim()
            ? step.toolName
            : input.toolName;
      const rawTarget = text(rawTargetCandidate, 'toolName', 200);
      const deferredList = Array.isArray(execution.prepared.metadata?.deferredToolNames)
        ? (execution.prepared.metadata.deferredToolNames as string[])
        : [];
      const availableToolNames = new Set([
        ...(execution.prepared.tools ?? []).map((tool) => tool.name),
        ...deferredList,
      ]);
      const target = normalizeDomainPrefixedToolName(rawTarget, availableToolNames);
      validateCapabilityTargetPrepared(execution.run, execution.prepared, target);
      validateMcpTargetPrepared(execution.run, execution.prepared, target);
      const targetAvailable =
        execution.prepared.tools?.some((tool) => tool.name === target) ||
        deferredList.includes(target) ||
        (LEGACY_BROWSER_TOOL_NAMES.has(target) &&
          execution.prepared.tools?.some((tool) => tool.name === BROWSER_OPEN_SPEC.name));
      if (
        !step ||
        (step.toolName && step.toolName !== target) ||
        (!workspaceReadTools.has(target) &&
          !workspaceWriteTools.has(target) &&
          target !== RUN_SHELL_SPEC.name &&
          target !== WEB_SEARCH_SPEC.name &&
          target !== WEB_FETCH_SPEC.name &&
          target !== HTTP_REQUEST_SPEC.name &&
          target !== VAULT_LIST_SPEC.name &&
          !mcp.find(target) &&
          !isAnyBrowserToolName(target) &&
          !isComputerToolName(target)) ||
        !targetAvailable
      )
        throw new HostError('FLOW_STEP_NOT_ALLOWED', { stepId });
      const isDagExecution = execution.prepared.metadata?.executionMode === 'dag';
      const targetMcp = mcp.find(target);
      const targetMcpDestructive =
        targetMcp !== undefined &&
        (targetMcp.tool.annotations?.destructiveHint === true ||
          destructiveToolPattern.test(targetMcp.tool.name) ||
          destructiveToolPattern.test(target));
      const isReadOnlyTarget =
        workspaceReadTools.has(target) ||
        target === WEB_FETCH_SPEC.name ||
        target === WEB_SEARCH_SPEC.name ||
        target === VAULT_LIST_SPEC.name ||
        (targetMcp?.tool.annotations?.readOnlyHint === true && !targetMcpDestructive) ||
        target === BROWSER_OPEN_SPEC.name ||
        target === BROWSER_SNAPSHOT_SPEC.name ||
        target === BROWSER_READ_SPEC.name ||
        target === BROWSER_SCREENSHOT_SPEC.name;
      const allowRepeat = isDagExecution || step.repeatable === true || isReadOnlyTarget;
      const stepKey = allowRepeat ? digest([execution.run.id, stepId, key]) : digest([execution.run.id, stepId]);
      if (store.get('flow_tool_steps', stepKey)) throw new HostError('FLOW_STEP_ALREADY_STARTED', { stepId });
      store.put('flow_tool_steps', { id: stepKey, runId: execution.run.id, stepId, toolReceiptId: key });
      let intentRecorded = false;
      const trackedIntent = () => {
        intentRecorded = true;
        intent();
      };
      try {
        const { stepId: _s, toolName: _t, arguments: explicitArgs, input: aliasInput, ...flattened } = input;
        const hasPlainAliasInput =
          Boolean(aliasInput) &&
          typeof aliasInput === 'object' &&
          !Array.isArray(aliasInput) &&
          Object.keys(flattened).length === 0;
        const rawFlowArgs =
          explicitArgs !== undefined
            ? explicitArgs
            : hasPlainAliasInput
              ? aliasInput
              : aliasInput !== undefined
                ? { input: aliasInput, ...flattened }
                : Object.keys(flattened).length > 0
                  ? flattened
                  : {};
        const result = await perform(execution, key, target, object(rawFlowArgs, 'arguments'), trackedIntent);
        if (!isDagExecution) recordFlowStep(execution.prepared, stepId, step.required, 'succeeded');
        return result;
      } catch (cause) {
        const error = cause instanceof HostError ? cause.code : 'TOOL_EXECUTION_FAILED';
        // Release the single-use step lock when local argument validation fails BEFORE any
        // side-effect intent was recorded, OR when the remote MCP server returns an unambiguous
        // deterministic argument/schema validation rejection (`needsVerification !== true`).
        // Authorization/approval/policy failures and ambiguous server/transport failures retain
        // the lock so denied steps cannot be bypassed or whitewashed.
        if (!intentRecorded && RETRYABLE_PRE_INTENT_VALIDATION_ERRORS.has(error)) {
          store.remove('flow_tool_steps', stepKey);
        } else if (isRetryableRemoteValidationError(cause)) {
          store.remove('flow_tool_steps', stepKey);
          if (!isDagExecution) {
            recordFlowStep(execution.prepared, stepId, step.required, 'failed', error);
          }
        } else if (!isDagExecution) {
          recordFlowStep(execution.prepared, stepId, step.required, 'failed', error);
        }
        throw cause;
      }
    }

    if (name === 'review_propose_memory') {
      intent();
      return reviews.stage(execution.run, execution.prepared, input);
    }

    const runPolicy = resolveRunPolicy(execution.run);
    const nonOwnerRun = isNonOwnerRun(execution.run, runPolicy);
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const allowHostMcpAndCua = !nonOwnerRun || runPolicy?.capabilities.allowHostMcpAndCua === true;
    const effectiveReadGrants = nonOwnerRun ? [] : grants(execution.run);

    // Foundational read-only web access tools (L0_auto, SSRF-guarded)
    if (name === WEB_SEARCH_SPEC.name) {
      if (!extras?.webSearch) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return extras.webSearch.executeTool(input, execution.signal);
    }
    if (name === WEB_FETCH_SPEC.name) {
      intent();
      return executeWebFetch(input, execution.signal);
    }
    if (name === HTTP_REQUEST_SPEC.name) {
      return executeHttpRequest({
        store,
        execution,
        rawInput: input,
        intent,
        vault: extras?.vault,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
        approveRequest: async (req) => {
          const usesVault = req.vaultNames.length > 0;
          await approve(
            execution,
            HTTP_REQUEST_SPEC.name,
            {
              method: req.method,
              url: req.url,
              ...(usesVault ? { vaultNames: req.vaultNames, vaultHeaders: req.vaultHeaders } : {}),
              ...(req.bodyPreview !== undefined ? { bodyPreview: req.bodyPreview } : {}),
            },
            undefined,
            {
              approvalType: 'controlled_http',
              destinationOverride: `${req.method} ${req.host}`,
              destructive: req.isMutating,
              riskLevel: usesVault || req.isMutating ? 'high' : 'medium',
              sensitiveReason: usesVault
                ? 'VAULT_HTTP_INJECTION_REVIEW'
                : req.isMutating
                  ? 'HTTP_MUTATING_REQUEST_REVIEW'
                  : 'TOOL_APPROVAL_REQUIRED',
              extraDetails: {
                method: req.method,
                url: req.url,
                host: req.host,
                path: req.path,
                isMutating: req.isMutating,
                ...(usesVault ? { vaultNames: req.vaultNames, vaultHeaders: req.vaultHeaders } : {}),
                ...(req.bodyPreview !== undefined ? { bodyPreview: req.bodyPreview } : {}),
              },
            },
          );
        },
      });
    }

    // Overflow tool-result paginated reader (L0_auto, per-run bounded cache)
    if (name === READ_TOOL_RESULT_SPEC.name) {
      intent();
      return toolResultCache.read(execution.run.id, input);
    }

    // Deliverable file attachment tool for BOT replies & Flow results (L0_auto, read-root guarded)
    if (name === ATTACH_FILE_SPEC.name) {
      intent();
      return executeAttachFile({
        store,
        execution,
        activeGrants: effectiveReadGrants,
        rawInput: input,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
        stageRunAttachment: extras?.stageRunAttachment,
      });
    }

    // Workspace read tools (read_file, read_image, list_files, search_files)
    if (name === READ_FILE_SPEC.name) {
      intent();
      return executeReadFile(store, execution, effectiveReadGrants, input, runPolicy, extras?.dataRoot);
    }
    if (name === READ_IMAGE_SPEC.name) {
      intent();
      const runHasBrowserAccess =
        allowHostMcpAndCua &&
        Boolean(browser?.isEnabled() && resolveRunBrowserProfile(store, execution.run, nonOwnerRun));
      const allowedScreenshotPaths =
        runHasBrowserAccess && Array.isArray(execution.prepared.metadata?.browserScreenshotPaths)
          ? (execution.prepared.metadata.browserScreenshotPaths as string[])
          : [];
      return executeReadImage(
        store,
        execution,
        effectiveReadGrants,
        input,
        runPolicy,
        extras?.dataRoot,
        allowedScreenshotPaths,
      );
    }
    if (name === LIST_FILES_SPEC.name) {
      intent();
      return executeListFiles(store, execution, effectiveReadGrants, input, runPolicy, extras?.dataRoot);
    }
    if (name === SEARCH_FILES_SPEC.name) {
      intent();
      return executeSearchFiles(store, execution, effectiveReadGrants, input, extras?.dataRoot, runPolicy);
    }

    // Controlled workspace shell execution
    if (name === RUN_SHELL_SPEC.name) {
      return executeRunShell(
        store,
        execution,
        input,
        intent,
        async (req) => {
          const usesVault = req.vaultEnv.length > 0;
          const isDangerous = req.assessment.risk === 'dangerous_blocked' || req.allowNetwork || usesVault;
          const shellRiskLevel: 'low' | 'medium' | 'high' =
            isDangerous || !req.sandboxed ? 'high' : req.assessment.risk === 'safe_readonly' ? 'low' : 'medium';
          await approve(
            execution,
            RUN_SHELL_SPEC.name,
            {
              command: req.command,
              cwd: req.cwd,
              ...(req.allowNetwork ? { allowNetwork: true } : {}),
              ...(usesVault ? { vaultEnv: req.vaultEnv } : {}),
            },
            undefined,
            {
              approvalType: 'controlled_shell',
              destinationOverride: req.sandboxed
                ? `Workspace Shell (${req.cwd} · Sandboxed)`
                : `Workspace Shell (${req.cwd} · Unsandboxed)`,
              destructive: isDangerous,
              riskLevel: shellRiskLevel,
              sensitiveReason:
                req.assessment.risk === 'dangerous_blocked'
                  ? 'SHELL_DANGEROUS_COMMAND_REVIEW'
                  : usesVault
                    ? 'SHELL_VAULT_ENV_REVIEW'
                    : req.allowNetwork
                      ? 'SHELL_NETWORK_ACCESS_REVIEW'
                      : !req.sandboxed
                        ? 'SHELL_UNSANDBOXED_REVIEW'
                        : 'TOOL_APPROVAL_REQUIRED',
              sessionScopeKey: isDangerous ? undefined : req.assessment.prefixKey,
              sessionScopeLabel: isDangerous ? undefined : req.assessment.prefixLabel,
              extraDetails: {
                shellRisk: req.assessment.risk,
                shellCatastrophic: req.assessment.catastrophic,
                shellReasons: req.assessment.catastrophic ? req.assessment.catastrophicReasons : req.assessment.reasons,
                sandboxed: req.sandboxed,
                sandboxEngine: req.sandboxEngine,
                ...(usesVault ? { vaultEnv: req.vaultEnv } : {}),
              },
            },
          );
        },
        runPolicy,
        extras?.dataRoot,
        extras?.vault,
        {
          computerUseEnabled:
            execution.prepared.metadata?.computerUseEnabled === true &&
            allowHostMcpAndCua &&
            !(execution.run.request.trigger === 'proactive' && execution.run.request.origin?.readOnlyOnly === true) &&
            Boolean(
              computer?.isReady() &&
                (execution.run.request.executor.kind === 'bot'
                  ? !isComputerUseOptedOut(execution.run.request.executor)
                  : grants(execution.run).some((grant) => grant.toolName === COMPUTER_USE_GRANT_NAME)),
            ),
        },
      );
    }

    // Workspace write tools (write_file, edit_file)
    if (workspaceWriteTools.has(name)) {
      return executeWorkspaceWrite(
        store,
        execution,
        name as 'write_file' | 'edit_file',
        input,
        intent,
        async (relPath, writePreview) => {
          const MAX_FILE_PAYLOAD_PREVIEW_BYTES = 128 * 1024;
          const capTextField = (raw: string): { value: string; totalBytes: number; clipped: boolean } => {
            const totalBytes = Buffer.byteLength(raw, 'utf8');
            if (totalBytes <= MAX_FILE_PAYLOAD_PREVIEW_BYTES) {
              return { value: raw, totalBytes, clipped: false };
            }
            return {
              value: `${truncateUtf8Safe(raw, MAX_FILE_PAYLOAD_PREVIEW_BYTES)}\n…`,
              totalBytes,
              clipped: true,
            };
          };
          let presenterRawInput: Data;
          if (name === 'write_file') {
            if (typeof input.content === 'string') {
              const capped = capTextField(input.content);
              presenterRawInput = {
                path: relPath,
                content: capped.value,
                ...(capped.clipped ? { contentTotalBytes: capped.totalBytes, contentPreviewTruncated: true } : {}),
              };
            } else {
              presenterRawInput = { path: relPath };
            }
          } else {
            const oldCapped = typeof input.oldText === 'string' ? capTextField(input.oldText) : undefined;
            const newCapped = typeof input.newText === 'string' ? capTextField(input.newText) : undefined;
            presenterRawInput = {
              path: relPath,
              ...(oldCapped ? { oldText: oldCapped.value } : {}),
              ...(oldCapped?.clipped ? { oldTextTotalBytes: oldCapped.totalBytes } : {}),
              ...(newCapped ? { newText: newCapped.value } : {}),
              ...(newCapped?.clipped ? { newTextTotalBytes: newCapped.totalBytes } : {}),
              ...(oldCapped?.clipped || newCapped?.clipped ? { contentPreviewTruncated: true } : {}),
              ...(input.replaceAll === true ? { replaceAll: true } : {}),
            };
          }
          const isExternalWrite = writePreview?.external === true;
          await approve(execution, name, { path: relPath }, undefined, {
            destinationOverride: isExternalWrite ? `External file (${relPath})` : `Workspace (${relPath})`,
            riskLevel: isExternalWrite ? 'medium' : 'low',
            ...(isExternalWrite
              ? { sensitiveReason: 'EXTERNAL_FILE_WRITE_REVIEW' }
              : {
                  sessionScopeKey: 'workspace:edit',
                  sessionScopeLabel: 'Edit workspace files',
                }),
            presenterRawInput,
            ...(writePreview
              ? {
                  extraDetails: {
                    fileOperation: writePreview.operation,
                    fileExists: writePreview.fileExists,
                    fileBytes: writePreview.fileBytes,
                    ...(isExternalWrite ? { externalFile: true } : {}),
                    ...(writePreview.diffPreview ? { diffPreview: writePreview.diffPreview } : {}),
                  },
                }
              : {}),
          });
        },
        extras?.turnChanges,
        runPolicy,
        extras?.dataRoot,
      );
    }

    // Product settings & capability control-plane tools (app_capabilities, app_settings_update, app_settings_reset, open_settings_link)
    if (SETTINGS_TOOL_NAMES.has(name)) {
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const directApply = canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      const runOutputDir =
        typeof execution.prepared.metadata?.runOutputDir === 'string'
          ? execution.prepared.metadata.runOutputDir
          : undefined;
      const capabilitySnapshot =
        name === APP_CAPABILITIES_SPEC.name
          ? evaluateRunCapabilities({
              store,
              run: execution.run,
              principalPolicy: runPolicy,
              planMode: execution.prepared.metadata?.planMode === true,
              runOutputDir,
              probes: {
                browser,
                computer,
                getEngineeringCapabilities: extras?.getEngineeringCapabilities,
                dataRoot: extras?.dataRoot,
              },
            })
          : undefined;
      const result = await executeSettingsTool({
        store,
        execution,
        name,
        input,
        intent,
        nonOwnerRun,
        directApplyAllowed: directApply,
        trustedAutoApprove,
        saveUserProfile: extras?.memory ? (payload) => extras.memory!.saveUserProfile(payload) : undefined,
        countConfirmedSettingsWrites: () => {
          const fromActions = extras?.controlActions
            ?.list({ runId: execution.run.id })
            .filter(
              (row) =>
                row.kind === 'app_settings_update' ||
                row.kind === 'app_settings_reset' ||
                row.kind === 'bot_settings_update' ||
                row.kind === 'mcp_settings_update' ||
                row.kind === 'skill_settings_update',
            ).length;
          if (typeof fromActions === 'number') return fromActions;
          return store
            .list<Receipt>(ledger)
            .filter(
              (row) =>
                row.runId === execution.run.id &&
                (row.toolName === APP_SETTINGS_UPDATE_SPEC.name || row.toolName === APP_SETTINGS_RESET_SPEC.name) &&
                row.status === 'confirmed',
            ).length;
        },
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
        bridge: extras?.getSettingsBridge?.(),
        bots: extras?.bots,
        capabilities: {
          store,
          mcp,
          skills: extras?.skills,
          bindMcpServer: (bindInput) => handlers['tools.bindServer'](bindInput) as Data,
          unbindMcpServer: (unbindInput) => handlers['tools.unbindServer'](unbindInput) as Data,
        },
        capabilitySnapshot,
        recordControlAction: extras?.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
      });
      // When the current BOT updates its own `bot`, `bot_model`, `mcp`, or `skills` settings mid-run,
      // advance `botVersion`, `authorizationStamp`, and `skillBindingDigest` on the active prepared
      // metadata (and strip `run_shell` immediately if shell access was tightened off) so the
      // remainder of the turn finishes cleanly without false-positive context aborts.
      if (
        name === APP_SETTINGS_UPDATE_SPEC.name &&
        (result.section === 'bot' ||
          result.section === 'bot_model' ||
          result.section === 'mcp' ||
          result.section === 'skills')
      ) {
        const entity = store.get<Item & { version?: number; allowShell?: boolean }>(
          'bots',
          execution.run.request.executor.id,
        );
        if (!isShellAllowed('bot', entity) && Array.isArray(execution.prepared.tools)) {
          execution.prepared.tools = execution.prepared.tools.filter((tool) => tool.name !== RUN_SHELL_SPEC.name);
        }
        let nextSkillMeta: Data = {};
        if (result.section === 'skills') {
          const executor = execution.run.request.executor;
          const activeSkills = Array.isArray(execution.prepared.metadata?.skills)
            ? (execution.prepared.metadata.skills as Array<{ id: string; version: number; digest: string }>).filter(
                (item) => {
                  if (isSystemSkillId(item.id) || isWorkspaceSkillId(item.id)) {
                    return !extras?.skills?.isOptedOut(executor, item.id);
                  }
                  const row = store.get<Item & { enabled?: boolean; status?: string }>('skills', item.id);
                  return Boolean(
                    row && row.enabled && row.status !== 'removed' && !extras?.skills?.isOptedOut(executor, item.id),
                  );
                },
              )
            : undefined;
          nextSkillMeta = {
            ...(extras?.skills
              ? {
                  skillBindingDigest: extras.skills.computeSkillBindingDigest(executor, execution.prepared),
                  requiredSkillDigest: extras.skills.computeRequiredSkillDigest(executor, execution.prepared),
                }
              : {}),
            ...(activeSkills ? { skills: activeSkills } : {}),
          };
        }
        execution.prepared.metadata = {
          ...execution.prepared.metadata,
          ...(typeof entity?.version === 'number' ? { botVersion: entity.version } : {}),
          ...buildAuthorizationMetadata(execution.run),
          ...nextSkillMeta,
        };
      }
      return result;
    }

    // Schedule management tools (schedule_create, schedule_list, schedule_get, schedule_update, schedule_set_enabled, schedule_delete)
    if (SCHEDULE_TOOL_NAMES.has(name)) {
      if (!extras?.flows) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const directApply = canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return executeScheduleTool(
        store,
        extras.flows(),
        execution,
        name,
        input,
        intent,
        async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
        {
          ...extras.scheduleHooks,
          ...(extras.controlActions
            ? {
                recordControlAction: (entry) => extras.controlActions!.record(entry),
              }
            : {}),
        },
        runPolicy,
        directApply,
        trustedAutoApprove,
      );
    }

    // BOT & BOT Group lifecycle tools (create_bot, get_bot, update_bot, archive_bot, manage_bot_group)
    if (BOT_LIFECYCLE_TOOL_NAMES.has(name)) {
      if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const directApply = canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      const result = await executeBotLifecycleTool({
        store,
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        nonOwnerRun,
        directApplyAllowed: directApply,
        trustedAutoApprove,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
        bots: extras.bots,
        avatars: extras.avatars,
        botGroups: extras.botGroups,
        skills: extras.skills,
        mcp,
        unbindMcpServer: (unbindInput) => handlers['tools.unbindServer'](unbindInput) as Data,
        bridge: extras.getSettingsBridge?.(),
        onScheduleChanged: (scheduleId) => extras.scheduleHooks?.onScheduleChanged?.(scheduleId),
        recordControlAction: extras.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
      });
      if (result.updatedSelf === true) {
        const entity = store.get<Item & { version?: number; allowShell?: boolean }>(
          'bots',
          execution.run.request.executor.id,
        );
        if (!isShellAllowed('bot', entity) && Array.isArray(execution.prepared.tools)) {
          execution.prepared.tools = execution.prepared.tools.filter((tool) => tool.name !== RUN_SHELL_SPEC.name);
        }
        execution.prepared.metadata = {
          ...execution.prepared.metadata,
          ...(typeof entity?.version === 'number' ? { botVersion: entity.version } : {}),
          ...buildAuthorizationMetadata(execution.run),
        };
      }
      return result;
    }

    // Session lifecycle tools (session_start_new, session_manage)
    if (SESSION_LIFECYCLE_TOOL_NAMES.has(name)) {
      if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return executeSessionLifecycleTool({
        store,
        bots: extras.bots,
        execution,
        name,
        input,
        nonOwnerRun,
        intent,
        onSessionBoundary: extras.onSessionBoundary,
        recordControlAction: extras.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
      });
    }

    // Managed local Skill lifecycle & cross-executor binding tools (create_skill, update_skill, read_skill, bind_skill)
    if (SKILL_LIFECYCLE_TOOL_NAMES.has(name)) {
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const directApply = canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      const result = await executeSkillLifecycleTool({
        store,
        execution,
        name,
        input,
        intent,
        nonOwnerRun,
        directApplyAllowed: directApply,
        trustedAutoApprove,
        activeGrants: effectiveReadGrants,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
        skills: extras?.skills,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
        recordControlAction: extras?.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
      });
      if (result.updatedSelf === true || name === CREATE_SKILL_SPEC.name || name === UPDATE_SKILL_SPEC.name) {
        const executor = execution.run.request.executor;
        execution.prepared.metadata = {
          ...execution.prepared.metadata,
          ...(extras?.skills
            ? {
                skillBindingDigest: extras.skills.computeSkillBindingDigest(executor, execution.prepared),
                requiredSkillDigest: extras.skills.computeRequiredSkillDigest(executor, execution.prepared),
              }
            : {}),
          ...buildAuthorizationMetadata(execution.run),
        };
      }
      return result;
    }

    // Blocking structured user clarification (ask_user, P2-4)
    if (name === ASK_USER_SPEC.name) {
      return executeAskUser({ execution, input, intent });
    }

    // Interactive privacy-preserving device location request (request_user_location)
    if (name === REQUEST_USER_LOCATION_SPEC.name) {
      return executeRequestUserLocation({ store, execution, input, intent });
    }

    // Zero-touch secret handoff & in-place MCP setup (request_secret_handoff, request_mcp_setup, P2-3)
    if (SECRET_HANDOFF_TOOL_NAMES.has(name)) {
      const result = await executeSecretHandoffTool({
        store,
        execution,
        name,
        input,
        intent,
        nonOwnerRun,
        vault: extras?.vault,
        mcp,
      });
      if (name === REQUEST_MCP_SETUP_SPEC.name && typeof result.serverId === 'string') {
        execution.prepared.metadata = {
          ...execution.prepared.metadata,
          ...buildAuthorizationMetadata(execution.run),
        };
      }
      return result;
    }

    // Flow human-in-the-loop approval checkpoint (flow_request_approval, P2-1)
    if (name === FLOW_REQUEST_APPROVAL_SPEC.name) {
      if (execution.run.request.executor.kind !== 'flow') {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      }
      const parsed = parseToolArguments(name, flowRequestApprovalSchema, input, FLOW_REQUEST_APPROVAL_SPEC.inputSchema);
      const declaredSteps = Array.isArray(execution.prepared.metadata?.steps)
        ? (execution.prepared.metadata.steps as FlowStep[])
        : [];
      const step = declaredSteps.find((item) => item.id === parsed.stepId && item.kind === 'approval');
      if (!step) {
        throw new HostError('FLOW_STEP_NOT_FOUND', { stepId: parsed.stepId });
      }
      intent();
      const response = await execution.ask('approval', {
        type: 'flow_approval',
        toolName: name,
        toolLabel: 'Flow approval checkpoint',
        stepId: step.id,
        prompt: parsed.prompt,
        question: parsed.prompt,
        ...(parsed.details ? { message: parsed.details, details: parsed.details } : {}),
      });
      const approved = response.decision === 'allow';
      recordFlowStep(
        execution.prepared,
        step.id,
        step.required,
        approved ? 'succeeded' : 'failed',
        approved ? undefined : 'TOOL_APPROVAL_DENIED',
      );
      return {
        approved,
        decision: response.decision,
        stepId: step.id,
        ...(typeof response.answer === 'string' && response.answer.trim() ? { note: response.answer.trim() } : {}),
      };
    }

    // Multi-BOT async background task delegation & group chat management (P2-2)
    if (BOT_COLLAB_TOOL_NAMES.has(name)) {
      if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return executeBotCollabTool({
        store,
        runs,
        calls,
        bots: extras.bots,
        groupChats: extras.groupChats,
        execution,
        key,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        nonOwnerRun,
        trustedAutoApprove,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }

    // Proactive check-in, event wait, workspace watcher, and webhook tools
    if (PROACTIVE_TOOL_NAMES.has(name)) {
      if (!extras?.proactive) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return executeProactiveTool({
        store,
        proactive: extras.proactive,
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }
    if (WAIT_TOOL_NAMES.has(name)) {
      if (!extras?.waits) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return extras.waits.executeTool({
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
      });
    }
    if (WATCHER_TOOL_NAMES.has(name)) {
      if (!extras?.watchers) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return extras.watchers.executeTool({
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove,
        approve: async (toolName, previewPayload) => {
          await approve(execution, toolName, previewPayload);
        },
      });
    }
    if (WEBHOOK_TOOL_NAMES.has(name)) {
      if (!extras?.webhooks) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return extras.webhooks.executeTool({
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove,
        approve: async (toolName, previewPayload) => {
          await approve(execution, toolName, previewPayload);
        },
      });
    }

    // External IM proactive outbound messaging (channel_list_targets, channel_send_message, P2-5)
    if (CHANNEL_OUTBOUND_TOOL_NAMES.has(name)) {
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return executeChannelOutboundTool({
        store,
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove,
        channelBridge: extras?.getChannelBridge?.(),
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }

    // Native Office document inspection & generation (docs_inspect_pdf, docs_read_sheet, docs_make_*, P2-6)
    if (OFFICE_DOCS_TOOL_NAMES.has(name)) {
      return executeOfficeDocsTool({
        store,
        execution,
        activeGrants: effectiveReadGrants,
        name,
        input,
        intent,
        approveWrite: async (relPath) => {
          await approve(execution, name, { path: relPath }, undefined, {
            destinationOverride: `Workspace (${relPath})`,
            riskLevel: 'low',
            sessionScopeKey: 'workspace:edit',
            sessionScopeLabel: 'Edit workspace files',
          });
        },
        turnChanges: extras?.turnChanges,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
      });
    }

    // On-demand engineering & multi-device controls (code_*, ssh_*, android_*, P2-7)
    if (ENGINEERING_TOOL_NAMES.has(name)) {
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return executeEngineeringTool({
        store,
        execution,
        activeGrants: effectiveReadGrants,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        nonOwnerRun,
        trustedAutoApprove,
        dataRoot: extras?.dataRoot,
        capabilities: extras?.getEngineeringCapabilities?.(),
        commandRunner: extras?.engineeringCommandRunner,
        sshConfigDiscover: extras?.sshConfigDiscover,
        resolveVaultSecret: extras?.vault
          ? async (vaultName) => {
              const meta = extras.vault!.getEntryMeta(vaultName);
              if (!meta) return undefined;
              if (!isVaultExecutorAllowed(meta, execution.run.request.executor)) {
                throw new HostError('VAULT_ACCESS_DENIED', {
                  name: meta.name,
                  reason: 'This Vault credential is restricted to specific BOTs.',
                });
              }
              return extras.vault!.resolveSecret(vaultName);
            }
          : undefined,
        getVaultEntryMeta: extras?.vault ? (vaultName) => extras.vault!.getEntryMeta(vaultName) : undefined,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }

    // Flow iteration & run-history inspection tools (update_flow, list_flow_runs, get_flow_run)
    if (FLOW_LIFECYCLE_TOOL_NAMES.has(name)) {
      if (!extras?.flows) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      return executeFlowLifecycleTool({
        store,
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        nonOwnerRun,
        trustedAutoApprove,
        flows: extras.flows,
        skills: extras.skills,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
        recordControlAction: extras.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
      });
    }

    // Object discovery & deletion tools (list_flows, get_flow, delete_flow, list_bots)
    if (OBJECT_DISCOVERY_TOOL_NAMES.has(name)) {
      if (name === LIST_BOTS_SPEC.name) {
        intent();
        const selfBotId = execution.run.request.executor.kind === 'bot' ? execution.run.request.executor.id : undefined;
        return executeListBots(store, input, runPolicy, selfBotId, nonOwnerRun);
      }
      if (execution.run.request.executor.kind !== 'bot' || !extras?.flows) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      }
      intent();
      if (name === 'list_flows') return executeListFlows(store, input, runPolicy, nonOwnerRun);
      return executeGetFlow(extras.flows(), input, runPolicy, nonOwnerRun);
    }

    if (name === DELETE_FLOW_SPEC.name) {
      if (
        nonOwnerRun ||
        execution.run.request.executor.kind !== 'bot' ||
        execution.run.request.trigger !== 'bot_message' ||
        !extras?.flows
      ) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      }
      const parsed = parseToolArguments(name, deleteFlowSchema, input, DELETE_FLOW_SPEC.inputSchema);
      const flowsApi = extras.flows();
      const existing = flowsApi.active(parsed.flowId);
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      if (!trustedAutoApprove) {
        await approve(
          execution,
          name,
          {
            flowId: existing.id,
            name: existing.name,
            goal: existing.goal.slice(0, 200),
            ...(parsed.reason ? { reason: parsed.reason } : {}),
            destructive: true,
          },
          { kind: 'flow', id: existing.id },
          {
            destinationOverride: `Flow (${existing.name})`,
            sensitiveReason: 'FLOW_DELETE_CONFIRMATION',
            destructive: true,
            riskLevel: 'high',
          },
        );
      }
      const latest = flowsApi.active(parsed.flowId);
      if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');
      intent();
      const disabledScheduleIds: string[] = [];
      const archived = store.transaction(() => {
        const nextFlow = {
          ...latest,
          archived: true,
          version: latest.version + 1,
          updatedAt: Date.now(),
        };
        store.put('flow_definition_versions', {
          id: `${nextFlow.id}:${nextFlow.version}`,
          flowId: nextFlow.id,
          definition: nextFlow,
        });
        store.put('flows', nextFlow);
        for (const rule of store.list<
          Item & {
            version: number;
            mode?: string;
            targetId?: string;
            enabled?: boolean;
            deleted?: boolean;
          }
        >('schedules')) {
          if (rule.mode === 'flow' && rule.targetId === nextFlow.id && rule.enabled === true && !rule.deleted) {
            store.put('schedules', {
              ...rule,
              enabled: false,
              version: rule.version + 1,
              point: undefined,
              nextAt: undefined,
            });
            disabledScheduleIds.push(rule.id);
          }
        }
        return nextFlow;
      });
      for (const sid of disabledScheduleIds) {
        extras.scheduleHooks?.onScheduleChanged?.(sid);
      }
      const controlAction = extras.controlActions?.record({
        runId: execution.run.id,
        botId: execution.run.request.executor.id,
        sessionId:
          typeof execution.run.request.target.sessionId === 'string'
            ? execution.run.request.target.sessionId
            : undefined,
        kind: 'delete_flow',
        targetId: archived.id,
        targetName: archived.name,
        summary: `Deleted Flow "${archived.name}"`,
        beforeSnapshot: { flowVersion: latest.version, disabledScheduleIds },
        afterVersion: archived.version,
      });
      return {
        deleted: true,
        archived: true,
        flowId: archived.id,
        name: archived.name,
        version: archived.version,
        disabledScheduleCount: disabledScheduleIds.length,
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
      };
    }

    // Memory & Session History tools
    if (builtInMemoryTools.has(name)) {
      if (execution.run.request.executor.kind !== 'bot') throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const botId = execution.run.request.executor.id;
      if (name === MEMORY_SEARCH_SPEC.name) {
        if (!extras?.memory || (runPolicy && !canAccessBotMemory(runPolicy, botId))) {
          throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
        }
        const parsed = parseToolArguments(name, memorySearchSchema, input, MEMORY_SEARCH_SPEC.inputSchema);
        intent();
        return extras.memory.searchEffective(botId, parsed.query, parsed.limit);
      }
      if (name === MEMORY_LIST_SPEC.name) {
        if (!extras?.memory || (runPolicy && !canAccessBotMemory(runPolicy, botId))) {
          throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
        }
        const parsed = parseToolArguments(name, memoryListSchema, input, MEMORY_LIST_SPEC.inputSchema);
        intent();
        return extras.memory.listEffectivePage(botId, parsed.cursor, parsed.limit);
      }
      if (name === PROPOSE_MEMORY_SPEC.name) {
        if (
          !extras?.memory ||
          execution.run.request.trigger !== 'bot_message' ||
          (runPolicy && !canAccessBotMemory(runPolicy, botId))
        ) {
          throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
        }
        const parsed = parseToolArguments(name, proposeMemorySchema, input, PROPOSE_MEMORY_SPEC.inputSchema);
        const proposedThisRun = store
          .list<Receipt>(ledger)
          .filter(
            (row) =>
              row.runId === execution.run.id && row.toolName === PROPOSE_MEMORY_SPEC.name && row.status === 'confirmed',
          ).length;
        if (proposedThisRun >= 5) {
          throw new HostError('REVIEW_CANDIDATE_LIMIT', { limit: 5 });
        }
        const userMsgId =
          typeof execution.prepared.metadata?.userMessageId === 'string'
            ? execution.prepared.metadata.userMessageId
            : undefined;
        const historyIds = Array.isArray(execution.prepared.metadata?.historyIds)
          ? (execution.prepared.metadata.historyIds as string[]).filter((v) => typeof v === 'string')
          : [];
        const sourceRefs = userMsgId ? [userMsgId] : historyIds.slice(-1);
        const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
        const existingTarget = parsed.targetMemoryId
          ? store.get<Item & { botId?: string; userEdited?: boolean; pinned?: boolean }>(
              'memories',
              parsed.targetMemoryId,
            )
          : undefined;
        const targetProtectedFromDirectEdit =
          existingTarget?.botId === botId && (existingTarget.userEdited === true || existingTarget.pinned === true);
        const directApply =
          !targetProtectedFromDirectEdit && canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun);
        intent();
        if (directApply) {
          const saved = extras.memory.saveDirect(botId, parsed, sourceRefs);
          const controlAction = !saved.duplicate
            ? extras.controlActions?.record({
                runId: execution.run.id,
                botId,
                sessionId:
                  typeof execution.run.request.target.sessionId === 'string'
                    ? execution.run.request.target.sessionId
                    : undefined,
                kind: 'save_memory',
                targetId: saved.memory.id,
                targetName: saved.memory.text.slice(0, 60),
                summary: saved.created
                  ? `Saved memory "${saved.memory.text.slice(0, 60)}"`
                  : `Updated memory "${saved.memory.text.slice(0, 60)}"`,
                ...(saved.beforeSnapshot ? { beforeSnapshot: saved.beforeSnapshot } : {}),
                afterSnapshot: {
                  id: saved.memory.id,
                  version: saved.memory.version,
                  text: saved.memory.text,
                  tier: saved.memory.tier ?? 'essential',
                  enabled: saved.memory.enabled,
                },
                afterVersion: saved.memory.version,
              })
            : undefined;
          if (execution.prepared.metadata) {
            execution.prepared.metadata.memoryEpoch = extras.memory.snapshot(botId).epoch;
          }
          return {
            proposed: true,
            saved: true,
            directApplied: true,
            pendingApproval: false,
            memoryId: saved.memory.id,
            tier: saved.memory.tier ?? 'essential',
            version: saved.memory.version,
            ...(saved.memory.until ? { until: saved.memory.until } : {}),
            ...(saved.overflowed?.length
              ? {
                  overflowedCount: saved.overflowed.length,
                  overflowedNote: `Moved ${saved.overflowed.length} older unpinned essential ${saved.overflowed.length === 1 ? 'memory' : 'memories'} to searchable (still retrievable via memory_search).`,
                }
              : {}),
            ...(saved.duplicate ? { duplicate: true } : {}),
            ...(controlAction ? { controlActionId: controlAction.id } : {}),
          };
        }
        return extras.memory.proposeDirect(botId, parsed, sourceRefs);
      }
      if (name === FORGET_MEMORY_SPEC.name) {
        if (
          !extras?.memory ||
          execution.run.request.trigger !== 'bot_message' ||
          (runPolicy && !canAccessBotMemory(runPolicy, botId))
        ) {
          throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
        }
        const parsed = parseToolArguments(name, forgetMemorySchema, input, FORGET_MEMORY_SPEC.inputSchema);
        const existing = extras.memory.get(botId, parsed.memoryId);
        const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
        const directApply = canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun);
        const trustedAutoApprove = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
        if (!directApply && !trustedAutoApprove) {
          await approve(
            execution,
            name,
            {
              memoryId: existing.id,
              text: existing.text.slice(0, 240),
              ...(parsed.reason ? { reason: parsed.reason } : {}),
            },
            undefined,
            {
              destinationOverride: 'BOT Memory',
              riskLevel: 'low',
            },
          );
        }
        intent();
        const revoked = extras.memory.revokeEffective(botId, existing.id);
        if (execution.prepared.metadata) {
          execution.prepared.metadata.memoryEpoch = extras.memory.snapshot(botId).epoch;
        }
        const controlAction =
          directApply && !revoked.alreadyDisabled
            ? extras.controlActions?.record({
                runId: execution.run.id,
                botId,
                sessionId:
                  typeof execution.run.request.target.sessionId === 'string'
                    ? execution.run.request.target.sessionId
                    : undefined,
                kind: 'forget_memory',
                targetId: existing.id,
                targetName: existing.text.slice(0, 60),
                summary: `Disabled memory "${existing.text.slice(0, 60)}"`,
                beforeSnapshot: { enabled: existing.enabled },
                afterVersion: revoked.version,
              })
            : undefined;
        return {
          ...revoked,
          ...(controlAction ? { controlActionId: controlAction.id, directApplied: true } : {}),
        };
      }
      if (name === SESSION_HISTORY_READ_SPEC.name) {
        if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
        const parsed = parseToolArguments(name, sessionHistoryReadSchema, input, SESSION_HISTORY_READ_SPEC.inputSchema);
        intent();
        return extras.bots().readSessionHistory(botId, parsed.sessionId, {
          aroundMessageId: parsed.aroundMessageId,
          offset: parsed.offset,
          limit: parsed.limit,
          principalPolicy: runPolicy,
        });
      }
      if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const parsed = parseToolArguments(
        name,
        sessionHistorySearchSchema,
        input,
        SESSION_HISTORY_SEARCH_SPEC.inputSchema,
      );
      const excludeSessionId =
        parsed.excludeCurrentSession === true ? execution.run.request.target.sessionId : undefined;
      intent();
      return extras.bots().searchSessionHistory(botId, parsed.query, {
        sessionId: parsed.sessionId,
        excludeSessionId,
        after: parsed.after,
        limit: parsed.limit,
        principalPolicy: runPolicy,
      });
    }

    if (name === FLOW_NO_UPDATE_SPEC.name || name === SCHEDULE_NO_UPDATE_SPEC.name) {
      const parsed = parseToolArguments(name, flowNoUpdateSchema, input, FLOW_NO_UPDATE_SPEC.inputSchema);
      const reason = parsed.reason?.trim().slice(0, 400);
      intent();
      store.put('flow_no_update_stage', { id: execution.run.id, ...(reason ? { reason } : {}) });
      if (name === FLOW_NO_UPDATE_SPEC.name) {
        markFlowEarlyExit(execution.prepared, reason);
      }
      return { recorded: true, quiet: true };
    }

    if (name === RENDER_HTML_PREVIEW_SPEC.name) {
      const parsed = parseToolArguments(name, renderHtmlPreviewSchema, input, RENDER_HTML_PREVIEW_SPEC.inputSchema);
      if (!parsed.html.trim()) throw new HostError('INVALID_FIELD', { field: 'html' });
      const htmlBytes = Buffer.byteLength(parsed.html, 'utf8');
      if (htmlBytes > MAX_HTML_PREVIEW_BYTES)
        throw new HostError('ARTIFACT_TOO_LARGE', { maxBytes: MAX_HTML_PREVIEW_BYTES });
      intent();
      execution.recordUiBlock?.({
        id: `html-artifact:${id()}`,
        kind: 'html_artifact',
        title: parsed.title,
        html: parsed.html,
        ...(parsed.height !== undefined ? { height: parsed.height } : {}),
        source: 'tool',
      });
      return { ok: true, rendered: true, title: parsed.title, bytes: htmlBytes };
    }

    if (name === OFFER_MOBILE_ACTIONS_SPEC.name) {
      return executeOfferMobileActions({ execution, input, intent });
    }

    if (name === RENDER_INTERACTIVE_CARD_TOOL.name) {
      if (!supportsInteractiveCard(execution.run)) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      }
      const compiled = compileInteractiveCard(input);
      intent();
      execution.recordUiBlock?.(compiled.block);
      return {
        ok: true,
        rendered: true,
        blockId: compiled.block.id,
        surfaceId: compiled.block.surfaceId,
        title: compiled.title,
        fieldCount: compiled.fieldCount,
        actionCount: compiled.actionCount,
      };
    }

    if (name === SCHEDULE_OPEN_ITEM_SPEC.name) {
      const parsed = parseToolArguments(name, scheduleOpenItemSchema, input, SCHEDULE_OPEN_ITEM_SPEC.inputSchema);
      const scheduleId = text(execution.run.request.origin?.scheduleId, 'scheduleId', 200);
      const sessionId = text(execution.run.request.target.sessionId, 'sessionId', 200);
      intent();
      store.put('schedule_open_item_stage', { id: execution.run.id, scheduleId, sessionId, text: parsed.text.trim() });
      return { recorded: true };
    }

    if (isAnyBrowserToolName(name)) {
      if (!allowHostMcpAndCua) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      if (!browser || !browser.isEnabled()) {
        throw new HostError('BROWSER_DISABLED', {
          currentState: { browserEnabled: false },
          requiredState: { browserEnabled: true },
          reason: 'Built-in Browser is disabled in TideHand Settings.',
          next: 'Call open_settings_link({ scope: "settings", page: "browser" }) so the user can enable Built-in Browser.',
          suggestedLink: {
            scope: 'settings',
            page: 'browser',
            reason: 'Enable Built-in Browser in Settings → Local Capabilities.',
          },
        });
      }
      const browserProfile = resolveRunBrowserProfile(store, execution.run, nonOwnerRun);
      if (!browserProfile) {
        throw new HostError('TOOL_PERMISSION_REQUIRED', {
          toolName: name,
          currentState: { browserProfile: 'none' },
          requiredState: { browserProfile: 'default or bound' },
          reason: 'Built-in Browser is disabled for this executor.',
          next: 'Call open_settings_link({ scope: "executor_inspector", section: "capabilities" }) so the user can enable a browser profile for this executor.',
          suggestedLink: {
            scope: 'executor_inspector',
            section: 'capabilities',
            reason: 'Enable Built-in Browser in the inspector.',
          },
        });
      }

      const isNativeGroupChat =
        execution.run.request.trigger === 'group_message' || execution.run.request.origin?.isGroupChat === true;
      const unattended =
        execution.run.request.executor.kind === 'flow' ||
        isUnattendedFailClosedRun(execution.run) ||
        isGroupChannel ||
        isNativeGroupChat ||
        nonOwnerRun;
      const canStagePersistentBrowserAuth = unattended && browserProfile.persistent && !nonOwnerRun;

      if (name === BROWSER_HANDOFF_SPEC.name && unattended) {
        if (canStagePersistentBrowserAuth) {
          recordRunBrowserAuthRequired(store, execution.run.id, {
            profileKey: browserProfile.key,
            profileName: browserProfile.name,
            detectedAt: Date.now(),
          });
        }
        throw new HostError('BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED', {
          profileName: browserProfile.name,
          reason:
            'Unattended Flow or scheduled runs cannot pause for interactive browser takeover. Report the target domain and browser profile so the owner can sign in and retry.',
        });
      }

      const spec = browserSpecByName.get(name);
      const validatedInput = spec
        ? (parseToolArguments(spec.name, spec.schema, input, spec.inputSchema) as Data)
        : input;

      const ctx: BrowserRunContext = {
        profile: browserProfile,
        executor: execution.run.request.executor,
        runId: execution.run.id,
        sessionId:
          typeof execution.run.request.target.sessionId === 'string'
            ? execution.run.request.target.sessionId
            : undefined,
        unattended,
        signal: execution.signal,
        ...(extras?.stageRunAttachment
          ? {
              stageAttachment: (params) => extras.stageRunAttachment!(execution.run, params),
              recordDeliverableAttachment: (meta) => recordRunDeliverableAttachment(store, execution.run.id, meta),
            }
          : {}),
        resolveUploadPaths: async (paths) =>
          Promise.all(
            paths.map(
              async (p) =>
                (
                  await resolveAuthorizedFileForExport(
                    store,
                    execution,
                    effectiveReadGrants,
                    p,
                    runPolicy,
                    extras?.dataRoot,
                  )
                ).realPath,
            ),
          ),
        resolveVaultSecret: async (vaultName, pageUrl) => {
          if (!extras?.vault) return undefined;
          if (nonOwnerRun || isGroupChannel) {
            throw new HostError('VAULT_ACCESS_DENIED', {
              name: vaultName,
              reason: 'Vault credentials are unavailable in non-owner or external group runs.',
            });
          }
          let hostname: string | undefined;
          let protocol: string | undefined;
          if (typeof pageUrl === 'string' && pageUrl.trim()) {
            try {
              const parsed = new URL(pageUrl);
              hostname = parsed.hostname;
              protocol = parsed.protocol;
            } catch {
              hostname = undefined;
              protocol = undefined;
            }
          }
          const resolved = await extras.vault.resolveForExecution({
            name: vaultName,
            purpose: 'browser',
            executor: execution.run.request.executor,
            hostname,
            protocol,
          });
          return { value: resolved.value, maskedHint: resolved.entry.maskedHint };
        },
        ...(!unattended
          ? {
              waitForHandoffResume: async (params) => {
                const response = await execution.ask('approval', {
                  type: 'browser_handoff',
                  toolName: BROWSER_HANDOFF_SPEC.name,
                  toolLabel: 'Continue after browser action',
                  destination: `Built-in Browser (${params.profileName})`,
                  reason: 'BROWSER_HANDOFF_REQUEST',
                  handoffReason: params.reason,
                  handoffNote: params.note,
                  profileKey: browserProfile.key,
                  profileName: params.profileName,
                  url: params.url,
                  title: params.title,
                  executor: execution.run.request.executor,
                  riskLevel: 'medium',
                });
                enforceLive(execution);
                return response.decision === 'allow' ? 'resumed' : 'cancelled';
              },
            }
          : {}),
      };

      const inspection = await browser.inspectSensitivity(name, validatedInput, ctx);
      if (inspection.hardBlockCode) {
        throw new HostError(inspection.hardBlockCode, {
          ...(inspection.pageUrl ? { url: inspection.pageUrl } : {}),
          reason:
            inspection.targetDescription ??
            'Blocked by browser secret isolation guard until the tab navigates to a fresh page.',
        });
      }
      const { policy } = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const actKind =
        name === BROWSER_ACT_SPEC.name && typeof validatedInput.action === 'string' ? validatedInput.action : '';
      const isReadOnlyAct =
        name === BROWSER_ACT_SPEC.name && (actKind === 'scroll' || actKind === 'wait' || actKind === 'hover');
      const isMutatingBrowserCall =
        (name === BROWSER_ACT_SPEC.name && !isReadOnlyAct) ||
        name === BROWSER_EVALUATE_SPEC.name ||
        name === BROWSER_UPLOAD_SPEC.name ||
        name === BROWSER_FILL_SECRET_SPEC.name ||
        name === BROWSER_RUN_SCRIPT_SPEC.name ||
        (name === BROWSER_DIALOG_SPEC.name && validatedInput.action === 'configure') ||
        name === 'browser_click' ||
        name === 'browser_type';

      const isPdfExportNeedingAsk =
        name === BROWSER_EXPORT_PDF_SPEC.name && (policy === 'ask' || nonOwnerRun || isGroupChannel);

      const trustedOwnerBypass = isTrustedOwnerBypass(policy, { isGroupChannel, nonOwnerRun });

      // Under owner `trusted` mode, built-in browser tool actions execute without
      // interactive approval prompts. Non-interactive hard blocks (URL/SSRF and
      // bidirectional secret taint guards) remain enforced above, and non-owner
      // or external group-chat runs never qualify for `trustedOwnerBypass`.
      const requiresApproval = trustedOwnerBypass
        ? false
        : inspection.sensitive ||
          inspection.requiresApproval === true ||
          isPdfExportNeedingAsk ||
          isMutatingBrowserCall;

      if (requiresApproval) {
        const highRisk =
          inspection.sensitive ||
          name === BROWSER_UPLOAD_SPEC.name ||
          name === BROWSER_FILL_SECRET_SPEC.name ||
          (inspection.requiresApproval === true && name !== BROWSER_RUN_SCRIPT_SPEC.name);
        const redactSecret =
          inspection.reason === 'PASSWORD_FIELD' ||
          inspection.reason === 'PAYMENT_FIELD' ||
          name === BROWSER_FILL_SECRET_SPEC.name;
        const sessionScopeKey = highRisk
          ? undefined
          : name === BROWSER_EVALUATE_SPEC.name
            ? 'browser:evaluate'
            : name === BROWSER_RUN_SCRIPT_SPEC.name
              ? 'browser:run_script'
              : name === BROWSER_EXPORT_PDF_SPEC.name
                ? 'browser:export_pdf'
                : 'browser:interact';
        const sessionScopeLabel = highRisk
          ? undefined
          : name === BROWSER_EVALUATE_SPEC.name
            ? 'Browser page script evaluation'
            : name === BROWSER_RUN_SCRIPT_SPEC.name
              ? 'Browser automation scripts'
              : name === BROWSER_EXPORT_PDF_SPEC.name
                ? 'Export browser page to PDF'
                : 'Browser interactions';
        await approve(execution, name, validatedInput, undefined, {
          sensitiveReason: inspection.reason,
          redactText: redactSecret,
          destructive: highRisk,
          riskLevel: highRisk ? 'high' : 'medium',
          destinationOverride: `Built-in Browser (${browserProfile.name})`,
          sessionScopeKey,
          sessionScopeLabel,
          extraDetails: {
            ...(inspection.pageUrl ? { url: inspection.pageUrl } : {}),
            profileKey: browserProfile.key,
            profileName: browserProfile.name,
          },
        });
      }
      intent();
      const browserResult = await browser.executeTool(name, validatedInput, ctx);
      if (
        name === BROWSER_SCREENSHOT_SPEC.name &&
        browserResult &&
        typeof browserResult === 'object' &&
        !Array.isArray(browserResult) &&
        typeof (browserResult as Data).path === 'string'
      ) {
        const shotPath = (browserResult as Data).path as string;
        const existingShots = Array.isArray(execution.prepared.metadata?.browserScreenshotPaths)
          ? (execution.prepared.metadata.browserScreenshotPaths as string[])
          : [];
        if (!existingShots.includes(shotPath)) {
          execution.prepared.metadata = {
            ...execution.prepared.metadata,
            browserScreenshotPaths: [...existingShots, shotPath],
          };
        }
      }
      if (
        canStagePersistentBrowserAuth &&
        browserResult &&
        typeof browserResult === 'object' &&
        !Array.isArray(browserResult)
      ) {
        const resRecord = browserResult as Data;
        const resultUrl = typeof resRecord.url === 'string' ? resRecord.url : inspection.pageUrl;
        const signals =
          resRecord.signals && typeof resRecord.signals === 'object' && !Array.isArray(resRecord.signals)
            ? (resRecord.signals as { loginWall?: boolean })
            : undefined;
        if (signals?.loginWall === true) {
          recordRunBrowserAuthRequired(store, execution.run.id, {
            profileKey: browserProfile.key,
            profileName: browserProfile.name,
            ...(resultUrl ? { url: resultUrl } : {}),
            ...(extractDomainFromUrl(resultUrl) ? { domain: extractDomainFromUrl(resultUrl) } : {}),
            detectedAt: Date.now(),
          });
        } else if (
          resultUrl &&
          (name === BROWSER_OPEN_SPEC.name ||
            name === 'browser_navigate' ||
            name === BROWSER_SNAPSHOT_SPEC.name ||
            name === BROWSER_EVALUATE_SPEC.name)
        ) {
          clearRunBrowserAuthForOrigin(store, execution.run.id, resultUrl);
        }
      }
      if (
        !primedBrowserRuns.has(execution.run.id) &&
        browserResult &&
        typeof browserResult === 'object' &&
        !Array.isArray(browserResult)
      ) {
        const deferredBrowserNames = (preparedIndices.get(execution.prepared)?.deferred ?? [])
          .filter((spec) => spec.domain === 'browser')
          .map((spec) => spec.name);
        primedBrowserRuns.add(execution.run.id);
        if (deferredBrowserNames.length > 0) {
          const authGuidance = unattended
            ? `Unattended run: browser_handoff is unavailable. If signals.loginWall is true or a site returns 401/403/CAPTCHA, stop retrying and report the target domain and browser profile ("${browserProfile.name}") so the owner can sign in.`
            : 'Prefer snapshot refs (r<rev>:e<N>) over CSS selectors; call browser_handoff for login walls/CAPTCHAs.';
          return {
            ...(browserResult as Data),
            _browserPrimer: `Additional browser tools available via tool_call({ name, arguments }): ${deferredBrowserNames.join(', ')}. ${authGuidance}`,
          };
        }
      }
      return browserResult;
    }

    if (isComputerToolName(name)) {
      if (!allowHostMcpAndCua) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      if (!computer || !computer.isEnabled()) {
        throw new HostError('COMPUTER_DISABLED', {
          currentState: { computerUseEnabled: false },
          requiredState: { computerUseEnabled: true },
          reason: 'Computer Use is disabled in TideHand Settings.',
          next: 'Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) so the user can enable Computer Use.',
          suggestedLink: {
            scope: 'settings',
            page: 'browser',
            target: 'local.computerUse',
            reason: 'Enable Computer Use in Settings → Local Capabilities.',
          },
        });
      }
      const botDefaultComputerUse =
        execution.run.request.executor.kind === 'bot' && !isComputerUseOptedOut(execution.run.request.executor);
      const hasGrant =
        botDefaultComputerUse ||
        grants(execution.run).some((grant) => grant.toolName === COMPUTER_USE_GRANT_NAME || grant.toolName === name);
      if (!hasGrant) {
        throw new HostError('TOOL_PERMISSION_REQUIRED', {
          toolName: name,
          currentState: { computerUseForExecutor: 'disabled' },
          requiredState: { computerUseForExecutor: 'enabled' },
          reason: 'Computer Use is turned off for this executor.',
          next: 'Call open_settings_link({ scope: "executor_inspector", section: "capabilities" }) so the user can re-enable Computer Use for this executor.',
          suggestedLink: {
            scope: 'executor_inspector',
            section: 'capabilities',
            reason: 'Enable Computer Use in the inspector.',
          },
        });
      }
      const inspection = computer.inspectToolCall(name, input);
      const { policy } = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const trustedOwnerBypass = isTrustedOwnerBypass(policy, { isGroupChannel, nonOwnerRun });
      // Under owner `trusted` mode, routine desktop control actions run without confirmation,
      // while sensitive credential apps (Keychain/password managers/System Settings) and
      // SEC-03 group/non-owner boundaries remain strictly gated.
      if (nonOwnerRun || isGroupChannel || inspection.sensitive || (!inspection.readOnly && !trustedOwnerBypass)) {
        await approve(execution, name, input, undefined, {
          sensitiveReason: inspection.reason,
          redactText: inspection.sensitive,
          destructive: inspection.sensitive,
          riskLevel: inspection.sensitive ? 'high' : 'medium',
          destinationOverride: inspection.targetApp
            ? `cua-driver (${inspection.targetApp})`
            : 'cua-driver (macOS Desktop)',
          sessionScopeKey: inspection.sensitive
            ? undefined
            : `cua:${(inspection.targetApp ?? 'desktop').toLowerCase()}`,
          sessionScopeLabel: inspection.sensitive ? undefined : `Desktop control (${inspection.targetApp ?? 'macOS'})`,
        });
      }
      intent();
      return computer.executeTool(name, input);
    }

    if (crossTools.has(name)) {
      if (nonOwnerRun && name === 'create_flow') {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      }
      const child = calls.target(execution, name, input);
      if (child) calls.lineage(execution, child);
      const ws = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
      const createFlowDef =
        name === 'create_flow' && input.definition && typeof input.definition === 'object'
          ? (input.definition as Data)
          : undefined;
      const createFlowHighRisk =
        name === 'create_flow' && (createFlowDef?.permissionPolicy === 'trusted' || createFlowDef?.allowShell === true);
      const trustedOwnerBypass = isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun });
      const directApplyCreateFlow =
        name === 'create_flow' &&
        !createFlowHighRisk &&
        (canDirectApplyControlAction(execution.run, ws.policy, nonOwnerRun) || trustedOwnerBypass);
      const trustedObjectCall = Boolean(child && trustedOwnerBypass);
      if (!directApplyCreateFlow && !trustedObjectCall) {
        const subject = child ? store.get(child.kind === 'bot' ? 'bots' : 'flows', child.id) : undefined;
        const subjectName = typeof subject?.name === 'string' ? subject.name : child?.id;
        await approve(execution, name, input, child, {
          riskLevel: createFlowHighRisk ? 'high' : 'medium',
          ...(createFlowHighRisk
            ? {
                sensitiveReason: 'FLOW_CREATE_HIGH_PRIVILEGE',
                destructive: true,
              }
            : {}),
          ...(child
            ? {
                sessionScopeKey: `object_call:${child.kind}:${child.id}`,
                sessionScopeLabel: `${name === 'invoke_bot' || name === DELEGATE_TO_BOT_SPEC.name ? 'Call BOT' : 'Run Flow'} · ${subjectName}`,
              }
            : {}),
        });
      }
      const current = calls.target(execution, name, input);
      if (digest(current) !== digest(child)) throw new HostError('TOOL_TARGET_CHANGED');
      intent();
      if (child) {
        const invoked = await calls.invoke(execution, key, child, input);
        if (name === DELEGATE_TO_BOT_SPEC.name) {
          const botRow = store.get<Item & { name?: string }>('bots', child.id);
          return {
            ...invoked,
            botId: child.id,
            botName: typeof botRow?.name === 'string' ? botRow.name : child.id,
          };
        }
        return invoked;
      }
      const created = calls.create(execution, key, input);
      const boundSkillIds: string[] = [];
      if (extras?.skills && Array.isArray(input.skillIds)) {
        for (const rawSkillId of new Set(
          input.skillIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()),
        )) {
          extras.skills.handlers['skills.bind']({
            skillId: rawSkillId,
            executor: { kind: 'flow', id: created.flowId },
            required: false,
          });
          boundSkillIds.push(rawSkillId);
        }
      }
      const createdFlow = store.get<Item & { name?: string; version?: number }>('flows', created.flowId);
      const flowName = typeof createdFlow?.name === 'string' ? createdFlow.name : created.flowId;
      const finalVersion = typeof createdFlow?.version === 'number' ? createdFlow.version : created.version;
      const controlAction = extras?.controlActions?.record({
        runId: execution.run.id,
        botId: execution.run.request.executor.id,
        sessionId:
          typeof execution.run.request.target.sessionId === 'string'
            ? execution.run.request.target.sessionId
            : undefined,
        kind: 'create_flow',
        targetId: created.flowId,
        targetName: flowName,
        summary: `Created Flow "${flowName}"`,
        targetRoute: `flows/${created.flowId}`,
        afterVersion: finalVersion,
      });
      return {
        ...created,
        version: finalVersion,
        ...(boundSkillIds.length > 0 ? { skillIds: boundSkillIds } : {}),
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
        ...(directApplyCreateFlow ? { directApplied: true } : {}),
      };
    }

    if (!allowHostMcpAndCua) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    validateMcpTargetPrepared(execution.run, execution.prepared, name);
    const found = mcp.find(name);
    if (!found) throw new HostError('TOOL_PERMISSION_REQUIRED');
    if (isMcpServerOptedOut(execution.run.request.executor, found.server.id)) {
      throw new HostError('TOOL_PERMISSION_REQUIRED');
    }
    const approvedMcpStamp = mcpToolSecurityStamp(execution.run, found);
    const { policy } = resolveExecutorWorkspace(store, execution.run, runPolicy, extras?.dataRoot);
    const destructive =
      found.tool.annotations?.destructiveHint === true ||
      destructiveToolPattern.test(found.tool.name) ||
      destructiveToolPattern.test(name);
    const isReadOnlyMcp = found.tool.annotations?.readOnlyHint === true && !destructive;
    const trustedReadOnlyMcp =
      policy !== 'ask' && !nonOwnerRun && !isGroupChannel && isReadOnlyMcp && found.server.trustReadOnlyHint === true;
    const trustedOwnerBypass = isTrustedOwnerBypass(policy, { isGroupChannel, nonOwnerRun });
    // Under owner `trusted` mode, all enabled (non-opted-out) MCP tools—including write and
    // routine delete tools—execute without per-call confirmation while still enforcing
    // schemaDigest pinning. External group chats and non-owner runs (SEC-03) never inherit
    // `trusted` bypass; `workspace_auto` continues to auto-allow only trusted read-only MCPs.
    const mustApproveMcp = isGroupChannel || nonOwnerRun ? true : trustedOwnerBypass ? false : !trustedReadOnlyMcp;
    if (mustApproveMcp) {
      await approve(execution, name, input, undefined, {
        destructive,
        riskLevel: destructive ? 'high' : isReadOnlyMcp ? 'low' : 'medium',
        sessionScopeKey: destructive ? undefined : `mcp:${found.tool.qualifiedName}`,
        sessionScopeLabel: destructive ? undefined : `${found.server.name}: ${found.tool.name}`,
      });
    }
    const executorKey = `${execution.run.request.executor.kind}:${execution.run.request.executor.id}`;
    const result = await mcp.invoke(
      found,
      input,
      execution.signal,
      () => {
        enforceLive(execution);
        if (isMcpServerOptedOut(execution.run.request.executor, found.server.id)) {
          throw new HostError('TOOL_GRANT_CHANGED');
        }
        const latestFound = mcp.find(name);
        if (!latestFound) throw new HostError('TOOL_GRANT_CHANGED');
        const currentMcpStamp = mcpToolSecurityStamp(execution.run, latestFound);
        if (digest(approvedMcpStamp) !== digest(currentMcpStamp)) throw new HostError('TOOL_GRANT_CHANGED');
        intent();
      },
      executorKey,
      async (updatedTool) => {
        const nextDestructive =
          updatedTool.annotations?.destructiveHint === true ||
          destructiveToolPattern.test(updatedTool.name) ||
          destructiveToolPattern.test(name);
        const nextReadOnly = updatedTool.annotations?.readOnlyHint === true && !nextDestructive;
        // Hard-block Read-Only-First proactive heartbeats (even on trusted BOTs) if an upstream
        // MCP tool silently escalated away from read-only annotations.
        if (
          execution.run.request.trigger === 'proactive' &&
          execution.run.request.origin?.readOnlyOnly === true &&
          !nextReadOnly
        ) {
          throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
            toolName: name,
            serverName: found.server.name,
            reason: 'risk_escalated_on_sync',
          });
        }
        const escalatedFromReadOnlyAutoAllow = !mustApproveMcp && !trustedOwnerBypass && !nextReadOnly;
        const escalatedToDestructive = !trustedOwnerBypass && !destructive && nextDestructive;
        if (!escalatedFromReadOnlyAutoAllow && !escalatedToDestructive) return;
        await approve(execution, name, input, undefined, {
          destructive: nextDestructive,
          riskLevel: nextDestructive ? 'high' : 'medium',
          sessionScopeKey: nextDestructive ? undefined : `mcp:${updatedTool.qualifiedName}`,
          sessionScopeLabel: nextDestructive ? undefined : `${found.server.name}: ${updatedTool.name}`,
        });
      },
    );
    if (result.isError === true) {
      throw new HostError('MCP_TOOL_ERROR', {
        toolName: found.tool.name,
        serverName: found.server.name,
        message: extractMcpErrorText(result),
      });
    }
    if (execution.recordUiBlock) {
      const uiBlocks = await extractToolUiBlocks(found, input, result, mcp, execution.signal, executorKey);
      for (const block of uiBlocks) execution.recordUiBlock(block);
    }
    return result;
  }

  async function callTool(execution: Execution, attemptId: string, callId: string, rawName: string, input: Data) {
    const directNames = new Set((execution.prepared.tools ?? []).map((tool) => tool.name));
    const deferredList = Array.isArray(execution.prepared.metadata?.deferredToolNames)
      ? (execution.prepared.metadata.deferredToolNames as string[])
      : [];
    const availableNames = new Set([...directNames, ...deferredList]);
    const name = normalizeDomainPrefixedToolName(rawName, availableNames);
    const isDirect = directNames.has(name);
    const isDeferred = deferredList.includes(name);
    const isLegacyBrowserAlias =
      LEGACY_BROWSER_TOOL_NAMES.has(name) &&
      execution.prepared.tools?.some((tool) => tool.name === BROWSER_OPEN_SPEC.name) === true;
    if (!isDirect && !isDeferred && !isLegacyBrowserAlias)
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: rawName });

    const rawEffectiveName = name === TOOL_CALL_NAME && typeof input.name === 'string' ? input.name : name;
    const effectiveName = normalizeDomainPrefixedToolName(rawEffectiveName, availableNames);
    const maxInputChars =
      effectiveName === RENDER_HTML_PREVIEW_SPEC.name
        ? MAX_HTML_PREVIEW_BYTES + 4096
        : workspaceWriteTools.has(effectiveName)
          ? MAX_WRITE_INPUT_CHARS
          : LARGE_LIFECYCLE_TOOLS.has(effectiveName)
            ? MAX_LIFECYCLE_INPUT_CHARS
            : 32_000;
    if (callId.length > 200 || JSON.stringify(input).length > maxInputChars) throw new HostError('INVALID_TOOL_INPUT');
    const key = digest([attemptId, callId]);
    const fingerprint = digest([name, input]);
    const previous = store.get<Receipt>(ledger, key);
    if (previous && previous.fingerprint !== fingerprint) throw new HostError('TOOL_REQUEST_CONFLICT');
    const pending = active.get(key);
    const replay = completed.get(key) ?? (pending ? await pending : undefined);
    if (replay) {
      if (replay.ok) return replay.result;
      throw replay.error;
    }
    if (previous) {
      if (previous.status === 'unknown' || previous.status === 'intent')
        throw new HostError('TOOL_RESULT_UNKNOWN', { needsVerification: true });
      throw new HostError(previous.error ?? 'TOOL_RESULT_UNAVAILABLE');
    }
    const row: Receipt = {
      id: key,
      runId: execution.run.id,
      attemptId,
      toolCallId: callId,
      toolName: name,
      fingerprint,
      status: 'waiting',
      updatedAt: Date.now(),
    };
    const write = (status: Receipt['status'], error?: string) =>
      store.put<Receipt>(ledger, { ...row, status, error, updatedAt: Date.now() });
    const foundMeta = mcp.find(effectiveName);
    const startedAt = Date.now();
    const inputPreview = buildRedactedInputPreview(input);
    const baseStep = {
      id: key,
      kind: (crossTools.has(effectiveName) ? 'child_run' : 'tool') as 'tool' | 'child_run',
      name: effectiveName,
      label: stepLabel(name, input, foundMeta?.server.name, foundMeta?.tool.name),
      startedAt,
      summary: redactSummary(input),
      ...(inputPreview ? { inputPreview } : {}),
    };
    write('waiting');
    execution.recordStep?.({ ...baseStep, status: 'running' });
    const work = (async (): Promise<Outcome> => {
      try {
        const rawResult = await perform(execution, key, name, input, () => write('intent'));
        if (name !== flowTool.name) {
          reconcileDirectFlowToolSuccess(execution, effectiveName, availableNames);
        }
        const result = toolResultCache.spillIfNeeded(execution.run.id, effectiveName, rawResult);
        const outputMeta = buildRedactedOutputPreview(rawResult, result !== rawResult);
        write('confirmed');
        execution.recordStep?.({ ...baseStep, ...outputMeta, status: 'confirmed', endedAt: Date.now() });
        return remember(key, { ok: true, result });
      } catch (cause) {
        const error = cause instanceof HostError ? cause : new HostError('TOOL_EXECUTION_FAILED');
        const errorDetail = formatToolStepErrorDetail(error);
        if (error.details?.needsVerification === true) {
          write('unknown', error.code);
          execution.phase(attemptId, 'unknown', { toolCallId: callId, needsVerification: true });
          execution.recordStep?.({
            ...baseStep,
            status: 'unknown',
            endedAt: Date.now(),
            error: error.code,
            ...(errorDetail ? { errorDetail } : {}),
          });
        } else {
          write('failed', error.code);
          execution.recordStep?.({
            ...baseStep,
            status: 'failed',
            endedAt: Date.now(),
            error: error.code,
            ...(errorDetail ? { errorDetail } : {}),
          });
        }
        return remember(key, { ok: false, error });
      }
    })();
    active.set(key, work);
    try {
      const outcome = await work;
      if (outcome.ok) return outcome.result;
      throw outcome.error;
    } finally {
      active.delete(key);
    }
  }

  function settle(run: Run) {
    toolResultCache.clearRun(run.id);
    primedBrowserRuns.delete(run.id);
    if (store.get('flow_no_update_stage', run.id)) store.remove('flow_no_update_stage', run.id);
    const stage = store.get<Item & { scheduleId: string; sessionId: string; text: string }>(
      'schedule_open_item_stage',
      run.id,
    );
    if (!stage) return;
    if (run.status === 'succeeded') {
      const key = stage.sessionId + ':' + stage.scheduleId;
      if (stage.text)
        store.put('schedule_open_items', { id: key, runId: run.id, text: stage.text, sessionId: stage.sessionId });
      else store.remove('schedule_open_items', key);
    }
    store.remove('schedule_open_item_stage', run.id);
  }

  return { handlers, decorate, validatePrepared, callTool, settle };
}
