import { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { requiresDesktopRepair, type MobileFlowOptimizationView } from '../features/flows/flowRetrospective';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

export interface MobileFlowOptimizationBotOption {
  id: string;
  name: string;
}

/**
 * Native-scrolling bottom sheet for reviewing a cumulative Flow optimization suggestion on Mobile & iPad.
 * Uses a single top-level ScrollView inside KeyboardAwareBottomSheet (zero nested scroll clipping)
 * with a pinned SafeArea footer for Apply / Hand off to BOT / Dismiss actions.
 */
export function FlowSuggestionReviewSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  view: MobileFlowOptimizationView | null;
  bots?: readonly MobileFlowOptimizationBotOption[];
  busy?: boolean;
  onApply: (view: MobileFlowOptimizationView) => Promise<void>;
  onDismiss: (view: MobileFlowOptimizationView) => Promise<void>;
  onHandoffToBot: (view: MobileFlowOptimizationView, botId?: string) => Promise<void>;
  onOpenRun?: (flowId: string, runId: string, hostId?: string) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const [submitting, setSubmitting] = useState(false);
  const [choosingBot, setChoosingBot] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const view = props.view;
  const activeBots = props.bots ?? [];
  const busy = Boolean(props.busy || submitting);

  useEffect(() => {
    if (!props.visible) return;
    setSubmitting(false);
    setChoosingBot(false);
    setErrorText(null);
  }, [props.visible, view?.suggestionId]);

  const t = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(
      props.language,
      key,
      params,
    );

  if (!view) {
    return (
      <KeyboardAwareBottomSheet visible={false} onClose={props.onClose}>
        <View />
      </KeyboardAwareBottomSheet>
    );
  }

  const patch = view.proposedPatch;
  const nextVersion = view.baseFlowVersion + 1;
  const desktopOnlyRepair = requiresDesktopRepair(view);

  const categoryColor =
    view.rootCauseCategory === 'external_dependency'
      ? theme.colors.warning
      : view.rootCauseCategory === 'model_routing'
        ? theme.colors.info
        : theme.colors.textSecondary;

  const confidenceKey =
    view.confidence === 'high'
      ? 'mobile.flows.confidenceHigh'
      : view.confidence === 'low'
        ? 'mobile.flows.confidenceLow'
        : 'mobile.flows.confidenceMedium';

  const evidenceByRun = new Map((view.evidence ?? []).map((entry) => [entry.runId, entry]));

  async function runAction(task: () => Promise<void>, successHaptic = false) {
    if (busy) return;
    setErrorText(null);
    setSubmitting(true);
    try {
      await task();
      if (successHaptic) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      }
      props.onClose();
    } catch (error) {
      setErrorText(formatRemoteErrorMessage(error, props.language));
    } finally {
      setSubmitting(false);
    }
  }

  function handleHandoffPress() {
    if (busy || !view) return;
    if (activeBots.length > 1) {
      setChoosingBot((prev) => !prev);
      return;
    }
    void runAction(() => props.onHandoffToBot(view, activeBots[0]?.id));
  }

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      maxHeightRatio={0.86}
      testID="flow.suggestionReviewSheet"
    >
      {/* Fixed sheet header */}
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
          <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
            {view.flowName}
          </Text>
          <View style={styles.headSubRow}>
            <Text style={{ color: theme.colors.info, fontSize: 12, fontWeight: '500' }}>
              {t('inbox.kind.flow_optimization')}
            </Text>
            {patch ? (
              <>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>·</Text>
                <Text style={[styles.monoBadge, { color: theme.colors.text }]}>
                  {t('inbox.flowOpt.versionDraft', { from: view.baseFlowVersion, to: nextVersion })}
                </Text>
              </>
            ) : null}
          </View>
        </View>
        <Pressable onPress={props.onClose} hitSlop={10} accessibilityRole="button">
          <Reicon name="x" color={theme.colors.muted} size={18} />
        </Pressable>
      </View>

      {/* Single top-level native ScrollView */}
      <ScrollView
        style={styles.sheetScroll}
        contentContainerStyle={styles.sheetScrollContent}
        nestedScrollEnabled
        showsVerticalScrollIndicator
        keyboardShouldPersistTaps="handled"
      >
        {/* Root cause category + confidence + failure count */}
        <View style={styles.metaRow}>
          <View style={[styles.pill, { backgroundColor: theme.colors.quiet }]}>
            <Text style={{ color: categoryColor, fontSize: 12, fontWeight: '600' }}>
              {t(`inbox.flowOpt.category.${view.rootCauseCategory}`)}
            </Text>
          </View>
          <View style={[styles.pill, { backgroundColor: theme.colors.quiet }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>{t(confidenceKey)}</Text>
          </View>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {t('inbox.flowOpt.failuresMeta', { version: view.baseFlowVersion, count: view.failureCount })}
          </Text>
        </View>

        {/* Headline & full root-cause explanation */}
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.text, fontSize: 16, lineHeight: 22, fontWeight: '600' }}>
            {view.title}
          </Text>
          {view.summary ? (
            <Text style={{ color: theme.colors.textSecondary, fontSize: 14, lineHeight: 21 }} selectable>
              {view.summary}
            </Text>
          ) : null}
        </View>

        {/* Graceful desktop-only repair callout when applicable */}
        {desktopOnlyRepair ? (
          <View style={[styles.callout, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
            <Reicon name="alertCircle" size={14} boxSize={16} color={theme.colors.muted} />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19, flex: 1 }}>
              {t('mobile.flows.desktopRepairHint')}
            </Text>
          </View>
        ) : null}

        {/* Deterministic Diff list (zero nested boxes, hairline separators) */}
        {patch ? (
          <View style={[styles.section, { borderTopColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {t('mobile.flows.proposedChangesTitle', { count: patch.changedCount })}
            </Text>
            <View style={{ gap: 0 }}>
              {patch.diffItems.map((diff, index) => (
                <View
                  key={`${diff.targetId}:${diff.field}:${index}`}
                  style={[
                    styles.diffRow,
                    {
                      borderBottomColor: theme.colors.border,
                      borderBottomWidth: index === patch.diffItems.length - 1 ? 0 : StyleSheet.hairlineWidth,
                    },
                  ]}
                >
                  <View style={styles.diffHeader}>
                    <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                      {diff.targetLabel}
                    </Text>
                    <Text style={[styles.diffField, { color: theme.colors.muted }]}>{diff.field}</Text>
                  </View>
                  <View style={{ gap: 4 }}>
                    {diff.beforeSummary !== undefined && diff.kind !== 'added' ? (
                      <Text
                        style={{
                          color: theme.colors.muted,
                          fontSize: 12.5,
                          lineHeight: 18,
                          textDecorationLine: 'line-through',
                        }}
                        selectable
                      >
                        {diff.beforeSummary}
                      </Text>
                    ) : null}
                    {diff.afterSummary !== undefined && diff.kind !== 'removed' ? (
                      <Text
                        style={{
                          color: theme.colors.text,
                          fontSize: 13,
                          lineHeight: 19,
                          fontWeight: '500',
                        }}
                        selectable
                      >
                        {diff.afterSummary}
                      </Text>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {/* Analyzed runs jump links */}
        {view.analyzedRunIds.length > 0 ? (
          <View style={[styles.section, { borderTopColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {t('inbox.flowOpt.analyzedRuns', { count: view.analyzedRunIds.length })}
            </Text>
            <View style={{ gap: 4 }}>
              {view.analyzedRunIds.map((runId) => {
                const ev = evidenceByRun.get(runId);
                return (
                  <Pressable
                    key={runId}
                    onPress={() => {
                      props.onClose();
                      props.onOpenRun?.(view.flowId, runId, view.hostId);
                    }}
                    style={[styles.runRow, { backgroundColor: theme.colors.quiet }]}
                  >
                    <Text style={[styles.runIdText, { color: theme.colors.text }]} numberOfLines={1}>
                      {runId.slice(0, 12)}
                    </Text>
                    {ev?.detail ? (
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
                        {ev.detail}
                      </Text>
                    ) : (
                      <View style={{ flex: 1 }} />
                    )}
                    <Reicon name="chevronRight" size={14} boxSize={16} color={theme.colors.muted} />
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Inline multi-BOT chooser when user taps Hand off to BOT */}
        {choosingBot && activeBots.length > 1 ? (
          <View style={[styles.section, { borderTopColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {t('inbox.flowOpt.chooseBot')}
            </Text>
            <View style={styles.botChipRow}>
              {activeBots.map((bot) => (
                <Pressable
                  key={bot.id}
                  disabled={busy}
                  onPress={() => void runAction(() => props.onHandoffToBot(view, bot.id))}
                  style={[styles.botChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }}>{bot.name}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}

        {errorText ? (
          <Text style={{ color: theme.colors.dangerFg, fontSize: 13, lineHeight: 18 }}>{errorText}</Text>
        ) : null}
      </ScrollView>

      {/* Pinned SafeArea footer */}
      <View
        style={[
          styles.footer,
          {
            borderTopColor: theme.colors.border,
            paddingBottom: Math.max(insets.bottom, 16),
          },
        ]}
      >
        <Pressable
          disabled={busy}
          onPress={() => void runAction(() => props.onDismiss(view))}
          style={[
            styles.footerBtn,
            { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border, opacity: busy ? 0.5 : 1 },
          ]}
        >
          <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, fontWeight: '500' }}>
            {t('inbox.action.dismiss')}
          </Text>
        </Pressable>

        <Pressable
          disabled={busy}
          onPress={handleHandoffPress}
          style={[
            styles.footerBtn,
            patch
              ? { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border, opacity: busy ? 0.5 : 1 }
              : { backgroundColor: theme.colors.action, borderColor: theme.colors.action, opacity: busy ? 0.5 : 1 },
          ]}
        >
          <Text
            style={{
              color: patch ? theme.colors.text : theme.colors.onAction,
              fontSize: 13.5,
              fontWeight: '600',
            }}
          >
            {t('inbox.flowOpt.handoffBot')}
          </Text>
        </Pressable>

        {patch ? (
          <Pressable
            disabled={busy}
            onPress={() => void runAction(() => props.onApply(view), true)}
            style={[styles.footerPrimaryBtn, { backgroundColor: theme.colors.action, opacity: busy ? 0.5 : 1 }]}
          >
            <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
              {t('inbox.flowOpt.applyAsVersion', { version: nextVersion })}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const MONO_FONT_FAMILY = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  monoBadge: {
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  sheetScroll: {
    flexShrink: 1,
  },
  sheetScrollContent: {
    paddingHorizontal: 18,
    paddingVertical: 16,
    gap: 16,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  callout: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  section: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
    gap: 10,
  },
  diffRow: {
    paddingVertical: 10,
    gap: 6,
  },
  diffHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    flexWrap: 'wrap',
    gap: 8,
  },
  diffField: {
    fontSize: 11.5,
    fontFamily: MONO_FONT_FAMILY,
  },
  runRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
  },
  runIdText: {
    fontSize: 11.5,
    fontFamily: MONO_FONT_FAMILY,
    fontWeight: '600',
  },
  botChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  botChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
    paddingHorizontal: 18,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerBtn: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerPrimaryBtn: {
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 1,
  },
});
