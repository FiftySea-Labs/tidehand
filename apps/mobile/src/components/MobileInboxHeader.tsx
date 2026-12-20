import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileInboxTab } from '../features/inbox/inboxListHelpers';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

/**
 * Top header and Pending/Handled + Host Scope segmented controls for standalone
 * Mobile Inbox (`/inbox`). Displays a back button on compact Phone viewports and
 * omits it when the Tablet Navigation Rail is active.
 */
export const MobileInboxHeader = React.memo(function MobileInboxHeader(props: {
  language: MobileLanguage;
  showBackButton: boolean;
  tab: MobileInboxTab;
  scope: 'active' | 'all';
  multiHost: boolean;
  pendingTabCount: number;
  showSelectToggle: boolean;
  selectMode: boolean;
  onBack: () => void;
  onToggleSelectMode: () => void;
  onChangeTab: (tab: MobileInboxTab) => void;
  onChangeScope: (scope: 'active' | 'all') => void;
}) {
  const { theme } = useMobileTheme();
  const tInbox = (key: string) => (tMobile as (lang: MobileLanguage, k: string) => string)(props.language, key);

  return (
    <View style={styles.root}>
      <View style={styles.topRow}>
        <View style={styles.titleLeading}>
          {props.showBackButton ? (
            <Pressable
              onPress={props.onBack}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(props.language, 'common.action.back')}
              testID="inbox.headerBackButton"
              style={({ pressed }) => [
                styles.backBtn,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name="back" color={theme.colors.text} size={16} boxSize={20} />
            </Pressable>
          ) : null}
          <Text style={[styles.title, { color: theme.colors.text }]}>
            {translateMobile(props.language, 'tabInbox')}
          </Text>
        </View>
        <View style={styles.rightRow}>
          {props.showSelectToggle ? (
            <Pressable
              onPress={props.onToggleSelectMode}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={[styles.chipText, { color: theme.colors.text }]}>
                {tInbox(props.selectMode ? 'inbox.action.doneSelecting' : 'inbox.action.selectMode')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={[styles.scopeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
        {(
          [
            [
              'pending',
              props.pendingTabCount > 0
                ? `${tInbox('inbox.tab.pending')} ${props.pendingTabCount}`
                : tInbox('inbox.tab.pending'),
            ],
            ['handled', tInbox('inbox.tab.handled')],
          ] as const
        ).map(([key, label]) => {
          const selected = props.tab === key;
          return (
            <Pressable
              key={key}
              onPress={() => props.onChangeTab(key)}
              style={[
                styles.scopeBtn,
                { backgroundColor: selected ? theme.colors.surface : 'transparent', borderRadius: theme.radius.pill },
              ]}
            >
              <Text
                style={{
                  color: selected ? theme.colors.text : theme.colors.muted,
                  fontSize: 13,
                  fontWeight: selected ? '600' : '500',
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {props.multiHost ? (
        <View style={[styles.scopeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
          {(['active', 'all'] as const).map((key) => {
            const selected = props.scope === key;
            return (
              <Pressable
                key={key}
                onPress={() => props.onChangeScope(key)}
                style={[
                  styles.scopeBtn,
                  {
                    backgroundColor: selected ? theme.colors.surface : 'transparent',
                    borderRadius: theme.radius.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    color: selected ? theme.colors.text : theme.colors.muted,
                    fontSize: 12.5,
                    fontWeight: selected ? '600' : '500',
                  }}
                >
                  {tInbox(key === 'active' ? 'inbox.hostScope.active' : 'inbox.hostScope.all')}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { gap: 12, marginBottom: 14 },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  titleLeading: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { fontSize: 30, fontWeight: '700', letterSpacing: -0.6 },
  rightRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  backBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scopeBar: { flexDirection: 'row', padding: 3, gap: 4 },
  scopeBtn: { flex: 1, minHeight: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  chipBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipText: { fontSize: 12.5, fontWeight: '600' },
});
