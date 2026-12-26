import { createHash } from 'node:crypto';
import type { Data, Execution, Item, ObjectRef, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { collectVerifiedGrantedDirs } from '../policy/granted-dirs';
import { getExecutorSecurityEpochs } from '../policy/approval-epochs';
import {
  isEligibleForAiAutoReview,
  scrubAutoReviewTextDetailed,
  scrubAutoReviewValueDetailed,
  type AutoReviewDecision,
  type PermissionAutoReviewer,
} from '../policy/auto-review-contract';
import { buildAutoReviewUserIntent, type HostMessageLike } from '../policy/auto-review-intent';
import { isRunInPrivacyIsolatedProject } from '../policy/project-privacy';
import { collectActiveManagedSkillDirs } from '../policy/skill-paths';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isUnattendedFailClosedRun,
  resolveEffectiveExecutorPolicy,
} from '../policy/trusted-policy';
import type { PrincipalAclPolicy } from '../remote/acl';
import { queryAllSessionMessages } from '../storage/indexed-queries';
import type { ApprovalSecuritySnapshot } from './approval-service';

const MAX_AUTO_REVIEW_CACHE_ENTRIES = 120;

interface CachedAutoReviewEntry {
  readonly executor: ObjectRef;
  readonly bucketKey: string;
  readonly decision: AutoReviewDecision;
}

export interface ApprovalAutoReviewDeps {
  readonly store: Store;
  readonly dataRoot?: string;
  readonly getReviewer?: () => PermissionAutoReviewer | undefined;
  readonly resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined;
  readonly captureSnapshot: (run: Run) => ApprovalSecuritySnapshot | undefined;
  readonly hasPolicyTightened: (run: Run, snapshot: ApprovalSecuritySnapshot | undefined) => boolean;
  readonly enforceLive: (execution: Execution) => void;
}

export type ApprovalAutoReviewOutcome =
  | { readonly kind: 'skipped' }
  | { readonly kind: 'allow'; readonly cached: boolean }
  | { readonly kind: 'block'; readonly reason?: string; readonly cached: boolean }
  | {
      readonly kind: 'ask';
      readonly autoReviewReason?: string;
      readonly autoReviewUnavailableReason?: 'no_available_model' | 'quota_exhausted' | 'unavailable';
    };

export interface ApprovalAutoReviewRequestInput {
  readonly execution: Execution;
  readonly bucketKey: string;
  readonly toolName: string;
  readonly approvalType: string;
  readonly destination?: string;
  readonly argumentSummary?: string;
  readonly rawInput: Data;
  readonly rawReason?: string;
  readonly rawType?: string;
  readonly scopeKey?: string;
  readonly isSafetyFloor: boolean;
  readonly nonBypassableOnTrustedUpgrade: boolean;
  readonly destructive: boolean;
  readonly riskLevel: 'low' | 'medium' | 'high';
  readonly explicitFailClosed?: boolean;
  readonly signal?: AbortSignal;
}

function isAiAutoReviewSettingEnabled(store: Store): boolean {
  const settings = store.get<Item & { behavior?: { aiAutoReviewEnabled?: unknown } }>(STORE_TABLES.settings, 'desktop');
  return settings?.behavior?.aiAutoReviewEnabled === true;
}

function readExecutorWorkspaceInfo(
  store: Store,
  executor: ObjectRef,
): {
  permissionPolicy?: string;
  workspacePath?: string;
  projectId?: string;
} {
  const table = executor.kind === 'bot' ? STORE_TABLES.bots : executor.kind === 'flow' ? STORE_TABLES.flows : undefined;
  if (!table) return {};
  const rec = store.get<Item & { permissionPolicy?: string; workspacePath?: string; projectId?: string }>(
    table,
    executor.id,
  );
  return {
    permissionPolicy: rec?.permissionPolicy,
    workspacePath: rec?.workspacePath,
    projectId: rec?.projectId,
  };
}

function readSessionInfo(
  store: Store,
  execution: Execution,
): {
  sessionId?: string;
  planMode: boolean;
  privacyIsolated: boolean;
} {
  const { run } = execution;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;
  const session =
    sessionId && run.request.executor.kind === 'bot'
      ? store.get<Item & { planMode?: boolean; projectId?: string }>(STORE_TABLES.bot_sessions, sessionId)
      : undefined;
  const metadataProjectId =
    typeof execution.prepared.metadata?.projectId === 'string' && execution.prepared.metadata.projectId.trim()
      ? execution.prepared.metadata.projectId.trim()
      : undefined;
  const privacyIsolated = isRunInPrivacyIsolatedProject(store, run, metadataProjectId ?? session?.projectId);
  return {
    sessionId,
    planMode: session?.planMode === true,
    privacyIsolated,
  };
}

function collectVerifiedRootsSnapshot(
  store: Store,
  executor: ObjectRef,
  workspacePath: string | undefined,
  dataRoot: string | undefined,
): { readOnlyRoots: string[]; writableRoots: string[]; managedSkillRoots: string[]; rootsDigest: string } {
  const { readOnlyDirs, writableDirs } = collectVerifiedGrantedDirs(store, executor, Date.now(), workspacePath);
  const managedSkillRoots = [...collectActiveManagedSkillDirs(store, executor, dataRoot)].sort();
  const readOnlyRoots = [...readOnlyDirs].sort();
  const writableRoots = [...writableDirs].sort();
  const rootsDigest = createHash('sha256')
    .update(JSON.stringify({ readOnlyRoots, writableRoots, managedSkillRoots }))
    .digest('hex');
  return { readOnlyRoots, writableRoots, managedSkillRoots, rootsDigest };
}

function readHostUserIntent(store: Store, run: Run, sessionId: string | undefined) {
  const fallbackText = typeof run.request.input?.text === 'string' ? run.request.input.text : undefined;
  if (!sessionId || run.request.executor.kind !== 'bot') {
    return buildAutoReviewUserIntent([], fallbackText);
  }
  const messages = queryAllSessionMessages<Item & HostMessageLike & { botId: string; sessionId: string; seq: number }>(
    store,
    run.request.executor.id,
    sessionId,
  );
  return buildAutoReviewUserIntent(messages, fallbackText);
}

function mapUnavailableReason(
  reason: AutoReviewDecision['unavailableReason'],
): 'no_available_model' | 'quota_exhausted' | 'unavailable' {
  if (reason === 'no_available_model') return 'no_available_model';
  if (reason === 'quota_exhausted') return 'quota_exhausted';
  return 'unavailable';
}

/**
 * Coordinates Stage 2 auxiliary-model permission auto-review inside `createApprovalService`:
 * enforces all eligibility red lines, maintains a bounded per-session cache invalidated on
 * epoch/policy/intent changes, and performs post-review TOCTOU verification.
 */
export function createApprovalAutoReviewCoordinator(deps: ApprovalAutoReviewDeps) {
  const cache = new Map<string, CachedAutoReviewEntry>();

  function putCache(cacheKey: string, entry: CachedAutoReviewEntry): void {
    cache.delete(cacheKey);
    cache.set(cacheKey, entry);
    if (cache.size > MAX_AUTO_REVIEW_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  function clearSession(sessionId: string): void {
    const prefix = `session:${sessionId}`;
    for (const [key, entry] of [...cache.entries()]) {
      if (entry.bucketKey === prefix) cache.delete(key);
    }
  }

  function clearRun(runId: string): void {
    const prefix = `run:${runId}`;
    for (const [key, entry] of [...cache.entries()]) {
      if (entry.bucketKey === prefix) cache.delete(key);
    }
  }

  function clearExecutor(executor: ObjectRef): void {
    for (const [key, entry] of [...cache.entries()]) {
      if (entry.executor.kind === executor.kind && entry.executor.id === executor.id) {
        cache.delete(key);
      }
    }
  }

  function clearAll(): void {
    cache.clear();
  }

  async function maybeReview(input: ApprovalAutoReviewRequestInput): Promise<ApprovalAutoReviewOutcome> {
    const reviewer = deps.getReviewer?.();
    if (!reviewer) return { kind: 'skipped' };

    const { run } = input.execution;
    const executorKind = run.request.executor.kind;
    if (executorKind !== 'bot' && executorKind !== 'flow') return { kind: 'skipped' };

    const execInfo = readExecutorWorkspaceInfo(deps.store, run.request.executor);
    const sessionInfo = readSessionInfo(deps.store, input.execution);
    const effectivePolicy = resolveEffectiveExecutorPolicy(executorKind, execInfo.permissionPolicy, run.request.origin);
    const nonOwner = isNonOwnerRun(run, deps.resolveRunPolicy(run));
    const isGroupChannel = isExternalGroupChannel(run);
    const isNativeGroupChat = isNativeGroupChatRun(run);
    const isUnattendedRun = isUnattendedFailClosedRun(run);

    const eligible = isEligibleForAiAutoReview({
      enabled: isAiAutoReviewSettingEnabled(deps.store),
      effectivePolicy,
      planMode: sessionInfo.planMode,
      nonOwner,
      isGroupChannel,
      isNativeGroupChat,
      isUnattendedRun,
      explicitFailClosed: input.explicitFailClosed === true,
      isSafetyFloor: input.isSafetyFloor,
      nonBypassableOnTrustedUpgrade: input.nonBypassableOnTrustedUpgrade,
      destructive: input.destructive,
      riskLevel: input.riskLevel,
      rawReason: input.rawReason,
      rawType: input.rawType,
      scopeKey: input.scopeKey,
    });
    if (!eligible) return { kind: 'skipped' };

    // Scrub action payload and fail closed if ANY field would be truncated, sliced, or depth-folded:
    // the auxiliary reviewer must never auto-approve an action it could not inspect in full.
    const scrubbedInputResult = scrubAutoReviewValueDetailed(input.rawInput);
    const scrubbedSummaryResult = input.argumentSummary
      ? scrubAutoReviewTextDetailed(input.argumentSummary)
      : undefined;
    if (scrubbedInputResult.truncated || scrubbedSummaryResult?.truncated) {
      return { kind: 'skipped' };
    }

    const preReviewSnapshot = deps.captureSnapshot(run);
    const userIntent = readHostUserIntent(deps.store, run, sessionInfo.sessionId);
    const epochs = getExecutorSecurityEpochs(deps.store, run.request.executor);
    const preRoots = collectVerifiedRootsSnapshot(
      deps.store,
      run.request.executor,
      execInfo.workspacePath,
      deps.dataRoot,
    );

    // Compute cache digest locally over the COMPLETE, UNTRUNCATED raw payload so two distinct
    // inputs can never collide in the auto-review cache.
    const actionDigest = createHash('sha256')
      .update(
        JSON.stringify({
          toolName: input.toolName,
          approvalType: input.approvalType,
          destination: input.destination ?? '',
          argumentSummary: input.argumentSummary ?? '',
          rawInput: input.rawInput,
        }),
      )
      .digest('hex');
    const securityFingerprint = `${epochs.allEpoch}:${epochs.shellEpoch}:${preReviewSnapshot?.policyRank ?? -1}:${preReviewSnapshot?.workspacePath ?? ''}:${preReviewSnapshot?.planMode ? 1 : 0}:${preReviewSnapshot?.aclSecurityDigest ?? ''}:${preRoots.rootsDigest}`;
    const cacheKey = `${input.bucketKey}|${userIntent.intentHash}|${securityFingerprint}|${actionDigest}`;

    const cached = cache.get(cacheKey);
    if (cached) {
      if (cached.decision.verdict === 'allow') return { kind: 'allow', cached: true };
      if (cached.decision.verdict === 'block') {
        return { kind: 'block', reason: cached.decision.reason, cached: true };
      }
    }

    const reviewSignal =
      input.signal && input.signal !== input.execution.signal
        ? AbortSignal.any([input.execution.signal, input.signal])
        : (input.signal ?? input.execution.signal);

    let decision: AutoReviewDecision;
    try {
      decision = await reviewer(
        {
          executorKind,
          executorId: run.request.executor.id,
          ...(sessionInfo.sessionId ? { sessionId: sessionInfo.sessionId } : {}),
          userIntent,
          action: {
            toolName: input.toolName,
            approvalType: input.approvalType,
            ...(input.destination ? { destination: input.destination } : {}),
            ...(scrubbedSummaryResult?.value ? { argumentSummary: scrubbedSummaryResult.value } : {}),
            inputPreview: scrubbedInputResult.value,
            ...(input.rawReason ? { reasonCode: input.rawReason } : {}),
          },
          ...(execInfo.workspacePath ? { workspaceRoot: execInfo.workspacePath } : {}),
          ...(preRoots.writableRoots.length ? { writableRoots: preRoots.writableRoots } : {}),
          ...(preRoots.readOnlyRoots.length ? { readOnlyReferenceRoots: preRoots.readOnlyRoots } : {}),
          ...(preRoots.managedSkillRoots.length ? { managedSkillRoots: preRoots.managedSkillRoots } : {}),
          platform: process.platform,
          ...(sessionInfo.privacyIsolated ? { privacyIsolated: true } : {}),
        },
        { signal: reviewSignal },
      );
    } catch {
      decision = { verdict: 'ask', unavailable: true, unavailableReason: 'request_failed' };
    }

    if (input.signal?.aborted || input.execution.signal.aborted) {
      return { kind: 'skipped' };
    }
    deps.enforceLive(input.execution);

    // Post-review TOCTOU guard: discard `allow` if policy tightened, setting toggled off,
    // authorized directories/skills changed, or the owner sent a new message while review was in flight.
    if (decision.verdict === 'allow') {
      const postIntent = readHostUserIntent(deps.store, run, sessionInfo.sessionId);
      const stillEnabled = isAiAutoReviewSettingEnabled(deps.store);
      const policyTightened = deps.hasPolicyTightened(run, preReviewSnapshot);
      const epochsAfter = getExecutorSecurityEpochs(deps.store, run.request.executor);
      const epochChanged = epochsAfter.allEpoch !== epochs.allEpoch || epochsAfter.shellEpoch !== epochs.shellEpoch;
      const postRoots = collectVerifiedRootsSnapshot(
        deps.store,
        run.request.executor,
        execInfo.workspacePath,
        deps.dataRoot,
      );
      if (
        !stillEnabled ||
        policyTightened ||
        epochChanged ||
        postRoots.rootsDigest !== preRoots.rootsDigest ||
        postIntent.intentHash !== userIntent.intentHash
      ) {
        return { kind: 'ask' };
      }
      putCache(cacheKey, { executor: run.request.executor, bucketKey: input.bucketKey, decision });
      return { kind: 'allow', cached: false };
    }

    if (decision.verdict === 'block') {
      putCache(cacheKey, { executor: run.request.executor, bucketKey: input.bucketKey, decision });
      return { kind: 'block', reason: decision.reason, cached: false };
    }

    if (decision.unavailable) {
      return {
        kind: 'ask',
        autoReviewUnavailableReason: mapUnavailableReason(decision.unavailableReason),
      };
    }

    return {
      kind: 'ask',
      ...(decision.reason ? { autoReviewReason: decision.reason } : {}),
    };
  }

  return {
    maybeReview,
    clearSession,
    clearRun,
    clearExecutor,
    clearAll,
  };
}
