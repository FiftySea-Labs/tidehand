import type { CoreHostActionName, HostActionInput, HostActionOutput, SteerMode } from '@tidehand/remote-protocol';
import type {
  AttachmentMeta,
  AttachmentOrigin,
  AttemptPhase,
  Data,
  Item,
  ModelRetryProgress,
  ModelSelection,
  ObjectRef,
  PreparedRun,
  PromptMessage,
  RunUsage,
  ToolPreparingProgress,
  UiBlock,
} from './host-primitives';
import type { Run, RunStep } from './host-run';
import type { KnownStoreTable, StoreTableRecordMap } from './store-tables';

export * from './host-primitives';
export * from './host-run';

export interface Store {
  get<K extends KnownStoreTable>(table: K, id: string): StoreTableRecordMap[K] | undefined;
  get<T extends Item = Item>(table: string, id: string): T | undefined;
  list<K extends KnownStoreTable>(table: K): StoreTableRecordMap[K][];
  list<T extends Item = Item>(table: string): T[];
  search?<T extends Item = Item>(table: string, ownerId: string, query: string): T[];
  searchMessageHistory?(query: string): Iterable<{ scope: string; id: string; body: Item }>;
  searchGlobal?(query: string, limit?: number): Array<{ scope: string; id: string; ownerId?: string; body: Item }>;
  upsertProjectFileFts?(entry: import('./projects').ProjectFileFtsEntry): void;
  deleteProjectFileFts?(projectId: string, relPath: string): void;
  deleteAllProjectFilesFts?(projectId: string): void;
  searchProjectBodyChunks?(
    projectId: string,
    query: string,
  ): Iterable<{ relPath: string; startLine: number; body: string }>;
  searchProjectFilesFts?(params: {
    projectId?: string;
    query: string;
    limit?: number;
  }): import('./projects').ProjectFileFtsHit[];
  put<K extends KnownStoreTable, T extends StoreTableRecordMap[K]>(table: K, item: T): T;
  put<T extends Item>(table: string, item: T): T;
  /** Writes a record while emitting a narrower change scope (e.g. `runs:delta` or `runs:step`) to avoid waking lifecycle-only observers. */
  putWithScope?<T extends Item>(table: string, item: T, emitScope?: string): T;
  remove(table: KnownStoreTable | (string & {}), id: string): void;
  redactRunEvents?(runId: string): void;
  emitScopeChange?(scope: string, notify?: boolean): void;
  afterCommit?(cb: () => void): void;
  transaction<T>(write: () => T): T;
}

export type HostChangeDetail = {
  scopes?: string[];
};

export class HostError extends Error {
  constructor(
    public readonly code: string,
    public readonly details?: Data,
  ) {
    super(code);
  }
}

export interface WebhookPublicRelayStatus {
  relayConnected: boolean;
  relayMode: 'default' | 'custom' | 'lan_only' | 'disabled';
  relayOrigin?: string;
  relaySupportsWebhooks: boolean;
  localBaseUrl?: string;
  dailyUsed?: number;
  dailyLimit?: number;
  dailyResetAt?: number;
  droppedSinceLastDrain?: number;
}

export type Handler = (input: Data) => unknown | Promise<unknown>;
export type Handlers = Record<string, Handler>;

export interface RuntimeInputSchema<TInput extends Data> {
  safeParse(raw: unknown): { success: true; data: TInput } | { success: false; error: unknown };
}

export type TypedHandlerValidator<TInput extends Data> =
  | ((raw: Data) => TInput)
  | { readonly schema: RuntimeInputSchema<TInput> };

/**
 * Wraps a typed host action implementation into the standard `Handler` signature
 * with optional runtime input validation (function or Zod-compatible `safeParse` schema)
 * so domain modules can enforce strongly-typed RPC handlers incrementally.
 */
export function defineTypedHandler<TInput extends Data, TOutput>(
  impl: (input: TInput) => TOutput | Promise<TOutput>,
  validator?: TypedHandlerValidator<TInput>,
): Handler {
  return (input: Data) => {
    if (!validator) return impl(input as TInput);
    if (typeof validator === 'function') return impl(validator(input));
    const parsed = validator.schema.safeParse(input);
    if (!parsed.success) {
      const errObj = parsed.error as { issues?: unknown; message?: string } | undefined;
      throw new HostError('INVALID_INPUT', {
        ...(Array.isArray(errObj?.issues)
          ? { issues: errObj.issues }
          : typeof errObj?.message === 'string'
            ? { message: errObj.message }
            : {}),
      });
    }
    // Never let schema `.strip()` discard host/gateway-injected authorization origin metadata.
    const forwarded =
      input && Object.hasOwn(input, 'origin') && input.origin !== undefined && !Object.hasOwn(parsed.data, 'origin')
        ? ({ ...parsed.data, origin: input.origin } as TInput)
        : parsed.data;
    return impl(forwarded);
  };
}

export interface Execution {
  run: Run;
  prepared: PreparedRun;
  signal: AbortSignal;
  attempt(source: Data): string;
  phase(attemptId: string, phase: AttemptPhase, evidence?: Data): void;
  delta(text: string): void;
  reasoningDelta?(text: string): void;
  reportUsage?(usage: RunUsage, meta?: { mode?: 'step' | 'cumulative'; receiptId?: string }): void;
  archiveInterimText?(explicitText?: string): void;
  recordStep?(step: RunStep): void;
  recordDagSteps?(stepResults: Data): void;
  recordUiBlock?(block: UiBlock): void;
  reportRetryProgress?(progress: ModelRetryProgress): void;
  reportToolPreparing?(progress: ToolPreparingProgress): void;
  stageGeneratedImage?(params: { name: string; mimeType?: string; bytes: Buffer }): AttachmentMeta;
  /** Losslessly caches an earlier tool output in the per-run spillover cache and returns its `resultId` for `read_tool_result`. */
  spillToolOutput?(toolName: string, rawText: string): { resultId: string } | undefined;
  callTool(
    attemptId: string,
    callId: string,
    name: string,
    input: Data,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  ask(kind: 'input' | 'approval', details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  approveNativeTool?(details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  trackWorkBranch?<T>(fn: () => Promise<T>): Promise<T>;
}

export type ExecutionResult = {
  text?: string;
  status?: 'succeeded' | 'partial' | 'failed';
  error?: string;
  data?: Data;
};

export type ValidatePreparedContext = {
  toolName?: string;
  input?: Data;
};

export interface Domains {
  handlers: Handlers;
  prepare(run: Run): PreparedRun | Promise<PreparedRun>;
  validatePrepared?(run: Run, prepared: PreparedRun, context?: ValidatePreparedContext): void;
  settle(run: Run, prepared: PreparedRun | undefined): void;
  callTool(
    execution: Execution,
    attemptId: string,
    callId: string,
    name: string,
    input: Data,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  approveNativeTool?(execution: Execution, details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  executeDagFlow?(
    execution: Execution,
    executeModelStep: (execution: Execution) => Promise<ExecutionResult>,
  ): Promise<ExecutionResult>;
  stageRunAttachment?(
    run: Run,
    params: { name: string; mimeType?: string; bytes: Buffer; caption?: string; origin?: AttachmentOrigin },
  ): AttachmentMeta;
  spillRunToolOutput?(runId: string, toolName: string, rawText: string): { resultId: string } | undefined;
  resolveLibraryItemForLocalAction?(itemId: string): {
    item: import('./library').LibraryItem;
    bytes: Buffer;
    localPath?: string;
  };
  invalidateLibraryWorkspaceCache?(botId?: string): void;
  syncScheduleRenamedSessions?(scheduleId: string, nextTitle: string): void;
  ensureSession(
    botId: string,
    purpose: 'schedule' | 'call',
    purposeRef: string,
    title?: string,
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  ): string;
  createChatSession?(
    botId: string,
    title?: string,
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  ): string;
  appendSteeredMessage?(
    botId: string,
    sessionId: string,
    runId: string,
    text: string,
    attachmentIds?: string[],
    messageId?: string,
    meta?: { replyToMessageId?: string; replyPreview?: string; location?: unknown },
  ): Item;
  resolveSteerContext?(run: Run, text: string): Promise<string | undefined> | string | undefined;
  tick?(now: number): void;
  close?(): void | Promise<void>;
}

export interface NativeCompactionRequest {
  readonly botId: string;
  readonly sessionId: string;
  readonly harnessSessionKey: string;
  readonly expectedFingerprint: string;
  readonly cwd?: string;
  readonly selection?: ModelSelection;
  readonly instructions?: string;
  readonly signal: AbortSignal;
}

export interface NativeCompactionResult {
  readonly status: 'compacted' | 'unsupported' | 'session_missing' | 'failed';
  readonly summary?: string;
  readonly updatedHandle?: string;
  readonly usage?: Data;
  readonly reason?: string;
}

export interface Models {
  handlers: Handlers;
  execute(execution: Execution): Promise<ExecutionResult>;
  compactNativeSession?(request: NativeCompactionRequest): Promise<NativeCompactionResult>;
  steer?(runId: string, message: PromptMessage): Promise<'steered' | 'unsupported' | 'no_active_turn'>;
  steerCapability?(selection?: ModelSelection, scope?: ObjectRef['kind']): SteerMode;
  prepareConfiguredRuntimes?(): void;
  activeRuntimeDownloadCount?(): number;
  supportsReadOnly?(selection?: ModelSelection, scope?: ObjectRef['kind']): boolean;
  searchWebWithCodex?(
    query: string,
    signal: AbortSignal,
  ): Promise<{
    query: string;
    provider: string;
    answer?: string;
    results: Array<{ title: string; url: string; snippet: string }>;
  } | null>;
  probeColdStart?(options?: { language?: 'en' | 'zh-CN'; refresh?: boolean }): Promise<
    import('./onboarding').OnboardingReadinessSnapshot['candidates'] extends infer _
      ? {
          candidates: import('./onboarding').ColdStartModelCandidate[];
          detectedLocalReadyCount: number;
          localImportCount: number;
          localImportSources: string[];
          probedAt: number;
        }
      : never
  >;
  invalidateColdStartProbe?(): void;
  close?(): void | Promise<void>;
}

export type TypedHostResponse<T = unknown> =
  | { ok: true; value: T; offlineFallback?: boolean }
  | { ok: false; error: { code: string; details?: Data } };
export type HostResponse = TypedHostResponse<unknown>;

export interface TideHandBridge {
  setPresentation(language: 'en' | 'zh-CN', theme: 'auto' | 'light' | 'dark'): void;
  getAppearanceBootstrap(): import('./appearance').AppearanceBootstrapSnapshot | undefined;
  invoke<K extends CoreHostActionName>(
    action: K,
    input?: HostActionInput<K>,
  ): Promise<TypedHostResponse<HostActionOutput<K>>>;
  invoke(action: string, input?: Data): Promise<HostResponse>;
  logBatch?(entries: import('./diagnostics').RendererLogEntry[]): void;
  notifyNetworkChange?(online: boolean): void;
  getPathForFile?(file: File): string;
  subscribePty?(listener: (event: import('./terminals').PtyPushEvent) => void): () => void;
  subscribeOverlay?(listener: (state: import('./overlay').OverlayStateSnapshot) => void): () => void;
  subscribe(
    listener: (event: {
      runId?: string;
      seq?: number;
      scopes?: string[];
      navigate?: string;
      pairUri?: string;
      askPrefill?: { prompt?: string; botId?: string; projectId?: string };
      mcpInstall?: import('./mcp-install-link').McpInstallLinkResult;
      hostContextChanged?: boolean;
      language?: 'en' | 'zh-CN';
      behavior?: import('./settings-places').DesktopBehavior;
      runtime?:
        | import('./model-runtimes').RuntimeStatus
        | ({ kind: 'project_fs_changed' } & import('./projects').ProjectFsDeltaEvent);
      appearance?: import('./appearance').AppearanceSnapshot;
      appLock?: import('./app-lock').AppLockState;
    }) => void,
  ): () => void;
}
