import { Pressable, Text } from 'react-native';
import type { MobileTheme } from '../../theme/tokens';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
export function ViewerGhostBtn(p: {
  theme: MobileTheme;
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  const c = p.theme.colors;
  return (
    <Pressable
      disabled={p.disabled}
      onPress={p.onPress}
      style={[styles.ghostBtn, { borderColor: c.border, opacity: p.disabled ? 0.5 : 1 }]}
    >
      <Text style={[styles.ghostBtnText, { color: p.primary ? c.text : c.textSecondary }]}>{p.label}</Text>
    </Pressable>
  );
}

export function ViewerNeutralCta(p: { theme: MobileTheme; label: string; onPress: () => void; disabled?: boolean }) {
  const c = p.theme.colors;
  return (
    <Pressable
      disabled={p.disabled}
      onPress={p.onPress}
      style={[styles.neutralCta, { backgroundColor: c.ctaNeutral, opacity: p.disabled ? 0.5 : 1 }]}
    >
      <Text style={[styles.neutralCtaText, { color: c.onCtaNeutral }]}>{p.label}</Text>
    </Pressable>
  );
}
