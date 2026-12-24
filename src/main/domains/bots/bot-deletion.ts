import { HostError, type Data, type Item, type Run, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { computeHarnessSessionKey } from '../../context/session-keys';
import {
  removeBotWorkspaceDocSnapshots,
  removeSessionWorkspaceDocSnapshots,
} from '../../context/workspace-instructions-snapshot';
import { clearSessionHandoffApprovals } from '../../models/dispatch-diagnostics';
import { resetCompactionGuard } from '../compaction-guard';
import { isDefaultBotWorkspace, rollbackCreatedBotWorkspace } from '../bot-workspace';
import { terminal, text, version } from '../common';
import { deleteGroupTurnContextStatesByBot } from '../group-chat-history';
import { deleteOwnerFileHistory, deleteSessionFileHistory } from '../session-file-history';
import { deleteVectorEmbeddingsForOwner } from '../../storage/vector-store';
import { SCHEDULE_DIGESTS_TABLE } from './schedule-digests';
import type { Bot, Message, Session } from './types';

export interface BotDeletionDeps {
  store: Store;
  getBot: (botId: string) => Bot;
  dataRoot?: string;
  onBotDeleted?: (botId: string) => void;
  onSessionDeleted?: (sessionId: string) => void;
  onScheduleChanged?: (scheduleId: string) => void;
}

const BOT_OWNED_TABLES = [
  'memories',
  'memory_candidates',
  'memory_revisions',
  'memory_reviews',
  'memory_change_log',
  'memory_session_snapshots',
  'memory_curation_batches',
  'memory_readd_guards',
  'follow_ups',
  'session_compactions',
  'turn_change_sets',
  'control_actions',
  'proactive_audit_logs',
  'pending_briefings',
  'proactive_feedback_stats',
  'proactive_feedback_stage',
  'proactive_briefing_stage',
  'bot_event_waits',
  'workspace_watchers',
  STORE_TABLES.skill_learning_suggestions,
  SCHEDULE_DIGESTS_TABLE,
] as const;

const BOT_KEYED_TABLES = [
  'memory_epochs',
  'memory_review_settings',
  'memory_review_cursors',
  'memory_curation_state',
  'follow_up_settings',
  'proactive_configs',
  'proactive_loop_capture_state',
] as const;

const BOT_EXECUTOR_TABLES = [
  'capability_refs',
  'skill_optouts',
  'mcp_server_optouts',
  'computer_use_optouts',
  'grants',
  'approval_rules',
] as const;

function isScheduleTargetingBot(
  sched: { owner?: { kind?: string; id?: string }; mode?: string; targetId?: string },
  botId: string,
): boolean {
  if (sched.mode === 'bot') return sched.targetId === botId;
  if (sched.mode === 'flow') return false;
  return sched.owner?.kind === 'bot' && sched.owner?.id === botId;
}

export function previewBotDeletion(deps: BotDeletionDeps, input: Data) {
  const { store, getBot, dataRoot } = deps;
  const botId = text(input.id ?? input.botId, 'botId', 200);
  const bot = getBot(botId);
  const sessionCount = store.list<Session>(STORE_TABLES.bot_sessions).filter((s) => s.botId === botId).length;
  const messageCount = store.list<Message>(STORE_TABLES.messages).filter((m) => m.botId === botId).length;
  const activeRunCount = store
    .list<Run>(STORE_TABLES.runs)
    .filter(
      (run) => run.request.executor.kind === 'bot' && run.request.executor.id === botId && !terminal.has(run.status),
    ).length;
  const scheduleCount = store
    .list<Item & { owner?: { kind?: string; id?: string }; mode?: string; targetId?: string; deleted?: boolean }>(
      STORE_TABLES.schedules,
    )
    .filter((s) => !s.deleted && isScheduleTargetingBot(s, botId)).length;
  const groupChatCount = store
    .list<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats)
    .filter((gc) => Array.isArray(gc.memberBotIds) && gc.memberBotIds.includes(botId)).length;
  const hasDefaultWorkspace = Boolean(
    dataRoot && bot.workspacePath && isDefaultBotWorkspace(dataRoot, bot.id, bot.workspacePath),
  );
  const isExternalWorkspace = Boolean(bot.workspacePath && !hasDefaultWorkspace);
  return {
    botId: bot.id,
    name: bot.name,
    archived: bot.archived,
    sessionCount,
    messageCount,
    activeRunCount,
    scheduleCount,
    groupChatCount,
    hasDefaultWorkspace,
    isExternalWorkspace,
  };
}

export function redactDeletedSessionRuns(store: Store, relatedRuns: readonly Run[]): void {
  for (const run of relatedRuns) {
    store.put<Run>(STORE_TABLES.runs, {
      ...run,
      request: { ...run.request, input: undefined, inputRefs: undefined },
      text: '',
      reasoning: undefined,
      steps: undefined,
      stepNotes: undefined,
      result: undefined,
    });
    (store as Store & { redactRunEvents?(runId: string): void }).redactRunEvents?.(run.id);
  }
}

export function purgeDeletedSessionStoreRows(store: Store, botId: string, sessionId: string): string {
  const harnessKey = computeHarnessSessionKey(botId, sessionId);
  store.remove(STORE_TABLES.harness_sessions, harnessKey);
  if (store.get(STORE_TABLES.harness_sessions, sessionId)) {
    store.remove(STORE_TABLES.harness_sessions, sessionId);
  }
  for (const compaction of store.list<Item & { botId?: string; sessionId?: string }>(
    STORE_TABLES.session_compactions,
  )) {
    if (compaction.botId === botId && compaction.sessionId === sessionId) {
      store.remove(STORE_TABLES.session_compactions, compaction.id);
    }
  }
  return harnessKey;
}

export function deleteBotCascade(deps: BotDeletionDeps, input: Data) {
  const { store, getBot, dataRoot, onBotDeleted, onSessionDeleted, onScheduleChanged } = deps;
  const botId = text(input.id ?? input.botId, 'botId', 200);
  const wantDeleteDefaultWorkspace = input.deleteDefaultWorkspace === true;
  let removedBot: Bot | undefined;
  const removedScheduleIds = new Set<string>();
  const removedSessionIds = new Set<string>();

  store.transaction(() => {
    const row = getBot(botId);
    if (input.expectedVersion !== undefined) version(row, input.expectedVersion);
    const busy = store
      .list<Run>(STORE_TABLES.runs)
      .some(
        (run) => run.request.executor.kind === 'bot' && run.request.executor.id === botId && !terminal.has(run.status),
      );
    if (busy) throw new HostError('BOT_BUSY', { id: botId });

    for (const msg of store.list<Message>(STORE_TABLES.messages)) {
      if (msg.botId === botId) store.remove(STORE_TABLES.messages, msg.id);
    }
    deleteVectorEmbeddingsForOwner(store, 'message', botId);
    deleteVectorEmbeddingsForOwner(store, 'memory', botId);
    for (const sess of store.list<Session>(STORE_TABLES.bot_sessions)) {
      if (sess.botId === botId) {
        removedSessionIds.add(sess.id);
        resetCompactionGuard(store, sess.id);
        removeSessionWorkspaceDocSnapshots(store, sess.id);
        purgeDeletedSessionStoreRows(store, botId, sess.id);
        if (store.get(STORE_TABLES.turn_context_states, sess.id)) {
          store.remove(STORE_TABLES.turn_context_states, sess.id);
        }
        onSessionDeleted?.(sess.id);
        deleteSessionFileHistory(store, sess.id);
        store.remove(STORE_TABLES.bot_sessions, sess.id);
      }
    }
    deleteOwnerFileHistory(store, 'bot', botId);
    deleteGroupTurnContextStatesByBot(store, undefined, botId);
    removeBotWorkspaceDocSnapshots(store, botId);
    for (const table of BOT_OWNED_TABLES) {
      for (const rec of store.list<Item & { botId?: string }>(table)) {
        if (rec.botId === botId) store.remove(table, rec.id);
      }
    }
    for (const keyedTable of BOT_KEYED_TABLES) {
      if (store.get(keyedTable, botId)) store.remove(keyedTable, botId);
    }
    onBotDeleted?.(botId);
    for (const sched of store.list<
      Item & {
        version?: number;
        owner?: { kind?: string; id?: string };
        createdBy?: { kind?: string; id?: string };
        mode?: string;
        targetId?: string;
        updatedAt?: number;
      }
    >(STORE_TABLES.schedules)) {
      if (isScheduleTargetingBot(sched, botId)) {
        removedScheduleIds.add(sched.id);
        store.remove(STORE_TABLES.schedules, sched.id);
      } else if (
        sched.mode === 'flow' &&
        sched.owner?.kind === 'bot' &&
        sched.owner?.id === botId &&
        typeof sched.targetId === 'string' &&
        sched.targetId
      ) {
        // Normalize legacy BOT-owned Flow schedules onto their Flow target instead of deleting them.
        store.put(STORE_TABLES.schedules, {
          ...sched,
          owner: { kind: 'flow', id: sched.targetId },
          createdBy: sched.createdBy ?? { kind: 'bot', id: botId },
          version: (sched.version ?? 0) + 1,
          updatedAt: Date.now(),
        });
      }
    }
    if (removedScheduleIds.size > 0) {
      for (const occ of store.list<Item & { scheduleId?: string }>(STORE_TABLES.schedule_occurrences)) {
        if (occ.scheduleId && removedScheduleIds.has(occ.scheduleId)) {
          store.remove(STORE_TABLES.schedule_occurrences, occ.id);
        }
      }
    }
    if (removedSessionIds.size > 0 || removedScheduleIds.size > 0) {
      for (const openItem of store.list<Item>(STORE_TABLES.schedule_open_items)) {
        const [sessPart, schedPart] = openItem.id.split(':');
        if ((sessPart && removedSessionIds.has(sessPart)) || (schedPart && removedScheduleIds.has(schedPart))) {
          store.remove(STORE_TABLES.schedule_open_items, openItem.id);
        }
      }
    }
    for (const table of BOT_EXECUTOR_TABLES) {
      for (const rec of store.list<Item & { executor?: { kind?: string; id?: string } }>(table)) {
        if (rec.executor?.kind === 'bot' && rec.executor?.id === botId) {
          store.remove(table, rec.id);
        }
      }
    }
    for (const att of store.list<Item & { botId?: string; owner?: { kind?: string; id?: string } }>(
      STORE_TABLES.attachments,
    )) {
      if (att.botId === botId || (att.owner?.kind === 'bot' && att.owner?.id === botId)) {
        store.remove(STORE_TABLES.attachments, att.id);
      }
    }
    for (const task of store.list<Item & { parentBotId?: string; targetBotId?: string }>(
      STORE_TABLES.async_bot_tasks,
    )) {
      if (task.parentBotId === botId || task.targetBotId === botId) {
        store.remove(STORE_TABLES.async_bot_tasks, task.id);
      }
    }
    for (const hook of store.list<Item & { target?: { kind?: string; id?: string } }>(STORE_TABLES.inbound_webhooks)) {
      if (hook.target?.kind === 'bot' && hook.target?.id === botId) {
        store.remove(STORE_TABLES.inbound_webhooks, hook.id);
      }
    }
    for (const pref of store.list<
      Item & {
        pins?: Array<{ kind?: string; id?: string }>;
        itemOrder?: Array<{ kind?: string; id?: string }>;
        version?: number;
      }
    >(STORE_TABLES.sidebar_prefs)) {
      const nextPins = Array.isArray(pref.pins)
        ? pref.pins.filter((p) => !(p.kind === 'bot' && p.id === botId))
        : pref.pins;
      const nextOrder = Array.isArray(pref.itemOrder)
        ? pref.itemOrder.filter((p) => !(p.kind === 'bot' && p.id === botId))
        : pref.itemOrder;
      if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
        store.put(STORE_TABLES.sidebar_prefs, {
          ...pref,
          ...(nextPins ? { pins: nextPins } : {}),
          ...(nextOrder ? { itemOrder: nextOrder } : {}),
          version: (pref.version ?? 0) + 1,
          updatedAt: Date.now(),
        });
      }
    }
    const desktopSettings = store.get<Item & { sidebarPins?: Array<{ kind?: string; id?: string }>; version?: number }>(
      STORE_TABLES.settings,
      'desktop',
    );
    if (desktopSettings && Array.isArray(desktopSettings.sidebarPins)) {
      const nextPins = desktopSettings.sidebarPins.filter((p) => !(p.kind === 'bot' && p.id === botId));
      if (nextPins.length !== desktopSettings.sidebarPins.length) {
        store.put(STORE_TABLES.settings, {
          ...desktopSettings,
          sidebarPins: nextPins,
          version: (desktopSettings.version ?? 0) + 1,
        });
      }
    }
    // Detach deleted BOT from any group chats and reassign leadBotId if needed.
    for (const gc of store.list<
      Item & {
        memberBotIds?: string[];
        leadBotId?: string;
        archived?: boolean;
        version?: number;
      }
    >(STORE_TABLES.group_chats)) {
      if (!Array.isArray(gc.memberBotIds) || !gc.memberBotIds.includes(botId)) continue;
      const remaining = gc.memberBotIds.filter((idVal) => idVal !== botId);
      const nextLead = gc.leadBotId === botId ? (remaining[0] ?? '') : gc.leadBotId;
      store.put(STORE_TABLES.group_chats, {
        ...gc,
        memberBotIds: remaining,
        leadBotId: nextLead,
        archived: remaining.length === 0 ? true : gc.archived,
        version: (gc.version ?? 0) + 1,
        updatedAt: Date.now(),
      });
    }
    store.remove(STORE_TABLES.bots, botId);
    removedBot = row;
  });

  for (const sessionId of removedSessionIds) {
    clearSessionHandoffApprovals(computeHarnessSessionKey(botId, sessionId));
  }
  for (const schedId of removedScheduleIds) {
    onScheduleChanged?.(schedId);
  }

  let deletedDefaultWorkspace = false;
  if (
    wantDeleteDefaultWorkspace &&
    removedBot?.workspacePath &&
    dataRoot &&
    isDefaultBotWorkspace(dataRoot, botId, removedBot.workspacePath)
  ) {
    rollbackCreatedBotWorkspace(removedBot.workspacePath);
    deletedDefaultWorkspace = true;
  }
  return { deleted: true, id: botId, deletedDefaultWorkspace };
}
