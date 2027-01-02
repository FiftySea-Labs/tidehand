import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import type {
  BotEventWaitPublic,
  BotNotificationLevel,
  InboundWebhookSummary,
  ProactiveAuditLogPublic,
  ProactiveConfigPublic,
  WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import type { MobileBotSummary, MobileConversationItem } from '../features/bots/botChatStore';
import type {
  MobileFollowUpRecord,
  MobileMemoryBudget,
  MobileMemoryCandidate,
  MobileMemoryItem,
  MobileMemoryReviewSettings,
  MobileMemoryReviewWriteMode,
  MobileMemoryUndoPreview,
  MobileMemoryUndoResult,
  MobileSessionContextSnapshot,
} from '../features/bots/controlAndInsightsStore';
import { MobileMemoryTab, type MobileMemoryFilter } from '../features/bots/memory/MobileMemoryTab';
import type { ResolvedMobileModelSelection } from '../features/bots/modelSelection';
import type { MobileScheduleSummary } from '../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { createModalTransitionController } from '../features/ui/modalTransition';
import { tMobile, type MobileLanguage } from '../i18n';
import { useChatStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { BotInspectorActivityTab } from './bot-inspector/BotInspectorActivityTab';
import { BotInspectorOverviewTab, type BotInspectorActionRow } from './bot-inspector/BotInspectorOverviewTab';
import { BotInspectorProactiveView } from './bot-inspector/BotInspectorProactiveView';
import { botInspectorStyles as styles } from './bot-inspector/botInspectorStyles';
import { MobileBotAvatar } from './EntityAvatar';
import { useModalStepBack } from '../features/navigation/useModalStepBack';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

export { RewindPreviewModal } from './bot-inspector/RewindPreviewModal';
export { RunDetailInspectModal } from './bot-inspector/RunDetailInspectModal';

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
  onToggleExtendedContext?: (botId: string, expectedVersion: number | undefined, enabled: boolean) => Promise<void>;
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
  onLoadReviewSettings?: (botId: string) => Promise<MobileMemoryReviewSettings | null>;
  onSaveReviewSettings?: (
    botId: string,
    input: { writeMode: MobileMemoryReviewWriteMode; expectedVersion?: number },
  ) => Promise<MobileMemoryReviewSettings>;
  onLoadCandidates?: (botId: string) => Promise<MobileMemoryCandidate[]>;
  memoryOptOutSupported?: boolean;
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
  onLoadFollowUps: (botId: string) => Promise<MobileFollowUpRecord[]>;
  onRespondFollowUp: (botId: string, followUp: MobileFollowUpRecord, text: string) => Promise<void>;
  onIgnoreFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  onCloseFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  proactiveSupported?: boolean;
  proactivePresenceSupported?: boolean;
  ownerAccess?: boolean;
  webhooksSupported?: boolean;
  onLoadProactiveConfig?: (botId: string) => Promise<ProactiveConfigPublic | null>;
  onLoadProactiveAuditLogs?: (botId: string, limit?: number) => Promise<ProactiveAuditLogPublic[]>;
  onSaveProactiveConfig?: (input: {
    botId: string;
    expectedVersion?: number;
    enabled?: boolean;
    rhythm?: ProactiveConfigPublic['rhythm'];
    cadence?: ProactiveConfigPublic['cadence'];
    autoCaptureLoops?: boolean;
    checklistItems?: ProactiveConfigPublic['checklistItems'];
    dailyTokenBudget?: number;
    dailyNotificationCap?: number;
  }) => Promise<ProactiveConfigPublic | null>;
  onBootstrapProactive?: (botId: string) => Promise<void>;
  onRunProactiveCheckNow?: (botId: string) => Promise<void>;
  onManageProactiveLoop?: (input: {
    botId: string;
    expectedVersion?: number;
    loopId: string;
    action: 'dismiss' | 'resolve' | 'promote';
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
  onOpenPermissionSheet?: () => void;
  onEditBot?: () => void;
  onCreateSchedule?: () => void;
  onToggleSchedule?: (rule: MobileScheduleSummary) => Promise<void>;
  onEditSchedule?: (rule: MobileScheduleSummary) => void;
  onOpenScheduleDetail?: (rule: MobileScheduleSummary) => void;
  onViewAllSchedules?: () => void;
  onStartGroupChat: () => void;
  onClose: () => void;
  onDismiss?: () => void;
  initialTab?: 'overview' | 'memory' | 'activity';
}) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const modalTransitionRef = useRef(createModalTransitionController());
  const [tab, setTab] = useState<'overview' | 'memory' | 'activity'>('overview');
  const [contextSnap, setContextSnap] = useState<MobileSessionContextSnapshot | null>(props.initialContext ?? null);
  const [memoryItems, setMemoryItems] = useState<MobileMemoryItem[]>([]);
  const [memoryBudget, setMemoryBudget] = useState<MobileMemoryBudget | null>(null);
  const [memoryCandidates, setMemoryCandidates] = useState<MobileMemoryCandidate[]>([]);
  const [memoryReviewSettings, setMemoryReviewSettings] = useState<MobileMemoryReviewSettings | null>(null);
  const [memoryFilter, setMemoryFilter] = useState<MobileMemoryFilter>('active');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [followUps, setFollowUps] = useState<MobileFollowUpRecord[]>([]);
  const [proactiveConfig, setProactiveConfig] = useState<ProactiveConfigPublic | null>(null);
  const [proactiveAuditLogs, setProactiveAuditLogs] = useState<ProactiveAuditLogPublic[]>([]);
  const [proactiveSubpageOpen, setProactiveSubpageOpen] = useState(false);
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
  const memoryEpoch = useChatStore((s) => (botId ? (s.memoryEpochByBot[botId] ?? 0) : 0));
  const memoryReqSeqRef = useRef(0);
  const memoryReviewReqSeqRef = useRef(0);
  const proactiveReqSeqRef = useRef(0);
  const memorySearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canUseProactive = Boolean(props.ownerAccess && props.proactiveSupported);
  const canUseProactivePresence = Boolean(canUseProactive && props.proactivePresenceSupported);
  const activeProactiveConfig = proactiveConfig && proactiveConfig.botId === botId ? proactiveConfig : null;
  const activeMemoryReviewSettings =
    memoryReviewSettings && memoryReviewSettings.botId === botId ? memoryReviewSettings : null;

  // Reset per-BOT state immediately when switching BOTs to avoid cross-BOT overwrites.
  useEffect(() => {
    memoryReviewReqSeqRef.current += 1;
    proactiveReqSeqRef.current += 1;
    setMemoryReviewSettings(null);
    setMemoryCandidates([]);
    setProactiveConfig(null);
    setProactiveAuditLogs([]);
    setProactiveSubpageOpen(false);
  }, [botId]);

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
    if (props.visible && props.initialTab) {
      setTab(props.initialTab);
    }
  }, [props.visible, props.initialTab]);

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
    if (!props.visible || tab !== 'memory' || !botId || memoryEpoch <= 0) return;
    fetchMemories(botId, memoryQuery);
    if (props.canReviewMemoryCandidates && props.onLoadCandidates) {
      void props
        .onLoadCandidates(botId)
        .then(setMemoryCandidates)
        .catch(() => {});
    }
  }, [
    botId,
    fetchMemories,
    memoryEpoch,
    memoryQuery,
    props.canReviewMemoryCandidates,
    props.onLoadCandidates,
    props.visible,
    tab,
  ]);

  useEffect(() => {
    if (!props.visible || !botId) {
      setProactiveSubpageOpen(false);
      return;
    }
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
      if (props.canReviewMemoryCandidates && props.memoryLifecycleSupported && props.onLoadReviewSettings) {
        const seq = ++memoryReviewReqSeqRef.current;
        void props
          .onLoadReviewSettings(botId)
          .then((settings) => {
            if (memoryReviewReqSeqRef.current !== seq) return;
            setMemoryReviewSettings(settings);
          })
          .catch(() => {
            if (memoryReviewReqSeqRef.current !== seq) return;
            setMemoryReviewSettings(null);
          });
      } else {
        memoryReviewReqSeqRef.current += 1;
        setMemoryReviewSettings(null);
      }
    } else if (tab === 'activity') {
      void props
        .onLoadFollowUps(botId)
        .then(setFollowUps)
        .catch(() => setFollowUps([]));
      if (canUseProactive && props.onLoadProactiveConfig) {
        const seq = ++proactiveReqSeqRef.current;
        void props
          .onLoadProactiveConfig(botId)
          .then((cfg) => {
            if (proactiveReqSeqRef.current !== seq) return;
            setProactiveConfig(cfg);
          })
          .catch(() => {
            if (proactiveReqSeqRef.current !== seq) return;
            setProactiveConfig(null);
          });
      } else {
        setProactiveConfig(null);
      }
      if (canUseProactive && props.onLoadProactiveAuditLogs) {
        const seq = proactiveReqSeqRef.current;
        void props
          .onLoadProactiveAuditLogs(botId, 25)
          .then((logs) => {
            if (proactiveReqSeqRef.current !== seq) return;
            setProactiveAuditLogs(logs);
          })
          .catch(() => {
            if (proactiveReqSeqRef.current !== seq) return;
            setProactiveAuditLogs([]);
          });
      } else {
        setProactiveAuditLogs([]);
      }
      if (canUseProactive && props.onLoadWaits) {
        void props
          .onLoadWaits(botId)
          .then(setActiveWaits)
          .catch(() => setActiveWaits([]));
      } else {
        setActiveWaits([]);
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
  }, [props.visible, tab, botId, props.sessionId, props.ownerAccess, props.webhooksSupported, canUseProactive]);

  // Poll gently while warm bootstrap is running so generated focus items appear automatically on Mobile.
  useEffect(() => {
    if (!props.visible || !botId || !canUseProactive) return;
    const running =
      activeProactiveConfig?.readinessState === 'bootstrapping' || activeProactiveConfig?.bootstrapStatus === 'running';
    if (!running) return;
    let cancelled = false;
    let ticks = 0;
    const seq = proactiveReqSeqRef.current;
    const timer = setInterval(() => {
      if (cancelled || proactiveReqSeqRef.current !== seq) return;
      ticks += 1;
      if (props.onLoadProactiveConfig) {
        void props
          .onLoadProactiveConfig(botId)
          .then((next) => {
            if (!cancelled && proactiveReqSeqRef.current === seq && next) setProactiveConfig(next);
          })
          .catch(() => undefined);
      }
      if (props.onLoadProactiveAuditLogs) {
        void props
          .onLoadProactiveAuditLogs(botId, 25)
          .then((logs) => {
            if (!cancelled && proactiveReqSeqRef.current === seq && logs) setProactiveAuditLogs(logs);
          })
          .catch(() => undefined);
      }
      if (ticks >= 15) {
        clearInterval(timer);
      }
    }, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    props.visible,
    botId,
    canUseProactive,
    activeProactiveConfig?.readinessState,
    activeProactiveConfig?.bootstrapStatus,
  ]);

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

  const actionRows: BotInspectorActionRow[] = [];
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

  const handleInspectorRequestClose = useModalStepBack({
    canStepBack: proactiveSubpageOpen,
    onStepBack: () => setProactiveSubpageOpen(false),
    onClose: props.onClose,
  });

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible && Boolean(bot)}
      onClose={props.onClose}
      onRequestClose={handleInspectorRequestClose}
      onDismiss={() => {
        props.onDismiss?.();
        modalTransitionRef.current.notifyDismissed();
      }}
      maxHeightRatio={0.88}
      testID="botInspector.sheet"
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        {proactiveSubpageOpen ? (
          <Pressable
            onPress={() => setProactiveSubpageOpen(false)}
            hitSlop={8}
            style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 }}
          >
            <Reicon name="back" color={theme.colors.text} size={18} />
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
              {tMobile(props.language, 'mobile.bots.proactiveCheckin')}
            </Text>
          </Pressable>
        ) : (
          <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 }}>
            {bot ? <MobileBotAvatar bot={bot} size={26} cutoutColor={theme.colors.surface} hero /> : null}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
                {bot?.name ?? 'BOT'}
              </Text>
              {bot?.summary ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {bot.summary}
                </Text>
              ) : null}
            </View>
          </View>
        )}
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {!proactiveSubpageOpen ? (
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
      ) : null}

      {notice ? (
        <View style={[styles.noticeBar, { backgroundColor: theme.colors.quiet }]}>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>{notice}</Text>
        </View>
      ) : null}

      {bot && proactiveSubpageOpen && canUseProactive ? (
        <BotInspectorProactiveView
          language={props.language}
          busy={busy}
          canEditBot={props.canEditBot}
          proactiveConfig={activeProactiveConfig}
          auditLogs={proactiveAuditLogs}
          botNotifyLevel={botNotifyLevel}
          onSaveConfig={
            props.onSaveProactiveConfig && activeProactiveConfig
              ? (patch) =>
                  void run(async () => {
                    const updated = await props.onSaveProactiveConfig!({
                      botId: bot.id,
                      expectedVersion: activeProactiveConfig.version,
                      ...patch,
                    });
                    if (updated) setProactiveConfig(updated);
                    const logs = await props.onLoadProactiveAuditLogs?.(bot.id, 25);
                    if (logs) setProactiveAuditLogs(logs);
                  })
              : undefined
          }
          onBootstrap={
            canUseProactivePresence && props.onBootstrapProactive
              ? () =>
                  void run(async () => {
                    await props.onBootstrapProactive!(bot.id);
                    const [refreshed, logs] = await Promise.all([
                      props.onLoadProactiveConfig?.(bot.id),
                      props.onLoadProactiveAuditLogs?.(bot.id, 25),
                    ]);
                    if (refreshed) setProactiveConfig(refreshed);
                    if (logs) setProactiveAuditLogs(logs);
                  })
              : undefined
          }
          onRunCheckNow={
            props.onRunProactiveCheckNow
              ? () =>
                  void run(async () => {
                    await props.onRunProactiveCheckNow!(bot.id);
                    const [refreshed, logs] = await Promise.all([
                      props.onLoadProactiveConfig?.(bot.id),
                      props.onLoadProactiveAuditLogs?.(bot.id, 25),
                    ]);
                    if (refreshed) setProactiveConfig(refreshed);
                    if (logs) setProactiveAuditLogs(logs);
                  })
              : undefined
          }
          onManageLoop={
            canUseProactivePresence && props.onManageProactiveLoop && activeProactiveConfig
              ? (loopId, action) =>
                  void run(async () => {
                    const updated = await props.onManageProactiveLoop!({
                      botId: bot.id,
                      expectedVersion: activeProactiveConfig.version,
                      loopId,
                      action,
                    });
                    if (updated) setProactiveConfig(updated);
                  })
              : undefined
          }
          onChangeBotNotifyLevel={
            props.onSetBotNotificationLevel
              ? (lvl) =>
                  void run(async () => {
                    await props.onSetBotNotificationLevel!(bot.id, lvl === 'inherit' ? null : lvl);
                    setBotNotifyLevel(lvl);
                  })
              : undefined
          }
        />
      ) : null}

      {bot && !proactiveSubpageOpen && tab === 'overview' ? (
        <BotInspectorOverviewTab
          language={props.language}
          sessionId={props.sessionId}
          resolvedModel={props.resolvedModel}
          contextSnap={contextSnap}
          canSwitchModel={props.canSwitchModel}
          canChat={props.canChat}
          canEditBot={props.canEditBot}
          permissionPolicy={bot.permissionPolicy ?? 'workspace_auto'}
          canEditPermission={Boolean(props.ownerAccess && props.canEditBot && props.onOpenPermissionSheet)}
          onOpenPermissionSheet={
            props.onOpenPermissionSheet
              ? () => {
                  props.onClose();
                  props.onOpenPermissionSheet?.();
                }
              : undefined
          }
          allowExtendedContextWindow={bot.allowExtendedContextWindow === true}
          busy={busy}
          actionRows={actionRows}
          archivedConversations={props.archivedConversations}
          onOpenModelPicker={() => {
            props.onClose();
            props.onOpenModelPicker();
          }}
          onToggleExtendedContext={
            props.onToggleExtendedContext
              ? (enabled) => {
                  void run(async () => {
                    await props.onToggleExtendedContext?.(bot.id, bot.version, enabled);
                    if (props.sessionId) {
                      const next = await props.onLoadContext(bot.id, props.sessionId);
                      setContextSnap(next);
                      props.onContextUpdated?.(next);
                    }
                  });
                }
              : undefined
          }
          onCompactContext={() => {
            if (!props.sessionId) return;
            void run(
              async () => {
                await props.onCompactContext(bot.id, props.sessionId!);
                const next = await props.onLoadContext(bot.id, props.sessionId);
                setContextSnap(next);
                props.onContextUpdated?.(next);
              },
              tMobile(props.language, 'mobile.bots.conversationCompacted'),
            );
          }}
          onRestoreConversation={(conv) =>
            void run(
              () => props.onRestoreConversation(bot.id, conv.id, conv.version),
              tMobile(props.language, 'mobile.bots.conversationRestored'),
            )
          }
        />
      ) : null}

      {bot && !proactiveSubpageOpen && tab === 'memory' ? (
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
          memoryOptOutSupported={props.memoryOptOutSupported}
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
          onDismissMemory={props.onDismissMemory}
          onRevertAutoUpdate={props.onRevertAutoUpdate}
          onAckAutoUpdate={props.onAckAutoUpdate}
          onApproveCandidate={props.onApproveCandidate}
          onRejectCandidate={props.onRejectCandidate}
          onSetMemoryTier={props.onSetMemoryTier}
          onSetMemoryPinned={props.onSetMemoryPinned}
          onSetMemoryExpiry={props.onSetMemoryExpiry}
          onRestoreRetiredMemory={props.onRestoreRetiredMemory}
          onCurateMemoryNow={props.onCurateMemoryNow}
          onPreviewUndoCuration={props.onPreviewUndoCuration}
          onUndoCurationBatch={props.onUndoCurationBatch}
          reviewSettings={activeMemoryReviewSettings}
          onSaveReviewWriteMode={
            props.onSaveReviewSettings
              ? async (mode) => {
                  const seq = ++memoryReviewReqSeqRef.current;
                  const saved = await props.onSaveReviewSettings!(bot.id, {
                    writeMode: mode,
                    expectedVersion: activeMemoryReviewSettings?.version,
                  });
                  if (memoryReviewReqSeqRef.current !== seq) return;
                  setMemoryReviewSettings(saved);
                }
              : undefined
          }
        />
      ) : null}

      {bot && !proactiveSubpageOpen && tab === 'activity' ? (
        <BotInspectorActivityTab
          language={props.language}
          busy={busy}
          canChat={props.canChat}
          canEditBot={props.canEditBot}
          canCreateSchedule={props.canCreateSchedule}
          canManageSchedules={props.canManageSchedules}
          proactiveSupported={canUseProactive}
          proactiveConfig={activeProactiveConfig}
          botNotifyLevel={botNotifyLevel}
          botWebhooks={botWebhooks}
          webhookRelayStatus={webhookRelayStatus}
          canManageWebhooks={Boolean(props.ownerAccess && props.webhooksSupported)}
          activeWaits={activeWaits}
          openFollowUps={openFollowUps}
          botSchedules={botSchedules}
          replyTargetId={replyTargetId}
          replyDraft={replyDraft}
          addScheduleTestID="botInspector.addScheduleButton"
          viewAllSchedulesTestID="botInspector.viewAllSchedulesButton"
          onChangeReplyDraft={setReplyDraft}
          onStartReply={(id) => {
            setReplyTargetId(id);
            setReplyDraft('');
          }}
          onCancelReply={() => {
            setReplyTargetId(null);
            setReplyDraft('');
          }}
          onOpenRecentRuns={() => {
            const target = `/runs?botId=${encodeURIComponent(bot.id)}` as Href;
            modalTransitionRef.current.scheduleAfterDismiss(() => router.push(target));
            props.onClose();
          }}
          onOpenProactiveDetail={() => {
            setProactiveSubpageOpen(true);
            if (props.onLoadProactiveAuditLogs) {
              void props
                .onLoadProactiveAuditLogs(bot.id, 25)
                .then(setProactiveAuditLogs)
                .catch(() => setProactiveAuditLogs([]));
            }
          }}
          onToggleProactive={
            canUseProactive && props.onSaveProactiveConfig && activeProactiveConfig
              ? (nextEnabled) =>
                  void run(async () => {
                    const updated = await props.onSaveProactiveConfig!({
                      botId: bot.id,
                      expectedVersion: activeProactiveConfig.version,
                      enabled: nextEnabled,
                    });
                    if (updated) setProactiveConfig(updated);
                  })
              : undefined
          }
          onChangeProactiveRhythm={
            canUseProactive && props.onSaveProactiveConfig && activeProactiveConfig
              ? (rhythm) =>
                  void run(async () => {
                    const updated = await props.onSaveProactiveConfig!({
                      botId: bot.id,
                      expectedVersion: activeProactiveConfig.version,
                      rhythm,
                    });
                    if (updated) setProactiveConfig(updated);
                  })
              : undefined
          }
          onBootstrapProactive={
            canUseProactivePresence && props.onBootstrapProactive
              ? () =>
                  void run(async () => {
                    await props.onBootstrapProactive!(bot.id);
                    const refreshed = await props.onLoadProactiveConfig?.(bot.id);
                    if (refreshed) setProactiveConfig(refreshed);
                  })
              : undefined
          }
          onRunProactiveCheckNow={
            canUseProactive && props.onRunProactiveCheckNow
              ? () =>
                  void run(async () => {
                    await props.onRunProactiveCheckNow!(bot.id);
                    const refreshed = await props.onLoadProactiveConfig?.(bot.id);
                    if (refreshed) setProactiveConfig(refreshed);
                  })
              : undefined
          }
          onDismissProactiveLoop={
            canUseProactivePresence && props.onManageProactiveLoop && activeProactiveConfig
              ? (loopId) =>
                  void run(async () => {
                    const updated = await props.onManageProactiveLoop!({
                      botId: bot.id,
                      expectedVersion: activeProactiveConfig.version,
                      loopId,
                      action: 'dismiss',
                    });
                    if (updated) setProactiveConfig(updated);
                  })
              : undefined
          }
          onChangeBotNotifyLevel={
            props.onSetBotNotificationLevel
              ? (lvl) =>
                  void run(async () => {
                    await props.onSetBotNotificationLevel!(bot.id, lvl === 'inherit' ? null : lvl);
                    setBotNotifyLevel(lvl);
                  })
              : undefined
          }
          onToggleWebhookEnabled={
            props.onToggleWebhookEnabled
              ? async (id, enabled) => {
                  const updated = await props.onToggleWebhookEnabled!(id, enabled);
                  if (updated) {
                    setAllWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                  }
                }
              : undefined
          }
          onRotateWebhookUrl={
            props.onRotateWebhookUrl
              ? async (id) => {
                  const updated = await props.onRotateWebhookUrl!(id);
                  if (updated) {
                    setAllWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                  }
                }
              : undefined
          }
          onNotice={setNotice}
          onCloseWait={
            props.onCloseWait
              ? (waitId) =>
                  void run(async () => {
                    await props.onCloseWait!(waitId);
                    setActiveWaits((prev) => prev.filter((w) => w.id !== waitId));
                  })
              : undefined
          }
          onCreateSchedule={props.onCreateSchedule}
          onViewAllSchedules={props.onViewAllSchedules}
          onOpenScheduleDetail={props.onOpenScheduleDetail}
          onEditSchedule={props.onEditSchedule}
          onToggleSchedule={
            props.onToggleSchedule ? (rule) => void run(() => props.onToggleSchedule!(rule)) : undefined
          }
          onRespondFollowUp={(fu, text) =>
            void run(async () => {
              await props.onRespondFollowUp(bot.id, fu, text);
              setReplyTargetId(null);
              setReplyDraft('');
              setFollowUps(await props.onLoadFollowUps(bot.id));
            })
          }
          onIgnoreFollowUp={(fu) =>
            void run(async () => {
              await props.onIgnoreFollowUp(bot.id, fu);
              setFollowUps(await props.onLoadFollowUps(bot.id));
            })
          }
          onCloseFollowUp={(fu) =>
            void run(async () => {
              await props.onCloseFollowUp(bot.id, fu);
              setFollowUps(await props.onLoadFollowUps(bot.id));
            })
          }
          onClose={props.onClose}
        />
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}
