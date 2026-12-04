import type { ModelSelection } from '../../../shared/host';
import type { Bot } from '../bots/live-types';
import type { ModelDirectory } from './model-types';

export type BatchSwitchPlanStatus = 'will_change' | 'unchanged' | 'skipped';

export interface BatchSwitchPlanItem {
  bot: Bot;
  status: BatchSwitchPlanStatus;
  reason?: 'archived' | 'target_unavailable';
}

export interface BatchSwitchExecutionResult {
  botId: string;
  botName: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'failed';
  reason?: string;
  previousSelection?: ModelSelection;
  nextVersion?: number;
}

export interface BatchSwitchSummary {
  total: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
}

export function selectionsEqual(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'direct' && b.kind === 'direct') {
    return a.connectionId === b.connectionId && a.modelId === b.modelId && (a.effort ?? '') === (b.effort ?? '');
  }
  if (a.kind === 'modelRoute' && b.kind === 'modelRoute') {
    return a.routeId === b.routeId;
  }
  if (a.kind === 'providerRoute' && b.kind === 'providerRoute') {
    return a.routeId === b.routeId && a.modelKey === b.modelKey;
  }
  return false;
}

export function isTargetSelectionAvailable(
  target: ModelSelection | undefined,
  directory: ModelDirectory | undefined,
): boolean {
  if (!target || !directory) return false;
  if (target.kind === 'direct') {
    const conn = directory.connections.find(
      (item) => item.id === target.connectionId && !item.removed && item.enabled && !item.disconnected,
    );
    if (!conn) return false;
    return directory.models.some(
      (item) =>
        item.connectionId === target.connectionId &&
        item.id === target.modelId &&
        item.available !== false &&
        !item.disabled,
    );
  }
  return directory.routes.some((route) => route.id === target.routeId && !route.removed && route.enabled);
}

/**
 * Pure planner categorizing each BOT for a target model or route selection.
 * Archived BOTs are skipped, BOTs already using the target are marked unchanged,
 * and eligible active BOTs are marked `will_change`.
 */
export function planBatchModelSwitch(
  bots: readonly Bot[],
  target: ModelSelection | undefined,
  directory: ModelDirectory | undefined,
): BatchSwitchPlanItem[] {
  const available = isTargetSelectionAvailable(target, directory);
  return bots.map((bot) => {
    if (bot.archived) {
      return { bot, status: 'skipped', reason: 'archived' };
    }
    if (!available || !target) {
      return { bot, status: 'skipped', reason: 'target_unavailable' };
    }
    if (selectionsEqual(bot.selection, target)) {
      return { bot, status: 'unchanged' };
    }
    return { bot, status: 'will_change' };
  });
}

export type SaveBotSelectionFn = (params: {
  bot: Bot;
  selection: ModelSelection | null;
}) => Promise<{ version: number } | undefined>;

/**
 * Applies model selection changes sequentially across selected BOTs so
 * concurrent host writes cannot collide and one failure never blocks the rest.
 */
export async function runBatchModelSwitch(options: {
  bots: readonly Bot[];
  selectedBotIds: ReadonlySet<string>;
  target: ModelSelection;
  directory: ModelDirectory | undefined;
  saveBot: SaveBotSelectionFn;
}): Promise<BatchSwitchExecutionResult[]> {
  const plan = planBatchModelSwitch(options.bots, options.target, options.directory);
  const results: BatchSwitchExecutionResult[] = [];

  for (const item of plan) {
    const { bot } = item;
    if (item.status === 'skipped') {
      results.push({ botId: bot.id, botName: bot.name, status: 'skipped', reason: item.reason });
      continue;
    }
    if (item.status === 'unchanged' || !options.selectedBotIds.has(bot.id)) {
      results.push({ botId: bot.id, botName: bot.name, status: 'unchanged' });
      continue;
    }
    try {
      const saved = await options.saveBot({ bot, selection: options.target });
      results.push({
        botId: bot.id,
        botName: bot.name,
        status: 'updated',
        previousSelection: bot.selection,
        nextVersion: saved?.version ?? bot.version + 1,
      });
    } catch (error) {
      results.push({
        botId: bot.id,
        botName: bot.name,
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

/**
 * Restores previously updated BOTs back to their prior selection (or default inheritance).
 */
export async function undoBatchModelSwitch(options: {
  results: readonly BatchSwitchExecutionResult[];
  botsById: ReadonlyMap<string, Bot>;
  saveBot: SaveBotSelectionFn;
}): Promise<BatchSwitchExecutionResult[]> {
  const restored: BatchSwitchExecutionResult[] = [];
  for (const item of options.results) {
    if (item.status !== 'updated') continue;
    const base = options.botsById.get(item.botId);
    if (!base) {
      restored.push({ botId: item.botId, botName: item.botName, status: 'skipped', reason: 'not_found' });
      continue;
    }
    const latestBot: Bot = { ...base, version: item.nextVersion ?? base.version };
    try {
      const saved = await options.saveBot({ bot: latestBot, selection: item.previousSelection ?? null });
      restored.push({
        botId: base.id,
        botName: base.name,
        status: 'updated',
        nextVersion: saved?.version ?? latestBot.version + 1,
      });
    } catch (error) {
      restored.push({
        botId: base.id,
        botName: base.name,
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return restored;
}

export function summarizeBatchModelSwitch(results: readonly BatchSwitchExecutionResult[]): BatchSwitchSummary {
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  let failed = 0;
  for (const item of results) {
    if (item.status === 'updated') updated += 1;
    else if (item.status === 'unchanged') unchanged += 1;
    else if (item.status === 'skipped') skipped += 1;
    else if (item.status === 'failed') failed += 1;
  }
  return { total: results.length, updated, unchanged, skipped, failed };
}
