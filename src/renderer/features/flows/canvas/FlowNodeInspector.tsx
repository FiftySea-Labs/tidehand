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
  const { tr, i18nT } = usePreferences();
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
    { value: 'instruction', label: i18nT('desktop.flows.instructionLlm') },
    { value: 'object_call', label: i18nT('desktop.flows.callBot') },
    { value: 'tool', label: i18nT('desktop.flows.toolStep') },
    { value: 'condition', label: i18nT('desktop.flows.conditionBranch') },
    { value: 'approval', label: i18nT('desktop.flows.humanApproval2') },
    { value: 'flow_call', label: i18nT('desktop.flows.subFlow2') },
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
          <span>{i18nT('desktop.flows.flowOverview')}</span>
        </button>
        <Show when={!props.readOnly && props.flow.steps.length > 1}>
          <IconButton
            icon="trash"
            label={i18nT('desktop.flows.deleteStep')}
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
          {i18nT('desktop.flows.runFromHere')}
        </Action>
        <Action
          icon="sparkles"
          disabled={props.flow.archived}
          onClick={() => {
            flushPendingPatch();
            props.onRunSolo();
          }}
        >
          {i18nT('desktop.flows.runSolo')}
        </Action>
      </div>

      <Field
        label={i18nT('desktop.flows.title')}
        value={title()}
        placeholder={props.step.id}
        onInput={(val) => {
          setTitle(val);
          queueTextPatch({ title: val.trim() || undefined });
        }}
        onBlur={flushPendingPatch}
      />

      <SelectField
        label={i18nT('desktop.flows.nodeType')}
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
        label={i18nT('desktop.flows.instructionSupportsTemplate', { token: '{{field}}' })}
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
          label={i18nT('desktop.flows.targetBot')}
          value={props.step.targetBotId ?? ''}
          items={[{ value: '', label: i18nT('desktop.flows.selectABot') }, ...botOptions()]}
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
          label={i18nT('desktop.flows.targetSubFlow')}
          value={props.step.targetFlowId ?? ''}
          items={[{ value: '', label: i18nT('desktop.flows.selectAFlow') }, ...flowOptions()]}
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
          label={i18nT('desktop.flows.toolName')}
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
              ? i18nT('desktop.flows.conditionRuleDeterministic0Tokens')
              : i18nT('desktop.flows.conditionRuleEGScore')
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
          label={i18nT('desktop.flows.approvalPrompt')}
          multiline
          value={approvalPrompt()}
          placeholder={i18nT('desktop.flows.approvePublishingPlaceholder', { token: '{{title}}' })}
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
            label={i18nT('desktop.flows.typedOutputFieldsOptional')}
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
          label={i18nT('desktop.flows.maxLoopIterations')}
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
        label={i18nT('desktop.flows.requiredStep')}
        checked={props.step.required}
        disabled={props.readOnly}
        onChange={(checked) => props.onChange({ required: checked })}
      />

      <Show when={props.stepState}>
        {(st) => (
          <section class="detail-section">
            <h3>{i18nT('desktop.flows.latestRunOutput')}</h3>
            <p class="muted">
              {st().status}
              {st().cached ? ` · ${i18nT('desktop.flows.cached2')}` : ''}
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
