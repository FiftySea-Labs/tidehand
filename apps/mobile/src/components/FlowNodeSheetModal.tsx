import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import {
  FLOW_DEFAULT_LOOP_ITERATIONS,
  FLOW_MAP_DEFAULT_CONCURRENCY,
  FLOW_MAP_DEFAULT_MAX_ITEMS,
  FLOW_MAP_MAX_CONCURRENCY,
  FLOW_MAP_MAX_ITEM_RETRIES,
  FLOW_MAP_MAX_ITEMS,
  FLOW_MAP_MIN_CONCURRENCY,
  FLOW_MAX_LOOP_ITERATIONS,
  detectLoopEdges,
  parseFlowAnswerSpec,
  parseFlowCheck,
  resolveFlowGraph,
  type FlowBranch,
  type FlowEdge,
  type FlowGraphOp,
  type FlowGraphStep,
  type FlowMapErrorPolicy,
  type FlowMapSource,
  type FlowStepExecutionState,
  type FlowStepKindShared,
} from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type { MobileFlowStepSummary, MobileFlowSummary } from '../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { FlowMapProgressSection } from './FlowMapProgressSection';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

const STEP_KIND_CHOICES: readonly FlowStepKindShared[] = [
  'instruction',
  'object_call',
  'flow_call',
  'tool',
  'condition',
  'approval',
  'map',
];

function stepKindName(kind: FlowStepKindShared, lang: MobileLanguage): string {
  switch (kind) {
    case 'object_call':
      return tMobile(lang, 'mobile.flows.bot');
    case 'flow_call':
      return tMobile(lang, 'mobile.flows.subFlow2');
    case 'tool':
      return tMobile(lang, 'mobile.flows.tool');
    case 'condition':
      return tMobile(lang, 'mobile.flows.condition');
    case 'approval':
      return tMobile(lang, 'mobile.flows.approval3');
    case 'map':
      return tMobile(lang, 'mobile.flows.batchMap');
    default:
      return tMobile(lang, 'mobile.flows.step5');
  }
}

/**
 * Touch-friendly Bottom Sheet for inspecting and editing a selected Visual Flow DAG node.
 * Supports one-tap `Run from here` / `Run solo`, live step output & typed JSON inspection,
 * inline editing of all 6 node kinds, and tap-to-wire outgoing edges via atomic `flows.applyOps`.
 */
export function FlowNodeSheetModal(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null;
  step: MobileFlowStepSummary | null;
  stepState?: FlowStepExecutionState;
  bots: readonly MobileBotSummary[];
  flows: readonly MobileFlowSummary[];
  canRun: boolean;
  canEdit: boolean;
  onRunFromStep: (stepId: string) => void;
  onRunSoloStep: (stepId: string) => void;
  onApplyOps: (ops: readonly FlowGraphOp[]) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();

  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<FlowStepKindShared>('instruction');
  const [instruction, setInstruction] = useState('');
  const [required, setRequired] = useState(true);
  const [targetBotId, setTargetBotId] = useState('');
  const [targetFlowId, setTargetFlowId] = useState('');
  const [toolName, setToolName] = useState('');
  const [conditionExpr, setConditionExpr] = useState('');
  const [approvalPrompt, setApprovalPrompt] = useState('');
  const [answerSpec, setAnswerSpec] = useState('');
  const [maxIterations, setMaxIterations] = useState(FLOW_DEFAULT_LOOP_ITERATIONS);
  const [mapSourceKind, setMapSourceKind] = useState<FlowMapSource['kind']>('upstream_array');
  const [mapGlob, setMapGlob] = useState('**/*.md');
  const [mapBaseDir, setMapBaseDir] = useState('');
  const [mapField, setMapField] = useState('');
  const [mapFromStepId, setMapFromStepId] = useState('');
  const [mapConcurrency, setMapConcurrency] = useState(FLOW_MAP_DEFAULT_CONCURRENCY);
  const [mapMaxItemsText, setMapMaxItemsText] = useState(String(FLOW_MAP_DEFAULT_MAX_ITEMS));
  const [mapErrorPolicy, setMapErrorPolicy] = useState<FlowMapErrorPolicy>('continue_on_error');
  const [mapItemRetries, setMapItemRetries] = useState(0);
  const [mapOutputKey, setMapOutputKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const step = props.step;
  const flow = props.flow;

  useEffect(() => {
    if (!props.visible || !step) return;
    setTitle(step.title ?? '');
    setKind(step.kind ?? 'instruction');
    setInstruction(step.instruction ?? '');
    setRequired(step.required !== false);
    setTargetBotId(step.targetBotId ?? '');
    setTargetFlowId(step.targetFlowId ?? '');
    setToolName(step.toolName ?? '');
    setConditionExpr(step.conditionExpr ?? '');
    setApprovalPrompt(step.approvalPrompt ?? '');
    setAnswerSpec(step.answerSpec ?? '');
    setMaxIterations(step.maxIterations ?? FLOW_DEFAULT_LOOP_ITERATIONS);
    const src = step.mapSource;
    setMapSourceKind(src?.kind ?? 'upstream_array');
    setMapGlob(src?.kind === 'project_glob' ? src.glob : '**/*.md');
    setMapBaseDir(src?.kind === 'project_glob' ? (src.baseDir ?? '') : '');
    setMapField(src?.kind === 'upstream_array' ? (src.field ?? '') : '');
    setMapFromStepId(src?.kind === 'upstream_array' ? (src.fromStepId ?? '') : '');
    setMapConcurrency(step.mapConcurrency ?? FLOW_MAP_DEFAULT_CONCURRENCY);
    setMapMaxItemsText(String(step.mapMaxItems ?? FLOW_MAP_DEFAULT_MAX_ITEMS));
    setMapErrorPolicy(step.mapErrorPolicy ?? 'continue_on_error');
    setMapItemRetries(step.mapItemRetries ?? 0);
    setMapOutputKey(step.mapOutputKey ?? '');
    setConfirmDelete(false);
    setErrorText(null);
  }, [props.visible, step]);

  const resolvedGraph = useMemo(() => {
    if (!flow) return { steps: [] as FlowGraphStep[], edges: [] as FlowEdge[], loopIds: new Set<string>() };
    const rawSteps: FlowGraphStep[] = (flow.steps ?? []).map((s) => ({
      id: s.id,
      title: s.title,
      instruction: s.instruction,
      required: s.required !== false,
      kind: s.kind ?? 'instruction',
      onTrueStepId: s.onTrueStepId,
      onFalseStepId: s.onFalseStepId,
      position: s.position,
    }));
    const resolved = resolveFlowGraph(rawSteps, flow.edges);
    return { ...resolved, loopIds: detectLoopEdges(resolved.steps, resolved.edges) };
  }, [flow]);

  const outgoingEdges = useMemo(() => {
    if (!step) return [] as FlowEdge[];
    return resolvedGraph.edges.filter((e) => e.from === step.id);
  }, [resolvedGraph.edges, step]);

  const isLoopTarget = useMemo(() => {
    if (!step) return false;
    return resolvedGraph.edges.some((e) => resolvedGraph.loopIds.has(e.id) && e.to === step.id);
  }, [resolvedGraph, step]);

  const parsedSpec = useMemo(() => parseFlowAnswerSpec(answerSpec), [answerSpec]);
  const deterministicCheck = useMemo(
    () => (kind === 'condition' ? parseFlowCheck(conditionExpr) : null),
    [kind, conditionExpr],
  );

  const isBranching = kind === 'condition' || kind === 'approval';
  const otherSteps = useMemo(() => (flow?.steps ?? []).filter((s) => s.id !== step?.id), [flow?.steps, step?.id]);

  async function handleSaveNode() {
    if (!step || !props.canEdit || busy) return;
    if (!instruction.trim()) {
      setErrorText(tMobile(props.language, 'mobile.flows.stepInstructionIsRequired'));
      return;
    }
    if (parsedSpec.problems.length > 0) {
      setErrorText(parsedSpec.problems[0]!.message);
      return;
    }
    if (kind === 'map') {
      if (mapSourceKind === 'project_glob') {
        const g = mapGlob.trim() || '**/*.md';
        if (g.includes('..') || g.startsWith('/') || g.startsWith('\\')) {
          setErrorText(tMobile(props.language, 'mobile.flows.mapGlobInvalid'));
          return;
        }
        const bd = mapBaseDir.trim();
        if (bd && (bd.includes('..') || bd.startsWith('/') || bd.startsWith('\\'))) {
          setErrorText(tMobile(props.language, 'mobile.flows.mapBaseDirInvalid'));
          return;
        }
      }
      const parsedMax = Number.parseInt(mapMaxItemsText.trim(), 10);
      if (mapMaxItemsText.trim() && (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > FLOW_MAP_MAX_ITEMS)) {
        setErrorText(tMobile(props.language, 'mobile.flows.mapMaxItemsInvalid', { max: FLOW_MAP_MAX_ITEMS }));
        return;
      }
      const ok = mapOutputKey.trim();
      if (ok && !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(ok)) {
        setErrorText(tMobile(props.language, 'mobile.flows.mapOutputKeyInvalid'));
        return;
      }
    }
    setBusy(true);
    setErrorText(null);
    try {
      const parsedMaxItems = Number.parseInt(mapMaxItemsText.trim(), 10);
      const boundedMaxItems = Number.isInteger(parsedMaxItems)
        ? Math.max(1, Math.min(FLOW_MAP_MAX_ITEMS, parsedMaxItems))
        : FLOW_MAP_DEFAULT_MAX_ITEMS;
      const nextMapSource: FlowMapSource | undefined =
        kind === 'map'
          ? mapSourceKind === 'project_glob'
            ? {
                kind: 'project_glob',
                glob: mapGlob.trim() || '**/*.md',
                ...(mapBaseDir.trim() ? { baseDir: mapBaseDir.trim() } : {}),
              }
            : {
                kind: 'upstream_array',
                ...(mapField.trim() ? { field: mapField.trim() } : {}),
                ...(mapFromStepId.trim() ? { fromStepId: mapFromStepId.trim() } : {}),
              }
          : undefined;
      const patch: Partial<Omit<FlowGraphStep, 'id'>> = {
        title: title.trim() || undefined,
        kind,
        instruction: instruction.trim(),
        required,
        targetBotId: kind === 'object_call' ? targetBotId || undefined : undefined,
        targetFlowId: kind === 'flow_call' ? targetFlowId || undefined : undefined,
        toolName: kind === 'tool' ? toolName.trim() || undefined : undefined,
        conditionExpr: kind === 'condition' ? conditionExpr.trim() || undefined : undefined,
        approvalPrompt: kind === 'approval' ? approvalPrompt.trim() || undefined : undefined,
        answerSpec: kind !== 'condition' && kind !== 'approval' ? answerSpec.trim() || undefined : undefined,
        mapSource: nextMapSource,
        mapConcurrency: kind === 'map' ? mapConcurrency : undefined,
        mapMaxItems: kind === 'map' ? boundedMaxItems : undefined,
        mapErrorPolicy: kind === 'map' ? mapErrorPolicy : undefined,
        mapItemRetries: kind === 'map' ? mapItemRetries : undefined,
        mapOutputKey: kind === 'map' ? mapOutputKey.trim() || undefined : undefined,
        ...(isLoopTarget ? { maxIterations } : {}),
      };
      await props.onApplyOps([{ op: 'update', stepId: step.id, patch }]);
      props.onClose();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleConnection(targetId: string, branch?: FlowBranch) {
    if (!step || !props.canEdit || busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      const existing = outgoingEdges.find((e) => e.to === targetId && (e.branch ?? undefined) === branch);
      if (existing) {
        await props.onApplyOps([{ op: 'disconnect', edgeId: existing.id }]);
      } else {
        await props.onApplyOps([{ op: 'connect', from: step.id, to: targetId, ...(branch ? { branch } : {}) }]);
      }
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteNode() {
    if (!step || !flow || !props.canEdit || busy) return;
    if ((flow.steps?.length ?? 0) <= 1) {
      setErrorText(tMobile(props.language, 'mobile.flows.atLeastOneStepMust'));
      return;
    }
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await props.onApplyOps([{ op: 'remove', stepId: step.id }]);
      props.onClose();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  if (!step || !flow) return null;

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
            {step.title?.trim() || step.id}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {`${stepKindName(kind, props.language)} · ${step.id}`}
          </Text>
        </View>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={18} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {errorText ? (
          <View style={[styles.notice, { backgroundColor: theme.colors.dangerBg }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
          </View>
        ) : null}

        {/* Quick Run Controls */}
        {props.canRun && !flow.paused ? (
          <View style={styles.runRow}>
            <Pressable
              onPress={() => {
                props.onClose();
                props.onRunFromStep(step.id);
              }}
              style={[styles.runPrimaryBtn, { backgroundColor: theme.colors.action }]}
            >
              <Reicon name="play" color={theme.colors.onAction} size={14} boxSize={18} />
              <Text style={{ color: theme.colors.onAction, fontSize: 13, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.runFromHere')}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                props.onClose();
                props.onRunSoloStep(step.id);
              }}
              style={[
                styles.runSoftBtn,
                { backgroundColor: theme.colors.quiet, borderColor: theme.colors.fieldBorder },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.runSolo')}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Latest Step Execution Result */}
        {props.stepState ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.latestStepOutput')}
            </Text>
            {props.stepState.mapProgress ? (
              <FlowMapProgressSection progress={props.stepState.mapProgress} language={props.language} />
            ) : null}
            {props.stepState.error ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.dangerBg }]}>
                <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }}>{props.stepState.error}</Text>
              </View>
            ) : null}
            {props.stepState.output && !props.stepState.mapProgress ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
                <Text style={{ color: theme.colors.codeText, fontSize: 12, lineHeight: 18 }}>
                  {props.stepState.output}
                </Text>
              </View>
            ) : null}
            {props.stepState.typedAnswer && !props.stepState.mapProgress ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
                <Text
                  style={{
                    color: theme.colors.codeText,
                    fontFamily: theme.typography.fontMono,
                    fontSize: 11.5,
                    lineHeight: 17,
                  }}
                >
                  {JSON.stringify(props.stepState.typedAnswer, null, 2)}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Node Properties Editor (Owner editable / Member read-only) */}
        <View style={{ gap: 12 }}>
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.nodeTitle')}
            </Text>
            <TextInput
              editable={props.canEdit}
              value={title}
              onChangeText={setTitle}
              placeholder={step.id}
              placeholderTextColor={theme.colors.muted}
              style={[
                styles.input,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.fieldBorder,
                  color: theme.colors.text,
                },
              ]}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.nodeKind')}
            </Text>
            <View style={styles.chipRow}>
              {STEP_KIND_CHOICES.map((choice) => {
                const active = kind === choice;
                return (
                  <Pressable
                    key={choice}
                    disabled={!props.canEdit}
                    onPress={() => setKind(choice)}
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
                      {stepKindName(choice, props.language)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.instructionSupportsTemplate', { token: '{{field}}' })}
            </Text>
            <TextInput
              editable={props.canEdit}
              multiline
              value={instruction}
              onChangeText={setInstruction}
              placeholderTextColor={theme.colors.muted}
              style={[
                styles.input,
                styles.multiline,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.fieldBorder,
                  color: theme.colors.text,
                },
              ]}
            />
          </View>

          {kind === 'object_call' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.targetBot')}
              </Text>
              <View style={styles.chipRow}>
                {props.bots.map((bot) => {
                  const active = targetBotId === bot.id;
                  return (
                    <Pressable
                      key={bot.id}
                      disabled={!props.canEdit}
                      onPress={() => setTargetBotId(active ? '' : bot.id)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>
                        {bot.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {kind === 'flow_call' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.targetSubFlow')}
              </Text>
              <View style={styles.chipRow}>
                {props.flows
                  .filter((f) => f.id !== flow.id)
                  .map((sub) => {
                    const active = targetFlowId === sub.id;
                    return (
                      <Pressable
                        key={sub.id}
                        disabled={!props.canEdit}
                        onPress={() => setTargetFlowId(active ? '' : sub.id)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                            borderColor: active ? theme.colors.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>
                          {sub.name}
                        </Text>
                      </Pressable>
                    );
                  })}
              </View>
            </View>
          ) : null}

          {kind === 'tool' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.toolName')}
              </Text>
              <TextInput
                editable={props.canEdit}
                value={toolName}
                onChangeText={setToolName}
                placeholder="web_search / docs_make_xlsx"
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {kind === 'condition' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {deterministicCheck
                  ? tMobile(props.language, 'mobile.flows.conditionDeterministic0Tokens')
                  : tMobile(props.language, 'mobile.flows.conditionRuleEGScore')}
              </Text>
              <TextInput
                editable={props.canEdit}
                value={conditionExpr}
                onChangeText={setConditionExpr}
                placeholder="score >= 80 and ready = true"
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontMono,
                  },
                ]}
              />
            </View>
          ) : null}

          {kind === 'approval' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.approvalPrompt')}
              </Text>
              <TextInput
                editable={props.canEdit}
                multiline
                value={approvalPrompt}
                onChangeText={setApprovalPrompt}
                placeholder={tMobile(props.language, 'mobile.flows.approvalPromptPlaceholder', { token: '{{title}}' })}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  styles.multiline,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {kind === 'map' ? (
            <View style={{ gap: 10 }}>
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.mapSourceKind')}
                </Text>
                <View style={styles.chipRow}>
                  {(['project_glob', 'upstream_array'] as const).map((srcKind) => {
                    const active = mapSourceKind === srcKind;
                    return (
                      <Pressable
                        key={srcKind}
                        disabled={!props.canEdit}
                        onPress={() => setMapSourceKind(srcKind)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                            borderColor: active ? theme.colors.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>
                          {srcKind === 'project_glob'
                            ? tMobile(props.language, 'mobile.flows.mapSourceProjectGlob')
                            : tMobile(props.language, 'mobile.flows.mapSourceUpstreamArray')}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {mapSourceKind === 'project_glob' ? (
                <>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.mapSourceGlob')}
                    </Text>
                    <TextInput
                      editable={props.canEdit}
                      value={mapGlob}
                      onChangeText={setMapGlob}
                      placeholder="**/*.pdf"
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.fieldBorder,
                          color: theme.colors.text,
                          fontFamily: theme.typography.fontMono,
                        },
                      ]}
                    />
                  </View>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.mapSourceBaseDir')}
                    </Text>
                    <TextInput
                      editable={props.canEdit}
                      value={mapBaseDir}
                      onChangeText={setMapBaseDir}
                      placeholder="01-Papers"
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.fieldBorder,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                  </View>
                </>
              ) : (
                <>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.mapSourceField')}
                    </Text>
                    <TextInput
                      editable={props.canEdit}
                      value={mapField}
                      onChangeText={setMapField}
                      placeholder="items"
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.fieldBorder,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                  </View>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.mapSourceFromStep')}
                    </Text>
                    <TextInput
                      editable={props.canEdit}
                      value={mapFromStepId}
                      onChangeText={setMapFromStepId}
                      placeholder="step_1"
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.fieldBorder,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                  </View>
                </>
              )}

              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.mapConcurrency')}
                </Text>
                <View style={styles.chipRow}>
                  {Array.from(
                    { length: FLOW_MAP_MAX_CONCURRENCY - FLOW_MAP_MIN_CONCURRENCY + 1 },
                    (_, i) => FLOW_MAP_MIN_CONCURRENCY + i,
                  ).map((n) => {
                    const active = mapConcurrency === n;
                    return (
                      <Pressable
                        key={`conc-${n}`}
                        disabled={!props.canEdit}
                        onPress={() => setMapConcurrency(n)}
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
                            color: active ? theme.colors.accent : theme.colors.text,
                            fontSize: 12,
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {`×${n}`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.mapMaxItems')}
                </Text>
                <TextInput
                  editable={props.canEdit}
                  keyboardType="number-pad"
                  value={mapMaxItemsText}
                  onChangeText={setMapMaxItemsText}
                  placeholder="50"
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.fieldBorder,
                      color: theme.colors.text,
                    },
                  ]}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.mapErrorPolicy')}
                </Text>
                <View style={styles.chipRow}>
                  {(['continue_on_error', 'fail_fast'] as const).map((policy) => {
                    const active = mapErrorPolicy === policy;
                    return (
                      <Pressable
                        key={policy}
                        disabled={!props.canEdit}
                        onPress={() => setMapErrorPolicy(policy)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                            borderColor: active ? theme.colors.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>
                          {policy === 'continue_on_error'
                            ? tMobile(props.language, 'mobile.flows.mapErrorContinue')
                            : tMobile(props.language, 'mobile.flows.mapErrorFailFast')}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.mapItemRetries')}
                </Text>
                <View style={styles.chipRow}>
                  {Array.from({ length: FLOW_MAP_MAX_ITEM_RETRIES + 1 }, (_, i) => i).map((r) => {
                    const active = mapItemRetries === r;
                    return (
                      <Pressable
                        key={`retry-${r}`}
                        disabled={!props.canEdit}
                        onPress={() => setMapItemRetries(r)}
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
                            color: active ? theme.colors.accent : theme.colors.text,
                            fontSize: 12,
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {String(r)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.mapOutputKey')}
                </Text>
                <TextInput
                  editable={props.canEdit}
                  value={mapOutputKey}
                  onChangeText={setMapOutputKey}
                  placeholder={`${step.id}_items`}
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.fieldBorder,
                      color: theme.colors.text,
                    },
                  ]}
                />
              </View>
            </View>
          ) : null}

          {kind !== 'condition' && kind !== 'approval' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.typedOutputFieldsOptional')}
              </Text>
              <TextInput
                editable={props.canEdit}
                multiline
                value={answerSpec}
                onChangeText={setAnswerSpec}
                placeholder={'score: integer\nseverity: low | medium | high'}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  styles.multiline,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontMono,
                  },
                ]}
              />
              {parsedSpec.problems.length > 0 ? (
                <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5 }}>{parsedSpec.problems[0]!.message}</Text>
              ) : null}
            </View>
          ) : null}

          {isLoopTarget ? (
            <View style={styles.switchRow}>
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.flows.maxLoopIterations', { maxIterations })}
              </Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  disabled={!props.canEdit || maxIterations <= 1}
                  onPress={() => setMaxIterations((v) => Math.max(1, v - 1))}
                  style={[styles.stepBtn, { backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={{ color: theme.colors.text, fontWeight: '700' }}>−</Text>
                </Pressable>
                <Pressable
                  disabled={!props.canEdit || maxIterations >= FLOW_MAX_LOOP_ITERATIONS}
                  onPress={() => setMaxIterations((v) => Math.min(FLOW_MAX_LOOP_ITERATIONS, v + 1))}
                  style={[styles.stepBtn, { backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={{ color: theme.colors.text, fontWeight: '700' }}>+</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          <View style={styles.switchRow}>
            <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.flows.requiredStep')}
            </Text>
            <Switch value={required} disabled={!props.canEdit} onValueChange={setRequired} />
          </View>
        </View>

        {/* Touch-friendly Outgoing Edges Configuration */}
        {props.canEdit && otherSteps.length > 0 ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {isBranching
                ? tMobile(props.language, 'mobile.flows.branchConnectionsTapToToggle')
                : tMobile(props.language, 'mobile.flows.nextStepConnectionsTapTo')}
            </Text>
            {isBranching ? (
              (['yes', 'no'] as const).map((branch) => (
                <View key={branch} style={{ gap: 6 }}>
                  <Text
                    style={{
                      color: branch === 'yes' ? theme.colors.successFg : theme.colors.warningFg,
                      fontSize: 11.5,
                      fontWeight: '600',
                    }}
                  >
                    {branch === 'yes'
                      ? tMobile(props.language, 'mobile.flows.yes')
                      : tMobile(props.language, 'mobile.flows.no')}
                  </Text>
                  <View style={styles.chipRow}>
                    {otherSteps.map((target) => {
                      const connected = outgoingEdges.some((e) => e.to === target.id && e.branch === branch);
                      return (
                        <Pressable
                          key={`${branch}-${target.id}`}
                          disabled={busy}
                          onPress={() => void handleToggleConnection(target.id, branch)}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: connected ? theme.colors.selected : theme.colors.quiet,
                              borderColor: connected
                                ? branch === 'yes'
                                  ? theme.colors.success
                                  : theme.colors.warning
                                : 'transparent',
                            },
                          ]}
                        >
                          <Text style={{ color: theme.colors.text, fontSize: 12 }}>
                            {target.title?.trim() || target.id}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ))
            ) : (
              <View style={styles.chipRow}>
                {otherSteps.map((target) => {
                  const connected = outgoingEdges.some((e) => e.to === target.id && !e.branch);
                  return (
                    <Pressable
                      key={target.id}
                      disabled={busy}
                      onPress={() => void handleToggleConnection(target.id)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: connected ? theme.colors.selected : theme.colors.quiet,
                          borderColor: connected ? theme.colors.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text style={{ color: connected ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>
                        {target.title?.trim() || target.id}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        ) : null}

        {/* Footer Save / Delete Actions */}
        {props.canEdit ? (
          <View style={styles.footerRow}>
            {(flow.steps?.length ?? 0) > 1 ? (
              <Pressable
                disabled={busy}
                onPress={() => void handleDeleteNode()}
                style={[styles.deleteBtn, { backgroundColor: theme.colors.dangerBg }]}
              >
                <Text style={{ color: theme.colors.dangerFg, fontSize: 13, fontWeight: '600' }}>
                  {confirmDelete
                    ? tMobile(props.language, 'mobile.flows.confirmDelete')
                    : tMobile(props.language, 'mobile.flows.delete')}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              disabled={busy}
              onPress={() => void handleSaveNode()}
              style={[styles.saveBtn, { backgroundColor: theme.colors.action }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                {busy
                  ? tMobile(props.language, 'mobile.flows.saving')
                  : tMobile(props.language, 'mobile.flows.saveNode')}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: 1,
    gap: 12,
  },
  body: {
    padding: 18,
    gap: 16,
  },
  notice: {
    padding: 12,
    borderRadius: 12,
  },
  runRow: {
    flexDirection: 'row',
    gap: 10,
  },
  runPrimaryBtn: {
    flex: 1,
    height: 40,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  runSoftBtn: {
    flex: 1,
    height: 40,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  codeBox: {
    padding: 12,
    borderRadius: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13.5,
  },
  multiline: {
    minHeight: 76,
    textAlignVertical: 'top',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  stepBtn: {
    width: 32,
    height: 32,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    paddingTop: 8,
  },
  deleteBtn: {
    height: 42,
    paddingHorizontal: 16,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveBtn: {
    flex: 1,
    height: 42,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
