import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { hasVisibleRunActivity } from '@tidehand/composer-kit';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileRunInspectDetail } from '../../features/bots/controlAndInsightsStore';
import { createModalTransitionController } from '../../features/ui/modalTransition';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { RunActivityPanel } from '../RunActivityPanel';
import { botInspectorStyles as styles } from './botInspectorStyles';

/**
 * Historical Run reasoning & tool-step inspector consuming `runs.get` and
 * lazily loading earlier steps via `runs.listAllSteps` when a long run exceeds
 * the inline step window.
 */
export function RunDetailInspectModal(props: {
  detail: MobileRunInspectDetail | null;
  loading: boolean;
  visible: boolean;
  language: MobileLanguage;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const { listAllRunSteps } = useRemoteActions();
  const [earlierSteps, setEarlierSteps] = useState<NonNullable<MobileRunInspectDetail['steps']>>([]);
  const [earlierFrontOffset, setEarlierFrontOffset] = useState<number | undefined>(undefined);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const runId = props.detail?.id;
  const activeRunIdRef = useRef<string | undefined>(runId);
  const modalTransitionRef = useRef(createModalTransitionController());
  activeRunIdRef.current = runId;

  useEffect(() => {
    setEarlierSteps([]);
    setEarlierFrontOffset(undefined);
    setLoadingEarlier(false);
  }, [runId]);

  const steps = useMemo(() => {
    const inline = props.detail?.steps ?? [];
    const inlineById = new Map(inline.map((s) => [s.id, s]));
    const ordered: NonNullable<MobileRunInspectDetail['steps']> = [];
    const seen = new Set<string>();
    for (const prev of earlierSteps) {
      if (seen.has(prev.id)) continue;
      seen.add(prev.id);
      ordered.push(inlineById.get(prev.id) ?? prev);
    }
    for (const item of inline) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      ordered.push(item);
    }
    return ordered.map((s, idx) => ({
      id: s.id || `step-${idx}`,
      title: s.label ?? s.title ?? s.name ?? 'Step',
      status: s.status,
      summary: s.summary ?? s.error,
    }));
  }, [earlierSteps, props.detail?.steps]);

  const currentFrontOffset =
    earlierFrontOffset !== undefined
      ? Math.max(0, earlierFrontOffset)
      : Math.max(0, (props.detail?.totalStepCount ?? 0) - (props.detail?.steps?.length ?? 0));
  const missingEarlierCount = currentFrontOffset;

  const handleLoadEarlier = useCallback(async () => {
    if (!runId || !listAllRunSteps || loadingEarlier || currentFrontOffset <= 0) return;
    const targetRunId = runId;
    const pageSize = 150;
    const nextOffset = Math.max(0, currentFrontOffset - pageSize);
    const limit = currentFrontOffset - nextOffset;
    setLoadingEarlier(true);
    try {
      const page = await listAllRunSteps(targetRunId, { offset: nextOffset, limit });
      if (activeRunIdRef.current !== targetRunId) return;
      if (page && Array.isArray(page.steps)) {
        const incoming = page.steps;
        setEarlierSteps((prev) => {
          if (prev.length === 0) return incoming;
          const seen = new Set(incoming.map((s) => s.id));
          const merged = [...incoming];
          for (const item of prev) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });
        setEarlierFrontOffset(incoming.length === 0 ? 0 : nextOffset);
      }
    } finally {
      if (activeRunIdRef.current === targetRunId) setLoadingEarlier(false);
    }
  }, [currentFrontOffset, listAllRunSteps, loadingEarlier, runId]);

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={() => {
        props.onDismiss?.();
        modalTransitionRef.current.notifyDismissed();
      }}
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.reasoningToolSteps')}
        </Text>
        {runId ? (
          <Pressable
            testID="runInspectModal.openFullRun"
            onPress={() => {
              const target = `/runs/${encodeURIComponent(runId)}` as Href;
              modalTransitionRef.current.scheduleAfterDismiss(() => router.push(target));
              props.onClose();
            }}
            hitSlop={8}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 3, marginRight: 10 }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.runs.openFullDetails')}
            </Text>
            <Reicon name="arrowUpRight" color={theme.colors.accent} size={13} boxSize={15} />
          </Pressable>
        ) : null}
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }} style={{ maxHeight: 460 }}>
        {props.loading ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
            {tMobile(props.language, 'mobile.bots.loadingRunDetails')}
          </Text>
        ) : !props.detail ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
            {tMobile(props.language, 'mobile.bots.noExecutionDetailsAvailable')}
          </Text>
        ) : (
          <>
            {props.detail.usage?.totalTokens || props.detail.timing?.durationMs ? (
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {[
                  props.detail.timing?.durationMs ? `${(props.detail.timing.durationMs / 1000).toFixed(1)}s` : null,
                  props.detail.usage?.totalTokens ? `${props.detail.usage.totalTokens.toLocaleString()} tokens` : null,
                  typeof props.detail.usage?.reportedCostUsd === 'number'
                    ? `$${props.detail.usage.reportedCostUsd.toFixed(4)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            ) : null}

            {missingEarlierCount > 0 && listAllRunSteps ? (
              <Pressable onPress={() => void handleLoadEarlier()} disabled={loadingEarlier} hitSlop={6}>
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '500' }}>
                  {loadingEarlier
                    ? tMobile(props.language, 'mobile.bots.loadingEarlierSteps')
                    : tMobile(props.language, 'mobile.bots.loadEarlierSteps', { count: missingEarlierCount })}
                </Text>
              </Pressable>
            ) : null}

            {hasVisibleRunActivity({
              reasoning: props.detail.reasoning,
              steps,
              stepNotes: props.detail.stepNotes,
            }) ? (
              <RunActivityPanel
                language={props.language}
                reasoningText={props.detail.reasoning ?? ''}
                steps={steps}
                stepNotes={props.detail.stepNotes}
                stepOffset={currentFrontOffset}
                runId={runId}
                inModal
              />
            ) : (
              <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
                {tMobile(props.language, 'mobile.bots.noToolCallsOrReasoning')}
              </Text>
            )}
          </>
        )}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
