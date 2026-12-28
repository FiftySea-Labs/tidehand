import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';
import { Reicon } from './Reicon';

export interface MobileAmbiguousFileCandidate {
  displayPath: string;
  relativePath: string;
}

export interface MobileAmbiguousFileState {
  botId?: string;
  queryName: string;
  candidates: readonly MobileAmbiguousFileCandidate[];
  lineStart?: number;
  lineEnd?: number;
}

/**
 * Calm bottom sheet listing disambiguated relative file paths when a bare filename
 * matches more than one file in a workspace or project.
 */
export function MobileAmbiguousFileSheet(props: {
  state: MobileAmbiguousFileState | null;
  language: MobileLanguage;
  onSelect: (candidate: MobileAmbiguousFileCandidate, state: MobileAmbiguousFileState) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const c = theme.colors;
  const state = props.state;

  return (
    <AdaptiveSheetModal visible={Boolean(state)} onClose={props.onClose} showIosGrabber maxWidth={520}>
      <View style={[styles.header, { borderBottomColor: c.border }]}>
        <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
          {tMobile(props.language, 'mobile.workspace.chooseFileToPreview')}
        </Text>
        <Pressable
          onPress={props.onClose}
          hitSlop={10}
          style={styles.closeBtn}
          accessibilityRole="button"
          accessibilityLabel={tMobile(props.language, 'common.action.close')}
          testID="ambiguousFileSheet.close"
        >
          <Reicon name="x" color={c.text} size={18} />
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.list}>
        {(state?.candidates ?? []).map((cand) => (
          <Pressable
            key={cand.relativePath}
            onPress={() => {
              if (!state) return;
              props.onSelect(cand, state);
            }}
            style={[styles.row, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            <Reicon name="fileText" color={c.muted} size={16} boxSize={20} />
            <Text style={[styles.pathText, { color: c.text, fontFamily: theme.typography.fontMono }]} numberOfLines={2}>
              {cand.displayPath}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </AdaptiveSheetModal>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 15.5, fontWeight: '600', flex: 1 },
  closeBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  list: { padding: 14, gap: 8, paddingBottom: 32 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pathText: { flex: 1, fontSize: 13, lineHeight: 18 },
});
