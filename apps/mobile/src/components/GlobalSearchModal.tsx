import { buildEffectiveAclSignature } from '@tidehand/remote-protocol';
import { useHostSessionStore, type HostSessionStoreState } from '../stores/remoteStores';
import { resolveGlobalSearchTarget, type MobileSearchTarget } from '../features/roster/rosterHelpers';
import type { SessionSearchScope } from '../features/sessions/sessionQueryState';
import { AvatarReference } from './avatar/AvatarReference';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import type { MobileGlobalSearchHit, MobileGlobalSearchKind } from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';

const KIND_FILTERS: readonly ('all' | MobileGlobalSearchKind)[] = [
  'all',
  'project',
  'project_file',
  'bot',
  'group_chat',
  'flow',
  'message',
  'memory',
];

function kindLabel(kind: 'all' | MobileGlobalSearchKind, lang: MobileLanguage): string {
  if (kind === 'all') return tMobile(lang, 'mobile.inbox.all');
  if (kind === 'project') return tMobile(lang, 'mobile.projects.searchGlobalProject');
  if (kind === 'project_file') return tMobile(lang, 'mobile.projects.searchGlobalProjectFile');
  if (kind === 'bot') return 'BOT';
  if (kind === 'group_chat') return tMobile(lang, 'mobile.workspace.groups');
  if (kind === 'flow') return tMobile(lang, 'domain.nav.flows');
  if (kind === 'session') return tMobile(lang, 'mobile.workspace.sessions');
  if (kind === 'message') return tMobile(lang, 'mobile.workspace.messages');
  if (kind === 'memory') return tMobile(lang, 'mobile.bots.memory');
  return tMobile(lang, 'domain.nav.schedules');
}

function kindIcon(kind: MobileGlobalSearchKind): ReiconName {
  if (kind === 'project') return 'folder';
  if (kind === 'project_file') return 'fileText';
  if (kind === 'bot' || kind === 'group_chat') return 'bots';
  if (kind === 'flow') return 'flows';
  if (kind === 'schedule') return 'clock';
  if (kind === 'memory') return 'fileText';
  return 'inbox';
}

const hitKeyExtractor = (hit: MobileGlobalSearchHit) => `${hit.kind}:${hit.id}`;

/**
 * Cross-entity global search modal powered by `search-v1` (`search.global`).
 * Results are strictly M18 ACL-filtered by the Mac host before leaving the device.
 */
interface GlobalSearchModalProps {
  visible: boolean;
  language: MobileLanguage;
  initialQuery?: string;
  archiveFilter?: SessionSearchScope;
  onSearch: (query: string, limit?: number, archiveFilter?: SessionSearchScope) => Promise<MobileGlobalSearchHit[]>;
  onSelectHit: (target: MobileSearchTarget) => void;
  onClose: () => void;
}

function searchScope(state: HostSessionStoreState) {
  return JSON.stringify([state.activeHost?.hostId, buildEffectiveAclSignature(state.effectiveAcl)]);
}

export function GlobalSearchModal(props: GlobalSearchModalProps) {
  const scope = useHostSessionStore(searchScope);
  const [openedScope, setOpenedScope] = useState(scope);
  useEffect(() => {
    if (!props.visible) setOpenedScope(scope);
  }, [props.visible, scope]);
  return (
    <ScopedSearch
      key={scope}
      {...props}
      initialQuery={openedScope === scope ? props.initialQuery : undefined}
      scope={scope}
    />
  );
}

function ScopedSearch(props: GlobalSearchModalProps & { scope: string }) {
  const { theme } = useMobileTheme();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | MobileGlobalSearchKind>('all');
  const [hits, setHits] = useState<MobileGlobalSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const inputRef = useRef<TextInput | null>(null);

  useEffect(() => {
    if (!props.visible) {
      setQuery('');
      setHits([]);
      setErrorText(null);
      setFilter('all');
      return;
    }
    setQuery(props.initialQuery ?? '');
    const timer = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(timer);
  }, [props.visible, props.initialQuery]);

  useEffect(() => {
    if (!props.visible) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setLoading(false);
      setErrorText(null);
      return;
    }
    let active = true;
    setHits([]);
    setLoading(true);
    setErrorText(null);
    const timer = setTimeout(() => {
      if (props.scope !== searchScope(useHostSessionStore.getState())) return;
      void props
        .onSearch(trimmed, 36, props.archiveFilter)
        .then((res) => {
          if (active) setHits(res);
        })
        .catch((err) => {
          if (active) setErrorText(formatRemoteErrorMessage(err, props.language));
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [props.visible, query, props.onSearch, props.language, props.archiveFilter]);

  const visibleHits = useMemo(() => {
    if (filter === 'all') return hits;
    if (filter === 'message') return hits.filter((h) => h.kind === 'message' || h.kind === 'session');
    return hits.filter((h) => h.kind === filter);
  }, [hits, filter]);

  const renderHit = useCallback(
    ({ item: hit, index: idx }: ListRenderItemInfo<MobileGlobalSearchHit>) => {
      const isFirst = idx === 0;
      const isLast = idx === visibleHits.length - 1;
      return (
        <Pressable
          onPress={() => {
            const state = useHostSessionStore.getState();
            if (props.scope !== searchScope(state)) return;
            const target = resolveGlobalSearchTarget(hit, state.effectiveAcl);
            if (!target) {
              setErrorText(tMobile(props.language, 'mobile.sessions.actionFailed'));
              return;
            }
            props.onSelectHit(target);
            props.onClose();
          }}
          style={[
            styles.hitRow,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderRightWidth: StyleSheet.hairlineWidth,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
              borderTopLeftRadius: isFirst ? 18 : 0,
              borderTopRightRadius: isFirst ? 18 : 0,
              borderBottomLeftRadius: isLast ? 18 : 0,
              borderBottomRightRadius: isLast ? 18 : 0,
            },
          ]}
        >
          {hit.kind === 'bot' || hit.kind === 'flow' || hit.kind === 'group_chat' ? (
            <AvatarReference
              kind={hit.kind}
              id={
                hit.kind === 'bot'
                  ? (hit.botId ?? hit.id)
                  : hit.kind === 'group_chat'
                    ? (hit.groupChatId ?? hit.id)
                    : hit.id
              }
              size={32}
            />
          ) : (
            <View style={[styles.iconBadge, { backgroundColor: theme.colors.quiet }]}>
              <Reicon name={kindIcon(hit.kind)} color={theme.colors.textSecondary} size={15} boxSize={18} />
            </View>
          )}
          <View style={{ flex: 1, gap: 2 }}>
            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
                {hit.title}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{kindLabel(hit.kind, props.language)}</Text>
            </View>
            {hit.snippet ? (
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 17 }} numberOfLines={2}>
                {hit.snippet}
              </Text>
            ) : null}
          </View>
        </Pressable>
      );
    },
    [props, theme, visibleHits.length],
  );

  return (
    <AdaptiveSheetModal visible={props.visible} onClose={props.onClose} maxWidth={760}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
          <Reicon name="search" color={theme.colors.muted} size={16} boxSize={20} />
          <TextInput
            ref={inputRef}
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(props.language, 'mobile.workspace.searchBotsGroupsFlowsMessages')}
            placeholderTextColor={theme.colors.muted}
            returnKeyType="search"
            autoCorrect={false}
            style={{ flex: 1, color: theme.colors.text, fontSize: 15, paddingVertical: 8 }}
            testID="search.global.input"
          />
          {query.length > 0 ? (
            <Pressable onPress={() => setQuery('')} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
            </Pressable>
          ) : null}
        </View>
        <Pressable onPress={props.onClose} hitSlop={8} style={{ paddingHorizontal: 4 }}>
          <Text style={{ color: theme.colors.accent, fontSize: 15, fontWeight: '600' }}>
            {tMobile(props.language, 'common.action.cancel')}
          </Text>
        </Pressable>
      </View>

      {props.archiveFilter && props.archiveFilter !== 'active' ? (
        <Text style={{ paddingHorizontal: 16, color: theme.colors.muted }}>
          {tMobile(
            props.language,
            props.archiveFilter === 'archived' ? 'mobile.sessions.viewingArchived' : 'mobile.sessions.statusAll',
          )}
        </Text>
      ) : null}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterRow}
        style={{ flexGrow: 0 }}
      >
        {KIND_FILTERS.map((item) => {
          const selected = filter === item;
          return (
            <Pressable
              key={item}
              onPress={() => setFilter(item)}
              style={[
                styles.filterPill,
                {
                  backgroundColor: selected ? theme.colors.action : theme.colors.quiet,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text
                style={{
                  color: selected ? theme.colors.onAction : theme.colors.textSecondary,
                  fontSize: 12.5,
                  fontWeight: selected ? '600' : '500',
                }}
              >
                {kindLabel(item, props.language)}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 13 }}>{errorText}</Text>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : !query.trim() ? (
        <View style={styles.centerBox}>
          <Reicon name="search" color={theme.colors.muted} size={24} boxSize={32} />
          <Text style={{ color: theme.colors.muted, fontSize: 14, marginTop: 8 }}>
            {tMobile(props.language, 'mobile.workspace.typeKeywordsToSearchThis')}
          </Text>
        </View>
      ) : (
        <FlatList
          data={visibleHits}
          keyExtractor={hitKeyExtractor}
          renderItem={renderHit}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={5}
          ListEmptyComponent={
            <View style={styles.centerBox}>
              <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
                {tMobile(props.language, 'mobile.workspace.noMatchingResults')}
              </Text>
            </View>
          }
        />
      )}
    </AdaptiveSheetModal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: Platform.OS === 'ios' ? 16 : 20,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  filterRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
  },
  filterPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  errorBar: {
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 32,
  },
  centerBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
  },
  hitRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  iconBadge: {
    width: 30,
    height: 30,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
