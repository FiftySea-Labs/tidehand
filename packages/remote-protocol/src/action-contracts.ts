/**
 * Declarative action contract registry for TideHand's host/remote RPC boundary.
 *
 * Unifies remote allowlist membership, read/write kind, capability gate,
 * single-flight coalescing eligibility, timeout policy, and compile-time
 * input/output typing in one canonical module shared by Desktop and Mobile.
 */
import {
  COALESCABLE_READ_ACTIONS,
  getRemoteActionTimeoutMs,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTIONS,
} from './allowlist';

export type ActionAccessTier = 'remote_read' | 'remote_write' | 'remote_capability' | 'local_only';
export type ActionKind = 'read' | 'write';

export type RemoteReadActionName = (typeof REMOTE_READ_ACTIONS)[number];
export type RemoteWriteActionName = (typeof REMOTE_WRITE_ACTIONS)[number];
export type RemoteCapabilityActionName = keyof typeof REMOTE_CAPABILITY_ACTIONS & string;
export type RemoteActionName = RemoteReadActionName | RemoteWriteActionName | RemoteCapabilityActionName;

export interface ActionContract<
  TName extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
> {
  readonly action: TName;
  readonly kind: ActionKind;
  readonly access: ActionAccessTier;
  readonly capability?: string;
  readonly coalescable: boolean;
  readonly timeoutMs: number;
  /** Phantom type markers for compile-time input/output inference. */
  readonly _input?: TInput;
  readonly _output?: TOutput;
}

export function defineActionContract<
  TName extends string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
>(spec: Omit<ActionContract<TName, TInput, TOutput>, '_input' | '_output'>): ActionContract<TName, TInput, TOutput> {
  return Object.freeze({ ...spec });
}

function buildRemoteActionContracts(): Readonly<Record<string, ActionContract>> {
  const contracts: Record<string, ActionContract> = {};
  for (const action of REMOTE_READ_ACTIONS) {
    contracts[action] = defineActionContract({
      action,
      kind: 'read',
      access: 'remote_read',
      coalescable: COALESCABLE_READ_ACTIONS.has(action),
      timeoutMs: getRemoteActionTimeoutMs(action),
    });
  }
  for (const action of REMOTE_WRITE_ACTIONS) {
    contracts[action] = defineActionContract({
      action,
      kind: 'write',
      access: 'remote_write',
      coalescable: false,
      timeoutMs: getRemoteActionTimeoutMs(action),
    });
  }
  for (const [action, meta] of Object.entries(REMOTE_CAPABILITY_ACTIONS)) {
    contracts[action] = defineActionContract({
      action,
      kind: meta.kind,
      access: 'remote_capability',
      capability: meta.capability,
      coalescable: meta.kind === 'read' && COALESCABLE_READ_ACTIONS.has(action),
      timeoutMs: getRemoteActionTimeoutMs(action),
    });
  }
  return Object.freeze(contracts);
}

/** Canonical contract table covering every remote-accessible host RPC action. */
export const REMOTE_ACTION_CONTRACTS: Readonly<Record<string, ActionContract>> = buildRemoteActionContracts();

/**
 * Resolves the authoritative `ActionContract` for a remote RPC action when permitted
 * under the negotiated capability set, or returns `undefined` if denied.
 */
export function resolveRemoteActionContract(
  action: string,
  enabledCapabilities?: ReadonlySet<string>,
): ActionContract | undefined {
  if (!Object.hasOwn(REMOTE_ACTION_CONTRACTS, action)) return undefined;
  const contract = REMOTE_ACTION_CONTRACTS[action];
  if (!contract) return undefined;
  if (contract.access === 'remote_capability') {
    if (!contract.capability || !enabledCapabilities?.has(contract.capability)) return undefined;
  }
  return contract;
}

export interface BotSummaryDto {
  id: string;
  version?: number;
  name?: string;
  role?: string;
  archived?: boolean;
  permissionPolicy?: string;
  [key: string]: unknown;
}

export interface ConversationSessionDto {
  id: string;
  botId?: string;
  title?: string;
  archived?: boolean;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface FlowSummaryDto {
  id: string;
  version?: number;
  name?: string;
  goal?: string;
  archived?: boolean;
  [key: string]: unknown;
}

export interface RunSummaryDto {
  id: string;
  status?: string;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface AttentionItemDto {
  id: string;
  runId?: string;
  kind?: string;
  status?: string;
  [key: string]: unknown;
}

export interface ScheduleSummaryDto {
  id: string;
  name?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface ControlActionSummaryDto {
  id: string;
  kind?: string;
  summary?: string;
  undoneAt?: number;
  [key: string]: unknown;
}

/**
 * Typed input/output contract definitions for high-frequency core host RPC actions.
 * Incremental: actions not yet listed here fall back to generic `Record<string, unknown>`
 * while listed actions receive strict compile-time inference on `bridge.invoke(...)`,
 * desktop `invoke(...)`, and mobile `RpcClient.invoke(...)`.
 */
export interface CoreHostActionSchemaMap {
  'bots.list': { input: { includeArchived?: boolean }; output: BotSummaryDto[] };
  'bots.get': { input: { id?: string; botId?: string }; output: BotSummaryDto };
  'conversations.list': {
    input: { botId: string; includeArchived?: boolean; origin?: Record<string, unknown> };
    output: ConversationSessionDto[];
  };
  'conversations.send': {
    input: {
      botId: string;
      sessionId?: string;
      requestId?: string;
      text?: string;
      attachmentIds?: string[];
      contextRefs?: unknown[];
      replyToMessageId?: string;
      modelOverride?: Record<string, unknown>;
      sessionTitle?: string;
      visibility?: 'private' | 'shared';
      origin?: Record<string, unknown>;
    };
    output: { sessionId: string; messageId: string; runId: string };
  };
  'conversations.compact': {
    input: { botId: string; sessionId: string; instructions?: string };
    output: {
      id: string;
      botId: string;
      sessionId: string;
      summary: string;
      coveredUntilSeq: number;
      beforeTokens: number;
      afterTokens: number;
      createdAt: number;
    };
  };
  'flows.list': { input: { includeArchived?: boolean }; output: FlowSummaryDto[] };
  'flows.get': { input: { id?: string; flowId?: string }; output: FlowSummaryDto };
  'flows.start': {
    input: {
      id?: string;
      flowId?: string;
      requestId: string;
      input?: Record<string, unknown>;
      fromStepId?: string;
      onlyStepId?: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { runId: string };
  };
  'runs.list': {
    input: { botId?: string; flowId?: string; sessionId?: string; status?: string; limit?: number };
    output: RunSummaryDto[];
  };
  'runs.get': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.cancel': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'attention.list': { input: Record<string, unknown>; output: AttentionItemDto[] };
  'attention.respond': {
    input: {
      attentionId: string;
      requestId: string;
      decision?: string;
      answer?: unknown;
      expectedVersion?: number;
      rememberForSession?: boolean;
      rememberRule?: boolean;
    };
    output: { id: string; version: number };
  };
  'schedules.list': {
    input: Record<string, unknown>;
    output: { rules: ScheduleSummaryDto[]; occurrences: Array<Record<string, unknown>> };
  };
  'models.list': {
    input: Record<string, unknown>;
    output: {
      connections: Array<Record<string, unknown>>;
      models: Array<Record<string, unknown>>;
      routes: Record<string, unknown>;
      [key: string]: unknown;
    };
  };
  'controlActions.list': {
    input: { botId?: string; sessionId?: string; runId?: string };
    output: ControlActionSummaryDto[];
  };
  'controlActions.undo': {
    input: { actionId?: string; id?: string };
    output: { ok: true; alreadyUndone?: boolean; action: ControlActionSummaryDto };
  };
}

export type CoreHostActionName = keyof CoreHostActionSchemaMap;
export type HostActionInput<K extends CoreHostActionName> = CoreHostActionSchemaMap[K]['input'];
export type HostActionOutput<K extends CoreHostActionName> = CoreHostActionSchemaMap[K]['output'];

export interface ActionContractCompletenessReport {
  readonly totalRemoteActions: number;
  readonly missingAclPolicies: readonly string[];
  readonly ok: boolean;
}

/**
 * Verifies that every allowlisted remote action in `REMOTE_ACTION_CONTRACTS`
 * has an explicit ACL policy entry registered on the host.
 */
export function verifyRemoteActionAclCompleteness(
  registeredAclActions: ReadonlySet<string> | readonly string[],
): ActionContractCompletenessReport {
  const aclSet = registeredAclActions instanceof Set ? registeredAclActions : new Set(registeredAclActions);
  const allRemoteActions = Object.keys(REMOTE_ACTION_CONTRACTS);
  const missingAclPolicies = allRemoteActions.filter((action) => !aclSet.has(action)).sort();
  return {
    totalRemoteActions: allRemoteActions.length,
    missingAclPolicies,
    ok: missingAclPolicies.length === 0,
  };
}
