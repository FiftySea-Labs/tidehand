import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import {
  FLOW_DEFAULT_LOOP_ITERATIONS,
  FLOW_MAX_LOOP_ITERATIONS,
  parseFlowAnswerSpec,
  parseFlowCheck,
  type FlowStepExecutionState,
  type FlowStepKindShared,
} from '../../../../shared/flow-graph';
import { createHostQuery } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Field, IconButton } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { SelectField, SwitchControl } from '../../../ui/live';
import type { Bot } from '../../bots/live-types';
import type { Flow, FlowStep } from '../live-types';

/**
 * Right-rail selected-node editor rendered inside FlowInspector when a node
 * is selected on the Visual Flow Canvas. Edits propagate cleanly via `onChange`
 * without modal popups or nested cards.
 */
export function FlowNodeInspector(props: {
  flow: Flow;
  step: FlowStep;
  isLoopTarget: boolean;
  stepState?: FlowStepExecutionState;
  readOnly?: boolean;
  onBack: () => void;
  onChange: (patch: Partial<FlowStep>, targetStepId?: string) => void;
  onDelete: () => void;
  onRunFromHere: () => void;
  onRunSolo: () => void;
}) {
  const { tr } = usePreferences();
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}), false);
  const flows = createHostQuery<Flow[]>('flows.list', () => ({}), false);

  const [title, setTitle] = createSignal(props.step.title ?? '');
  const [instruction, setInstruction] = createSignal(props.step.instruction);
  const [conditionExpr, setConditionExpr] = createSignal(props.step.conditionExpr ?? '');
  const [approvalPrompt, setApprovalPrompt] = createSignal(props.step.approvalPrompt ?? '');
  const [answerSpec, setAnswerSpec] = createSignal(props.step.answerSpec ?? '');
  const [toolName, setToolName] = createSignal(props.step.toolName ?? '');

  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingPatch: Partial<FlowStep> | null = null;
  let pendingStepId: string | undefined;
  const [hasPending, setHasPending] = createSignal(false);

  function flushPendingPatch() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (pendingPatch) {
      const next = pendingPatch;
      const targetId = pendingStepId;
      pendingPatch = null;
      pendingStepId = undefined;
      setHasPending(false);
      props.onChange(next, targetId);
    }
  }

  function queueTextPatch(patch: Partial<FlowStep>) {
    pendingPatch = { ...(pendingPatch ?? {}), ...patch };
    pendingStepId = props.step.id;
    setHasPending(true);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      flushPendingPatch();
    }, 260);
  }

  createEffect(
    () => ({
      id: props.step.id,
      version: props.flow.version,
      title: props.step.title ?? '',
      instruction: props.step.instruction,
      conditionExpr: props.step.conditionExpr ?? '',
      approvalPrompt: props.step.approvalPrompt ?? '',
      answerSpec: props.step.answerSpec ?? '',
      toolName: props.step.toolName ?? '',
    }),
    (next, prev) => {
      if (prev && prev.id !== next.id) {
        // Flush any unblurred pending edits back to the previous step ID before loading the new node.
        flushPendingPatch();
      } else if (hasPending()) {
        return;
      }
      setTitle(next.title);
      setInstruction(next.instruction);
      setConditionExpr(next.conditionExpr);
      setApprovalPrompt(next.approvalPrompt);
      setAnswerSpec(next.answerSpec);
      setToolName(next.toolName);
    },
  );

  onCleanup(() => {
    flushPendingPatch();
  });

  const kind = (): FlowStepKindShared => props.step.kind ?? 'instruction';
  const parsedSpec = createMemo(() => parseFlowAnswerSpec(answerSpec()));
  const deterministicCheck = createMemo(() =>
    kind() === 'condition' ? parseFlowCheck(conditionExpr()) !== null : false,
  );

  const botOptions = () => (bots.data() ?? []).filter((b) => !b.archived).map((b) => ({ value: b.id, label: b.name }));

  const flowOptions = () =>
    (flows.data() ?? [])
      .filter((f) => !f.archived && f.id !== props.flow.id)
      .map((f) => ({ value: f.id, label: f.name }));

  const kindOptions = () => [
    { value: 'instruction', label: tr('Instruction / LLM', '指令 / 模型步骤') },
    { value: 'object_call', label: tr('Call BOT', '调用 BOT') },
    { value: 'tool', label: tr('Tool Step', '调用工具') },
    { value: 'condition', label: tr('Condition Branch', '条件分支') },
    { value: 'approval', label: tr('Human Approval', '人工审批节点') },
    { value: 'flow_call', label: tr('Sub-Flow', '调用子 Flow') },
  ];

  return (
    <div class="flow-node-inspector">
      <div class="flow-node-inspector-head">
        <button
          type="button"
          class="text-link"
          onClick={() => {
            flushPendingPatch();
            props.onBack();
          }}
        >
          <Icon name="back" />
          <span>{tr('Flow overview', '返回流程概览')}</span>
        </button>
        <Show when={!props.readOnly && props.flow.steps.length > 1}>
          <IconButton
            icon="trash"
            label={tr('Delete step', '删除节点')}
            onClick={() => {
              if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = undefined;
              }
              pendingPatch = null;
              pendingStepId = undefined;
              setHasPending(false);
              props.onDelete();
            }}
          />
        </Show>
      </div>

      <div class="flow-node-inspector-actions">
        <Action
          icon="play"
          disabled={props.flow.archived}
          onClick={() => {
            flushPendingPatch();
            props.onRunFromHere();
          }}
        >
          {tr('Run from here', '从此节点重跑')}
        </Action>
        <Action
          icon="sparkles"
          disabled={props.flow.archived}
          onClick={() => {
            flushPendingPatch();
            props.onRunSolo();
          }}
        >
          {tr('Run solo', '单步试跑')}
        </Action>
      </div>

      <Field
        label={tr('Title', '节点标题')}
        value={title()}
        placeholder={props.step.id}
        onInput={(val) => {
          setTitle(val);
          queueTextPatch({ title: val.trim() || undefined });
        }}
        onBlur={flushPendingPatch}
      />

      <SelectField
        label={tr('Node type', '节点类型')}
        value={kind()}
        items={kindOptions()}
        onChange={(nextKind) => {
          if (!props.readOnly) {
            flushPendingPatch();
            props.onChange({ kind: nextKind as FlowStepKindShared });
          }
        }}
      />

      <Field
        label={tr('Instruction (supports {{field}})', '执行指令（支持 {{字段}} 模板）')}
        multiline
        value={instruction()}
        onInput={(val) => {
          setInstruction(val);
          if (val.trim()) queueTextPatch({ instruction: val });
        }}
        onBlur={flushPendingPatch}
      />

      <Show when={kind() === 'object_call'}>
        <SelectField
          label={tr('Target BOT', '目标 BOT')}
          value={props.step.targetBotId ?? ''}
          items={[{ value: '', label: tr('Select a BOT…', '选择 BOT…') }, ...botOptions()]}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({ targetBotId: val || undefined });
            }
          }}
        />
      </Show>

      <Show when={kind() === 'flow_call'}>
        <SelectField
          label={tr('Target Sub-Flow', '目标子 Flow')}
          value={props.step.targetFlowId ?? ''}
          items={[{ value: '', label: tr('Select a Flow…', '选择子 Flow…') }, ...flowOptions()]}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({ targetFlowId: val || undefined });
            }
          }}
        />
      </Show>

      <Show when={kind() === 'tool'}>
        <Field
          label={tr('Tool name', '指定工具名')}
          value={toolName()}
          placeholder="web_search / docs_make_xlsx / mcp_..."
          onInput={(val) => {
            setToolName(val);
            queueTextPatch({ toolName: val.trim() || undefined });
          }}
          onBlur={flushPendingPatch}
        />
      </Show>

      <Show when={kind() === 'condition'}>
        <Field
          label={
            deterministicCheck()
              ? tr('Condition rule · Deterministic (0 tokens)', '条件规则 · 零成本确定性求值')
              : tr('Condition rule (e.g. score >= 80 and ok = true)', '条件规则（如 score >= 80 and ok = true）')
          }
          value={conditionExpr()}
          placeholder="score >= 80 and severity is not low"
          onInput={(val) => {
            setConditionExpr(val);
            queueTextPatch({ conditionExpr: val.trim() || undefined });
          }}
          onBlur={flushPendingPatch}
        />
      </Show>

      <Show when={kind() === 'approval'}>
        <Field
          label={tr('Approval prompt', '人工审批提示文案')}
          multiline
          value={approvalPrompt()}
          placeholder={tr('Approve publishing {{title}}?', '确认发布 {{title}}？')}
          onInput={(val) => {
            setApprovalPrompt(val);
            queueTextPatch({ approvalPrompt: val.trim() || undefined });
          }}
          onBlur={flushPendingPatch}
        />
      </Show>

      <Show when={kind() !== 'condition' && kind() !== 'approval'}>
        <div>
          <Field
            label={tr('Typed output fields (optional)', '强类型输出字段（可选）')}
            multiline
            value={answerSpec()}
            placeholder={'score: integer\nseverity: low | medium | high\nnotes?: text'}
            onInput={(val) => {
              setAnswerSpec(val);
              const parsed = parseFlowAnswerSpec(val);
              if (parsed.problems.length === 0) {
                queueTextPatch({ answerSpec: val.trim() || undefined });
              }
            }}
            onBlur={flushPendingPatch}
          />
          <Show when={parsedSpec().problems.length > 0}>
            <p class="flow-node-validation-err">{parsedSpec().problems[0]!.message}</p>
          </Show>
        </div>
      </Show>

      <Show when={props.isLoopTarget}>
        <SelectField
          label={tr('Max loop iterations', '循环上限次数')}
          value={String(props.step.maxIterations ?? FLOW_DEFAULT_LOOP_ITERATIONS)}
          items={Array.from({ length: FLOW_MAX_LOOP_ITERATIONS }, (_, idx) => ({
            value: String(idx + 1),
            label: `${idx + 1}`,
          }))}
          onChange={(val) => {
            if (!props.readOnly) props.onChange({ maxIterations: Number(val) });
          }}
        />
      </Show>

      <SwitchControl
        label={tr('Required step', '必填步骤')}
        checked={props.step.required}
        disabled={props.readOnly}
        onChange={(checked) => props.onChange({ required: checked })}
      />

      <Show when={props.stepState}>
        {(st) => (
          <section class="detail-section">
            <h3>{tr('Latest run output', '本次运行输出')}</h3>
            <p class="muted">
              {st().status}
              {st().cached ? ` · ${tr('Cached', '缓存复用')}` : ''}
              {st().durationMs !== undefined ? ` · ${st().durationMs}ms` : ''}
              {st().iteration && st().iteration! > 1 ? ` · ×${st().iteration}` : ''}
            </p>
            <Show when={st().typedAnswer}>
              <pre class="flow-node-inspector-code">{JSON.stringify(st().typedAnswer, null, 2)}</pre>
            </Show>
            <Show when={st().output}>
              <pre class="flow-node-inspector-code">{st().output}</pre>
            </Show>
            <Show when={st().error}>
              <p class="flow-node-validation-err">{st().error}</p>
            </Show>
          </section>
        )}
      </Show>
    </div>
  );
}
