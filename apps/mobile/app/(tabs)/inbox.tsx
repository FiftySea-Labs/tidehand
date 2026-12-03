import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { extractAttentionPresentation, resolveLocalizedText } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { AttentionCard } from '../../src/components/AttentionCard';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { useKeyboardHeight } from '../../src/components/KeyboardAwareBottomSheet';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileAttentionItem } from '../../src/features/attention/attentionStore';
import type { MobileFollowUpRecord } from '../../src/features/bots/controlAndInsightsStore';
import { canChatWithBot } from '../../src/features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../src/i18n';
import {
  useAttentionStore,
  useHostSessionStore,
  useRosterStore,
  type RemoteCrossHostAttentionItem,
} from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOLLOW_UP_FOCUS_REFRESH_COOLDOWN_MS = 15_000;

function formatResolvedAttentionTitle(
  item: { id: string; kind?: string; details?: Record<string, unknown> },
  language: MobileLanguage,
): string {
  const details = item.details ?? {};
  const presentation = extractAttentionPresentation(details);
  if (presentation) {
    const translateAny = (key: string, params?: Record<string, string | number>) =>
      (tMobile as (lang: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(
        language,
        key,
        params,
      );
    const intent = resolveLocalizedText(presentation.intentTitle, translateAny);
    if (presentation.targetLabel && !UUID_LIKE_RE.test(presentation.targetLabel)) {
      return `${intent} · ${presentation.targetLabel}`;
    }
    return intent;
  }

  const summary = typeof details.summary === 'string' && details.summary.trim() ? details.summary.trim() : '';
  const title = typeof details.title === 'string' && details.title.trim() ? details.title.trim() : '';
  const toolName = typeof details.toolName === 'string' && details.toolName.trim() ? details.toolName.trim() : '';
  const candidate = title || summary || toolName;

  const TOOL_LABEL_KEYS: Readonly<
    Record<
      string,
      | 'mobile.inbox.tool.create_flow'
      | 'mobile.inbox.tool.update_flow'
      | 'mobile.inbox.tool.delete_flow'
      | 'mobile.inbox.tool.schedule_create'
      | 'mobile.inbox.tool.schedule_update'
      | 'mobile.inbox.tool.schedule_delete'
      | 'mobile.inbox.tool.bot_create'
      | 'mobile.inbox.tool.bot_update'
      | 'mobile.inbox.tool.run_shell'
      | 'mobile.inbox.tool.write_file'
    >
  > = {
    create_flow: 'mobile.inbox.tool.create_flow',
    update_flow: 'mobile.inbox.tool.update_flow',
    delete_flow: 'mobile.inbox.tool.delete_flow',
    schedule_create: 'mobile.inbox.tool.schedule_create',
    schedule_update: 'mobile.inbox.tool.schedule_update',
    schedule_delete: 'mobile.inbox.tool.schedule_delete',
    create_bot: 'mobile.inbox.tool.bot_create',
    update_bot: 'mobile.inbox.tool.bot_update',
    bot_create: 'mobile.inbox.tool.bot_create',
    bot_update: 'mobile.inbox.tool.bot_update',
    run_shell: 'mobile.inbox.tool.run_shell',
    write_file: 'mobile.inbox.tool.write_file',
  };
  const toolKey = toolName ? TOOL_LABEL_KEYS[toolName] : undefined;
  if (toolKey) {
    const label = tMobile(language, toolKey);
    return summary && summary !== toolName && !UUID_LIKE_RE.test(summary) ? `${label} · ${summary}` : label;
  }

  if (candidate && !UUID_LIKE_RE.test(candidate)) return candidate;
  if (item.kind === 'input' || item.kind === 'question') return tMobile(language, 'mobile.inbox.kind.question');
  if (item.kind === 'switch_offer') return tMobile(language, 'mobile.inbox.kind.switchOffer');
  return tMobile(language, 'mobile.inbox.kind.toolApproval');
}

function formatResolvedAttentionStatus(status: string, language: MobileLanguage): string {
  const key = status.toLowerCase();
  if (key === 'approved' || key === 'allowed') return tMobile(language, 'mobile.inbox.status.approved');
  if (key === 'denied' || key === 'rejected') return tMobile(language, 'mobile.inbox.status.denied');
  if (key === 'cancelled' || key === 'canceled') return tMobile(language, 'mobile.inbox.status.cancelled');
  if (key === 'expired' || key === 'timed_out') return tMobile(language, 'mobile.inbox.status.expired');
  if (key === 'answered' || key === 'resolved') return tMobile(language, 'mobile.inbox.status.resolved');
  return status;
}

type FollowUpWithBot = MobileFollowUpRecord & { botName: string };

type InboxFlatRow =
  | { kind: 'empty'; key: string }
  | {
      kind: 'pending';
      key: string;
      item: RemoteCrossHostAttentionItem;
      isFocused: boolean;
      showHostAlias: boolean;
    }
  | { kind: 'section_header'; key: string; title: string; marginTop?: number }
  | {
      kind: 'followup';
      key: string;
      item: FollowUpWithBot;
      writable: boolean;
      isFirst: boolean;
      isLast: boolean;
    }
  | {
      kind: 'resolved';
      key: string;
      item: MobileAttentionItem;
      title: string;
      statusLabel: string;
      isFirst: boolean;
      isLast: boolean;
    };

const PendingInboxRow = React.memo(function PendingInboxRow(props: {
  item: RemoteCrossHostAttentionItem;
  isFocused: boolean;
  showHostAlias: boolean;
  language: MobileLanguage;
  activeHostId: string | undefined;
  onRespond: (
    hostId: string,
    attId: string,
    decision: 'allow' | 'deny',
    opts?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onLoadFullPayload: (
    hostId: string,
    attId: string,
  ) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onRespondSwitchOffer: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  onOpenSource: (hostId: string, botId?: string, flowId?: string, sessionId?: string) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { item, isFocused, showHostAlias, language, onRespond, onLoadFullPayload, onRespondSwitchOffer, onOpenSource } =
    props;
  const requestedBy = (item as { requestedByDisplayName?: string }).requestedByDisplayName;
  const delegated = (item as { delegatedToOwner?: boolean }).delegatedToOwner === true;

  return (
    <View
      style={[
        { gap: 6, marginBottom: theme.space.lg },
        isFocused
          ? {
              borderWidth: 1.5,
              borderColor: theme.colors.accent,
              borderRadius: 22,
              padding: 4,
            }
          : null,
      ]}
    >
      {showHostAlias ? (
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600', paddingHorizontal: 4 }}>
          {item.hostAlias}
        </Text>
      ) : null}
      {requestedBy ? (
        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600', paddingHorizontal: 4 }}>
          {tMobile(language, 'mobile.inbox.delegatedFrom', { requestedBy })}
        </Text>
      ) : delegated ? (
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500', paddingHorizontal: 4 }}>
          {tMobile(language, 'mobile.inbox.awaitingHostOwnerApproval')}
        </Text>
      ) : null}
      <AttentionCard
        item={item}
        language={language}
        hideDelegationBanner
        onRespond={(attId, decision, opts) => onRespond(item.hostId, attId, decision, opts)}
        onLoadFullPayload={(attId) => onLoadFullPayload(item.hostId, attId)}
        onRespondSwitchOffer={onRespondSwitchOffer}
        onOpenSource={(botId, flowId, sessionId) => onOpenSource(item.hostId, botId, flowId, sessionId)}
      />
    </View>
  );
});

const ResolvedInboxRow = React.memo(function ResolvedInboxRow(props: {
  title: string;
  status: string;
  statusLabel: string;
  isFirst: boolean;
  isLast: boolean;
}) {
  const { theme } = useMobileTheme();
  const { title, status, statusLabel, isFirst, isLast } = props;

  return (
    <View
      style={[
        styles.resolvedRow,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: StyleSheet.hairlineWidth,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 18 : 0,
          borderTopRightRadius: isFirst ? 18 : 0,
          borderBottomLeftRadius: isLast ? 18 : 0,
          borderBottomRightRadius: isLast ? 18 : 0,
          borderCurve: 'continuous',
        },
      ]}
    >
      <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
        {title}
      </Text>
      <Text
        style={{
          color:
            status === 'denied' || status === 'rejected'
              ? theme.colors.dangerFg
              : status === 'cancelled' || status === 'expired'
                ? theme.colors.muted
                : theme.colors.successFg,
          fontSize: 12,
          fontWeight: '600',
        }}
      >
        {statusLabel}
      </Text>
    </View>
  );
});

export default function InboxTab() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { attentionId: focusedAttentionId } = useLocalSearchParams<{
    attentionId?: string;
    quickAction?: string;
  }>();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const bots = useRosterStore((s) => s.bots);
  const attentions = useAttentionStore((s) => s.attentions);
  const allPendingAttentions = useAttentionStore((s) => s.allPendingAttentions);
  const {
    switchHost,
    respondAttention,
    respondHostAttention,
    getAttentionFullPayload,
    respondSwitchOffer,
    listBotFollowUps,
    respondFollowUp,
    ignoreFollowUp,
    closeFollowUp,
    refreshWorkspace,
  } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const [scope, setScope] = useState<'active' | 'all'>('active');
  const [kindFilter, setKindFilter] = useState<'all' | 'approvals' | 'followups'>('all');
  const [followUps, setFollowUps] = useState<FollowUpWithBot[]>([]);
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [followUpBusyId, setFollowUpBusyId] = useState<string | null>(null);
  const keyboardHeight = useKeyboardHeight();

  // Stabilize follow-up loading by top-12 bot ID key + focus cooldown so background
  // roster updates do not trigger a 12-way RPC storm on every host refresh.
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const botIdsKey = useMemo(
    () =>
      bots
        .slice(0, 12)
        .map((b) => b.id)
        .join(','),
    [bots],
  );
  const lastFollowUpsFetchAtRef = useRef(0);
  const followUpsFetchSeqRef = useRef(0);

  const loadOpenFollowUps = useCallback(
    async (force = false) => {
      const now = Date.now();
      if (!force && now - lastFollowUpsFetchAtRef.current < FOLLOW_UP_FOCUS_REFRESH_COOLDOWN_MS) {
        return;
      }
      lastFollowUpsFetchAtRef.current = now;
      const seq = ++followUpsFetchSeqRef.current;
      const sample = botsRef.current.slice(0, 12);
      if (sample.length === 0) {
        setFollowUps([]);
        return;
      }
      const lists = await Promise.all(
        sample.map(async (b) => {
          const items = await listBotFollowUps(b.id).catch(() => []);
          return items
            .filter((f) => f.status === 'pending' || f.status === 'queued' || f.status === 'awaiting')
            .map((f) => ({ ...f, botName: b.name }));
        }),
      );
      if (seq !== followUpsFetchSeqRef.current) return;
      setFollowUps(lists.flat().sort((a, b) => (a.dueAt ?? a.updatedAt) - (b.dueAt ?? b.updatedAt)));
    },
    [listBotFollowUps],
  );

  useEffect(() => {
    void loadOpenFollowUps(true);
  }, [botIdsKey, loadOpenFollowUps]);

  useFocusEffect(
    useCallback(() => {
      void loadOpenFollowUps(false);
    }, [loadOpenFollowUps]),
  );

  const multiHost = hostPoolEntries.length > 1;
  const activePending = useMemo(
    () =>
      attentions
        .filter((a) => a.status === 'pending')
        .map((item) => ({
          ...item,
          hostId: activeHost?.hostId ?? '',
          hostAlias: activeHost?.hostName ?? 'Mac',
        })),
    [activeHost?.hostId, activeHost?.hostName, attentions],
  );

  // When opened via push notification deep link (`attentionId`), switch to all-hosts scope if needed.
  useEffect(() => {
    if (!focusedAttentionId || !multiHost) return;
    const inActive = activePending.some((a) => a.id === focusedAttentionId);
    if (!inActive && allPendingAttentions.some((a) => a.id === focusedAttentionId)) {
      setScope('all');
    }
  }, [activePending, allPendingAttentions, focusedAttentionId, multiHost]);

  const rawPending = scope === 'all' && multiHost ? allPendingAttentions : activePending;
  const pending = useMemo(() => {
    if (!focusedAttentionId) return rawPending;
    const idx = rawPending.findIndex((item) => item.id === focusedAttentionId);
    if (idx <= 0) return rawPending;
    return [rawPending[idx]!, ...rawPending.slice(0, idx), ...rawPending.slice(idx + 1)];
  }, [focusedAttentionId, rawPending]);

  const resolvedFormatted = useMemo(
    () =>
      attentions
        .filter((a) => a.status !== 'pending')
        .map((item) => ({
          item,
          title: formatResolvedAttentionTitle(item, language),
          statusLabel: formatResolvedAttentionStatus(item.status, language),
        })),
    [attentions, language],
  );

  const effectiveKindFilter = pending.length > 0 && followUps.length > 0 ? kindFilter : 'all';

  const flatRows = useMemo<InboxFlatRow[]>(() => {
    const rows: InboxFlatRow[] = [];

    if (pending.length === 0 && followUps.length === 0) {
      rows.push({ kind: 'empty', key: 'empty' });
    } else if (effectiveKindFilter !== 'followups') {
      const showHostAlias = scope === 'all' && multiHost;
      for (const item of pending) {
        rows.push({
          kind: 'pending',
          key: `pending:${item.hostId}:${item.id}`,
          item,
          isFocused: Boolean(focusedAttentionId && item.id === focusedAttentionId),
          showHostAlias,
        });
      }
    }

    if (followUps.length > 0 && effectiveKindFilter !== 'approvals') {
      rows.push({
        kind: 'section_header',
        key: 'hdr:followups',
        title: tMobile(language, 'mobile.inbox.legacyFollowUps', { count: followUps.length }),
      });
      followUps.forEach((item, idx) => {
        rows.push({
          kind: 'followup',
          key: `followup:${item.id}`,
          item,
          writable: canChatWithBot(effectiveAcl, item.botId),
          isFirst: idx === 0,
          isLast: idx === followUps.length - 1,
        });
      });
    }

    if (resolvedFormatted.length > 0) {
      rows.push({
        kind: 'section_header',
        key: 'hdr:resolved',
        title: tMobile(language, 'mobile.inbox.recentlyResolved'),
        marginTop: 18,
      });
      resolvedFormatted.forEach((entry, idx) => {
        rows.push({
          kind: 'resolved',
          key: `resolved:${entry.item.id}`,
          item: entry.item,
          title: entry.title,
          statusLabel: entry.statusLabel,
          isFirst: idx === 0,
          isLast: idx === resolvedFormatted.length - 1,
        });
      });
    }

    return rows;
  }, [
    effectiveAcl,
    effectiveKindFilter,
    focusedAttentionId,
    followUps,
    language,
    multiHost,
    pending,
    resolvedFormatted,
    scope,
  ]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
      await loadOpenFollowUps(true);
    } finally {
      setRefreshing(false);
    }
  }, [loadOpenFollowUps, refreshWorkspace]);

  const handleRespondPending = useCallback(
    async (
      hostId: string,
      attId: string,
      decision: 'allow' | 'deny',
      opts?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
    ) => {
      if (hostId && hostId !== activeHost?.hostId) {
        await respondHostAttention(hostId, attId, decision, opts);
      } else {
        await respondAttention(attId, decision, opts);
      }
    },
    [activeHost?.hostId, respondAttention, respondHostAttention],
  );

  const handleLoadFullPayload = useCallback(
    (hostId: string, attId: string) => getAttentionFullPayload(attId, hostId),
    [getAttentionFullPayload],
  );

  const handleOpenPendingSource = useCallback(
    async (hostId: string, botId?: string, flowId?: string, sessionId?: string) => {
      if (hostId && hostId !== activeHost?.hostId) {
        await switchHost(hostId);
      }
      if (botId) {
        router.push(
          sessionId
            ? `/bots/${encodeURIComponent(botId)}?sessionId=${encodeURIComponent(sessionId)}`
            : `/bots/${encodeURIComponent(botId)}`,
        );
      } else if (flowId) {
        router.push(`/flows/${encodeURIComponent(flowId)}`);
      }
    },
    [activeHost?.hostId, router, switchHost],
  );

  const keyExtractor = useCallback((item: InboxFlatRow) => item.key, []);

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<InboxFlatRow>) => {
      if (item.kind === 'empty') {
        return (
          <View style={styles.emptyWrap}>
            <Reicon name="shieldCheck" color={theme.colors.muted} size={28} boxSize={36} />
            <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, marginTop: 10 }}>
              {translateMobile(language, 'emptyInbox')}
            </Text>
          </View>
        );
      }

      if (item.kind === 'section_header') {
        return (
          <Text
            style={{
              color: theme.colors.muted,
              fontSize: 12.5,
              fontWeight: '600',
              paddingHorizontal: 4,
              marginTop: item.marginTop ?? 4,
              marginBottom: 10,
            }}
          >
            {item.title}
          </Text>
        );
      }

      if (item.kind === 'pending') {
        return (
          <PendingInboxRow
            item={item.item}
            isFocused={item.isFocused}
            showHostAlias={item.showHostAlias}
            language={language}
            activeHostId={activeHost?.hostId}
            onRespond={handleRespondPending}
            onLoadFullPayload={handleLoadFullPayload}
            onRespondSwitchOffer={respondSwitchOffer}
            onOpenSource={handleOpenPendingSource}
          />
        );
      }

      if (item.kind === 'followup') {
        const fu = item.item;
        const busy = followUpBusyId === fu.id;
        return (
          <View
            style={[
              styles.followUpRow,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                borderLeftWidth: StyleSheet.hairlineWidth,
                borderRightWidth: StyleSheet.hairlineWidth,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderBottomWidth: item.isLast ? StyleSheet.hairlineWidth : 0,
                borderTopLeftRadius: item.isFirst ? 18 : 0,
                borderTopRightRadius: item.isFirst ? 18 : 0,
                borderBottomLeftRadius: item.isLast ? 18 : 0,
                borderBottomRightRadius: item.isLast ? 18 : 0,
                borderCurve: 'continuous',
              },
            ]}
          >
            <Pressable
              onPress={() =>
                router.push(`/bots/${encodeURIComponent(fu.botId)}?sessionId=${encodeURIComponent(fu.sessionId)}`)
              }
              style={{ gap: 3 }}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>{fu.botName}</Text>
              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>{fu.title}</Text>
              {fu.reason ? (
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>{fu.reason}</Text>
              ) : null}
            </Pressable>

            {replyTargetId === fu.id ? (
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 6 }}>
                <TextInput
                  value={replyDraft}
                  onChangeText={setReplyDraft}
                  placeholder={tMobile(language, 'mobile.inbox.reply')}
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.followUpInput,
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
                    setFollowUpBusyId(fu.id);
                    try {
                      await respondFollowUp(fu.botId, fu, replyDraft.trim());
                      setReplyTargetId(null);
                      setReplyDraft('');
                      await loadOpenFollowUps(true);
                    } finally {
                      setFollowUpBusyId(null);
                    }
                  }}
                  style={[styles.followUpPrimary, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'common.action.send')}
                  </Text>
                </Pressable>
              </View>
            ) : item.writable ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
                <Pressable
                  disabled={busy}
                  onPress={() => {
                    setReplyTargetId(fu.id);
                    setReplyDraft('');
                  }}
                  style={[
                    styles.followUpChip,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.inbox.respond')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={async () => {
                    setFollowUpBusyId(fu.id);
                    try {
                      await ignoreFollowUp(fu.botId, fu);
                      await loadOpenFollowUps(true);
                    } finally {
                      setFollowUpBusyId(null);
                    }
                  }}
                  style={[
                    styles.followUpChip,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                    {tMobile(language, 'mobile.inbox.ignore')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={async () => {
                    setFollowUpBusyId(fu.id);
                    try {
                      await closeFollowUp(fu.botId, fu);
                      await loadOpenFollowUps(true);
                    } finally {
                      setFollowUpBusyId(null);
                    }
                  }}
                  style={[
                    styles.followUpChip,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                    {tMobile(language, 'common.action.close')}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      }

      return (
        <ResolvedInboxRow
          title={item.title}
          status={item.item.status}
          statusLabel={item.statusLabel}
          isFirst={item.isFirst}
          isLast={item.isLast}
        />
      );
    },
    [
      activeHost?.hostId,
      closeFollowUp,
      followUpBusyId,
      handleOpenPendingSource,
      handleRespondPending,
      ignoreFollowUp,
      language,
      loadOpenFollowUps,
      replyDraft,
      replyTargetId,
      respondFollowUp,
      respondSwitchOffer,
      router,
      theme,
    ],
  );

  const listHeader = useMemo(
    () => (
      <View style={{ gap: theme.space.lg, marginBottom: theme.space.lg }}>
        <View style={styles.topRow}>
          <Text style={{ color: theme.colors.text, fontSize: 32, fontWeight: '700', letterSpacing: -0.7 }}>
            {translateMobile(language, 'tabInbox')}
          </Text>
          {pending.length > 0 ? (
            <View style={[styles.countPill, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.inbox.pending', { count: pending.length })}
              </Text>
            </View>
          ) : null}
        </View>

        {multiHost ? (
          <View style={[styles.scopeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
            {(['active', 'all'] as const).map((key) => {
              const selected = scope === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setScope(key)}
                  style={[
                    styles.scopeBtn,
                    {
                      backgroundColor: selected ? theme.colors.surface : 'transparent',
                      borderRadius: theme.radius.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.text : theme.colors.muted,
                      fontSize: 13,
                      fontWeight: selected ? '600' : '500',
                    }}
                  >
                    {translateMobile(language, key === 'active' ? 'hostScopeActive' : 'hostScopeAll')}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {pending.length > 0 && followUps.length > 0 ? (
          <View style={[styles.scopeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
            {(
              [
                ['all', tMobile(language, 'mobile.inbox.all')],
                ['approvals', tMobile(language, 'mobile.inbox.approvals', { count: pending.length })],
                ['followups', tMobile(language, 'mobile.inbox.followUps', { count: followUps.length })],
              ] as const
            ).map(([key, label]) => {
              const selected = kindFilter === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setKindFilter(key)}
                  style={[
                    styles.scopeBtn,
                    {
                      backgroundColor: selected ? theme.colors.surface : 'transparent',
                      borderRadius: theme.radius.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.text : theme.colors.muted,
                      fontSize: 12.5,
                      fontWeight: selected ? '600' : '500',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    ),
    [followUps.length, kindFilter, language, multiHost, pending.length, scope, theme],
  );

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="inbox.screen"
    >
      <FlatList
        data={flatRows}
        keyExtractor={keyExtractor}
        renderItem={renderRow}
        ListHeaderComponent={listHeader}
        initialNumToRender={10}
        maxToRenderPerBatch={8}
        windowSize={5}
        removeClippedSubviews={Platform.OS === 'android'}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{
          paddingHorizontal: adaptive.horizontalPadding,
          paddingTop: 12,
          paddingBottom: (shell.geometry.showRail ? 28 : FLOATING_TAB_BAR_CLEARANCE + 16) + keyboardHeight,
          width: '100%',
          maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
          alignSelf: 'center',
        }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 4,
  },
  countPill: { paddingHorizontal: 12, paddingVertical: 6 },
  scopeBar: { flexDirection: 'row', padding: 4 },
  scopeBtn: { flex: 1, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  emptyWrap: { alignItems: 'center', paddingVertical: 64 },
  resolvedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
  },
  followUpRow: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 4,
  },
  followUpChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  followUpInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  followUpPrimary: {
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
