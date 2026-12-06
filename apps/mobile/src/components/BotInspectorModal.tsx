import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, SectionList, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { MobileBotSummary, MobileConversationItem } from '../features/bots/botChatStore';
import type {
  MobileFollowUpRecord,
  MobileMemoryBudget,
  MobileMemoryCandidate,
  MobileMemoryItem,
  MobileMemoryUndoPreview,
  MobileMemoryUndoResult,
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
import {
  formatRemoteScheduleHuman,
  type BotEventWaitPublic,
  type BotNotificationLevel,
  type InboundWebhookSummary,
  type ProactiveConfigPublic,
  type WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ContextRing } from './ContextRing';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { RunActivityPanel } from './RunActivityPanel';
import { useRetainedModalValue } from './SafeModal';
import { WebhookSummarySection } from './WebhookSummarySection';
import { MobileMemoryTab, type MobileMemoryFilter } from '../features/bots/memory/MobileMemoryTab';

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
  canManageSchedules?: boolean;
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
    statusFilter?: 'active' | 'paused' | 'retired' | 'all',
  ) => Promise<{ items: MobileMemoryItem[]; budget: MobileMemoryBudget | null }>;
  onSaveMemory?: (input: {
    botId: string;
    text: string;
    tier?: 'essential' | 'searchable';
  }) => Promise<MobileMemoryItem | undefined>;
  onDeleteMemory?: (botId: string, id: string, expectedVersion: number) => Promise<void>;
  memoryLifecycleSupported?: boolean;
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
  onLoadCandidates?: (botId: string) => Promise<MobileMemoryCandidate[]>;
  onApproveCandidate?: (botId: string, candidateId: string, expectedVersion: number) => Promise<void>;
  onRejectCandidate?: (botId: string, candidateId: string, expectedVersion: number) => Promise<void>;
  onLoadFollowUps: (botId: string) => Promise<MobileFollowUpRecord[]>;
  onRespondFollowUp: (botId: string, followUp: MobileFollowUpRecord, text: string) => Promise<void>;
  onIgnoreFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  onCloseFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  proactiveSupported?: boolean;
  ownerAccess?: boolean;
  webhooksSupported?: boolean;
  onLoadProactiveConfig?: (botId: string) => Promise<ProactiveConfigPublic | null>;
  onSaveProactiveConfig?: (input: {
    botId: string;
    enabled?: boolean;
    cadence?: ProactiveConfigPublic['cadence'];
  }) => Promise<ProactiveConfigPublic | null>;
  onLoadWaits?: (botId: string) => Promise<BotEventWaitPublic[]>;
  onCloseWait?: (waitId: string) => Promise<void>;
  onSetBotNotificationLevel?: (botId: string, level: BotNotificationLevel | null) => Promise<void>;
  onLoadWebhooks?: () => Promise<InboundWebhookSummary[]>;
  onLoadWebhookRelayStatus?: () => Promise<WebhookRelayStatusSummary | null>;
  onToggleWebhookEnabled?: (id: string, enabled: boolean) => Promise<InboundWebhookSummary | null>;
  onRotateWebhookUrl?: (id: string) => Promise<InboundWebhookSummary | null>;
  onOpenModelPicker: () => void;
  onOpenWorkspaceFiles: () => void;
  onOpenCapabilities?: () => void;
  onEditBot?: () => void;
  onCreateSchedule?: () => void;
  onToggleSchedule?: (rule: MobileScheduleSummary) => Promise<void>;
  onEditSchedule?: (rule: MobileScheduleSummary) => void;
  onOpenScheduleDetail?: (rule: MobileScheduleSummary) => void;
  onViewAllSchedules?: () => void;
  onStartGroupChat: () => void;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const [tab, setTab] = useState<'overview' | 'memory' | 'activity'>('overview');
  const [contextSnap, setContextSnap] = useState<MobileSessionContextSnapshot | null>(props.initialContext ?? null);
  const [memoryItems, setMemoryItems] = useState<MobileMemoryItem[]>([]);
  const [memoryBudget, setMemoryBudget] = useState<MobileMemoryBudget | null>(null);
  const [memoryCandidates, setMemoryCandidates] = useState<MobileMemoryCandidate[]>([]);
  const [memoryFilter, setMemoryFilter] = useState<MobileMemoryFilter>('active');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [followUps, setFollowUps] = useState<MobileFollowUpRecord[]>([]);
  const [proactiveConfig, setProactiveConfig] = useState<ProactiveConfigPublic | null>(null);
  const [activeWaits, setActiveWaits] = useState<BotEventWaitPublic[]>([]);
  const [allWebhooks, setAllWebhooks] = useState<InboundWebhookSummary[]>([]);
  const [webhookRelayStatus, setWebhookRelayStatus] = useState<WebhookRelayStatusSummary | null>(null);
  const [botNotifyLevel, setBotNotifyLevel] = useState<BotNotificationLevel | 'inherit'>(
    (props.bot as { notificationLevel?: BotNotificationLevel } | undefined)?.notificationLevel ?? 'inherit',
  );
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
    setBotNotifyLevel(
      (props.bot as { notificationLevel?: BotNotificationLevel } | undefined)?.notificationLevel ?? 'inherit',
    );
  }, [props.bot]);

  useEffect(() => {
    if (props.initialContext !== undefined) {
      setContextSnap(props.initialContext);
    }
  }, [props.initialContext]);

  const fetchMemories = useCallback(
    (targetBotId: string, rawQuery: string, targetFilter: MobileMemoryFilter = memoryFilter) => {
      const seq = ++memoryReqSeqRef.current;
      const statusFilter = targetFilter === 'retired' ? 'retired' : undefined;
      void props
        .onLoadMemory(targetBotId, rawQuery.trim() || undefined, statusFilter)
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
    [memoryFilter, props.language, props.onLoadMemory],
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
      if (props.proactiveSupported && props.onLoadProactiveConfig) {
        void props
          .onLoadProactiveConfig(botId)
          .then(setProactiveConfig)
          .catch(() => setProactiveConfig(null));
      }
      if (props.proactiveSupported && props.onLoadWaits) {
        void props
          .onLoadWaits(botId)
          .then(setActiveWaits)
          .catch(() => setActiveWaits([]));
      }
      if (props.ownerAccess && props.webhooksSupported && props.onLoadWebhooks) {
        void props
          .onLoadWebhooks()
          .then(setAllWebhooks)
          .catch(() => setAllWebhooks([]));
        if (props.onLoadWebhookRelayStatus) {
          void props
            .onLoadWebhookRelayStatus()
            .then(setWebhookRelayStatus)
            .catch(() => setWebhookRelayStatus(null));
        }
      } else {
        setAllWebhooks([]);
        setWebhookRelayStatus(null);
      }
    }
  }, [props.visible, tab, botId, props.sessionId, props.ownerAccess, props.webhooksSupported]);

  const botSchedules = useMemo(
    () => props.schedules.filter((s) => s.mode === 'bot' && s.targetId === botId),
    [botId, props.schedules],
  );
  const botWebhooks = useMemo(
    () => allWebhooks.filter((w) => w.target.kind === 'bot' && w.target.id === botId),
    [allWebhooks, botId],
  );
  const openFollowUps = useMemo(
    () => followUps.filter((f) => f.status === 'pending' || f.status === 'queued' || f.status === 'awaiting'),
    [followUps],
  );

  async function run(task: () => Promise<string | undefined> | Promise<void>, successText?: string) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const returned = await task();
      const message = typeof returned === 'string' && returned ? returned : successText;
      if (message) setNotice(message);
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
  if (props.resolvedModel?.isAcpPlugin && !/\bacp\b/iu.test(props.resolvedModel.providerName ?? '')) {
    modelMetaParts.push(tMobile(props.language, 'mobile.bots.acpAgentTag'));
  }
  if (props.resolvedModel?.streamingMode === 'step-committed') {
    modelMetaParts.push(tMobile(props.language, 'mobile.bots.stepCommittedOutput'));
  }
  if (modelEffortLabel) modelMetaParts.push(modelEffortLabel);
  if (props.resolvedModel?.fast) modelMetaParts.push(tMobile(props.language, 'mobile.bots.fast'));
  if (props.resolvedModel?.source === 'workspace') {
    modelMetaParts.push(tMobile(props.language, 'mobile.bots.default'));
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
      label: tMobile(props.language, 'mobile.bots.browseWorkspaceFiles'),
      onPress: () => {
        props.onClose();
        props.onOpenWorkspaceFiles();
      },
    });
  }
  if (props.canEditBot && props.onEditBot) {
    actionRows.push({
      key: 'edit',
      label: tMobile(props.language, 'mobile.bots.editBotProfileSafety'),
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
      label: tMobile(props.language, 'mobile.bots.aiCapabilitiesMcpSkills'),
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
      label: tMobile(props.language, 'mobile.bots.addScheduleForThisBot'),
      onPress: () => {
        props.onClose();
        props.onCreateSchedule?.();
      },
    });
  }
  if (props.canStartGroupChat) {
    actionRows.push({
      key: 'group',
      label: tMobile(props.language, 'mobile.bots.startGroupChatWithThis'),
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

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible && Boolean(bot)}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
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
              ['overview', tMobile(props.language, 'mobile.bots.overview')],
              ['memory', tMobile(props.language, 'mobile.bots.memory')],
              [
                'activity',
                openFollowUps.length > 0
                  ? tMobile(props.language, 'mobile.bots.activity', { count: openFollowUps.length })
                  : tMobile(props.language, 'mobile.bots.activity2'),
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
                  {tMobile(props.language, 'mobile.bots.model')}
                </Text>
                <Text
                  style={{
                    color: props.resolvedModel?.unavailable ? theme.colors.dangerFg : theme.colors.text,
                    fontSize: 15,
                    fontWeight: '600',
                  }}
                  numberOfLines={1}
                >
                  {props.resolvedModel?.label ?? tMobile(props.language, 'mobile.bots.loading')}
                </Text>
                {props.resolvedModel?.unavailable ? (
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }} numberOfLines={1}>
                    {tMobile(props.language, 'mobile.bots.removedOnMacTapTo')}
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
                        {tMobile(props.language, 'mobile.bots.sessionContext')}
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
                          tMobile(props.language, 'mobile.bots.conversationCompacted'),
                        )
                      }
                      style={[
                        styles.compactPill,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                        {busy ? '…' : tMobile(props.language, 'mobile.bots.compact')}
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
                {tMobile(props.language, 'mobile.bots.archivedConversations')}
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
                          tMobile(props.language, 'mobile.bots.conversationRestored'),
                        )
                      }
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'common.action.restore')}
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
        <MobileMemoryTab
          language={props.language}
          botId={bot.id}
          items={memoryItems}
          budget={memoryBudget}
          candidates={memoryCandidates}
          query={memoryQuery}
          filter={memoryFilter}
          error={memoryError}
          busy={busy}
          canWriteMemory={props.canWriteMemory}
          canReviewMemoryCandidates={props.canReviewMemoryCandidates}
          memoryLifecycleSupported={props.memoryLifecycleSupported}
          onQueryChange={handleMemoryQueryChange}
          onFilterChange={(next) => {
            setMemoryFilter(next);
            fetchMemories(bot.id, memoryQuery, next);
          }}
          onRefresh={async () => {
            const statusFilter = memoryFilter === 'retired' ? 'retired' : undefined;
            const [refreshed, cands] = await Promise.all([
              props.onLoadMemory(bot.id, memoryQuery.trim() || undefined, statusFilter),
              props.canReviewMemoryCandidates && props.onLoadCandidates
                ? props.onLoadCandidates(bot.id).catch(() => [])
                : Promise.resolve([]),
            ]);
            setMemoryItems(refreshed.items);
            setMemoryBudget(refreshed.budget);
            setMemoryCandidates(cands);
          }}
          onRun={(task, successText) => void run(task, successText)}
          onSaveMemory={props.onSaveMemory}
          onDeleteMemory={props.onDeleteMemory}
          onApproveCandidate={props.onApproveCandidate}
          onRejectCandidate={props.onRejectCandidate}
          onSetMemoryTier={props.onSetMemoryTier}
          onSetMemoryPinned={props.onSetMemoryPinned}
          onSetMemoryExpiry={props.onSetMemoryExpiry}
          onRestoreRetiredMemory={props.onRestoreRetiredMemory}
          onCurateMemoryNow={props.onCurateMemoryNow}
          onPreviewUndoCuration={props.onPreviewUndoCuration}
          onUndoCurationBatch={props.onUndoCurationBatch}
        />
      ) : null}

      {bot && tab === 'activity' ? (
        <SectionList<
          | { kind: 'proactive' }
          | { kind: 'webhooks' }
          | { kind: 'wait'; item: BotEventWaitPublic }
          | { kind: 'followup'; item: MobileFollowUpRecord }
          | { kind: 'schedule'; item: MobileScheduleSummary }
          | { kind: 'schedule_actions' }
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
            ...(props.proactiveSupported
              ? [
                  {
                    key: 'proactive',
                    title: tMobile(props.language, 'mobile.bots.proactiveCheckin'),
                    data: [{ kind: 'proactive' as const }],
                  },
                ]
              : []),
            ...(botWebhooks.length > 0
              ? [
                  {
                    key: 'webhooks',
                    title: tMobile(props.language, 'mobile.bots.webhooks'),
                    data: [{ kind: 'webhooks' as const }],
                  },
                ]
              : []),
            ...(activeWaits.length > 0
              ? [
                  {
                    key: 'waits',
                    title: tMobile(props.language, 'mobile.bots.proactiveWaits'),
                    data: activeWaits.map((item) => ({ kind: 'wait' as const, item })),
                  },
                ]
              : []),
            ...(openFollowUps.length > 0
              ? [
                  {
                    key: 'followups',
                    title: tMobile(props.language, 'mobile.bots.legacyFollowUps'),
                    data: openFollowUps.map((item) => ({ kind: 'followup' as const, item })),
                  },
                ]
              : []),
            ...(botSchedules.length > 0 || props.canCreateSchedule || props.onViewAllSchedules
              ? [
                  {
                    key: 'schedules',
                    title: tMobile(props.language, 'mobile.bots.linkedSchedules'),
                    data: [
                      ...botSchedules.map((item) => ({ kind: 'schedule' as const, item })),
                      ...(props.canCreateSchedule || props.onViewAllSchedules
                        ? [{ kind: 'schedule_actions' as const }]
                        : []),
                    ],
                  },
                ]
              : []),
            ...(!props.proactiveSupported &&
            botWebhooks.length === 0 &&
            activeWaits.length === 0 &&
            openFollowUps.length === 0 &&
            botSchedules.length === 0 &&
            !props.canCreateSchedule &&
            !props.onViewAllSchedules
              ? [
                  {
                    key: 'empty',
                    title: tMobile(props.language, 'mobile.bots.activity2'),
                    data: [{ kind: 'empty_followups' as const }],
                  },
                ]
              : []),
          ]}
          keyExtractor={(entry) =>
            entry.kind === 'empty_followups'
              ? 'empty-followups'
              : entry.kind === 'proactive'
                ? 'proactive-config'
                : entry.kind === 'webhooks'
                  ? 'bot-webhooks'
                  : entry.kind === 'schedule_actions'
                    ? 'bot-schedule-actions'
                    : `${entry.kind}-${entry.item.id}`
          }
          renderSectionHeader={({ section }) => (
            <Text
              style={{
                color: theme.colors.muted,
                fontSize: 12,
                fontWeight: '600',
                marginTop: section.key === 'proactive' ? 0 : 8,
              }}
            >
              {section.title}
            </Text>
          )}
          renderItem={({ item: entry }) => {
            if (entry.kind === 'proactive') {
              const enabled = Boolean(proactiveConfig?.enabled);
              const cadence = proactiveConfig?.cadence ?? '2h';
              return (
                <View
                  style={[
                    styles.memoryRow,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.background, gap: 10 },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                      {enabled
                        ? `${tMobile(props.language, 'mobile.bots.proactiveOn')} · ${cadence}`
                        : tMobile(props.language, 'mobile.bots.proactiveOff')}
                    </Text>
                    {props.canEditBot && props.onSaveProactiveConfig ? (
                      <Pressable
                        disabled={busy}
                        onPress={() =>
                          void run(async () => {
                            const updated = await props.onSaveProactiveConfig!({
                              botId: bot.id,
                              enabled: !enabled,
                            });
                            if (updated) setProactiveConfig(updated);
                          })
                        }
                        style={[
                          styles.pillBtn,
                          {
                            backgroundColor: enabled ? theme.colors.selected : theme.colors.quiet,
                            borderColor: enabled ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: enabled ? theme.colors.accent : theme.colors.textSecondary,
                            fontSize: 12,
                            fontWeight: '600',
                          }}
                        >
                          {tMobile(props.language, enabled ? 'common.state.on' : 'common.state.off')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {props.canEditBot && props.onSetBotNotificationLevel ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                        {tMobile(props.language, 'mobile.bots.proactiveNotifyLevel')}
                      </Text>
                      <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                        {(
                          [
                            ['inherit', tMobile(props.language, 'mobile.bots.default')],
                            ['all', tMobile(props.language, 'mobile.inbox.all')],
                            ['needs_me', tMobile(props.language, 'mobile.settings.needsMe')],
                            ['muted', tMobile(props.language, 'common.state.off')],
                          ] as const
                        ).map(([lvl, label]) => {
                          const active = botNotifyLevel === lvl;
                          return (
                            <Pressable
                              key={lvl}
                              disabled={busy}
                              onPress={() =>
                                void run(async () => {
                                  await props.onSetBotNotificationLevel!(bot.id, lvl === 'inherit' ? null : lvl);
                                  setBotNotifyLevel(lvl);
                                })
                              }
                              style={[
                                styles.pillBtn,
                                {
                                  backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                                  borderColor: active ? theme.colors.accent : theme.colors.border,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  color: active ? theme.colors.accent : theme.colors.textSecondary,
                                  fontSize: 11.5,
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
                  ) : null}
                </View>
              );
            }
            if (entry.kind === 'webhooks') {
              return (
                <WebhookSummarySection
                  language={props.language}
                  webhooks={botWebhooks}
                  relayStatus={webhookRelayStatus}
                  canManage={Boolean(props.ownerAccess && props.webhooksSupported)}
                  busy={busy}
                  onToggleEnabled={
                    props.onToggleWebhookEnabled
                      ? async (id, enabled) => {
                          const updated = await props.onToggleWebhookEnabled!(id, enabled);
                          if (updated) {
                            setAllWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                          }
                        }
                      : undefined
                  }
                  onRotateUrl={
                    props.onRotateWebhookUrl
                      ? async (id) => {
                          const updated = await props.onRotateWebhookUrl!(id);
                          if (updated) {
                            setAllWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                          }
                        }
                      : undefined
                  }
                  onNotice={(msg) => setNotice(msg)}
                />
              );
            }
            if (entry.kind === 'wait') {
              const wait = entry.item;
              return (
                <View
                  style={[
                    styles.memoryRow,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }}>
                      {wait.label}
                    </Text>
                    {props.canEditBot && props.onCloseWait ? (
                      <Pressable
                        disabled={busy}
                        onPress={() =>
                          void run(async () => {
                            await props.onCloseWait!(wait.id);
                            setActiveWaits((prev) => prev.filter((w) => w.id !== wait.id));
                          })
                        }
                        hitSlop={6}
                      >
                        <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                          {tMobile(props.language, 'common.action.cancel')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{wait.sourceKind}</Text>
                </View>
              );
            }
            if (entry.kind === 'empty_followups') {
              return (
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {tMobile(props.language, 'mobile.bots.noOpenFollowUps')}
                </Text>
              );
            }
            if (entry.kind === 'schedule_actions') {
              return (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {props.canCreateSchedule && props.onCreateSchedule ? (
                    <Pressable
                      onPress={() => {
                        props.onClose();
                        props.onCreateSchedule?.();
                      }}
                      testID="botInspector.addScheduleButton"
                      style={[
                        styles.pillBtn,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                        + {tMobile(props.language, 'mobile.flows.newSchedule')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {props.onViewAllSchedules ? (
                    <Pressable
                      onPress={() => {
                        props.onClose();
                        props.onViewAllSchedules?.();
                      }}
                      testID="botInspector.viewAllSchedulesButton"
                      style={[
                        styles.pillBtn,
                        { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.flows.scheduleViewAll')} ›
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            }
            if (entry.kind === 'schedule') {
              const rule = entry.item;
              const deliveryTag = tMobile(
                props.language,
                rule.sessionId
                  ? 'mobile.flows.scheduleDeliveryConversation'
                  : 'mobile.flows.scheduleDeliveryBackground',
              );
              const handlePressRule = () => {
                if (props.onOpenScheduleDetail) {
                  props.onClose();
                  props.onOpenScheduleDetail(rule);
                } else if (props.onEditSchedule) {
                  props.onClose();
                  props.onEditSchedule(rule);
                }
              };
              return (
                <View
                  style={[
                    styles.memoryRow,
                    styles.rowBetween,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                  ]}
                >
                  <Pressable
                    onPress={handlePressRule}
                    disabled={!props.onOpenScheduleDetail && !props.onEditSchedule}
                    style={{ flex: 1, minWidth: 0, gap: 3 }}
                  >
                    <Text
                      style={{
                        color: rule.enabled ? theme.colors.text : theme.colors.muted,
                        fontSize: 13.5,
                        fontWeight: '600',
                      }}
                      numberOfLines={1}
                    >
                      {rule.name}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                      {`${formatRemoteScheduleHuman(rule, props.language)} · ${deliveryTag}`}
                    </Text>
                  </Pressable>
                  {props.canManageSchedules && props.onToggleSchedule ? (
                    <Switch
                      value={rule.enabled}
                      disabled={busy}
                      onValueChange={() => void run(() => props.onToggleSchedule!(rule))}
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                    />
                  ) : (
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {rule.enabled
                        ? tMobile(props.language, 'mobile.bots.enabled')
                        : tMobile(props.language, 'common.state.paused')}
                    </Text>
                  )}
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
                      placeholder={tMobile(props.language, 'mobile.bots.typeReply')}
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
                          {tMobile(props.language, 'mobile.bots.sendReply')}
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
                          {tMobile(props.language, 'common.action.cancel')}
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
                          {tMobile(props.language, 'mobile.inbox.respond')}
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
                        {tMobile(props.language, 'mobile.inbox.ignore')}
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
                        {tMobile(props.language, 'common.action.close')}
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
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const [preview, clearRetainedPreview] = useRetainedModalValue(props.preview);

  return (
    <KeyboardAwareBottomSheet
      visible={Boolean(props.preview)}
      onClose={props.onClose}
      onDismiss={() => {
        clearRetainedPreview();
        props.onDismiss?.();
      }}
      maxHeightRatio={0.78}
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.confirmConversationRewind')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {preview ? (
        <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ padding: 18, gap: 14 }} nestedScrollEnabled>
          <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }}>
            {tMobile(props.language, 'mobile.bots.thisWillRemoveLaterMessages', {
              removedMessageCount: preview.removedMessageCount,
              removedUserTurns: preview.removedUserTurns,
            })}
          </Text>

          {preview.filesToRevert.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.filesToRevert', { count: preview.filesToRevert.length })}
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
                {tMobile(props.language, 'mobile.bots.someWorkspaceFilesWereModified')}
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
                {tMobile(props.language, 'common.action.cancel')}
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
                {props.committing ? '…' : tMobile(props.language, 'mobile.bots.confirmRewind')}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      ) : null}
    </KeyboardAwareBottomSheet>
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
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const steps = (props.detail?.steps ?? []).map((s, idx) => ({
    id: s.id || `step-${idx}`,
    title: s.label ?? s.title ?? s.name ?? 'Step',
    status: s.status,
    summary: s.summary ?? s.error,
  }));

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} onDismiss={props.onDismiss}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.reasoningToolSteps')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }} style={{ maxHeight: 460 }}>
        {props.loading ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
            {tMobile(props.language, 'mobile.bots.loadingRunDetails')}
          </Text>
        ) : !props.detail ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
            {tMobile(props.language, 'mobile.bots.noExecutionDetailsAvailable')}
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
                {tMobile(props.language, 'mobile.bots.noToolCallsOrReasoning')}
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
    backgroundColor: MOBILE_OVERLAY_COLORS.scrim,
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
