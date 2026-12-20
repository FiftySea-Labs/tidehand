import { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeModal } from '../../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import { computeSimpleLineDiff } from './mobileDraftStore';

export function MobileConflictSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  relPath: string;
  diskContent: string;
  localContent: string;
  busy?: boolean;
  onReloadDisk: () => void;
  onSaveCopy: () => void;
  onOverwriteDisk: () => void;
  onClose: () => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const hunks = useMemo(
    () => (props.visible ? computeSimpleLineDiff(props.diskContent, props.localContent) : []),
    [props.visible, props.diskContent, props.localContent],
  );

  return (
    <SafeModal visible={props.visible} onRequestClose={props.onClose} animationType="slide" transparent>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <View style={[styles.sheet, { backgroundColor: c.surfaceL3, borderColor: c.border }]}>
          <View style={[styles.grabber, { backgroundColor: c.fieldBorder }]} />
          <Text style={[styles.title, { color: c.text }]}>{t('mobile.projects.conflictTitle')}</Text>
          <Text style={[styles.desc, { color: c.muted }]}>
            {t('mobile.projects.conflictDesc', { path: props.relPath })}
          </Text>

          <ScrollView style={[styles.diffBox, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
            {hunks.map((hunk, idx) => {
              const bg = hunk.kind === 'added' ? c.successBg : hunk.kind === 'removed' ? c.dangerBg : 'transparent';
              const fg = hunk.kind === 'added' ? c.successFg : hunk.kind === 'removed' ? c.dangerFg : c.textSecondary;
              const prefix = hunk.kind === 'added' ? '+ ' : hunk.kind === 'removed' ? '- ' : '  ';
              return (
                <Text key={idx} style={[styles.diffLine, { backgroundColor: bg, color: fg }]}>
                  {`${prefix}${hunk.line}`}
                </Text>
              );
            })}
          </ScrollView>

          <View style={styles.actions}>
            <Pressable
              disabled={props.busy}
              onPress={props.onReloadDisk}
              style={[styles.btn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.btnText, { color: c.text }]}>{t('mobile.projects.conflictReload')}</Text>
            </Pressable>
            <Pressable
              disabled={props.busy}
              onPress={props.onSaveCopy}
              style={[styles.btn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.btnText, { color: c.text }]}>{t('mobile.projects.conflictSaveCopy')}</Text>
            </Pressable>
            <Pressable
              disabled={props.busy}
              onPress={props.onOverwriteDisk}
              style={[styles.btn, { borderColor: 'transparent', backgroundColor: c.ctaNeutral }]}
            >
              <Text style={[styles.btnText, { color: c.onCtaNeutral }]}>{t('mobile.projects.conflictOverwrite')}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 28,
    maxHeight: '82%',
    gap: 10,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 4,
  },
  title: {
    fontSize: 16,
    fontWeight: '700',
  },
  desc: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  diffBox: {
    borderWidth: 1,
    borderRadius: 12,
    maxHeight: 280,
    padding: 8,
  },
  diffLine: {
    fontFamily: 'Courier',
    fontSize: 11.5,
    lineHeight: 17,
    paddingHorizontal: 4,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  btn: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  btnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
