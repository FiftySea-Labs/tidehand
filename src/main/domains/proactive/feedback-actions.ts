/**
 * Feedback action handler (`proactive.feedbackAction`) for Initiative, Watchers,
 * Webhooks, and Schedules: handles one-click proposal execution (`act`), ignore-decay
 * (`dismiss`), rhythm/cooldown throttling (`throttle`), and targeted pause (`pause`).
 */

import {
  cadenceToRhythm,
  normalizeProactiveFeedbackBlock,
  stepDownCadence,
  type ProactiveFeedbackUiBlock,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { Bots, Message } from '../bots';
import { text } from '../common';
import type { ProactiveConfigRecord, ProactiveFeedbackStatsRecord } from '../proactive';
import { pruneOpenLoops } from './helpers';

const IGNORE_STREAK_THRESHOLD = 3;

export interface FeedbackActionDeps {
  store: Store;
  bots: Bots;
  nowFn: () => number;
  proactiveConfigsTable: string;
  feedbackStatsTable: string;
  getConfig: (botId: string) => ProactiveConfigRecord;
  computeNextWake: (cfg: ProactiveConfigRecord, nowMs: number) => number | undefined;
  appendSystemChatNotice: (
    botId: string,
    sessionId: string,
    messageText: string,
    uiBlocks?: undefined,
    systemNotice?: { code: string; params?: Record<string, string | number> },
  ) => void;
  onWatcherToggled?: (watcherId: string, enabled: boolean) => void;
  onScheduleChanged?: (scheduleId: string) => void;
  onSessionChanged?: (botId: string, sessionId: string) => void;
}

export function handleProactiveFeedbackAction(deps: FeedbackActionDeps, input: Data) {
  const { store, bots, nowFn, proactiveConfigsTable, feedbackStatsTable, getConfig, computeNextWake } = deps;
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  const messageId = text(input.messageId, 'messageId', 200);
  const blockId = text(input.blockId, 'blockId', 200);
  const action = text(input.action, 'action', 40);
  bots.active(botId);
  bots.getSession(botId, sessionId, true);

  const msg = store.get<Message>(STORE_TABLES.messages, messageId);
  if (!msg || msg.botId !== botId || msg.sessionId !== sessionId) {
    throw new HostError('PROACTIVE_FEEDBACK_NOT_FOUND');
  }
  const targetBlock = msg.uiBlocks?.find(
    (b): b is ProactiveFeedbackUiBlock => b.kind === 'proactive_feedback' && b.id === blockId,
  );
  if (!targetBlock) throw new HostError('PROACTIVE_FEEDBACK_NOT_FOUND');

  const statsKey = `${botId}:${targetBlock.sourceKey}`;
  const nowMs = nowFn();
  const prevStats = store.get<ProactiveFeedbackStatsRecord>(feedbackStatsTable, statsKey);

  const updateMessageBlockState = (
    nextState: ProactiveFeedbackUiBlock['feedbackState'],
    actedActionId?: string,
  ): ProactiveFeedbackUiBlock | undefined => {
    const freshMsg = store.get<Message>(STORE_TABLES.messages, messageId);
    if (
      !freshMsg ||
      freshMsg.botId !== botId ||
      freshMsg.sessionId !== sessionId ||
      !Array.isArray(freshMsg.uiBlocks)
    ) {
      return undefined;
    }
    let updatedBlock: ProactiveFeedbackUiBlock | undefined;
    const nextBlocks = freshMsg.uiBlocks.map((block) => {
      if (block.kind === 'proactive_feedback' && block.id === blockId) {
        const nextCandidate = {
          ...block,
          feedbackState: nextState,
          ...(nextState === 'acted' && actedActionId ? { actedActionId } : { actedActionId: undefined }),
        };
        const normalized = normalizeProactiveFeedbackBlock(nextCandidate);
        if (normalized) {
          updatedBlock = normalized;
          return normalized;
        }
      }
      return block;
    });
    if (updatedBlock) {
      store.put<Message>(STORE_TABLES.messages, { ...freshMsg, uiBlocks: nextBlocks });
      deps.onSessionChanged?.(botId, sessionId);
    }
    return updatedBlock;
  };

  const parseRuleId = (prefix: string): string | undefined => {
    if (!targetBlock.sourceKey.startsWith(`${prefix}:`)) return undefined;
    const rest = targetBlock.sourceKey.slice(prefix.length + 1).trim();
    return rest || undefined;
  };

  const applyThrottleForSource = (): { adjusted: 'throttled' | 'paused' | undefined; detail?: string } => {
    if (targetBlock.sourceKind === 'heartbeat') {
      return store.transaction(() => {
        const cfg = getConfig(botId);
        const nextCadence = stepDownCadence(cfg.cadence);
        if (nextCadence !== cfg.cadence) {
          const nextRhythm = cadenceToRhythm(nextCadence);
          const nextRec: ProactiveConfigRecord = {
            ...cfg,
            cadence: nextCadence,
            rhythm: nextRhythm,
            version: cfg.version + 1,
            updatedAt: nowMs,
          };
          nextRec.nextCheckAt = computeNextWake(nextRec, nowMs);
          store.put<ProactiveConfigRecord>(proactiveConfigsTable, nextRec);
          return { adjusted: 'throttled' as const, detail: nextCadence };
        }
        return { adjusted: undefined };
      });
    }
    if (targetBlock.sourceKind === 'watcher') {
      const watcherId = parseRuleId('watcher');
      const watcher = watcherId
        ? store.get<Item & { botId: string; cooldownSeconds: number; version: number; enabled: boolean }>(
            STORE_TABLES.workspace_watchers,
            watcherId,
          )
        : undefined;
      if (watcher && watcher.botId === botId && watcher.cooldownSeconds < 86_400) {
        const nextCooldown = Math.min(86_400, Math.max(60, watcher.cooldownSeconds * 2));
        store.put(STORE_TABLES.workspace_watchers, {
          ...watcher,
          cooldownSeconds: nextCooldown,
          version: watcher.version + 1,
          updatedAt: nowMs,
        });
        return { adjusted: 'throttled', detail: `${nextCooldown}s cooldown` };
      }
      return { adjusted: undefined };
    }
    if (targetBlock.sourceKind === 'webhook') {
      const webhookId = parseRuleId('webhook');
      const hook = webhookId
        ? store.get<
            Item & {
              target?: { kind?: string; id?: string };
              cooldownSeconds?: number;
              version: number;
              enabled: boolean;
            }
          >(STORE_TABLES.inbound_webhooks, webhookId)
        : undefined;
      if (hook && hook.target?.kind === 'bot' && hook.target.id === botId) {
        const currentCooldown = hook.cooldownSeconds ?? 300;
        if (currentCooldown < 86_400) {
          const nextCooldown = Math.min(86_400, Math.max(60, currentCooldown * 2));
          store.put(STORE_TABLES.inbound_webhooks, {
            ...hook,
            cooldownSeconds: nextCooldown,
            version: hook.version + 1,
            updatedAt: nowMs,
          });
          return { adjusted: 'throttled', detail: `${nextCooldown}s cooldown` };
        }
      }
      return { adjusted: undefined };
    }
    return { adjusted: undefined };
  };

  const applyPauseForSource = (): boolean => {
    if (targetBlock.sourceKind === 'heartbeat') {
      return store.transaction(() => {
        const cfg = getConfig(botId);
        const prefixedFocusId = parseRuleId('focus');
        const focusId =
          prefixedFocusId ??
          (cfg.checklistItems.some((i) => i.id === targetBlock.sourceKey) ? targetBlock.sourceKey : undefined);
        if (focusId) {
          const matchedItem = cfg.checklistItems.find((i) => i.id === focusId && i.enabled);
          if (!matchedItem) return false;
          const nextItems = cfg.checklistItems.map((i) =>
            i.id === focusId ? { ...i, enabled: false, pausedReason: 'USER_PAUSED', updatedAt: nowMs } : i,
          );
          const updated: ProactiveConfigRecord = {
            ...cfg,
            checklistItems: nextItems,
            version: cfg.version + 1,
            updatedAt: nowMs,
          };
          updated.nextCheckAt = computeNextWake(updated, nowMs);
          store.put<ProactiveConfigRecord>(proactiveConfigsTable, updated);
          return true;
        }
        const prefixedLoopId = parseRuleId('loop');
        const loopId =
          prefixedLoopId ??
          ((cfg.openLoops ?? []).some((l) => l.id === targetBlock.sourceKey) ? targetBlock.sourceKey : undefined);
        if (loopId) {
          const matchedLoop = (cfg.openLoops ?? []).find((l) => l.id === loopId && l.status === 'open');
          if (!matchedLoop) return false;
          const nextLoops = (cfg.openLoops ?? []).map((l) =>
            l.id === loopId ? { ...l, status: 'dismissed' as const, updatedAt: nowMs } : l,
          );
          const updated: ProactiveConfigRecord = {
            ...cfg,
            openLoops: pruneOpenLoops(nextLoops, nowMs),
            version: cfg.version + 1,
            updatedAt: nowMs,
          };
          updated.nextCheckAt = computeNextWake(updated, nowMs);
          store.put<ProactiveConfigRecord>(proactiveConfigsTable, updated);
          return true;
        }
        store.put<ProactiveConfigRecord>(proactiveConfigsTable, {
          ...cfg,
          enabled: false,
          bootstrapStatus: 'idle',
          bootstrapError: undefined,
          version: cfg.version + 1,
          nextCheckAt: undefined,
          updatedAt: nowMs,
        });
        return true;
      });
    }
    if (targetBlock.sourceKind === 'watcher') {
      const watcherId = parseRuleId('watcher');
      const watcher = watcherId
        ? store.get<Item & { botId: string; version: number; enabled: boolean }>(
            STORE_TABLES.workspace_watchers,
            watcherId,
          )
        : undefined;
      if (watcher && watcher.botId === botId) {
        store.put(STORE_TABLES.workspace_watchers, {
          ...watcher,
          enabled: false,
          pausedReason: 'USER_PAUSED',
          version: watcher.version + 1,
          updatedAt: nowMs,
        });
        deps.onWatcherToggled?.(watcher.id, false);
        return true;
      }
      return false;
    }
    if (targetBlock.sourceKind === 'webhook') {
      const webhookId = parseRuleId('webhook');
      const hook = webhookId
        ? store.get<Item & { target?: { kind?: string; id?: string }; version: number; enabled: boolean }>(
            STORE_TABLES.inbound_webhooks,
            webhookId,
          )
        : undefined;
      if (hook && hook.target?.kind === 'bot' && hook.target.id === botId) {
        store.put(STORE_TABLES.inbound_webhooks, {
          ...hook,
          enabled: false,
          pausedReason: 'USER_PAUSED',
          version: hook.version + 1,
          updatedAt: nowMs,
        });
        return true;
      }
      return false;
    }
    if (targetBlock.sourceKind === 'schedule') {
      const scheduleId = parseRuleId('schedule');
      const rule = scheduleId
        ? store.get<Item & { mode?: string; targetId?: string; version: number; enabled: boolean }>(
            STORE_TABLES.schedules,
            scheduleId,
          )
        : undefined;
      if (rule && rule.mode === 'bot' && rule.targetId === botId) {
        store.put(STORE_TABLES.schedules, {
          ...rule,
          enabled: false,
          version: rule.version + 1,
          updatedAt: nowMs,
        });
        deps.onScheduleChanged?.(rule.id);
        return true;
      }
      return false;
    }
    return false;
  };

  if (
    targetBlock.feedbackState === 'acted' ||
    (action === 'act' && (targetBlock.feedbackState === 'dismissed' || targetBlock.feedbackState === 'paused'))
  ) {
    return { ok: true, action, alreadySettled: true, feedbackState: targetBlock.feedbackState };
  }

  if (action === 'act') {
    const proposalActionId = text(input.actionId, 'actionId', 80);
    const proposal = targetBlock.actions.find((a) => a.id === proposalActionId);
    if (!proposal) throw new HostError('PROACTIVE_ACTION_NOT_FOUND');
    updateMessageBlockState('acted', proposal.id);
    store.put<ProactiveFeedbackStatsRecord>(feedbackStatsTable, {
      id: statsKey,
      botId,
      sourceKey: targetBlock.sourceKey,
      consecutiveIgnores: 0,
      lastEmittedAt: prevStats?.lastEmittedAt ?? targetBlock.createdAt,
      lastInteractedAt: nowMs,
      updatedAt: nowMs,
    });
    const sent = bots.submit({
      botId,
      sessionId,
      requestId: `proactive-act:${blockId}:${proposal.id}:${nowMs}`,
      text: proposal.prompt,
    });
    return { ok: true, action: 'act', ...sent };
  }

  if (action === 'dismiss') {
    const streak = (prevStats?.consecutiveIgnores ?? 0) + 1;
    updateMessageBlockState('dismissed');
    let autoAdjusted: 'throttled' | 'paused' | undefined;
    let adjustDetail: string | undefined;
    if (streak >= IGNORE_STREAK_THRESHOLD) {
      const throttled = applyThrottleForSource();
      if (throttled.adjusted === 'throttled') {
        autoAdjusted = 'throttled';
        adjustDetail = throttled.detail;
      } else if (applyPauseForSource()) {
        autoAdjusted = 'paused';
      }
      if (autoAdjusted) {
        deps.appendSystemChatNotice(
          botId,
          sessionId,
          autoAdjusted === 'throttled'
            ? `You dismissed "${targetBlock.sourceLabel}" ${streak} times in a row, so I reduced its check rhythm (${adjustDetail ?? 'slower rhythm'}). You can adjust it anytime in Automation.`
            : `You dismissed "${targetBlock.sourceLabel}" ${streak} times in a row, so I paused "${targetBlock.sourceLabel}". Re-enable anytime in Automation.`,
          undefined,
          autoAdjusted === 'throttled'
            ? {
                code: 'PROACTIVE_CADENCE_REDUCED',
                params: {
                  sourceLabel: targetBlock.sourceLabel,
                  streak,
                  detail: adjustDetail ?? 'slower rhythm',
                },
              }
            : {
                code: 'PROACTIVE_SOURCE_PAUSED',
                params: {
                  sourceLabel: targetBlock.sourceLabel,
                  streak,
                },
              },
        );
      }
    }
    store.put<ProactiveFeedbackStatsRecord>(feedbackStatsTable, {
      id: statsKey,
      botId,
      sourceKey: targetBlock.sourceKey,
      consecutiveIgnores: streak,
      lastEmittedAt: prevStats?.lastEmittedAt ?? targetBlock.createdAt,
      autoThrottled: autoAdjusted === 'throttled' || prevStats?.autoThrottled,
      autoPaused: autoAdjusted === 'paused' || prevStats?.autoPaused,
      updatedAt: nowMs,
    });
    return { ok: true, action: 'dismiss', consecutiveIgnores: streak, autoAdjusted };
  }

  if (action === 'throttle') {
    const result = applyThrottleForSource();
    if (result.adjusted === 'throttled') {
      updateMessageBlockState('throttled');
    }
    return { ok: true, action: 'throttle', applied: result.adjusted === 'throttled', detail: result.detail };
  }

  if (action === 'pause') {
    const paused = applyPauseForSource();
    if (paused) {
      updateMessageBlockState('paused');
    }
    return { ok: true, action: 'pause', applied: paused };
  }

  throw new HostError('INVALID_FIELD', { field: 'action' });
}
