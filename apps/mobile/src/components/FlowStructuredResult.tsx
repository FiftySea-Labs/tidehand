import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatRemoteScheduleHuman, parseStructuredFlowOutput } from '@tidehand/remote-protocol';
import type {
  MobileFlowOutputMode,
  MobileFlowSummary,
  MobileScheduleOccurrence,
  MobileScheduleSummary,
} from '../features/flows/flowStore';
import type { MobileTurnChangeSetSummary } from '../features/files/diffAndFilesStore';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { useAdaptiveLayout } from './ResponsiveLayout';
import { HighlightedCodeText, RichMessageContent } from './RichMessageContent';
import { SafeModal, useRetainedModalValue } from './SafeModal';
import { TurnChangesCard } from './TurnChangesAndDiff';

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Renders Flow run outputs with automatic structured Table / JSON presentation
 * and a minimalist toggle back to raw Markdown when `outputMode` is structured.
 */
export function FlowStructuredResultView(props: {
  text: string;
  outputMode?: MobileFlowOutputMode;
  language: MobileLanguage;
}) {
  const { theme } = useMobileTheme();
  const [viewMode, setViewMode] = useState<'structured' | 'raw'>('structured');
  const parsed = parseStructuredFlowOutput(props.text, props.outputMode);

  if (!parsed) {
    return <RichMessageContent text={props.text} language={props.language} />;
  }

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.toggleRow}>
        <View style={[styles.toggleGroup, { backgroundColor: theme.colors.quiet }]}>
          {(
            [
              ['structured', parsed.kind === 'table' ? tMobile(props.language, 'mobile.flows.table') : 'JSON'],
              ['raw', tMobile(props.language, 'mobile.flows.raw')],
            ] as const
          ).map(([mode, label]) => {
            const active = viewMode === mode;
            return (
              <Pressable
                key={mode}
                onPress={() => setViewMode(mode)}
                style={[styles.togglePill, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.muted,
                    fontSize: 12,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {viewMode === 'raw' ? (
        <RichMessageContent text={props.text} language={props.language} />
      ) : parsed.kind === 'table' ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.tableFrame, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
        >
          <View>
            <View
              style={[styles.tableRow, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}
            >
              {parsed.columns.map((col) => (
                <Text
                  key={col}
                  style={[styles.tableCell, styles.tableHeadCell, { color: theme.colors.text }]}
                  numberOfLines={2}
                >
                  {col}
                </Text>
              ))}
            </View>
            {parsed.rows.map((row, rIdx) => (
              <View
                key={rIdx}
                style={[
                  styles.tableRow,
                  {
                    borderTopWidth: rIdx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                {parsed.columns.map((col) => (
                  <Text key={col} style={[styles.tableCell, { color: theme.colors.textSecondary }]} selectable>
                    {formatCellValue(row[col])}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.jsonFrame, { borderColor: theme.colors.border, backgroundColor: theme.colors.codeBg }]}
        >
          <HighlightedCodeText code={JSON.stringify(parsed.value, null, 2)} language="json" />
        </ScrollView>
      )}
    </View>
  );
}

/**
 * Flow definition, version snapshot inspection (`flows.version`), and workspace
 * turn-change review sheet.
 */
export function FlowDefinitionModal(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null;
  turnChanges: readonly MobileTurnChangeSetSummary[];
  onLoadVersion: (flowId: string, version: number) => Promise<MobileFlowSummary | null>;
  onOpenDiff: (changeSetId: string) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [versionSnapshot, setVersionSnapshot] = useState<MobileFlowSummary | null>(null);
  const [loadingVersion, setLoadingVersion] = useState(false);

  const flow = props.flow;
  const activeView = versionSnapshot ?? flow;
  const maxVersion = Math.max(1, flow?.version ?? 1);
  const versionChoices = Array.from({ length: Math.min(maxVersion, 6) }, (_, idx) => maxVersion - idx);

  useEffect(() => {
    if (!props.visible) {
      setSelectedVersion(null);
      setVersionSnapshot(null);
    }
  }, [props.visible]);

  async function pickVersion(ver: number) {
    if (!flow) return;
    setSelectedVersion(ver);
    if (ver === flow.version) {
      setVersionSnapshot(null);
      return;
    }
    setLoadingVersion(true);
    try {
      const snap = await props.onLoadVersion(flow.id, ver);
      setVersionSnapshot(snap);
    } catch {
      setVersionSnapshot(null);
    } finally {
      setLoadingVersion(false);
    }
  }

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <Pressable
        style={[styles.backdrop, adaptive.useCenteredModal ? { justifyContent: 'center', alignItems: 'center' } : null]}
        onPress={props.onClose}
      >
        <Pressable
          onPress={() => {}}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              width: adaptive.useCenteredModal ? adaptive.modalCardWidth : '100%',
            },
          ]}
        >
          <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
              {tMobile(props.language, 'mobile.flows.flowDefinitionVersions')}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={17} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={{ padding: 18, gap: 16 }} style={{ maxHeight: 520 }}>
            {versionChoices.length > 1 ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.versionSnapshots')}
                </Text>
                <View style={styles.chipRow}>
                  {versionChoices.map((ver) => {
                    const active = (selectedVersion ?? maxVersion) === ver;
                    return (
                      <Pressable
                        key={ver}
                        onPress={() => void pickVersion(ver)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                            borderColor: active ? theme.colors.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.accent : theme.colors.textSecondary,
                            fontSize: 12,
                            fontWeight: active ? '600' : '500',
                          }}
                        >
                          v{ver}
                          {ver === maxVersion ? tMobile(props.language, 'mobile.flows.latest') : ''}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {loadingVersion ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(props.language, 'mobile.flows.loadingVersionSnapshot')}
              </Text>
            ) : activeView ? (
              <>
                {activeView.goal ? (
                  <View style={{ gap: 4 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.goal2')}
                    </Text>
                    <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }}>{activeView.goal}</Text>
                  </View>
                ) : null}

                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.flows.outputFormat')}
                  </Text>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5 }}>
                    {(activeView.outputMode ?? 'markdown').toUpperCase()}
                    {activeView.output ? ` · ${activeView.output}` : ''}
                  </Text>
                </View>

                {activeView.steps && activeView.steps.length > 0 ? (
                  <View style={{ gap: 8 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.steps2', { count: activeView.steps.length })}
                    </Text>
                    {activeView.steps.map((step, idx) => (
                      <View
                        key={step.id}
                        style={[
                          styles.stepRow,
                          { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
                        ]}
                      >
                        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '700', width: 20 }}>
                          {idx + 1}.
                        </Text>
                        <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20, flex: 1 }}>
                          {step.instruction}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}

                {props.turnChanges.length > 0 ? (
                  <View style={{ gap: 8 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.workspaceChanges')}
                    </Text>
                    {props.turnChanges.slice(0, 5).map((cs) => (
                      <TurnChangesCard
                        key={cs.id}
                        summary={cs}
                        language={props.language}
                        onOpenDiff={(id) => {
                          props.onClose();
                          props.onOpenDiff(id);
                        }}
                      />
                    ))}
                  </View>
                ) : null}
              </>
            ) : null}
          </ScrollView>
        </Pressable>
      </Pressable>
    </SafeModal>
  );
}

/**
 * Schedule occurrences history modal consuming `schedules.occurrences`.
 */
export function ScheduleOccurrencesModal(props: {
  rule: MobileScheduleSummary | null;
  language: MobileLanguage;
  onLoadOccurrences: (scheduleId: string) => Promise<MobileScheduleOccurrence[]>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const [items, setItems] = useState<MobileScheduleOccurrence[]>([]);
  const [loading, setLoading] = useState(false);
  const [retainedRule, clearRetainedRule] = useRetainedModalValue(props.rule);

  useEffect(() => {
    if (!props.rule) return;
    let active = true;
    setLoading(true);
    void props
      .onLoadOccurrences(props.rule.id)
      .then((list) => {
        if (active) setItems(list);
      })
      .catch(() => {
        if (active) setItems([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [props.rule, props.onLoadOccurrences]);

  const statusTone = (status: MobileScheduleOccurrence['status']) => {
    if (status === 'claimed') return theme.colors.successFg;
    if (status === 'blocked' || status === 'missed') return theme.colors.dangerFg;
    return theme.colors.muted;
  };

  return (
    <SafeModal
      visible={Boolean(props.rule)}
      transparent
      animationType="fade"
      onRequestClose={props.onClose}
      onDismiss={clearRetainedRule}
    >
      <Pressable
        style={[styles.backdrop, adaptive.useCenteredModal ? { justifyContent: 'center', alignItems: 'center' } : null]}
        onPress={props.onClose}
      >
        <Pressable
          onPress={() => {}}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              width: adaptive.useCenteredModal ? adaptive.modalCardWidth : '100%',
            },
          ]}
        >
          <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
                {retainedRule?.name ?? ''}
              </Text>
              {retainedRule ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {formatRemoteScheduleHuman(retainedRule, props.language)}
                </Text>
              ) : null}
            </View>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={17} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={{ padding: 16, gap: 10 }} style={{ maxHeight: 420 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.recentTriggerHistory')}
            </Text>
            {loading ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13.5, paddingVertical: 16 }}>
                {tMobile(props.language, 'mobile.flows.loadingOccurrences')}
              </Text>
            ) : items.length === 0 ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13.5, paddingVertical: 16 }}>
                {tMobile(props.language, 'mobile.flows.noTriggerRecordsYet')}
              </Text>
            ) : (
              items.map((occ) => (
                <View
                  key={occ.id}
                  style={[
                    styles.occRow,
                    { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                      {occ.nominalLocal}
                    </Text>
                    {occ.reason || occ.runStatus ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                        {[occ.runStatus, occ.reason].filter(Boolean).join(' · ')}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={{ color: statusTone(occ.status), fontSize: 12, fontWeight: '600' }}>{occ.status}</Text>
                </View>
              ))
            )}
          </ScrollView>
        </Pressable>
      </Pressable>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  toggleRow: { flexDirection: 'row', alignItems: 'center' },
  toggleGroup: { flexDirection: 'row', borderRadius: 999, padding: 3, gap: 2 },
  togglePill: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 999 },
  tableFrame: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    overflow: 'hidden',
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  tableCell: {
    width: 144,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 12.5,
    lineHeight: 18,
  },
  tableHeadCell: {
    fontWeight: '600',
  },
  jsonFrame: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    overflow: 'hidden',
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  occRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
