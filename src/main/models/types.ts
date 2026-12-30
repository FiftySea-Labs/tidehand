import type { ModelProtocol } from '../../shared/provider-presets';
import type { ModelPrice, RouteQuota, RouteStrategy, RouteWindow } from '../../shared/model-routing';
import { HostError } from '../../shared/host';
import type {
  AttachmentMeta,
  Data,
  Execution,
  Item,
  ModelRetryProgress,
  NativeCompactionResult,
  PromptMessage,
  RunUsage,
  SystemSegments,
  ToolDefinition,
  UiBlock,
} from '../../shared/host';
import type { ConnectionAuthMode, ModelRuntimeKind } from '../../shared/runtime-descriptors';
import type { AnthropicCacheTtl } from './anthropic-prompt-cache';
import type { CacheCompatPort } from './cache-compat';
import type { ToolExecutionProfile } from './execution-profile';
import type { RuntimeObservationEvent } from './runtime-events';

export type Kind = ModelRuntimeKind;
export type ExecutionHarness = 'pi' | 'claude' | 'codex';
export type Check = 'unverified' | 'passed' | 'failed';
export type AuthMode = ConnectionAuthMode;
export type PoolMode = 'pooled' | 'standalone';

export type PluginCapabilities = {
  tools?: boolean;
  permissionGate?: boolean;
  sameTurnSteer?: boolean;
  efforts?: boolean;
  models?: boolean;
  streamingMode?: 'token' | 'step-committed';
};

export type Connection = Item & {
  version: number;
  name: string;
  kind: Kind;
  executionHarness?: ExecutionHarness;
  enabled: boolean;
  identityEpoch: number;
  createdAt?: number;
  executable?: string;
  executableArgs?: string[];
  baseUrl?: string;
  secretId?: string;
  profileId?: string;
  authMode?: AuthMode;
  poolMode?: PoolMode;
  acceptTasks?: boolean;
  accountLabel?: string;
  pluginEngineId?: string;
  pluginCapabilities?: PluginCapabilities;
  pendingLogin?: boolean;
  disconnected?: boolean;
  removed?: boolean;
  sortOrder?: number;
  concurrency?: number;
  allowCredits?: boolean;
  presetId?: string;
  customEnvKeys?: string[];
  configuredModels?: boolean;
  protocol?: ModelProtocol;
  accountFingerprint?: string;
  configStatus: Check;
  catalogStatus: Check;
  authStatus: Check;
  error?: string;
};
export type Model = Item & {
  connectionId: string;
  identityEpoch: number;
  modelId: string;
  modelKey: string;
  name: string;
  source: 'catalog' | 'manual';
  available: boolean;
  verified: boolean;
  configured?: boolean;
  hidden?: boolean;
  disabled?: boolean;
  overrides?: { name?: string; contextWindow?: number; maxOutput?: number; images?: boolean; defaultEffort?: string };
  tools: boolean;
  images?: boolean;
  efforts: string[];
  fastTier?: string;
  price?: ModelPrice;
  contextWindow?: number;
  maxOutput?: number;
  endpoint?: string;
  protocol?: ModelProtocol;
  supplierLabel?: string;
  opaqueRoute?: boolean;
};
export type CandidateConfig = {
  connectionId: string;
  modelId?: string;
  enabled: boolean;
  weight?: number;
  effort?: string;
};
export type Route = Item & {
  version: number;
  name: string;
  kind: 'modelRoute' | 'providerRoute';
  strategy: RouteStrategy | 'ordered' | 'auto';
  automatic?: boolean;
  accountPool?: boolean;
  removed?: boolean;
  preferImages?: boolean;
  effort?: string;
  reservePercent?: number;
  windows?: RouteWindow[];
  enabled: boolean;
  autoFallback: boolean;
  candidates: CandidateConfig[];
};
export type Credentials = {
  apiKey?: string;
  headers?: Record<string, string>;
  envVars?: Record<string, string>;
  baseUrl?: string;
};
export type Secrets = {
  isAvailable?(): Promise<boolean>;
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
};
export type ListedModel = {
  modelId: string;
  name: string;
  efforts?: string[];
  defaultEffort?: string;
  modelKey?: string;
  fastTier?: string;
  price?: ModelPrice;
  contextWindow?: number;
  maxOutput?: number;
  endpoint?: string;
  protocol?: ModelProtocol;
  tools?: boolean;
  images?: boolean;
  supplierLabel?: string;
  opaqueRoute?: boolean;
};
export type OwnedSession = Item & {
  connectionId: string;
  identityEpoch: number;
  modelId: string;
  fingerprint: string;
  decoratorStamps?: string[];
  cwd?: string;
  handle: string;
  effort?: string;
  restrictHistory?: boolean;
  historyFloor?: number;
  routing?: { id: string; version: number; effectiveId: string; effectiveVersion: number; modelKey?: string };
};
export interface NativeMidTurnCompaction {
  readonly summary: string;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly reason?: string;
}

export type RuntimeOutput = {
  text?: string;
  handle?: string;
  usage?: Data;
  usageMeta?: Data;
  accountFingerprint?: string;
  nativeCompactions?: NativeMidTurnCompaction[];
};
export type RuntimeInput = {
  connection: Connection;
  modelId: string;
  contextWindow?: number;
  maxOutput?: number;
  endpoint?: string;
  protocol?: ModelProtocol;
  effort?: string;
  fastTier?: string;
  allowWebSearch?: boolean;
  executionProfile?: ToolExecutionProfile;
  dataRoot?: string;
  onQuota?(quota: RouteQuota): void;
  credentials: Credentials;
  /** Internal loopback compatibility bridge injected exclusively by the main-process harness router. */
  loopbackBridge?: { baseUrl: string; token: string };
  refreshCredentials?(): Promise<Credentials | undefined>;
  probe?: boolean;
  strictPermissionGate?: boolean;
  messages: PromptMessage[];
  systemSegments?: SystemSegments;
  tools: ToolDefinition[];
  sessionMode: Execution['prepared']['sessionMode'];
  promptCacheKey?: string;
  promptCacheTtl?: AnthropicCacheTtl;
  cacheCompat?: CacheCompatPort;
  /** Target context token threshold at which Pi native mid-turn auto-compaction triggers. */
  autoCompactTargetTokens?: number;
  handle?: string;
  signal: AbortSignal;
  sent(): void;
  accepted(evidence?: Data): void;
  delta(text: string): void;
  reasoningDelta?(text: string): void;
  reportUsage?(usage: RunUsage, meta?: { mode?: 'step' | 'cumulative'; receiptId?: string }): void;
  onRetryProgress?(progress: ModelRetryProgress): void;
  onActivity?(eventType: string): void;
  /** Unified, read-only observation channel for native tools, compaction, activity, and output limits. */
  onEvent?(event: RuntimeObservationEvent): void;
  archiveInterimText?(explicitText?: string): void;
  resetStreamText?(): void;
  recordUiBlock?(block: UiBlock): void;
  stageGeneratedImage?(params: { name: string; mimeType?: string; bytes: Buffer }): AttachmentMeta;
  spillToolOutput?(toolName: string, rawText: string): { resultId: string } | undefined;
  /** Optional effect classifier used by Pi step-relay to mark confirmed external mutations accurately. */
  isMutatingTool?(name: string, input: Data): boolean;
  /** Optional callback reporting whether the host is currently paused awaiting user approval or input. */
  isWaitingOnInteraction?(): boolean;
  onSteerReady?(handler: ((message: PromptMessage) => Promise<boolean>) | undefined): void;
  callTool(callId: string, name: string, input: Data, options?: { signal?: AbortSignal }): Promise<unknown>;
  ask(details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  askApproval?(details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
};
export type RuntimeCompactionInput = {
  connection: Connection;
  modelId: string;
  handle: string;
  cwd?: string;
  endpoint?: string;
  protocol?: ModelProtocol;
  contextWindow?: number;
  maxOutput?: number;
  credentials: Credentials;
  refreshCredentials?(): Promise<Credentials | undefined>;
  loopbackBridge?: { baseUrl: string; token: string };
  instructions?: string;
  signal: AbortSignal;
};
export interface Runtime {
  tools: boolean;
  steerMode?: 'native' | 'reported' | 'queue-only';
  compactSession?(input: RuntimeCompactionInput): Promise<NativeCompactionResult>;
  catalog?(connection: Connection, credentials: Credentials): Promise<ListedModel[]>;
  inspectAccount?(
    connection: Connection,
    credentials?: Credentials,
  ): Promise<{ fingerprint: string; label?: string; models: ListedModel[] }>;
  hasLocalAccount?(): Promise<boolean>;
  inspectLocal?(): Promise<{ available: boolean; executable?: string; label?: string; detail?: string }>;
  forgetProfile?(connection: Connection): Promise<void>;
  /** Evicts live pooled subprocesses for a connection without wiping persisted credentials. */
  evictConnection?(connectionId: string): void;
  quota?(connection: Connection): Promise<RouteQuota>;
  cancelLogin?(connection: Connection): void;
  loginError?(connection: Connection): string | undefined;
  loginStatus?(connection: Connection):
    | {
        phase: 'starting' | 'waiting_browser' | 'waiting_code' | 'verifying' | 'completed' | 'failed' | 'cancelled';
        authUrl?: string;
        errorCode?: string;
        errorDetail?: string;
        validationUrl?: string;
      }
    | undefined;
  submitLoginCode?(connection: Connection, code: string): void;
  login?(connection: Connection, options?: { mode?: 'browser' | 'code' }): Promise<Data>;
  run(input: RuntimeInput): Promise<RuntimeOutput>;
  close?(): void;
}
export class RunError extends HostError {
  constructor(
    code: string,
    readonly outcome: 'unexecuted' | 'cancelled' | 'failed',
    readonly retryable = false,
    details?: Data,
  ) {
    super(code, details);
  }
}

export function record(value: unknown): Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Data) : {};
}
export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}
export function asText(value: unknown, max: number): string {
  const result = str(value)?.trim();
  if (!result || result.length > max || /[\u0000-\u001f\u007f]/u.test(result))
    throw new HostError('INVALID_MODEL_INPUT');
  return result;
}
export function failureCode(error: unknown, fallback = 'MODEL_RUNTIME_FAILED'): string {
  return error instanceof HostError ? error.code : fallback;
}

const REFUSED_SESSION_RE =
  /\bsession_turn_limit_exceeded\b|\b(?:invalid|unknown|expired|missing)[ _-]?(?:session|thread)(?:[ _-]?id)?\b|\b(?:session|thread|conversation)[ _-]?(?:not[ _-]?found|expired|invalid|closed|missing)\b|\b(?:unreadable|corrupt(?:ed)?)\s+(?:session|history|thread)\b|(?:`tool_use`|\btool_use\b)\s+ids?\s+(?:were|was)\s+found\s+without\s+(?:`tool_result`|\btool_result\b)|unsupported\s+content\s+type\s+['"]?mcp_tool_(?:use|result)['"]?/iu;

const CLAUDE_COMPACTION_THRASHING_RE =
  /^Autocompact is thrashing\b|\bautocompact\s+is\s+thrashing\b|\bcompaction\s+is\s+thrashing\b/iu;

const CONTEXT_OVERFLOW_RE =
  /\b(?:context_length_exceeded|context_too_long|contextWindowExceeded|maximum\s+context\s+length|maximum\s+number\s+of\s+tokens|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|too\s+many\s+tokens|exceed(?:s|ed)?\s+(?:the\s+)?(?:available\s+|maximum\s+|model'?s\s+)?(?:context|token)\s*(?:length|limit|window|size)|context\s+size\s+(?:exceeded|has\s+been\s+exceeded|limit|overflow)|too\s+(?:long|large|big)\s+for\s+(?:the\s+)?context\s+size|input\s+length(?:\s+and\s+`?max_tokens`?)?\s+exceed|ran\s+out\s+of\s+room\s+in\s+(?:the\s+)?model'?s\s+context\s+window)/iu;

const CONTENT_FILTERED_RE =
  /\b(?:output|input)\s+new_sensitive\b|\bnew_sensitive\s*\(\s*102[67]\s*\)|\bcontent_filter(?:ed)?\b|\bcontent_policy_violation\b|\bcontent_moderation\b|\bsafety_filter\b|\bPROHIBITED_CONTENT\b|output\s+blocked\s+by\s+content\s+filtering\s+policy|blocked\s+by\s+(?:the\s+)?(?:provider'?s\s+)?(?:content|safety)\s+(?:filter|policy|moderation)|flagged\s+by\s+(?:our\s+)?(?:content|safety)\s+(?:filter|moderation)|flagged\s+for\s+(?:possible\s+)?cybersecurity(?:\s+risk)?|\bcybersecurity\s+risk(?:\s+policy)?\b/iu;

const QUOTA_EXHAUSTED_RE =
  /\b(?:insufficient[ _-]?(?:account\s+)?(?:quota|credits?|balance|funds)|out\s+of\s+(?:credits?|quota)|exceeded\s+(?:your\s+)?(?:current\s+)?quota|quota\s+(?:exceeded|exhausted|reached|depleted)|usage\s+limit\s+reached|used\s+up\s+(?!to\b)(?:all\s+(?:of\s+)?)?(?:your|the|my|our)?\s*(?:free\s+|monthly\s+|daily\s+|weekly\s+|api\s+|plan\s+|account\s+)?(?:quota|credits?|balance|allowance|usage\s+limit))\b|\u4f59\u989d\u4e0d\u8db3|\u989d\u5ea6\u5df2\u7528\u5b8c|\u914d\u989d\u5df2\u7528\u5b8c/iu;

const PROTOCOL_TIMEOUT_RE =
  /\b(?:timed?[\s-]+out|etimedout|esockettimedout|deadline[\s_-]+exceeded|und_err_(?:connect|headers|body)_timeout|(?:request|connect(?:ion)?|headers?|body|read|write|socket|gateway|proxy|discovery|network|upstream|rpc|idle)[\s_-]+timeout|timeout\s+(?:exceeded|expired|after|of\s+\d+[a-z]*|waiting))\b/iu;

/**
 * Identifies Claude Code CLI repeated auto-compaction stops (`Autocompact is thrashing`)
 * that should be classified as `context_too_long` and trigger native CLI session reset.
 */
export function isClaudeCompactionThrashingMessage(raw?: string): boolean {
  return typeof raw === 'string' && raw.length > 0 && CLAUDE_COMPACTION_THRASHING_RE.test(raw);
}

/**
 * Identifies upstream provider errors indicating that a persisted native session handle
 * can no longer accept turns and should be rotated to a fresh session with history replay.
 */
export function isRefusedSessionMessage(raw?: string): boolean {
  return typeof raw === 'string' && raw.length > 0 && REFUSED_SESSION_RE.test(raw);
}

/**
 * Identifies upstream provider error messages indicating that the request exceeded the
 * model's context window and should trigger bounded emergency compaction / handoff recovery.
 */
export function isContextOverflowErrorMessage(raw?: string): boolean {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    (CLAUDE_COMPACTION_THRASHING_RE.test(raw) ||
      CONTEXT_OVERFLOW_RE.test(raw) ||
      /\u4e0a\u4e0b\u6587(?:\u957f\u5ea6)?\u8d85\u51fa|\u8d85\u51fa(?:\u6700\u5927)?\u4e0a\u4e0b\u6587/u.test(raw))
  );
}

/**
 * Identifies upstream provider content-safety / moderation rejections (for example MiniMax
 * `output new_sensitive (1027)`, OpenAI/Azure `content_filter` / `content_policy_violation`,
 * Anthropic content filtering policy blocks, or Gemini `PROHIBITED_CONTENT`).
 */
export function isContentFilteredErrorMessage(raw?: string): boolean {
  return typeof raw === 'string' && raw.length > 0 && CONTENT_FILTERED_RE.test(raw);
}

/**
 * Identifies upstream provider quota, credit, or balance exhaustion messages
 * (including Chinese provider responses such as `余额不足或无可用资源包` and
 * `额度已用完`, and English `used up your quota` while excluding progress prose
 * like `used up to 80%`).
 */
export function isQuotaExhaustedErrorMessage(raw?: string): boolean {
  return typeof raw === 'string' && raw.length > 0 && QUOTA_EXHAUSTED_RE.test(raw);
}

/**
 * Identifies upstream/child-process RPC timeout messages (for example Codex
 * `account/read` returning `-32603 workspace routing discovery timed out`)
 * that should surface as `MODEL_PROTOCOL_TIMEOUT` rather than a generic protocol error.
 */
export function isProtocolTimeoutErrorMessage(raw?: string): boolean {
  return typeof raw === 'string' && raw.length > 0 && PROTOCOL_TIMEOUT_RE.test(raw);
}

const INVALID_MODEL_ID_CHARS_RE = /[^\S ]|[\r\n\t\u0000-\u001f\u007f]/u;

export function validModelId(value: unknown): string {
  if (typeof value !== 'string') throw new HostError('INVALID_MODEL_INPUT');
  const trimmed = value.trim();
  if (!trimmed || value.length > 256) throw new HostError('INVALID_MODEL_INPUT');
  if (value !== trimmed || INVALID_MODEL_ID_CHARS_RE.test(value)) {
    throw new HostError('INVALID_MODEL_ID');
  }
  return value;
}

export function checkVersion(existing: { version: number } | undefined, version: unknown): void {
  if (existing && existing.version !== version) throw new HostError('MODEL_VERSION_CONFLICT');
}

declare module '../../shared/host' {
  interface Execution {
    resetStreamText?(): void;
  }
}
