import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import {
  FLOW_DEFAULT_LOOP_ITERATIONS,
  FLOW_MAX_LOOP_ITERATIONS,
  detectLoopEdges,
  parseFlowAnswerSpec,
  parseFlowCheck,
  resolveFlowGraph,
  type FlowBranch,
  type FlowEdge,
  type FlowGraphOp,
  type FlowGraphStep,
  type FlowStepExecutionState,
  type FlowStepKindShared,
} from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type { MobileFlowStepSummary, MobileFlowSummary } from '../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

const STEP_KIND_CHOICES: readonly FlowStepKindShared[] = [
  'instruction',
  'object_call',
  'flow_call',
  'tool',
  'condition',
  'approval',
];

function stepKindName(kind: FlowStepKindShared, lang: MobileLanguage): string {
  const zh = lang === 'zh-CN';
  switch (kind) {
    case 'object_call':
      return zh ? '调用 BOT' : 'BOT';
    case 'flow_call':
      return zh ? '子 Flow' : 'Sub-Flow';
    case 'tool':
      return zh ? '工具' : 'Tool';
    case 'condition':
      return zh ? '条件判断' : 'Condition';
    case 'approval':
      return zh ? '人工审批' : 'Approval';
    default:
      return zh ? '指令步骤' : 'Step';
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
  const zh = props.language === 'zh-CN';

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
      setErrorText(zh ? '执行指令不能为空' : 'Step instruction is required.');
      return;
    }
    if (parsedSpec.problems.length > 0) {
      setErrorText(parsedSpec.problems[0]!.message);
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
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
      setErrorText(zh ? '至少保留一个步骤节点' : 'At least one step must remain.');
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
                {zh ? '从此节点运行' : 'Run from here'}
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
                {zh ? '单步调试' : 'Run solo'}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Latest Step Execution Result */}
        {props.stepState ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {zh ? '最近一次节点输出' : 'Latest step output'}
            </Text>
            {props.stepState.error ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.dangerBg }]}>
                <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }}>{props.stepState.error}</Text>
              </View>
            ) : null}
            {props.stepState.output ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
                <Text style={{ color: theme.colors.codeText, fontSize: 12, lineHeight: 18 }}>
                  {props.stepState.output}
                </Text>
              </View>
            ) : null}
            {props.stepState.typedAnswer ? (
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
              {zh ? '节点名称' : 'Node title'}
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
              {zh ? '节点类型' : 'Node kind'}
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
              {zh ? '执行指令（支持 {{字段}} 模板）' : 'Instruction (supports {{field}})'}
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
                {zh ? '目标 BOT' : 'Target BOT'}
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
                {zh ? '目标子 Flow' : 'Target Sub-Flow'}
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
                {zh ? '工具名称' : 'Tool name'}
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
                  ? zh
                    ? '条件规则 · 零 Token 确定性求值'
                    : 'Condition · Deterministic (0 tokens)'
                  : zh
                    ? '条件规则（如 score >= 80 and ok = true）'
                    : 'Condition rule (e.g. score >= 80)'}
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
                {zh ? '审批提示文案' : 'Approval prompt'}
              </Text>
              <TextInput
                editable={props.canEdit}
                multiline
                value={approvalPrompt}
                onChangeText={setApprovalPrompt}
                placeholder={zh ? '确认继续执行 {{title}}？' : 'Approve continuing with {{title}}?'}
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

          {kind !== 'condition' && kind !== 'approval' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {zh ? '强类型输出字段（可选，每行一个）' : 'Typed output fields (optional)'}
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
                {zh ? `循环上限次数：${maxIterations}` : `Max loop iterations: ${maxIterations}`}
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
              {zh ? '必填步骤' : 'Required step'}
            </Text>
            <Switch value={required} disabled={!props.canEdit} onValueChange={setRequired} />
          </View>
        </View>

        {/* Touch-friendly Outgoing Edges Configuration */}
        {props.canEdit && otherSteps.length > 0 ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {isBranching
                ? zh
                  ? '分支连线（点选连接或取消）'
                  : 'Branch connections (tap to toggle)'
                : zh
                  ? '下游连线（点选连接或取消）'
                  : 'Next step connections (tap to toggle)'}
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
                    {branch === 'yes' ? (zh ? '是 (Yes) →' : 'Yes →') : zh ? '否 (No) →' : 'No →'}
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
                  {confirmDelete ? (zh ? '确认删除' : 'Confirm delete') : zh ? '删除节点' : 'Delete'}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              disabled={busy}
              onPress={() => void handleSaveNode()}
              style={[styles.saveBtn, { backgroundColor: theme.colors.action }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                {busy ? (zh ? '保存中…' : 'Saving…') : zh ? '保存节点' : 'Save node'}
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
