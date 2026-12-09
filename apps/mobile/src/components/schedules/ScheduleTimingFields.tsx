import { StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

export type ScheduleFrequency = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'interval' | 'once' | 'cron';

/**
 * Frequency-specific timing inputs and `once` catch-up switch for `ScheduleEditorModal`.
 */
export function ScheduleTimingFields(props: {
  language: MobileLanguage;
  frequency: ScheduleFrequency;
  time: string;
  weekday: string;
  dayOfMonth: string;
  minute: string;
  intervalMinutes: string;
  date: string;
  cronExpr: string;
  catchUp: boolean;
  onChangeTime: (v: string) => void;
  onChangeWeekday: (v: string) => void;
  onChangeDayOfMonth: (v: string) => void;
  onChangeMinute: (v: string) => void;
  onChangeIntervalMinutes: (v: string) => void;
  onChangeDate: (v: string) => void;
  onChangeCronExpr: (v: string) => void;
  onChangeCatchUp: (v: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const { frequency } = props;
  const inputStyle = [
    styles.input,
    {
      backgroundColor: theme.colors.background,
      borderColor: theme.colors.border,
      color: theme.colors.text,
    },
  ];

  return (
    <View style={{ gap: 10 }}>
      {frequency === 'daily' ||
      frequency === 'weekdays' ||
      frequency === 'weekly' ||
      frequency === 'monthly' ||
      frequency === 'once' ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.timeHhMm')}
          </Text>
          <TextInput
            value={props.time}
            onChangeText={props.onChangeTime}
            placeholder="09:00"
            placeholderTextColor={theme.colors.muted}
            style={inputStyle}
          />
        </View>
      ) : null}

      {frequency === 'weekly' ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.weekday0Sun6Sat')}
          </Text>
          <TextInput
            value={props.weekday}
            onChangeText={props.onChangeWeekday}
            keyboardType="numeric"
            style={inputStyle}
          />
        </View>
      ) : null}

      {frequency === 'monthly' ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.dayOfMonth131')}
          </Text>
          <TextInput
            value={props.dayOfMonth}
            onChangeText={props.onChangeDayOfMonth}
            keyboardType="numeric"
            style={inputStyle}
          />
        </View>
      ) : null}

      {frequency === 'hourly' ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.minuteOfHour059')}
          </Text>
          <TextInput
            value={props.minute}
            onChangeText={props.onChangeMinute}
            keyboardType="numeric"
            style={inputStyle}
          />
        </View>
      ) : null}

      {frequency === 'interval' ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.intervalMinutes5')}
          </Text>
          <TextInput
            value={props.intervalMinutes}
            onChangeText={props.onChangeIntervalMinutes}
            keyboardType="numeric"
            style={inputStyle}
          />
        </View>
      ) : null}

      {frequency === 'once' ? (
        <View style={{ gap: 10 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(props.language, 'mobile.flows.dateYyyyMmDd')}
            </Text>
            <TextInput
              value={props.date}
              onChangeText={props.onChangeDate}
              placeholder="2026-12-01"
              placeholderTextColor={theme.colors.muted}
              style={inputStyle}
            />
          </View>
          <View
            style={[styles.catchUpCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.flows.scheduleCatchUp')}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {tMobile(props.language, 'mobile.flows.scheduleCatchUpDesc')}
              </Text>
            </View>
            <Switch
              value={props.catchUp}
              onValueChange={props.onChangeCatchUp}
              trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
            />
          </View>
        </View>
      ) : null}

      {frequency === 'cron' ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.5FieldCronExpression')}
          </Text>
          <TextInput
            value={props.cronExpr}
            onChangeText={props.onChangeCronExpr}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="0 9 * * 1-5"
            placeholderTextColor={theme.colors.muted}
            style={[...inputStyle, { fontFamily: theme.typography.fontMono }]}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  catchUpCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
