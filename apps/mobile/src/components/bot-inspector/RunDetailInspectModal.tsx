import { Pressable, ScrollView, Text, View } from 'react-native';
import type { MobileRunInspectDetail } from '../../features/bots/controlAndInsightsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { RunActivityPanel } from '../RunActivityPanel';
import { botInspectorStyles as styles } from './botInspectorStyles';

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

            {props.detail.reasoning || steps.length > 0 || (props.detail.stepNotes?.length ?? 0) > 0 ? (
              <RunActivityPanel
                language={props.language}
                reasoningText={props.detail.reasoning ?? ''}
                steps={steps}
                stepNotes={props.detail.stepNotes}
              />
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
