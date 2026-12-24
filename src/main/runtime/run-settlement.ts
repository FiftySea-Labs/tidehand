import { HostError, type Data, type Domains, type PreparedRun, type Run, type RunStatus } from '../../shared/host';
import { buildErrorRef, extractErrorDiagnostic } from '../diagnostics/error-ref';
import type { createLogger } from '../diagnostics/logger';
import { consumeRunMcpAuthRequired } from '../policy/run-guardrails';
import type { WorkspaceStore } from '../storage/sqlite';
import { aggregateRunUsageReceipts, markRunUsageReceiptsSettled } from '../usage/receipts';
import type { createAttention } from './attention';
import type { createLiveRunUsageTracker } from './live-run-usage';
import type { Attempt, RunCheckpointStore } from './run-checkpoint';
import { buildRunErrorDetail, finalizePendingUiBlocks } from './run-error-detail';
import type { createActiveToolPreparingStore } from './run-helpers';
import { buildInDoubtSettlementPatch } from './run-recovery';
import type { createRunReplyMaskController } from './run-reply-mask-bridge';
import * as stepNotes from './step-notes';

export interface RunSettlementDeps {
  store: WorkspaceStore;
  now: () => number;
  runLog: ReturnType<typeof createLogger>;
  isTerminal: (status: RunStatus) => boolean;
  checkpoints: RunCheckpointStore;
  activeToolPreparing: ReturnType<typeof createActiveToolPreparingStore>;
  liveUsage: ReturnType<typeof createLiveRunUsageTracker>;
  attention: ReturnType<typeof createAttention>;
  exemptScheduleRuns: Map<string, string>;
  getDomains: () => Domains;
  attempts: (id: string) => Attempt[];
  isInDoubt: (id: string) => boolean;
  onSettled: (run: Run) => void;
  publish: () => void;
}

export type BuildTimingFn = (runNow: Run, endedAt: number, usage?: Run['usage']) => Run['timing'];

export interface SettleExecutionSuccessParams {
  run: Run;
  prepared: PreparedRun;
  signal: AbortSignal;
  result: { text?: string; status?: RunStatus; data?: Data };
  lastArchivedNarration: string;
  mask: ReturnType<typeof createRunReplyMaskController>;
  buildTiming: BuildTimingFn;
}

export interface SettleExecutionErrorParams {
  run: Run;
  prepared: PreparedRun | undefined;
  signal: AbortSignal;
  error: unknown;
  buildTiming: BuildTimingFn;
}

/**
 * Coordinates terminal run settlement, rollback-safe persistence, usage finalization,
 * structured diagnostics logging, and listener notifications.
 */
export function createRunSettlement(deps: RunSettlementDeps) {
  const {
    store,
    now,
    runLog,
    isTerminal,
    checkpoints,
    activeToolPreparing,
    liveUsage,
    attention,
    exemptScheduleRuns,
    getDomains,
    attempts,
    isInDoubt,
    onSettled,
    publish,
  } = deps;

  function finish(id: string, prepared: PreparedRun | undefined, status: RunStatus, patch: Partial<Run> = {}): void {
    activeToolPreparing.delete(id);
    // Pre-flush buffered streaming deltas before the settlement transaction so rollbacks never regress `lastSeq`.
    try {
      checkpoints.flushLiveRunToStore(id);
    } catch {
      // Best-effort pre-flush; `update()` retries inside the settlement path.
    }
    let settledOk = false;
    try {
      store.transaction(() => {
        const previous = checkpoints.get(id);
        if (!previous) throw new HostError('NOT_FOUND');
        if (isTerminal(previous.status)) return;
        const mcpAuthRequired = consumeRunMcpAuthRequired(store, id);
        const patchWithMcpAuth =
          mcpAuthRequired && !patch.result?.mcpAuthRequired
            ? { ...patch, result: { ...(previous.result ?? {}), ...(patch.result ?? {}), mcpAuthRequired } }
            : patch;
        const basePatch: Partial<Run> = {
          status,
          endedAt: now(),
          ...finalizePendingUiBlocks(previous, status, patchWithMcpAuth, now),
        };
        const candidateNext: Run = { ...previous, ...basePatch, id, lastSeq: previous.lastSeq + 1 };
        let committed: Run | undefined;
        const commitSettledRun = (settlementPatch?: Partial<Run>): Run => {
          if (committed) return committed;
          const merged = settlementPatch ? { ...basePatch, ...settlementPatch } : basePatch;
          committed = checkpoints.update(id, 'settled', merged, {
            status: merged.status ?? status,
            ...(merged.error ? { error: merged.error } : {}),
            ...(merged.errorDetail ? { errorDetail: merged.errorDetail } : {}),
          });
          return committed;
        };
        const settle = getDomains().settle as (
          run: Run,
          prep: PreparedRun | undefined,
          opts?: { commitSettledRun?: (p?: Partial<Run>) => Run },
        ) => Partial<Run> | undefined;
        const extra = settle(candidateNext, prepared, { commitSettledRun });
        if (!committed) commitSettledRun(extra);
      });
      settledOk = true;
    } catch {
      // Fall back to interrupted settlement if domain settlement or storage persistence throws.
      checkpoints.update(
        id,
        'settled',
        {
          status: 'interrupted',
          endedAt: now(),
          error: 'RESULT_PERSIST_FAILED',
          needsVerification: isInDoubt(id),
          ...('text' in patch ? { text: patch.text } : {}),
          ...(patch.usage ? { usage: patch.usage } : {}),
        },
        { status: 'interrupted', error: 'RESULT_PERSIST_FAILED' },
      );
    }
    liveUsage.finishRun(id, Boolean(patch.usage || patch.result?.usage));
    if (settledOk) markRunUsageReceiptsSettled(store.db, id);
    attention.invalidateRun(id);
    exemptScheduleRuns.delete(id);
    const settled = checkpoints.get(id);
    if (settled && isTerminal(settled.status)) {
      const ctx = {
        runId: settled.id,
        executorId: settled.request.executor.id,
        sessionId: settled.request.target.sessionId,
        ...(settled.error ? { errRef: settled.errorDetail?.errRef ?? buildErrorRef(settled.error) } : {}),
      };
      const meta = {
        status: settled.status,
        trigger: settled.request.trigger,
        error: settled.error,
        durationMs: settled.timing?.durationMs,
        ttftMs: settled.timing?.ttftMs,
        harness: settled.actualModel?.harness,
        modelId: settled.actualModel?.modelId,
        decision: settled.actualModel?.decision,
        fallbackReason: settled.actualModel?.fallbackReason,
      };
      if (settled.status === 'failed' || settled.status === 'interrupted') {
        runLog.warn(
          `Run ${settled.status}: ${settled.error ?? 'unknown'}`,
          { ...meta, errorDetail: settled.errorDetail },
          ctx,
        );
      } else {
        runLog.info(`Run ${settled.status}`, meta, ctx);
      }
      onSettled(settled);
    }
    publish();
  }

  function settleExecutionSuccess(params: SettleExecutionSuccessParams): void {
    const { run, prepared, signal, result, lastArchivedNarration, mask, buildTiming } = params;
    if (isInDoubt(run.id)) {
      finish(
        run.id,
        prepared,
        'interrupted',
        buildInDoubtSettlementPatch(checkpoints.get(run.id), now(), buildTiming, { store }),
      );
      return;
    }
    const outcome = prepared.metadata?.stepOutcome as Data | undefined;
    const outcomeStatus = outcome?.status;
    const finalStatus = signal.aborted
      ? 'cancelled'
      : outcomeStatus === 'failed' || outcomeStatus === 'partial'
        ? outcomeStatus
        : (result.status ?? 'succeeded');
    const usageRaw = result.data?.usage;
    const usage =
      usageRaw && typeof usageRaw === 'object' && !Array.isArray(usageRaw) ? (usageRaw as Run['usage']) : undefined;
    const currentRun = checkpoints.get(run.id)!;
    const endedAt = now();
    const settled = mask.resolveMaskedSettled({
      resultText: result.text,
      runText: currentRun.text,
      lastArchivedNarration,
      stepNotes: currentRun.stepNotes,
      resolver: stepNotes.resolveSettledTextAndStepNotes,
    });
    finish(run.id, prepared, finalStatus, {
      text: settled.text,
      ...(settled.stepNotes !== undefined ? { stepNotes: settled.stepNotes } : {}),
      result: mask.maskStructuredData(result.data),
      endedAt,
      timing: buildTiming(currentRun, endedAt, usage),
      ...(usage ? { usage } : {}),
      error: typeof outcome?.error === 'string' ? mask.maskText(outcome.error) : undefined,
    });
  }

  function settleExecutionError(params: SettleExecutionErrorParams): void {
    const { run, prepared, signal, error, buildTiming } = params;
    const code = error instanceof HostError ? error.code : 'EXECUTION_FAILED';
    const explicitlyStopped =
      code === 'EXECUTION_CANCELLED' &&
      attempts(run.id).every((a) => !a.sent || a.stopped || a.rejected || a.phase === 'terminal');
    const unknown = code === 'EXECUTION_UNKNOWN' || (!explicitlyStopped && isInDoubt(run.id));
    const status = unknown ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
    const isQuotaRetry = code === 'MODEL_QUOTA_EXHAUSTED' || code === 'MODEL_QUOTA_BELOW_RESERVE';
    const retryAt =
      error instanceof HostError && isQuotaRetry && typeof error.details?.retryAt === 'number'
        ? error.details.retryAt
        : undefined;
    // Preserve anti-duplicate boundary: never attach switchOffer when outcome is unknown / needsVerification.
    const switchOffer =
      !unknown &&
      error instanceof HostError &&
      error.details?.switchOffer &&
      typeof error.details.switchOffer === 'object'
        ? (error.details.switchOffer as Run['switchOffer'])
        : undefined;
    const currentRun = checkpoints.get(run.id);
    const diag = extractErrorDiagnostic(error, 'runtime');
    const errorDetail = buildRunErrorDetail(error, code, diag, { steps: currentRun?.steps });
    runLog.error(
      `Run execution error: ${code}`,
      { errRef: diag.errRef, error },
      {
        runId: run.id,
        executorId: run.request.executor.id,
        sessionId: run.request.target.sessionId,
        errRef: diag.errRef,
      },
    );
    const endedAt = now();
    const partialUsage =
      aggregateRunUsageReceipts(store.db, run.id, { markIncomplete: true }) ??
      liveUsage.snapshot(run.id, { markIncomplete: true });
    finish(run.id, prepared, status, {
      error: code,
      ...(errorDetail ? { errorDetail } : {}),
      endedAt,
      ...(currentRun ? { timing: buildTiming(currentRun, endedAt, partialUsage) } : {}),
      ...(partialUsage ? { usage: partialUsage } : {}),
      needsVerification: unknown || undefined,
      modelRetryAt: retryAt,
      switchOffer,
    });
  }

  return {
    finish,
    settleExecutionSuccess,
    settleExecutionError,
  };
}

export type RunSettlement = ReturnType<typeof createRunSettlement>;
