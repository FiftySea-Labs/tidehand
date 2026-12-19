import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { hostSupportsProjects, type MobileProjectSummary } from '../../src/features/projects/projectClient';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function ProjectsListScreen() {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { listProjects } = useRemoteActions();
  const { language, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({ language: s.language, hostCapabilities: s.hostCapabilities })),
  );

  const supported = hostSupportsProjects(hostCapabilities);
  const [items, setItems] = useState<MobileProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    async (isRefresh = false) => {
      if (!supported) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const list = await listProjects();
        setItems(list);
      } catch {
        // Keep existing list on transient disconnect.
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [listProjects, supported],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top', 'bottom']}>
      <View
        style={[
          styles.header,
          {
            borderBottomColor: theme.colors.border,
            paddingHorizontal: adaptive.horizontalPadding,
          },
        ]}
      >
        <Pressable
          onPress={() => router.back()}
          hitSlop={8}
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="back" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>
        <Text style={[styles.title, { color: theme.colors.text }]}>{tMobile(language, 'mobile.projects.title')}</Text>
        <View style={styles.headerSpacer} />
      </View>

      {!supported ? (
        <View style={styles.emptyWrap}>
          <Reicon name="folder" color={theme.colors.muted} size={28} boxSize={36} />
          <Text style={[styles.emptyBody, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.unsupportedHost')}
          </Text>
        </View>
      ) : loading ? (
        <View style={styles.emptyWrap}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          contentContainerStyle={[
            styles.listContent,
            {
              maxWidth: adaptive.maxContentWidth,
              alignSelf: 'center',
              width: '100%',
              paddingHorizontal: adaptive.horizontalPadding,
            },
          ]}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={theme.colors.accent} />
          }
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              <Reicon name="folder" color={theme.colors.muted} size={28} boxSize={36} />
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.emptyTitle')}
              </Text>
              <Text style={[styles.emptyBody, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.emptyBody')}
              </Text>
            </View>
          }
          renderItem={({ item }) => (
            <Pressable
              onPress={() => router.push(`/projects/${item.id}` as Href)}
              style={({ pressed }) => [
                styles.row,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.surfaceL2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={[styles.badge, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
                <Reicon name="folder" color={theme.colors.accent} size={18} boxSize={24} />
              </View>
              <View style={styles.rowMeta}>
                <Text style={[styles.rowName, { color: theme.colors.text }]} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                  {item.folderLabel}
                  {(item.pendingConsentCount ?? 0) > 0
                    ? ` · ${tMobile(language, 'mobile.projects.pendingApprovalCount', { count: item.pendingConsentCount ?? 0 })}`
                    : ''}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={18} />
            </Pressable>
          )}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    height: 54,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerSpacer: { width: 34 },
  title: { fontSize: 16, fontWeight: '600' },
  listContent: { paddingVertical: 14, gap: 10 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badge: {
    width: 38,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowMeta: { flex: 1, gap: 2 },
  rowName: { fontSize: 15, fontWeight: '600' },
  rowSub: { fontSize: 12.5 },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    paddingVertical: 48,
    gap: 10,
  },
  emptyTitle: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
  emptyBody: { fontSize: 13.5, lineHeight: 20, textAlign: 'center' },
});
