import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectDirResponse, MobileProjectFileEntry } from './projectClient';

export interface MobileProjectDirectoryPickerContentProps {
  theme: MobileTheme;
  language: MobileLanguage;
  title: string;
  initialDir?: string;
  selectedDirs?: readonly string[];
  multiSelect?: boolean;
  allowRoot?: boolean;
  onListDir: (relDir: string) => Promise<MobileProjectDirResponse>;
  onSelectSingle?: (relDir: string) => void;
  onToggleMulti?: (relDir: string) => void;
  onDone: () => void;
}

/**
 * In-sheet embeddable project folder browser. Embed directly inside an open
 * `SafeModal` (Settings, Sharing, Move) to avoid stacking a second native `<Modal>` on iOS.
 */
export function MobileProjectDirectoryPickerContent(props: MobileProjectDirectoryPickerContentProps) {
  const { theme, language, onListDir } = props;
  const c = theme.colors;
  const [relDir, setRelDir] = useState(props.initialDir ?? '');
  const [dirs, setDirs] = useState<MobileProjectFileEntry[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setRelDir(props.initialDir ?? '');
  }, [props.initialDir]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void onListDir(relDir)
      .then((res) => {
        if (!cancelled) {
          setDirs((res.entries ?? []).filter((e) => e.kind === 'dir'));
        }
      })
      .catch(() => {
        if (!cancelled) setDirs([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [onListDir, relDir]);

  const parentDir = relDir.includes('/') ? relDir.slice(0, relDir.lastIndexOf('/')) : '';
  const selectedSet = new Set((props.selectedDirs ?? []).map((s) => s.toLowerCase()));

  return (
    <View style={styles.inlineWrap}>
      <View style={[styles.head, { borderBottomColor: c.border }]}>
        <Pressable onPress={props.onDone} hitSlop={8} style={styles.backBtn}>
          <Reicon name="back" color={c.text} size={15} boxSize={18} />
        </Pressable>
        <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
          {props.title}
        </Text>
        <Pressable onPress={props.onDone} hitSlop={8}>
          <Text style={[styles.doneText, { color: c.accent }]}>{tMobile(language, 'mobile.projects.close')}</Text>
        </Pressable>
      </View>

      <View style={styles.pathBar}>
        {relDir ? (
          <Pressable
            onPress={() => setRelDir(parentDir)}
            style={[styles.pathBtn, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            <Reicon name="back" color={c.text} size={14} boxSize={16} />
            <Text style={[styles.pathText, { color: c.text }]} numberOfLines={1}>
              /{relDir}
            </Text>
          </Pressable>
        ) : (
          <Text style={[styles.pathLabel, { color: c.muted }]}>
            {tMobile(language, 'mobile.projects.backToRoot')} (/)
          </Text>
        )}
        {!props.multiSelect && (props.allowRoot !== false || relDir !== '') ? (
          <Pressable
            onPress={() => {
              props.onSelectSingle?.(relDir);
              props.onDone();
            }}
            style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral }]}
            testID="projectDirPicker.selectCurrent"
          >
            <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
              {tMobile(language, 'mobile.projects.selectThisFolder')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {loading ? (
        <View style={styles.loadingWrap}>
          <ActivityIndicator color={c.accent} />
        </View>
      ) : dirs.length === 0 ? (
        <Text style={[styles.empty, { color: c.muted }]}>{tMobile(language, 'mobile.projects.noSubfolders')}</Text>
      ) : (
        <ScrollView style={styles.list} contentContainerStyle={styles.listPad}>
          {dirs.map((dir) => {
            const isSelected = selectedSet.has(dir.relPath.toLowerCase());
            return (
              <View
                key={dir.relPath}
                style={[
                  styles.row,
                  {
                    backgroundColor: isSelected ? c.selected : c.surfaceL2,
                    borderColor: c.border,
                  },
                ]}
              >
                <Pressable onPress={() => setRelDir(dir.relPath)} style={styles.rowMain}>
                  <Reicon name="folder" color={c.textSecondary} size={15} boxSize={20} />
                  <Text style={[styles.rowText, { color: c.text }]} numberOfLines={1}>
                    {dir.name}
                  </Text>
                  <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                </Pressable>
                {props.multiSelect && props.onToggleMulti ? (
                  <Pressable
                    onPress={() => props.onToggleMulti?.(dir.relPath)}
                    style={[
                      styles.toggleBtn,
                      {
                        backgroundColor: isSelected ? c.ctaNeutral : 'transparent',
                        borderColor: c.border,
                      },
                    ]}
                  >
                    <Text style={[styles.toggleText, { color: isSelected ? c.onCtaNeutral : c.textSecondary }]}>
                      {tMobile(language, isSelected ? 'mobile.projects.selected' : 'mobile.projects.select')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

export function MobileProjectDirectoryPickerSheet(
  props: Omit<MobileProjectDirectoryPickerContentProps, 'onDone'> & {
    visible: boolean;
    onClose: () => void;
  },
) {
  const c = props.theme.colors;
  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View style={[styles.card, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <MobileProjectDirectoryPickerContent {...props} onDone={props.onClose} />
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  card: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: '78%',
    padding: 16,
  },
  inlineWrap: { gap: 10 },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  backBtn: { paddingRight: 4 },
  title: { fontSize: 15, fontWeight: '600', flex: 1 },
  doneText: { fontSize: 13, fontWeight: '600' },
  pathBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  pathBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pathText: { fontSize: 13, fontWeight: '500', flex: 1 },
  pathLabel: { fontSize: 12, fontWeight: '500' },
  ctaBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999 },
  ctaText: { fontSize: 12, fontWeight: '600' },
  loadingWrap: { padding: 28, alignItems: 'center' },
  empty: { paddingVertical: 24, textAlign: 'center', fontSize: 13 },
  list: { maxHeight: 340 },
  listPad: { gap: 8, paddingBottom: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowText: { flex: 1, fontSize: 14, fontWeight: '500' },
  toggleBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  toggleText: { fontSize: 11, fontWeight: '600' },
});
