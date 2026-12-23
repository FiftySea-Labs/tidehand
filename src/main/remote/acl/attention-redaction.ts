import {
  extractAttentionPresentation,
  type AttentionCategory,
  type AttentionPresentation,
  type AttentionRedactedCategory,
  type LocalizedText,
} from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryAttentionRecords } from '../../storage/indexed-queries';
import { evaluateAttentionAccess, type AttentionAccessResolution } from './attention-policy';
import { isOwnerPolicy, resolveRunPrincipalId } from './grants';
import type { PrincipalAclPolicy } from './types';

const SAFE_DELEGATION_NODE_KEYS = new Set(['runId', 'kind', 'id', 'name']);

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function redactedCategoryTitle(category: AttentionRedactedCategory): LocalizedText {
  switch (category) {
    case 'shell':
      return { key: 'attention.redacted.category.shell', fallback: 'Run terminal command' };
    case 'file':
      return { key: 'attention.redacted.category.file', fallback: 'Modify workspace files' };
    case 'mcp':
      return { key: 'attention.redacted.category.mcp', fallback: 'Call external tool' };
    case 'browser':
      return { key: 'attention.redacted.category.browser', fallback: 'Perform browser action' };
    case 'computer_use':
      return { key: 'attention.redacted.category.computerUse', fallback: 'Control desktop application' };
    case 'outbound_message':
      return { key: 'attention.redacted.category.outboundMessage', fallback: 'Send external message' };
    case 'remote_exec':
      return { key: 'attention.redacted.category.remoteExec', fallback: 'Run remote device action' };
    case 'model_handoff':
      return { key: 'attention.redacted.category.modelHandoff', fallback: 'Switch AI model provider' };
    case 'lifecycle':
      return { key: 'attention.redacted.category.lifecycle', fallback: 'Modify workspace or automation settings' };
    default:
      return { key: 'attention.redacted.category.restricted', fallback: 'Restricted local action' };
  }
}

function mapRedactedCategoryToPresentationCategory(category: AttentionRedactedCategory): AttentionCategory {
  switch (category) {
    case 'shell':
      return 'shell';
    case 'file':
      return 'file';
    case 'mcp':
      return 'mcp';
    case 'browser':
      return 'browser';
    case 'computer_use':
      return 'computer_use';
    case 'outbound_message':
      return 'outbound_message';
    case 'remote_exec':
      return 'remote_exec';
    case 'model_handoff':
      return 'model_handoff';
    case 'lifecycle':
      return 'lifecycle';
    default:
      return 'generic';
  }
}

/**
 * Classifies an approval record into a coarse, privacy-safe action category
 * containing zero commands, file paths, domains, recipients, or raw parameters.
 */
export function classifyRedactedAttentionCategory(details: Data | undefined): AttentionRedactedCategory {
  if (!details) return 'restricted_action';
  const presentation = extractAttentionPresentation(details);
  const presCategory = presentation?.category;
  if (presCategory) {
    switch (presCategory) {
      case 'shell':
        return 'shell';
      case 'file':
        return 'file';
      case 'mcp':
      case 'mcp_setup':
        return 'mcp';
      case 'browser':
      case 'browser_handoff':
        return 'browser';
      case 'computer_use':
        return 'computer_use';
      case 'outbound_message':
        return 'outbound_message';
      case 'remote_exec':
        return 'remote_exec';
      case 'model_handoff':
        return 'model_handoff';
      case 'lifecycle':
      case 'settings':
      case 'object_collab':
      case 'flow_checkpoint':
        return 'lifecycle';
      default:
        break;
    }
  }

  const rawType = (asNonEmptyString(details.type) ?? '').toLowerCase();
  const toolName = (asNonEmptyString(details.toolName) ?? asNonEmptyString(details.tool) ?? '').toLowerCase();
  const scopeKey = (
    asNonEmptyString(details.sessionScopeKey) ??
    asNonEmptyString(details.scopeKey) ??
    ''
  ).toLowerCase();

  if (
    rawType.includes('shell') ||
    toolName === 'run_shell' ||
    toolName === 'bash' ||
    toolName.startsWith('terminal_') ||
    scopeKey.startsWith('run_shell:') ||
    scopeKey.startsWith('native:shell:')
  ) {
    return 'shell';
  }
  if (
    rawType.includes('file') ||
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'delete_file' ||
    toolName === 'apply_patch' ||
    scopeKey === 'workspace:edit'
  ) {
    return 'file';
  }
  if (rawType === 'local_mcp_tool' || rawType.includes('mcp') || scopeKey.startsWith('mcp:')) {
    return 'mcp';
  }
  if (
    rawType === 'controlled_browser' ||
    rawType === 'browser_handoff' ||
    toolName.startsWith('browser_') ||
    scopeKey.startsWith('browser:')
  ) {
    return 'browser';
  }
  if (rawType === 'computer_use' || scopeKey.startsWith('cua:')) {
    return 'computer_use';
  }
  if (rawType.includes('channel') || rawType.includes('outbound') || toolName.includes('send_message')) {
    return 'outbound_message';
  }
  if (rawType.includes('ssh') || rawType.includes('android') || toolName === 'ssh_exec' || toolName === 'android_act') {
    return 'remote_exec';
  }
  if (rawType === 'model_handoff') {
    return 'model_handoff';
  }
  if (rawType === 'flow_checkpoint' || rawType === 'object_action') {
    return 'lifecycle';
  }
  return 'restricted_action';
}

function sanitizeDelegationChain(raw: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const sanitized: Array<Record<string, unknown>> = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const clean: Record<string, unknown> = {};
    for (const key of SAFE_DELEGATION_NODE_KEYS) {
      if (typeof rec[key] === 'string' && (rec[key] as string).trim().length > 0) {
        clean[key] = (rec[key] as string).trim();
      }
    }
    if (Object.keys(clean).length > 0) sanitized.push(clean);
  }
  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeExecutorRef(raw: unknown): { kind: string; id: string } | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const kind = asNonEmptyString(rec.kind);
  const id = asNonEmptyString(rec.id);
  if (!kind || !id) return undefined;
  return { kind, id };
}

/**
 * Reconstructs a delegated approval record from a strict safe allowlist so
 * non-approving principals NEVER receive host paths, shell commands, diffs,
 * URLs, MCP destinations, or raw tool arguments over RPC or realtime streams.
 */
export function redactAttentionForReadonlyViewer(
  record: Record<string, unknown>,
  access: AttentionAccessResolution,
): Record<string, unknown> {
  const rawDetails = asRecord(record.details) as Data | undefined;
  const redactedCategory = classifyRedactedAttentionCategory(rawDetails);
  const categoryTitle = redactedCategoryTitle(redactedCategory);

  const executor = sanitizeExecutorRef(rawDetails?.executor);
  const botId = asNonEmptyString(rawDetails?.botId);
  const botName = asNonEmptyString(rawDetails?.botName);
  const flowId = asNonEmptyString(rawDetails?.flowId);
  const flowName = asNonEmptyString(rawDetails?.flowName);
  const sessionId = asNonEmptyString(rawDetails?.sessionId);
  const groupChatId = asNonEmptyString(rawDetails?.groupChatId);
  const groupChatName = asNonEmptyString(rawDetails?.groupChatName);
  const rootRunId = asNonEmptyString(rawDetails?.rootRunId);
  const rootBotId = asNonEmptyString(rawDetails?.rootBotId);
  const rootSessionId = asNonEmptyString(rawDetails?.rootSessionId);
  const rootGroupChatId = asNonEmptyString(rawDetails?.rootGroupChatId);
  const rootGroupSessionId = asNonEmptyString(rawDetails?.rootGroupSessionId);
  const rootFlowId = asNonEmptyString(rawDetails?.rootFlowId);
  const delegationChain = sanitizeDelegationChain(rawDetails?.delegationChain);

  const actorLabel = botName ?? flowName ?? groupChatName;
  const waitingNotice: LocalizedText = {
    key: 'attention.ui.waitingAdminPrompt',
    fallback: 'This action requires host admin approval. Please wait or contact the admin.',
  };

  const presentation: AttentionPresentation = {
    schemaVersion: 1,
    category: mapRedactedCategoryToPresentationCategory(redactedCategory),
    icon: 'shield',
    intentTitle: categoryTitle,
    ...(actorLabel ? { actorLabel } : {}),
    risk: {
      level: 'medium',
      reasons: [],
    },
    preview: {
      kind: 'key_value',
      rows: [],
    },
    technical: {
      toolName: 'restricted_action',
      truncated: false,
    },
    capabilities: {
      requireStrongConfirm: false,
    },
    notification: {
      title: categoryTitle,
      body: waitingNotice,
      canQuickApprove: false,
    },
  };

  const safeDetails: Record<string, unknown> = {
    redacted: true,
    redactedCategory,
    ...(executor ? { executor } : {}),
    ...(botId ? { botId } : {}),
    ...(botName ? { botName } : {}),
    ...(flowId ? { flowId } : {}),
    ...(flowName ? { flowName } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(groupChatId ? { groupChatId } : {}),
    ...(groupChatName ? { groupChatName } : {}),
    ...(rootRunId ? { rootRunId } : {}),
    ...(rootBotId ? { rootBotId } : {}),
    ...(rootSessionId ? { rootSessionId } : {}),
    ...(rootGroupChatId ? { rootGroupChatId } : {}),
    ...(rootGroupSessionId ? { rootGroupSessionId } : {}),
    ...(rootFlowId ? { rootFlowId } : {}),
    ...(delegationChain ? { delegationChain } : {}),
    presentation,
  };

  const out: Record<string, unknown> = {
    id: record.id,
    version: record.version,
    runId: record.runId,
    kind: record.kind,
    status: record.status,
    createdAt: record.createdAt,
    ...(typeof record.expiresAt === 'number' ? { expiresAt: record.expiresAt } : {}),
    details: safeDetails,
    delegatedToOwner: true,
    approvalViewMode: 'readonly_waiting',
    canCancelRequest: access.canCancelRequest,
    ...(access.canCancelRequest && access.cancelTargetRunId ? { cancelTargetRunId: access.cancelTargetRunId } : {}),
    redactedCategory,
  };
  return out;
}

const SAFE_READ_ONLY_PRE_REDACT_TOOLS = new Set([
  'read_file',
  'list_files',
  'search_files',
  'grep_files',
  'web_search',
  'web_fetch',
  'read_skill',
  'read_skill_file',
  'project_search',
  'project_list_files',
  'project_read_file',
  'docs_inspect_pdf',
  'docs_read_sheet',
  'docs_read_docx',
  'docs_read_pptx',
  'docs_read_epub',
  'get_bot',
  'get_bot_task',
  'app_capabilities',
  'ask_user',
  'render_interactive_card',
]);

export interface DelegatedApprovalStepScope {
  hasDelegated: boolean;
  toolNames: ReadonlySet<string>;
  redactAllSteps: boolean;
}

const EMPTY_DELEGATED_STEP_SCOPE: DelegatedApprovalStepScope = {
  hasDelegated: false,
  toolNames: new Set(),
  redactAllSteps: false,
};

function normalizeToolName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/**
 * Collects all approval records (across ALL statuses: pending, approved, denied,
 * cancelled, revoked, expired) belonging to `run` that are delegated/redacted
 * for `policy`. Used to ensure restricted commands, paths, and tool names never
 * leak through `runs.list`, `runs.get`, `runs.events`, `runs.listAllSteps`, or
 * live `run.step` streams — either while pending or after settlement/denial.
 */
export function collectDelegatedApprovalStepScope(
  store: Store,
  policy: PrincipalAclPolicy,
  run: Run | undefined,
): DelegatedApprovalStepScope {
  if (!run || isOwnerPolicy(policy)) return EMPTY_DELEGATED_STEP_SCOPE;
  const records = queryAttentionRecords<
    Item & { runId?: string; kind?: string; status: string; createdAt: number; details?: Data }
  >(store);
  const toolNames = new Set<string>();
  let hasDelegated = false;
  let redactAllSteps = false;

  for (const att of records) {
    if (att.kind !== 'approval') continue;
    const matchesRun =
      att.runId === run.id || (typeof att.details?.rootRunId === 'string' && att.details.rootRunId === run.id);
    if (!matchesRun) continue;
    const access = evaluateAttentionAccess(store, policy, att, att.runId === run.id ? run : undefined);
    if (!access.visible || !access.delegatedToOwner) continue;
    hasDelegated = true;
    const tName = normalizeToolName(att.details?.toolName) || normalizeToolName(att.details?.tool);
    if (tName) {
      toolNames.add(tName);
    } else {
      redactAllSteps = true;
    }
  }

  return hasDelegated ? { hasDelegated, toolNames, redactAllSteps } : EMPTY_DELEGATED_STEP_SCOPE;
}

/**
 * Determines whether a live `tool_start` step MUST be pre-redacted for `policy`
 * before `attention_requests` is persisted (closing the race window between
 * `recordStep('running')` and `execution.ask('approval')`).
 */
export function shouldPreRedactToolStartForPolicy(
  policy: PrincipalAclPolicy,
  run: Run | undefined,
  step: unknown,
): boolean {
  if (isOwnerPolicy(policy)) return false;
  if (policy.capabilities.approvalAuthority === 'owner_full') return false;
  if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
  const rec = step as Record<string, unknown>;
  const name = normalizeToolName(rec.name) || normalizeToolName(rec.toolName);
  if (name && SAFE_READ_ONLY_PRE_REDACT_TOOLS.has(name)) {
    return false;
  }
  if (policy.capabilities.approvalAuthority === 'self_including_high_risk') {
    // Only pre-redact other principals' runs when the member can self-approve their own high-risk tools.
    if (run && resolveRunPrincipalId(run) === policy.id) return false;
  }
  return true;
}

/**
 * Returns true when a step record corresponds to a delegated approval on `scope`.
 */
export function matchesDelegatedApprovalStep(scope: DelegatedApprovalStepScope, step: unknown): boolean {
  if (!scope.hasDelegated || !step || typeof step !== 'object' || Array.isArray(step)) return false;
  if (scope.redactAllSteps) return true;
  const rec = step as Record<string, unknown>;
  const name = normalizeToolName(rec.name) || normalizeToolName(rec.toolName);
  if (name && scope.toolNames.has(name)) return true;
  const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
  return status === 'waiting';
}

/**
 * Redacts all sensitive fields (including `name`/`toolName`, commands, paths,
 * inputs, outputs, errors, and summaries) from a delegated approval step across
 * all step statuses (`waiting`, `running`, `failed`, `denied`, `cancelled`, `confirmed`).
 */
export function redactDelegatedApprovalStepRecord<T>(step: T): T {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
  const rec = step as Record<string, unknown>;
  const next: Record<string, unknown> = { ...rec };
  delete next.inputPreview;
  delete next.outputPreview;
  delete next.summary;
  delete next.error;
  delete next.errorDetail;
  delete next.input;
  delete next.output;
  delete next.args;
  delete next.result;
  delete next.command;
  delete next.argumentSummary;
  delete next.detail;
  if (typeof next.name === 'string') {
    next.name = 'restricted_action';
  }
  if (typeof next.toolName === 'string') {
    next.toolName = 'restricted_action';
  }
  if (typeof next.label === 'string') {
    next.label = 'Restricted action';
  }
  if (typeof next.title === 'string') {
    next.title = 'Restricted action';
  }
  return next as T;
}

/**
 * Redacts matching delegated-approval steps inside a run object's `steps` array
 * (for `runs.list`, `runs.get`, and `conversations.openBot`).
 */
export function redactDelegatedApprovalStepsOnRun<T>(store: Store, policy: PrincipalAclPolicy, runObj: T): T {
  if (!runObj || typeof runObj !== 'object' || Array.isArray(runObj) || isOwnerPolicy(policy)) return runObj;
  const rec = runObj as Record<string, unknown>;
  if (!Array.isArray(rec.steps) || rec.steps.length === 0) return runObj;
  const runId = typeof rec.id === 'string' ? rec.id : '';
  const run = runId
    ? (store.get<Run>(STORE_TABLES.runs, runId) ?? (runObj as unknown as Run))
    : (runObj as unknown as Run);
  const scope = collectDelegatedApprovalStepScope(store, policy, run);
  if (!scope.hasDelegated) return runObj;
  let changed = false;
  const nextSteps = rec.steps.map((step) => {
    if (!matchesDelegatedApprovalStep(scope, step)) return step;
    changed = true;
    return redactDelegatedApprovalStepRecord(step);
  });
  return changed ? ({ ...rec, steps: nextSteps } as T) : runObj;
}
