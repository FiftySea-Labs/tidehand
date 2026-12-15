import { Pressable, StyleSheet, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { Reicon } from '../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import type { MobileAsyncBotTask } from './botChatStore';
import { botChatScreenStyles as styles } from './botChatScreenStyles';

export interface BotDelegationsBannerProps {
  activeDelegations: readonly MobileAsyncBotTask[];
  expanded: boolean;
  language: MobileLanguage;
  onToggleExpanded: () => void;
  onCancelTask: (taskId: string) => void;
  onOpenRun?: (runId: string) => void;
}

export function BotDelegationsBanner(props: BotDelegationsBannerProps) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  if (props.activeDelegations.length === 0) return null;

  return (
    <View style={{ marginBottom: 6, gap: 6 }}>
      <Pressable
        onPress={props.onToggleExpanded}
        style={[
          styles.composerStatusPill,
          {
            alignSelf: 'flex-start',
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 999,
            backgroundColor: theme.colors.accent,
          }}
        />
        <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
          {tMobile(props.language, 'mobile.bots.delegationsRunning', { count: props.activeDelegations.length })}
        </Text>
        <Reicon
          name={props.expanded ? 'chevronDown' : 'chevronRight'}
          color={theme.colors.muted}
          size={12}
          boxSize={14}
        />
      </Pressable>
      {props.expanded ? (
        <View
          style={{
            borderRadius: 14,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface,
            paddingHorizontal: 12,
            paddingVertical: 6,
          }}
        >
          {props.activeDelegations.map((task, idx) => (
            <View
              key={task.id}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                paddingVertical: 6,
                borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                borderTopColor: theme.colors.border,
              }}
            >
              <Pressable
                testID={`delegation.active.${task.childRunId}`}
                disabled={!task.childRunId}
                onPress={() => {
                  if (!task.childRunId) return;
                  if (props.onOpenRun) {
                    props.onOpenRun(task.childRunId);
                  } else {
                    router.push(`/runs/${encodeURIComponent(task.childRunId)}` as Href);
                  }
                }}
                style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 }}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
                  {task.taskKind === 'subagent'
                    ? tMobile(props.language, 'mobile.bots.taskKind.subagent')
                    : task.taskKind === 'side_task'
                      ? tMobile(props.language, 'mobile.bots.taskKind.sideTask')
                      : tMobile(props.language, 'mobile.bots.taskKind.delegation')}{' '}
                  · {task.subagentRole || task.targetBotName} · {task.currentStepSummary || task.requestSummary}
                </Text>
                {task.childRunId ? (
                  <Reicon name="chevronRight" color={theme.colors.muted} size={12} boxSize={14} />
                ) : null}
              </Pressable>
              <Pressable onPress={() => props.onCancelTask(task.id)} hitSlop={6}>
                <Reicon name="x" color={theme.colors.dangerFg} size={14} boxSize={16} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
