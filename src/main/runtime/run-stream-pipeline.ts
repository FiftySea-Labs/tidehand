import { randomUUID } from 'node:crypto';
import {
  HostError,
  type Data,
  type Domains,
  type Execution,
  type Models,
  type PreparedRun,
  type Run,
  type RunRequest,
  type RunStatus,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { formatToolStepErrorDetail } from '../../shared/tool-errors';
import { buildErrorRef } from '../diagnostics/error-ref';
import type { createLogger } from '../diagnostics/logger';
import type { ReplyMaskProvider } from '../policy/reply-mask';
import type { WorkspaceStore } from '../storage/sqlite';
import { recordRunUsageReceipt } from '../usage/receipts';
import type { createAttention } from './attention';
import type { createLiveRunUsageTracker } from './live-run-usage';
import { PlanContinuationTracker } from './plan-continuation';
import type { Attempt, RunCheckpointStore, RunEventRecord } from './run-checkpoint';
import {
  buildToolPreparingPayload,
  canonicalLeasePath as canonical,
  leasesOverlap as overlaps,
  type createActiveToolPreparingStore,
} from './run-helpers';
import type { ActiveRunSlot, createRunSlotCoordinator } from './run-parking';
import * as replyMaskBridge from './run-reply-mask-bridge';
import type { RunSettlement } from './run-settlement';
import { buildRunStepEventPayload } from './run-steps-history';
import * as stepNotes from './step-notes';

const STREAM_DELTA_FLUSH_MS = 32;

export interface RunPipelineContext {
  store: WorkspaceStore;
  now: () => number;
  runLog: ReturnType<typeof createLogger>;
  replyMask: ReplyMaskProvider;
  active: Map<string, ActiveRunSlot>;
  activeToolPreparing: ReturnType<typeof createActiveToolPreparingStore>;
  coordinator: ReturnType<typeof createRunSlotCoordinator>;
  checkpoints: RunCheckpointStore;
  settlement: RunSettlement;
  liveUsage: ReturnType<typeof createLiveRunUsageTracker>;
  attention: ReturnType<typeof createAttention>;
  isTerminal: (status: RunStatus) => boolean;
  isPaused: () => boolean;
  isEnding: () => boolean;
  getDomains: () => Domains;
  getModels: () => Models;
  ancestors: (run: Run) => Set<string>;
  isInDoubt: (id: string) => boolean;
  permitsReadOnlyCatchUp: (request: RunRequest) => boolean;
  validateRule: (request: RunRequest, currentRunId?: string) => void;
  emitEvent: (event: RunEventRecord, run: Run, label: string) => void;
  publish: () => void;
}

/**
 * Staged execution pipeline for a single active run slot:
 * 1. Prepare domain context & enforce read-only catch-up guardrails
 * 2. Acquire non-overlapping resource leases (parking while contended)
 * 3. Construct the `Execution` runtime handle with streaming delta buffering,
 *    reference-counted `ask()` parking, tool step recording, and usage receipts
 * 4. Execute via DAG flow runner or model loop with optional auto-continuation
 * 5. Flush buffered deltas and delegate terminal settlement
 */
export async function executeRunPipeline(ctx: RunPipelineContext, run: Run, item: ActiveRunSlot): Promise<void> {
  const {
    store,
    now,
    runLog,
    replyMask,
    active,
    activeToolPreparing,
    coordinator,
    checkpoints,
    settlement,
    liveUsage,
    attention,
    isTerminal,
    isPaused,
    isEnding,
    getDomains,
    getModels,
    ancestors,
    isInDoubt,
    permitsReadOnlyCatchUp,
    validateRule,
    emitEvent,
    publish,
  } = ctx;

  const signal = item.controller.signal;
  let prepared: PreparedRun | undefined;
  let buffer = '';
  let reasoningBuffer = '';
  let lastArchivedNarration = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sendIntentAt: number | undefined;
  let firstTokenAt: number | undefined;
  const mask = replyMaskBridge.createRunReplyMaskController(replyMask);
  const buildTiming = (runNow: Run, endedAt: number, usage?: Run['usage']) =>
    stepNotes.buildRunTiming({ run: runNow, endedAt, sendIntentAt, firstTokenAt, usage });

  function flush(final = false): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!final && !buffer && !reasoningBuffer) return;
    const [rawText, rawReasoning] = [buffer, reasoningBuffer];
    buffer = '';
    reasoningBuffer = '';
    mask.flushToRun({
      runId: run.id,
      final,
      rawText,
      rawReasoning,
      isFollowUp: run.request.trigger === 'follow_up',
      getRun: checkpoints.get,
      isTerminal,
      emitDelta: checkpoints.updateStreamingDelta,
    });
    coordinator.notifyChanged();
  }

  function clearStreamText(archive: boolean, explicitText?: string, toolContext?: stepNotes.StepToolContext): void {
    if (signal.aborted) return;
    if (archive && stepNotes.shouldSkipToolArchive(checkpoints.get(run.id)?.text, buffer, toolContext)) return;
    const pendingBuffer = buffer;
    buffer = '';
    const current = checkpoints.get(run.id);
    if (!current || isTerminal(current.status)) return;
    if (!archive) {
      mask.resetText();
      if (!current.text) return;
      checkpoints.update(run.id, 'step_note', { text: '' }, { resetText: true });
      publish();
      return;
    }
    const next = mask.prepareMaskedArchiveUpdate({
      current,
      pendingBuffer,
      explicitText,
      createdAt: now(),
      isFollowUp: run.request.trigger === 'follow_up',
    });
    if (!next) return;
    if (next.shouldResetText) mask.resetText();
    if (next.shouldResetText || !lastArchivedNarration) lastArchivedNarration = next.combined;
    checkpoints.update(run.id, 'step_note', next.patch, next.payload);
    publish();
  }
  const archiveInterimText = (explicitText?: string) => clearStreamText(true, explicitText);

  // Reference-count concurrent `ask()` calls (e.g. parallel tool approvals in one turn)
  // so settling one card never prematurely unparks the run or clobbers `run.status`
  // while sibling attention cards are still pending.
  let activeAskCount = 0;
  let activeApprovalCount = 0;
  let activeInputCount = 0;
  let askParkSeq = 0;
  let preAskStage: 'preparing' | 'running' = 'running';

  async function ask(kind: 'input' | 'approval', details: Data, options?: { signal?: AbortSignal }): Promise<Data> {
    const callSignal = options?.signal;
    if (signal.aborted || callSignal?.aborted) {
      throw new HostError('EXECUTION_CANCELLED');
    }
    const effectiveSignal = callSignal && callSignal !== signal ? AbortSignal.any([signal, callSignal]) : signal;
    if (activeAskCount === 0) {
      const currentStatus = checkpoints.get(run.id)?.status;
      preAskStage = currentStatus === 'running' || currentStatus === 'dispatching' ? 'running' : 'preparing';
    }
    activeAskCount += 1;
    if (kind === 'approval') activeApprovalCount += 1;
    else activeInputCount += 1;

    const parkReason = `ask:${++askParkSeq}`;
    const restoreBranch = coordinator.suspendWorkBranch(run.id, item);

    const waitingStatus = activeApprovalCount > 0 ? 'waiting_approval' : 'waiting_input';
    if (checkpoints.get(run.id)?.status !== waitingStatus) {
      checkpoints.update(
        run.id,
        'waiting',
        { status: waitingStatus },
        { kind, status: waitingStatus, runStatus: waitingStatus },
      );
    }
    item.parkReasons.add(parkReason);
    publish();

    try {
      return await attention.ask(run, kind, details, effectiveSignal);
    } finally {
      activeAskCount = Math.max(0, activeAskCount - 1);
      if (kind === 'approval') activeApprovalCount = Math.max(0, activeApprovalCount - 1);
      else activeInputCount = Math.max(0, activeInputCount - 1);

      let shouldRestoreBranch = true;
      try {
        const latest = checkpoints.get(run.id);
        if (signal.aborted || !latest || isTerminal(latest.status)) {
          // Run was cancelled or settled; release park reason without unpark/resume transitions.
          item.parkReasons.delete(parkReason);
          shouldRestoreBranch = false;
        } else if (activeAskCount > 0) {
          item.parkReasons.delete(parkReason);
          const remainingStatus = activeApprovalCount > 0 ? 'waiting_approval' : 'waiting_input';
          if (latest.status !== remainingStatus) {
            checkpoints.update(
              run.id,
              'waiting',
              { status: remainingStatus },
              {
                kind: activeApprovalCount > 0 ? 'approval' : 'input',
                status: remainingStatus,
                runStatus: remainingStatus,
              },
            );
          }
          publish();
        } else {
          await coordinator.unpark(item, parkReason);
          const afterUnpark = checkpoints.get(run.id);
          if (
            !signal.aborted &&
            activeAskCount === 0 &&
            afterUnpark &&
            (afterUnpark.status === 'waiting_approval' || afterUnpark.status === 'waiting_input')
          ) {
            const resumeStage = afterUnpark.startedAt !== undefined ? 'running' : preAskStage;
            checkpoints.update(
              run.id,
              'resumed',
              { status: resumeStage },
              { status: resumeStage, runStatus: resumeStage },
            );
          }
        }
      } finally {
        if (shouldRestoreBranch) {
          await restoreBranch();
        }
      }
    }
  }

  try {
    const domains = getDomains();
    const models = getModels();
    checkpoints.update(run.id, 'preparing', { status: 'preparing' }, { status: 'preparing', runStatus: 'preparing' });
    prepared = await domains.prepare(checkpoints.get(run.id)!);
    if (prepared.metadata?.preRunSkip) {
      const startedAt = now();
      settlement.finish(run.id, prepared, 'succeeded', {
        startedAt,
        text: '',
        timing: { queuedMs: Math.max(0, startedAt - run.createdAt), durationMs: 0 },
      });
      return;
    }
    const catchUp = run.request.origin?.readOnlyCatchUp === true;
    if (catchUp) {
      if (!permitsReadOnlyCatchUp(run.request)) throw new HostError('READ_ONLY_UNVERIFIED');
      prepared.tools = prepared.tools?.filter((tool) => tool.name === 'read_file');
      prepared.requiresTools = (prepared.tools?.length ?? 0) > 0;
      if (prepared.resourceKeys?.some((resource) => resource.write)) throw new HostError('READ_ONLY_TOOL_REQUIRED');
    }
    if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    const requested = (prepared.resourceKeys ?? []).map((lease) => ({
      path: canonical(lease.path),
      write: lease.write,
    }));
    const findBlocker = () =>
      Array.from(active).find(
        ([id, other]) => id !== run.id && other.leases.some((a) => requested.some((b) => overlaps(a, b))),
      );
    const leaseParkReason = 'lease:acquire';
    while (true) {
      if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      const blocker = findBlocker();
      if (blocker) {
        if (run.request.trigger === 'schedule') throw new HostError('RESOURCE_BUSY');
        if (ancestors(run).has(blocker[0])) throw new HostError('RESOURCE_CONFLICT');
        item.parkReasons.add(leaseParkReason);
        publish();
        await coordinator.sleepUntilChanged(signal);
        continue;
      }
      if (isPaused()) {
        item.parkReasons.add(leaseParkReason);
        publish();
        await coordinator.unpark(item, leaseParkReason);
        continue;
      }
      if (item.parkReasons.has(leaseParkReason)) {
        await coordinator.unpark(item, leaseParkReason);
        continue;
      }
      break;
    }
    if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    validateRule(run.request);
    item.leases = requested;
    const usageSettlementId = randomUUID();
    let usageReceiptSeq = 0;

    const execution: Execution = {
      run: checkpoints.get(run.id)!,
      prepared,
      signal,
      attempt(source) {
        const id = randomUUID();
        store.transaction(() => {
          store.put<Attempt>(STORE_TABLES.run_attempts, {
            id,
            runId: run.id,
            phase: 'prepared',
            source,
            sent: false,
            accepted: false,
            unknown: false,
            stopped: false,
            rejected: false,
            createdAt: now(),
          });
          checkpoints.update(run.id, 'attempt', { actualModel: source }, { attemptId: id });
        });
        return id;
      },
      phase(id, phase, evidence = {}) {
        const previous = store.get<Attempt>(STORE_TABLES.run_attempts, id);
        if (!previous || previous.runId !== run.id || isTerminal(checkpoints.get(run.id)!.status)) return;
        if (phase === 'send_intent') {
          if (signal.aborted || isPaused() || isEnding()) throw new HostError('EXECUTION_CANCELLED');
          validateRule(run.request, run.id);
          domains.validatePrepared?.(checkpoints.get(run.id)!, execution.prepared);
          if (catchUp && !permitsReadOnlyCatchUp(run.request)) throw new HostError('READ_ONLY_UNVERIFIED');
          sendIntentAt ??= now();
        }
        const next: Attempt = {
          ...previous,
          phase,
          evidence,
          updatedAt: now(),
          sent: previous.sent || phase === 'send_intent',
          accepted: previous.accepted || phase === 'accepted',
          unknown: previous.unknown || phase === 'unknown',
          stopped: previous.stopped || evidence.cancelled === true,
          rejected: previous.rejected || (phase === 'rejected_unexecuted' && !previous.accepted),
        };
        store.transaction(() => {
          store.put(STORE_TABLES.run_attempts, next);
          const currentRun = checkpoints.get(run.id)!;
          const status = currentRun.status;
          const wasUnstarted = currentRun.startedAt === undefined;
          const startedAt = wasUnstarted && phase === 'accepted' ? now() : currentRun.startedAt;
          const isWaitingStatus = status === 'waiting_approval' || status === 'waiting_input';
          const preserveStatus = status === 'cancelling' || isWaitingStatus || activeAskCount > 0;
          const incomingNudges = Array.isArray(evidence.wrapUpNudges)
            ? (evidence.wrapUpNudges as NonNullable<Run['wrapUpNudges']>)
            : [];
          const mergedNudges =
            incomingNudges.length > 0
              ? [...(currentRun.wrapUpNudges ?? []), ...incomingNudges]
                  .filter((item, idx, arr) => {
                    const key = `${item.tier}:${item.rawWaves}:${item.elapsedMs}`;
                    return (
                      arr.findIndex((other) => `${other.tier}:${other.rawWaves}:${other.elapsedMs}` === key) === idx
                    );
                  })
                  .slice(-8)
              : undefined;
          const transition: Partial<Run> = {
            ...(preserveStatus
              ? wasUnstarted && phase === 'accepted'
                ? { startedAt }
                : {}
              : phase === 'send_intent'
                ? { status: 'dispatching' as const }
                : phase === 'accepted'
                  ? { status: 'running' as const, startedAt }
                  : {}),
            ...(mergedNudges && mergedNudges.length > 0 ? { wrapUpNudges: mergedNudges } : {}),
          };
          checkpoints.update(run.id, 'attempt_phase', transition, {
            attemptId: id,
            phase,
            ...(transition.status ? { runStatus: transition.status } : {}),
          });
          if (!preserveStatus && phase === 'accepted' && wasUnstarted) {
            checkpoints.update(run.id, 'started', {}, { status: 'running', runStatus: 'running', startedAt });
          }
        });
        publish();
      },
      delta(text) {
        if (signal.aborted) return;
        if (text) {
          activeToolPreparing.delete(run.id);
          firstTokenAt ??= now();
        }
        buffer = (buffer + text).slice(0, 256_000);
        timer ??= setTimeout(flush, STREAM_DELTA_FLUSH_MS);
      },
      reasoningDelta(text) {
        if (signal.aborted || !text) return;
        activeToolPreparing.delete(run.id);
        firstTokenAt ??= now();
        reasoningBuffer = (reasoningBuffer + text).slice(0, 128_000);
        timer ??= setTimeout(flush, STREAM_DELTA_FLUSH_MS);
      },
      reportUsage(usage, meta) {
        if (signal.aborted || !usage) return;
        const mode = meta?.mode ?? 'cumulative';
        const receiptId = meta?.receiptId ?? `usage:${++usageReceiptSeq}`;
        liveUsage.record(run.id, usage, mode, receiptId);
        const current = checkpoints.get(run.id);
        const actual = current?.actualModel;
        try {
          recordRunUsageReceipt(store.db, {
            runId: run.id,
            settlementId: usageSettlementId,
            receiptId,
            mode,
            connectionId: typeof actual?.connectionId === 'string' ? actual.connectionId : undefined,
            harness: typeof actual?.harness === 'string' ? actual.harness : undefined,
            modelId: typeof actual?.modelId === 'string' ? actual.modelId : undefined,
            usage,
            recordedAt: now(),
          });
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          runLog.warn('Failed to persist run usage receipt', { runId: run.id, error });
        }
      },
      reportRetryProgress(progress) {
        const current = checkpoints.get(run.id);
        if (!current || isTerminal(current.status)) return;
        checkpoints.update(
          run.id,
          'model_retry',
          {},
          {
            attempt: progress.attempt,
            active: progress.active,
            ...(progress.maxAttempts !== undefined ? { maxAttempts: progress.maxAttempts } : {}),
            ...(progress.delayMs !== undefined ? { delayMs: progress.delayMs } : {}),
          },
        );
        publish();
      },
      reportToolPreparing(progress) {
        const current = checkpoints.get(run.id);
        if (!current || isTerminal(current.status) || current.status === 'cancelling')
          return activeToolPreparing.delete(run.id);
        activeToolPreparing.set(run.id, progress);
        const ev: RunEventRecord = {
          runId: run.id,
          seq: current.lastSeq,
          type: 'tool_preparing',
          payload: buildToolPreparingPayload(progress),
        };
        emitEvent(ev, current, 'Run tool_preparing event listener failed');
      },
      archiveInterimText,
      resetStreamText: () => clearStreamText(false),
      recordStep(step) {
        activeToolPreparing.delete(run.id);
        const current = checkpoints.get(run.id);
        if (!current || isTerminal(current.status)) return;
        const existing = current.steps ?? [];
        const index = existing.findIndex((entry) => entry.id === step.id);
        // Skip redundant stream text clearing for in-place progress ticks on an already-running step.
        if (step.status === 'running' && (index < 0 || existing[index]?.status !== 'running')) {
          clearStreamText(true, undefined, { toolName: step.name });
        }
        const prevTotal = current.totalStepCount ?? existing.length;
        const totalStepCount = index >= 0 ? prevTotal : prevTotal + 1;
        const steps =
          index >= 0 ? existing.map((entry, i) => (i === index ? step : entry)) : [...existing.slice(-119), step];
        checkpoints.update(
          run.id,
          step.status === 'running' ? 'tool_start' : 'tool_end',
          { steps, totalStepCount },
          buildRunStepEventPayload(step),
        );
        if (step.status === 'failed' || step.status === 'unknown') {
          const { id: stepId, label, error, errorDetail } = step;
          const errRef = error ? buildErrorRef(error, 'tool') : undefined;
          const data = errorDetail ? { stepId, label, error, errorDetail } : { stepId, label, error };
          runLog.warn(`Tool step ${step.status}: ${step.name}`, data, { runId: run.id, toolCallId: stepId, errRef });
        } else if (step.status === 'running') {
          const meta = { runId: run.id, toolCallId: step.id };
          runLog.debug(`Tool step started: ${step.name}`, { stepId: step.id, label: step.label }, meta);
        }
        publish();
      },
      recordDagSteps(stepResults) {
        const current = checkpoints.get(run.id);
        if (!current || isTerminal(current.status)) return;
        const safeSteps = mask.maskStructuredData(stepResults);
        checkpoints.update(
          run.id,
          'dag_steps',
          { result: { ...current.result, stepResults: safeSteps } },
          { stepResults: safeSteps },
        );
        publish();
      },
      recordUiBlock(block) {
        const current = checkpoints.get(run.id);
        if (!current || isTerminal(current.status)) return;
        const existing = current.uiBlocks ?? [];
        const index = existing.findIndex((entry) => entry.id === block.id);
        const uiBlocks =
          index >= 0 ? existing.map((entry, i) => (i === index ? block : entry)) : [...existing.slice(-11), block];
        checkpoints.update(
          run.id,
          'ui_block',
          { uiBlocks },
          {
            blockId: block.id,
            kind: block.kind,
            ...(block.kind === 'image_generation' || block.kind === 'mobile_actions' ? { block } : {}),
          },
        );
        publish();
      },
      stageGeneratedImage: domains.stageRunAttachment
        ? (p) => domains.stageRunAttachment!(checkpoints.get(run.id) ?? run, p)
        : undefined,
      spillToolOutput: domains.spillRunToolOutput
        ? (toolName, rawText) => domains.spillRunToolOutput!(run.id, toolName, rawText)
        : undefined,
      ask,
      approveNativeTool: domains.approveNativeTool
        ? (d, opts) => domains.approveNativeTool!(execution, d, opts)
        : undefined,
      trackWorkBranch: (fn) => coordinator.trackWorkBranch(run.id, item, fn, publish),
      callTool(attemptId, callId, name, input, options) {
        activeToolPreparing.delete(run.id);
        if (signal.aborted || options?.signal?.aborted || isPaused() || isEnding())
          throw new HostError('EXECUTION_CANCELLED');
        clearStreamText(true, undefined, { toolName: name, input });
        validateRule(run.request, run.id);
        try {
          domains.validatePrepared?.(checkpoints.get(run.id)!, execution.prepared, { toolName: name, input });
        } catch (cause) {
          const error = cause instanceof HostError ? cause : new HostError('TOOL_EXECUTION_FAILED');
          if (error.code !== 'EXECUTION_CANCELLED' && error.code !== 'RUN_CANCELLED') {
            const detailToolName =
              typeof error.details?.toolName === 'string' && error.details.toolName.trim()
                ? error.details.toolName.trim()
                : undefined;
            const effectiveName =
              detailToolName ??
              (name === 'tool_call' && typeof input?.name === 'string' && input.name.trim()
                ? input.name.trim()
                : name === 'invoke_flow_tool' && typeof input?.toolName === 'string' && input.toolName.trim()
                  ? input.toolName.trim()
                  : name);
            const errorDetail = formatToolStepErrorDetail(error);
            const ts = now();
            execution.recordStep?.({
              id: `precheck:${attemptId}:${callId}`,
              kind: 'tool',
              name: effectiveName,
              label: effectiveName,
              startedAt: ts,
              endedAt: ts,
              status: 'failed',
              error: error.code,
              ...(errorDetail ? { errorDetail } : {}),
            });
          }
          throw cause;
        }
        if (catchUp && name !== 'read_file') throw new HostError('READ_ONLY_TOOL_REQUIRED');
        return domains.callTool(execution, attemptId, callId, name, input, options);
      },
    };

    const allowAutoContinue =
      !catchUp &&
      (run.request.origin?.continueUntilDone === true ||
        (run.request.executor.kind === 'flow' &&
          run.request.origin?.disableAutoContinue !== true &&
          prepared.metadata?.allowAutoContinue === true));
    const continuationTracker = allowAutoContinue ? new PlanContinuationTracker() : undefined;
    let turnToolCalls = 0;
    const origCallTool = execution.callTool;
    execution.callTool = (attemptId, callId, name, input, options) => {
      turnToolCalls += 1;
      return origCallTool(attemptId, callId, name, input, options);
    };

    const useDagRunner =
      run.request.executor.kind === 'flow' &&
      prepared.metadata?.executionMode === 'dag' &&
      typeof domains.executeDagFlow === 'function';
    if (useDagRunner) {
      const currentBeforeDag = checkpoints.get(run.id);
      if (currentBeforeDag && !isTerminal(currentBeforeDag.status) && currentBeforeDag.startedAt === undefined) {
        const startedAt = now();
        checkpoints.update(
          run.id,
          'started',
          { status: 'running', startedAt },
          { status: 'running', runStatus: 'running', startedAt },
        );
        publish();
      }
    }
    let result = useDagRunner
      ? await domains.executeDagFlow!(execution, (subExecution) => models.execute(subExecution))
      : await models.execute(execution);
    let continuationLimitReached = false;
    while (
      !useDagRunner &&
      continuationTracker &&
      !signal.aborted &&
      !isInDoubt(run.id) &&
      (result.status ?? 'succeeded') === 'succeeded'
    ) {
      const answerText = (result.text ?? checkpoints.get(run.id)?.text ?? '').trim();
      const decision = continuationTracker.evaluate({
        answerText,
        worked: turnToolCalls > 0,
      });
      if (decision.action !== 'continue') {
        if (decision.reason === 'continuation_limit') continuationLimitReached = true;
        break;
      }
      turnToolCalls = 0;
      // Archive previous turn's interim answer into stepNotes before starting the continuation turn
      // so live streaming deltas never glue onto the prior turn and prior narration is preserved.
      archiveInterimText(answerText);
      // Mutate messages in place so `execution.prepared` keeps its object identity for tool-index lookups.
      execution.prepared.messages = [
        ...execution.prepared.messages,
        { role: 'assistant', content: answerText },
        { role: 'user', content: decision.prompt },
      ];
      result = await models.execute(execution);
    }
    if (continuationLimitReached) {
      result = {
        ...result,
        data: {
          ...(result.data ?? {}),
          continuationLimitReached: true,
          continuationCount: continuationTracker?.count,
        },
      };
    }
    flush(true);
    settlement.settleExecutionSuccess({
      run,
      prepared: execution.prepared,
      signal,
      result,
      lastArchivedNarration,
      mask,
      buildTiming,
    });
  } catch (error) {
    flush(true);
    settlement.settleExecutionError({
      run,
      prepared,
      signal,
      error,
      buildTiming,
    });
  }
}
