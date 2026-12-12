import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { HostErrorDetails } from '@tidehand/i18n';
import { formatLocalizedInboxTitle, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import { parseMobileFlowOptimizationFromInboxItem, requiresDesktopRepair } from '../features/flows/flowRetrospective';
import { formatMobileError, tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

export interface MobileInboxItemActions {
  onDismiss: (item: UnifiedInboxItem) => Promise<void>;
  onRetryRun: (item: UnifiedInboxItem) => Promise<void>;
  onSwitchOffer: (runId: string, accept: boolean) => Promise<void>;
  onApplyMemory: (item: UnifiedInboxItem) => Promise<void>;
  onRejectMemory: (item: UnifiedInboxItem) => Promise<void>;
  onFollowUpReply: (item: UnifiedInboxItem, text: string) => Promise<void>;
  onFollowUpClose: (item: UnifiedInboxItem) => Promise<void>;
  onProactiveDismiss: (item: UnifiedInboxItem) => Promise<void>;
  onReviewFlowOptimization?: (item: UnifiedInboxItem) => void;
  onFocusFlowOptimization?: (suggestionId: string, hostId?: string) => void;
  onApplySkillSuggestion?: (item: UnifiedInboxItem) => Promise<void>;
  onOpenSource: (item: UnifiedInboxItem) => void;
}

/**
 * Single-surface flat triage card for non-attention Unified Inbox items on Mobile & iPad.
 * Zero nested boxes; supports batch selection checkboxes exclusively for batch-eligible kinds.
 */
export const MobileInboxTriageCard = React.memo(function MobileInboxTriageCard(props: {
  item: UnifiedInboxItem;
  language: MobileLanguage;
  showHostAlias?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  busy?: boolean;
  onToggleSelect?: (itemId: string) => void;
  actions: MobileInboxItemActions;
}) {
  const { theme } = useMobileTheme();
  const { item, language, showHostAlias, selectMode, selected, busy, onToggleSelect, actions } = props;
  const [replying, setReplying] = useState(false);
  const [replyDraft, setReplyDraft] = useState('');
  const [skillDiffOpen, setSkillDiffOpen] = useState(false);

  const tInbox = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(language, key, params);

  const canBatch = item.batchActions.length > 0;
  const dotColor =
    item.group === 'decide' ? theme.colors.warning : item.group === 'fix' ? theme.colors.dangerFg : theme.colors.info;
  const isReadOnlyRemote = item.availability === 'read_only_remote';
  const flowOptView = item.kind === 'flow_optimization' ? parseMobileFlowOptimizationFromInboxItem(item) : null;
  const flowOptDesktopOnly = flowOptView ? requiresDesktopRepair(flowOptView) : false;
  const linkedSuggestionId =
    item.kind === 'failed_flow_run' && typeof item.payload.optimizationSuggestionId === 'string'
      ? item.payload.optimizationSuggestionId
      : undefined;
  const skillTargetName =
    item.kind === 'skill_learning_suggestion' && typeof item.payload.targetSkillName === 'string'
      ? item.payload.targetSkillName.trim()
      : '';
  const skillDiffPreview =
    item.kind === 'skill_learning_suggestion' && typeof item.payload.diffPreview === 'string'
      ? item.payload.diffPreview.trim()
      : '';
  const localizedRunError = (() => {
    if (item.kind !== 'failed_bot_turn' && item.kind !== 'failed_flow_run' && item.kind !== 'switch_offer') {
      return undefined;
    }
    if (item.payload.browserAuthRequired || item.payload.unattendedBlocked) return undefined;
    const rawError = typeof item.payload.error === 'string' ? item.payload.error.trim() : '';
    const switchReason =
      item.kind === 'switch_offer' &&
      item.payload.switchOffer &&
      typeof item.payload.switchOffer === 'object' &&
      typeof (item.payload.switchOffer as { reason?: unknown }).reason === 'string'
        ? (item.payload.switchOffer as { reason: string }).reason.trim()
        : '';
    const code = /^[A-Z][A-Z0-9_]+$/u.test(rawError)
      ? rawError
      : /^[A-Z][A-Z0-9_]+$/u.test(switchReason)
        ? switchReason
        : '';
    if (!code) return undefined;
    const detail =
      item.payload.errorDetail && typeof item.payload.errorDetail === 'object'
        ? (item.payload.errorDetail as HostErrorDetails)
        : undefined;
    const formatted = formatMobileError(language, code, detail).message;
    const botName =
      typeof item.payload.botName === 'string' && item.payload.botName.trim() ? item.payload.botName.trim() : '';
    return botName && item.entity.kind === 'group' ? `${botName}: ${formatted}` : formatted;
  })();
  const renderedTitle = (() => {
    if ((item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run') && localizedRunError) {
      return localizedRunError;
    }
    const localizedTitle = formatLocalizedInboxTitle(item, tInbox);
    return skillTargetName ? `${skillTargetName} · ${localizedTitle}` : localizedTitle;
  })();
  const renderedSummary = (() => {
    if (item.kind === 'switch_offer' && localizedRunError) return localizedRunError;
    if ((item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run') && localizedRunError) return '';
    return item.summary && item.summary !== item.title ? item.summary : '';
  })();

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
        },
      ]}
    >
      {/* Top compact header row */}
      <View style={[styles.headerRow, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.headerLeft}>
          {selectMode && canBatch ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: Boolean(selected) }}
              onPress={() => onToggleSelect?.(item.id)}
              style={[
                styles.checkbox,
                {
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              {selected ? <Reicon name="check" size={12} boxSize={14} color={theme.colors.onAction} /> : null}
            </Pressable>
          ) : (
            <View style={[styles.dot, { backgroundColor: dotColor }]} />
          )}
          <Text style={[styles.entityName, { color: theme.colors.text }]} numberOfLines={1}>
            {showHostAlias && item.entity.hostAlias
              ? `${item.entity.hostAlias} · ${item.entity.name}`
              : item.entity.name}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>·</Text>
          <Text style={[styles.kindLabel, { color: dotColor }]} numberOfLines={1}>
            {tInbox(`inbox.kind.${item.kind}`)}
          </Text>
        </View>
        {item.entity.kind !== 'system' ? (
          <Pressable hitSlop={8} onPress={() => actions.onOpenSource(item)}>
            <Reicon name="chevronRight" size={14} boxSize={16} color={theme.colors.muted} />
          </Pressable>
        ) : null}
      </View>

      {/* Body */}
      <View style={styles.body}>
        {flowOptView ? (
          <View style={styles.metaRow}>
            <View style={[styles.metaPill, { backgroundColor: theme.colors.quiet }]}>
              <Text
                style={{
                  color:
                    flowOptView.rootCauseCategory === 'external_dependency'
                      ? theme.colors.warning
                      : flowOptView.rootCauseCategory === 'model_routing'
                        ? theme.colors.info
                        : theme.colors.textSecondary,
                  fontSize: 11.5,
                  fontWeight: '600',
                }}
              >
                {tInbox(`inbox.flowOpt.category.${flowOptView.rootCauseCategory}`)}
              </Text>
            </View>
            {flowOptView.proposedPatch ? (
              <Text style={[styles.metaMono, { color: theme.colors.text }]}>
                {tInbox('inbox.flowOpt.versionDraft', {
                  from: flowOptView.baseFlowVersion,
                  to: flowOptView.baseFlowVersion + 1,
                })}
              </Text>
            ) : null}
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
              {tInbox('inbox.flowOpt.failuresMeta', {
                version: flowOptView.baseFlowVersion,
                count: flowOptView.failureCount,
              })}
            </Text>
          </View>
        ) : null}
        <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={3}>
          {renderedTitle}
        </Text>
        {renderedSummary ? (
          <Text style={[styles.summary, { color: theme.colors.textSecondary }]} numberOfLines={3}>
            {renderedSummary}
          </Text>
        ) : null}
        {skillDiffPreview ? (
          <>
            <Pressable
              onPress={() => setSkillDiffOpen((prev) => !prev)}
              style={styles.crossLinkRow}
              accessibilityRole="button"
            >
              <Reicon
                name={skillDiffOpen ? 'chevronDown' : 'chevronRight'}
                size={12}
                boxSize={14}
                color={theme.colors.muted}
              />
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                {tInbox(skillDiffOpen ? 'inbox.action.hideDiff' : 'inbox.action.showDiff')}
              </Text>
            </Pressable>
            {skillDiffOpen ? (
              <View style={[styles.diffBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
                <Text style={[styles.diffText, { color: theme.colors.textSecondary }]}>{skillDiffPreview}</Text>
              </View>
            ) : null}
          </>
        ) : null}
        {flowOptDesktopOnly ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{tInbox('mobile.flows.desktopRepairHint')}</Text>
        ) : null}
        {linkedSuggestionId && actions.onFocusFlowOptimization ? (
          <Pressable
            onPress={() => actions.onFocusFlowOptimization?.(linkedSuggestionId, item.entity.hostId)}
            style={styles.crossLinkRow}
          >
            <View style={[styles.dot, { backgroundColor: theme.colors.info }]} />
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{tInbox('inbox.flowOpt.suggestionReady')}</Text>
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
              {tInbox('inbox.flowOpt.viewSuggestion')}
            </Text>
          </Pressable>
        ) : null}

        {replying && item.kind === 'follow_up' ? (
          <View style={styles.replyRow}>
            <TextInput
              value={replyDraft}
              onChangeText={setReplyDraft}
              placeholder={tInbox('inbox.replyPlaceholder')}
              placeholderTextColor={theme.colors.muted}
              style={[
                styles.replyInput,
                {
                  backgroundColor: theme.colors.background,
                  borderColor: theme.colors.border,
                  color: theme.colors.text,
                },
              ]}
            />
            <Pressable
              disabled={busy || !replyDraft.trim()}
              onPress={async () => {
                const text = replyDraft.trim();
                if (!text) return;
                await actions.onFollowUpReply(item, text);
                setReplying(false);
                setReplyDraft('');
              }}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                {tInbox('inbox.action.send')}
              </Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.actionsRow}>
            {item.kind === 'switch_offer' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onSwitchOffer(String(item.payload.runId ?? item.ref), false)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.dismiss')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onSwitchOffer(String(item.payload.runId ?? item.ref), true)}
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.action.switchAndRetry')}
                  </Text>
                </Pressable>
              </>
            ) : item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onDismiss(item)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.dismiss')}
                  </Text>
                </Pressable>
                {item.batchActions.includes('retry_run') ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void actions.onRetryRun(item)}
                    style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                      {tInbox(item.kind === 'failed_flow_run' ? 'inbox.action.rerun' : 'inbox.action.retry')}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : item.kind === 'memory_candidate' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onRejectMemory(item)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.reject')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onApplyMemory(item)}
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.action.apply')}
                  </Text>
                </Pressable>
              </>
            ) : item.kind === 'follow_up' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onFollowUpClose(item)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.close')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={() => {
                    setReplyDraft('');
                    setReplying(true);
                  }}
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.action.reply')}
                  </Text>
                </Pressable>
              </>
            ) : item.kind === 'flow_optimization' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onDismiss(item)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.dismiss')}
                  </Text>
                </Pressable>
                {actions.onReviewFlowOptimization ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => actions.onReviewFlowOptimization?.(item)}
                    style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                      {tInbox('mobile.flows.reviewSuggestion')}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : item.kind === 'skill_learning_suggestion' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void actions.onDismiss(item)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.dismiss')}
                  </Text>
                </Pressable>
                {actions.onApplySkillSuggestion ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void actions.onApplySkillSuggestion?.(item)}
                    style={[styles.primaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                  >
                    <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
                      {tInbox('inbox.action.applyToSkill')}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : (
              <>
                {isReadOnlyRemote ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 12, flex: 1 }}>
                    {tInbox('inbox.status.readOnlyRemote')}
                  </Text>
                ) : null}
                {item.group !== 'decide' ? (
                  <Pressable
                    disabled={busy}
                    onPress={() =>
                      void (item.kind === 'proactive_feedback' && item.payload.subkind === 'feedback_block'
                        ? actions.onProactiveDismiss(item)
                        : actions.onDismiss(item))
                    }
                    style={[
                      styles.secondaryBtn,
                      { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                      {tInbox('inbox.action.dismiss')}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            )}
          </View>
        )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderCurve: 'continuous',
    marginBottom: 12,
    overflow: 'hidden',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  entityName: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  kindLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  body: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  title: {
    fontSize: 14.5,
    lineHeight: 20,
    fontWeight: '500',
  },
  summary: {
    fontSize: 13,
    lineHeight: 18,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
    flexWrap: 'wrap',
  },
  secondaryBtn: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  replyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  replyInput: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13.5,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  metaPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  metaMono: {
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  crossLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 2,
  },
  diffBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  diffText: {
    fontSize: 11.5,
    lineHeight: 16,
    fontFamily: 'Courier',
  },
});
