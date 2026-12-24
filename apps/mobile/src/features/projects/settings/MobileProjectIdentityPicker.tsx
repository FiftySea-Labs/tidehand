import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { SettingsSection } from '../../settings/components/SettingsPrimitives';
import { MOBILE_PROJECT_ICONS, MOBILE_PROJECT_TONES } from '../projectGovernanceClient';
import { MobileProjectIdentityBadge, resolveMobileProjectIcon } from '../MobileProjectPrimitives';

export function MobileProjectIdentityPicker(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  templateId?: string;
  name: string;
  icon: string;
  color: string;
  disabled?: boolean;
  onSelectColor: (tone: string) => void;
  onSelectIcon: (icon: string) => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;

  return (
    <View style={styles.root}>
      <View style={styles.previewWrap}>
        <MobileProjectIdentityBadge
          theme={theme}
          projectId={props.projectId}
          icon={props.icon}
          color={props.color}
          templateId={props.templateId}
          size="lg"
        />
        <Text style={[styles.previewName, { color: c.text }]} numberOfLines={1}>
          {props.name}
        </Text>
      </View>

      <SettingsSection title={tMobile(language, 'mobile.projects.identityColor')}>
        <View style={styles.grid}>
          {MOBILE_PROJECT_TONES.map((tone) => {
            const pal = theme.avatarTones[tone] ?? theme.avatarTones.coral;
            const selected = props.color === tone;
            return (
              <Pressable
                key={tone}
                disabled={props.disabled}
                onPress={() => props.onSelectColor(tone)}
                style={[
                  styles.toneDot,
                  {
                    backgroundColor: pal.bg,
                    borderColor: selected ? c.text : c.border,
                    borderWidth: selected ? 2 : 1,
                  },
                ]}
              />
            );
          })}
        </View>
      </SettingsSection>

      <SettingsSection title={tMobile(language, 'mobile.projects.identityIcon')}>
        <View style={styles.grid}>
          {MOBILE_PROJECT_ICONS.map((ic) => {
            const selected = props.icon === ic;
            return (
              <Pressable
                key={ic}
                disabled={props.disabled}
                onPress={() => props.onSelectIcon(ic)}
                style={[
                  styles.iconTile,
                  {
                    backgroundColor: selected ? c.selected : c.surfaceL2,
                    borderColor: selected ? c.text : c.border,
                  },
                ]}
              >
                <Reicon name={resolveMobileProjectIcon(ic)} color={c.text} size={16} boxSize={20} />
              </Pressable>
            );
          })}
        </View>
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 16 },
  previewWrap: { alignItems: 'center', gap: 10, paddingVertical: 8 },
  previewName: { fontSize: 16, fontWeight: '600' },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    padding: 14,
  },
  toneDot: { width: 32, height: 32, borderRadius: 16 },
  iconTile: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
