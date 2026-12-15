import type {
  OverlayActionableItem,
  OverlayActiveRunSummary,
  OverlayEntityIdentity,
  OverlayStateSnapshot,
} from '../../../shared/overlay';

export type CollapsedIslandTone = 'running' | 'attention' | 'high' | 'completed' | 'failed' | 'idle';

export interface CollapsedIslandViewModel {
  mode: 'attention' | 'run' | 'completion' | 'idle';
  tone: CollapsedIslandTone;
  entity?: OverlayEntityIdentity;
  entityName?: string;
  detail: string;
  route?: string;
  /** Live start timestamp for BOT/Group elapsed display (`tabular-nums`). */
  startedAt?: number;
  /** Determinate Flow step progress (`stepCompleted / stepTotal`). */
  progressRatio?: string;
  progressPercent?: number;
  /** Compact amber count badge when pending actionable items exist. */
  attentionBadge?: number;
  /** Extra concurrent task count suffix (`+N`) when multiple tasks are active. */
  extraCount?: number;
}

/**
 * Formats an elapsed duration in compact `tabular-nums` notation (`0:12`, `2:08`, `14m`, `1h`).
 */
export function formatIslandElapsed(startedAtMs: number, nowMs = Date.now()): string {
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (sec < 3600) {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${mins}:${rem < 10 ? '0' : ''}${rem}`;
  }
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

function resolvePrimaryActionable(items: readonly OverlayActionableItem[]): OverlayActionableItem | undefined {
  if (items.length === 0) return undefined;
  return items.find((item) => item.riskLevel === 'high') ?? items[0];
}

function resolvePrimaryRun(runs: readonly OverlayActiveRunSummary[]): OverlayActiveRunSummary | undefined {
  return runs[0];
}

/**
 * Computes the single-line, high-signal collapsed pill presentation without
 * redundant `"1 running"` prefixes or raw protocol strings.
 */
export function resolveCollapsedIslandViewModel(
  state: OverlayStateSnapshot,
  idleLabel: string,
): CollapsedIslandViewModel {
  const primaryAction = resolvePrimaryActionable(state.actionableItems);
  if (primaryAction) {
    const isHigh = primaryAction.riskLevel === 'high';
    const extraRuns = state.activeRunCount > 0 ? state.activeRunCount : undefined;
    return {
      mode: 'attention',
      tone: isHigh ? 'high' : 'attention',
      entity: primaryAction.entity,
      entityName: primaryAction.entity?.name,
      detail: primaryAction.title,
      route: primaryAction.route,
      attentionBadge: state.actionableCount > 1 ? state.actionableCount : undefined,
      extraCount: extraRuns,
    };
  }

  const primaryRun = resolvePrimaryRun(state.activeRunSummaries);
  if (primaryRun) {
    const entity: OverlayEntityIdentity = primaryRun.identity ?? {
      kind: primaryRun.executorKind,
      id: primaryRun.executorId,
      name: primaryRun.executorName,
    };
    const isDeterminate =
      primaryRun.progressMode === 'determinate' && typeof primaryRun.stepTotal === 'number' && primaryRun.stepTotal > 0;
    const stepTotal = isDeterminate ? primaryRun.stepTotal! : 0;
    const stepCompleted = isDeterminate ? Math.min(stepTotal, Math.max(0, primaryRun.stepCompleted ?? 0)) : 0;
    const progressPercent = isDeterminate ? Math.round((stepCompleted / stepTotal) * 100) : undefined;
    const extraCount = state.activeRunCount > 1 ? state.activeRunCount - 1 : undefined;
    return {
      mode: 'run',
      tone: 'running',
      entity,
      entityName: entity.name,
      detail: primaryRun.detail || primaryRun.stepSummary || primaryRun.phaseLabel || '',
      route: primaryRun.route,
      startedAt: isDeterminate ? undefined : primaryRun.startedAt,
      progressRatio: isDeterminate ? `${stepCompleted}/${stepTotal}` : undefined,
      progressPercent,
      extraCount,
    };
  }

  if (state.recentCompletion) {
    const rec = state.recentCompletion;
    return {
      mode: 'completion',
      tone: rec.status === 'failed' ? 'failed' : 'completed',
      entity: rec.identity,
      entityName: rec.identity.name,
      detail: rec.detail,
      route: rec.route,
    };
  }

  return {
    mode: 'idle',
    tone: 'idle',
    detail: idleLabel,
  };
}
