import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileProjectTaskItem } from '../projectV10Client';

type ChecklistSubTab = 'open' | 'done' | 'tags';

function todayIsoLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function MobileProjectChecklistPane(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  scopeKey: string;
  isOnline: boolean;
  supportsV10: boolean;
  canEdit: boolean;
  fsRevision?: unknown;
  topTags?: ReadonlyArray<{ tag: string; count: number }>;
  onOpenFileAtLine: (relPath: string, lineNumber?: number) => void;
  onSelectTagSearch: (tag: string) => void;
}) {
  const { theme, language, projectId, isOnline, supportsV10, canEdit } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const { listProjectTasks, toggleProjectTask, getProjectPropertiesSummary } = useRemoteActions();

  const [subTab, setSubTab] = useState<ChecklistSubTab>('open');
  const [filterText, setFilterText] = useState('');
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<MobileProjectTaskItem[]>([]);
  const [counts, setCounts] = useState({ totalOpen: 0, totalDone: 0 });
  const [fetchedTags, setFetchedTags] = useState<Array<{ tag: string; count: number }>>([]);
  const [collapsedTagPrefixes, setCollapsedTagPrefixes] = useState<Set<string>>(() => new Set());
  const [togglingKey, setTogglingKey] = useState<string | null>(null);

  useEffect(() => {
    setSubTab('open');
    setFilterText('');
    setItems([]);
    setCounts({ totalOpen: 0, totalDone: 0 });
    setFetchedTags([]);
    setCollapsedTagPrefixes(new Set());
  }, [props.scopeKey]);

  const loadTasks = useCallback(async () => {
    if (!projectId || !isOnline || !supportsV10) return;
    setLoading(true);
    try {
      const statusArg = subTab === 'done' ? 'done' : 'open';
      const [taskRes, propRes] = await Promise.all([
        listProjectTasks({ projectId, status: statusArg, limit: 160 }),
        getProjectPropertiesSummary(projectId).catch(() => null),
      ]);
      setItems(taskRes.items ?? []);
      setCounts({
        totalOpen: taskRes.totalOpen ?? 0,
        totalDone: taskRes.totalDone ?? 0,
      });
      if (propRes?.tags) {
        setFetchedTags(propRes.tags);
      }
    } catch {
      // Keep previous list on transient network jitter.
    } finally {
      setLoading(false);
    }
  }, [getProjectPropertiesSummary, isOnline, listProjectTasks, projectId, subTab, supportsV10]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, props.fsRevision]);

  const effectiveTags = fetchedTags.length > 0 ? fetchedTags : (props.topTags ?? []);
  const q = filterText.trim().toLowerCase();

  const filteredTasks = useMemo(() => {
    if (!q) return items;
    return items.filter(
      (item) =>
        item.text.toLowerCase().includes(q) ||
        item.fileTitle.toLowerCase().includes(q) ||
        item.relPath.toLowerCase().includes(q) ||
        (item.tags ?? []).some((tg) => tg.toLowerCase().includes(q.replace(/^#/, ''))),
    );
  }, [items, q]);

  const filteredTags = useMemo(() => {
    const cleanQ = q.replace(/^#/, '');
    const matched = cleanQ
      ? effectiveTags.filter((item) => item.tag.toLowerCase().includes(cleanQ))
      : [...effectiveTags];
    // Build complete parent-child hierarchy sorted lexicographically so nested sub-tags always group under their parent.
    const countsByTag = new Map<string, number>();
    for (const item of matched) {
      countsByTag.set(item.tag, item.count);
      const parts = item.tag.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const prefix = parts.slice(0, i).join('/');
        if (!countsByTag.has(prefix)) {
          countsByTag.set(prefix, 0);
        }
      }
    }
    const allTags = [...countsByTag.keys()].sort((a, b) => a.localeCompare(b));
    return allTags.map((tag) => ({
      tag,
      count: countsByTag.get(tag) ?? 0,
      depth: Math.max(0, tag.split('/').length - 1),
      hasChildren: allTags.some((other) => other.startsWith(`${tag}/`)),
    }));
  }, [effectiveTags, q]);

  const visibleTags = useMemo(() => {
    if (q.length > 0 || collapsedTagPrefixes.size === 0) return filteredTags;
    return filteredTags.filter((entry) => {
      for (const collapsed of collapsedTagPrefixes) {
        if (entry.tag.startsWith(`${collapsed}/`)) return false;
      }
      return true;
    });
  }, [collapsedTagPrefixes, filteredTags, q.length]);

  const handleToggleItem = async (item: MobileProjectTaskItem) => {
    if (!projectId || !canEdit || !isOnline || togglingKey) return;
    const key = `${item.relPath}:${item.lineNumber}`;
    setTogglingKey(key);
    try {
      await toggleProjectTask({
        projectId,
        relPath: item.relPath,
        lineNumber: item.lineNumber,
        expectedChecked: item.checked,
      });
      await loadTasks();
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingKey(null);
    }
  };

  const todayIso = todayIsoLocal();

  return (
    <View style={styles.root} testID="projectPad.checklistPane">
      <View style={styles.topControls}>
        <View style={styles.pillRow}>
          <Pressable
            onPress={() => setSubTab('open')}
            testID="projectChecklist.tabOpen"
            style={[
              styles.pill,
              subTab === 'open'
                ? { backgroundColor: c.selected, borderColor: c.border }
                : { borderColor: 'transparent' },
            ]}
          >
            <Text style={[styles.pillText, { color: subTab === 'open' ? c.text : c.muted }]}>
              {t('mobile.projects.checklistOpen', { count: counts.totalOpen })}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setSubTab('done')}
            testID="projectChecklist.tabDone"
            style={[
              styles.pill,
              subTab === 'done'
                ? { backgroundColor: c.selected, borderColor: c.border }
                : { borderColor: 'transparent' },
            ]}
          >
            <Text style={[styles.pillText, { color: subTab === 'done' ? c.text : c.muted }]}>
              {t('mobile.projects.checklistDone', { count: counts.totalDone })}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setSubTab('tags')}
            testID="projectChecklist.tabTags"
            style={[
              styles.pill,
              subTab === 'tags'
                ? { backgroundColor: c.selected, borderColor: c.border }
                : { borderColor: 'transparent' },
            ]}
          >
            <Text style={[styles.pillText, { color: subTab === 'tags' ? c.text : c.muted }]}>
              {t('mobile.projects.checklistTags')}
            </Text>
          </Pressable>
        </View>

        <View style={[styles.filterBox, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
          <Reicon name="search" color={c.muted} size={13} boxSize={16} />
          <TextInput
            value={filterText}
            onChangeText={setFilterText}
            placeholder={t('mobile.projects.checklistFilterPlaceholder')}
            placeholderTextColor={c.muted}
            style={[styles.filterInput, { color: c.text }]}
          />
          {filterText.length > 0 ? (
            <Pressable onPress={() => setFilterText('')} hitSlop={6}>
              <Reicon name="closeCircle" color={c.muted} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.listPad} keyboardShouldPersistTaps="handled">
        {loading && items.length === 0 ? (
          <ActivityIndicator style={{ marginTop: 22 }} color={c.muted} />
        ) : subTab === 'tags' ? (
          visibleTags.length === 0 ? (
            <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.checklistEmptyTags')}</Text>
          ) : (
            visibleTags.map((entry) => {
              const isCollapsed = collapsedTagPrefixes.has(entry.tag);
              return (
                <View key={entry.tag} style={[styles.tagRow, { paddingLeft: 10 + entry.depth * 12 }]}>
                  {entry.hasChildren ? (
                    <Pressable
                      hitSlop={6}
                      onPress={() =>
                        setCollapsedTagPrefixes((prev) => {
                          const next = new Set(prev);
                          if (next.has(entry.tag)) next.delete(entry.tag);
                          else next.add(entry.tag);
                          return next;
                        })
                      }
                    >
                      <Reicon
                        name={isCollapsed ? 'chevronRight' : 'chevronDown'}
                        color={c.muted}
                        size={12}
                        boxSize={15}
                      />
                    </Pressable>
                  ) : (
                    <View style={{ width: 15 }} />
                  )}
                  <Pressable onPress={() => props.onSelectTagSearch(entry.tag)} style={styles.tagLeft}>
                    <Reicon name="tag" color={c.textSecondary} size={13} boxSize={16} />
                    <Text style={[styles.tagLabel, { color: c.text }]} numberOfLines={1}>
                      #{entry.tag}
                    </Text>
                  </Pressable>
                  {entry.count > 0 ? <Text style={[styles.tagCount, { color: c.muted }]}>{entry.count}</Text> : null}
                </View>
              );
            })
          )
        ) : filteredTasks.length === 0 ? (
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: c.muted }]}>
              {t(subTab === 'open' ? 'mobile.projects.checklistEmptyOpen' : 'mobile.projects.checklistEmptyDone')}
            </Text>
            {subTab === 'open' && counts.totalDone > 0 ? (
              <Pressable
                onPress={() => setSubTab('done')}
                style={[styles.viewAllBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              >
                <Text style={[styles.viewAllText, { color: c.textSecondary }]}>
                  {t('mobile.projects.checklistViewAll')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          filteredTasks.map((item) => {
            const rowKey = `${item.relPath}:${item.lineNumber}`;
            const busy = togglingKey === rowKey;
            const overdue = Boolean(!item.checked && item.dueDate && item.dueDate < todayIso);
            return (
              <View key={rowKey} style={styles.taskRow}>
                <Pressable
                  disabled={!canEdit || !isOnline || busy}
                  hitSlop={6}
                  onPress={() => void handleToggleItem(item)}
                  style={[
                    styles.checkbox,
                    {
                      borderColor: item.checked ? c.action : c.fieldBorder,
                      backgroundColor: item.checked ? c.action : 'transparent',
                      opacity: canEdit && isOnline ? (busy ? 0.45 : 1) : 0.45,
                    },
                  ]}
                  testID={`projectChecklist.toggle.${rowKey}`}
                >
                  {item.checked ? <Reicon name="check" color={c.onAction} size={11} boxSize={13} /> : null}
                </Pressable>

                <Pressable
                  onPress={() => props.onOpenFileAtLine(item.relPath, item.lineNumber)}
                  style={styles.taskBody}
                >
                  <Text
                    style={[
                      styles.taskText,
                      {
                        color: item.checked ? c.muted : c.text,
                        textDecorationLine: item.checked ? 'line-through' : 'none',
                      },
                    ]}
                    numberOfLines={2}
                  >
                    {item.text}
                  </Text>
                  <View style={styles.taskMetaRow}>
                    <Text style={[styles.taskSource, { color: c.muted }]} numberOfLines={1}>
                      {item.fileTitle || item.relPath}:{item.lineNumber}
                    </Text>
                    {item.dueDate ? (
                      <Text
                        style={[
                          styles.taskDue,
                          { color: overdue ? c.warning : c.muted, fontWeight: overdue ? '600' : '400' },
                        ]}
                      >
                        · {item.dueDate}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  topControls: {
    paddingHorizontal: 10,
    paddingBottom: 8,
    gap: 7,
  },
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexWrap: 'wrap',
  },
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: {
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  filterBox: {
    height: 32,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  filterInput: {
    flex: 1,
    fontSize: 12.5,
    paddingVertical: 0,
  },
  listPad: {
    paddingHorizontal: 8,
    paddingBottom: 18,
    gap: 4,
  },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: 6,
    paddingVertical: 7,
    borderRadius: 8,
  },
  checkbox: {
    width: 16,
    height: 16,
    borderRadius: 4.5,
    borderWidth: 1.5,
    marginTop: 2,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  taskBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  taskText: {
    fontSize: 12.5,
    lineHeight: 17.5,
    fontWeight: '500',
  },
  taskMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  taskSource: {
    fontSize: 11,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  taskDue: {
    fontSize: 11,
    flexShrink: 0,
    fontVariant: ['tabular-nums'],
  },
  tagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: 10,
    paddingVertical: 7,
    borderRadius: 8,
    gap: 8,
  },
  tagLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  tagLabel: {
    fontSize: 12.5,
    fontWeight: '500',
    flex: 1,
  },
  tagCount: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  emptyWrap: {
    alignItems: 'center',
    paddingVertical: 20,
    gap: 10,
  },
  emptyText: {
    fontSize: 12.5,
    textAlign: 'center',
    paddingHorizontal: 12,
    paddingVertical: 14,
  },
  viewAllBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  viewAllText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
