import { Status } from '../../../ui/live';
import { formatCompactTokens } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import {
  FLOW_DEFAULT_LOOP_ITERATIONS,
  FLOW_MAP_DEFAULT_CONCURRENCY,
  FLOW_MAP_DEFAULT_MAX_ITEMS,
  FLOW_MAP_MAX_CONCURRENCY,
  FLOW_MAP_MAX_ITEM_RETRIES,
  FLOW_MAP_MAX_ITEMS,
  FLOW_MAP_MIN_CONCURRENCY,
  FLOW_MAX_LOOP_ITERATIONS,
  isSafeFlowMapRelPath,
  parseFlowAnswerSpec,
  parseFlowCheck,
  resolveFlowGraph,
  type FlowBranch,
  type FlowMapErrorPolicy,
  type FlowMapSource,
  type FlowStepExecutionState,
  type FlowStepKindShared,
} from '../../../../shared/flow-graph';
import { createHostQuery } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Field } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { SelectField, SwitchControl } from '../../../ui/live';
import { FlowMapProgressRail } from '../../../shared/execution/run-detail/FlowMapProgressRail';
import type { Bot } from '../../bots/live-types';
import type { Flow, FlowStep } from '../live-types';

/**
 * Right-rail selected-node editor rendered inside FlowInspector when a node
 * is selected on the Visual Flow Canvas. Back navigation lives in WorkspaceLayout's
 * sticky `inspectorLeading` slot so there is zero duplicate header chrome.
 */
export function FlowNodeInspector(props: {
  flow: Flow;
  step: FlowStep;
  isLoopTarget: boolean;
  stepState?: FlowStepExecutionState;
  readOnly?: boolean;
  instructionDraft?: string;
  onDraftInstruction?: (id: string, value: string) => void;
  registerFlush?: (flush: (() => void) | undefined) => void;
  onChange: (patch: Partial<FlowStep>, targetStepId?: string) => void;
  onSetConnection?: (fromStepId: string, targetStepId: string | undefined, branch?: FlowBranch) => void;
  onRunFromHere: () => void;
  onRunSolo: () => void;
}) {
  const { t } = usePreferences();
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}), false);
  const flows = createHostQuery<Flow[]>('flows.list', () => ({}), false);

  const [title, setTitle] = createSignal(props.step.title ?? '');
  const [instruction, setInstruction] = createSignal(props.step.instruction);
  const [conditionExpr, setConditionExpr] = createSignal(props.step.conditionExpr ?? '');
  const [approvalPrompt, setApprovalPrompt] = createSignal(props.step.approvalPrompt ?? '');
  const [answerSpec, setAnswerSpec] = createSignal(props.step.answerSpec ?? '');
  const [toolName, setToolName] = createSignal(props.step.toolName ?? '');
  const [mapGlob, setMapGlob] = createSignal(
    props.step.mapSource?.kind === 'project_glob' ? props.step.mapSource.glob : '**/*.md',
  );
  const [mapBaseDir, setMapBaseDir] = createSignal(
    props.step.mapSource?.kind === 'project_glob' ? (props.step.mapSource.baseDir ?? '') : '',
  );
  const [mapField, setMapField] = createSignal(
    props.step.mapSource?.kind === 'upstream_array' ? (props.step.mapSource.field ?? '') : '',
  );
  const [mapFromStepId, setMapFromStepId] = createSignal(
    props.step.mapSource?.kind === 'upstream_array' ? (props.step.mapSource.fromStepId ?? '') : '',
  );
  const [mapMaxItemsText, setMapMaxItemsText] = createSignal(
    String(props.step.mapMaxItems ?? FLOW_MAP_DEFAULT_MAX_ITEMS),
  );
  const [mapOutputKey, setMapOutputKey] = createSignal(props.step.mapOutputKey ?? '');
  const [showAdvanced, setShowAdvanced] = createSignal(
    Boolean(props.step.answerSpec?.trim() || props.isLoopTarget || props.step.required === false),
  );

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
      if (next.instruction !== undefined && !next.instruction.trim()) delete next.instruction;
      if (Object.keys(next).length) props.onChange(next, targetId);
    }
  }

  function queueTextPatch(patch: Partial<FlowStep>) {
    if (props.readOnly) return;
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
      required: props.step.required,
      mapSource: props.step.mapSource,
      mapMaxItems: props.step.mapMaxItems,
      mapOutputKey: props.step.mapOutputKey ?? '',
    }),
    (next, prev) => {
      if (prev && prev.id !== next.id) {
        flushPendingPatch();
        setShowAdvanced(Boolean(next.answerSpec.trim() || props.isLoopTarget || next.required === false));
      } else if (hasPending()) {
        return;
      }
      setTitle(next.title);
      setInstruction(next.instruction);
      setConditionExpr(next.conditionExpr);
      setApprovalPrompt(next.approvalPrompt);
      setAnswerSpec(next.answerSpec);
      setToolName(next.toolName);
      setMapGlob(next.mapSource?.kind === 'project_glob' ? next.mapSource.glob : '**/*.md');
      setMapBaseDir(next.mapSource?.kind === 'project_glob' ? (next.mapSource.baseDir ?? '') : '');
      setMapField(next.mapSource?.kind === 'upstream_array' ? (next.mapSource.field ?? '') : '');
      setMapFromStepId(next.mapSource?.kind === 'upstream_array' ? (next.mapSource.fromStepId ?? '') : '');
      setMapMaxItemsText(String(next.mapMaxItems ?? FLOW_MAP_DEFAULT_MAX_ITEMS));
      setMapOutputKey(next.mapOutputKey);
    },
  );

  props.registerFlush?.(flushPendingPatch);
  onCleanup(() => {
    props.registerFlush?.(undefined);
    flushPendingPatch();
  });

  const kind = (): FlowStepKindShared => props.step.kind ?? 'instruction';
  const isBranching = () => kind() === 'condition' || kind() === 'approval';
  const parsedSpec = createMemo(() => parseFlowAnswerSpec(answerSpec()));
  const deterministicCheck = createMemo(() =>
    kind() === 'condition' ? parseFlowCheck(conditionExpr()) !== null : false,
  );

  const resolvedEdges = createMemo(() => {
    const resolved = resolveFlowGraph(
      props.flow.steps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
      props.flow.edges,
    );
    return resolved.edges.filter((e) => e.from === props.step.id);
  });

  const otherStepOptions = createMemo(() => [
    { value: '', label: t('desktop.flows.noConnection') },
    ...props.flow.steps
      .filter((s) => s.id !== props.step.id)
      .map((s) => ({ value: s.id, label: s.title?.trim() || s.id })),
  ]);

  const currentNextTarget = () => resolvedEdges().find((e) => !e.branch)?.to ?? '';
  const currentYesTarget = () => resolvedEdges().find((e) => e.branch === 'yes')?.to ?? '';
  const currentNoTarget = () => resolvedEdges().find((e) => e.branch === 'no')?.to ?? '';

  const botOptions = () => (bots.data() ?? []).filter((b) => !b.archived).map((b) => ({ value: b.id, label: b.name }));
  const flowOptions = () =>
    (flows.data() ?? [])
      .filter((f) => !f.archived && f.id !== props.flow.id)
      .map((f) => ({ value: f.id, label: f.name }));

  const policyRankOf = (p: string | undefined, k: 'bot' | 'flow'): 0 | 1 | 2 => {
    if (p === 'trusted') return 2;
    if (p === 'workspace_auto') return 1;
    if (p === 'ask') return 0;
    return k === 'flow' ? 0 : 1;
  };

  const policyLabelOf = (p: string | undefined, k: 'bot' | 'flow'): string => {
    const rank = policyRankOf(p, k);
    if (rank === 2) return t('desktop.bots.trusted');
    if (rank === 1) return t('desktop.bots.workspaceAuto');
    return t('desktop.bots.ask');
  };

  const delegationPolicyInfo = createMemo(() => {
    const k = kind();
    if (k !== 'object_call' && k !== 'flow_call') return undefined;
    const flowRank = policyRankOf(props.flow.permissionPolicy, 'flow');
    const targetKind = k === 'object_call' ? ('bot' as const) : ('flow' as const);
    const target =
      k === 'object_call'
        ? (bots.data() ?? []).find((b) => b.id === props.step.targetBotId)
        : (flows.data() ?? []).find((f) => f.id === props.step.targetFlowId);
    if (!target) return undefined;
    const targetRank = policyRankOf(target.permissionPolicy, targetKind);
    const targetPolicyLabel = policyLabelOf(target.permissionPolicy, targetKind);
    const capped = props.step.capChildPolicyToFlow === true;
    const approvedRank = props.step.approvedTargetPolicyRank;
    const drifted =
      !capped && flowRank < 2 && typeof approvedRank === 'number' && targetRank > approvedRank && targetRank > flowRank;
    const shortfall = flowRank === 2 && targetRank < 2;
    return {
      targetName: target.name,
      targetRank,
      targetPolicyLabel,
      capped,
      drifted,
      shortfall,
    };
  });

  const kindOptions = () => [
    { value: 'instruction', label: t('desktop.flows.instructionLlm') },
    { value: 'object_call', label: t('desktop.flows.callBot') },
    { value: 'tool', label: t('desktop.flows.toolStep') },
    { value: 'condition', label: t('desktop.flows.conditionBranch') },
    { value: 'approval', label: t('desktop.flows.humanApproval2') },
    { value: 'flow_call', label: t('desktop.flows.subFlow2') },
    { value: 'map', label: t('desktop.flows.batchMap') },
  ];

  const MAP_OUTPUT_KEY_RE = /^(?!__)[A-Za-z_][A-Za-z0-9_]{0,39}$/;

  const mapSourceKind = (): FlowMapSource['kind'] => props.step.mapSource?.kind ?? 'upstream_array';

  const mapGlobError = createMemo(() => {
    if (kind() !== 'map' || mapSourceKind() !== 'project_glob') return undefined;
    const raw = mapGlob().trim();
    return raw && isSafeFlowMapRelPath(raw) ? undefined : t('desktop.flows.mapValidationGlob');
  });

  const mapBaseDirError = createMemo(() => {
    if (kind() !== 'map' || mapSourceKind() !== 'project_glob') return undefined;
    const raw = mapBaseDir().trim();
    return !raw || isSafeFlowMapRelPath(raw) ? undefined : t('desktop.flows.mapValidationBaseDir');
  });

  const mapMaxItemsError = createMemo(() => {
    if (kind() !== 'map') return undefined;
    const raw = mapMaxItemsText().trim();
    const parsed = Number.parseInt(raw, 10);
    const valid = /^\d+$/.test(raw) && Number.isInteger(parsed) && parsed >= 1 && parsed <= FLOW_MAP_MAX_ITEMS;
    return valid ? undefined : t('desktop.flows.mapValidationMaxItems', { max: FLOW_MAP_MAX_ITEMS });
  });

  const mapOutputKeyError = createMemo(() => {
    if (kind() !== 'map') return undefined;
    const raw = mapOutputKey().trim();
    return !raw || MAP_OUTPUT_KEY_RE.test(raw) ? undefined : t('desktop.flows.mapValidationOutputKey');
  });

  const commitMapSource = (nextKind: FlowMapSource['kind']) => {
    if (props.readOnly) return;
    flushPendingPatch();
    if (nextKind === 'project_glob') {
      const rawGlob = mapGlob().trim();
      const glob = rawGlob && isSafeFlowMapRelPath(rawGlob) ? rawGlob : '**/*.md';
      const rawBase = mapBaseDir().trim();
      const baseDir = rawBase && isSafeFlowMapRelPath(rawBase) ? rawBase : undefined;
      props.onChange({ mapSource: { kind: 'project_glob', glob, ...(baseDir ? { baseDir } : {}) } });
    } else {
      const field = mapField().trim() || undefined;
      const fromStepId = mapFromStepId().trim() || undefined;
      props.onChange({
        mapSource: { kind: 'upstream_array', ...(field ? { field } : {}), ...(fromStepId ? { fromStepId } : {}) },
      });
    }
  };

  return (
    <div class="flow-node-inspector">
      <div class="flow-node-inspector-actions">
        <Action
          icon="play"
          disabled={props.flow.archived || !(props.instructionDraft ?? instruction()).trim()}
          onClick={() => {
            flushPendingPatch();
            props.onRunFromHere();
          }}
        >
          {t('desktop.flows.runFromHere')}
        </Action>
        <Action
          icon="sparkles"
          disabled={props.flow.archived || !(props.instructionDraft ?? instruction()).trim()}
          onClick={() => {
            flushPendingPatch();
            props.onRunSolo();
          }}
        >
          {t('desktop.flows.runSolo')}
        </Action>
      </div>

      <Field
        label={t('desktop.flows.title')}
        value={title()}
        disabled={props.readOnly}
        placeholder={props.step.id}
        onInput={(val) => {
          if (props.readOnly) return;
          setTitle(val);
          queueTextPatch({ title: val.trim() || undefined });
        }}
        onBlur={flushPendingPatch}
      />

      <SelectField
        label={t('desktop.flows.nodeType')}
        value={kind()}
        disabled={props.readOnly}
        items={kindOptions()}
        onChange={(nextKind) => {
          if (!props.readOnly) {
            flushPendingPatch();
            const k = nextKind as FlowStepKindShared;
            props.onChange({
              kind: k,
              ...(k === 'map' && !props.step.mapSource
                ? {
                    mapSource: { kind: 'project_glob', glob: '**/*.md' },
                    mapConcurrency: FLOW_MAP_DEFAULT_CONCURRENCY,
                    mapMaxItems: FLOW_MAP_DEFAULT_MAX_ITEMS,
                    mapErrorPolicy: 'continue_on_error',
                  }
                : {}),
            });
          }
        }}
      />

      <Field
        label={t('desktop.flows.instructionSupportsTemplate', { token: '{{field}}' })}
        multiline
        disabled={props.readOnly}
        value={props.instructionDraft ?? instruction()}
        onInput={(val) => {
          if (props.readOnly) return;
          setInstruction(val);
          props.onDraftInstruction?.(props.step.id, val);
          queueTextPatch({ instruction: val });
        }}
        onBlur={flushPendingPatch}
      />

      <Show when={!props.readOnly && !(props.instructionDraft ?? instruction()).trim()}>
        <p class="flow-node-validation-err" role="alert">
          {t('desktop.flows.instructionRequired')}
        </p>
        <button
          type="button"
          class="text-link"
          onClick={() => {
            setInstruction(props.step.instruction);
            props.onDraftInstruction?.(props.step.id, props.step.instruction);
            queueTextPatch({ instruction: props.step.instruction });
            flushPendingPatch();
          }}
        >
          {t('desktop.flows.restoreInstruction')}
        </button>
      </Show>
      <Show when={kind() === 'object_call'}>
        <SelectField
          label={t('desktop.flows.targetBot')}
          value={props.step.targetBotId ?? ''}
          disabled={props.readOnly}
          items={[{ value: '', label: t('desktop.flows.selectABot') }, ...botOptions()]}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({
                targetBotId: val || undefined,
                approvedTargetPolicyRank: undefined,
                capChildPolicyToFlow: undefined,
              });
            }
          }}
        />
      </Show>

      <Show when={kind() === 'flow_call'}>
        <SelectField
          label={t('desktop.flows.targetSubFlow')}
          value={props.step.targetFlowId ?? ''}
          disabled={props.readOnly}
          items={[{ value: '', label: t('desktop.flows.selectAFlow') }, ...flowOptions()]}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({
                targetFlowId: val || undefined,
                approvedTargetPolicyRank: undefined,
                capChildPolicyToFlow: undefined,
              });
            }
          }}
        />
      </Show>

      <Show when={delegationPolicyInfo()}>
        {(info) => (
          <>
            <Show when={info().drifted}>
              <div class="flow-node-policy-notice is-warning" role="status">
                <p>
                  {t('desktop.flows.childPolicyDriftNotice', {
                    name: info().targetName,
                    policy: info().targetPolicyLabel,
                  })}
                </p>
                <Show when={!props.readOnly}>
                  <div class="flow-node-policy-actions">
                    <Action
                      onClick={() => {
                        flushPendingPatch();
                        props.onChange({
                          approvedTargetPolicyRank: info().targetRank,
                          capChildPolicyToFlow: undefined,
                        });
                      }}
                    >
                      {t('desktop.flows.approveChildPolicyDrift')}
                    </Action>
                    <Action
                      onClick={() => {
                        flushPendingPatch();
                        props.onChange({ capChildPolicyToFlow: true });
                      }}
                    >
                      {t('desktop.flows.capChildPolicyToFlow')}
                    </Action>
                  </div>
                </Show>
              </div>
            </Show>
            <Show when={!info().drifted && info().shortfall}>
              <div class="flow-node-policy-notice" role="status">
                <p>
                  {t('desktop.flows.childPolicyShortfallNotice', {
                    name: info().targetName,
                    policy: info().targetPolicyLabel,
                  })}
                </p>
              </div>
            </Show>
            <Show when={info().capped}>
              <div class="flow-node-policy-notice" role="status">
                <p>{t('desktop.flows.capChildPolicyToFlowActive')}</p>
                <Show when={!props.readOnly}>
                  <div class="flow-node-policy-actions">
                    <Action
                      onClick={() => {
                        flushPendingPatch();
                        props.onChange({ capChildPolicyToFlow: undefined });
                      }}
                    >
                      {t('desktop.flows.uncapChildPolicyToFlow')}
                    </Action>
                  </div>
                </Show>
              </div>
            </Show>
          </>
        )}
      </Show>

      <Show when={kind() === 'tool'}>
        <Field
          label={t('desktop.flows.toolName')}
          value={toolName()}
          disabled={props.readOnly}
          placeholder="web_search / docs_make_xlsx / mcp_..."
          onInput={(val) => {
            if (props.readOnly) return;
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
              ? t('desktop.flows.conditionRuleDeterministic0Tokens')
              : t('desktop.flows.conditionRuleEGScore')
          }
          value={conditionExpr()}
          disabled={props.readOnly}
          placeholder="score >= 80 and severity is not low"
          onInput={(val) => {
            if (props.readOnly) return;
            setConditionExpr(val);
            queueTextPatch({ conditionExpr: val.trim() || undefined });
          }}
          onBlur={flushPendingPatch}
        />
      </Show>

      <Show when={kind() === 'approval'}>
        <Field
          label={t('desktop.flows.approvalPrompt')}
          multiline
          disabled={props.readOnly}
          value={approvalPrompt()}
          placeholder={t('desktop.flows.approvePublishingPlaceholder', { token: '{{title}}' })}
          onInput={(val) => {
            if (props.readOnly) return;
            setApprovalPrompt(val);
            queueTextPatch({ approvalPrompt: val.trim() || undefined });
          }}
          onBlur={flushPendingPatch}
        />
      </Show>

      <Show when={kind() === 'map'}>
        <SelectField
          label={t('desktop.flows.mapSourceKind')}
          value={mapSourceKind()}
          disabled={props.readOnly}
          items={[
            { value: 'project_glob', label: t('desktop.flows.mapSourceProjectGlob') },
            { value: 'upstream_array', label: t('desktop.flows.mapSourceUpstreamArray') },
          ]}
          onChange={(val) => commitMapSource(val as FlowMapSource['kind'])}
        />
        <Show
          when={mapSourceKind() === 'project_glob'}
          fallback={
            <>
              <Field
                label={t('desktop.flows.mapSourceField')}
                value={mapField()}
                disabled={props.readOnly}
                placeholder="items"
                onInput={(val) => {
                  if (props.readOnly) return;
                  setMapField(val);
                  queueTextPatch({
                    mapSource: {
                      kind: 'upstream_array',
                      ...(val.trim() ? { field: val.trim() } : {}),
                      ...(mapFromStepId().trim() ? { fromStepId: mapFromStepId().trim() } : {}),
                    },
                  });
                }}
                onBlur={flushPendingPatch}
              />
              <Field
                label={t('desktop.flows.mapSourceFromStep')}
                value={mapFromStepId()}
                disabled={props.readOnly}
                placeholder="step_1"
                onInput={(val) => {
                  if (props.readOnly) return;
                  setMapFromStepId(val);
                  queueTextPatch({
                    mapSource: {
                      kind: 'upstream_array',
                      ...(mapField().trim() ? { field: mapField().trim() } : {}),
                      ...(val.trim() ? { fromStepId: val.trim() } : {}),
                    },
                  });
                }}
                onBlur={flushPendingPatch}
              />
            </>
          }
        >
          <div>
            <Field
              label={t('desktop.flows.mapSourceGlob')}
              value={mapGlob()}
              disabled={props.readOnly}
              placeholder="**/*.pdf"
              onInput={(val) => {
                if (props.readOnly) return;
                setMapGlob(val);
                const trimmed = val.trim();
                const rawBase = mapBaseDir().trim();
                if (trimmed && isSafeFlowMapRelPath(trimmed) && (!rawBase || isSafeFlowMapRelPath(rawBase))) {
                  queueTextPatch({
                    mapSource: {
                      kind: 'project_glob',
                      glob: trimmed,
                      ...(rawBase ? { baseDir: rawBase } : {}),
                    },
                  });
                }
              }}
              onBlur={flushPendingPatch}
            />
            <Show when={mapGlobError()}>{(msg) => <p class="flow-node-validation-err">{msg()}</p>}</Show>
          </div>
          <div>
            <Field
              label={t('desktop.flows.mapSourceBaseDir')}
              value={mapBaseDir()}
              disabled={props.readOnly}
              placeholder="01-Papers"
              onInput={(val) => {
                if (props.readOnly) return;
                setMapBaseDir(val);
                const trimmedBase = val.trim();
                const currentGlob = mapGlob().trim() || '**/*.md';
                if (isSafeFlowMapRelPath(currentGlob) && (!trimmedBase || isSafeFlowMapRelPath(trimmedBase))) {
                  queueTextPatch({
                    mapSource: {
                      kind: 'project_glob',
                      glob: currentGlob,
                      ...(trimmedBase ? { baseDir: trimmedBase } : {}),
                    },
                  });
                }
              }}
              onBlur={flushPendingPatch}
            />
            <Show when={mapBaseDirError()}>{(msg) => <p class="flow-node-validation-err">{msg()}</p>}</Show>
          </div>
        </Show>

        <SelectField
          label={t('desktop.flows.mapConcurrency')}
          value={String(props.step.mapConcurrency ?? FLOW_MAP_DEFAULT_CONCURRENCY)}
          disabled={props.readOnly}
          items={Array.from({ length: FLOW_MAP_MAX_CONCURRENCY - FLOW_MAP_MIN_CONCURRENCY + 1 }, (_, idx) => {
            const n = FLOW_MAP_MIN_CONCURRENCY + idx;
            return { value: String(n), label: `×${n}` };
          })}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({ mapConcurrency: Number(val) });
            }
          }}
        />

        <div>
          <Field
            label={t('desktop.flows.mapMaxItems')}
            value={mapMaxItemsText()}
            disabled={props.readOnly}
            placeholder="50"
            onInput={(val) => {
              if (props.readOnly) return;
              setMapMaxItemsText(val);
              const trimmed = val.trim();
              const parsed = Number.parseInt(trimmed, 10);
              if (/^\d+$/.test(trimmed) && Number.isInteger(parsed) && parsed >= 1 && parsed <= FLOW_MAP_MAX_ITEMS) {
                queueTextPatch({ mapMaxItems: parsed });
              }
            }}
            onBlur={flushPendingPatch}
          />
          <Show when={mapMaxItemsError()}>{(msg) => <p class="flow-node-validation-err">{msg()}</p>}</Show>
        </div>

        <SelectField
          label={t('desktop.flows.mapErrorPolicy')}
          value={props.step.mapErrorPolicy ?? 'continue_on_error'}
          disabled={props.readOnly}
          items={[
            { value: 'continue_on_error', label: t('desktop.flows.mapErrorContinue') },
            { value: 'fail_fast', label: t('desktop.flows.mapErrorFailFast') },
          ]}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({ mapErrorPolicy: val as FlowMapErrorPolicy });
            }
          }}
        />

        <SelectField
          label={t('desktop.flows.mapItemRetries')}
          value={String(props.step.mapItemRetries ?? 0)}
          disabled={props.readOnly}
          items={Array.from({ length: FLOW_MAP_MAX_ITEM_RETRIES + 1 }, (_, idx) => ({
            value: String(idx),
            label: String(idx),
          }))}
          onChange={(val) => {
            if (!props.readOnly) {
              flushPendingPatch();
              props.onChange({ mapItemRetries: Number(val) });
            }
          }}
        />

        <div>
          <Field
            label={t('desktop.flows.mapOutputKey')}
            value={mapOutputKey()}
            disabled={props.readOnly}
            placeholder={`${props.step.id}_items`}
            onInput={(val) => {
              if (props.readOnly) return;
              setMapOutputKey(val);
              const trimmed = val.trim();
              if (!trimmed || MAP_OUTPUT_KEY_RE.test(trimmed)) {
                queueTextPatch({ mapOutputKey: trimmed || undefined });
              }
            }}
            onBlur={flushPendingPatch}
          />
          <Show when={mapOutputKeyError()}>{(msg) => <p class="flow-node-validation-err">{msg()}</p>}</Show>
        </div>
      </Show>

      {/* Outgoing Connections (Desktop parity with Mobile) */}
      <Show when={!props.readOnly && props.flow.steps.length > 1 && props.onSetConnection}>
        <div class="flow-node-connections">
          <div class="inspector-section-head">
            <h3>{t('desktop.flows.outgoingConnections')}</h3>
          </div>
          <Show
            when={isBranching()}
            fallback={
              <SelectField
                label={t('desktop.flows.nextStep')}
                value={currentNextTarget()}
                items={otherStepOptions()}
                onChange={(val) => {
                  flushPendingPatch();
                  props.onSetConnection?.(props.step.id, val || undefined, undefined);
                }}
              />
            }
          >
            <SelectField
              label={`${t('common.state.yes')} →`}
              value={currentYesTarget()}
              items={otherStepOptions()}
              onChange={(val) => {
                flushPendingPatch();
                props.onSetConnection?.(props.step.id, val || undefined, 'yes');
              }}
            />
            <SelectField
              label={`${t('common.state.no')} →`}
              value={currentNoTarget()}
              items={otherStepOptions()}
              onChange={(val) => {
                flushPendingPatch();
                props.onSetConnection?.(props.step.id, val || undefined, 'no');
              }}
            />
          </Show>
        </div>
      </Show>

      {/* Collapsible Advanced Options */}
      <div>
        <button
          type="button"
          class="flow-node-advanced-toggle"
          aria-expanded={showAdvanced() ? 'true' : 'false'}
          onClick={() => setShowAdvanced((v) => !v)}
        >
          <span>{t('desktop.flows.advancedOptions')}</span>
          <Icon name={showAdvanced() ? 'down' : 'next'} />
        </button>
        <Show when={showAdvanced()}>
          <div class="flow-node-advanced-body">
            <Show when={!isBranching()}>
              <div>
                <Field
                  label={t('desktop.flows.typedOutputFieldsOptional')}
                  multiline
                  disabled={props.readOnly}
                  value={answerSpec()}
                  placeholder={'score: integer\nseverity: low | medium | high\nnotes?: text'}
                  onInput={(val) => {
                    if (props.readOnly) return;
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
                label={t('desktop.flows.maxLoopIterations')}
                value={String(props.step.maxIterations ?? FLOW_DEFAULT_LOOP_ITERATIONS)}
                disabled={props.readOnly}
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
              label={t('desktop.flows.requiredStep')}
              checked={props.step.required}
              disabled={props.readOnly}
              onChange={(checked) => props.onChange({ required: checked })}
            />
          </div>
        </Show>
      </div>

      <Show when={props.stepState}>
        {(st) => (
          <section class="detail-section">
            <h3>{t('desktop.flows.latestRunOutput')}</h3>
            <p class="muted">
              <Status value={st().status} />
              {st().cached ? ` · ${t('desktop.flows.cached2')}` : ''}
              {st().durationMs !== undefined ? ` · ${st().durationMs}ms` : ''}
              {st().usage?.totalTokens && st().usage!.totalTokens! > 0
                ? ` · ${formatCompactTokens(st().usage!.totalTokens!, { thousandDecimals: 'adaptive', millionDecimals: 'adaptive', zeroFallback: '0' })} tok`
                : ''}
              {st().iteration && st().iteration! > 1 ? ` · ×${st().iteration}` : ''}
            </p>
            <Show when={st().mapProgress}>{(mp) => <FlowMapProgressRail progress={mp()} />}</Show>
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
