import { ACTIVE_RUN_STATUSES, extractAttentionPresentation } from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../shared/host';
import type { OverlayActionableItem, OverlayActiveRunSummary, OverlayRiskLevel } from '../../shared/overlay';
import { STORE_TABLES } from '../../shared/store-tables';

const DEFAULT_MAX_ACTIVE_RUNS = 6;
const DEFAULT_MAX_ACTIONABLE = 8;

type StoredAttentionRow = Item & {
  version?: number;
  runId?: string;
  kind?: string;
  status?: string;
  details?: Data;
  createdAt?: number;
  expiresAt?: number;
};

type StoredRunWithSteps = Run & {
  steps?: Array<{ label?: string; summary?: string; title?: string; toolName?: string; status?: string }>;
  progressNote?: string;
  pendingSwitchOffer?: {
    id?: string;
    title?: string;
    reason?: string;
    targetLabel?: string;
  };
};

function clipText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function resolveRunRoute(run: Run | undefined): string {
  if (!run) return 'inbox';
  if (run.request.trigger === 'group_message' && run.request.target.groupChatId) {
    return run.request.target.groupSessionId
      ? `groups/${run.request.target.groupChatId}/${run.request.target.groupSessionId}`
      : `groups/${run.request.target.groupChatId}`;
  }
  if (run.request.executor.kind === 'flow') {
    return `flows/${run.request.executor.id}/runs/${run.id}`;
  }
  if (run.request.target.sessionId) {
    return `bots/${run.request.executor.id}/${run.request.target.sessionId}`;
  }
  return `bots/${run.request.executor.id}`;
}

function resolveRunStepSummary(run: StoredRunWithSteps): string | undefined {
  if (Array.isArray(run.steps) && run.steps.length > 0) {
    const latest = run.steps[run.steps.length - 1];
    const fromStep =
      clipText(latest?.summary, 96) ??
      clipText(latest?.label, 96) ??
      clipText(latest?.title, 96) ??
      clipText(latest?.toolName, 96);
    if (fromStep) return fromStep;
  }
  if (typeof run.progressNote === 'string') {
    const fromProgress = clipText(run.progressNote, 96);
    if (fromProgress) return fromProgress;
  }
  if (run.status === 'waiting_approval') return 'Waiting for approval';
  if (run.status === 'waiting_input') return 'Waiting for input';
  if (run.status === 'queued') return 'Queued';
  return clipText(run.text, 96);
}

function resolveAttentionRiskLevel(att: StoredAttentionRow): OverlayRiskLevel {
  const details = att.details && typeof att.details === 'object' ? att.details : undefined;
  if (!details) return 'medium';
  if (details.secretHandoff === true || details.ephemeralPrivacy === true || details.hasSecretQuestion === true) {
    return 'high';
  }
  const pres = extractAttentionPresentation(details);
  if (pres?.risk?.level === 'high' || pres?.risk?.level === 'medium' || pres?.risk?.level === 'low') {
    return pres.risk.level;
  }
  const rawRisk = typeof details.riskLevel === 'string' ? details.riskLevel.toLowerCase() : '';
  if (rawRisk === 'high' || rawRisk === 'critical') return 'high';
  if (rawRisk === 'low') return 'low';
  if (att.kind === 'input' || details.type === 'browser_handoff') return 'medium';
  return 'medium';
}

function resolveAttentionCopy(att: StoredAttentionRow): { title: string; subtitle?: string } {
  const details = att.details && typeof att.details === 'object' ? att.details : {};
  const pres = extractAttentionPresentation(details);
  const title =
    clipText(pres?.intentTitle?.fallback, 80) ??
    clipText(details.title, 80) ??
    clipText(details.summary, 80) ??
    clipText(details.toolLabel, 80) ??
    clipText(details.toolName, 80) ??
    (att.kind === 'input' ? 'Input needed' : 'Approval required');
  const subtitle =
    clipText(pres?.targetLabel, 96) ??
    clipText(details.question, 96) ??
    clipText(details.target, 96) ??
    clipText(details.command, 96);
  return { title, ...(subtitle && subtitle !== title ? { subtitle } : {}) };
}

export interface OverlayStatusProjection {
  activeRunSummaries: OverlayActiveRunSummary[];
  actionableItems: OverlayActionableItem[];
}

/**
 * Builds lightweight bounded projections for the Top Status Island and Tray
 * directly from SQLite store state with zero extra polling.
 */
export function buildOverlayStatusProjection(
  store: Store,
  options: { maxRuns?: number; maxActionable?: number; nowMs?: number } = {},
): OverlayStatusProjection {
  const maxRuns = options.maxRuns ?? DEFAULT_MAX_ACTIVE_RUNS;
  const maxActionable = options.maxActionable ?? DEFAULT_MAX_ACTIONABLE;
  const nowMs = options.nowMs ?? Date.now();

  const botNames = new Map<string, string>();
  for (const bot of store.list(STORE_TABLES.bots)) {
    botNames.set(bot.id, clipText(bot.name, 48) ?? bot.id);
  }
  const flowNames = new Map<string, string>();
  for (const flow of store.list(STORE_TABLES.flows)) {
    flowNames.set(flow.id, clipText(flow.name, 48) ?? flow.id);
  }

  const allRuns = store.list(STORE_TABLES.runs) as StoredRunWithSteps[];
  const runsById = new Map<string, StoredRunWithSteps>();
  const activeRuns: StoredRunWithSteps[] = [];
  for (const run of allRuns) {
    runsById.set(run.id, run);
    if (ACTIVE_RUN_STATUSES.has(run.status)) {
      activeRuns.push(run);
    }
  }
  activeRuns.sort((a, b) => (b.startedAt ?? b.createdAt ?? 0) - (a.startedAt ?? a.createdAt ?? 0));

  const activeRunSummaries: OverlayActiveRunSummary[] = activeRuns.slice(0, maxRuns).map((run) => {
    const kind = run.request.executor.kind === 'flow' ? 'flow' : 'bot';
    const executorId = run.request.executor.id;
    const executorName = (kind === 'flow' ? flowNames.get(executorId) : botNames.get(executorId)) ?? executorId;
    const stepSummary = resolveRunStepSummary(run);
    const sessionId = run.request.target.sessionId;
    return {
      runId: run.id,
      executorKind: kind,
      executorId,
      executorName,
      ...(sessionId ? { sessionId } : {}),
      ...(stepSummary ? { stepSummary } : {}),
      startedAt: run.startedAt ?? run.createdAt ?? nowMs,
    };
  });

  const actionableItems: OverlayActionableItem[] = [];
  const pendingAttentions = (store.list(STORE_TABLES.attention_requests) as StoredAttentionRow[])
    .filter((att) => att.status === 'pending' && (att.expiresAt === undefined || att.expiresAt > nowMs))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

  for (const att of pendingAttentions) {
    if (actionableItems.length >= maxActionable) break;
    const run = typeof att.runId === 'string' ? runsById.get(att.runId) : undefined;
    const isBrowserHandoff = att.details?.type === 'browser_handoff';
    const kind = isBrowserHandoff
      ? 'browser_handoff'
      : att.kind === 'approval'
        ? 'attention_approval'
        : 'attention_input';
    const copy = resolveAttentionCopy(att);
    const riskLevel = resolveAttentionRiskLevel(att);
    const executorKind = run?.request.executor.kind;
    const executorId = run?.request.executor.id;
    const sessionId = run?.request.target.sessionId;
    actionableItems.push({
      id: `att:${att.id}`,
      kind,
      title: copy.title,
      ...(copy.subtitle ? { subtitle: copy.subtitle } : {}),
      riskLevel,
      ...(executorKind === 'bot' && executorId ? { botId: executorId } : {}),
      ...(executorKind === 'flow' && executorId ? { flowId: executorId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(run ? { runId: run.id } : typeof att.runId === 'string' ? { runId: att.runId } : {}),
      approvalId: att.id,
      ...(typeof att.version === 'number' ? { expectedVersion: att.version } : {}),
      route: resolveRunRoute(run),
    });
  }

  for (const run of activeRuns) {
    if (actionableItems.length >= maxActionable) break;
    const offer = run.pendingSwitchOffer;
    if (!offer || typeof offer !== 'object') continue;
    const executorKind = run.request.executor.kind;
    const executorId = run.request.executor.id;
    actionableItems.push({
      id: `switch:${offer.id ?? run.id}`,
      kind: 'model_switch_offer',
      title: clipText(offer.title, 80) ?? 'Model switch suggested',
      ...(clipText(offer.reason ?? offer.targetLabel, 96)
        ? { subtitle: clipText(offer.reason ?? offer.targetLabel, 96) }
        : {}),
      riskLevel: 'high',
      ...(executorKind === 'bot' ? { botId: executorId } : { flowId: executorId }),
      ...(run.request.target.sessionId ? { sessionId: run.request.target.sessionId } : {}),
      runId: run.id,
      route: resolveRunRoute(run),
    });
  }

  return { activeRunSummaries, actionableItems };
}
