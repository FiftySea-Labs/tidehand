import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { MobileBotAvatar } from '../../src/components/EntityAvatar';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { MobileProjectIdentityBadge } from '../../src/features/projects/MobileProjectPrimitives';
import { hostSupportsProjects, type MobileProjectSummary } from '../../src/features/projects/projectClient';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function ProjectsListScreen() {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { listProjects } = useRemoteActions();
  const { language, hostCapabilities, connectionState } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      hostCapabilities: s.hostCapabilities,
      connectionState: s.connectionState,
    })),
  );
  const { cachedProjects, bots } = useRosterStore(useShallow((s) => ({ cachedProjects: s.projects, bots: s.bots })));

  const isOnline = connectionState.kind === 'online';
  const supported = hostSupportsProjects(hostCapabilities);
  const [items, setItems] = useState<MobileProjectSummary[]>(() => cachedProjects);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(() => cachedProjects.length === 0 && isOnline);
  const [refreshing, setRefreshing] = useState(false);

  const isWideGrid = adaptive.width >= 760;

  useEffect(() => {
    if (cachedProjects.length > 0 && items.length === 0) {
      setItems(cachedProjects);
      setLoading(false);
    }
  }, [cachedProjects, items.length]);

  const load = useCallback(
    async (isRefresh = false) => {
      if (!supported) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (!isOnline) {
        setItems(useRosterStore.getState().projects);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (isRefresh) setRefreshing(true);
      else if (useRosterStore.getState().projects.length === 0) setLoading(true);
      try {
        const list = await listProjects();
        setItems(list);
      } catch {
        // Keep cached/existing list on transient disconnect.
        const fallback = useRosterStore.getState().projects;
        if (fallback.length > 0) setItems(fallback);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [isOnline, listProjects, supported],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.name.toLowerCase().includes(q) || item.folderLabel.toLowerCase().includes(q));
  }, [items, query]);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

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

      {!isOnline && supported ? (
        <View
          style={[
            styles.offlineBanner,
            { borderBottomColor: theme.colors.border, paddingHorizontal: adaptive.horizontalPadding },
          ]}
        >
          <View style={[styles.offlineRail, { borderLeftColor: theme.colors.fieldBorder }]}>
            <Text style={[styles.offlineText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.offlineReadOnlyBanner')}
            </Text>
          </View>
        </View>
      ) : null}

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
          key={isWideGrid ? 'grid-2' : 'list-1'}
          numColumns={isWideGrid ? 2 : 1}
          columnWrapperStyle={isWideGrid ? styles.gridRow : undefined}
          keyboardShouldPersistTaps="handled"
          data={filteredItems}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={
            items.length > 2 ? (
              <View
                style={[
                  styles.searchWrap,
                  { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
                ]}
              >
                <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder={tMobile(language, 'mobile.projects.searchProjectsPlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  style={[styles.searchInput, { color: theme.colors.text }]}
                />
              </View>
            ) : null
          }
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
          renderItem={({ item }) => {
            const leadBot = botsById.get(item.leadBotId);
            const memberBots = [...new Set([item.leadBotId, ...(item.memberBotIds ?? [])])]
              .map((id) => botsById.get(id))
              .filter((b): b is NonNullable<typeof b> => Boolean(b))
              .slice(0, 3);
            return (
              <Pressable
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  router.push(`/projects/${item.id}` as Href);
                }}
                style={({ pressed }) => [
                  styles.row,
                  isWideGrid ? styles.gridCard : undefined,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surfaceL2,
                    borderColor: theme.colors.border,
                    transform: [{ scale: pressed ? 0.985 : 1 }],
                  },
                ]}
              >
                <MobileProjectIdentityBadge
                  theme={theme}
                  projectId={item.id}
                  icon={item.icon}
                  color={item.color}
                  templateId={item.templateId}
                  leadBot={leadBot}
                  pending={(item.pendingConsentCount ?? 0) > 0}
                  size="md"
                />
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
                {memberBots.length > 0 ? (
                  <View style={styles.avatarStack}>
                    {memberBots.map((bot, idx) => (
                      <View
                        key={bot.id}
                        style={[
                          styles.avatarStackItem,
                          {
                            marginLeft: idx === 0 ? 0 : -6,
                            borderColor: theme.colors.surfaceL2,
                          },
                        ]}
                      >
                        <MobileBotAvatar bot={bot} size={20} />
                      </View>
                    ))}
                  </View>
                ) : null}
                <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={18} />
              </Pressable>
            );
          }}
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
  gridRow: { gap: 10 },
  gridCard: { flex: 1, maxWidth: '50%' },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 4,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowMeta: { flex: 1, gap: 2 },
  rowName: { fontSize: 15, fontWeight: '600' },
  rowSub: { fontSize: 12.5 },
  avatarStack: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  avatarStackItem: {
    borderRadius: 999,
    borderWidth: 1.5,
    overflow: 'hidden',
  },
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
  offlineBanner: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  offlineRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
  },
  offlineText: {
    fontSize: 12.5,
  },
});
