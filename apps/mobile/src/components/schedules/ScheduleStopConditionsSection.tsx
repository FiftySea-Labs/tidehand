import { StyleSheet, Text, TextInput, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

const INT_ONLY_RE = /^\d+$/;

export function parseValidatedStopConditions(params: {
  frequency: string;
  endAtText: string;
  maxRunsText: string;
  existingEndAt?: number;
  existingMaxRuns?: number;
  language: MobileLanguage;
}):
  | {
      ok: true;
      endAt?: number | null;
      maxRuns?: number | null;
    }
  | {
      ok: false;
      error: string;
    } {
  const { frequency, endAtText, maxRunsText, existingEndAt, existingMaxRuns, language } = params;
  if (frequency === 'once') {
    return { ok: true };
  }

  let endAt: number | null | undefined;
  const cleanEnd = endAtText.trim();
  if (cleanEnd) {
    const normalized = cleanEnd.includes('T') ? cleanEnd : cleanEnd.replace(/\s+/, 'T');
    const parsed = Date.parse(normalized);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return {
        ok: false,
        error: `${tMobile(language, 'mobile.flows.scheduleEndAt')}: ${tMobile(language, 'mobile.flows.scheduleEndAtPlaceholder')}`,
      };
    }
    endAt = Math.floor(parsed);
  } else if (existingEndAt !== undefined) {
    endAt = null;
  }

  let maxRuns: number | null | undefined;
  const cleanMax = maxRunsText.trim();
  if (cleanMax) {
    if (!INT_ONLY_RE.test(cleanMax)) {
      return {
        ok: false,
        error: `${tMobile(language, 'mobile.flows.scheduleMaxRuns')}: 1–1000`,
      };
    }
    const parsedMax = Number.parseInt(cleanMax, 10);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 1_000) {
      return {
        ok: false,
        error: `${tMobile(language, 'mobile.flows.scheduleMaxRuns')}: 1–1000`,
      };
    }
    maxRuns = parsedMax;
  } else if (existingMaxRuns !== undefined) {
    maxRuns = null;
  }

  return { ok: true, endAt, maxRuns };
}

export function formatEndAtForMobileInput(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ScheduleStopConditionsSection(props: {
  language: MobileLanguage;
  visible: boolean;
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
          {tMobile(props.language, 'mobile.flows.scheduleEndAt')}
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
