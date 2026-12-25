import { useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, TextInput, View, type ListRenderItemInfo } from 'react-native';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import type {
  MobileMemoryBudget,
  MobileMemoryCandidate,
  MobileMemoryItem,
  MobileMemoryReviewSettings,
  MobileMemoryReviewWriteMode,
  MobileMemoryUndoPreview,
  MobileMemoryUndoResult,
} from '../controlAndInsightsStore';

export type MobileMemoryFilter = 'active' | 'essential' | 'searchable' | 'retired';

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function addDaysLocalIso(days: number): string {
  const target = new Date(Date.now() + days * 86_400_000);
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
}

function localTodayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function MobileMemoryTab(props: {
  language: MobileLanguage;
  botId: string;
  items: MobileMemoryItem[];
  budget: MobileMemoryBudget | null;
  candidates: MobileMemoryCandidate[];
  query: string;
  filter: MobileMemoryFilter;
  error: string | null;
  busy: boolean;
  canWriteMemory?: boolean;
  canReviewMemoryCandidates?: boolean;
  memoryLifecycleSupported?: boolean;
  memoryOptOutSupported?: boolean;
  onQueryChange: (text: string) => void;
  onFilterChange: (next: MobileMemoryFilter) => void;
  onRefresh: () => Promise<void>;
  onRun: (task: () => Promise<string | undefined> | Promise<void>, successText?: string) => void;
  onSaveMemory?: (input: {
    botId: string;
    text: string;
    tier?: 'essential' | 'searchable';
  }) => Promise<MobileMemoryItem | undefined>;
  onDeleteMemory?: (botId: string, id: string, expectedVersion: number) => Promise<void>;
  onDismissMemory?: (botId: string, id: string, expectedVersion: number) => Promise<unknown>;
  onRevertAutoUpdate?: (botId: string, id: string, expectedVersion: number) => Promise<unknown>;
  onAckAutoUpdate?: (botId: string, id: string, expectedVersion: number) => Promise<unknown>;
  onApproveCandidate?: (
    botId: string,
    candidateId: string,
    expectedVersion: number,
    editedText?: string,
  ) => Promise<void>;
  onRejectCandidate?: (botId: string, candidateId: string, expectedVersion: number) => Promise<void>;
  onSetMemoryTier?: (
    botId: string,
    id: string,
    expectedVersion: number,
    tier: 'essential' | 'searchable',
  ) => Promise<unknown>;
  onSetMemoryPinned?: (botId: string, id: string, expectedVersion: number, pinned: boolean) => Promise<unknown>;
  onSetMemoryExpiry?: (botId: string, id: string, expectedVersion: number, until: string | null) => Promise<unknown>;
  onRestoreRetiredMemory?: (botId: string, id: string, expectedVersion: number) => Promise<unknown>;
  onCurateMemoryNow?: (botId: string) => Promise<unknown>;
  onPreviewUndoCuration?: (botId: string, batchId: string) => Promise<MobileMemoryUndoPreview>;
  onUndoCurationBatch?: (
    botId: string,
    batchId: string,
    mode?: 'strict' | 'skip_conflicts',
  ) => Promise<MobileMemoryUndoResult>;
  reviewSettings?: MobileMemoryReviewSettings | null;
  onSaveReviewWriteMode?: (mode: MobileMemoryReviewWriteMode) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const [newDraft, setNewDraft] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingConflictBatchId, setPendingConflictBatchId] = useState<string | null>(null);
  const [editingCandidateId, setEditingCandidateId] = useState<string | null>(null);
  const [editingCandidateDraft, setEditingCandidateDraft] = useState('');

  const visibleItems = useMemo(() => {
    if (props.error) return [];
    if (props.filter === 'essential') return props.items.filter((row) => row.tier === 'essential');
    if (props.filter === 'searchable') return props.items.filter((row) => row.tier === 'searchable');
    return props.items;
  }, [props.error, props.filter, props.items]);

  const budget = props.budget;
  const pinnedPct = budget
    ? Math.min(100, Math.round(((budget.pinnedBytes ?? 0) / Math.max(1, budget.essentialLimit)) * 100))
    : 0;
  const unpinnedPct = budget
    ? Math.min(
        100 - pinnedPct,
        Math.round(
          (Math.max(0, budget.essentialBytes - (budget.pinnedBytes ?? 0)) / Math.max(1, budget.essentialLimit)) * 100,
        ),
      )
    : 0;
  const latestBatch = props.memoryLifecycleSupported ? (budget?.latestUndoableBatch ?? null) : null;
  const today = localTodayIso();

  const filters: Array<[MobileMemoryFilter, string]> = [
    ['active', tMobile(props.language, 'mobile.bots.memoryFilterActive')],
    ['essential', tMobile(props.language, 'mobile.bots.memoryFilterEssential')],
    ['searchable', tMobile(props.language, 'mobile.bots.memoryFilterSearchable')],
    ...(props.memoryLifecycleSupported
      ? ([['retired', tMobile(props.language, 'mobile.bots.memoryFilterRetired')]] as Array<
          [MobileMemoryFilter, string]
        >)
      : []),
  ];

  return (
    <FlatList
      data={visibleItems}
      keyExtractor={(item) => item.id}
      style={{ maxHeight: 470 }}
      contentContainerStyle={{ padding: 16, gap: 10 }}
      keyboardShouldPersistTaps="handled"
      initialNumToRender={12}
      maxToRenderPerBatch={10}
      windowSize={5}
      ListHeaderComponent={
        <View style={{ gap: 10, marginBottom: 4 }}>
          {budget ? (
            <View
              style={[styles.metricBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.essentialMemoryBudget')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                  {formatKb(budget.essentialBytes)} / {formatKb(budget.essentialLimit)} · {budget.searchableCount}{' '}
                  {tMobile(props.language, 'mobile.bots.searchable')}
                </Text>
              </View>
              {(budget.pinnedBytes ?? 0) > 0 ? (
                <Text style={{ color: theme.colors.muted, fontSize: 11 }}>
                  {tMobile(props.language, 'mobile.bots.memoryPinnedBudget', {
                    pinnedBytes: formatKb(budget.pinnedBytes ?? 0),
                    pinnedLimit: formatKb(budget.pinnedLimit ?? 6_144),
                  })}
                </Text>
              ) : null}
              <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                <View style={[styles.barSegment, { width: `${pinnedPct}%`, backgroundColor: theme.colors.accent }]} />
                <View style={[styles.barSegment, { width: `${unpinnedPct}%`, backgroundColor: theme.colors.muted }]} />
              </View>
            </View>
          ) : null}

          <View style={styles.filterRow}>
            {filters.map(([key, label]) => {
              const active = props.filter === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => props.onFilterChange(key)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: active ? theme.colors.quiet : 'transparent',
                      borderColor: active ? theme.colors.border : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 12,
                      fontWeight: active ? '600' : '400',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
            {props.canWriteMemory && props.memoryLifecycleSupported && props.onCurateMemoryNow ? (
              <Pressable
                disabled={props.busy}
                onPress={() =>
                  props.onRun(async () => {
                    await props.onCurateMemoryNow!(props.botId);
                    await props.onRefresh();
                    return tMobile(props.language, 'mobile.bots.memoryCurateStarted');
                  })
                }
                style={[styles.filterChip, { borderColor: theme.colors.border, marginLeft: 'auto' }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.bots.memoryCurateNow')}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {props.canReviewMemoryCandidates &&
          props.memoryLifecycleSupported &&
          props.reviewSettings &&
          props.onSaveReviewWriteMode ? (
            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.bots.memoryReviewWriteMode')}
              </Text>
              <View style={styles.filterRow}>
                {(
                  [
                    ['auto_searchable', 'mobile.bots.memoryReviewModeAuto'],
                    ['suggest_only', 'mobile.bots.memoryReviewModeSuggest'],
                    ['off', 'mobile.bots.memoryReviewModeOff'],
                  ] as const
                ).map(([mode, labelKey]) => {
                  const active = props.reviewSettings?.writeMode === mode;
                  return (
                    <Pressable
                      key={mode}
                      disabled={props.busy || active}
                      onPress={() =>
                        props.onRun(
                          () => props.onSaveReviewWriteMode!(mode),
                          tMobile(props.language, 'mobile.bots.memoryReviewModeUpdated'),
                        )
                      }
                      style={[
                        styles.filterChip,
                        {
                          backgroundColor: active ? theme.colors.quiet : 'transparent',
                          borderColor: active ? theme.colors.border : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.text : theme.colors.muted,
                          fontSize: 11.5,
                          fontWeight: active ? '600' : '400',
                        }}
                      >
                        {tMobile(props.language, labelKey)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {latestBatch && props.canWriteMemory && props.onUndoCurationBatch ? (
            <View
              style={[styles.curationBanner, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
            >
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.text, fontSize: 12, flex: 1 }}>
                  {(() => {
                    const c = latestBatch.counts;
                    const parts: string[] = [];
                    if ((c.added ?? 0) > 0)
                      parts.push(
                        tMobile(props.language, 'mobile.bots.memoryCurationAddedCount', { count: c.added ?? 0 }),
                      );
                    if ((c.updated ?? 0) > 0)
                      parts.push(
                        tMobile(props.language, 'mobile.bots.memoryCurationUpdatedCount', { count: c.updated ?? 0 }),
                      );
                    if (c.merged > 0)
                      parts.push(tMobile(props.language, 'mobile.bots.memoryCurationMergedCount', { count: c.merged }));
                    if (c.demoted > 0)
                      parts.push(
                        tMobile(props.language, 'mobile.bots.memoryCurationDemotedCount', { count: c.demoted }),
                      );
                    if (c.retired > 0)
                      parts.push(
                        tMobile(props.language, 'mobile.bots.memoryCurationRetiredCount', { count: c.retired }),
                      );
                    if (c.expired > 0)
                      parts.push(
                        tMobile(props.language, 'mobile.bots.memoryCurationExpiredCount', { count: c.expired }),
                      );
                    const summary = parts.join(' · ') || '0';
                    return tMobile(
                      props.language,
                      latestBatch.trigger === 'review_auto_settle'
                        ? 'mobile.bots.memoryAutoSavedBanner'
                        : 'mobile.bots.memoryCuratedBanner',
                      { date: latestBatch.localDate, summary },
                    );
                  })()}
                </Text>
                <Pressable
                  disabled={props.busy}
                  onPress={() =>
                    props.onRun(async () => {
                      if (pendingConflictBatchId === latestBatch.id) {
                        const res = await props.onUndoCurationBatch!(props.botId, latestBatch.id, 'skip_conflicts');
                        setPendingConflictBatchId(null);
                        await props.onRefresh();
                        return tMobile(props.language, 'mobile.bots.memoryCurationUndoneNotice', {
                          count: res.restoredCount,
                        });
                      }
                      if (props.onPreviewUndoCuration) {
                        const preview = await props.onPreviewUndoCuration(props.botId, latestBatch.id);
                        if (!preview.canStrictUndo && preview.conflicts.length > 0) {
                          if (preview.restorableCount <= 0) {
                            setPendingConflictBatchId(null);
                            return tMobile(props.language, 'mobile.bots.memoryCurationNothingRestorable', {
                              conflictCount: preview.conflicts.length,
                            });
                          }
                          setPendingConflictBatchId(latestBatch.id);
                          return tMobile(props.language, 'mobile.bots.memoryCurationConflictNotice', {
                            conflictCount: preview.conflicts.length,
                            restorableCount: preview.restorableCount,
                          });
                        }
                      }
                      const res = await props.onUndoCurationBatch!(props.botId, latestBatch.id, 'strict');
                      setPendingConflictBatchId(null);
                      await props.onRefresh();
                      return tMobile(props.language, 'mobile.bots.memoryCurationUndoneNotice', {
                        count: res.restoredCount,
                      });
                    })
                  }
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.memoryCurationUndoBatch')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          <TextInput
            value={props.query}
            onChangeText={props.onQueryChange}
            placeholder={tMobile(props.language, 'mobile.bots.searchBotMemories')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border,
                color: theme.colors.text,
              },
            ]}
          />

          {props.canWriteMemory && props.onSaveMemory && props.filter !== 'retired' ? (
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                value={newDraft}
                onChangeText={setNewDraft}
                placeholder={tMobile(props.language, 'mobile.bots.addANewMemory')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    flex: 1,
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
              <Pressable
                disabled={props.busy || !newDraft.trim()}
                onPress={() =>
                  props.onRun(async () => {
                    const saved = await props.onSaveMemory!({
                      botId: props.botId,
                      text: newDraft.trim(),
                      tier: 'essential',
                    });
                    setNewDraft('');
                    await props.onRefresh();
                    const overflowCount = saved?.overflowed?.length ?? 0;
                    if (overflowCount > 0) {
                      return tMobile(props.language, 'mobile.bots.memoryOverflowSaved', { count: overflowCount });
                    }
                    return tMobile(props.language, 'mobile.bots.memorySaved');
                  })
                }
                style={[
                  styles.pillBtn,
                  {
                    backgroundColor: theme.colors.action,
                    borderColor: theme.colors.action,
                    opacity: props.busy || !newDraft.trim() ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'common.action.add')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {props.candidates.length > 0 && props.canReviewMemoryCandidates ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.pendingMemoryCandidates', { count: props.candidates.length })}
              </Text>
              {props.candidates.map((cand) => {
                const isEditing = editingCandidateId === cand.id;
                const prevTarget = cand.targetMemoryId
                  ? props.items.find((it) => it.id === cand.targetMemoryId)
                  : undefined;
                const previousText =
                  prevTarget?.text && prevTarget.text.trim() !== cand.text.trim() ? prevTarget.text.trim() : undefined;
                return (
                  <View
                    key={cand.id}
                    style={[
                      styles.memoryRow,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                    ]}
                  >
                    {previousText ? (
                      <Text
                        style={{
                          color: theme.colors.muted,
                          fontSize: 12,
                          lineHeight: 17,
                          textDecorationLine: 'line-through',
                        }}
                        numberOfLines={2}
                      >
                        {tMobile(props.language, 'mobile.bots.memoryPreviousText', { text: previousText })}
                      </Text>
                    ) : null}
                    {isEditing ? (
                      <>
                        <TextInput
                          multiline
                          value={editingCandidateDraft}
                          onChangeText={setEditingCandidateDraft}
                          placeholder={tMobile(props.language, 'inbox.editMemoryPlaceholder')}
                          placeholderTextColor={theme.colors.muted}
                          style={[
                            styles.input,
                            {
                              minHeight: 68,
                              textAlignVertical: 'top',
                              backgroundColor: theme.colors.surface,
                              borderColor: theme.colors.border,
                              color: theme.colors.text,
                            },
                          ]}
                        />
                        <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                          <Pressable
                            disabled={props.busy}
                            onPress={() => {
                              setEditingCandidateId(null);
                              setEditingCandidateDraft('');
                            }}
                            style={[
                              styles.pillBtn,
                              { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                            ]}
                          >
                            <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                              {tMobile(props.language, 'inbox.action.cancel')}
                            </Text>
                          </Pressable>
                          {props.onApproveCandidate ? (
                            <Pressable
                              disabled={props.busy || !editingCandidateDraft.trim()}
                              onPress={() =>
                                props.onRun(
                                  async () => {
                                    await props.onApproveCandidate!(
                                      props.botId,
                                      cand.id,
                                      cand.version,
                                      editingCandidateDraft.trim(),
                                    );
                                    setEditingCandidateId(null);
                                    setEditingCandidateDraft('');
                                    await props.onRefresh();
                                  },
                                  tMobile(props.language, 'mobile.bots.candidateApproved'),
                                )
                              }
                              style={[
                                styles.pillBtn,
                                {
                                  backgroundColor: theme.colors.ctaNeutral,
                                  borderColor: theme.colors.ctaNeutral,
                                  opacity: props.busy || !editingCandidateDraft.trim() ? 0.45 : 1,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12, fontWeight: '600' }}>
                                {tMobile(props.language, 'inbox.action.saveApply')}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      </>
                    ) : (
                      <>
                        <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }}>{cand.text}</Text>
                        <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                          {props.onApproveCandidate ? (
                            <Pressable
                              disabled={props.busy}
                              onPress={() => {
                                setEditingCandidateId(cand.id);
                                setEditingCandidateDraft(cand.text);
                              }}
                              style={[
                                styles.pillBtn,
                                { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                              ]}
                            >
                              <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                                {tMobile(props.language, 'inbox.action.edit')}
                              </Text>
                            </Pressable>
                          ) : null}
                          {props.onRejectCandidate ? (
                            <Pressable
                              disabled={props.busy}
                              onPress={() =>
                                props.onRun(
                                  async () => {
                                    await props.onRejectCandidate!(props.botId, cand.id, cand.version);
                                    await props.onRefresh();
                                  },
                                  tMobile(props.language, 'mobile.bots.candidateRejected'),
                                )
                              }
                              style={[
                                styles.pillBtn,
                                { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                              ]}
                            >
                              <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                                {tMobile(props.language, 'mobile.bots.reject')}
                              </Text>
                            </Pressable>
                          ) : null}
                          {props.onApproveCandidate ? (
                            <Pressable
                              disabled={props.busy}
                              onPress={() =>
                                props.onRun(
                                  async () => {
                                    await props.onApproveCandidate!(props.botId, cand.id, cand.version);
                                    await props.onRefresh();
                                  },
                                  tMobile(props.language, 'mobile.bots.candidateApproved'),
                                )
                              }
                              style={[
                                styles.pillBtn,
                                { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral },
                              ]}
                            >
                              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12, fontWeight: '600' }}>
                                {tMobile(props.language, 'mobile.bots.approve')}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      </>
                    )}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
          {props.error ?? tMobile(props.language, 'mobile.bots.noMemoriesFound')}
        </Text>
      }
      renderItem={({ item }: ListRenderItemInfo<MobileMemoryItem>) => {
        const isRetired = item.status === 'retired';
        const isExpired = Boolean(item.until && today > item.until);
        const isExpanded = expandedId === item.id;
        const isAutoGenerated = item.sourceKind === 'auto_chat' || item.sourceKind === 'auto_review';
        const unackedAutoUpdate =
          !isRetired && item.lastAutoUpdate && item.lastAutoUpdate.acknowledged !== true
            ? item.lastAutoUpdate
            : undefined;
        const retiredReasonText =
          item.retiredReason === 'expired'
            ? tMobile(props.language, 'mobile.bots.memoryRetiredReasonExpired')
            : item.retiredReason === 'merged'
              ? tMobile(props.language, 'mobile.bots.memoryRetiredReasonMerged')
              : item.retiredReason === 'contradicted'
                ? tMobile(props.language, 'mobile.bots.memoryRetiredReasonContradicted')
                : item.retiredReason === 'rejected_by_user'
                  ? tMobile(props.language, 'mobile.bots.memoryRetiredReasonRejected')
                  : tMobile(props.language, 'mobile.bots.memoryRetiredReasonObsolete');
        return (
          <Pressable
            onPress={() => setExpandedId(isExpanded ? null : item.id)}
            style={[styles.memoryRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }}>{item.text}</Text>
            {unackedAutoUpdate ? (
              <View
                style={{
                  borderLeftWidth: 1.5,
                  borderLeftColor: theme.colors.info,
                  paddingLeft: 8,
                  gap: 4,
                  marginTop: 2,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.muted,
                    fontSize: 12,
                    lineHeight: 17,
                    textDecorationLine: 'line-through',
                  }}
                  numberOfLines={2}
                >
                  {tMobile(props.language, 'mobile.bots.memoryAutoUpdatedPrevious', {
                    text: unackedAutoUpdate.previousText,
                  })}
                </Text>
                {props.canWriteMemory && props.memoryOptOutSupported ? (
                  <View style={{ flexDirection: 'row', gap: 12 }}>
                    {props.onRevertAutoUpdate ? (
                      <Pressable
                        disabled={props.busy}
                        onPress={() =>
                          props.onRun(
                            async () => {
                              await props.onRevertAutoUpdate!(props.botId, item.id, item.version);
                              await props.onRefresh();
                            },
                            tMobile(props.language, 'mobile.bots.memoryRevertedNotice'),
                          )
                        }
                        hitSlop={6}
                      >
                        <Text style={{ color: theme.colors.info, fontSize: 12, fontWeight: '600' }}>
                          {tMobile(props.language, 'mobile.bots.memoryRevertAutoUpdate')}
                        </Text>
                      </Pressable>
                    ) : null}
                    {props.onAckAutoUpdate ? (
                      <Pressable
                        disabled={props.busy}
                        onPress={() =>
                          props.onRun(async () => {
                            await props.onAckAutoUpdate!(props.botId, item.id, item.version);
                            await props.onRefresh();
                          })
                        }
                        hitSlop={6}
                      >
                        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                          {tMobile(props.language, 'mobile.bots.memoryAckAutoUpdate')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
            {isRetired && item.retiredNote ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{item.retiredNote}</Text>
            ) : null}
            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {isRetired
                  ? retiredReasonText
                  : item.tier === 'essential'
                    ? tMobile(props.language, 'mobile.bots.essential2')
                    : tMobile(props.language, 'mobile.bots.searchable2')}
                {!isRetired && unackedAutoUpdate
                  ? ` · ${tMobile(props.language, 'mobile.bots.memoryAutoUpdatedTag')}`
                  : !isRetired && isAutoGenerated
                    ? ` · ${tMobile(props.language, 'mobile.bots.memorySourceAuto')}`
                    : ''}
                {!isRetired && item.pinned && !isExpired
                  ? ` · ${tMobile(props.language, 'mobile.bots.memoryPinned')}`
                  : ''}
                {!isRetired && item.pinned && isExpired
                  ? ` · ${tMobile(props.language, 'mobile.bots.memoryExpiredPinned')}`
                  : ''}
                {!isRetired && item.until && !(item.pinned && isExpired)
                  ? isExpired
                    ? ` · ${tMobile(props.language, 'mobile.bots.memoryExpiredTag')}`
                    : ` · ${tMobile(props.language, 'mobile.bots.memoryUntilTag', { date: item.until })}`
                  : ''}
              </Text>
              {props.canWriteMemory && isRetired && props.onRestoreRetiredMemory ? (
                <Pressable
                  disabled={props.busy}
                  onPress={() =>
                    props.onRun(async () => {
                      await props.onRestoreRetiredMemory!(props.botId, item.id, item.version);
                      await props.onRefresh();
                    })
                  }
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.memoryRestore')}
                  </Text>
                </Pressable>
              ) : props.canWriteMemory &&
                !isRetired &&
                isAutoGenerated &&
                props.memoryOptOutSupported &&
                props.onDismissMemory ? (
                <Pressable
                  disabled={props.busy}
                  onPress={() =>
                    props.onRun(
                      async () => {
                        await props.onDismissMemory!(props.botId, item.id, item.version);
                        await props.onRefresh();
                      },
                      tMobile(props.language, 'mobile.bots.memoryDismissedNotice'),
                    )
                  }
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.memoryDismissAuto')}
                  </Text>
                </Pressable>
              ) : props.canWriteMemory && props.onDeleteMemory ? (
                <Pressable
                  disabled={props.busy}
                  onPress={() =>
                    props.onRun(
                      async () => {
                        await props.onDeleteMemory!(props.botId, item.id, item.version);
                        await props.onRefresh();
                      },
                      tMobile(props.language, 'mobile.bots.memoryDeleted'),
                    )
                  }
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.action.delete')}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {isExpanded && props.canWriteMemory && props.memoryLifecycleSupported && !isRetired ? (
              <View style={styles.expandedActions}>
                {props.onSetMemoryPinned ? (
                  <Pressable
                    disabled={props.busy}
                    onPress={() =>
                      props.onRun(async () => {
                        await props.onSetMemoryPinned!(props.botId, item.id, item.version, !item.pinned);
                        await props.onRefresh();
                      })
                    }
                    style={[styles.smallBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
                  >
                    <Text style={{ color: item.pinned ? theme.colors.accent : theme.colors.text, fontSize: 11.5 }}>
                      {tMobile(props.language, item.pinned ? 'mobile.bots.memoryUnpin' : 'mobile.bots.memoryPin')}
                    </Text>
                  </Pressable>
                ) : null}
                {props.onSetMemoryTier ? (
                  <Pressable
                    disabled={props.busy}
                    onPress={() =>
                      props.onRun(async () => {
                        await props.onSetMemoryTier!(
                          props.botId,
                          item.id,
                          item.version,
                          item.tier === 'essential' ? 'searchable' : 'essential',
                        );
                        await props.onRefresh();
                      })
                    }
                    style={[styles.smallBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 11.5 }}>
                      {tMobile(
                        props.language,
                        item.tier === 'essential'
                          ? 'mobile.bots.memoryMoveToSearchable'
                          : 'mobile.bots.memoryMoveToEssential',
                      )}
                    </Text>
                  </Pressable>
                ) : null}
                {props.onSetMemoryExpiry ? (
                  <>
                    <Pressable
                      disabled={props.busy}
                      onPress={() =>
                        props.onRun(async () => {
                          await props.onSetMemoryExpiry!(props.botId, item.id, item.version, addDaysLocalIso(7));
                          await props.onRefresh();
                        })
                      }
                      style={[
                        styles.smallBtn,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet },
                      ]}
                    >
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5 }}>
                        {tMobile(props.language, 'mobile.bots.memoryExpiry7d')}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={props.busy}
                      onPress={() =>
                        props.onRun(async () => {
                          await props.onSetMemoryExpiry!(props.botId, item.id, item.version, addDaysLocalIso(30));
                          await props.onRefresh();
                        })
                      }
                      style={[
                        styles.smallBtn,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet },
                      ]}
                    >
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5 }}>
                        {tMobile(props.language, 'mobile.bots.memoryExpiry30d')}
                      </Text>
                    </Pressable>
                    {item.until ? (
                      <Pressable
                        disabled={props.busy}
                        onPress={() =>
                          props.onRun(async () => {
                            await props.onSetMemoryExpiry!(props.botId, item.id, item.version, null);
                            await props.onRefresh();
                          })
                        }
                        style={[
                          styles.smallBtn,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet },
                        ]}
                      >
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5 }}>
                          {tMobile(props.language, 'mobile.bots.memoryExpiryClear')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </>
                ) : null}
                {isAutoGenerated && props.memoryOptOutSupported && props.onDeleteMemory ? (
                  <Pressable
                    disabled={props.busy}
                    onPress={() =>
                      props.onRun(
                        async () => {
                          await props.onDeleteMemory!(props.botId, item.id, item.version);
                          await props.onRefresh();
                        },
                        tMobile(props.language, 'mobile.bots.memoryDeleted'),
                      )
                    }
                    style={[styles.smallBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
                  >
                    <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5 }}>
                      {tMobile(props.language, 'common.action.delete')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </Pressable>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  metricBox: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 6,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  barTrack: {
    flexDirection: 'row',
    height: 6,
    borderRadius: 99,
    overflow: 'hidden',
  },
  barSegment: {
    height: '100%',
  },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  filterChip: {
    borderWidth: 1,
    borderRadius: 99,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  curationBanner: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13.5,
  },
  pillBtn: {
    borderWidth: 1,
    borderRadius: 99,
    paddingHorizontal: 12,
    paddingVertical: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  memoryRow: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 6,
  },
  expandedActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingTop: 6,
  },
  smallBtn: {
    borderWidth: 1,
    borderRadius: 99,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
});
