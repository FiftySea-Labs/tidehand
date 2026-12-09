import { createLogger } from '../diagnostics/logger';
import {
  captureEvidence,
  type ToolLoopEvidence,
  type ToolLoopGuard,
  type ToolLoopGuardVerdict,
} from './tool-loop-guard';

const monitorLog = createLogger('models:tool-loop-monitor', { stream: 'runtime' });

export type HardToolLoopVerdict = Extract<ToolLoopGuardVerdict, { kind: 'hard' }>;

export interface ToolLoopReviewRequest {
  sessionId: string;
  modelId: string;
  userGoal?: string;
  assistantExplanation?: string;
  verdict: Pick<HardToolLoopVerdict, 'reason' | 'count' | 'toolName'>;
  evidence: readonly ToolLoopEvidence[];
}

export type ToolLoopReviewDecision = 'continue' | 'stop';

export type ToolLoopReviewer = (
  request: ToolLoopReviewRequest,
  opts: { signal: AbortSignal },
) => Promise<ToolLoopReviewDecision | 'no_candidate' | 'request_failed' | 'unparseable' | 'timeout'>;

const REVIEW_TIMEOUT_MS = 20_000;
const MAX_REVIEWS_PER_TURN = 3;
const REVIEW_GRACE_RESULTS = 20;

export interface ToolLoopReviewBudget {
  used: number;
}

export interface ToolLoopMonitorOptions {
  reviewer?: ToolLoopReviewer;
  reviewBudget?: ToolLoopReviewBudget;
  reviewTimeoutMs?: number;
  maxReviewsPerTurn?: number;
  graceResults?: number;
  context: () => Pick<ToolLoopReviewRequest, 'sessionId' | 'modelId' | 'userGoal'>;
  onReviewedStop: (verdict: HardToolLoopVerdict) => void;
}

/**
 * Tier-2 coordinator around `ToolLoopGuard`:
 * - Immediately stops on `verdict.final === true` (e.g. long-window read-only spinning or 30x hard streak).
 * - Launches at most one non-blocking asynchronous review per suspect pattern (capped at 3/turn).
 * - Cancels stale reviews automatically when a subsequent call leaves the suspect pattern.
 * - Defaults conservatively to `continue` + 20-result grace on uncertainty, timeout, or missing reviewer.
 */
export class ToolLoopMonitor {
  private review: AbortController | null = null;
  private reviewedPattern: ReadonlySet<string> | null = null;
  private reviewingInvalidArgs = false;
  private readonly budget: ToolLoopReviewBudget;
  private readonly reviewTimeoutMs: number;
  private readonly maxReviewsPerTurn: number;
  private readonly graceResults: number;
  private assistantExplanation = '';
  private explanationBeforeTool = false;

  constructor(
    private readonly guard: ToolLoopGuard,
    private readonly opts: ToolLoopMonitorOptions,
  ) {
    this.budget = opts.reviewBudget ?? { used: 0 };
    this.reviewTimeoutMs = opts.reviewTimeoutMs ?? REVIEW_TIMEOUT_MS;
    this.maxReviewsPerTurn = opts.maxReviewsPerTurn ?? MAX_REVIEWS_PER_TURN;
    this.graceResults = opts.graceResults ?? REVIEW_GRACE_RESULTS;
  }

  onToolUse(toolUseId: string, toolName: unknown, input: unknown): void {
    this.guard.onToolUse(toolUseId, toolName, input);
    this.explanationBeforeTool = true;
  }

  onAssistantText(text: string, isFinal = false): void {
    if (!text && !isFinal) return;
    if (this.explanationBeforeTool || isFinal) this.assistantExplanation = '';
    this.explanationBeforeTool = false;
    this.assistantExplanation = (this.assistantExplanation + text).slice(0, 4_001);
  }

  onToolResult(
    toolUseId: string,
    output: string | null,
    isError = false,
    toolResultBatchId?: string,
  ): ToolLoopGuardVerdict {
    const verdict = this.guard.onToolResult(toolUseId, output, isError, toolResultBatchId);
    if (
      this.review &&
      this.guard.lastResultObserved &&
      (verdict.kind !== 'hard' ||
        this.reviewingInvalidArgs !== Boolean(verdict.repeatedInvalidArgs) ||
        !this.reviewedPattern?.has(this.guard.lastResultCallFingerprint ?? ''))
    ) {
      this.cancelReview();
    }
    if (verdict.kind !== 'hard') return verdict;
    if (verdict.final) {
      this.cancelReview();
      return verdict;
    }
    if (this.review) return { kind: 'ok' };
    if (!this.opts.reviewer || this.budget.used >= this.maxReviewsPerTurn) {
      const stop =
        Boolean(verdict.repeatedInvalidArgs) && !this.guard.hasPendingCallOutside(this.guard.lastSuspectPattern);
      this.logDecision(verdict, this.opts.reviewer ? 'budget_exhausted' : 'no_reviewer', stop ? 'stop' : 'continue');
      if (stop) return verdict;
      this.guard.acceptCurrentPattern(this.graceResults);
      return { kind: 'ok' };
    }
    this.startReview(verdict, this.opts.reviewer);
    return { kind: 'ok' };
  }

  resetTurn(): void {
    this.cancelReview();
    this.budget.used = 0;
    this.guard.resetTurn();
    this.assistantExplanation = '';
    this.explanationBeforeTool = false;
  }

  dispose(): void {
    this.cancelReview();
  }

  private cancelReview(): void {
    this.review?.abort();
    this.review = null;
    this.reviewedPattern = null;
  }

  private logDecision(verdict: HardToolLoopVerdict, outcome: string, decision: ToolLoopReviewDecision): void {
    const skipped = outcome === 'budget_exhausted' || outcome === 'no_reviewer';
    monitorLog.info(skipped ? 'Tool loop review skipped' : 'Tool loop review settled', {
      outcome,
      decision,
      timedOut: outcome === 'timeout',
      reason: verdict.reason,
      count: verdict.count,
      toolName: verdict.toolName,
    });
  }

  private startReview(verdict: HardToolLoopVerdict, reviewer: ToolLoopReviewer): void {
    const controller = new AbortController();
    this.review = controller;
    this.reviewingInvalidArgs = Boolean(verdict.repeatedInvalidArgs);
    this.reviewedPattern = this.guard.lastSuspectPattern;
    this.budget.used += 1;
    const request: ToolLoopReviewRequest = {
      ...this.opts.context(),
      assistantExplanation: captureEvidence(this.assistantExplanation),
      verdict: { reason: verdict.reason, count: verdict.count, toolName: verdict.toolName },
      evidence: this.guard.recentEvidence(),
    };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.reviewTimeoutMs);
      timer.unref?.();
    });
    void Promise.race([
      (async () => reviewer(request, { signal: controller.signal }))().catch(() => 'request_failed' as const),
      timeout,
    ]).then((outcome) => {
      if (timer) clearTimeout(timer);
      if (this.review !== controller) return;
      const pattern = this.reviewedPattern;
      this.review = null;
      this.reviewedPattern = null;
      controller.abort();
      if (pattern && this.guard.hasPendingCallOutside(pattern)) {
        monitorLog.info('Tool loop review discarded: pattern replaced by an in-flight call', {
          reason: verdict.reason,
        });
        return;
      }
      const fromModel = outcome === 'stop' || outcome === 'continue';
      const decision: ToolLoopReviewDecision =
        outcome === 'stop' || (!fromModel && verdict.repeatedInvalidArgs) ? 'stop' : 'continue';
      this.logDecision(verdict, fromModel ? 'reviewer' : outcome, decision);
      if (decision === 'continue') {
        this.guard.acceptCurrentPattern(this.graceResults);
        return;
      }
      try {
        this.opts.onReviewedStop(verdict);
      } catch (error) {
        monitorLog.warn('Tool loop reviewed stop handler threw', { error: String(error) });
      }
    });
  }
}
