import { useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { SafeModal, useRetainedModalValue } from '../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileScheduleSummary } from '../flows/flowStore';
import { MobileProjectDiffModal } from './MobileProjectDiffModal';
import type {
  MobileProjectChangeDetail,
  MobileProjectChangeSummary,
  MobileProjectScheduleItem,
  MobileProjectSchedulesSummary,
} from './projectClient';
import { formatProjectAutomationCadence } from './projectConversationHelpers';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';

function GhostBtn(p: {
  theme: MobileTheme;
  label: string;
  onPress: () => void;
  primary?: boolean;
  filled?: boolean;
  disabled?: boolean;
}) {
  const c = p.theme.colors;
  return (
    <Pressable
      disabled={p.disabled}
      onPress={p.onPress}
      style={[
        styles.ghostBtn,
        { borderColor: c.border, backgroundColor: p.filled ? c.surfaceL2 : undefined, opacity: p.disabled ? 0.5 : 1 },
      ]}
    >
      <Text style={[styles.ghostBtnText, { color: p.primary ? c.text : c.textSecondary }]}>{p.label}</Text>
    </Pressable>
  );
}

function NeutralCta(p: { theme: MobileTheme; label: string; onPress: () => void; disabled?: boolean }) {
  const c = p.theme.colors;
  return (
    <Pressable
      disabled={p.disabled}
      onPress={p.onPress}
      style={[styles.neutralCta, { backgroundColor: c.ctaNeutral, opacity: p.disabled ? 0.5 : 1 }]}
    >
      <Text style={[styles.neutralCtaText, { color: c.onCtaNeutral }]}>{p.label}</Text>
    </Pressable>
  );
}

export function MobileProjectTasksView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  summary: MobileProjectSchedulesSummary | null;
  changes?: MobileProjectChangeSummary[];
  globalSchedules?: readonly MobileScheduleSummary[];
  isOwner: boolean;
  isFocused?: boolean;
  canEdit?: boolean;
  canRun?: boolean;
  onApprove: (key: string, sha256: string) => Promise<void>;
  onRunNow: (scheduleId: string, expectedVersion?: number) => Promise<void>;
  onToggleScheduleEnabled?: (scheduleId: string, enabled: boolean, expectedVersion?: number) => Promise<void>;
  onOpenScheduleDetail?: (scheduleId: string) => void;
  onNewSchedule?: () => void;
  onLoadChangeDetail?: (changeSetId: string) => Promise<MobileProjectChangeDetail>;
  onUndoChangeSet?: (changeSetId: string) => Promise<void>;
  onReapplyChangeSet?: (changeSetId: string) => Promise<void>;
  onRevertChangeHunk?: (changeSetId: string, path: string, hunkIndex: number) => Promise<MobileProjectChangeDetail>;
  onOpenChangedFile?: (relPath: string) => void;
  onOpenChangeConversation?: (botId: string, sessionId: string) => void;
}) {
  const { theme, language, summary } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const canRun = props.canRun ?? true;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [diffDetail, setDiffDetail] = useState<MobileProjectChangeDetail | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [schedFilter, setSchedFilter] = useState<'all' | 'failed' | 'schedule' | 'watcher'>('all');
  const [showArchivedSchedules, setShowArchivedSchedules] = useState(false);
  const [expandedRuleKeys, setExpandedRuleKeys] = useState<Record<string, boolean>>({});
  const [inspectSchedule, setInspectSchedule] = useState<MobileProjectScheduleItem | null>(null);
  const [retainedInspectSchedule, onInspectScheduleDismiss] = useRetainedModalValue(inspectSchedule);

  useEffect(() => {
    if (props.isFocused === false) {
      setInspectSchedule(null);
      setInspectingId(null);
    }
  }, [props.isFocused]);

  const activeScheduleItems = (summary?.items ?? []).filter((item) => item.archived !== true);
  const archivedScheduleItems = (summary?.items ?? []).filter((item) => item.archived === true);

  const filteredScheduleItems = activeScheduleItems.filter((item) => {
    if (schedFilter === 'failed') return item.hasFailure;
    if (schedFilter === 'schedule') return item.kind === 'schedule';
    if (schedFilter === 'watcher') return item.kind === 'watcher';
    return true;
  });

  const openChangeDetail = async (cs: MobileProjectChangeSummary) => {
    if (!props.onLoadChangeDetail) return;
    setInspectingId(cs.id);
    setDiffDetail(null);
    setLoadingDiff(true);
    try {
      setDiffDetail(await props.onLoadChangeDetail(cs.id));
    } catch (err) {
      setInspectingId(null);
      Alert.alert(t('mobile.projects.changeDiffTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDiff(false);
    }
  };

  const dotBg = (dot: string) =>
    dot === 'ok' ? c.success : dot === 'fail' ? c.danger : dot === 'running' ? c.accent : c.fieldBorder;
  const metrics = [
    [t('mobile.projects.enabledCount'), summary?.enabledCount ?? 0, c.text],
    [t('mobile.projects.todayCount'), summary?.executedTodayCount ?? 0, c.text],
    [t('mobile.projects.failedCount'), summary?.failedCount ?? 0, (summary?.failedCount ?? 0) > 0 ? c.danger : c.text],
  ] as const;

  return (
    <ScrollView contentContainerStyle={styles.listPad}>
      <View style={[styles.metricsRow, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
        {metrics.map(([label, val, color]) => (
          <View key={label} style={styles.metricCell}>
            <Text style={[styles.metaText, { color: c.muted }]}>{label}</Text>
            <Text style={[styles.metricNum, { color }]}>{val}</Text>
          </View>
        ))}
      </View>

      <View style={styles.filterBarRow}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.filterScroll}
          contentContainerStyle={styles.filterPills}
        >
          {(
            [
              ['all', 'mobile.projects.schedulesAll'],
              ['failed', 'mobile.projects.schedulesFailed'],
              ['schedule', 'mobile.projects.schedulesOnly'],
              ['watcher', 'mobile.projects.watchersOnly'],
            ] as const
          ).map(([val, labelKey]) => {
            const active = schedFilter === val;
            return (
              <Pressable
                key={val}
                onPress={() => setSchedFilter(val)}
                style={[
                  styles.filterChip,
                  { backgroundColor: active ? c.selected : c.surfaceL2, borderColor: c.border },
                ]}
              >
                <Text style={[styles.pillText, { color: active ? c.text : c.muted }]}>{t(labelKey)}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
        {props.isOwner && canRun && props.onNewSchedule ? (
          <GhostBtn
            theme={theme}
            primary
            label={`+ ${t('mobile.projects.newSchedule')}`}
            onPress={props.onNewSchedule}
          />
        ) : null}
      </View>

      {(summary?.pendingConsents?.length ?? 0) > 0 ? (
        <View style={[styles.consentCardShell, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.accentRail, { backgroundColor: c.warning }]} />
          <View style={styles.consentCardBody}>
            <Text style={[styles.fileName, { color: c.text }]}>{t('mobile.projects.pendingConsentTitle')}</Text>
            <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.pendingConsentDesc')}</Text>
            {summary?.pendingConsents.map((item, idx) => {
              const showSpec = Boolean(expandedRuleKeys[item.key]);
              return (
                <View
                  key={item.key}
                  style={[
                    { gap: 6 },
                    idx > 0
                      ? { borderTopColor: c.border, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 }
                      : undefined,
                  ]}
                >
                  <View style={styles.consentRow}>
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <Text style={[styles.fileName, { color: c.text }]}>{item.name}</Text>
                      <Text style={[styles.metaText, { color: c.muted }]}>
                        {item.kind} · {item.sha256.slice(0, 10)}
                      </Text>
                    </View>
                    <GhostBtn
                      theme={theme}
                      label={t(showSpec ? 'mobile.projects.hideRuleSpec' : 'mobile.projects.inspectRuleSpec')}
                      onPress={() => setExpandedRuleKeys((prev) => ({ ...prev, [item.key]: !prev[item.key] }))}
                    />
                    {props.isOwner ? (
                      <NeutralCta
                        theme={theme}
                        disabled={busyKey === item.key}
                        label={t('mobile.projects.approve')}
                        onPress={() => {
                          setBusyKey(item.key);
                          void props.onApprove(item.key, item.sha256).finally(() => setBusyKey(null));
                        }}
                      />
                    ) : null}
                  </View>
                  {showSpec ? (
                    <Text selectable style={[styles.diffCodeLine, { color: c.textSecondary }]}>
                      {JSON.stringify(item, null, 2)}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {filteredScheduleItems.length === 0 ? (
        <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noSchedules')}</Text>
      ) : (
        filteredScheduleItems.map((item) => {
          const canOpenDetail = item.kind === 'schedule' && props.isOwner && Boolean(props.onOpenScheduleDetail);
          const readableCadence = formatProjectAutomationCadence(item, props.globalSchedules, language);
          return (
            <View
              key={item.id}
              style={[styles.scheduleCardShell, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
            >
              {item.hasFailure ? <View style={[styles.accentRail, { backgroundColor: c.danger }]} /> : null}
              <View style={styles.scheduleCardBody}>
                <Pressable
                  onPress={() => {
                    if (canOpenDetail) props.onOpenScheduleDetail?.(item.id);
                    else setInspectSchedule(item);
                  }}
                  style={styles.flexGap2}
                >
                  <View style={styles.scheduleTitleRow}>
                    <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                  </View>
                  <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                    {item.targetName} · {readableCadence}
                  </Text>
                  {item.lastSummary ? (
                    <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={2}>
                      {item.lastSummary}
                    </Text>
                  ) : null}
                  <View style={styles.dotRow}>
                    {item.recentDots.map((dot, idx) => (
                      <View key={`${item.id}-d-${idx}`} style={[styles.healthDot, { backgroundColor: dotBg(dot) }]} />
                    ))}
                  </View>
                </Pressable>
                {item.kind === 'schedule' ? (
                  <View style={styles.inlineActions}>
                    {props.isOwner && props.onToggleScheduleEnabled && !item.terminalIssue ? (
                      <GhostBtn
                        theme={theme}
                        disabled={!canRun || busyKey === `toggle:${item.id}`}
                        label={t(
                          item.enabled ? 'mobile.projects.scheduleEnabledOn' : 'mobile.projects.scheduleEnabledOff',
                        )}
                        onPress={() => {
                          setBusyKey(`toggle:${item.id}`);
                          void props
                            .onToggleScheduleEnabled?.(item.id, !item.enabled, item.version)
                            .finally(() => setBusyKey(null));
                        }}
                      />
                    ) : null}
                    <GhostBtn
                      theme={theme}
                      primary
                      disabled={!canRun || busyKey === item.id}
                      label={t(item.terminalIssue ? 'mobile.flows.scheduleRerunNow' : 'mobile.projects.runNow')}
                      onPress={() => {
                        setBusyKey(item.id);
                        void props.onRunNow(item.id, item.version).finally(() => setBusyKey(null));
                      }}
                    />
                  </View>
                ) : null}
              </View>
            </View>
          );
        })
      )}

      {archivedScheduleItems.length > 0 ? (
        <View style={{ gap: 6, marginTop: 4 }}>
          <Pressable
            onPress={() => setShowArchivedSchedules((prev) => !prev)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 4 }}
          >
            <Reicon
              name={showArchivedSchedules ? 'chevronDown' : 'chevronRight'}
              color={c.muted}
              size={13}
              boxSize={16}
            />
            <Text style={[styles.metaText, { color: c.muted, fontWeight: '600' }]}>
              {t('mobile.flows.scheduleArchivedCollapsed', { count: archivedScheduleItems.length })}
            </Text>
          </Pressable>
          {showArchivedSchedules
            ? archivedScheduleItems.map((item) => {
                const canOpenDetail = item.kind === 'schedule' && props.isOwner && Boolean(props.onOpenScheduleDetail);
                const readableCadence = formatProjectAutomationCadence(item, props.globalSchedules, language);
                const reasonKey =
                  item.archivedReason === 'completed_once'
                    ? 'mobile.flows.scheduleReasonCompletedOnce'
                    : item.archivedReason === 'end_time_reached'
                      ? 'mobile.flows.scheduleReasonEndTimeReached'
                      : item.archivedReason === 'max_runs_reached'
                        ? 'mobile.flows.scheduleReasonMaxRunsReached'
                        : item.archivedReason === 'completed_by_agent'
                          ? 'mobile.flows.scheduleReasonCompletedByAgent'
                          : 'mobile.flows.scheduleReasonManualArchive';
                return (
                  <Pressable
                    key={item.id}
                    onPress={() => {
                      if (canOpenDetail) props.onOpenScheduleDetail?.(item.id);
                      else setInspectSchedule(item);
                    }}
                    style={[
                      styles.scheduleCardShell,
                      { backgroundColor: c.surfaceL2, borderColor: c.border, opacity: 0.75 },
                    ]}
                  >
                    <View style={styles.scheduleCardBody}>
                      <View style={styles.flexGap2}>
                        <View style={styles.scheduleTitleRow}>
                          <Text style={[styles.fileName, { color: c.muted }]} numberOfLines={1}>
                            {item.name}
                          </Text>
                          <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                        </View>
                        <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                          {`${item.targetName} · ${readableCadence} · ${t(reasonKey)}`}
                        </Text>
                      </View>
                    </View>
                  </Pressable>
                );
              })
            : null}
        </View>
      ) : null}

      {props.changes ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: c.muted, marginTop: 8 }]}>
            {t('mobile.projects.aiChangesTitle')}
          </Text>
          {props.changes.length === 0 ? (
            <Text style={[styles.metaText, { color: c.muted, paddingHorizontal: 4 }]}>
              {t('mobile.projects.noAiChanges')}
            </Text>
          ) : (
            props.changes.map((cs) => (
              <Pressable
                key={cs.id}
                onPress={() => void openChangeDetail(cs)}
                style={[styles.fileRow, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
              >
                <Reicon name="fileCode" color={c.textSecondary} size={14} boxSize={18} />
                <View style={styles.flexGap2}>
                  <Text style={[styles.rowFileName, { color: c.text }]} numberOfLines={1}>
                    {cs.files?.[0]?.path ?? cs.id}
                  </Text>
                  <Text style={[styles.metaText, { color: c.muted }]}>
                    {cs.fileCount} · +{cs.additions} / -{cs.deletions}
                    {cs.workspaceState === 'undone' ? ` · ${t('mobile.projects.changeUndoneBadge')}` : ''}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
              </Pressable>
            ))
          )}
        </View>
      ) : null}

      <MobileProjectDiffModal
        visible={Boolean(inspectingId)}
        theme={theme}
        language={language}
        loading={loadingDiff}
        detail={diffDetail}
        canMutate={Boolean(props.isOwner || props.canEdit)}
        onUndoTurn={props.onUndoChangeSet}
        onReapplyTurn={props.onReapplyChangeSet}
        onRevertHunk={props.onRevertChangeHunk}
        onReloadDetail={props.onLoadChangeDetail}
        onOpenFile={props.onOpenChangedFile}
        onOpenConversation={props.onOpenChangeConversation}
        onClose={() => setInspectingId(null)}
      />

      <SafeModal
        visible={Boolean(inspectSchedule)}
        transparent
        animationType="fade"
        onRequestClose={() => setInspectSchedule(null)}
        onDismiss={onInspectScheduleDismiss}
      >
        <View style={[styles.viewerSheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setInspectSchedule(null)} />
          <View
            style={[
              styles.viewerSheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
                paddingBottom: Math.max(24, insets.bottom + 12),
              },
            ]}
          >
            <View style={[styles.viewerSheetGrabber, { backgroundColor: c.fieldBorder }]} />
            <View style={[styles.viewerSheetHead, { borderBottomColor: c.border }]}>
              <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                {retainedInspectSchedule?.name ?? t('mobile.projects.scheduleInspectTitle')}
              </Text>
              <Pressable onPress={() => setInspectSchedule(null)} hitSlop={8}>
                <Reicon name="x" color={c.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
            {retainedInspectSchedule ? (
              <View style={{ padding: 16, gap: 8 }}>
                <Text style={[styles.metaText, { color: c.muted }]}>
                  {retainedInspectSchedule.targetName} ·{' '}
                  {formatProjectAutomationCadence(retainedInspectSchedule, props.globalSchedules, language)} ·{' '}
                  {t(
                    retainedInspectSchedule.enabled
                      ? 'mobile.projects.scheduleEnabledOn'
                      : 'mobile.projects.scheduleEnabledOff',
                  )}
                </Text>
                {retainedInspectSchedule.lastSummary ? (
                  <Text style={[styles.proseText, { color: c.text }]}>{retainedInspectSchedule.lastSummary}</Text>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      </SafeModal>
    </ScrollView>
  );
}
