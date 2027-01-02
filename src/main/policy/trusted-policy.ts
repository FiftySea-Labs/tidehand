import { NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS } from '@tidehand/remote-protocol';
import type { Data, ExecutorPermissionPolicy, Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { hasNonOwnerGroupSessionUserMessage } from '../storage/indexed-queries';
import {
  isForcedStrictExecutionRun,
  isInteractiveBotMessage,
  isInteractiveDelegationCall,
  isInternalMetaExecutionRun,
  isUnattendedFailClosedRun,
  shouldFailClosedOnApproval,
} from './run-origin';

export { isInteractiveBotMessage, isInteractiveDelegationCall, isUnattendedFailClosedRun };

export interface PolicyPrincipalLike {
  readonly id?: string;
  readonly preset?: string;
}

/**
 * Returns true when a run originated from an external IM group channel (e.g. Feishu,
 * Telegram, Slack, Discord group), which must never inherit `trusted` auto-approval.
 */
export function isExternalGroupChannel(run: Run): boolean {
  return run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
}

/**
 * Returns true when a run originated from an external IM channel and the sender
 * is NOT the bound channel owner (covers BOTH non-owner DMs and non-owner group turns).
 */
export function isNonOwnerChannelOrigin(origin: Data | undefined): boolean {
  return origin?.kind === 'channel' && origin?.isOwner !== true;
}

/**
 * Returns true when a run belongs to a native multi-BOT group chat.
 */
export function isNativeGroupChatRun(run: Run): boolean {
  return (
    run.request.trigger === 'group_message' ||
    run.request.origin?.isGroupChat === true ||
    Boolean(run.request.target?.groupChatId)
  );
}

/**
 * Returns true when a run originated from a non-owner external IM direct message.
 */
export function isNonOwnerChannelDm(run: Run): boolean {
  return isNonOwnerChannelOrigin(run.request.origin) && run.request.origin?.chatType !== 'group';
}

/**
 * Unified SEC-03 non-owner determination covering both remote ACL principals
 * and all non-owner external IM channel turns (both DM and group).
 */
export function isNonOwnerRun(run: Run, principalPolicy?: PolicyPrincipalLike): boolean {
  const isNonOwnerPrincipal = Boolean(
    principalPolicy && (principalPolicy.id !== 'owner' || principalPolicy.preset !== 'owner'),
  );
  return isNonOwnerPrincipal || isNonOwnerChannelOrigin(run.request.origin);
}

/**
 * Security-relevant origin provenance fields that must always be propagated
 * from a parent run to child runs (`delegate_to_bot`, `invoke_flow`,
 * `invoke_bot`, `start_bot_task`, `start_side_task`) so child executors never
 * escape SEC-03 external group-channel or non-owner boundaries.
 */
export const PRESERVED_PARENT_ORIGIN_FIELDS = [
  'principalId',
  'deviceId',
  'deviceName',
  'platform',
  'aclVersion',
  'kind',
  'channelId',
  'bindingEpoch',
  'chatId',
  'chatType',
  'threadId',
  'senderName',
  'senderId',
  'isOwner',
  'externalChat',
  'isGroupChat',
  'groupChatId',
  'groupChatName',
  'groupSessionId',
  'unattended',
  'readOnlyOnly',
  'maxPermissionPolicyRank',
] as const;

/**
 * Extracts security and channel provenance fields from a parent run's origin
 * so cross-object delegations preserve external group and non-owner boundaries.
 */
export function extractPreservedParentOrigin(parentOrigin: Data | undefined): Data {
  const out: Data = {};
  if (!parentOrigin) return out;
  for (const field of PRESERVED_PARENT_ORIGIN_FIELDS) {
    if (parentOrigin[field] !== undefined) out[field] = parentOrigin[field];
  }
  return out;
}

/**
 * Authoritative safety floor categories that ALWAYS require explicit owner
 * confirmation even when `trusted` mode auto-approval is active.
 */
export const TRUSTED_SAFETY_FLOOR_CATEGORIES = ['privilege_escalation'] as const;

export type TrustedSafetyFloorCategory = (typeof TRUSTED_SAFETY_FLOOR_CATEGORIES)[number];

/**
 * Shared authoritative set of high-risk approval reason codes that must never
 * be auto-remembered in session/rule approvals under `ask` or `workspace_auto`.
 */
export const HIGH_RISK_SENSITIVE_REASONS: ReadonlySet<string> = new Set([
  'SENSITIVE_CREDENTIAL_PROMPT_EACH_TIME',
  'SHELL_DANGEROUS_COMMAND_REVIEW',
  'SHELL_PROJECT_CONFIG_WRITE',
  'SHELL_PROJECT_WRITE',
  'SHELL_PROJECT_DELETE',
  'SHELL_PROJECT_IMMUTABLE_WRITE',
  'SHELL_PROJECT_IMMUTABLE_DELETE',
  'SHELL_PROJECT_METADATA',
  'SHELL_NETWORK_ACCESS_REVIEW',
  'SHELL_UNSANDBOXED_REVIEW',
  'SHELL_VAULT_ENV_REVIEW',
  'VAULT_HTTP_INJECTION_REVIEW',
  'HTTP_MUTATING_REQUEST_REVIEW',
  'SENSITIVE_DESKTOP_APP',
  'FRONTMOST_APP_UNVERIFIED',
  'PASSWORD_FIELD',
  'PAYMENT_FIELD',
  'PAYMENT_ACTION',
  'BROWSER_EVAL_PASSWORD_ACCESS',
  'BROWSER_EVAL_PAYMENT_ACCESS',
  'BROWSER_EVAL_PAYMENT_PAGE',
  'DELETE_ACTION',
  'OAUTH_AUTHORIZE_PAGE',
  'LOCALHOST_ACCESS_REVIEW',
  'PRIVATE_NETWORK_REVIEW',
  'SCHEDULE_DELETE_CONFIRMATION',
  'FLOW_DELETE_CONFIRMATION',
  'FLOW_PERMISSION_WIDEN_CONFIRMATION',
  'BOT_ARCHIVE_CONFIRMATION',
  'BOT_PERMISSION_WIDEN_CONFIRMATION',
  'BOT_CROSS_OR_ROLE_EDIT_CONFIRMATION',
  'BOT_CREATE_HIGH_PRIVILEGE',
  'FLOW_CREATE_HIGH_PRIVILEGE',
  'EXTERNAL_SKILL_INSTALL_REVIEW',
  'SKILL_EXTERNAL_LOCAL_INSTALL',
  'SKILL_PACKAGE_CONTAINS_SCRIPTS',
  'EXTERNAL_FILE_WRITE_REVIEW',
  'EXTERNAL_GROUP_WORKSPACE_READ',
  'UNKNOWN_NATIVE_TOOL_REVIEW',
  'MCP_DEFINITION_DRIFT',
  'MCP_RISK_ESCALATION_DESTRUCTIVE',
]);

/**
 * Single authoritative normalization for persisted executor permission policies.
 * Legacy/unset BOTs default to `'workspace_auto'`; legacy/unset Flows fail closed to `'ask'`.
 */
export function normalizeExecutorPermissionPolicy(kind: 'bot' | 'flow', policy: unknown): ExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return kind === 'flow' ? 'ask' : 'workspace_auto';
}

/**
 * Monotonic rank for permission policies (`ask` < `workspace_auto` < `trusted`).
 */
export function permissionPolicyRank(policy: string | undefined, kind: 'bot' | 'flow' = 'bot'): number {
  const normalized = normalizeExecutorPermissionPolicy(kind, policy);
  return normalized === 'trusted' ? 2 : normalized === 'workspace_auto' ? 1 : 0;
}

/**
 * Single authoritative resolver for an executor's effective permission policy during a run,
 * applying optional parent-Flow ceiling clamps (`origin.maxPermissionPolicyRank`).
 */
export function resolveEffectiveExecutorPolicy(
  kind: 'bot' | 'flow',
  rawPolicy: unknown,
  origin?: Data,
): ExecutorPermissionPolicy {
  const base = normalizeExecutorPermissionPolicy(kind, rawPolicy);
  const rawMaxRank = origin?.maxPermissionPolicyRank;
  if (typeof rawMaxRank === 'number' && Number.isInteger(rawMaxRank) && rawMaxRank >= 0 && rawMaxRank <= 2) {
    const currentRank = base === 'trusted' ? 2 : base === 'workspace_auto' ? 1 : 0;
    if (currentRank > rawMaxRank) {
      return rawMaxRank === 0 ? 'ask' : 'workspace_auto';
    }
  }
  return base;
}

/**
 * Returns true when a sensitive action belongs to the safety floor that
 * cannot be bypassed by `trusted` mode auto-approval.
 */
export function requiresConfirmationUnderTrusted(category: TrustedSafetyFloorCategory): boolean {
  return TRUSTED_SAFETY_FLOOR_CATEGORIES.includes(category);
}

type StoredPrincipalLike = Item & {
  displayName?: string;
  preset?: string;
  groups?: {
    defaultMode?: string;
    grants?: Record<string, string>;
  };
  projects?: {
    defaultMode?: string;
    grants?: Record<string, string>;
    scopes?: Record<string, { conversationMode?: string }>;
  };
};

type StoredGroupChatLike = Item & {
  archived?: boolean;
};

type StoredGroupSessionLike = Item & {
  groupChatId?: string;
  projectId?: string;
  ownerPrincipalId?: string;
  rolloverFromSessionId?: string;
  handoffSummary?: string;
  archived?: boolean;
};

type StoredProjectLike = Item & {
  name?: string;
  archived?: boolean;
  groupChatIds?: string[];
};

export interface GroupSharingSource {
  readonly kind: 'group_grant' | 'project_shared';
  readonly principalId: string;
  readonly principalName: string;
  readonly projectId?: string;
  readonly projectName?: string;
}

export interface GroupSharingSummary {
  readonly isShared: boolean;
  readonly sources: readonly GroupSharingSource[];
}

export type GroupLaneDowngradeReason =
  | 'external_group_channel'
  | 'guest_lane'
  | 'non_owner_session'
  | 'group_or_session_inactive';

export interface GroupLanePolicyResolution {
  readonly isNativeGroupChat: boolean;
  readonly lane: 'owner' | 'guest';
  readonly principalId: string;
  readonly isSharedGroup: boolean;
  readonly sharingSources: readonly GroupSharingSource[];
  readonly hasGuestMessagesInSession: boolean;
  /** True when the run executes on the host-owner lane and may inherit member BOT permissions. */
  readonly ownerLaneInherited: boolean;
  readonly downgradeReason?: GroupLaneDowngradeReason;
}

const REMOTE_PRINCIPALS_SCOPE = 'remote_principals';
const VALID_GROUP_GRANT_MODES = new Set(['none', 'read_only', 'chat_isolated', 'chat_shared']);
const VALID_PROJECT_GRANT_MODES = new Set(['none', 'view_only', 'collaborate', 'manage']);

function resolveNativeGroupChatId(run: Run): string | undefined {
  const targetId =
    typeof run.request.target?.groupChatId === 'string' && run.request.target.groupChatId.trim()
      ? run.request.target.groupChatId.trim()
      : undefined;
  if (targetId) return targetId;
  const originId =
    typeof run.request.origin?.groupChatId === 'string' && run.request.origin.groupChatId.trim()
      ? run.request.origin.groupChatId.trim()
      : undefined;
  return originId;
}

function resolveNativeGroupSessionId(run: Run): string | undefined {
  const targetId =
    typeof run.request.target?.groupSessionId === 'string' && run.request.target.groupSessionId.trim()
      ? run.request.target.groupSessionId.trim()
      : undefined;
  if (targetId) return targetId;
  const originId =
    typeof run.request.origin?.groupSessionId === 'string' && run.request.origin.groupSessionId.trim()
      ? run.request.origin.groupSessionId.trim()
      : undefined;
  return originId;
}

function effectiveNonOwnerGroupGrantMode(principal: StoredPrincipalLike, groupChatId: string): string {
  const explicit = principal.groups?.grants?.[groupChatId];
  if (explicit && VALID_GROUP_GRANT_MODES.has(explicit)) return explicit;
  const fallback = principal.groups?.defaultMode;
  if (fallback && VALID_GROUP_GRANT_MODES.has(fallback)) return fallback;
  return 'none';
}

function effectiveNonOwnerProjectGrantMode(principal: StoredPrincipalLike, projectId: string): string {
  const explicit = principal.projects?.grants?.[projectId];
  if (explicit && VALID_PROJECT_GRANT_MODES.has(explicit)) return explicit;
  const fallback = principal.projects?.defaultMode;
  if (fallback && VALID_PROJECT_GRANT_MODES.has(fallback)) return fallback;
  return 'none';
}

/**
 * Summarizes all non-owner sharing sources (direct group grants and linked
 * shared-conversation projects) for a native multi-BOT group chat so the host
 * owner UI and diagnostics can transparently display sharing state.
 */
export function summarizeGroupSharing(
  store: Store | undefined,
  groupChatId: string,
  groupSessionId?: string,
  preloaded?: {
    projects?: readonly StoredProjectLike[];
    principals?: readonly StoredPrincipalLike[];
  },
): GroupSharingSummary {
  if (!store || !groupChatId) return { isShared: false, sources: [] };
  const session = groupSessionId
    ? store.get<StoredGroupSessionLike>(STORE_TABLES.group_sessions, groupSessionId)
    : undefined;
  const linkedProjects = new Map<string, string>();
  if (typeof session?.projectId === 'string' && session.projectId.trim()) {
    const pid = session.projectId.trim();
    const prj =
      preloaded?.projects?.find((p) => p.id === pid) ?? store.get<StoredProjectLike>(STORE_TABLES.projects, pid);
    if (prj && !prj.archived) {
      linkedProjects.set(pid, prj.name?.trim() || pid);
    }
  }
  const allProjects = preloaded?.projects ?? store.list<StoredProjectLike>(STORE_TABLES.projects);
  for (const project of allProjects) {
    if (!project.archived && Array.isArray(project.groupChatIds) && project.groupChatIds.includes(groupChatId)) {
      linkedProjects.set(project.id, project.name?.trim() || project.id);
    }
  }

  const allPrincipals = preloaded?.principals ?? store.list<StoredPrincipalLike>(REMOTE_PRINCIPALS_SCOPE);
  const sources: GroupSharingSource[] = [];
  for (const principal of allPrincipals) {
    if (principal.id === 'owner' && principal.preset === 'owner') continue;
    const principalName = principal.displayName?.trim() || principal.id;
    if (effectiveNonOwnerGroupGrantMode(principal, groupChatId) !== 'none') {
      sources.push({
        kind: 'group_grant',
        principalId: principal.id,
        principalName,
      });
    }
    for (const [projectId, projectName] of linkedProjects) {
      if (
        effectiveNonOwnerProjectGrantMode(principal, projectId) !== 'none' &&
        principal.projects?.scopes?.[projectId]?.conversationMode === 'shared'
      ) {
        sources.push({
          kind: 'project_shared',
          principalId: principal.id,
          principalName,
          projectId,
          projectName,
        });
      }
    }
  }
  return { isShared: sources.length > 0, sources };
}

/**
 * Authoritative, live-evaluated lane and permission policy resolver for native
 * multi-BOT group chats.
 *
 * Owner/Guest Lane Isolation invariants:
 * 1. External IM group channels are never eligible (`external_group_channel`).
 * 2. Non-owner runs always execute on an isolated `guest` lane with strict
 *    fail-closed non-inheritance (`guest_lane`).
 * 3. Host-owner runs in an active (non-archived) native multi-BOT group chat and
 *    active owner-owned `GroupSession` execute on the isolated `owner` lane and
 *    inherit each participating member BOT's permission policy (`ask` / `workspace_auto`
 *    / `trusted`), even when the group or a linked project is shared with other
 *    principals (guest messages are strictly framed as untrusted context on the
 *    owner lane, while guests always remain confined to isolated guest lanes).
 * 4. Archived groups/sessions, missing IDs, or sessions owned by a non-owner
 *    principal fail closed (`group_or_session_inactive`).
 */
export function resolveGroupLanePolicy(
  store: Store | undefined,
  run: Run,
  principalPolicy?: PolicyPrincipalLike,
): GroupLanePolicyResolution {
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const rawPrincipalId =
    typeof run.request.origin?.principalId === 'string' && run.request.origin.principalId.trim()
      ? run.request.origin.principalId.trim()
      : 'owner';
  const nonOwner = isNonOwnerRun(run, principalPolicy) || rawPrincipalId !== 'owner';
  const lane: 'owner' | 'guest' = nonOwner ? 'guest' : 'owner';

  if (!isNativeGroupChat) {
    return {
      isNativeGroupChat: false,
      lane,
      principalId: rawPrincipalId,
      isSharedGroup: false,
      sharingSources: [],
      hasGuestMessagesInSession: false,
      ownerLaneInherited: false,
    };
  }
  if (isExternalGroupChannel(run) || run.request.origin?.kind === 'channel') {
    return {
      isNativeGroupChat: true,
      lane: 'guest',
      principalId: rawPrincipalId,
      isSharedGroup: false,
      sharingSources: [],
      hasGuestMessagesInSession: false,
      ownerLaneInherited: false,
      downgradeReason: 'external_group_channel',
    };
  }

  const groupChatId = resolveNativeGroupChatId(run);
  const groupSessionId = resolveNativeGroupSessionId(run);
  const sharing = groupChatId
    ? summarizeGroupSharing(store, groupChatId, groupSessionId)
    : { isShared: false, sources: [] };
  const hasGuestMessagesInSession = Boolean(
    store && groupChatId && groupSessionId && hasNonOwnerGroupSessionUserMessage(store, groupChatId, groupSessionId),
  );

  if (nonOwner) {
    return {
      isNativeGroupChat: true,
      lane: 'guest',
      principalId: rawPrincipalId,
      isSharedGroup: sharing.isShared,
      sharingSources: sharing.sources,
      hasGuestMessagesInSession,
      ownerLaneInherited: false,
      downgradeReason: 'guest_lane',
    };
  }

  if (!store || !groupChatId || !groupSessionId) {
    return {
      isNativeGroupChat: true,
      lane: 'owner',
      principalId: rawPrincipalId,
      isSharedGroup: sharing.isShared,
      sharingSources: sharing.sources,
      hasGuestMessagesInSession,
      ownerLaneInherited: false,
      downgradeReason: 'group_or_session_inactive',
    };
  }

  const groupChat = store.get<StoredGroupChatLike>(STORE_TABLES.group_chats, groupChatId);
  if (!groupChat || groupChat.archived === true) {
    return {
      isNativeGroupChat: true,
      lane: 'owner',
      principalId: rawPrincipalId,
      isSharedGroup: sharing.isShared,
      sharingSources: sharing.sources,
      hasGuestMessagesInSession,
      ownerLaneInherited: false,
      downgradeReason: 'group_or_session_inactive',
    };
  }

  const session = store.get<StoredGroupSessionLike>(STORE_TABLES.group_sessions, groupSessionId);
  if (!session || session.groupChatId !== groupChatId || session.archived === true) {
    return {
      isNativeGroupChat: true,
      lane: 'owner',
      principalId: rawPrincipalId,
      isSharedGroup: sharing.isShared,
      sharingSources: sharing.sources,
      hasGuestMessagesInSession,
      ownerLaneInherited: false,
      downgradeReason: 'group_or_session_inactive',
    };
  }
  if (session.ownerPrincipalId && session.ownerPrincipalId !== 'owner') {
    return {
      isNativeGroupChat: true,
      lane: 'owner',
      principalId: rawPrincipalId,
      isSharedGroup: sharing.isShared,
      sharingSources: sharing.sources,
      hasGuestMessagesInSession,
      ownerLaneInherited: false,
      downgradeReason: 'non_owner_session',
    };
  }

  return {
    isNativeGroupChat: true,
    lane: 'owner',
    principalId: rawPrincipalId,
    isSharedGroup: sharing.isShared,
    sharingSources: sharing.sources,
    hasGuestMessagesInSession,
    ownerLaneInherited: true,
  };
}

/**
 * Single authoritative, live-evaluated predicate for whether a native multi-BOT
 * group chat run executes on the host-owner lane with member permission inheritance.
 * Delegates directly to `resolveGroupLanePolicy` so all policy, approval, stamp,
 * and execution-profile callers share one consistent source of truth.
 */
export function isPrivateOwnerNativeGroupChat(
  store: Store | undefined,
  run: Run,
  principalPolicy?: PolicyPrincipalLike,
): boolean {
  return resolveGroupLanePolicy(store, run, principalPolicy).ownerLaneInherited;
}

/**
 * Single source of truth for whether a run qualifies for `trusted` default-allow
 * auto-approval. External IM groups and non-owner runs are strictly excluded;
 * native multi-BOT groups are excluded unless executing on the verified host-owner
 * lane (`privateOwnerGroup === true`).
 */
export function isTrustedOwnerBypass(
  policy: ExecutorPermissionPolicy,
  context: {
    isGroupChannel: boolean;
    nonOwnerRun: boolean;
    isNativeGroupChat?: boolean;
    privateOwnerGroup?: boolean;
    allowNonOwnerTrusted?: boolean;
  },
): boolean {
  if (policy !== 'trusted') return false;
  if (context.isGroupChannel) return false;
  if (context.isNativeGroupChat === true && context.privateOwnerGroup !== true) return false;
  if (context.nonOwnerRun && context.allowNonOwnerTrusted !== true) return false;
  return true;
}

/**
 * Live host-side convenience resolver that computes `isTrustedOwnerBypass` using
 * authoritative live private-group checks against `store`.
 */
export function resolveTrustedOwnerBypass(params: {
  store?: Store;
  run: Run;
  policy: ExecutorPermissionPolicy;
  principalPolicy?: PolicyPrincipalLike & { readonly capabilities?: { readonly allowTrustedMode?: boolean } };
}): boolean {
  const isNativeGroupChat = isNativeGroupChatRun(params.run);
  const nonOwnerRun = isNonOwnerRun(params.run, params.principalPolicy);
  const isGroupChannel = isExternalGroupChannel(params.run);
  const privateOwnerGroup = isNativeGroupChat
    ? isPrivateOwnerNativeGroupChat(params.store, params.run, params.principalPolicy)
    : false;
  return isTrustedOwnerBypass(params.policy, {
    isGroupChannel,
    nonOwnerRun,
    isNativeGroupChat,
    privateOwnerGroup,
    allowNonOwnerTrusted: params.principalPolicy?.capabilities?.allowTrustedMode === true,
  });
}

/**
 * Returns true only for interactive Owner Full Access (`trusted`) runs —
 * Owner 1:1 BOT conversations, the isolated host-owner lane of active native
 * multi-BOT group chats, interactive writable manual Flows, and Owner IM DMs —
 * strictly excluding non-owner runs (even with `allowTrustedMode`), external IM
 * groups, group guest lanes, inactive/non-owner group sessions, Plan Mode,
 * read-only Flows, and fail-closed unattended/async runs.
 */
export function isInteractiveTrustedOwnerRun(params: {
  store?: Store;
  run: Run;
  policy: ExecutorPermissionPolicy;
  principalPolicy?: PolicyPrincipalLike & { readonly capabilities?: { readonly allowTrustedMode?: boolean } };
  metadata?: Record<string, unknown>;
  planMode?: boolean;
  allowWorkspaceWrite?: boolean;
}): boolean {
  if (params.policy !== 'trusted') return false;
  if (params.planMode === true || params.metadata?.planMode === true || params.allowWorkspaceWrite === false) {
    return false;
  }
  if (shouldFailClosedOnApproval(params.run)) return false;
  if (isInternalMetaExecutionRun(params.run) || isForcedStrictExecutionRun(params.run, params.metadata)) {
    return false;
  }
  if (isNonOwnerRun(params.run, params.principalPolicy)) return false;
  if (isExternalGroupChannel(params.run)) return false;
  const isNativeGroupChat = isNativeGroupChatRun(params.run);
  if (isNativeGroupChat && !isPrivateOwnerNativeGroupChat(params.store, params.run, params.principalPolicy)) {
    return false;
  }
  return true;
}

/**
 * Unattended block reason codes that remain gated even after upgrading the
 * blocked executor to `trusted` mode. Shared with interactive approval upgrade
 * eligibility via `@tidehand/remote-protocol` so host and clients stay aligned.
 */
export const NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS: ReadonlySet<string> = NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS;

/**
 * Host-authoritative decision for whether upgrading the blocked executor to
 * `trusted` mode would actually resolve an unattended fast-fail approval block.
 * Never returns true for safety-floor, group-channel, non-owner, or already-trusted runs.
 */
export function canResolveUnattendedBlockViaTrustedUpgrade(params: {
  currentPolicy: ExecutorPermissionPolicy;
  isSafetyFloor: boolean;
  nonBypassableOnTrustedUpgrade: boolean;
  destructive: boolean;
  isGroupChannel: boolean;
  nonOwnerRun: boolean;
  sensitiveReason?: string;
}): boolean {
  if (params.currentPolicy === 'trusted') return false;
  if (params.isSafetyFloor || params.nonBypassableOnTrustedUpgrade) return false;
  if (params.isGroupChannel || params.nonOwnerRun) return false;
  if (params.sensitiveReason && NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has(params.sensitiveReason)) {
    return false;
  }
  return true;
}
