import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import { resolveProjectEntryIcon } from '../tree/projectPinnedDirsStore';
import type { MobileProjectDocTab } from './useMobileProjectTabs';

export function MobileProjectTabsBar(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  tabs: readonly MobileProjectDocTab[];
  closedTabs?: readonly string[];
  activeRelPath: string;
  secondaryRelPath?: string | null;
  canDualDocSplit?: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  backTargetName?: string;
  forwardTargetName?: string;
  onGoBack: () => void;
  onGoForward: () => void;
  onSelectTab: (relPath: string) => void;
  onCloseTab: (relPath: string) => void;
  onOpenSecondary?: (relPath: string) => void;
  onCloseSecondary?: () => void;
  onCloseOtherTabs?: (keepRelPath: string) => void;
  onCloseTabsToRight?: (anchorRelPath: string) => void;
  onCloseAllTabs?: () => void;
  onReopenClosedTab?: () => void;
}) {
  const { theme, language, tabs, activeRelPath } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const [menuTab, setMenuTab] = useState<MobileProjectDocTab | null>(null);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [dualPickerOpen, setDualPickerOpen] = useState(false);

  const closedList = props.closedTabs ?? [];
  const otherTabs = tabs.filter((tb) => tb.relPath !== activeRelPath);
  const menuTabIdx = menuTab ? tabs.findIndex((tb) => tb.relPath === menuTab.relPath) : -1;
  const hasTabsToRight = menuTabIdx >= 0 && menuTabIdx < tabs.length - 1;

  return (
    <>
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
            const isSecondary = Boolean(props.secondaryRelPath && tab.relPath === props.secondaryRelPath);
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
                onLongPress={() => setMenuTab(tab)}
                style={[
                  styles.tabPill,
                  active
                    ? { backgroundColor: c.background, borderColor: c.border }
                    : isSecondary
                      ? { backgroundColor: c.quiet, borderColor: c.fieldBorder }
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

        <View style={styles.rightCluster}>
          {tabs.length > 1 || closedList.length > 0 ? (
            <Pressable
              onPress={() => setOverviewOpen(true)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.tabsOverview')}
              testID="projectTabs.overviewBtn"
              style={styles.navBtn}
            >
              <Reicon name="chevronDown" color={c.textSecondary} size={13} boxSize={17} />
            </Pressable>
          ) : null}

          {props.canDualDocSplit && (otherTabs.length > 0 || props.secondaryRelPath) ? (
            <Pressable
              onPress={() => {
                if (props.secondaryRelPath) {
                  props.onCloseSecondary?.();
                } else if (otherTabs.length === 1) {
                  props.onOpenSecondary?.(otherTabs[0]!.relPath);
                } else {
                  setDualPickerOpen(true);
                }
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t(
                props.secondaryRelPath ? 'mobile.projects.dualDocClose' : 'mobile.projects.dualDocSplit',
              )}
              testID="projectTabs.dualDocBtn"
              style={[styles.navBtn, props.secondaryRelPath ? { backgroundColor: c.selected } : null]}
            >
              <Reicon
                name="sidebar"
                color={props.secondaryRelPath ? c.accent : c.textSecondary}
                size={14}
                boxSize={18}
              />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Long-Press Tab Context Menu */}
      <SafeModal visible={menuTab !== null} transparent animationType="fade" onRequestClose={() => setMenuTab(null)}>
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setMenuTab(null)} />
          <View style={[styles.modalCard, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
            <Text style={[styles.modalTitle, { color: c.text }]} numberOfLines={1}>
              {menuTab?.name}
            </Text>

            {props.canDualDocSplit && menuTab && menuTab.relPath !== activeRelPath && props.onOpenSecondary ? (
              <Pressable
                onPress={() => {
                  const rel = menuTab.relPath;
                  setMenuTab(null);
                  props.onOpenSecondary?.(rel);
                }}
                style={styles.sheetRow}
              >
                <Reicon name="sidebar" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.sheetText, { color: c.text }]}>{t('mobile.projects.dualDocSplit')}</Text>
              </Pressable>
            ) : null}

            <Pressable
              onPress={() => {
                if (!menuTab) return;
                const rel = menuTab.relPath;
                setMenuTab(null);
                props.onCloseTab(rel);
              }}
              style={styles.sheetRow}
            >
              <Reicon name="x" color={c.textSecondary} size={15} boxSize={18} />
              <Text style={[styles.sheetText, { color: c.text }]}>{t('mobile.projects.close')}</Text>
            </Pressable>

            {tabs.length > 1 && props.onCloseOtherTabs ? (
              <Pressable
                onPress={() => {
                  if (!menuTab) return;
                  const rel = menuTab.relPath;
                  setMenuTab(null);
                  props.onCloseOtherTabs?.(rel);
                }}
                style={styles.sheetRow}
              >
                <Reicon name="layers" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.sheetText, { color: c.text }]}>{t('mobile.projects.tabCloseOthers')}</Text>
              </Pressable>
            ) : null}

            {hasTabsToRight && props.onCloseTabsToRight ? (
              <Pressable
                onPress={() => {
                  if (!menuTab) return;
                  const rel = menuTab.relPath;
                  setMenuTab(null);
                  props.onCloseTabsToRight?.(rel);
                }}
                style={styles.sheetRow}
              >
                <Reicon name="chevronRight" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.sheetText, { color: c.text }]}>{t('mobile.projects.tabCloseRight')}</Text>
              </Pressable>
            ) : null}

            {props.onCloseAllTabs ? (
              <Pressable
                onPress={() => {
                  setMenuTab(null);
                  props.onCloseAllTabs?.();
                }}
                style={styles.sheetRow}
              >
                <Reicon name="closeCircle" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.sheetText, { color: c.text }]}>{t('mobile.projects.tabCloseAll')}</Text>
              </Pressable>
            ) : null}

            {closedList.length > 0 && props.onReopenClosedTab ? (
              <Pressable
                onPress={() => {
                  setMenuTab(null);
                  props.onReopenClosedTab?.();
                }}
                style={styles.sheetRow}
              >
                <Reicon name="restore" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.sheetText, { color: c.text }]}>{t('mobile.projects.tabReopenClosed')}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </SafeModal>

      {/* Open & Recently Closed Tabs Overview */}
      <SafeModal visible={overviewOpen} transparent animationType="fade" onRequestClose={() => setOverviewOpen(false)}>
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setOverviewOpen(false)} />
          <View style={[styles.modalCard, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
            <Text style={[styles.modalTitle, { color: c.text }]}>{t('mobile.projects.tabsOverview')}</Text>
            <ScrollView style={{ maxHeight: 340 }}>
              {tabs.map((tb) => {
                const active = tb.relPath === activeRelPath;
                return (
                  <Pressable
                    key={`open:${tb.relPath}`}
                    onPress={() => {
                      setOverviewOpen(false);
                      props.onSelectTab(tb.relPath);
                    }}
                    style={[styles.sheetRow, active ? { backgroundColor: c.selected } : null]}
                  >
                    <Reicon
                      name={resolveProjectEntryIcon({ kind: 'file', ext: tb.ext })}
                      color={c.textSecondary}
                      size={14}
                      boxSize={17}
                    />
                    <Text
                      style={[styles.sheetText, { color: c.text, fontWeight: active ? '600' : '400' }]}
                      numberOfLines={1}
                    >
                      {tb.relPath}
                    </Text>
                    {active ? <Reicon name="check" color={c.accent} size={13} boxSize={16} /> : null}
                  </Pressable>
                );
              })}

              {closedList.length > 0 ? (
                <>
                  <Text style={[styles.subHeading, { color: c.muted }]}>
                    {t('mobile.projects.recentClosedSection')}
                  </Text>
                  {closedList.map((relPath) => (
                    <Pressable
                      key={`closed:${relPath}`}
                      onPress={() => {
                        setOverviewOpen(false);
                        props.onSelectTab(relPath);
                      }}
                      style={styles.sheetRow}
                    >
                      <Reicon name="restore" color={c.muted} size={14} boxSize={17} />
                      <Text style={[styles.sheetText, { color: c.textSecondary }]} numberOfLines={1}>
                        {relPath}
                      </Text>
                    </Pressable>
                  ))}
                </>
              ) : null}
            </ScrollView>
          </View>
        </View>
      </SafeModal>

      {/* Dual-Document Target Picker */}
      <SafeModal
        visible={dualPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setDualPickerOpen(false)}
      >
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setDualPickerOpen(false)} />
          <View style={[styles.modalCard, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
            <Text style={[styles.modalTitle, { color: c.text }]}>{t('mobile.projects.dualDocPickTitle')}</Text>
            <ScrollView style={{ maxHeight: 300 }}>
              {otherTabs.map((tb) => (
                <Pressable
                  key={`dual:${tb.relPath}`}
                  onPress={() => {
                    setDualPickerOpen(false);
                    props.onOpenSecondary?.(tb.relPath);
                  }}
                  style={styles.sheetRow}
                >
                  <Reicon
                    name={resolveProjectEntryIcon({ kind: 'file', ext: tb.ext })}
                    color={c.textSecondary}
                    size={14}
                    boxSize={17}
                  />
                  <Text style={[styles.sheetText, { color: c.text }]} numberOfLines={1}>
                    {tb.relPath}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </View>
      </SafeModal>
    </>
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
  rightCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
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
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 6,
  },
  modalTitle: {
    fontSize: 14,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingBottom: 4,
  },
  subHeading: {
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 3,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
  },
  sheetText: {
    flex: 1,
    fontSize: 13.5,
  },
});
