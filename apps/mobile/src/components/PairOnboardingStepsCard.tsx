import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';

export interface PairOnboardingStepsCardProps {
  language: MobileLanguage;
  compact?: boolean;
}

interface StepItem {
  num: string;
  icon: ReiconName;
  tint: 'info' | 'accent' | 'success';
  titleKey: 'mobile.pair.step1Title' | 'mobile.pair.step2Title' | 'mobile.pair.step3Title';
  descKey: 'mobile.pair.step1Desc' | 'mobile.pair.step2Desc' | 'mobile.pair.step3Desc';
}

const ONBOARDING_STEPS: readonly StepItem[] = [
  {
    num: '1',
    icon: 'laptop',
    tint: 'info',
    titleKey: 'mobile.pair.step1Title',
    descKey: 'mobile.pair.step1Desc',
  },
  {
    num: '2',
    icon: 'qrCode',
    tint: 'accent',
    titleKey: 'mobile.pair.step2Title',
    descKey: 'mobile.pair.step2Desc',
  },
  {
    num: '3',
    icon: 'shieldCheck',
    tint: 'success',
    titleKey: 'mobile.pair.step3Title',
    descKey: 'mobile.pair.step3Desc',
  },
];

/**
 * Calm single-layer L2/L3 architectural onboarding stepper card mapping 1:1
 * to Mac Desktop Settings > Remote & Mobile pairing workflow.
 */
export const PairOnboardingStepsCard = React.memo(function PairOnboardingStepsCard({
  language,
  compact = false,
}: PairOnboardingStepsCardProps) {
  const { theme } = useMobileTheme();

  function resolveBadgePalette(tint: StepItem['tint']) {
    if (tint === 'info') {
      return { bg: theme.colors.infoBg, fg: theme.colors.info };
    }
    if (tint === 'accent') {
      return { bg: theme.colors.accentWash, fg: theme.colors.accent };
    }
    return { bg: theme.colors.successBg, fg: theme.colors.success };
  }

  return (
    <View
      testID="pair.stepsCard"
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.scheme === 'dark' ? theme.glass.subtleRim : theme.colors.border,
          shadowColor: MOBILE_OVERLAY_COLORS.shadow,
          shadowOpacity: theme.scheme === 'dark' ? 0.22 : 0.045,
          paddingVertical: compact ? 4 : 6,
        },
      ]}
    >
      {ONBOARDING_STEPS.map((step, index) => {
        const palette = resolveBadgePalette(step.tint);
        return (
          <View key={step.num}>
            {index > 0 ? (
              <View
                style={[
                  styles.divider,
                  {
                    backgroundColor: theme.colors.border,
                    marginLeft: compact ? 60 : 66,
                  },
                ]}
              />
            ) : null}
            <View
              style={[
                styles.row,
                {
                  paddingHorizontal: compact ? 14 : 16,
                  paddingVertical: compact ? 11 : 14,
                  gap: compact ? 12 : 14,
                },
              ]}
            >
              <View
                style={[
                  styles.iconWell,
                  {
                    width: compact ? 34 : 38,
                    height: compact ? 34 : 38,
                    borderRadius: compact ? 10 : 12,
                    backgroundColor: palette.bg,
                  },
                ]}
              >
                <Reicon name={step.icon} color={palette.fg} size={17} boxSize={20} />
              </View>
              <View style={styles.textCol}>
                <Text
                  style={{
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontSemiBold,
                    fontSize: compact ? 13.5 : 14.5,
                    lineHeight: compact ? 18 : 20,
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {`${step.num}. ${tMobile(language, step.titleKey)}`}
                </Text>
                <Text
                  style={{
                    color: theme.colors.muted,
                    fontFamily: theme.typography.fontRegular,
                    fontSize: compact ? 12 : 12.5,
                    lineHeight: compact ? 17 : 18,
                    marginTop: 2,
                  }}
                >
                  {tMobile(language, step.descKey)}
                </Text>
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 24,
    elevation: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconWell: {
    alignItems: 'center',
    justifyContent: 'center',
    borderCurve: 'continuous',
    flexShrink: 0,
  },
  textCol: {
    flex: 1,
    minWidth: 0,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginRight: 16,
  },
});
