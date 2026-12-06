import { Pressable, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { flowDetailStyles as styles } from './flowDetailStyles';

export interface FlowRetroToastState {
  message: string;
  undoToken?: string;
  canRerun?: boolean;
}

interface FlowRetroToastProps {
  toast: FlowRetroToastState;
  language: MobileLanguage;
  bottomInset: number;
  onRerun: () => void;
  onUndo: (token: string) => void;
}

export function FlowRetroToast({ toast, language, bottomInset, onRerun, onUndo }: FlowRetroToastProps) {
  const { theme } = useMobileTheme();

  return (
    <View
      style={[
        styles.retroToastBar,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          bottom: Math.max(bottomInset, 16) + 12,
        },
      ]}
    >
      <Text style={{ color: theme.colors.text, fontSize: 13, flex: 1 }}>{toast.message}</Text>
      {toast.canRerun ? (
        <Pressable
          onPress={onRerun}
          style={[styles.retroToastBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
            {tMobile(language, 'inbox.flowOpt.runNow')}
          </Text>
        </Pressable>
      ) : null}
      {toast.undoToken ? (
        <Pressable
          onPress={() => onUndo(toast.undoToken!)}
          style={[styles.retroToastBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
            {tMobile(language, 'inbox.action.undo')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
