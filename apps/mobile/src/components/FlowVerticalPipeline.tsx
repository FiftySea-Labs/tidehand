import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { parseFlowCheck, type FlowStepExecutionState, type FlowStepKindShared } from '@tidehand/remote-protocol';
import {
  buildVerticalPipelineItems,
  type MobileFlowStepSummary,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';

function kindIcon(kind: FlowStepKindShared | undefined): ReiconName {
  switch (kind) {
    case 'object_call':
      return 'bots';
    case 'flow_call':
      return 'flows';
    case 'tool':
      return 'sliders';
    case 'condition':
      return 'chevronRight';
    case 'approval':
      return 'shieldCheck';
    default:
      return 'fileText';
  }
}

function kindLabel(kind: FlowStepKindShared | undefined, lang: MobileLanguage): string {
  switch (kind) {
    case 'object_call':
      return tMobile(lang, 'domain.nav.bot');
    case 'flow_call':
      return tMobile(lang, 'mobile.flows.subFlow');
    case 'tool':
      return tMobile(lang, 'mobile.flows.tool');
    case 'condition':
      return tMobile(lang, 'mobile.flows.check');
    case 'approval':
      return tMobile(lang, 'mobile.flows.approval');
    default:
      return tMobile(lang, 'mobile.flows.step2');
  }
}

function statusPillMeta(
  state: FlowStepExecutionState | undefined,
  lang: MobileLanguage,
): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } | null {
  if (!state) return null;
  const iter = state.iteration && state.iteration > 1 ? ` · ×${state.iteration}` : '';
  switch (state.status) {
    case 'running':
      return { label: `${tMobile(lang, 'domain.status.running')}${iter}`, tone: 'accent' };
    case 'waiting_approval':
      return { label: tMobile(lang, 'mobile.flows.approval2'), tone: 'warning' };
    case 'cached':
      return { label: tMobile(lang, 'mobile.flows.cached'), tone: 'success' };
    case 'succeeded':
      return { label: `${tMobile(lang, 'common.action.done')}${iter}`, tone: 'success' };
    case 'failed':
      return { label: tMobile(lang, 'domain.status.failed'), tone: 'danger' };
    case 'skipped':
      return { label: tMobile(lang, 'domain.status.skipped'), tone: 'neutral' };
    default:
      return null;
  }
}

/**
 * Portrait-first Vertical Step Pipeline for TideHand Mobile.
 * Renders linear, branching (Yes/No indented lanes), Diamond Joins, and looping DAG steps at native readable
 * typography with zero pan/scroll gesture conflicts.
 */
export const FlowVerticalPipeline = React.memo(function FlowVerticalPipeline(props: {
  flow: MobileFlowSummary;
  language: MobileLanguage;
  stepResults?: Record<string, FlowStepExecutionState>;
  canEdit: boolean;
  busy?: boolean;
  onSelectStep: (step: MobileFlowStepSummary) => void;
  onAddStep?: () => void;
}) {
  const { theme } = useMobileTheme();

  const items = useMemo(
    () => buildVerticalPipelineItems(props.flow.steps, props.flow.edges),
    [props.flow.steps, props.flow.edges],
  );

  return (
    <View style={styles.wrap}>
      {items.map((item, idx) => {
        if (item.type === 'branchHeader') {
          const isYes = item.branch === 'yes';
          return (
            <View
              key={item.key}
              style={[
                styles.branchHeaderRow,
                {
                  marginLeft: Math.min(item.depth, 2) * 16,
                  borderLeftColor: isYes ? theme.colors.success : theme.colors.warning,
                },
              ]}
            >
              <Text
                style={{
                  color: isYes ? theme.colors.successFg : theme.colors.warningFg,
                  fontSize: 11.5,
                  fontWeight: '700',
                }}
              >
                {isYes
                  ? tMobile(props.language, 'mobile.flows.branchYes')
                  : tMobile(props.language, 'mobile.flows.branchNo')}
              </Text>
            </View>
          );
        }

        const { step, order, depth, loops } = item;
        const state = props.stepResults?.[step.id];
        const pill = statusPillMeta(state, props.language);
        const isDeterministic = step.kind === 'condition' && parseFlowCheck(step.conditionExpr) !== null;
        const preview =
          step.kind === 'condition' && step.conditionExpr
            ? step.conditionExpr
            : step.kind === 'approval' && step.approvalPrompt
              ? step.approvalPrompt
              : step.instruction;
        const nextItem = items[idx + 1];
        const showConnector = nextItem && nextItem.type === 'step' && nextItem.depth === depth;

        const statusColors =
          pill?.tone === 'accent'
            ? { bg: theme.colors.accentWash, fg: theme.colors.accent }
            : pill?.tone === 'success'
              ? { bg: theme.colors.successBg, fg: theme.colors.successFg }
              : pill?.tone === 'warning'
                ? { bg: theme.colors.warningBg, fg: theme.colors.warningFg }
                : pill?.tone === 'danger'
                  ? { bg: theme.colors.dangerBg, fg: theme.colors.dangerFg }
                  : { bg: theme.colors.quiet, fg: theme.colors.muted };

        return (
          <View key={item.key} style={{ marginLeft: depth * 16 }}>
            <Pressable
              onPress={() => props.onSelectStep(step)}
              style={({ pressed }) => [
                styles.stepCard,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                  borderColor:
                    state?.status === 'running'
                      ? theme.colors.accent
                      : state?.status === 'failed'
                        ? theme.colors.danger
                        : state?.status === 'waiting_approval'
                          ? theme.colors.warning
                          : theme.colors.border,
                  opacity: state?.status === 'skipped' ? 0.6 : 1,
                },
              ]}
            >
              <View style={[styles.stepIconBox, { backgroundColor: theme.colors.quiet }]}>
                <Reicon
                  name={kindIcon(step.kind)}
                  color={state?.status === 'running' ? theme.colors.accent : theme.colors.textSecondary}
                  size={16}
                  boxSize={20}
                />
              </View>
              <View style={{ flex: 1, gap: 3 }}>
                <View style={styles.stepTitleRow}>
                  <Text
                    style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flex: 1 }}
                    numberOfLines={1}
                  >
                    {`${order}. ${step.title?.trim() || step.id}`}
                  </Text>
                  {pill ? (
                    <View style={[styles.pill, { backgroundColor: statusColors.bg }]}>
                      <Text style={{ color: statusColors.fg, fontSize: 10.5, fontWeight: '600' }} numberOfLines={1}>
                        {pill.label}
                      </Text>
                    </View>
                  ) : (
                    <View style={[styles.pill, { backgroundColor: theme.colors.quiet }]}>
                      <Text style={{ color: theme.colors.muted, fontSize: 10.5, fontWeight: '500' }}>
                        {isDeterministic ? '0-Token' : kindLabel(step.kind, props.language)}
                      </Text>
                    </View>
                  )}
                </View>

                <Text
                  style={{
                    color: theme.colors.muted,
                    fontSize: 12.5,
                    lineHeight: 18,
                    fontFamily: step.kind === 'condition' && step.conditionExpr ? theme.typography.fontMono : undefined,
                  }}
                  numberOfLines={2}
                >
                  {preview || tMobile(props.language, 'mobile.flows.tapToConfigureStep')}
                </Text>

                {loops.length > 0 ? (
                  <View style={{ gap: 2, marginTop: 2 }}>
                    {loops.map((loop) => (
                      <Text
                        key={`${step.id}:loop:${loop.targetStepId}`}
                        style={{ color: theme.colors.warningFg, fontSize: 11.5, fontWeight: '500' }}
                      >
                        {`↺ ${tMobile(props.language, 'mobile.flows.loopBackTo', { target: loop.targetTitle })}`}
                        {loop.maxIterations ? ` (≤${loop.maxIterations}×)` : ''}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            </Pressable>
            {showConnector ? <View style={[styles.connector, { backgroundColor: theme.colors.fieldBorder }]} /> : null}
          </View>
        );
      })}

      {props.canEdit && props.onAddStep ? (
        <Pressable
          disabled={props.busy}
          onPress={props.onAddStep}
          style={({ pressed }) => [
            styles.addStepBtn,
            {
              backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet,
              borderColor: theme.colors.border,
              opacity: props.busy ? 0.5 : 1,
            },
          ]}
        >
          <Reicon name="plus" color={theme.colors.text} size={15} boxSize={18} />
          <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.flows.addStep')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    gap: 8,
  },
  branchHeaderRow: {
    borderLeftWidth: 2,
    paddingLeft: 10,
    paddingVertical: 2,
    marginTop: 4,
  },
  stepCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 11,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  stepIconBox: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  stepTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  connector: {
    width: 1.5,
    height: 12,
    marginLeft: 29,
    marginTop: 4,
    marginBottom: -4,
  },
  addStepBtn: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
