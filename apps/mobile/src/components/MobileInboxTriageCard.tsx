import React, { useEffect, useState } from 'react';
import { Alert, LayoutAnimation, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  formatInboxRunFailureMessage,
  formatToolDenialSummary,
  formatToolLoopSummary,
  type HostErrorDetails,
} from '@tidehand/i18n';
import {
  estimateInboxCopyOverflow,
  estimateTextLineOverflow,
  formatInboxDiagnosticDetails,
  formatLocalizedInboxTitle,
  resolveInboxItemFullCopy,
  resolveInboxItemKindLabelKey,
  type UnifiedInboxItem,
} from '@tidehand/remote-protocol';
import { parseMobileFlowOptimizationFromInboxItem, requiresDesktopRepair } from '../features/flows/flowRetrospective';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

export interface MobileInboxItemActions {
  onDismiss: (item: UnifiedInboxItem) => Promise<void>;
  onRetryRun: (item: UnifiedInboxItem) => Promise<void>;
  onSwitchOffer: (runId: string, accept: boolean) => Promise<void>;
  onApplyMemory: (item: UnifiedInboxItem, editedText?: string) => Promise<void>;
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
  const [editingMemory, setEditingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState('');
  const [skillDiffOpen, setSkillDiffOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [titleClipped, setTitleClipped] = useState(false);
  const [summaryClipped, setSummaryClipped] = useState(false);
  const [prevTextClipped, setPrevTextClipped] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);

  // Reset per-card local disclosure state when FlatList recycles cells across items or hosts.
  useEffect(() => {
    setExpanded(false);
    setDiagOpen(false);
    setSkillDiffOpen(false);
    setReplying(false);
    setReplyDraft('');
    setEditingMemory(false);
    setMemoryDraft('');
  }, [item.entity.hostId, item.id]);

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
  const localizedRunError = formatInboxRunFailureMessage(item, language);
  const localizedTitleOverride = (() => {
    if ((item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run') && localizedRunError) {
      return localizedRunError;
    }
    const localizedTitle = formatLocalizedInboxTitle(item, tInbox);
    return skillTargetName ? `${skillTargetName} · ${localizedTitle}` : localizedTitle;
  })();
  const fullCopy = resolveInboxItemFullCopy(item, {
    localizedTitle: localizedTitleOverride,
    localizedSummary: item.kind === 'switch_offer' && localizedRunError ? localizedRunError : undefined,
  });
  const diagnosticText = (() => {
    if (item.kind !== 'failed_bot_turn' && item.kind !== 'failed_flow_run') return '';
    const errorDetail = item.payload.errorDetail as
      | { toolLoop?: HostErrorDetails['toolLoop']; toolDenial?: HostErrorDetails['toolDenial'] }
      | undefined;
    return formatInboxDiagnosticDetails(
      item.payload,
      formatToolLoopSummary(errorDetail?.toolLoop) ?? formatToolDenialSummary(errorDetail?.toolDenial),
    );
  })();
  const renderedTitle = fullCopy.title;
  const renderedSummary = fullCopy.summary;
  const renderedPreviousText = fullCopy.previousText ?? '';

  // Reset text-layout overflow measurements whenever displayed copy changes in place.
  useEffect(() => {
    setTitleClipped(false);
    setSummaryClipped(false);
    setPrevTextClipped(false);
  }, [item.entity.hostId, item.id, renderedTitle, renderedSummary, renderedPreviousText]);

  const previousTextOverflow =
    prevTextClipped || (renderedPreviousText ? estimateTextLineOverflow(renderedPreviousText, 1, 48) : false);
  const canExpand =
    expanded ||
    titleClipped ||
    summaryClipped ||
    previousTextOverflow ||
    estimateInboxCopyOverflow(renderedTitle, renderedSummary);
  const isTextSelectable = expanded && !selectMode;

  const toggleExpanded = () => {
    if (!theme.reduceMotion && Platform.OS === 'ios') {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setExpanded((prev) => !prev);
  };

  const handleCopyPress = () => {
    if (selectMode) {
      if (canBatch) onToggleSelect?.(item.id);
      return;
    }
    if (canExpand) {
      toggleExpanded();
    }
  };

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
            {tInbox(resolveInboxItemKindLabelKey(item))}
          </Text>
        </View>
        {fullCopy.sourceLinkKind !== 'none' ? (
          <Pressable
            hitSlop={8}
            onPress={() => actions.onOpenSource(item)}
            accessibilityRole="button"
            style={styles.sourceLinkBtn}
          >
            <Text style={[styles.sourceLinkText, { color: theme.colors.muted }]} numberOfLines={1}>
              {tInbox(fullCopy.sourceLinkKind === 'run' ? 'inbox.action.openRun' : 'inbox.action.openChat')}
            </Text>
            <Reicon name="chevronRight" size={12} boxSize={14} color={theme.colors.muted} />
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
        <Pressable
          disabled={selectMode ? !canBatch : !canExpand || expanded}
          onPress={handleCopyPress}
          accessibilityRole={
            selectMode ? (canBatch ? 'checkbox' : undefined) : !expanded && canExpand ? 'button' : undefined
          }
          accessibilityState={
            selectMode
              ? canBatch
                ? { checked: Boolean(selected) }
                : undefined
              : !expanded && canExpand
                ? { expanded: false }
                : undefined
          }
          style={styles.copyRegion}
        >
          {renderedPreviousText ? (
            <Text
              style={[styles.previousText, { color: theme.colors.muted }]}
              numberOfLines={expanded ? undefined : 1}
              selectable={isTextSelectable}
              onTextLayout={(e) => {
                if (!expanded && e.nativeEvent.lines.length > 1) {
                  setPrevTextClipped(true);
                }
              }}
            >
              {renderedPreviousText}
            </Text>
          ) : null}
          <Text
            style={[styles.title, { color: theme.colors.text }]}
            numberOfLines={expanded ? undefined : 3}
            selectable={isTextSelectable}
            onTextLayout={(e) => {
              if (!expanded && e.nativeEvent.lines.length > 3) {
                setTitleClipped(true);
              }
            }}
          >
            {renderedTitle}
          </Text>
          {renderedSummary ? (
            <Text
              style={[styles.summary, { color: theme.colors.textSecondary }]}
              numberOfLines={expanded ? undefined : 3}
              selectable={isTextSelectable}
              onTextLayout={(e) => {
                if (!expanded && e.nativeEvent.lines.length > 3) {
                  setSummaryClipped(true);
                }
              }}
            >
              {renderedSummary}
            </Text>
          ) : null}
          {fullCopy.isDeferredBriefing ? (
            <Text style={[styles.deferredNote, { color: theme.colors.muted }]}>
              {tInbox('inbox.status.deferredBriefing')}
            </Text>
          ) : null}
          {!selectMode && canExpand ? (
            <Pressable
              hitSlop={10}
              onPress={toggleExpanded}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              style={styles.expandHintRow}
            >
              <Reicon
                name={expanded ? 'chevronUp' : 'chevronDown'}
                size={12}
                boxSize={14}
                color={expanded ? theme.colors.muted : theme.colors.accent}
              />
              <Text style={[styles.expandHintText, { color: expanded ? theme.colors.muted : theme.colors.accent }]}>
                {tInbox(expanded ? 'inbox.action.showLess' : 'inbox.action.showMore')}
              </Text>
            </Pressable>
          ) : null}
        </Pressable>
        {diagnosticText ? (
          <>
            <Pressable
              onPress={() => setDiagOpen((prev) => !prev)}
              style={styles.crossLinkRow}
              accessibilityRole="button"
              accessibilityState={{ expanded: diagOpen }}
            >
              <Reicon
                name={diagOpen ? 'chevronDown' : 'chevronRight'}
                size={12}
                boxSize={14}
                color={theme.colors.muted}
              />
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                {tInbox('inbox.action.diagnosticDetails')}
              </Text>
            </Pressable>
            {diagOpen ? (
              <View style={[styles.diffBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
                <Text
                  selectable
                  style={[
                    styles.diffText,
                    { color: theme.colors.textSecondary, fontFamily: theme.typography.fontMono },
                  ]}
                >
                  {diagnosticText}
                </Text>
              </View>
            ) : null}
          </>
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

        {editingMemory && (item.kind === 'memory_candidate' || item.kind === 'project_memory_proposal') ? (
          <View style={{ gap: 8 }}>
            <TextInput
              multiline
              value={memoryDraft}
              onChangeText={setMemoryDraft}
              placeholder={tInbox('inbox.editMemoryPlaceholder')}
              placeholderTextColor={theme.colors.muted}
              style={[
                styles.replyInput,
                {
                  minHeight: 72,
                  textAlignVertical: 'top',
                  paddingVertical: 8,
                  backgroundColor: theme.colors.background,
                  borderColor: theme.colors.border,
                  color: theme.colors.text,
                },
              ]}
            />
            <View style={styles.actionsRow}>
              <Pressable
                disabled={busy}
                onPress={() => {
                  setEditingMemory(false);
                  setMemoryDraft('');
                }}
                style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                  {tInbox('inbox.action.cancel')}
                </Text>
              </Pressable>
              <Pressable
                disabled={busy || !memoryDraft.trim()}
                onPress={async () => {
                  const nextText = memoryDraft.trim();
                  if (!nextText) return;
                  try {
                    await actions.onApplyMemory(item, nextText);
                    setEditingMemory(false);
                    setMemoryDraft('');
                  } catch (err) {
                    Alert.alert(tInbox('inbox.action.apply'), formatRemoteErrorMessage(err, language));
                  }
                }}
                style={[
                  styles.primaryBtn,
                  { backgroundColor: theme.colors.ctaNeutral, opacity: busy || !memoryDraft.trim() ? 0.45 : 1 },
                ]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.action.saveApply')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : replying && item.kind === 'follow_up' ? (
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
            ) : item.kind === 'memory_candidate' || item.kind === 'project_memory_proposal' ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => {
                    const rawText =
                      item.kind === 'project_memory_proposal'
                        ? typeof item.payload.proposedContent === 'string' && item.payload.proposedContent.trim()
                          ? item.payload.proposedContent.trim()
                          : renderedTitle
                        : typeof item.payload.text === 'string' && item.payload.text.trim()
                          ? item.payload.text.trim()
                          : renderedTitle;
                    setMemoryDraft(rawText);
                    setEditingMemory(true);
                  }}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tInbox('inbox.action.edit')}
                  </Text>
                </Pressable>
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
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                >
                  <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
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
    flexShrink: 0,
  },
  sourceLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  sourceLinkText: {
    fontSize: 12,
    fontWeight: '500',
  },
  body: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  copyRegion: {
    gap: 6,
  },
  previousText: {
    fontSize: 12,
    lineHeight: 17,
    textDecorationLine: 'line-through',
  },
  title: {
    fontSize: 14.5,
    lineHeight: 20,
    fontWeight: '500',
  },
  summary: {
    fontSize: 13,
    lineHeight: 19,
  },
  deferredNote: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  expandHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingTop: 2,
    alignSelf: 'flex-start',
  },
  expandHintText: {
    fontSize: 12,
    fontWeight: '500',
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
