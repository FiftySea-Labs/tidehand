import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { detectLoopEdges, type FlowStepExecutionState } from '../../../shared/flow-graph';
import type { ExecutorPermissionPolicy, ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, SelectField, SwitchControl } from '../../ui/live';
import { EntitySchedules } from '../operations/EntitySchedules';
import { EntityWebhooks } from '../operations/EntityWebhooks';
import { InspectorCapabilities } from '../../shared/inspector/InspectorCapabilities';
import { ModelSelectionRow } from '../../shared/inspector/ModelSelectionRow';
import { PermissionPolicySection } from '../../shared/inspector/PermissionPolicySection';
import { WorkspaceFolderSection } from '../../shared/inspector/WorkspaceFolderSection';
import { FlowNodeInspector } from './canvas/FlowNodeInspector';
import type { Flow, FlowNotifyPolicy, FlowPreRunGuard, FlowPreRunGuardMode, FlowStep } from './live-types';

/**
 * Structured Flow inspector with a calm right-rail layout:
 * centered identity, two segmented tabs (Definition with version lookup + Settings & Schedules),
 * and selected-node inline editing when a step is picked on the Visual Flow Canvas.
 */
export function FlowInspector(props: {
  flow: Flow;
  selectedStepId?: string;
  stepResults?: Record<string, FlowStepExecutionState>;
  onSelectStep?: (stepId: string | undefined) => void;
  onUpdateStep?: (stepId: string, patch: Partial<FlowStep>) => void;
  onDeleteStep?: (stepId: string) => void;
  onRunFromStep?: (stepId: string) => void;
  onRunSoloStep?: (stepId: string) => void;
}) {
  const { t, tr } = usePreferences();
  const [tab, setTab] = createSignal<'definition' | 'settings'>('definition');
  const [inspectVersion, setInspectVersion] = createSignal<number | undefined>();
  const [guardPathDraft, setGuardPathDraft] = createSignal(props.flow.preRunGuard?.path ?? '');
  const action = createHostAction();

  createEffect(
    () => props.flow.preRunGuard?.path ?? '',
    (next) => {
      setGuardPathDraft(next);
    },
  );

  const selectedStep = createMemo(() =>
    props.selectedStepId ? props.flow.steps.find((s) => s.id === props.selectedStepId) : undefined,
  );
  const loopTargetIds = createMemo(() => {
    const edges = props.flow.edges ?? [];
    const loops = detectLoopEdges(props.flow.steps, edges);
    return new Set(edges.filter((e) => loops.has(e.id)).map((e) => e.to));
  });

  const executor = () => ({ kind: 'flow' as const, id: props.flow.id });
  const policy = (): ExecutorPermissionPolicy => props.flow.permissionPolicy ?? 'workspace_auto';
  const guardMode = (): FlowPreRunGuardMode => props.flow.preRunGuard?.mode ?? 'none';
  const versions = () => Array.from({ length: props.flow.version }, (_, idx) => props.flow.version - idx);
  const historical = createHostQuery<Flow>('flows.version', () =>
    inspectVersion() && inspectVersion() !== props.flow.version
      ? { flowId: props.flow.id, version: inspectVersion() }
      : undefined,
  );
  const displayed = () =>
    (inspectVersion() && inspectVersion() !== props.flow.version ? historical.data() : undefined) ?? props.flow;

  function saveFlowPatch(
    patch: Partial<{
      selection: ModelSelection | null;
      workspacePath: string;
      permissionPolicy: ExecutorPermissionPolicy;
      notifyPolicy: FlowNotifyPolicy;
      silentWhenNoUpdate: boolean;
      allowWorkspaceWrite: boolean;
      allowShell: boolean;
      preRunGuard: FlowPreRunGuard;
    }>,
  ) {
    void action.execute(
      () =>
        invoke('flows.save', {
          id: props.flow.id,
          expectedVersion: props.flow.version,
          name: props.flow.name,
          goal: props.flow.goal,
          steps: props.flow.steps,
          edges: props.flow.edges,
          layout: props.flow.layout,
          executionMode: props.flow.executionMode,
          paused: props.flow.paused,
          inputFields: props.flow.inputFields,
          output: props.flow.output,
          completion: props.flow.completion,
          ...patch,
        }),
      () => {
        setInspectVersion(undefined);
        refreshHostViews();
      },
    );
  }

  return (
    <Show
      when={selectedStep()}
      fallback={
        <>
          <div class="inspector-identity">
            <span class="item-mark">
              <Icon name="checklist" />
            </span>
            <h2 class="live-wrap">{props.flow.name}</h2>
          </div>

          <ChoiceGroup
            label={t('flowDetails')}
            items={[
              { value: 'definition', label: t('definition') },
              { value: 'settings', label: tr('Configure', '配置与定时') },
            ]}
            value={tab()}
            onChange={setTab}
          />

          <ErrorNotice error={action.error()} />

          <Show when={tab() === 'definition'}>
            <section class="detail-section">
              <div class="inspector-section-head">
                <h3>{t('definition')}</h3>
                <Show
                  when={props.flow.version > 1}
                  fallback={<span class="flow-meta-pill">v{props.flow.version}</span>}
                >
                  <select
                    class="flow-version-select"
                    aria-label={tr('Definition version', '定义版本')}
                    value={String(inspectVersion() ?? props.flow.version)}
                    onChange={(e) => {
                      const next = Number(e.currentTarget.value);
                      setInspectVersion(next === props.flow.version ? undefined : next);
                    }}
                  >
                    <For each={versions()}>
                      {(v) => (
                        <option value={String(v)}>
                          v{v}
                          {v === props.flow.version ? tr(' (current)', '（当前）') : ''}
                        </option>
                      )}
                    </For>
                  </select>
                </Show>
              </div>
              <div class="inspector-group">
                <div class="flow-def-block">
                  <h4>{t('goal')}</h4>
                  <p class="live-wrap">{displayed().goal}</p>
                </div>
                <Show when={displayed().steps.length}>
                  <div class="flow-def-block">
                    <h4>{t('steps')}</h4>
                    <ol>
                      <For each={displayed().steps}>
                        {(step) => (
                          <li>
                            <span class="live-wrap">{step.instruction}</span>
                            <Show when={step.kind === 'object_call'}>
                              <span class="muted"> · {tr('BOT call', '助手调用')}</span>
                            </Show>
                            <Show when={step.kind === 'tool'}>
                              <span class="muted"> · {tr('Tool', '工具')}</span>
                            </Show>
                            <Show when={!step.required}>
                              <span class="muted"> · {tr('Optional', '可选')}</span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ol>
                  </div>
                </Show>
                <Show when={displayed().inputFields.length}>
                  <div class="flow-def-block">
                    <h4>{t('inputs')}</h4>
                    <ul class="flow-def-list">
                      <For each={displayed().inputFields}>
                        {(field) => (
                          <li>
                            <strong class="live-wrap">{field.name}</strong>
                            <span class="muted">
                              {field.type} · {field.required ? tr('Required', '必填') : tr('Optional', '可选')}
                            </span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                </Show>
                <Show when={displayed().output}>
                  <div class="flow-def-block">
                    <div class="flow-def-row-head">
                      <h4>{t('output')}</h4>
                      <Show when={displayed().outputMode && displayed().outputMode !== 'markdown'}>
                        <span class="flow-meta-pill">
                          {displayed().outputMode === 'table' ? tr('Table', '表格') : 'JSON'}
                        </span>
                      </Show>
                    </div>
                    <p class="live-wrap">{displayed().output}</p>
                  </div>
                </Show>
                <Show when={displayed().completion}>
                  <div class="flow-def-block">
                    <h4>{tr('Completion criteria', '完成条件')}</h4>
                    <p class="live-wrap">{displayed().completion}</p>
                  </div>
                </Show>
              </div>
            </section>
          </Show>

          <Show when={tab() === 'settings'}>
            <ModelSelectionRow
              executor={executor()}
              selection={props.flow.selection}
              archived={props.flow.archived}
              onSave={(selection) => saveFlowPatch({ selection })}
            />
            <WorkspaceFolderSection
              executor={executor()}
              workspacePath={props.flow.workspacePath}
              hasWorkspace={props.flow.hasWorkspace}
              workspaceLabel={props.flow.workspaceLabel}
              archived={props.flow.archived}
              onSaveWorkspace={(workspacePath) => saveFlowPatch({ workspacePath })}
            />
            <Show when={props.flow.workspacePath}>
              <div class="inspector-group">
                <div class="inspector-group-row">
                  <span class="inspector-group-label">
                    <Icon name="edit" />
                    <span>{tr('Allow workspace writes', '允许写入工作区')}</span>
                  </span>
                  <SwitchControl
                    label={tr('Allow workspace writes', '允许写入工作区')}
                    checked={props.flow.allowWorkspaceWrite === true}
                    disabled={props.flow.archived}
                    onChange={(allowWorkspaceWrite) => saveFlowPatch({ allowWorkspaceWrite })}
                  />
                </div>
              </div>
            </Show>
            <PermissionPolicySection
              executorKind="flow"
              policy={policy()}
              archived={props.flow.archived}
              onChange={(permissionPolicy) => saveFlowPatch({ permissionPolicy })}
            />
            <InspectorCapabilities
              executor={executor()}
              archived={props.flow.archived}
              allowShell={props.flow.allowShell === true}
              browserProfile={props.flow.browserProfile}
              hasWorkspace={Boolean(props.flow.workspacePath)}
              onToggleShell={(allowShell) => saveFlowPatch({ allowShell })}
            />
            <EntitySchedules owner={executor()} archived={props.flow.archived} />
            <EntityWebhooks target={executor()} archived={props.flow.archived} />
            <section class="detail-section">
              <h3>{tr('Notifications & quiet mode', '通知与静默策略')}</h3>
              <ChoiceGroup<FlowNotifyPolicy>
                label={tr('Completion notifications', '完成通知')}
                value={props.flow.notifyPolicy ?? 'always'}
                items={[
                  { value: 'always', label: tr('Always', '每次通知') },
                  { value: 'on_error_only', label: tr('Errors', '仅异常') },
                  { value: 'never', label: tr('Off', '关闭') },
                ]}
                onChange={(notifyPolicy) => {
                  if (!props.flow.archived) saveFlowPatch({ notifyPolicy });
                }}
              />
              <div class="inspector-group">
                <div class="inspector-group-row">
                  <span class="inspector-group-label">
                    <Icon name="eyeOff" />
                    <span>{tr('Quiet when no update', '无更新时静默')}</span>
                  </span>
                  <SwitchControl
                    label={tr('Quiet when no update', '无更新时静默')}
                    checked={props.flow.silentWhenNoUpdate === true}
                    disabled={props.flow.archived}
                    onChange={(silentWhenNoUpdate) => saveFlowPatch({ silentWhenNoUpdate })}
                  />
                </div>
              </div>
            </section>
            <Show when={props.flow.workspacePath}>
              <section class="detail-section">
                <h3>{tr('Pre-run guard (0-token)', '零 Token 前置守卫')}</h3>
                <SelectField
                  label={tr('Skip condition', '跳过条件')}
                  value={guardMode()}
                  items={[
                    { value: 'none', label: tr('Off', '关闭') },
                    { value: 'workspace_changed', label: tr('Only when workspace changed', '仅工作区有变化时运行') },
                    { value: 'git_dirty', label: tr('Only when Git has changes', '仅 Git 有未提交改动时运行') },
                    { value: 'file_exists', label: tr('Only when target file exists', '仅指定文件存在时运行') },
                  ]}
                  onChange={(next) => {
                    const mode = next as FlowPreRunGuardMode;
                    if (props.flow.archived) return;
                    if (mode === 'file_exists') {
                      const candidate = guardPathDraft().trim() || 'README.md';
                      setGuardPathDraft(candidate);
                      saveFlowPatch({
                        preRunGuard: {
                          mode,
                          path: candidate,
                          applyOnManual: props.flow.preRunGuard?.applyOnManual === true,
                        },
                      });
                      return;
                    }
                    saveFlowPatch({
                      preRunGuard:
                        mode === 'none'
                          ? { mode: 'none' }
                          : { mode, applyOnManual: props.flow.preRunGuard?.applyOnManual === true },
                    });
                  }}
                />
                <Show when={guardMode() === 'file_exists'}>
                  <div class="flow-guard-path-row">
                    <input
                      type="text"
                      class="flow-guard-path-input"
                      placeholder="e.g. reports/latest.csv"
                      value={guardPathDraft()}
                      disabled={props.flow.archived}
                      onInput={(e) => setGuardPathDraft(e.currentTarget.value)}
                    />
                    <Action
                      disabled={
                        props.flow.archived ||
                        !guardPathDraft().trim() ||
                        guardPathDraft().trim() === props.flow.preRunGuard?.path
                      }
                      onClick={() =>
                        saveFlowPatch({
                          preRunGuard: {
                            mode: 'file_exists',
                            path: guardPathDraft().trim(),
                            applyOnManual: props.flow.preRunGuard?.applyOnManual === true,
                          },
                        })
                      }
                    >
                      {t('save')}
                    </Action>
                  </div>
                </Show>
                <Show when={guardMode() !== 'none'}>
                  <div class="inspector-group">
                    <div class="inspector-group-row">
                      <span class="inspector-group-label">
                        <Icon name="clock" />
                        <span>{tr('Apply on manual runs', '手动运行也生效')}</span>
                      </span>
                      <SwitchControl
                        label={tr('Apply on manual runs', '手动运行也生效')}
                        checked={props.flow.preRunGuard?.applyOnManual === true}
                        disabled={props.flow.archived}
                        onChange={(applyOnManual) =>
                          saveFlowPatch({
                            preRunGuard: {
                              mode: guardMode(),
                              ...(guardMode() === 'file_exists' && props.flow.preRunGuard?.path
                                ? { path: props.flow.preRunGuard.path }
                                : {}),
                              applyOnManual,
                            },
                          })
                        }
                      />
                    </div>
                  </div>
                </Show>
              </section>
            </Show>
          </Show>
        </>
      }
    >
      {(step) => (
        <FlowNodeInspector
          flow={props.flow}
          step={step()}
          isLoopTarget={loopTargetIds().has(step().id)}
          stepState={props.stepResults?.[step().id]}
          readOnly={props.flow.archived}
          onBack={() => props.onSelectStep?.(undefined)}
          onChange={(patch, targetStepId) => {
            const id = targetStepId ?? step()?.id;
            if (id) props.onUpdateStep?.(id, patch);
          }}
          onDelete={() => {
            const id = step()?.id;
            if (id) props.onDeleteStep?.(id);
          }}
          onRunFromHere={() => {
            const id = step()?.id;
            if (id) props.onRunFromStep?.(id);
          }}
          onRunSolo={() => {
            const id = step()?.id;
            if (id) props.onRunSoloStep?.(id);
          }}
        />
      )}
    </Show>
  );
}
