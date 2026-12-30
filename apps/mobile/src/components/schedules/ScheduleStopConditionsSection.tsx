import { StyleSheet, Text, TextInput, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

export {
  formatEndAtForMobileInput,
  parseLocalEndAtInput,
  parseValidatedStopConditions,
} from '../../features/schedules/scheduleEditorHydration';

export function ScheduleStopConditionsSection(props: {
  language: MobileLanguage;
  visible: boolean;
  timeZone: string;
  error?: string;
  endAtText: string;
  maxRunsText: string;
  onChangeEndAtText: (value: string) => void;
  onChangeMaxRunsText: (value: string) => void;
}) {
  const { theme } = useMobileTheme();
  if (!props.visible) return null;

  return (
    <View style={styles.wrap}>
      <View style={styles.field}>
        <Text style={[styles.label, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.flows.scheduleEndAt')} · {props.timeZone}
        </Text>
        <TextInput
          value={props.endAtText}
          onChangeText={props.onChangeEndAtText}
          placeholder={tMobile(props.language, 'mobile.flows.scheduleEndAtPlaceholder')}
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          style={[
            styles.input,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              color: theme.colors.text,
            },
          ]}
        />
      </View>
      <View style={styles.field}>
        <Text style={[styles.label, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.flows.scheduleMaxRuns')}
        </Text>
        <TextInput
          value={props.maxRunsText}
          onChangeText={props.onChangeMaxRunsText}
          keyboardType="number-pad"
          placeholder={tMobile(props.language, 'mobile.flows.scheduleMaxRunsPlaceholder')}
          placeholderTextColor={theme.colors.muted}
          style={[
            styles.input,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              color: theme.colors.text,
            },
          ]}
        />
      </View>
      {props.error ? (
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.dangerFg }}>
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: 10,
  },
  field: {
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
});
