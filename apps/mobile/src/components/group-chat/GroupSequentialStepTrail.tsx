import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileGroupRound } from '../../features/groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useRosterStore, useRunStreamStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';

/**
 * Quiet frameless L1 step trail (`Bot A ✓ → Bot B … → Bot C` + Stop) shown on Mobile
 * while a sequential handoff round is active.
 */
export const GroupSequentialStepTrail = React.memo(function GroupSequentialStepTrail(props: {
  sessionId: string | undefined;
  liveRunIdsKey: string;
  language: MobileLanguage;
  readOnly?: boolean;
}) {
  const { theme } = useMobileTheme();
  const { getGroupRound, cancelGroupRound } = useRemoteActions();
  const bots = useRosterStore((s) => s.bots);
  const activeRoundId = useRunStreamStore((s) =>
    props.sessionId ? s.activeRunsByGroupSession[props.sessionId]?.find((entry) => entry.roundId)?.roundId : undefined,
  );
  const activeBotIdsKey = useRunStreamStore((s) => {
    if (!props.sessionId) return '';
    const entries = s.activeRunsByGroupSession[props.sessionId] ?? [];
    return entries
      .map((e) => e.botId)
      .filter(Boolean)
      .sort()
      .join(',');
  });
  const [round, setRound] = useState<MobileGroupRound | null>(null);

  useEffect(() => {
    if (!activeRoundId) {
      setRound(null);
      return;
    }
    let cancelled = false;
    void getGroupRound(activeRoundId)
      .then((found) => {
        if (!cancelled) setRound(found);
      })
      .catch(() => {
        // Best-effort round fetch for live sequential trail.
      });
    return () => {
      cancelled = true;
    };
  }, [activeRoundId, props.liveRunIdsKey, getGroupRound]);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);
  const activeBotSet = useMemo(() => new Set(activeBotIdsKey ? activeBotIdsKey.split(',') : []), [activeBotIdsKey]);

  const steps = useMemo(() => {
    if (!round || round.cancelled || round.status !== 'running') return [];
    const isRelay = (round.hopCount ?? 0) > 1 || (round.pendingBotIds?.length ?? 0) > 0;
    if (!isRelay) return [];
    const visited = round.visitedBotIds ?? [];
    const pending = round.pendingBotIds ?? [];
    const lastVisitedIdxByBot = new Map<string, number>();
    for (let index = 0; index < visited.length; index += 1) {
      lastVisitedIdxByBot.set(visited[index]!, index);
    }

    const items: Array<{ key: string; botId: string; name: string; state: 'done' | 'active' | 'pending' }> =
      visited.map((botId, index) => {
        const isLastOccurrence = lastVisitedIdxByBot.get(botId) === index;
        const state: 'done' | 'active' = isLastOccurrence && activeBotSet.has(botId) ? 'active' : 'done';
        return { key: `${botId}-${index}`, botId, name: botsById.get(botId) ?? botId, state };
      });
    pending.forEach((botId, index) => {
      items.push({ key: `pending-${botId}-${index}`, botId, name: botsById.get(botId) ?? botId, state: 'pending' });
    });
    return items;
  }, [activeBotSet, botsById, round]);

  if (!round || steps.length === 0) return null;

  return (
    <View style={[styles.rail, { borderLeftColor: theme.colors.accent }]}>
      <View style={styles.steps}>
        {steps.map((step, idx) => (
          <View key={step.key} style={styles.stepItem}>
            {idx > 0 ? <Text style={{ color: theme.colors.muted, fontSize: 12, opacity: 0.6 }}>→</Text> : null}
            <Text
              numberOfLines={1}
              style={{
                color: step.state === 'active' ? theme.colors.text : theme.colors.muted,
                fontSize: 12,
                fontWeight: step.state === 'active' ? '600' : '400',
                opacity: step.state === 'pending' ? 0.65 : 1,
              }}
            >
              {step.name}
              {step.state === 'done' ? ' ✓' : step.state === 'active' ? ' …' : ''}
            </Text>
          </View>
        ))}
      </View>
      {!props.readOnly ? (
        <Pressable
          hitSlop={8}
          onPress={() => {
            void cancelGroupRound(round.id).catch(() => {
              // Best-effort cancellation; unauthorized or offline failures must not throw unhandled rejections.
            });
          }}
        >
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.sequentialStop')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  rail: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingLeft: 10,
    paddingVertical: 4,
    borderLeftWidth: 1.5,
  },
  steps: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  stepItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
});
