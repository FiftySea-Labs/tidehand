import { isReadonlyDelegatedApproval } from '@tidehand/remote-protocol';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { useRemoteActions } from '../../context/RemoteAppContext';
import { isMobileActiveStreamingStatus } from '../../features/bots/streamSettleProjection';
import { filterInlineGroupAttentions } from '../../features/groups/group-chat-helpers';
import type { MobileGroupMessage } from '../../features/groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useAttentionStore, useRunStreamStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AttentionCard } from '../AttentionCard';
import { MobileReadonlyApprovalBar, useMobileReadonlyApprovalTransitions } from '../MobileReadonlyApprovalBar';
import { GroupSequentialStepTrail } from './GroupSequentialStepTrail';
import { groupChatScreenStyles as styles } from './groupChatScreenStyles';

type GroupFooterActions = ReturnType<typeof useRemoteActions>;

/**
 * Isolated tail footer for group chat inline approval / input cards.
 * Live member streaming bubbles render directly inside `LegendList` via `GroupChatMessageRow`
 * (`id = run:<runId>`) so replies transition to settled state in place with zero remount.
 */
export const GroupLiveStreamFooter = React.memo(function GroupLiveStreamFooter(props: {
  groupChatId: string;
  sessionId: string | undefined;
  messages: readonly MobileGroupMessage[];
  language: MobileLanguage;
  readOnly?: boolean;
  onRespondAttention: GroupFooterActions['respondAttention'];
  onLoadFullPayload: GroupFooterActions['getAttentionFullPayload'];
  onCancelAttentionRequest?: GroupFooterActions['cancelAttentionRequest'];
  onRespondSwitchOffer: GroupFooterActions['respondSwitchOffer'];
}) {
  const { theme } = useMobileTheme();
  // Subscribe only to active member run IDs (primitive string) so 36ms token flushes never re-render the footer.
  const liveRunIdsKey = useRunStreamStore((s) => {
    if (!props.sessionId) return '';
    const ids: string[] = [];
    for (const [runId, target] of Object.entries(s.runTargets)) {
      if (target.kind !== 'group' || target.groupSessionId !== props.sessionId) continue;
      const stream = s.activeRuns[runId];
      if (stream && isMobileActiveStreamingStatus(stream.status)) ids.push(runId);
    }
    ids.sort();
    return ids.join(',');
  });
  const liveRunIds = useMemo(() => (liveRunIdsKey ? liveRunIdsKey.split(',') : []), [liveRunIdsKey]);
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
        liveRunIds,
        messages: props.messages,
      }),
    [attentions, props.groupChatId, props.sessionId, liveRunIds, props.messages],
  );

  const actionableAttentions = useMemo(
    () => inlineAttentions.filter((a) => !isReadonlyDelegatedApproval(a)),
    [inlineAttentions],
  );
  const readonlyAttentions = useMemo(
    () => inlineAttentions.filter((a) => isReadonlyDelegatedApproval(a)),
    [inlineAttentions],
  );
  const settledReadonlyTransitions = useMobileReadonlyApprovalTransitions(
    attentions,
    readonlyAttentions,
    props.sessionId,
  );

  const attentionCount = actionableAttentions.length;
  const clampedIdx = attentionCount > 0 ? Math.min(activeAttentionIdx, attentionCount - 1) : 0;
  const activeAttention = attentionCount > 0 ? actionableAttentions[clampedIdx] : undefined;
  const attentionIdsKey = actionableAttentions.map((a) => a.id).join(',');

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

  if (inlineAttentions.length === 0 && settledReadonlyTransitions.length === 0 && !liveRunIdsKey) return null;

  return (
    <View style={{ gap: 14, marginTop: 4 }}>
      <GroupSequentialStepTrail
        sessionId={props.sessionId}
        liveRunIdsKey={liveRunIdsKey}
        language={props.language}
        readOnly={props.readOnly}
      />
      {readonlyAttentions.length > 0 || settledReadonlyTransitions.length > 0 ? (
        <View style={{ gap: 8 }}>
          {readonlyAttentions.map((att) => (
            <MobileReadonlyApprovalBar
              key={att.id}
              item={att}
              language={props.language}
              onCancelRequest={att.canCancelRequest ? props.onCancelAttentionRequest : undefined}
            />
          ))}
          {settledReadonlyTransitions.map((entry) => (
            <MobileReadonlyApprovalBar
              key={`settled-${entry.item.id}`}
              item={entry.item}
              language={props.language}
              outcome={entry.outcome}
            />
          ))}
        </View>
      ) : null}
      {actionableAttentions.length > 0 ? (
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
