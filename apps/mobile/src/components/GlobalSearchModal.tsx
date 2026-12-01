import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { MobileGlobalSearchHit, MobileGlobalSearchKind } from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';

const KIND_FILTERS: readonly ('all' | MobileGlobalSearchKind)[] = [
  'all',
  'bot',
  'group_chat',
  'flow',
  'message',
  'memory',
];

function kindLabel(kind: 'all' | MobileGlobalSearchKind, lang: MobileLanguage): string {
  if (kind === 'all') return lang === 'zh-CN' ? '全部' : 'All';
  if (kind === 'bot') return 'BOT';
  if (kind === 'group_chat') return lang === 'zh-CN' ? '群聊' : 'Groups';
  if (kind === 'flow') return lang === 'zh-CN' ? '流程' : 'Flows';
  if (kind === 'session') return lang === 'zh-CN' ? '会话' : 'Sessions';
  if (kind === 'message') return lang === 'zh-CN' ? '消息' : 'Messages';
  if (kind === 'memory') return lang === 'zh-CN' ? '记忆' : 'Memory';
  return lang === 'zh-CN' ? '定时' : 'Schedules';
}

function kindIcon(kind: MobileGlobalSearchKind): ReiconName {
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
export function GlobalSearchModal(props: {
  visible: boolean;
  language: MobileLanguage;
  onSearch: (query: string, limit?: number) => Promise<MobileGlobalSearchHit[]>;
  onSelectHit: (hit: MobileGlobalSearchHit) => void;
  onClose: () => void;
}) {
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
    const timer = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(timer);
  }, [props.visible]);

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
    setLoading(true);
    setErrorText(null);
    const timer = setTimeout(() => {
      void props
        .onSearch(trimmed, 36)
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
  }, [props.visible, query, props.onSearch, props.language]);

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
            props.onClose();
            props.onSelectHit(hit);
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
          <View style={[styles.iconBadge, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name={kindIcon(hit.kind)} color={theme.colors.textSecondary} size={15} boxSize={18} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <View style={styles.rowBetween}>
              <Text
                style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', flex: 1 }}
                numberOfLines={1}
              >
                {hit.title}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {kindLabel(hit.kind, props.language)}
              </Text>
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

  if (!props.visible) return null;

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={props.onClose}
    >
      <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top', 'bottom']}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
            <Reicon name="search" color={theme.colors.muted} size={16} boxSize={20} />
            <TextInput
              ref={inputRef}
              value={query}
              onChangeText={setQuery}
              placeholder={
                props.language === 'zh-CN'
                  ? '搜索 BOT、群聊、流程、消息或记忆…'
                  : 'Search BOTs, groups, flows, messages, memory…'
              }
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
              {props.language === 'zh-CN' ? '取消' : 'Cancel'}
            </Text>
          </Pressable>
        </View>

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
              {props.language === 'zh-CN' ? '输入关键词检索当前主机' : 'Type keywords to search this Mac'}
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
                  {props.language === 'zh-CN' ? '没有找到匹配结果' : 'No matching results'}
                </Text>
              </View>
            }
          />
        )}
      </SafeAreaView>
    </Modal>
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
