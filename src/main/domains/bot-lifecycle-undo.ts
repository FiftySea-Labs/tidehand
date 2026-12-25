import { resolveBotAvatar } from '@tidehand/avatar-kit';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HostError, type Data, type Item, type Run, type Store } from '../../shared/host';
import { nextPoint, type Timing } from '../schedules/calendar';
import { BOT_GROUPS_TABLE, type BotGroup, type createBotGroups } from './bot-groups';
import type { Bot, Bots } from './bots';
import { terminal } from './common';
import { isShellAllowed } from './shell-tool';
import { within } from './skills';
import { STORE_TABLES } from '../../shared/store-tables';

export const MAX_AGENTS_MD_BYTES = 64_000;

export type ScheduleRuleLike = Item & {
  version: number;
  mode?: string;
  targetId?: string;
  enabled?: boolean;
  deleted?: boolean;
  point?: unknown;
  nextAt?: number;
};

export function readWorkspaceAgentsMd(workspacePath?: string): { exists: boolean; content?: string } {
  if (!workspacePath) return { exists: false };
  try {
    const realWs = realpathSync(workspacePath);
    const target = resolve(realWs, 'AGENTS.md');
    if (!within(realWs, target) || !existsSync(target)) return { exists: false };
    const realTarget = realpathSync(target);
    if (!within(realWs, realTarget)) return { exists: false };
    return { exists: true, content: readFileSync(realTarget, 'utf8') };
  } catch {
    return { exists: false };
  }
}

export function writeWorkspaceAgentsMd(workspacePath: string, content: string | null): void {
  const realWs = realpathSync(workspacePath);
  const target = resolve(realWs, 'AGENTS.md');
  if (!within(realWs, target)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  if (content === null) {
    if (existsSync(target)) {
      const realTarget = realpathSync(target);
      if (!within(realWs, realTarget)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      rmSync(realTarget, { force: true });
    }
    return;
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_AGENTS_MD_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_AGENTS_MD_BYTES });
  }
  writeFileSync(target, content, 'utf8');
}

export function isBotBusy(store: Store, botId: string): boolean {
  return store
    .list<Run>(STORE_TABLES.runs)
    .some(
      (row) => row.request.executor.kind === 'bot' && row.request.executor.id === botId && !terminal.has(row.status),
    );
}

/**
 * Restores a BOT or BOT group control action during `controlActions.undo`.
 */
export function restoreBotLifecycleControlAction(deps: {
  store: Store;
  bots: Bots;
  botGroups?: ReturnType<typeof createBotGroups>;
  kind: 'bot_create' | 'bot_update' | 'bot_archive' | 'bot_group_manage';
  targetId: string;
  beforeSnapshot?: Data;
  afterVersion: number;
  onScheduleChanged?: (scheduleId: string) => void;
}): void {
  const { store, bots, botGroups, kind, targetId, beforeSnapshot, afterVersion, onScheduleChanged } = deps;

  if (kind === 'bot_create') {
    const current = store.get<Bot>(STORE_TABLES.bots, targetId);
    if (!current || current.archived || current.version !== afterVersion) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT was modified after creation and cannot be undone here.',
      });
    }
    if (isBotBusy(store, current.id)) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT currently has an active run and cannot be undone here.',
      });
    }
    store.put<Bot>(STORE_TABLES.bots, {
      ...current,
      archived: true,
      version: current.version + 1,
      updatedAt: Date.now(),
    });
    return;
  }

  if (kind === 'bot_update') {
    const current = store.get<Bot>(STORE_TABLES.bots, targetId);
    if (!current || current.archived || current.version !== afterVersion || !beforeSnapshot) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT was modified again and cannot be undone here.',
      });
    }
    const savePayload: Data = {
      id: current.id,
      expectedVersion: current.version,
      name: typeof beforeSnapshot.name === 'string' ? beforeSnapshot.name : current.name,
      role: typeof beforeSnapshot.role === 'string' ? beforeSnapshot.role : current.role,
      summary: typeof beforeSnapshot.summary === 'string' ? beforeSnapshot.summary : '',
      avatar: resolveBotAvatar({ id: current.id, avatar: beforeSnapshot.avatar }),
      groupId: typeof beforeSnapshot.groupId === 'string' ? beforeSnapshot.groupId : '',
      permissionPolicy: beforeSnapshot.permissionPolicy ?? 'workspace_auto',
      allowShell: isShellAllowed('bot', {
        allowShell: typeof beforeSnapshot.allowShell === 'boolean' ? beforeSnapshot.allowShell : undefined,
      }),
      ...(Object.hasOwn(beforeSnapshot, 'autoCompactThreshold')
        ? {
            autoCompactThreshold:
              typeof beforeSnapshot.autoCompactThreshold === 'number' ? beforeSnapshot.autoCompactThreshold : null,
          }
        : {}),
      browserProfile: beforeSnapshot.browserProfile ?? null,
      selection: beforeSnapshot.selection ?? undefined,
      starterPrompts: Array.isArray(beforeSnapshot.starterPrompts) ? beforeSnapshot.starterPrompts : [],
    };
    const hasReviewUndo =
      Object.hasOwn(beforeSnapshot, 'memoryReviewEnabled') || Object.hasOwn(beforeSnapshot, 'memoryReviewCadence');
    const currentReview = hasReviewUndo
      ? store.get<Item & { version?: number; enabled?: boolean; cadence?: string }>(
          STORE_TABLES.memory_review_settings,
          current.id,
        )
      : undefined;
    if (
      hasReviewUndo &&
      typeof beforeSnapshot.memoryReviewAfterVersion === 'number' &&
      (currentReview?.version ?? 0) !== beforeSnapshot.memoryReviewAfterVersion
    ) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'Memory review settings were modified after this BOT update and cannot be undone here.',
      });
    }
    bots.handlers['bots.save'](savePayload);
    if (hasReviewUndo && currentReview) {
      store.put(STORE_TABLES.memory_review_settings, {
        ...currentReview,
        version: (currentReview.version ?? 0) + 1,
        ...(typeof beforeSnapshot.memoryReviewEnabled === 'boolean'
          ? { enabled: beforeSnapshot.memoryReviewEnabled }
          : {}),
        ...(typeof beforeSnapshot.memoryReviewCadence === 'string'
          ? { cadence: beforeSnapshot.memoryReviewCadence }
          : {}),
      });
    }
    if (beforeSnapshot.agentsMdChanged === true && current.workspacePath) {
      const prevContent = typeof beforeSnapshot.previousAgentsMd === 'string' ? beforeSnapshot.previousAgentsMd : null;
      writeWorkspaceAgentsMd(current.workspacePath, prevContent);
    }
    return;
  }

  if (kind === 'bot_archive') {
    const current = store.get<Bot>(STORE_TABLES.bots, targetId);
    if (!current?.archived || current.version !== afterVersion) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT was modified after archiving and cannot be restored here.',
      });
    }
    store.put<Bot>(STORE_TABLES.bots, {
      ...current,
      archived: false,
      version: current.version + 1,
      updatedAt: Date.now(),
    });
    const disabledIds = Array.isArray(beforeSnapshot?.disabledScheduleIds)
      ? (beforeSnapshot.disabledScheduleIds as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    for (const sid of disabledIds) {
      const rule = store.get<ScheduleRuleLike & Partial<Timing>>(STORE_TABLES.schedules, sid);
      if (!rule || rule.deleted || rule.enabled || (rule as { archived?: boolean }).archived === true) continue;
      const point =
        typeof rule.frequency === 'string' && typeof rule.timeZone === 'string'
          ? nextPoint(rule as ScheduleRuleLike & Timing, Date.now())
          : undefined;
      if (rule.frequency === 'once' && !point) continue;
      store.put<ScheduleRuleLike>(STORE_TABLES.schedules, {
        ...rule,
        enabled: true,
        version: rule.version + 1,
        point,
        nextAt: point?.at,
      });
      onScheduleChanged?.(rule.id);
    }
    return;
  }

  // kind === 'bot_group_manage'
  if (!botGroups || !beforeSnapshot) {
    throw new HostError('CONTROL_ACTION_UNSUPPORTED');
  }
  const op = beforeSnapshot.operation;
  if (op === 'create') {
    const group = store.get<BotGroup>(BOT_GROUPS_TABLE, targetId);
    if (!group || group.version !== afterVersion) {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    void botGroups.handlers['botGroups.delete']({ groupId: group.id, expectedVersion: group.version });
    return;
  }
  if (op === 'rename') {
    const group = store.get<BotGroup>(BOT_GROUPS_TABLE, targetId);
    if (!group || group.version !== afterVersion || typeof beforeSnapshot.previousName !== 'string') {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    void botGroups.handlers['botGroups.rename']({
      groupId: group.id,
      name: beforeSnapshot.previousName,
      expectedVersion: group.version,
    });
    return;
  }
  if (op === 'assign') {
    const refKind = beforeSnapshot.kind === 'group' ? 'group' : 'bot';
    const entityId = typeof beforeSnapshot.entityId === 'string' ? beforeSnapshot.entityId : targetId;
    const prevGroupId = typeof beforeSnapshot.previousGroupId === 'string' ? beforeSnapshot.previousGroupId : null;
    const tableName = refKind === 'bot' ? 'bots' : 'group_chats';
    const currentEntity = store.get<Item & { version?: number }>(tableName, entityId);
    if (!currentEntity || (typeof afterVersion === 'number' && currentEntity.version !== afterVersion)) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This item was modified after group assignment and cannot be undone here.',
      });
    }
    if (prevGroupId && !store.get<BotGroup>(BOT_GROUPS_TABLE, prevGroupId)) {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    void botGroups.handlers['botGroups.assign']({
      ref: { kind: refKind, id: entityId },
      groupId: prevGroupId,
    });
    return;
  }
  if (op === 'delete') {
    const savedGroup = beforeSnapshot.group as BotGroup | undefined;
    if (!savedGroup || store.get<BotGroup>(BOT_GROUPS_TABLE, savedGroup.id)) {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    store.put<BotGroup>(BOT_GROUPS_TABLE, { ...savedGroup, updatedAt: Date.now() });
    const memberBotIds = Array.isArray(beforeSnapshot.memberBotIds) ? (beforeSnapshot.memberBotIds as string[]) : [];
    const memberChatIds = Array.isArray(beforeSnapshot.memberGroupChatIds)
      ? (beforeSnapshot.memberGroupChatIds as string[])
      : [];
    for (const id of memberBotIds) {
      const bot = store.get<Bot>(STORE_TABLES.bots, id);
      if (bot && !bot.groupId) {
        void botGroups.handlers['botGroups.assign']({ ref: { kind: 'bot', id }, groupId: savedGroup.id });
      }
    }
    for (const id of memberChatIds) {
      const chat = store.get<Item & { groupId?: string }>(STORE_TABLES.group_chats, id);
      if (chat && !chat.groupId) {
        void botGroups.handlers['botGroups.assign']({ ref: { kind: 'group', id }, groupId: savedGroup.id });
      }
    }
    return;
  }
  throw new HostError('CONTROL_ACTION_UNSUPPORTED');
}
