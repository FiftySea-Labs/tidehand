import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import type { MobileBotSummary, MobileConversationItem } from '../features/bots/botChatStore';
import type {
  MobileFollowUpRecord,
  MobileMemoryBudget,
  MobileMemoryCandidate,
  MobileMemoryItem,
  MobileRewindPreview,
  MobileRunInspectDetail,
  MobileSessionContextSnapshot,
} from '../features/bots/controlAndInsightsStore';
import {
  formatCompactTokens,
  formatEffortLabel,
  type ResolvedMobileModelSelection,
} from '../features/bots/modelSelection';
import type { MobileScheduleSummary } from '../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ContextRing } from './ContextRing';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { RunActivityPanel } from './RunActivityPanel';

/**
 * Mobile BOT Inspector Sheet surfacing already-allowlisted Host capabilities:
 * - Overview: context gauge + compact (`conversations.context/compact`), archived session
 *   restore (`conversations.restore`), and 1-tap "Start group chat with this BOT…";
 * - Memory: read-only memory budget & keyword search (`memory.budget/list/search`);
 * - Activity: pending Follow-Ups (`followUps.list/respond/ignore/close`) & linked schedules.
 */
export function BotInspectorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  bot: MobileBotSummary | undefined;
  sessionId?: string;
  resolvedModel?: ResolvedMobileModelSelection;
  initialContext?: MobileSessionContextSnapshot | null;
  canChat: boolean;
  canSwitchModel: boolean;
  canReadWorkspace: boolean;
  canStartGroupChat: boolean;
  canEditBot?: boolean;
  canCreateSchedule?: boolean;
  canInspectCapabilities?: boolean;
  canWriteMemory?: boolean;
  canReviewMemoryCandidates?: boolean;
  archivedConversations: readonly MobileConversationItem[];
  schedules: readonly MobileScheduleSummary[];
  onLoadContext: (botId: string, sessionId?: string) => Promise<MobileSessionContextSnapshot | null>;
  onContextUpdated?: (snap: MobileSessionContextSnapshot | null) => void;
  onCompactContext: (botId: string, sessionId: string) => Promise<void>;
  onRestoreConversation: (botId: string, sessionId: string, expectedVersion?: number) => Promise<void>;
  onLoadMemory: (
    botId: string,
    query?: string,
  ) => Promise<{ items: MobileMemoryItem[]; budget: MobileMemoryBudget | null }>;
  onSaveMemory?: (input: { botId: string; text: string; tier?: 'essential' | 'searchable' }) => Promise<unknown>;
  onDeleteMemory?: (botId: string, id: string, expectedVersion: number) => Promise<void>;
  onLoadCandidates?: (botId: string) => Promise<MobileMemoryCandidate[]>;
  onApproveCandidate?: (botId: string, candidateId: string, expectedVersion: number) => Promise<void>;
  onRejectCandidate?: (botId: string, candidateId: string, expectedVersion: number) => Promise<void>;
  onLoadFollowUps: (botId: string) => Promise<MobileFollowUpRecord[]>;
  onRespondFollowUp: (botId: string, followUp: MobileFollowUpRecord, text: string) => Promise<void>;
  onIgnoreFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  onCloseFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  onOpenModelPicker: () => void;
  onOpenWorkspaceFiles: () => void;
  onOpenCapabilities?: () => void;
  onEditBot?: () => void;
  onCreateSchedule?: () => void;
  onStartGroupChat: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [tab, setTab] = useState<'overview' | 'memory' | 'activity'>('overview');
  const [contextSnap, setContextSnap] = useState<MobileSessionContextSnapshot | null>(props.initialContext ?? null);
  const [memoryItems, setMemoryItems] = useState<MobileMemoryItem[]>([]);
  const [memoryBudget, setMemoryBudget] = useState<MobileMemoryBudget | null>(null);
  const [memoryCandidates, setMemoryCandidates] = useState<MobileMemoryCandidate[]>([]);
  const [newMemoryDraft, setNewMemoryDraft] = useState('');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [followUps, setFollowUps] = useState<MobileFollowUpRecord[]>([]);
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const bot = props.bot;
  const botId = bot?.id;
  const memoryReqSeqRef = useRef(0);
  const memorySearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (memorySearchTimerRef.current) {
        clearTimeout(memorySearchTimerRef.current);
        memorySearchTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (props.initialContext !== undefined) {
      setContextSnap(props.initialContext);
    }
  }, [props.initialContext]);

  const fetchMemories = useCallback(
    (targetBotId: string, rawQuery: string) => {
      const seq = ++memoryReqSeqRef.current;
      void props
        .onLoadMemory(targetBotId, rawQuery.trim() || undefined)
        .then((res) => {
          if (memoryReqSeqRef.current !== seq) return;
          setMemoryItems(res.items);
          setMemoryBudget(res.budget);
          setMemoryError(null);
        })
        .catch((err) => {
          if (memoryReqSeqRef.current !== seq) return;
          setMemoryItems([]);
          setMemoryBudget(null);
          setMemoryError(formatRemoteErrorMessage(err, props.language));
        });
    },
    [props.language, props.onLoadMemory],
  );

  useEffect(() => {
    if (!props.visible || !botId) return;
    setNotice(null);
    setMemoryError(null);
    if (tab === 'overview') {
      void props
        .onLoadContext(botId, props.sessionId)
        .then((snap) => {
          setContextSnap(snap);
          props.onContextUpdated?.(snap);
        })
        .catch(() => setContextSnap(null));
    } else if (tab === 'memory') {
      fetchMemories(botId, memoryQuery);
      if (props.canReviewMemoryCandidates && props.onLoadCandidates) {
        void props
          .onLoadCandidates(botId)
          .then(setMemoryCandidates)
          .catch(() => setMemoryCandidates([]));
      } else {
        setMemoryCandidates([]);
      }
    } else if (tab === 'activity') {
      void props
        .onLoadFollowUps(botId)
        .then(setFollowUps)
        .catch(() => setFollowUps([]));
    }
  }, [props.visible, tab, botId, props.sessionId]);

  const botSchedules = useMemo(
    () => props.schedules.filter((s) => s.mode === 'bot' && s.targetId === botId),
    [botId, props.schedules],
  );
  const openFollowUps = useMemo(
    () => followUps.filter((f) => f.status === 'pending' || f.status === 'queued' || f.status === 'awaiting'),
    [followUps],
  );

  async function run(task: () => Promise<void>, successText?: string) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await task();
      if (successText) setNotice(successText);
    } catch (err) {
      setNotice(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  const modelEffortLabel = props.resolvedModel
    ? formatEffortLabel(props.resolvedModel.effort, props.language, false)
    : null;
  const modelMetaParts: string[] = [];
  if (props.resolvedModel?.providerName) modelMetaParts.push(props.resolvedModel.providerName);
  if (modelEffortLabel) modelMetaParts.push(modelEffortLabel);
  if (props.resolvedModel?.fast) modelMetaParts.push(props.language === 'zh-CN' ? '极速' : 'Fast');
  if (props.resolvedModel?.source === 'workspace') {
    modelMetaParts.push(props.language === 'zh-CN' ? '跟随默认' : 'Default');
  }
  const contextPercent = contextSnap ? Math.max(0, Math.min(100, Math.round(contextSnap.percent))) : 0;
  const contextBarColor =
    contextPercent >= 90 ? theme.colors.danger : contextPercent >= 75 ? theme.colors.warning : theme.colors.accent;

  const actionRows: Array<{
    key: string;
    label: string;
    accent?: boolean;
    testID?: string;
    onPress: () => void;
  }> = [];
  if (bot?.hasWorkspace && props.canReadWorkspace) {
    actionRows.push({
      key: 'files',
      label: props.language === 'zh-CN' ? '浏览工作区文件' : 'Browse workspace files',
      onPress: () => {
        props.onClose();
        props.onOpenWorkspaceFiles();
      },
    });
  }
  if (props.canEditBot && props.onEditBot) {
    actionRows.push({
      key: 'edit',
      label: props.language === 'zh-CN' ? '编辑助手资料与安全策略' : 'Edit BOT profile & safety',
      testID: 'botInspector.editBot',
      onPress: () => {
        props.onClose();
        props.onEditBot?.();
      },
    });
  }
  if (props.canInspectCapabilities && props.onOpenCapabilities) {
    actionRows.push({
      key: 'capabilities',
      label: props.language === 'zh-CN' ? 'AI 能力与扩展 (MCP / 技能)' : 'AI Capabilities (MCP / Skills)',
      testID: 'botInspector.capabilities',
      onPress: () => {
        props.onClose();
        props.onOpenCapabilities?.();
      },
    });
  }
  if (props.canCreateSchedule && props.onCreateSchedule) {
    actionRows.push({
      key: 'schedule',
      label: props.language === 'zh-CN' ? '为此助手添加定时' : 'Add schedule for this BOT',
      onPress: () => {
        props.onClose();
        props.onCreateSchedule?.();
      },
    });
  }
  if (props.canStartGroupChat) {
    actionRows.push({
      key: 'group',
      label: props.language === 'zh-CN' ? '拉入其他助手发起群聊…' : 'Start group chat with this BOT…',
      accent: true,
      testID: 'botInspector.startGroupChat',
      onPress: () => {
        props.onClose();
        props.onStartGroupChat();
      },
    });
  }

  const handleMemoryQueryChange = useCallback(
    (q: string) => {
      setMemoryQuery(q);
      if (!botId) return;
      if (memorySearchTimerRef.current) clearTimeout(memorySearchTimerRef.current);
      memorySearchTimerRef.current = setTimeout(() => {
        fetchMemories(botId, q);
      }, 250);
    },
    [botId, fetchMemories],
  );

  if (!props.visible || !bot) return null;

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible && Boolean(bot)}
      onClose={props.onClose}
      maxHeightRatio={0.88}
      testID="botInspector.sheet"
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
            {bot?.name ?? 'BOT'}
          </Text>
          {bot?.summary ? (
            <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
              {bot.summary}
            </Text>
          ) : null}
        </View>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
        <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
          {(
            [
              ['overview', props.language === 'zh-CN' ? '概览' : 'Overview'],
              ['memory', props.language === 'zh-CN' ? '记忆' : 'Memory'],
              [
                'activity',
                openFollowUps.length > 0
                  ? props.language === 'zh-CN'
                    ? `动态 (${openFollowUps.length})`
                    : `Activity (${openFollowUps.length})`
                  : props.language === 'zh-CN'
                    ? '动态'
                    : 'Activity',
              ],
            ] as const
          ).map(([key, label]) => {
            const active = tab === key;
            return (
              <Pressable
                key={key}
                onPress={() => setTab(key)}
                style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.muted,
                    fontSize: 12.5,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {notice ? (
        <View style={[styles.noticeBar, { backgroundColor: theme.colors.quiet }]}>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>{notice}</Text>
        </View>
      ) : null}

      {bot && tab === 'overview' ? (
        <ScrollView
          contentContainerStyle={{ padding: 16, gap: 14 }}
          style={{ maxHeight: 470 }}
          keyboardShouldPersistTaps="handled"
        >
          {/* Top unified Model + Context summary block (aligned with Desktop BotInspector) */}
          <View
            testID="botInspector.modelContextSummary"
            style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
          >
            <Pressable
              disabled={!props.canSwitchModel}
              onPress={() => {
                props.onClose();
                props.onOpenModelPicker();
              }}
              testID="botInspector.modelRow"
              style={styles.summaryModelRow}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                  {props.language === 'zh-CN' ? '当前模型' : 'Model'}
                </Text>
                <Text
                  style={{
                    color: props.resolvedModel?.unavailable ? theme.colors.dangerFg : theme.colors.text,
                    fontSize: 15,
                    fontWeight: '600',
                  }}
                  numberOfLines={1}
                >
                  {props.resolvedModel?.label ?? (props.language === 'zh-CN' ? '加载中…' : 'Loading…')}
                </Text>
                {props.resolvedModel?.unavailable ? (
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }} numberOfLines={1}>
                    {props.language === 'zh-CN' ? '桌面端已移除，点此重新选择' : 'Removed on Mac — tap to change'}
                  </Text>
                ) : modelMetaParts.length > 0 ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                    {modelMetaParts.join(' · ')}
                  </Text>
                ) : null}
              </View>
              {props.canSwitchModel ? (
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              ) : null}
            </Pressable>

            {contextSnap && props.sessionId ? (
              <View
                style={[
                  styles.summaryContextRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                    <ContextRing percent={contextPercent} size={16} strokeWidth={2.1} />
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                        {props.language === 'zh-CN' ? '当前对话上下文' : 'Session context'}
                      </Text>
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }} numberOfLines={1}>
                        {formatCompactTokens(contextSnap.usedTokens)} / {formatCompactTokens(contextSnap.windowTokens)}{' '}
                        · {contextPercent}%
                      </Text>
                    </View>
                  </View>
                  {props.canChat ? (
                    <Pressable
                      disabled={busy}
                      onPress={() =>
                        void run(
                          async () => {
                            await props.onCompactContext(bot.id, props.sessionId!);
                            const next = await props.onLoadContext(bot.id, props.sessionId);
                            setContextSnap(next);
                            props.onContextUpdated?.(next);
                          },
                          props.language === 'zh-CN' ? '已完成上下文压缩' : 'Conversation compacted',
                        )
                      }
                      style={[
                        styles.compactPill,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                        {busy ? '…' : props.language === 'zh-CN' ? '压缩' : 'Compact'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                  {contextPercent > 0 ? (
                    <View
                      style={[
                        styles.barFill,
                        {
                          width: `${contextPercent}%`,
                          backgroundColor: contextBarColor,
                        },
                      ]}
                    />
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>

          {actionRows.length > 0 ? (
            <View
              style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              {actionRows.map((row, idx) => (
                <Pressable
                  key={row.key}
                  onPress={row.onPress}
                  testID={row.testID}
                  style={[
                    styles.actionRow,
                    idx > 0
                      ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }
                      : undefined,
                  ]}
                >
                  <Text
                    style={{
                      color: row.accent ? theme.colors.accent : theme.colors.text,
                      fontSize: 14.5,
                      fontWeight: row.accent ? '600' : '500',
                    }}
                  >
                    {row.label}
                  </Text>
                  <Reicon
                    name="chevronRight"
                    color={row.accent ? theme.colors.accent : theme.colors.muted}
                    size={15}
                    boxSize={18}
                  />
                </Pressable>
              ))}
            </View>
          ) : null}

          {/* Archived sessions restore */}
          {props.archivedConversations.length > 0 && props.canChat ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '已归档对话' : 'Archived conversations'}
              </Text>
              <View
                style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
              >
                {props.archivedConversations.map((conv, idx) => (
                  <View
                    key={conv.id}
                    style={[
                      styles.actionRow,
                      {
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                      {conv.title || conv.id}
                    </Text>
                    <Pressable
                      disabled={busy}
                      onPress={() =>
                        void run(
                          () => props.onRestoreConversation(bot.id, conv.id, conv.version),
                          props.language === 'zh-CN' ? '已恢复对话' : 'Conversation restored',
                        )
                      }
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                        {props.language === 'zh-CN' ? '恢复' : 'Restore'}
                      </Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            </View>
          ) : null}
        </ScrollView>
      ) : null}

      {bot && tab === 'memory' ? (
        <FlatList
          data={memoryError ? [] : memoryItems}
          keyExtractor={(item) => item.id}
          style={{ maxHeight: 470 }}
          contentContainerStyle={{ padding: 16, gap: 10 }}
          keyboardShouldPersistTaps="handled"
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={5}
          ListHeaderComponent={
            <View style={{ gap: 12, marginBottom: 4 }}>
              {memoryBudget ? (
                <View
                  style={[
                    styles.metricBox,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                      {props.language === 'zh-CN' ? '核心记忆预算' : 'Essential memory budget'}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {memoryBudget.essentialCount} {props.language === 'zh-CN' ? '核心' : 'essential'} ·{' '}
                      {memoryBudget.searchableCount} {props.language === 'zh-CN' ? '检索' : 'searchable'}
                    </Text>
                  </View>
                  <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                    <View
                      style={[
                        styles.barFill,
                        {
                          width: `${Math.min(
                            100,
                            Math.round((memoryBudget.essentialBytes / Math.max(1, memoryBudget.essentialLimit)) * 100),
                          )}%`,
                          backgroundColor: theme.colors.accent,
                        },
                      ]}
                    />
                  </View>
                </View>
              ) : null}

              <TextInput
                value={memoryQuery}
                onChangeText={handleMemoryQueryChange}
                placeholder={props.language === 'zh-CN' ? '检索本助手记忆…' : 'Search BOT memories…'}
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

              {props.canWriteMemory && props.onSaveMemory ? (
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TextInput
                    value={newMemoryDraft}
                    onChangeText={setNewMemoryDraft}
                    placeholder={props.language === 'zh-CN' ? '新增一条长期记忆…' : 'Add a new memory…'}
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
                    disabled={busy || !newMemoryDraft.trim()}
                    onPress={() =>
                      void run(
                        async () => {
                          await props.onSaveMemory!({ botId: bot.id, text: newMemoryDraft.trim(), tier: 'essential' });
                          setNewMemoryDraft('');
                          const refreshed = await props.onLoadMemory(bot.id, memoryQuery.trim() || undefined);
                          setMemoryItems(refreshed.items);
                          setMemoryBudget(refreshed.budget);
                        },
                        props.language === 'zh-CN' ? '已保存记忆' : 'Memory saved',
                      )
                    }
                    style={[
                      styles.pillBtn,
                      {
                        backgroundColor: theme.colors.action,
                        borderColor: theme.colors.action,
                        opacity: busy || !newMemoryDraft.trim() ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                      {props.language === 'zh-CN' ? '添加' : 'Add'}
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              {memoryCandidates.length > 0 && props.canReviewMemoryCandidates ? (
                <View style={{ gap: 8 }}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {props.language === 'zh-CN'
                      ? `待审核候选记忆（${memoryCandidates.length}）`
                      : `Pending memory candidates (${memoryCandidates.length})`}
                  </Text>
                  {memoryCandidates.map((cand) => (
                    <View
                      key={cand.id}
                      style={[
                        styles.memoryRow,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }}>{cand.text}</Text>
                      <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                        {props.onApproveCandidate ? (
                          <Pressable
                            disabled={busy}
                            onPress={() =>
                              void run(
                                async () => {
                                  await props.onApproveCandidate!(bot.id, cand.id, cand.version);
                                  const [refreshed, cands] = await Promise.all([
                                    props.onLoadMemory(bot.id, memoryQuery.trim() || undefined),
                                    props.onLoadCandidates ? props.onLoadCandidates(bot.id) : Promise.resolve([]),
                                  ]);
                                  setMemoryItems(refreshed.items);
                                  setMemoryBudget(refreshed.budget);
                                  setMemoryCandidates(cands);
                                },
                                props.language === 'zh-CN' ? '已采纳记忆' : 'Candidate approved',
                              )
                            }
                            style={[
                              styles.pillBtn,
                              { backgroundColor: theme.colors.selected, borderColor: theme.colors.accent },
                            ]}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                              {props.language === 'zh-CN' ? '采纳' : 'Approve'}
                            </Text>
                          </Pressable>
                        ) : null}
                        {props.onRejectCandidate ? (
                          <Pressable
                            disabled={busy}
                            onPress={() =>
                              void run(
                                async () => {
                                  await props.onRejectCandidate!(bot.id, cand.id, cand.version);
                                  setMemoryCandidates((prev) => prev.filter((x) => x.id !== cand.id));
                                },
                                props.language === 'zh-CN' ? '已忽略候选' : 'Candidate rejected',
                              )
                            }
                            style={[
                              styles.pillBtn,
                              { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                            ]}
                          >
                            <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                              {props.language === 'zh-CN' ? '拒绝' : 'Reject'}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
              {memoryError ?? (props.language === 'zh-CN' ? '暂无匹配记忆' : 'No memories found')}
            </Text>
          }
          renderItem={({ item }: ListRenderItemInfo<MobileMemoryItem>) => (
            <View
              style={[styles.memoryRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }}>{item.text}</Text>
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                  {item.tier === 'essential'
                    ? props.language === 'zh-CN'
                      ? '核心常驻'
                      : 'Essential'
                    : props.language === 'zh-CN'
                      ? '按需检索'
                      : 'Searchable'}
                </Text>
                {props.canWriteMemory && props.onDeleteMemory ? (
                  <Pressable
                    disabled={busy}
                    onPress={() =>
                      void run(
                        async () => {
                          await props.onDeleteMemory!(bot.id, item.id, item.version);
                          const refreshed = await props.onLoadMemory(bot.id, memoryQuery.trim() || undefined);
                          setMemoryItems(refreshed.items);
                          setMemoryBudget(refreshed.budget);
                        },
                        props.language === 'zh-CN' ? '已删除记忆' : 'Memory deleted',
                      )
                    }
                    hitSlop={6}
                  >
                    <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
                      {props.language === 'zh-CN' ? '删除' : 'Delete'}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          )}
        />
      ) : null}

      {bot && tab === 'activity' ? (
        <SectionList<
          | { kind: 'followup'; item: MobileFollowUpRecord }
          | { kind: 'schedule'; item: MobileScheduleSummary }
          | { kind: 'empty_followups' },
          { title: string; key: string }
        >
          style={{ maxHeight: 470 }}
          contentContainerStyle={{ padding: 16, gap: 8 }}
          keyboardShouldPersistTaps="handled"
          stickySectionHeadersEnabled={false}
          initialNumToRender={16}
          maxToRenderPerBatch={12}
          windowSize={7}
          sections={[
            ...(openFollowUps.length > 0
              ? [
                  {
                    key: 'followups',
                    title: props.language === 'zh-CN' ? '历史待处理跟进' : 'Legacy follow-ups',
                    data: openFollowUps.map((item) => ({ kind: 'followup' as const, item })),
                  },
                ]
              : []),
            ...(botSchedules.length > 0
              ? [
                  {
                    key: 'schedules',
                    title: props.language === 'zh-CN' ? '关联定时' : 'Linked schedules',
                    data: botSchedules.map((item) => ({ kind: 'schedule' as const, item })),
                  },
                ]
              : []),
            ...(openFollowUps.length === 0 && botSchedules.length === 0
              ? [
                  {
                    key: 'empty',
                    title: props.language === 'zh-CN' ? '动态' : 'Activity',
                    data: [{ kind: 'empty_followups' as const }],
                  },
                ]
              : []),
          ]}
          keyExtractor={(entry) =>
            entry.kind === 'empty_followups' ? 'empty-followups' : `${entry.kind}-${entry.item.id}`
          }
          renderSectionHeader={({ section }) => (
            <Text
              style={{
                color: theme.colors.muted,
                fontSize: 12,
                fontWeight: '600',
                marginTop: section.key === 'schedules' ? 8 : 0,
              }}
            >
              {section.title}
            </Text>
          )}
          renderItem={({ item: entry }) => {
            if (entry.kind === 'empty_followups') {
              return (
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {props.language === 'zh-CN' ? '当前没有待处理的跟进提醒' : 'No open follow-ups'}
                </Text>
              );
            }
            if (entry.kind === 'schedule') {
              const rule = entry.item;
              return (
                <View
                  style={[
                    styles.memoryRow,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>{rule.name}</Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {formatRemoteScheduleHuman(rule, props.language)} ·{' '}
                    {rule.enabled
                      ? props.language === 'zh-CN'
                        ? '已开启'
                        : 'Enabled'
                      : props.language === 'zh-CN'
                        ? '已暂停'
                        : 'Paused'}
                  </Text>
                </View>
              );
            }
            const fu = entry.item;
            return (
              <View
                style={[
                  styles.memoryRow,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flex: 1 }}>{fu.title}</Text>
                  <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>{fu.status}</Text>
                </View>
                {fu.reason ? (
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>{fu.reason}</Text>
                ) : null}

                {replyTargetId === fu.id ? (
                  <View style={{ gap: 8, marginTop: 4 }}>
                    <TextInput
                      autoFocus
                      value={replyDraft}
                      onChangeText={setReplyDraft}
                      placeholder={props.language === 'zh-CN' ? '输入回复内容…' : 'Type reply…'}
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.accent,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Pressable
                        disabled={busy || !replyDraft.trim()}
                        onPress={() =>
                          void run(async () => {
                            await props.onRespondFollowUp(bot.id, fu, replyDraft.trim());
                            setReplyTargetId(null);
                            setReplyDraft('');
                            setFollowUps(await props.onLoadFollowUps(bot.id));
                          })
                        }
                        style={[
                          styles.pillBtn,
                          { backgroundColor: theme.colors.action, borderColor: theme.colors.action },
                        ]}
                      >
                        <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                          {props.language === 'zh-CN' ? '发送回复' : 'Send reply'}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          setReplyTargetId(null);
                          setReplyDraft('');
                        }}
                        style={[
                          styles.pillBtn,
                          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                        ]}
                      >
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>
                          {props.language === 'zh-CN' ? '取消' : 'Cancel'}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : props.canChat ? (
                  <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                    {fu.status === 'awaiting' ? (
                      <Pressable
                        onPress={() => {
                          setReplyTargetId(fu.id);
                          setReplyDraft('');
                        }}
                        style={[
                          styles.pillBtn,
                          { backgroundColor: theme.colors.action, borderColor: theme.colors.action },
                        ]}
                      >
                        <Text style={{ color: theme.colors.onAction, fontSize: 12, fontWeight: '600' }}>
                          {props.language === 'zh-CN' ? '回复' : 'Respond'}
                        </Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      disabled={busy}
                      onPress={() =>
                        void run(async () => {
                          await props.onIgnoreFollowUp(bot.id, fu);
                          setFollowUps(await props.onLoadFollowUps(bot.id));
                        })
                      }
                      style={[
                        styles.pillBtn,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                        {props.language === 'zh-CN' ? '忽略' : 'Ignore'}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={busy}
                      onPress={() =>
                        void run(async () => {
                          await props.onCloseFollowUp(bot.id, fu);
                          setFollowUps(await props.onLoadFollowUps(bot.id));
                        })
                      }
                      style={[
                        styles.pillBtn,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                        {props.language === 'zh-CN' ? '关闭' : 'Close'}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );
          }}
        />
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}

/**
 * Confirmation sheet for `conversations.rewindPreview` -> `conversations.rewindCommit`.
 */
export function RewindPreviewModal(props: {
  preview: MobileRewindPreview | null;
  language: MobileLanguage;
  committing: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const preview = props.preview;

  return (
    <Modal visible={Boolean(preview)} transparent animationType="fade" onRequestClose={props.onClose}>
      <Pressable style={styles.backdrop} onPress={props.onClose}>
        <Pressable
          onPress={() => {}}
          style={[styles.sheet, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
              {props.language === 'zh-CN' ? '时光回溯确认' : 'Confirm conversation rewind'}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={17} />
            </Pressable>
          </View>

          {preview ? (
            <ScrollView contentContainerStyle={{ padding: 18, gap: 14 }} style={{ maxHeight: 440 }}>
              <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }}>
                {props.language === 'zh-CN'
                  ? `将移除此消息之后的 ${preview.removedMessageCount} 条记录（${preview.removedUserTurns} 轮对话），并回滚相关工作区文件变更。`
                  : `This will remove ${preview.removedMessageCount} later messages (${preview.removedUserTurns} turns) and revert associated workspace changes.`}
              </Text>

              {preview.filesToRevert.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {props.language === 'zh-CN'
                      ? `受影响文件（${preview.filesToRevert.length}）`
                      : `Files to revert (${preview.filesToRevert.length})`}
                  </Text>
                  {preview.filesToRevert.slice(0, 12).map((f) => (
                    <Text
                      key={f.path}
                      style={{
                        color: f.conflict ? theme.colors.dangerFg : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontFamily: theme.typography.fontMono,
                      }}
                    >
                      [{f.status}] {f.path}
                      {f.conflict ? ' (!)' : ''}
                    </Text>
                  ))}
                </View>
              ) : null}

              {preview.hasConflicts ? (
                <View style={[styles.noticeBar, { backgroundColor: theme.colors.dangerBg, borderRadius: 12 }]}>
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>
                    {props.language === 'zh-CN'
                      ? '检测到工作区文件后续被手动修改，确认回溯将覆盖当前工作区变更（宿主会自动保留回滚前快照）。'
                      : 'Some workspace files were modified afterward. Confirming will overwrite them (host keeps a pre-rollback snapshot).'}
                  </Text>
                </View>
              ) : null}

              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Pressable
                  onPress={props.onClose}
                  style={[
                    styles.secondaryBtn,
                    { flex: 1, backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
                    {props.language === 'zh-CN' ? '取消' : 'Cancel'}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={props.committing}
                  onPress={() => void props.onConfirm()}
                  style={[
                    styles.secondaryBtn,
                    { flex: 1, backgroundColor: theme.colors.danger, borderColor: theme.colors.danger },
                  ]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
                    {props.committing ? '…' : props.language === 'zh-CN' ? '确认回溯' : 'Confirm rewind'}
                  </Text>
                </Pressable>
              </View>
            </ScrollView>
          ) : null}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/**
 * Historical Run reasoning & tool-step inspector consuming `runs.get`.
 */
export function RunDetailInspectModal(props: {
  detail: MobileRunInspectDetail | null;
  loading: boolean;
  visible: boolean;
  language: MobileLanguage;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const steps = (props.detail?.steps ?? []).map((s, idx) => ({
    id: s.id || `step-${idx}`,
    title: s.label ?? s.title ?? s.name ?? 'Step',
    status: s.status,
    summary: s.summary ?? s.error,
  }));

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {props.language === 'zh-CN' ? '推理与工具执行明细' : 'Reasoning & tool steps'}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }} style={{ maxHeight: 460 }}>
        {props.loading ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
            {props.language === 'zh-CN' ? '正在加载执行记录…' : 'Loading run details…'}
          </Text>
        ) : !props.detail ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
            {props.language === 'zh-CN' ? '暂无执行明细' : 'No execution details available'}
          </Text>
        ) : (
          <>
            {props.detail.usage?.totalTokens || props.detail.timing?.durationMs ? (
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {[
                  props.detail.timing?.durationMs ? `${(props.detail.timing.durationMs / 1000).toFixed(1)}s` : null,
                  props.detail.usage?.totalTokens ? `${props.detail.usage.totalTokens.toLocaleString()} tokens` : null,
                  typeof props.detail.usage?.reportedCostUsd === 'number'
                    ? `$${props.detail.usage.reportedCostUsd.toFixed(4)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            ) : null}

            {props.detail.reasoning || steps.length > 0 ? (
              <RunActivityPanel language={props.language} reasoningText={props.detail.reasoning ?? ''} steps={steps} />
            ) : (
              <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
                {props.language === 'zh-CN'
                  ? '本次回复未调用工具或输出思考过程'
                  : 'No tool calls or reasoning trace recorded'}
              </Text>
            )}
          </>
        )}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  segTrack: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: 999,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noticeBar: {
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
  },
  panel: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: 'hidden',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 14,
    gap: 10,
  },
  summaryModelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 10,
  },
  summaryContextRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  compactPill: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  metricBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    padding: 14,
    gap: 10,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  barTrack: {
    height: 6,
    borderRadius: 999,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: 999,
  },
  pillBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  memoryRow: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
    gap: 6,
  },
  secondaryBtn: {
    paddingVertical: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
