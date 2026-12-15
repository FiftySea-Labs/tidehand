import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { formatSemanticStepError } from '@tidehand/i18n';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileSubagentSheetItem } from '../features/bots/subagentStepMeta';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { SafeModal } from './SafeModal';

export function SubagentStepsList(props: {
  language: MobileLanguage;
  items: readonly MobileSubagentSheetItem[];
  onBeforeNavigate?: () => void;
}) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const { cancelRun } = useRemoteActions();
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});

  async function handleStop(childRunId: string) {
    if (!childRunId || stoppingIds[childRunId]) return;
    setStoppingIds((prev) => ({ ...prev, [childRunId]: true }));
    try {
      await cancelRun(childRunId);
    } catch {
      // Child run may already have settled before the cancel RPC arrived.
    } finally {
      setStoppingIds((prev) => {
        const next = { ...prev };
        delete next[childRunId];
        return next;
      });
    }
  }

  return (
    <>
      {props.items.map((item, idx) => {
        const meta = item.subagent;
        const done = item.status === 'confirmed' || item.status === 'succeeded' || item.status === 'completed';
        const failed = item.status === 'failed' || item.status === 'error';
        const running = !done && !failed;
        const warn = meta.stepLimitReached || meta.timedOut;
        const dotColor = failed
          ? theme.colors.danger
          : warn
            ? theme.colors.warning
            : done
              ? theme.colors.success
              : theme.colors.accent;
        const parts: string[] = [];
        if (meta.mode === 'async') parts.push(tMobile(props.language, 'mobile.bots.subagent.background'));
        if (meta.readOnly) parts.push(tMobile(props.language, 'mobile.bots.subagent.readOnly'));
        if (typeof meta.stepsCount === 'number' && typeof meta.maxSteps === 'number' && meta.stepsCount > 0) {
          parts.push(
            tMobile(props.language, 'mobile.bots.subagent.stepsRatio', {
              steps: meta.stepsCount,
              max: meta.maxSteps,
            }),
          );
        }
        if (meta.modelId) parts.push(meta.modelId);
        if (meta.stepLimitReached) parts.push(tMobile(props.language, 'mobile.bots.subagent.partialBudget'));
        if (meta.timedOut) parts.push(tMobile(props.language, 'mobile.bots.subagent.timedOut'));
        const activity = meta.latestActivity || item.summary;

        return (
          <View
            key={item.id}
            style={[
              styles.row,
              idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border } : null,
            ]}
          >
            <View style={[styles.dot, { backgroundColor: dotColor }]} />
            <Pressable
              onPress={() => {
                props.onBeforeNavigate?.();
                router.push(`/runs/${encodeURIComponent(meta.childRunId)}` as Href);
              }}
              style={styles.rowBody}
            >
              <View style={styles.rowTitleLine}>
                <Text style={[styles.roleText, { color: theme.colors.text }]} numberOfLines={1}>
                  {meta.role}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
              </View>
              {parts.length > 0 ? (
                <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
                  {parts.join(' · ')}
                </Text>
              ) : null}
              {activity ? (
                <Text style={[styles.activityText, { color: theme.colors.muted }]} numberOfLines={2}>
                  {activity}
                </Text>
              ) : null}
              {item.error && !done ? (
                <Text style={[styles.errorText, { color: theme.colors.danger }]} numberOfLines={2}>
                  {formatSemanticStepError(item.error, item.errorDetail, props.language)}
                </Text>
              ) : null}
            </Pressable>
            {running && meta.childRunId ? (
              <Pressable
                onPress={() => void handleStop(meta.childRunId)}
                disabled={Boolean(stoppingIds[meta.childRunId])}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={tMobile(props.language, 'mobile.bots.subagent.stop')}
                style={styles.stopBtn}
              >
                <Reicon name="x" color={theme.colors.dangerFg} size={14} boxSize={16} />
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </>
  );
}

export function SubagentStepsSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  items: readonly MobileSubagentSheetItem[];
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <Pressable style={styles.backdrop} onPress={props.onClose}>
        <Pressable
          style={[
            styles.sheet,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
          onPress={(e) => e.stopPropagation()}
        >
          <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
          <View style={styles.header}>
            <Text style={[styles.title, { color: theme.colors.text }]}>
              {tMobile(props.language, 'mobile.bots.subagent.sheetTitle')}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8} accessibilityRole="button">
              <Reicon name="x" color={theme.colors.muted} size={16} boxSize={20} />
            </Pressable>
          </View>
          <ScrollView style={styles.list} showsVerticalScrollIndicator={false}>
            <SubagentStepsList language={props.language} items={props.items} onBeforeNavigate={props.onClose} />
          </ScrollView>
        </Pressable>
      </Pressable>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet,
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 28,
    maxHeight: '72%',
  },
  grabber: {
    width: 34,
    height: 4,
    borderRadius: 999,
    alignSelf: 'center',
    marginBottom: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  list: {
    flexGrow: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 11,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 6,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  roleText: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  metaText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  activityText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
  },
  stopBtn: {
    paddingTop: 2,
    paddingLeft: 4,
  },
});
