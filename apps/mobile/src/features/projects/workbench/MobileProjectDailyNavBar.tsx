import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileProjectJournalNeighborsResult } from '../projectV10Client';

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map((n) => Number.parseInt(n, 10));
  const next = new Date(parts[0] ?? 2027, (parts[1] ?? 1) - 1, (parts[2] ?? 1) + deltaDays, 12, 0, 0, 0);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
}

export function MobileProjectDailyNavBar(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  relPath: string;
  dailyEnabled?: boolean;
  supportsV10?: boolean;
  isOnline: boolean;
  canEdit: boolean;
  onOpenRelPath: (relPath: string) => void;
  onMutatedAndReload: () => void;
}) {
  const { theme, language, projectId, relPath, dailyEnabled, supportsV10, isOnline, canEdit } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const { getProjectJournalNeighbors, openOrCreateProjectJournal, rolloverProjectJournalTasks } = useRemoteActions();

  const [info, setInfo] = useState<MobileProjectJournalNeighborsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);

  const loadNeighbors = useCallback(() => {
    if (!projectId || !dailyEnabled || !supportsV10 || !isOnline) {
      setInfo(null);
      return;
    }
    let cancelled = false;
    void getProjectJournalNeighbors({ projectId, relPath })
      .then((res) => {
        if (!cancelled) setInfo(res);
      })
      .catch(() => {
        if (!cancelled) setInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [dailyEnabled, getProjectJournalNeighbors, isOnline, projectId, relPath, supportsV10]);

  useEffect(() => loadNeighbors(), [loadNeighbors]);

  if (!info?.isDailyNote || !info.date) return null;

  const date = info.date;
  const prevDate = info.prevDate ?? shiftIsoDate(date, -1);
  const nextDate = info.nextDate ?? shiftIsoDate(date, 1);
  const carryover =
    canEdit && dismissedFor !== relPath && info.unfinishedFromPrev && info.unfinishedFromPrev.tasks.length > 0
      ? info.unfinishedFromPrev
      : null;

  const jumpToDate = async (targetDate: string, existingRelPath?: string) => {
    if (existingRelPath) {
      props.onOpenRelPath(existingRelPath);
      return;
    }
    if (!projectId || !canEdit || busy) return;
    setBusy(true);
    try {
      const res = await openOrCreateProjectJournal({ projectId, date: targetDate });
      props.onMutatedAndReload();
      props.onOpenRelPath(res.relPath);
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCarryover = async () => {
    if (!projectId || !carryover || !canEdit || busy) return;
    setBusy(true);
    try {
      await rolloverProjectJournalTasks({
        projectId,
        targetRelPath: relPath,
        sourceDate: carryover.sourceDate,
        tasks: carryover.tasks.map((item) => item.text),
      });
      setDismissedFor(relPath);
      mobileToast.success(t('mobile.projects.journalCarryoverDone', { count: carryover.tasks.length }));
      props.onMutatedAndReload();
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.wrap} testID="projectViewer.dailyNavBar">
      <View style={[styles.navRow, { borderBottomColor: c.border }]}>
        <Pressable
          disabled={busy || (!info.prevRelPath && !canEdit)}
          onPress={() => void jumpToDate(prevDate, info.prevRelPath)}
          style={[
            styles.stepBtn,
            {
              borderColor: c.border,
              opacity: busy || (!info.prevRelPath && !canEdit) ? 0.42 : 1,
            },
          ]}
          testID="projectDaily.prevBtn"
        >
          <Reicon name="chevronLeft" color={c.textSecondary} size={12} boxSize={14} />
          <Text style={[styles.stepText, { color: c.textSecondary }]}>{prevDate}</Text>
        </Pressable>

        <View style={styles.currentBox}>
          <Reicon name="calendar" color={c.accent} size={13} boxSize={16} />
          <Text style={[styles.currentText, { color: c.text }]}>{date}</Text>
        </View>

        <Pressable
          disabled={busy || (!info.nextRelPath && !canEdit)}
          onPress={() => void jumpToDate(nextDate, info.nextRelPath)}
          style={[
            styles.stepBtn,
            {
              borderColor: c.border,
              opacity: busy || (!info.nextRelPath && !canEdit) ? 0.42 : 1,
            },
          ]}
          testID="projectDaily.nextBtn"
        >
          <Text style={[styles.stepText, { color: c.textSecondary }]}>{nextDate}</Text>
          <Reicon name="chevronRight" color={c.textSecondary} size={12} boxSize={14} />
        </Pressable>
      </View>

      {carryover ? (
        <View style={[styles.carryRail, { borderLeftColor: c.accent, backgroundColor: c.surfaceL2 }]}>
          <Text style={[styles.carryText, { color: c.textSecondary }]} numberOfLines={2}>
            {t('mobile.projects.journalCarryoverPrompt', {
              count: carryover.tasks.length,
              date: carryover.sourceDate,
            })}
          </Text>
          <View style={styles.carryActions}>
            <Pressable
              disabled={busy}
              onPress={() => void handleCarryover()}
              style={[styles.carryBtn, { borderColor: c.border, backgroundColor: c.background }]}
              testID="projectDaily.carryoverBtn"
            >
              <Text style={[styles.carryBtnText, { color: c.text }]}>
                {t('mobile.projects.journalCarryoverAction')}
              </Text>
            </Pressable>
            <Pressable hitSlop={6} onPress={() => setDismissedFor(relPath)}>
              <Reicon name="x" color={c.muted} size={13} boxSize={16} />
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
    maxWidth: 740,
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingTop: 8,
    gap: 7,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  stepBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  stepText: {
    fontSize: 11.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  currentBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  currentText: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  carryRail: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderLeftWidth: 2,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderTopRightRadius: 8,
    borderBottomRightRadius: 8,
  },
  carryText: {
    flex: 1,
    fontSize: 12,
  },
  carryActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  carryBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  carryBtnText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
});
