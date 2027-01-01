import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { resolveProjectEntryIcon } from '../tree/projectPinnedDirsStore';
import type { MobileProjectDocTab } from './useMobileProjectTabs';

export function MobileProjectTabsBar(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  tabs: readonly MobileProjectDocTab[];
  activeRelPath: string;
  canGoBack: boolean;
  canGoForward: boolean;
  backTargetName?: string;
  forwardTargetName?: string;
  onGoBack: () => void;
  onGoForward: () => void;
  onSelectTab: (relPath: string) => void;
  onCloseTab: (relPath: string) => void;
}) {
  const { theme, language, tabs, activeRelPath } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  return (
    <View style={[styles.bar, { backgroundColor: c.surfaceL2, borderBottomColor: c.border }]}>
      <View style={styles.historyGroup}>
        <Pressable
          disabled={!props.canGoBack}
          hitSlop={6}
          onPress={props.onGoBack}
          accessibilityRole="button"
          accessibilityLabel={
            props.backTargetName
              ? t('mobile.projects.historyBackTo', { name: props.backTargetName })
              : t('mobile.projects.historyBack')
          }
          testID="projectTabs.historyBack"
          style={[styles.navBtn, { opacity: props.canGoBack ? 1 : 0.35 }]}
        >
          <Reicon name="chevronLeft" color={c.text} size={14} boxSize={18} />
        </Pressable>
        <Pressable
          disabled={!props.canGoForward}
          hitSlop={6}
          onPress={props.onGoForward}
          accessibilityRole="button"
          accessibilityLabel={
            props.forwardTargetName
              ? t('mobile.projects.historyForwardTo', { name: props.forwardTargetName })
              : t('mobile.projects.historyForward')
          }
          testID="projectTabs.historyForward"
          style={[styles.navBtn, { opacity: props.canGoForward ? 1 : 0.35 }]}
        >
          <Reicon name="chevronRight" color={c.text} size={14} boxSize={18} />
        </Pressable>
      </View>

      <View style={[styles.divider, { backgroundColor: c.border }]} />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.tabsScroll}
      >
        {tabs.map((tab) => {
          const active = tab.relPath === activeRelPath;
          const stem = tab.name.replace(/\.(md|markdown)$/i, '') || tab.name;
          return (
            <Pressable
              key={tab.relPath}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              testID={`projectTabs.tab.${tab.relPath}`}
              onPress={() => {
                if (!active) props.onSelectTab(tab.relPath);
              }}
              style={[
                styles.tabPill,
                active
                  ? { backgroundColor: c.background, borderColor: c.border }
                  : { backgroundColor: 'transparent', borderColor: 'transparent' },
              ]}
            >
              <Reicon
                name={resolveProjectEntryIcon({ kind: 'file', ext: tab.ext })}
                color={active ? c.text : c.muted}
                size={13}
                boxSize={15}
              />
              <Text
                style={[
                  styles.tabTitle,
                  { color: active ? c.text : c.textSecondary, fontWeight: active ? '600' : '500' },
                ]}
                numberOfLines={1}
              >
                {stem}
              </Text>
              {active ? (
                <Pressable
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t('mobile.projects.close')}
                  testID={`projectTabs.close.${tab.relPath}`}
                  onPress={(e) => {
                    e.stopPropagation?.();
                    props.onCloseTab(tab.relPath);
                  }}
                  style={styles.closeSlot}
                >
                  {tab.dirty ? (
                    <View style={[styles.dirtyDot, { backgroundColor: c.accent }]} />
                  ) : (
                    <Reicon name="x" color={c.muted} size={12} boxSize={14} />
                  )}
                </Pressable>
              ) : tab.dirty ? (
                <View style={styles.closeSlot}>
                  <View style={[styles.dirtyDot, { backgroundColor: c.accent }]} />
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  historyGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  navBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    width: StyleSheet.hairlineWidth,
    height: 15,
  },
  tabsScroll: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 8,
  },
  tabPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 28,
    paddingHorizontal: 9,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 196,
  },
  tabTitle: {
    fontSize: 12,
    flexShrink: 1,
  },
  closeSlot: {
    width: 16,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 1,
  },
  dirtyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});
