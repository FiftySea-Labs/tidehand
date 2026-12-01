export const DEFAULT_MAX_CONTINUATIONS = 30;
export const DEFAULT_MAX_IDLE_TURNS = 3;

export type ContinuationDecision =
  | { action: 'stop'; reason: 'done' | 'user_confirmation_required' | 'idle_limit' | 'continuation_limit' }
  | { action: 'continue'; kind: 'open_plan' | 'premature_stop'; prompt: string; continuationCount: number };

const EXTERNAL_SIDE_EFFECT_RE = new RegExp(
  [
    '\\b(delete|remove|drop|truncate|destroy|purge|send|email|post|publish|deploy|push|merge|buy|purchase|pay|payment|charge|transfer|sign[ -]?in|log[ -]?in|password|otp|2fa|captcha|credential|api[ -]?key)\\b',
    '(删除|清空|移除|外发|发送邮件|发消息|发布|部署|推送|合并|付款|支付|购买|转账|登录|验证码|密码|密钥|授权确认)',
  ].join('|'),
  'iu',
);

const PREMATURE_STOP_PATTERNS: readonly RegExp[] = [
  /\b(shall|should|would you like me to|want me to)\s+(i\s+)?(continue|proceed|go on|keep going|do the next|move on to)\b/i,
  /\b(let me now|next,? i(?:'ll| will)|i(?:'m| am) going to|moving on to the next)\b/i,
  /\b(ready for the next step|let me know if you(?:'d| would) like me to continue)\b/i,
  /(要不要我继续|是否继续|需要我继续|接下来我将|现在我来|如需继续请告诉我|是否推进下一步)/u,
];

/**
 * Returns true when an assistant answer is asking the user about an irreversible,
 * external side effect, credential, or missing user-only decision.
 */
export function hasExternalSideEffectQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const tail = trimmed.slice(-600);
  const asksUser =
    /[?？]/.test(tail) || /(请确认|需要您|请提供|please confirm|please provide|do you want)/iu.test(tail);
  return asksUser && EXTERNAL_SIDE_EFFECT_RE.test(tail);
}

/**
 * Detects polite mid-task pauses where an agent stops early and asks whether to keep going
 * or announces its next step without actually taking it.
 */
export function detectPrematureStop(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const tail = trimmed.slice(-500);
  return PREMATURE_STOP_PATTERNS.some((re) => re.test(tail));
}

export interface ContinuationTurnInput {
  answerText: string;
  worked: boolean;
  openPlanSteps?: number;
}

/**
 * Progress-aware long-task continuation tracker.
 * Continues up to `maxContinuations` (default 30) while the agent keeps making
 * observable progress, stops immediately on user-confirmation boundaries,
 * and halts after `maxIdleTurns` (default 3) consecutive turns without progress.
 */
export class PlanContinuationTracker {
  private continuations = 0;
  private idleTurns = 0;
  private lastAnswer = '';
  private lastOpenSteps: number | undefined;
  private readonly maxContinuations: number;
  private readonly maxIdleTurns: number;

  constructor(options?: { maxContinuations?: number; maxIdleTurns?: number }) {
    this.maxContinuations = Math.max(1, options?.maxContinuations ?? DEFAULT_MAX_CONTINUATIONS);
    this.maxIdleTurns = Math.max(1, options?.maxIdleTurns ?? DEFAULT_MAX_IDLE_TURNS);
  }

  get count(): number {
    return this.continuations;
  }

  get consecutiveIdleTurns(): number {
    return this.idleTurns;
  }

  evaluate(turn: ContinuationTurnInput): ContinuationDecision {
    const answer = turn.answerText.trim();

    // Hard safety boundary: never auto-continue past external side-effect or credential questions.
    if (hasExternalSideEffectQuestion(answer)) {
      return { action: 'stop', reason: 'user_confirmation_required' };
    }

    const hasOpenPlan = typeof turn.openPlanSteps === 'number' && turn.openPlanSteps > 0;
    const premature = detectPrematureStop(answer);

    if (!hasOpenPlan && !premature) {
      return { action: 'stop', reason: 'done' };
    }

    const stepsMoved =
      typeof turn.openPlanSteps === 'number' &&
      this.lastOpenSteps !== undefined &&
      turn.openPlanSteps !== this.lastOpenSteps;
    const answerChanged = answer !== this.lastAnswer;
    const madeProgress = stepsMoved || (turn.worked && answerChanged);

    if (this.continuations > 0) {
      if (madeProgress) {
        this.idleTurns = 0;
      } else {
        this.idleTurns += 1;
      }
    }

    this.lastAnswer = answer;
    this.lastOpenSteps = turn.openPlanSteps;

    if (this.idleTurns >= this.maxIdleTurns) {
      return { action: 'stop', reason: 'idle_limit' };
    }
    if (this.continuations >= this.maxContinuations) {
      return { action: 'stop', reason: 'continuation_limit' };
    }

    this.continuations += 1;
    if (hasOpenPlan) {
      return {
        action: 'continue',
        kind: 'open_plan',
        continuationCount: this.continuations,
        prompt:
          'Continue executing the remaining unfinished steps of your plan directly until the request is complete. Only stop early if you hit a destructive action, external side effect, or missing user-only input.',
      };
    }

    return {
      action: 'continue',
      kind: 'premature_stop',
      continuationCount: this.continuations,
      prompt:
        'Do not pause to ask whether to proceed for routine steps. Continue directly until the full request is finished, and keep the final reply concise.',
    };
  }
}
