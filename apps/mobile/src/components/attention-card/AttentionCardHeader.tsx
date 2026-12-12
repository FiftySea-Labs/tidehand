import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon, type ReiconName } from '../Reicon';
import { attentionCardStyles as styles } from './styles';

export interface AttentionCardHeaderProps {
  iconName: ReiconName;
  iconColor: string;
  headerTitle: string;
  actorSubtitle?: string;
  highRisk: boolean;
  showMediumRisk: boolean;
  highRiskLabel: string;
  mediumRiskLabel: string;
  expiryText?: string;
  canClose: boolean;
  language: MobileLanguage;
  onClose: () => void;
}

export const AttentionCardHeader = React.memo(function AttentionCardHeader(props: AttentionCardHeaderProps) {
  const { theme } = useMobileTheme();
  return (
    <View style={[styles.headerRow, { borderBottomColor: theme.colors.border }]}>
      <View style={styles.headerLeft}>
        <View style={[styles.headerIconTile, { backgroundColor: theme.colors.quiet }]}>
          <Reicon name={props.iconName} color={props.iconColor} size={15} boxSize={18} />
        </View>
        <View style={styles.headerHeading}>
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.typography.base + 0.5,
              fontWeight: '600',
              lineHeight: 20,
            }}
            numberOfLines={2}
          >
            {props.headerTitle}
          </Text>
          {props.actorSubtitle ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 15 }} numberOfLines={1}>
              {props.actorSubtitle}
            </Text>
          ) : null}
        </View>
      </View>
      <View style={styles.headerRight}>
        {props.highRisk ? (
          <View style={styles.metaDotItem}>
            <View style={[styles.statusDot, { backgroundColor: theme.colors.danger }]} />
            <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '500' }}>
              {props.highRiskLabel}
            </Text>
          </View>
        ) : props.showMediumRisk ? (
          <View style={styles.metaDotItem}>
            <View style={[styles.statusDot, { backgroundColor: theme.colors.warning }]} />
            <Text style={{ color: theme.colors.warningFg, fontSize: 11.5, fontWeight: '500' }}>
              {props.mediumRiskLabel}
            </Text>
          </View>
        ) : null}
        {props.expiryText ? (
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
            {props.expiryText}
          </Text>
        ) : null}
        {props.canClose ? (
          <Pressable
            onPress={props.onClose}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'common.action.close')}
          >
            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={20} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});
