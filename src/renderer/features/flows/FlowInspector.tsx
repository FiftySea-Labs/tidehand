import { resolveFlowAvatar, type AvatarLiveState, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { detectLoopEdges, type FlowStepExecutionState } from '../../../shared/flow-graph';
import type { ExecutorPermissionPolicy, ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { Action, ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, SelectField, SwitchControl } from '../../ui/live';
import { EntitySchedules } from '../operations/EntitySchedules';
import { EntityWebhooks } from '../operations/EntityWebhooks';
import { InspectorCapabilities } from '../../shared/inspector/InspectorCapabilities';
import { ModelSelectionRow } from '../../shared/inspector/ModelSelectionRow';
import { PermissionPolicySection } from '../../shared/inspector/PermissionPolicySection';
import { WorkspaceFolderSection } from '../../shared/inspector/WorkspaceFolderSection';
import { FlowAvatar } from './FlowAvatar';
import { FlowNodeInspector } from './canvas/FlowNodeInspector';
import type { Flow, FlowNotifyPolicy, FlowPreRunGuard, FlowPreRunGuardMode, FlowStep } from './live-types';

/**
 * Structured Flow inspector with a calm right-rail layout:
 * centered identity, two segmented tabs (Definition with version lookup + Settings & Schedules),
 * and selected-node inline editing when a step is picked on the Visual Flow Canvas.
 */
export function FlowInspector(props: {
  flow: Flow;
  liveState?: AvatarLiveState;
  selectedStepId?: string;
  stepResults?: Record<string, FlowStepExecutionState>;
  onSelectStep?: (stepId: string | undefined) => void;
  onUpdateStep?: (stepId: string, patch: Partial<FlowStep>) => void;
  onDeleteStep?: (stepId: string) => void;
  onRunFromStep?: (stepId: string) => void;
  onRunSoloStep?: (stepId: string) => void;
}) {
  const { t } = usePreferences();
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
      avatar: EntityAvatarConfig;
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
          ...(props.flow.avatar !== undefined ? { avatar: props.flow.avatar } : {}),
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
            <AvatarPickerPopover
              entity="flow"
              entityId={props.flow.id}
              name={props.flow.name}
              value={resolveFlowAvatar(props.flow)}
              disabled={props.flow.archived}
              onChange={(next) => saveFlowPatch({ avatar: next })}
            >
              <FlowAvatar flow={props.flow} size="large" state={props.liveState} />
            </AvatarPickerPopover>
            <h2 class="live-wrap">{props.flow.name}</h2>
          </div>

          <ChoiceGroup
            label={t('desktop.base.flowDetails')}
            items={[
              { value: 'definition', label: t('desktop.base.definition') },
              { value: 'settings', label: t('desktop.flows.configure') },
            ]}
            value={tab()}
            onChange={setTab}
          />

          <ErrorNotice error={action.error()} />

          <Show when={tab() === 'definition'}>
            <section class="detail-section">
              <div class="inspector-section-head">
                <h3>{t('desktop.base.definition')}</h3>
                <Show
                  when={props.flow.version > 1}
                  fallback={<span class="flow-meta-pill">v{props.flow.version}</span>}
                >
                  <select
                    class="flow-version-select"
                    aria-label={t('desktop.flows.definitionVersion')}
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
                          {v === props.flow.version ? t('desktop.flows.current') : ''}
                        </option>
                      )}
                    </For>
                  </select>
                </Show>
              </div>
              <div class="inspector-group">
                <div class="flow-def-block">
                  <h4>{t('desktop.base.goal')}</h4>
                  <p class="live-wrap">{displayed().goal}</p>
                </div>
                <Show when={displayed().steps.length}>
                  <div class="flow-def-block">
                    <h4>{t('desktop.base.steps')}</h4>
                    <ol>
                      <For each={displayed().steps}>
                        {(step) => (
                          <li>
                            <span class="live-wrap">{step.instruction}</span>
                            <Show when={step.kind === 'object_call'}>
                              <span class="muted"> · {t('desktop.flows.botCall')}</span>
                            </Show>
                            <Show when={step.kind === 'tool'}>
                              <span class="muted"> · {t('desktop.flows.tool')}</span>
                            </Show>
                            <Show when={!step.required}>
                              <span class="muted"> · {t('common.state.optional')}</span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ol>
                  </div>
                </Show>
                <Show when={displayed().inputFields.length}>
                  <div class="flow-def-block">
                    <h4>{t('desktop.base.inputs')}</h4>
                    <ul class="flow-def-list">
                      <For each={displayed().inputFields}>
                        {(field) => (
                          <li>
                            <strong class="live-wrap">{field.name}</strong>
                            <span class="muted">
                              {field.type} · {field.required ? t('common.state.required') : t('common.state.optional')}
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
                      <h4>{t('desktop.base.output')}</h4>
                      <Show when={displayed().outputMode && displayed().outputMode !== 'markdown'}>
                        <span class="flow-meta-pill">
                          {displayed().outputMode === 'table' ? t('desktop.flows.table') : 'JSON'}
                        </span>
                      </Show>
                    </div>
                    <p class="live-wrap">{displayed().output}</p>
                  </div>
                </Show>
                <Show when={displayed().completion}>
                  <div class="flow-def-block">
                    <h4>{t('desktop.flows.completionCriteria')}</h4>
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
                    <span>{t('desktop.flows.allowWorkspaceWrites')}</span>
                  </span>
                  <SwitchControl
                    label={t('desktop.flows.allowWorkspaceWrites')}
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
              <h3>{t('desktop.flows.notificationsQuietMode')}</h3>
              <ChoiceGroup<FlowNotifyPolicy>
                label={t('desktop.flows.completionNotifications')}
                value={props.flow.notifyPolicy ?? 'always'}
                items={[
                  { value: 'always', label: t('desktop.flows.always') },
                  { value: 'on_error_only', label: t('desktop.flows.errors') },
                  { value: 'never', label: t('common.state.off') },
                ]}
                onChange={(notifyPolicy) => {
                  if (!props.flow.archived) saveFlowPatch({ notifyPolicy });
                }}
              />
              <div class="inspector-group">
                <div class="inspector-group-row">
                  <span class="inspector-group-label">
                    <Icon name="eyeOff" />
                    <span>{t('desktop.flows.quietWhenNoUpdate')}</span>
                  </span>
                  <SwitchControl
                    label={t('desktop.flows.quietWhenNoUpdate')}
                    checked={props.flow.silentWhenNoUpdate === true}
                    disabled={props.flow.archived}
                    onChange={(silentWhenNoUpdate) => saveFlowPatch({ silentWhenNoUpdate })}
                  />
                </div>
              </div>
            </section>
            <Show when={props.flow.workspacePath}>
              <section class="detail-section">
                <h3>{t('desktop.flows.preRunGuard0Token')}</h3>
                <SelectField
                  label={t('desktop.flows.skipCondition')}
                  value={guardMode()}
                  items={[
                    { value: 'none', label: t('common.state.off') },
                    { value: 'workspace_changed', label: t('desktop.flows.onlyWhenWorkspaceChanged') },
                    { value: 'git_dirty', label: t('desktop.flows.onlyWhenGitHasChanges') },
                    { value: 'file_exists', label: t('desktop.flows.onlyWhenTargetFileExists') },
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
                      {t('desktop.base.save')}
                    </Action>
                  </div>
                </Show>
                <Show when={guardMode() !== 'none'}>
                  <div class="inspector-group">
                    <div class="inspector-group-row">
                      <span class="inspector-group-label">
                        <Icon name="clock" />
                        <span>{t('desktop.flows.applyOnManualRuns')}</span>
                      </span>
                      <SwitchControl
                        label={t('desktop.flows.applyOnManualRuns')}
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
