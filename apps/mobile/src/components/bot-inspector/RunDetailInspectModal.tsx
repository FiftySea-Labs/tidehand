import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileRunInspectDetail } from '../../features/bots/controlAndInsightsStore';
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
  const { listAllRunSteps } = useRemoteActions();
  const [earlierSteps, setEarlierSteps] = useState<NonNullable<MobileRunInspectDetail['steps']>>([]);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const runId = props.detail?.id;

  useEffect(() => {
    setEarlierSteps([]);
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

  const missingEarlierCount = Math.max(0, (props.detail?.totalStepCount ?? 0) - steps.length);

  const handleLoadEarlier = useCallback(async () => {
    if (!runId || !listAllRunSteps || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const page = await listAllRunSteps(runId, { offset: 0, limit: 500 });
      if (page && Array.isArray(page.steps)) {
        setEarlierSteps(page.steps);
      }
    } finally {
      setLoadingEarlier(false);
    }
  }, [listAllRunSteps, loadingEarlier, runId]);

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} onDismiss={props.onDismiss}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.reasoningToolSteps')}
        </Text>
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

            {props.detail.reasoning || steps.length > 0 || (props.detail.stepNotes?.length ?? 0) > 0 ? (
              <RunActivityPanel
                language={props.language}
                reasoningText={props.detail.reasoning ?? ''}
                steps={steps}
                stepNotes={props.detail.stepNotes}
                runId={runId}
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
