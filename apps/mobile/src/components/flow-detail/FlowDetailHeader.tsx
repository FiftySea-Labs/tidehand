import { useHeaderActivity } from '../avatar/useHeaderActivity';
import { MobileFlowAvatar } from '../EntityAvatar';
import { resolveMobileFlowAvatarState } from '../../features/groups/mobileListPresentation';
import { Pressable, Text, View } from 'react-native';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { flowDetailStyles as styles } from './flowDetailStyles';

/**
 * Unified top header for Mobile Flow Detail with Run/Stop primary CTA,
 * version/step subtitle, and Overflow menu trigger.
 */
export function FlowDetailHeader(props: {
  language: MobileLanguage;
  flow: MobileFlowSummary | null;
  flowId?: string;
  stepCount: number;
  showRail: boolean;
  isLiveActive: boolean;
  liveRunId?: string;
  canExecuteFlow: boolean;
  submitting: boolean;
  onPressLeading: () => void;
  onPressStop: (runId: string) => void;
  onPressRun: () => void;
  onPressMore: () => void;
}) {
  const { theme } = useMobileTheme();
  const { flow, language } = props;
  const activity = useHeaderActivity('flow', flow?.id);

  return (
    <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
      <Pressable
        onPress={props.onPressLeading}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel={props.showRail ? tMobile(language, 'mobile.base.tabletToggleSidebar') : undefined}
        style={styles.iconBtn}
      >
        <Reicon name={props.showRail ? 'sidebar' : 'back'} color={theme.colors.text} size={18} />
      </Pressable>
      {flow ? (
        <MobileFlowAvatar
          flow={flow}
          size={32}
          hero
          state={resolveMobileFlowAvatarState({ ...activity, flow, isStarting: props.submitting })}
        />
      ) : null}
      <View style={{ flex: 1, gap: 1 }}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
          {flow?.name ?? props.flowId ?? translateMobile(language, 'tabFlows')}
        </Text>
        <Text style={{ color: flow?.paused ? theme.colors.warningFg : theme.colors.muted, fontSize: 11.5 }}>
          {flow?.paused
            ? `${tMobile(language, 'common.state.paused')} · v${flow.version}`
            : `v${flow?.version ?? 1} · ${tMobile(
                language,
                props.stepCount === 1 ? 'mobile.flows.stepsShortOne' : 'mobile.flows.stepsShort',
                { count: props.stepCount },
              )}`}
        </Text>
      </View>

      {props.isLiveActive && props.liveRunId ? (
        <Pressable
          onPress={() => props.onPressStop(props.liveRunId!)}
          style={[styles.headerRunBtn, { backgroundColor: theme.colors.text }]}
        >
          <Reicon name="stop" color={theme.colors.background} size={12} boxSize={15} />
          <Text style={{ color: theme.colors.background, fontSize: 12.5, fontWeight: '600' }}>
            {translateMobile(language, 'chatStop')}
          </Text>
        </Pressable>
      ) : props.canExecuteFlow ? (
        <Pressable
          disabled={props.submitting}
          onPress={props.onPressRun}
          style={[styles.headerRunBtn, { backgroundColor: theme.colors.action, opacity: props.submitting ? 0.55 : 1 }]}
        >
          <Reicon name="play" color={theme.colors.onAction} size={12} boxSize={15} />
          <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
            {tMobile(language, 'mobile.flows.run')}
          </Text>
        </Pressable>
      ) : null}

      <Pressable
        onPress={props.onPressMore}
        hitSlop={10}
        style={styles.iconBtn}
        accessibilityLabel={tMobile(language, 'mobile.flows.moreFlowActions')}
        testID="flow.definitionButton"
      >
        <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
      </Pressable>
    </View>
  );
}
