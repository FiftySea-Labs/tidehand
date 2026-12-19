import { useMemo } from 'react';
import { Alert } from 'react-native';
import type { InboxBatchActionType, UnifiedInboxItem } from '@tidehand/remote-protocol';
import type { MobileInboxItemActions } from '../../components/MobileInboxTriageCard';
import type { MobileLanguage } from '../../i18n';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { parseMobileFlowOptimizationFromInboxItem, type MobileFlowOptimizationView } from '../flows/flowRetrospective';

export type MobileInboxUndoKind = 'inbox' | 'flow_retro' | 'control_action';

export function useMobileInboxItemActions(deps: {
  activeHostId?: string;
  hasUnifiedCap: boolean;
  language: MobileLanguage;
  effectiveItems: ReadonlyArray<{ item: UnifiedInboxItem; hostId: string; hostAlias?: string }>;
  decorateItemHost: (item: UnifiedInboxItem, hostId: string, hostAlias?: string) => UnifiedInboxItem;
  setBusy: (busy: boolean) => void;
  setReviewingSuggestion: (view: MobileFlowOptimizationView | null) => void;
  showUndo: (
    message: string,
    undoToken?: string,
    hostId?: string,
    options?: { undoKind?: MobileInboxUndoKind; secondaryAction?: { label: string; onPress: () => void } },
  ) => void;
  tInbox: (key: string, params?: Record<string, string | number>) => string;
  handleOpenEntitySource: (
    hostId: string,
    botId?: string,
    flowId?: string,
    sessionId?: string,
    groupId?: string,
    runId?: string,
  ) => Promise<void>;
  fetchUnifiedInbox: (hostId?: string) => Promise<unknown>;
  dismissInboxItems: (itemIds: string[], hostId?: string) => Promise<{ dismissedIds: string[]; undoToken?: string }>;
  runInboxBatchAction: (
    action: InboxBatchActionType,
    targets: Array<{ itemId: string; expectedVersion?: number; extra?: Record<string, unknown> }>,
    hostId?: string,
  ) => Promise<{ appliedCount: number; undoToken?: string }>;
  respondSwitchOffer: (params: { runId: string; accept: boolean }) => Promise<unknown>;
  applyMemoryCandidate: (
    botId: string,
    candidateId: string,
    expectedVersion: number,
    editedText?: string,
  ) => Promise<unknown>;
  respondFollowUp: (botId: string, item: never, text: string) => Promise<unknown>;
  closeFollowUp: (botId: string, item: never) => Promise<unknown>;
  sendProactiveFeedbackAction: (params: {
    botId: string;
    sessionId?: string;
    messageId?: string;
    blockId: string;
    action: 'dismiss' | 'throttle' | 'pause';
  }) => Promise<unknown>;
  dismissFlowOptimization: (suggestionId: string, hostId?: string) => Promise<{ undoToken?: string }>;
  applySkillLearningSuggestion: (
    params: { id: string; expectedRevision?: number },
    hostId?: string,
  ) => Promise<{
    applied: true;
    suggestionId: string;
    skillId: string;
    skillName: string;
    skillVersion: number;
    controlActionId?: string;
  }>;
  dismissSkillLearningSuggestion: (id: string, hostId?: string) => Promise<{ dismissed: true; suggestionId: string }>;
}): MobileInboxItemActions {
  const {
    activeHostId,
    hasUnifiedCap,
    language,
    effectiveItems,
    decorateItemHost,
    setBusy,
    setReviewingSuggestion,
    showUndo,
    tInbox,
    handleOpenEntitySource,
    fetchUnifiedInbox,
    dismissInboxItems,
    runInboxBatchAction,
    respondSwitchOffer,
    applyMemoryCandidate,
    respondFollowUp,
    closeFollowUp,
    sendProactiveFeedbackAction,
    dismissFlowOptimization,
    applySkillLearningSuggestion,
    dismissSkillLearningSuggestion,
  } = deps;

  return useMemo<MobileInboxItemActions>(
    () => ({
      async onDismiss(item) {
        setBusy(true);
        try {
          if (item.kind === 'flow_optimization') {
            const suggestionId = typeof item.payload.suggestionId === 'string' ? item.payload.suggestionId : item.ref;
            const res = await dismissFlowOptimization(suggestionId, item.entity.hostId);
            showUndo(
              tInbox('inbox.batch.doneSummary', { count: 1 }),
              res.undoToken,
              item.entity.hostId ?? activeHostId,
              { undoKind: 'flow_retro' },
            );
            return;
          }
          if (item.kind === 'skill_learning_suggestion') {
            try {
              if (hasUnifiedCap) {
                const res = await dismissInboxItems([item.id], item.entity.hostId);
                if (res.dismissedIds.length > 0) {
                  showUndo(
                    tInbox('inbox.batch.doneSummary', { count: res.dismissedIds.length }),
                    res.undoToken,
                    item.entity.hostId ?? activeHostId,
                  );
                }
              } else {
                const suggestionId =
                  typeof item.payload.suggestionId === 'string' ? item.payload.suggestionId : item.ref;
                await dismissSkillLearningSuggestion(suggestionId, item.entity.hostId);
                showUndo(
                  tInbox('inbox.batch.doneSummary', { count: 1 }),
                  undefined,
                  item.entity.hostId ?? activeHostId,
                );
              }
            } catch (err) {
              Alert.alert(tInbox('inbox.action.dismiss'), formatRemoteErrorMessage(err, language));
            }
            return;
          }
          const res = await dismissInboxItems([item.id], item.entity.hostId);
          if (res.dismissedIds.length > 0) {
            showUndo(
              tInbox('inbox.batch.doneSummary', { count: res.dismissedIds.length }),
              res.undoToken,
              item.entity.hostId ?? activeHostId,
            );
          }
        } finally {
          setBusy(false);
        }
      },
      async onRetryRun(item) {
        setBusy(true);
        try {
          await runInboxBatchAction('retry_run', [{ itemId: item.id }], item.entity.hostId);
        } finally {
          setBusy(false);
        }
      },
      async onSwitchOffer(runId, accept) {
        setBusy(true);
        try {
          await respondSwitchOffer({ runId, accept });
          if (hasUnifiedCap) void fetchUnifiedInbox(activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onApplyMemory(item, editedText) {
        setBusy(true);
        try {
          if (item.kind === 'project_memory_proposal') {
            await runInboxBatchAction(
              'apply_memory',
              [
                {
                  itemId: item.id,
                  expectedVersion: item.version,
                  extra: {
                    ...(editedText ? { editedContent: editedText, forceOverwrite: true } : {}),
                    ...(item.payload.hasConflict === true ? { forceOverwrite: true } : {}),
                  },
                },
              ],
              item.entity.hostId,
            );
          } else {
            await applyMemoryCandidate(
              String(item.payload.botId ?? item.entity.id),
              String(item.payload.candidateId ?? item.ref),
              Number(item.payload.version ?? item.version ?? 1),
              editedText,
            );
            if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
          }
        } finally {
          setBusy(false);
        }
      },
      async onRejectMemory(item) {
        setBusy(true);
        try {
          const res = await runInboxBatchAction(
            'reject_memory',
            [{ itemId: item.id, expectedVersion: item.version }],
            item.entity.hostId,
          );
          if (res.appliedCount > 0) {
            showUndo(
              tInbox('inbox.batch.doneSummary', { count: res.appliedCount }),
              res.undoToken,
              item.entity.hostId ?? activeHostId,
            );
          }
        } finally {
          setBusy(false);
        }
      },
      async onFollowUpReply(item, text) {
        const fu = item.payload.followUp as
          | {
              id: string;
              botId: string;
              version: number;
              sessionId: string;
              title: string;
              status: string;
              updatedAt: number;
            }
          | undefined;
        if (!fu) return;
        setBusy(true);
        try {
          await respondFollowUp(fu.botId, fu as never, text);
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onFollowUpClose(item) {
        const fu = item.payload.followUp as { id: string; botId: string; version: number } | undefined;
        if (!fu) return;
        setBusy(true);
        try {
          await closeFollowUp(fu.botId, fu as never);
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onProactiveDismiss(item) {
        setBusy(true);
        try {
          await sendProactiveFeedbackAction({
            botId: String(item.payload.botId ?? item.entity.id),
            sessionId: typeof item.payload.sessionId === 'string' ? item.payload.sessionId : undefined,
            messageId: typeof item.payload.messageId === 'string' ? item.payload.messageId : undefined,
            blockId: String(item.payload.blockId ?? ''),
            action: 'dismiss',
          });
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      onReviewFlowOptimization(item) {
        setReviewingSuggestion(parseMobileFlowOptimizationFromInboxItem(item));
      },
      onFocusFlowOptimization(suggestionId, targetHostId) {
        const match = effectiveItems.find(
          (entry) =>
            entry.item.kind === 'flow_optimization' &&
            (entry.item.payload.suggestionId === suggestionId || entry.item.ref === suggestionId) &&
            (!targetHostId || entry.hostId === targetHostId),
        );
        if (match) {
          setReviewingSuggestion(
            parseMobileFlowOptimizationFromInboxItem(decorateItemHost(match.item, match.hostId, match.hostAlias)),
          );
        }
      },
      async onApplySkillSuggestion(item) {
        const suggestionId = typeof item.payload.suggestionId === 'string' ? item.payload.suggestionId : item.ref;
        const expectedRevision =
          typeof item.payload.expectedRevision === 'number' ? item.payload.expectedRevision : undefined;
        setBusy(true);
        try {
          const res = await applySkillLearningSuggestion(
            { id: suggestionId, ...(expectedRevision !== undefined ? { expectedRevision } : {}) },
            item.entity.hostId,
          );
          showUndo(
            tInbox('inbox.skillLearning.appliedToast', {
              name: res.skillName || String(item.payload.targetSkillName ?? item.title),
            }),
            res.controlActionId,
            item.entity.hostId ?? activeHostId,
            res.controlActionId ? { undoKind: 'control_action' } : undefined,
          );
        } catch (err) {
          Alert.alert(tInbox('inbox.action.applyToSkill'), formatRemoteErrorMessage(err, language));
        } finally {
          setBusy(false);
        }
      },
      onOpenSource(item) {
        void handleOpenEntitySource(
          item.entity.hostId ?? activeHostId ?? '',
          item.entity.kind === 'bot' ? item.entity.id : undefined,
          item.entity.kind === 'flow' ? item.entity.id : undefined,
          item.entity.sessionId,
          item.entity.kind === 'group' ? item.entity.id : undefined,
          item.entity.runId,
        );
      },
    }),
    [
      activeHostId,
      applyMemoryCandidate,
      applySkillLearningSuggestion,
      closeFollowUp,
      decorateItemHost,
      dismissFlowOptimization,
      dismissInboxItems,
      dismissSkillLearningSuggestion,
      effectiveItems,
      fetchUnifiedInbox,
      handleOpenEntitySource,
      hasUnifiedCap,
      language,
      respondFollowUp,
      respondSwitchOffer,
      runInboxBatchAction,
      sendProactiveFeedbackAction,
      setBusy,
      setReviewingSuggestion,
      showUndo,
      tInbox,
    ],
  );
}
