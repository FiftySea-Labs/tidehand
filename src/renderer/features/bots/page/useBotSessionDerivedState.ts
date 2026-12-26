import { createMemo } from 'solid-js';
import { isSupersededSteerRun, type ControlActionRecord, type Run } from '../../../../shared/host';
import { activeRunStatuses } from '../../../app/host';
import { collectA2uiBlocksFromMessages } from '../../../shared/execution/a2ui';
import type { AttentionItem } from '../../operations/live-types';
import type { ModelDirectory } from '../../settings/model-types';
import type { Bot, Conversation, ConversationMessage, TurnChangeSetSummary } from '../live-types';
import { isInternalProactiveReflectionRun, selectActiveSessionRun, selectQueuedSessionRuns } from '../queued-run-utils';
import {
  extractBotUserHistory,
  isStepCommittedSelection,
  resolveBotLiveAvatarState,
  resolveBotModelSetupBannerMode,
} from './bot-page-actions';
import { createRemoteBotRunOverlay, mergeRemoteRunOverlay } from './createRemoteRunOverlay';
import {
  groupControlActionsByRunId,
  hasScopedPendingAskUser,
  resolveSessionDisplayActiveRun,
} from './session-attention-state';

export interface UseBotSessionDerivedStateParams {
  bot: () => Bot;
  session: () => Conversation | undefined;
  selectedSessionId: () => string | undefined;
  runs: () => Run[] | undefined;
  mergeOptimisticRuns: (authoritativeRuns: readonly Run[]) => Run[];
  transcript: () => readonly ConversationMessage[];
  turnChanges: () => TurnChangeSetSummary[] | undefined;
  controlActions: () => ControlActionRecord[] | undefined;
  liveAttentions: () => AttentionItem[] | undefined;
  modelsDirectory: () => ModelDirectory | undefined;
  modelsOfflineFallback: () => boolean;
  isRemote: () => boolean;
  canManage: () => boolean;
  activeHostId: () => string | undefined;
  hostOnline: () => boolean;
  language: () => 'en' | 'zh-CN';
}

/**
 * Derives reactive per-session run overlays, active/queued run selection, avatar live state,
 * prompt history, A2UI surface blocks, and model setup banner visibility for `BotPage`.
 */
export function useBotSessionDerivedState(params: UseBotSessionDerivedStateParams) {
  const botLiveState = createMemo(() =>
    resolveBotLiveAvatarState({
      botId: params.bot().id,
      archived: params.bot().archived,
      runs: params.runs(),
      attentions: params.liveAttentions(),
    }),
  );

  const { remoteLiveByRun } = createRemoteBotRunOverlay({
    botId: () => params.bot().id,
    runs: () => params.runs() ?? [],
    isRemote: params.isRemote,
    activeHostId: params.activeHostId,
  });

  const mergedBotRuns = createMemo(() => {
    const liveOverlay = remoteLiveByRun();
    const mergedSource = params.mergeOptimisticRuns(params.runs() ?? []);
    return mergedSource.map((item) => mergeRemoteRunOverlay(item, liveOverlay[item.id]));
  });

  const sessionRuns = createMemo(() => {
    const id = params.selectedSessionId();
    if (!id) return [] as Run[];
    const botId = params.bot().id;
    return mergedBotRuns()
      .filter(
        (item) =>
          !isInternalProactiveReflectionRun(item) &&
          item.request.executor.kind === 'bot' &&
          item.request.executor.id === botId &&
          item.request.target.sessionId === id,
      )
      .sort((a, b) => b.createdAt - a.createdAt);
  });

  const runsById = createMemo(() => new Map(sessionRuns().map((r) => [r.id, r])));
  const changeSetsByRunId = createMemo(() => new Map((params.turnChanges() ?? []).map((cs) => [cs.runId, cs])));
  const controlActionsByRunId = createMemo(() => groupControlActionsByRunId(params.controlActions()));
  const activeRun = createMemo(() => selectActiveSessionRun(sessionRuns(), activeRunStatuses));
  const displayActiveRun = createMemo(() => {
    const scope = { botId: params.bot().id, sessionId: params.selectedSessionId() };
    return resolveSessionDisplayActiveRun(activeRun(), sessionRuns(), params.liveAttentions(), scope);
  });
  const hasPendingAskUser = createMemo(() =>
    hasScopedPendingAskUser(params.liveAttentions(), sessionRuns(), {
      botId: params.bot().id,
      sessionId: params.selectedSessionId(),
    }),
  );
  const queuedRuns = createMemo<Run[]>((prev) => selectQueuedSessionRuns(sessionRuns(), activeRun()?.id, prev));
  const composerSurfaceBlocks = createMemo(() => collectA2uiBlocksFromMessages(params.transcript()));
  const latestRun = () => sessionRuns().find((r) => !isSupersededSteerRun(r));
  const inProgress = () => !!activeRun();
  const interim = () => {
    const current = activeRun();
    return current && !params.transcript().some((item) => item.runId === current.id && item.role === 'assistant')
      ? current.text
      : '';
  };

  const lastUserMessageId = createMemo(() => {
    const items = params.transcript();
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.role === 'user') return items[i]!.id;
    }
    return undefined;
  });

  const lastAssistantMessageId = createMemo(() => {
    const items = params.transcript();
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.role === 'assistant') return items[i]!.id;
    }
    return undefined;
  });

  const userHistory = createMemo(() => extractBotUserHistory(params.transcript(), params.language()));

  const modelSetupBannerMode = createMemo(() =>
    resolveBotModelSetupBannerMode({
      directory: params.modelsDirectory(),
      isRemote: params.isRemote(),
      canManage: params.canManage(),
      hostOnline: params.hostOnline(),
      offlineFallback: params.modelsOfflineFallback(),
    }),
  );

  const isStepCommittedConnection = createMemo(() =>
    isStepCommittedSelection(params.modelsDirectory(), params.session()?.modelOverride, params.bot().selection),
  );

  return {
    botLiveState,
    mergedBotRuns,
    sessionRuns,
    runsById,
    changeSetsByRunId,
    controlActionsByRunId,
    activeRun,
    displayActiveRun,
    hasPendingAskUser,
    queuedRuns,
    composerSurfaceBlocks,
    latestRun,
    inProgress,
    interim,
    lastUserMessageId,
    lastAssistantMessageId,
    userHistory,
    modelSetupBannerMode,
    isStepCommittedConnection,
  };
}
