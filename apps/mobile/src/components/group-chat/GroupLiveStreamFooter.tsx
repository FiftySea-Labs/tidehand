import { MobileBotAvatar } from '../EntityAvatar';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { filterInlineGroupAttentions } from '../../features/groups/group-chat-helpers';
import type { MobileGroupMessage } from '../../features/groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useAttentionStore, useGroupSessionStreams } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AttentionCard, InteractiveUiBlockCard } from '../AttentionCard';
import { RichMessageContent } from '../RichMessageContent';
import { RunActivityPanel } from '../RunActivityPanel';
import { groupChatScreenStyles as styles } from './groupChatScreenStyles';

type GroupFooterActions = ReturnType<typeof useRemoteActions>;

/**
 * Isolated streaming footer for group chats: subscribes directly to `useGroupSessionStreams`
 * and `useAttentionStore` so per-token updates never re-render `GroupChatScreen` or `LegendList`.
 */
export const GroupLiveStreamFooter = React.memo(function GroupLiveStreamFooter(props: {
  groupChatId: string;
  sessionId: string | undefined;
  messages: readonly MobileGroupMessage[];
  botsById: ReadonlyMap<string, MobileBotSummary>;
  language: MobileLanguage;
  allowDownloadAttach: boolean;
  onCancelMemberRun: GroupFooterActions['cancelGroupMemberRun'];
  onDownloadAttachment: GroupFooterActions['downloadAttachment'];
  onSubmitA2ui: GroupFooterActions['submitA2uiAction'];
  onRespondAttention: GroupFooterActions['respondAttention'];
  onLoadFullPayload: GroupFooterActions['getAttentionFullPayload'];
  onRespondSwitchOffer: GroupFooterActions['respondSwitchOffer'];
}) {
  const { theme } = useMobileTheme();
  const liveMemberRuns = useGroupSessionStreams(props.sessionId);
  const attentions = useAttentionStore((s) => s.attentions);
  const [attentionsCollapsed, setAttentionsCollapsed] = useState(false);
  const [activeAttentionIdx, setActiveAttentionIdx] = useState(0);
  const prevAttentionIdsRef = useRef<string>('');

  const inlineAttentions = useMemo(
    () =>
      filterInlineGroupAttentions({
        attentions,
        groupChatId: props.groupChatId,
        groupSessionId: props.sessionId,
        liveRunIds: liveMemberRuns.map((r) => r.stream.runId),
        messages: props.messages,
      }),
    [attentions, props.groupChatId, props.sessionId, liveMemberRuns, props.messages],
  );

  const attentionCount = inlineAttentions.length;
  const clampedIdx = attentionCount > 0 ? Math.min(activeAttentionIdx, attentionCount - 1) : 0;
  const activeAttention = attentionCount > 0 ? inlineAttentions[clampedIdx] : undefined;
  const attentionIdsKey = inlineAttentions.map((a) => a.id).join(',');

  useEffect(() => {
    setActiveAttentionIdx(0);
    setAttentionsCollapsed(false);
  }, [props.sessionId]);

  useEffect(() => {
    if (attentionIdsKey && attentionIdsKey !== prevAttentionIdsRef.current) {
      setAttentionsCollapsed(false);
    }
    prevAttentionIdsRef.current = attentionIdsKey;
  }, [attentionIdsKey]);

  if (liveMemberRuns.length === 0 && inlineAttentions.length === 0) return null;

  return (
    <View style={{ gap: 14, marginTop: 4 }}>
      {liveMemberRuns.map((entry) => {
        const speaker = entry.botId ? props.botsById.get(entry.botId) : undefined;
        return (
          <View
            key={entry.stream.runId}
            style={[styles.liveCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            <View style={styles.liveHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                {speaker ? (
                  <MobileBotAvatar bot={speaker} size={20} />
                ) : (
                  <View style={[styles.liveDot, { backgroundColor: theme.colors.accent }]} />
                )}
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '700' }} numberOfLines={1}>
                  {speaker?.name ?? tMobile(props.language, 'mobile.bots.botResponding')}
                </Text>
              </View>
              <Pressable
                onPress={() => void props.onCancelMemberRun(entry.stream.runId)}
                hitSlop={8}
                style={[styles.skipBtn, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.skip')}
                </Text>
              </Pressable>
            </View>
            <RunActivityPanel
              language={props.language}
              reasoningText={entry.stream.reasoningText}
              steps={entry.stream.steps}
              stepNotes={entry.stream.stepNotes}
              active
              hasFinalText={Boolean(entry.stream.text?.trim())}
              runId={entry.stream.runId}
            />
            {entry.stream.text ? (
              <RichMessageContent text={entry.stream.text} language={props.language} selectable={false} />
            ) : null}
            {(entry.stream.uiBlocks ?? []).map((block, idx) => (
              <InteractiveUiBlockCard
                key={`grp-live-ui-${entry.stream.runId}-${idx}`}
                block={block}
                language={props.language}
                runId={entry.stream.runId}
                groupChatId={props.groupChatId}
                groupSessionId={props.sessionId}
                disabled
                canDownloadAttachments={props.allowDownloadAttach}
                onDownloadAttachment={props.onDownloadAttachment}
                onSubmitA2ui={props.onSubmitA2ui}
              />
            ))}
          </View>
        );
      })}

      {attentionCount > 0 ? (
        <View style={{ gap: 8 }}>
          <Pressable
            onPress={() => setAttentionsCollapsed((v) => !v)}
            style={[
              styles.liveCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingVertical: 8,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                {attentionsCollapsed
                  ? tMobile(props.language, 'attention.ui.expandQueue', { count: attentionCount })
                  : tMobile(props.language, 'attention.ui.queueSummary', {
                      current: clampedIdx + 1,
                      total: attentionCount,
                    })}
              </Text>
              {!attentionsCollapsed && attentionCount > 1 ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Pressable
                    hitSlop={8}
                    onPress={() => setActiveAttentionIdx((idx) => (idx - 1 + attentionCount) % attentionCount)}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '700' }}>‹</Text>
                  </Pressable>
                  <Pressable hitSlop={8} onPress={() => setActiveAttentionIdx((idx) => (idx + 1) % attentionCount)}>
                    <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '700' }}>›</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
              {attentionsCollapsed ? '⌃' : `${tMobile(props.language, 'attention.ui.collapseQueue')} ⌄`}
            </Text>
          </Pressable>

          {!attentionsCollapsed && activeAttention ? (
            <AttentionCard
              key={activeAttention.id}
              item={activeAttention}
              language={props.language}
              compact
              onRespond={props.onRespondAttention}
              onLoadFullPayload={props.onLoadFullPayload}
              onRespondSwitchOffer={props.onRespondSwitchOffer}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
