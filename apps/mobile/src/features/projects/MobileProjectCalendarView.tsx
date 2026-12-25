import {
  normalizeProjectFolderRelDir,
  resolveEffectiveProjectCalendarMode,
  type ProjectCalendarSubModePref,
} from '@tidehand/composer-kit';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import {
  getMobileProjectFolderViewPrefsEpoch,
  readMobileProjectFolderViewPref,
  resolveCurrentMobileTimelineData,
  saveMobileProjectFolderViewPref,
  subscribeMobileProjectFolderViewPrefs,
} from './projectFolderViewPrefs';
import type { MobileProjectTimelineItem, MobileProjectTimelineListResult } from './projectV6Client';

const CLOSED_STATUSES = new Set(['submitted', 'graded', 'published', 'final', 'done', 'archived', 'completed']);

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function buildCompactMonthDays(
  year: number,
  monthIndex: number,
): Array<{ iso: string; day: number; inMonth: boolean }> {
  const first = new Date(year, monthIndex, 1);
  const startDow = first.getDay();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const prevDays = new Date(year, monthIndex, 0).getDate();
  const cells: Array<{ iso: string; day: number; inMonth: boolean }> = [];
  for (let i = startDow - 1; i >= 0; i -= 1) {
    const d = new Date(year, monthIndex - 1, prevDays - i);
    cells.push({
      iso: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      day: d.getDate(),
      inMonth: false,
    });
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({
      iso: `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      day,
      inMonth: true,
    });
  }
  let nextDay = 1;
  while (cells.length % 7 !== 0) {
    const d = new Date(year, monthIndex + 1, nextDay);
    cells.push({
      iso: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      day: nextDay,
      inMonth: false,
    });
    nextDay += 1;
  }
  return cells;
}

function isOverdue(item: MobileProjectTimelineItem, today: string): boolean {
  if (!item.resolvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(item.resolvedDate)) return false;
  if (item.dateFieldUsed !== 'due' && item.dateFieldUsed !== 'next_review') return false;
  if (item.resolvedDate >= today) return false;
  const st = typeof item.frontmatter?.status === 'string' ? item.frontmatter.status.toLowerCase() : '';
  return !CLOSED_STATUSES.has(st);
}

export function MobileProjectCalendarView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  hostId?: string;
  projectId: string;
  relDir: string;
  dailyNotePathTemplate?: string;
  canEdit?: boolean;
  onLoadTimeline: (params: {
    projectId: string;
    relDir: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
  }) => Promise<MobileProjectTimelineListResult>;
  onOpenFile: (relPath: string) => void;
  onCreateDailyForDate?: (isoDate: string) => Promise<void>;
}) {
  const { theme, language, projectId, relDir, onLoadTimeline } = props;
  const hostScope = props.hostId?.trim() || 'default';
  const c = theme.colors;
  const t = translateForMobile(language);
  const now = new Date();
  const today = todayIso();

  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth());
  const [selectedIso, setSelectedIso] = useState<string | null>(null);
  const [localOverride, setLocalOverride] = useState<{
    scopeKey: string;
    epoch: number;
    subMode?: ProjectCalendarSubModePref;
    selectedField?: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<MobileProjectTimelineListResult | null>(null);
  const prefsEpoch = useSyncExternalStore(subscribeMobileProjectFolderViewPrefs, getMobileProjectFolderViewPrefsEpoch);

  const folderScopeKey = `${hostScope}::${projectId}::${normalizeProjectFolderRelDir(relDir)}`;
  const savedPref = useMemo(
    () => readMobileProjectFolderViewPref(hostScope, projectId, relDir),
    [hostScope, projectId, relDir, prefsEpoch],
  );
  const subMode: 'auto' | ProjectCalendarSubModePref =
    localOverride &&
    localOverride.scopeKey === folderScopeKey &&
    localOverride.epoch === prefsEpoch &&
    localOverride.subMode
      ? localOverride.subMode
      : (savedPref?.calendarSubMode ?? 'auto');
  const selectedField: string | undefined =
    localOverride &&
    localOverride.scopeKey === folderScopeKey &&
    localOverride.epoch === prefsEpoch &&
    localOverride.selectedField !== undefined
      ? localOverride.selectedField
      : savedPref?.calendarDateField;
  const currentData = useMemo(() => resolveCurrentMobileTimelineData(data, relDir), [data, relDir]);
  const effectiveMode = resolveEffectiveProjectCalendarMode(subMode, currentData?.axisKind);

  const cells = useMemo(() => buildCompactMonthDays(year, month), [year, month]);
  const monthPrefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const useMonthBounds = subMode !== 'timeline';
  const visibleDateFrom = useMonthBounds ? cells[0]?.iso : undefined;
  const visibleDateTo = useMonthBounds ? cells[cells.length - 1]?.iso : undefined;

  useEffect(() => {
    setSelectedIso(null);
    setData(null);
  }, [folderScopeKey]);

  const handleSelectField = (field: string) => {
    setLocalOverride((prev) => ({
      ...(prev && prev.scopeKey === folderScopeKey && prev.epoch === prefsEpoch ? prev : {}),
      scopeKey: folderScopeKey,
      epoch: prefsEpoch,
      selectedField: field,
    }));
    saveMobileProjectFolderViewPref(hostScope, projectId, relDir, { calendarDateField: field });
  };

  const handleSelectSubMode = (next: ProjectCalendarSubModePref) => {
    setLocalOverride((prev) => ({
      ...(prev && prev.scopeKey === folderScopeKey && prev.epoch === prefsEpoch ? prev : {}),
      scopeKey: folderScopeKey,
      epoch: prefsEpoch,
      subMode: next,
    }));
    saveMobileProjectFolderViewPref(hostScope, projectId, relDir, { calendarSubMode: next });
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void onLoadTimeline({
      projectId,
      relDir,
      dateField: selectedField,
      ...(visibleDateFrom ? { dateFrom: visibleDateFrom } : {}),
      ...(visibleDateTo ? { dateTo: visibleDateTo } : {}),
    })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch(() => {
        if (!cancelled) setData(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, relDir, selectedField, visibleDateFrom, visibleDateTo, onLoadTimeline]);

  const itemsByIso = useMemo(() => {
    const map = new Map<string, MobileProjectTimelineItem[]>();
    for (const item of currentData?.items ?? []) {
      if (!item.resolvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(item.resolvedDate)) continue;
      const list = map.get(item.resolvedDate) ?? [];
      list.push(item);
      map.set(item.resolvedDate, list);
    }
    return map;
  }, [currentData]);

  const visibleItems = useMemo(() => {
    const all = currentData?.items ?? [];
    if (effectiveMode === 'timeline') return all;
    if (selectedIso) return itemsByIso.get(selectedIso) ?? [];
    return all.filter((item) => item.resolvedDate?.startsWith(monthPrefix) || !item.resolvedDate);
  }, [currentData, effectiveMode, selectedIso, itemsByIso, monthPrefix]);

  const shiftMonth = (delta: number) => {
    const next = new Date(year, month + delta, 1);
    setYear(next.getFullYear());
    setMonth(next.getMonth());
    setSelectedIso(null);
  };

  const isDailyNoteDir = useMemo(() => {
    const tpl = props.dailyNotePathTemplate;
    if (!tpl) return false;
    const cleanDir = relDir.replace(/^\/+|\/+$/g, '');
    if (!cleanDir) return true;
    const tplRoot = tpl.replace(/^\/+/, '').split('/')[0] ?? '';
    return cleanDir === tplRoot || cleanDir.startsWith(`${tplRoot}/`);
  }, [props.dailyNotePathTemplate, relDir]);

  const canCreateDaily = Boolean(props.canEdit && isDailyNoteDir && props.onCreateDailyForDate);

  const weekdayKeys = [
    'mobile.projects.calendarWeekdaySun',
    'mobile.projects.calendarWeekdayMon',
    'mobile.projects.calendarWeekdayTue',
    'mobile.projects.calendarWeekdayWed',
    'mobile.projects.calendarWeekdayThu',
    'mobile.projects.calendarWeekdayFri',
    'mobile.projects.calendarWeekdaySat',
  ] as const;

  if (loading && !currentData) {
    return (
      <View style={styles.centerPad}>
        <ActivityIndicator color={c.muted} />
      </View>
    );
  }

  const showModeSwitch = Boolean(currentData && currentData.axisKind !== 'narrative');
  const showFieldPicker = (currentData?.availableDateFields.length ?? 0) > 1;

  return (
    <View style={styles.container}>
      {showFieldPicker || showModeSwitch ? (
        <View style={styles.toolbarRow}>
          {showFieldPicker ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.fieldScroll}
              contentContainerStyle={styles.fieldRow}
            >
              {(currentData?.availableDateFields ?? []).map((field) => {
                const active = (selectedField ?? currentData?.inferredDateField) === field;
                return (
                  <Pressable
                    key={field}
                    onPress={() => handleSelectField(field)}
                    style={[
                      styles.fieldChip,
                      { borderColor: c.border, backgroundColor: active ? c.selected : c.surfaceL2 },
                    ]}
                  >
                    <Text style={[styles.fieldText, { color: active ? c.text : c.muted }]}>{field}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : (
            <View style={styles.fieldScroll} />
          )}
          {showModeSwitch ? (
            <View style={[styles.modeSwitch, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
              {(
                [
                  ['month', 'mobile.projects.calendarModeMonth'],
                  ['timeline', 'mobile.projects.calendarModeTimeline'],
                ] as const
              ).map(([mode, labelKey]) => {
                const active = effectiveMode === mode;
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => handleSelectSubMode(mode)}
                    style={[styles.modeSwitchBtn, active ? { backgroundColor: c.selected } : undefined]}
                  >
                    <Text
                      style={[
                        styles.modeSwitchText,
                        { color: active ? c.text : c.muted, fontWeight: active ? '600' : '400' },
                      ]}
                    >
                      {t(labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      {currentData?.axisKind === 'iso_date' && effectiveMode === 'month' ? (
        <View style={[styles.monthBlock, { borderBottomColor: c.border }]}>
          <View style={styles.monthHeader}>
            <Pressable onPress={() => shiftMonth(-1)} hitSlop={10}>
              <Reicon name="back" color={c.textSecondary} size={14} boxSize={24} />
            </Pressable>
            <Pressable
              onPress={() => {
                setYear(now.getFullYear());
                setMonth(now.getMonth());
                setSelectedIso(today);
              }}
            >
              <Text style={[styles.monthTitle, { color: c.text }]}>{monthPrefix}</Text>
            </Pressable>
            <Pressable onPress={() => shiftMonth(1)} hitSlop={10}>
              <Reicon name="chevronRight" color={c.textSecondary} size={14} boxSize={24} />
            </Pressable>
          </View>
          <View style={styles.weekdayRow}>
            {weekdayKeys.map((wk) => (
              <Text key={wk} style={[styles.weekdayLabel, { color: c.muted }]}>
                {t(wk)}
              </Text>
            ))}
          </View>
          <View style={styles.grid}>
            {cells.map((cell) => {
              const count = itemsByIso.get(cell.iso)?.length ?? 0;
              const isSelected = selectedIso === cell.iso;
              const isToday = cell.iso === today;
              return (
                <Pressable
                  key={cell.iso}
                  onPress={() => setSelectedIso((prev) => (prev === cell.iso ? null : cell.iso))}
                  style={[
                    styles.dayCell,
                    isSelected ? { backgroundColor: c.selected } : undefined,
                    !cell.inMonth ? { opacity: 0.4 } : undefined,
                  ]}
                >
                  <Text
                    style={[styles.dayNum, { color: isToday ? c.accent : c.text, fontWeight: isToday ? '600' : '400' }]}
                  >
                    {cell.day}
                  </Text>
                  <View style={[styles.dayDot, { backgroundColor: count > 0 ? c.accent : 'transparent' }]} />
                </Pressable>
              );
            })}
          </View>
          {selectedIso && canCreateDaily && (itemsByIso.get(selectedIso)?.length ?? 0) === 0 ? (
            <Pressable
              onPress={() => void props.onCreateDailyForDate?.(selectedIso)}
              style={[styles.createDailyBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Reicon name="plus" color={c.text} size={13} boxSize={18} />
              <Text style={[styles.createDailyText, { color: c.text }]}>
                {t('mobile.projects.calendarCreateDaily', { date: selectedIso })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {visibleItems.length === 0 ? (
        <Text style={[styles.empty, { color: c.muted }]}>{t('mobile.projects.calendarEmpty')}</Text>
      ) : (
        <View style={[styles.rail, { borderLeftColor: c.border }]}>
          {visibleItems.map((item) => {
            const overdue = isOverdue(item, today);
            const metaParts = [
              item.frontmatter?.volume !== undefined ? `V${item.frontmatter.volume}` : null,
              item.frontmatter?.chapter !== undefined ? `Ch.${item.frontmatter.chapter}` : null,
              item.resolvedDate || t('mobile.projects.calendarUndated'),
              typeof item.frontmatter?.pov === 'string' && item.frontmatter.pov ? item.frontmatter.pov : null,
              typeof item.frontmatter?.status === 'string' && item.frontmatter.status ? item.frontmatter.status : null,
              overdue ? t('mobile.projects.calendarOverdue') : null,
            ].filter((v): v is string => Boolean(v));
            return (
              <Pressable key={item.relPath} onPress={() => props.onOpenFile(item.relPath)} style={styles.railRow}>
                <View style={[styles.statusDot, { backgroundColor: overdue ? c.warning : c.accent }]} />
                <View style={styles.railMain}>
                  <Text style={[styles.itemTitle, { color: c.text }]} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={[styles.itemMeta, { color: overdue ? c.warning : c.muted }]} numberOfLines={1}>
                    {metaParts.join(' · ')}
                  </Text>
                </View>
                {typeof item.wordCount === 'number' ? (
                  <Text style={[styles.wordNum, { color: c.muted }]}>
                    {t(
                      item.wordCount === 1 ? 'mobile.projects.wordCountCompactOne' : 'mobile.projects.wordCountCompact',
                      { words: item.wordCount.toLocaleString() },
                    )}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      )}
      {currentData?.truncated ? (
        <Text style={[styles.truncatedNote, { color: c.muted }]}>
          {t('mobile.projects.calendarTruncated', { count: currentData.items.length.toLocaleString() })}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 12 },
  centerPad: { paddingVertical: 24, alignItems: 'center' },
  toolbarRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  fieldScroll: { flex: 1, minWidth: 0 },
  fieldRow: { gap: 6, paddingVertical: 2 },
  fieldChip: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  fieldText: { fontSize: 12 },
  modeSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    gap: 2,
  },
  modeSwitchBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
  modeSwitchText: { fontSize: 12 },
  monthBlock: { paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth, gap: 8 },
  monthHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4 },
  monthTitle: { fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  weekdayRow: { flexDirection: 'row' },
  weekdayLabel: { width: '14.285%', textAlign: 'center', fontSize: 11, fontWeight: '500', paddingVertical: 2 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  dayCell: {
    width: '14.285%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    borderRadius: 8,
    gap: 3,
  },
  dayNum: { fontSize: 13, fontVariant: ['tabular-nums'] },
  dayDot: { width: 4, height: 4, borderRadius: 2 },
  createDailyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  createDailyText: { fontSize: 13, fontWeight: '500' },
  rail: { borderLeftWidth: 1.5, marginLeft: 6, paddingLeft: 12, gap: 4 },
  railRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  railMain: { flex: 1, minWidth: 0, gap: 2 },
  itemTitle: { fontSize: 14, fontWeight: '500' },
  itemMeta: { fontSize: 12, fontVariant: ['tabular-nums'] },
  wordNum: { fontSize: 12, fontVariant: ['tabular-nums'] },
  empty: { textAlign: 'center', paddingVertical: 24, fontSize: 13 },
  truncatedNote: { fontSize: 12, paddingLeft: 10 },
});
