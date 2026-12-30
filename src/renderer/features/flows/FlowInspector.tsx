import type { AvatarLiveState, EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import {
  detectLoopEdges,
  type FlowBranch,
  type FlowStepExecutionState,
  type FlowStepKindShared,
} from '../../../shared/flow-graph';
import type { ExecutorPermissionPolicy, ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canEditFlowConfigForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { ErrorNotice, SelectField, SwitchControl } from '../../ui/live';
import { EntityAutomationSection } from '../operations/EntityAutomationSection';
import {
  InspectorCapabilitiesSubpage,
  InspectorCapabilitiesSummary,
} from '../../shared/inspector/InspectorCapabilities';
import { ModelSelectionRow } from '../../shared/inspector/ModelSelectionRow';
import { PermissionPolicySection } from '../../shared/inspector/PermissionPolicySection';
import { WorkspaceDetailSubpage, WorkspaceSummaryRow } from '../../shared/inspector/WorkspaceFolderSection';
import { FlowNodeInspector } from './canvas/FlowNodeInspector';
import type { Flow, FlowNotifyPolicy, FlowPreRunGuard, FlowPreRunGuardMode, FlowStep } from './live-types';

function stepKindIcon(kind?: FlowStepKindShared): IconName {
  switch (kind) {
    case 'object_call':
      return 'chat';
    case 'tool':
      return 'plug';
    case 'condition':
      return 'compass';
    case 'approval':
      return 'shield';
    case 'flow_call':
    case 'map':
      return 'layers';
    default:
      return 'sparkles';
  }
}

export type FlowInspectorSubpage = 'none' | 'definition' | 'workspace' | 'capabilities' | 'guard';

/**
 * Calm, zero-tab Flow inspector aligned with BOT inspector visual rhythm:
 * 1. Overview (3 airy sections: Description + Steps summary, Runtime & Capabilities, Automation + Notifications/Guard).
 * 2. Four in-inspector drill-down subpages (`definition`, `workspace`, `capabilities`, `guard`).
 * 3. Selected canvas node editor (`FlowNodeInspector`) with step-numbered back navigation.
 */
export function FlowInspector(props: {
  flow: Flow;
  liveState?: AvatarLiveState;
  selectedStepId?: string;
  subpage?: FlowInspectorSubpage;
  onSubpageChange?: (next: FlowInspectorSubpage) => void;
  stepResults?: Record<string, FlowStepExecutionState>;
  onSelectStep?: (stepId: string | undefined) => void;
  onEditBasics?: () => void;
  instructionDrafts?: Record<string, string>;
  onDraftInstruction?: (id: string, value: string) => void;
  registerFlush?: (flush: (() => void) | undefined) => void;
  onUpdateStep?: (stepId: string, patch: Partial<FlowStep>) => void;
  onSetConnection?: (fromStepId: string, targetStepId: string | undefined, branch?: FlowBranch) => void;
  onRunFromStep?: (stepId: string) => void;
  onRunSoloStep?: (stepId: string) => void;
}) {
  const { t } = usePreferences();
  const [localSubpage, setLocalSubpage] = createSignal<FlowInspectorSubpage>('none');
  const [goalExpanded, setGoalExpanded] = createSignal(false);
  const [goalOverflowing, setGoalOverflowing] = createSignal(false);
  let goalParagraphEl: HTMLParagraphElement | undefined;
  let goalResizeObserver: ResizeObserver | undefined;
  const subpage = () => props.subpage ?? localSubpage();
  const setSubpage = (next: FlowInspectorSubpage) => {
    setLocalSubpage(next);
    props.onSubpageChange?.(next);
  };

  function measureGoalOverflow() {
    const el = goalParagraphEl;
    if (!el || goalExpanded()) return;
    setGoalOverflowing(el.scrollHeight > el.clientHeight + 1);
  }

  function bindGoalParagraph(el: HTMLParagraphElement) {
    goalParagraphEl = el;
    goalResizeObserver?.disconnect();
    if (typeof ResizeObserver !== 'undefined') {
      goalResizeObserver = new ResizeObserver(() => measureGoalOverflow());
      goalResizeObserver.observe(el);
    }
    queueMicrotask(measureGoalOverflow);
  }

  onCleanup(() => {
    goalResizeObserver?.disconnect();
  });

  const remote = useRemoteContext();
  const [inspectVersion, setInspectVersion] = createSignal<number | undefined>();
  const [confirmWorkspaceWrite, setConfirmWorkspaceWrite] = createSignal(false);
  const [confirmRollbackVersion, setConfirmRollbackVersion] = createSignal<number | undefined>();
  const [guardPathDraft, setGuardPathDraft] = createSignal(props.flow.preRunGuard?.path ?? '');
  const action = createHostAction();

  createKeyedEffect(
    () => props.flow.id,
    () => {
      setLocalSubpage('none');
      setInspectVersion(undefined);
      setGoalExpanded(false);
    },
  );

  createKeyedEffect(
    () => props.flow.preRunGuard?.path ?? '',
    (next) => {
      setGuardPathDraft(next);
    },
  );

  createKeyedEffect(
    () => props.flow.goal,
    () => {
      setGoalExpanded(false);
      queueMicrotask(measureGoalOverflow);
    },
    { skipInitial: false },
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
  const policy = (): ExecutorPermissionPolicy => props.flow.permissionPolicy ?? 'ask';
  const guardMode = (): FlowPreRunGuardMode => props.flow.preRunGuard?.mode ?? 'none';
  const versions = () => Array.from({ length: props.flow.version }, (_, idx) => props.flow.version - idx);
  const isViewingHistorical = () => Boolean(inspectVersion() && inspectVersion() !== props.flow.version);
  const historical = createHostQuery<Flow>('flows.version', () =>
    isViewingHistorical() ? { flowId: props.flow.id, version: inspectVersion() } : undefined,
  );
  const displayed = () => (isViewingHistorical() ? historical.data() : undefined) ?? props.flow;

  const flowHasWorkspace = () => Boolean(props.flow.workspacePath || props.flow.hasWorkspace);
  const canToggleGoal = () => goalOverflowing() || goalExpanded();

  const outputModeSummary = () => {
    if (props.flow.outputMode === 'table') return t('desktop.flows.tableOutput');
    if (props.flow.outputMode === 'json') return t('desktop.flows.jsonOutput');
    return t('desktop.flows.markdownOutput');
  };

  const definitionSubline = () => {
    const inputsPart =
      props.flow.inputFields.length > 0
        ? t('desktop.flows.inputsCount', { count: props.flow.inputFields.length })
        : t('desktop.flows.noInputs');
    return `${inputsPart} · ${outputModeSummary()} · v${props.flow.version}`;
  };

  const notifyBadgeLabel = () => {
    const notify = props.flow.notifyPolicy ?? 'always';
    if (notify === 'on_error_only') return t('desktop.flows.errors');
    if (notify === 'never') return t('common.state.off');
    return t('desktop.flows.always');
  };

  const guardSubline = () => {
    const parts: string[] = [];
    if (props.flow.silentWhenNoUpdate) parts.push(t('desktop.flows.quietShort'));
    if (flowHasWorkspace() && guardMode() !== 'none') parts.push(t('desktop.flows.guardActiveShort'));
    return parts.join(' · ');
  };

  const policyRank = (p?: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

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
    const isElevating =
      (patch.permissionPolicy !== undefined && policyRank(patch.permissionPolicy) > policyRank(policy())) ||
      (patch.allowShell === true && props.flow.allowShell === false) ||
      (patch.allowWorkspaceWrite === true && props.flow.allowWorkspaceWrite !== true);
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
          ...(isElevating ? { confirmedHighRisk: true } : {}),
        }),
      () => {
        setInspectVersion(undefined);
        refreshHostViews();
      },
    );
  }

  function executeRollback(targetVersion: number, confirmedHighRisk = false) {
    void action.execute(
      () =>
        invoke('flows.rollbackVersion', {
          flowId: props.flow.id,
          targetVersion,
          expectedVersion: props.flow.version,
          ...(confirmedHighRisk ? { confirmedHighRisk: true } : {}),
        }),
      () => {
        setInspectVersion(undefined);
        refreshHostViews();
      },
    );
  }

  function requestRollback(targetVersion: number) {
    const snap = historical.data();
    if (historical.loading() || !snap || snap.version !== targetVersion) return;
    const widensPrivilege =
      policyRank(snap.permissionPolicy ?? 'ask') > policyRank(policy()) ||
      (snap.allowShell !== false && props.flow.allowShell === false) ||
      (snap.allowWorkspaceWrite === true && props.flow.allowWorkspaceWrite !== true);
    if (remote.isRemote() && widensPrivilege) {
      if (!remote.canElevatePrivilege()) {
        remote.notifyPrivilegeElevationUnavailable();
        return;
      }
      setConfirmRollbackVersion(targetVersion);
      return;
    }
    executeRollback(targetVersion, widensPrivilege);
  }

  return (
    <>
      <Show
        when={selectedStep()}
        fallback={
          <Switch
            fallback={
              <>
                <ErrorNotice error={action.error()} />

                {/* Group 1: Description & Steps/Definition Summary */}
                <section class="detail-section inspector-calm-section">
                  <div class="inspector-section-head inspector-hover-row">
                    <h3>{t('desktop.flows.descriptionSection')}</h3>
                    <Show when={!props.flow.archived && props.onEditBasics}>
                      <div class="inspector-hover-actions">
                        <button
                          type="button"
                          class="mini-icon-btn"
                          title={t('desktop.flows.editBasics')}
                          aria-label={t('desktop.flows.editBasics')}
                          onClick={() => props.onEditBasics?.()}
                        >
                          <Icon name="edit" />
                        </button>
                      </div>
                    </Show>
                  </div>

                  <Show when={props.flow.goal?.trim()}>
                    <div class="flow-goal-block">
                      <p ref={bindGoalParagraph} class={['flow-goal-text', { 'is-clamped': !goalExpanded() }]}>
                        {props.flow.goal}
                      </p>
                      <Show when={canToggleGoal()}>
                        <button
                          type="button"
                          class="flow-goal-toggle"
                          aria-expanded={goalExpanded() ? 'true' : 'false'}
                          onClick={() => setGoalExpanded((v) => !v)}
                        >
                          <span>
                            {goalExpanded() ? t('desktop.flows.collapseGoal') : t('desktop.flows.expandGoal')}
                          </span>
                          <Icon name={goalExpanded() ? 'up' : 'down'} />
                        </button>
                      </Show>
                    </div>
                  </Show>

                  <div class="inspector-calm-list">
                    <button type="button" class="inspector-summary-row" onClick={() => setSubpage('definition')}>
                      <div class="inspector-summary-top">
                        <span class="inspector-group-label">
                          <Icon name="checklist" />
                          <span>{t('desktop.flows.stepsAndDefinition')}</span>
                        </span>
                        <span class="inspector-group-pill">
                          <span>{t('desktop.flows.stepsCount', { count: props.flow.steps.length })}</span>
                          <Icon name="next" />
                        </span>
                      </div>
                      <span class="inspector-summary-sub">{definitionSubline()}</span>
                    </button>
                  </div>
                </section>

                {/* Group 2: Runtime & Capabilities (Unified with BOT Inspector) */}
                <section class="detail-section inspector-calm-section">
                  <h3>{t('desktop.flows.runtimeAndCapabilities')}</h3>
                  <div class="inspector-calm-list">
                    <ModelSelectionRow
                      embedded
                      executor={executor()}
                      selection={props.flow.selection}
                      archived={props.flow.archived}
                      readOnly={!canEditFlowConfigForHost(remote.activeHost())}
                      onSave={(selection) => saveFlowPatch({ selection })}
                    />
                    <PermissionPolicySection
                      embedded
                      executorKind="flow"
                      policy={policy()}
                      archived={props.flow.archived}
                      readOnly={!canEditFlowConfigForHost(remote.activeHost())}
                      onChange={(permissionPolicy) => saveFlowPatch({ permissionPolicy })}
                    />
                    <WorkspaceSummaryRow
                      executor={executor()}
                      workspacePath={props.flow.workspacePath}
                      hasWorkspace={props.flow.hasWorkspace}
                      workspaceLabel={props.flow.workspaceLabel}
                      archived={props.flow.archived}
                      onSaveWorkspace={(workspacePath) => saveFlowPatch({ workspacePath })}
                      onOpenDetail={() => setSubpage('workspace')}
                    />
                    <InspectorCapabilitiesSummary
                      embedded
                      executor={executor()}
                      permissionPolicy={policy()}
                      archived={props.flow.archived}
                      allowShell={props.flow.allowShell !== false}
                      browserProfile={props.flow.browserProfile}
                      hasWorkspace={flowHasWorkspace()}
                      onToggleShell={(allowShell) => saveFlowPatch({ allowShell })}
                      onOpenDetail={() => setSubpage('capabilities')}
                    />
                  </div>
                </section>

                {/* Group 3: Automation + Notifications & Guard */}
                <div data-inspector-target="automation">
                  <EntityAutomationSection
                    owner={executor()}
                    archived={props.flow.archived}
                    footerRow={
                      <button type="button" class="inspector-summary-row" onClick={() => setSubpage('guard')}>
                        <div class="inspector-summary-top">
                          <span class="inspector-group-label">
                            <Icon name="sliders" />
                            <span>{t('desktop.flows.notificationsAndGuard')}</span>
                          </span>
                          <span class="inspector-group-pill">
                            <span>{notifyBadgeLabel()}</span>
                            <Icon name="next" />
                          </span>
                        </div>
                        <Show when={guardSubline()}>
                          <span class="inspector-summary-sub">{guardSubline()}</span>
                        </Show>
                      </button>
                    }
                  />
                </div>
              </>
            }
          >
            {/* Subpage 1: Steps & Definition + Historical Versions */}
            <Match when={subpage() === 'definition'}>
              <div class="inspector-subpage">
                <ErrorNotice error={action.error()} />

                <Show when={props.flow.version > 1}>
                  <div class="inspector-subpage-banner">
                    <span>{t('desktop.flows.definitionVersion')}</span>
                    <SelectMenu
                      variant="compact"
                      align="end"
                      class="flow-version-select"
                      ariaLabel={t('desktop.flows.definitionVersion')}
                      value={String(inspectVersion() ?? props.flow.version)}
                      options={versions().map((v) => ({
                        value: String(v),
                        label: `v${v}${v === props.flow.version ? t('desktop.flows.current') : ''}`,
                      }))}
                      onChange={(nextValue) => {
                        const next = Number(nextValue);
                        setInspectVersion(next === props.flow.version ? undefined : next);
                      }}
                    />
                  </div>
                </Show>

                <Show when={isViewingHistorical()}>
                  <div class="inspector-subpage-banner is-stacked">
                    <span>
                      {t('desktop.flows.viewingVersionSnapshot', { version: inspectVersion() ?? props.flow.version })}
                    </span>
                    <div class="inspector-subpage-banner-actions">
                      <Show when={!props.flow.archived && inspectVersion()}>
                        {(targetVer) => (
                          <button
                            type="button"
                            class="inspector-subpage-restore"
                            disabled={
                              action.pending() ||
                              historical.loading() ||
                              !historical.data() ||
                              historical.data()?.version !== targetVer()
                            }
                            onClick={() => requestRollback(targetVer())}
                          >
                            {t('desktop.flows.restoreVersionAs', { version: props.flow.version + 1 })}
                          </button>
                        )}
                      </Show>
                      <button
                        type="button"
                        class="inspector-subpage-reset"
                        onClick={() => setInspectVersion(undefined)}
                      >
                        {t('desktop.flows.backToCurrentVersion', { version: props.flow.version })}
                      </button>
                    </div>
                  </div>
                </Show>

                <Show when={displayed().steps.length > 0}>
                  <section class="inspector-subpage-group">
                    <div class="inspector-subpage-group-head">
                      <h4>{t('desktop.base.steps')}</h4>
                      <Show when={!isViewingHistorical()}>
                        <span>{t('desktop.flows.clickToFocusCanvas')}</span>
                      </Show>
                    </div>
                    <div class="flow-step-index">
                      <For each={displayed().steps}>
                        {(step, idx) => {
                          const st = () => props.stepResults?.[step.id]?.status;
                          return (
                            <button
                              type="button"
                              class={['flow-step-index-row', { 'is-active': props.selectedStepId === step.id }]}
                              disabled={isViewingHistorical()}
                              title={`${idx() + 1}. ${step.title?.trim() || step.instruction}`}
                              onClick={() => props.onSelectStep?.(step.id)}
                            >
                              <span class="flow-step-index-icon">
                                <Icon name={stepKindIcon(step.kind)} />
                              </span>
                              <span class="flow-step-index-copy">
                                <span class="flow-step-index-title">
                                  {idx() + 1}. {step.title?.trim() || step.instruction}
                                </span>
                              </span>
                              <Show when={st()}>
                                {(status) => (
                                  <span
                                    class={[
                                      'flow-run-dot',
                                      `is-${status() === 'succeeded' || status() === 'cached' ? 'success' : status() === 'failed' ? 'danger' : status() === 'running' ? 'live' : status() === 'waiting_approval' ? 'warning' : 'neutral'}`,
                                    ]}
                                  />
                                )}
                              </Show>
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                </Show>

                <section class="inspector-subpage-group">
                  <div class="inspector-subpage-group-head">
                    <h4>{t('desktop.flows.inputOutputContract')}</h4>
                  </div>
                  <div class="flow-def-block">
                    <div class="flow-def-row-head">
                      <h4>{t('desktop.base.inputs')}</h4>
                      <Show when={!displayed().inputFields.length}>
                        <span class="muted">{t('desktop.flows.noInputs')}</span>
                      </Show>
                    </div>
                    <Show when={displayed().inputFields.length > 0}>
                      <ul class="flow-def-list">
                        <For each={displayed().inputFields}>
                          {(field) => (
                            <li>
                              <strong class="live-wrap">{field.name}</strong>
                              <span class="muted">
                                {field.type} ·{' '}
                                {field.required ? t('common.state.required') : t('common.state.optional')}
                              </span>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>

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
                </section>
              </div>
            </Match>

            {/* Subpage 2: Workspace & Folders (+ Flow Workspace Write Toggle) */}
            <Match when={subpage() === 'workspace'}>
              <div data-inspector-target="workspace">
                <ErrorNotice error={action.error()} />
                <WorkspaceDetailSubpage
                  executor={executor()}
                  workspacePath={props.flow.workspacePath}
                  hasWorkspace={props.flow.hasWorkspace}
                  workspaceLabel={props.flow.workspaceLabel}
                  archived={props.flow.archived}
                  onSaveWorkspace={(workspacePath) => saveFlowPatch({ workspacePath })}
                  extraContent={
                    <Show when={flowHasWorkspace()}>
                      <div class="inspector-subpage-row">
                        <span class="inspector-subpage-row-info">
                          <Icon name="edit" />
                          <span class="inspector-subpage-row-copy">
                            <strong>{t('desktop.flows.allowWorkspaceWrites')}</strong>
                          </span>
                        </span>
                        <SwitchControl
                          label={t('desktop.flows.allowWorkspaceWrites')}
                          checked={props.flow.allowWorkspaceWrite === true}
                          disabled={props.flow.archived}
                          onChange={(allowWorkspaceWrite) => {
                            if (allowWorkspaceWrite && remote.isRemote() && props.flow.allowWorkspaceWrite !== true) {
                              if (!remote.canElevatePrivilege()) {
                                remote.notifyPrivilegeElevationUnavailable();
                                return;
                              }
                              setConfirmWorkspaceWrite(true);
                              return;
                            }
                            saveFlowPatch({ allowWorkspaceWrite });
                          }}
                        />
                      </div>
                    </Show>
                  }
                />
              </div>
            </Match>

            {/* Subpage 3: Apps & Skills (Opt-out Capabilities) */}
            <Match when={subpage() === 'capabilities'}>
              <ErrorNotice error={action.error()} />
              <InspectorCapabilitiesSubpage
                executor={executor()}
                permissionPolicy={policy()}
                archived={props.flow.archived}
                allowShell={props.flow.allowShell !== false}
                browserProfile={props.flow.browserProfile}
                hasWorkspace={flowHasWorkspace()}
                onToggleShell={(allowShell) => saveFlowPatch({ allowShell })}
              />
            </Match>

            {/* Subpage 4: Notifications, Quiet Mode & 0-Token Pre-Run Guard */}
            <Match when={subpage() === 'guard'}>
              <div class="inspector-subpage">
                <ErrorNotice error={action.error()} />

                <section class="inspector-subpage-group">
                  <div class="inspector-subpage-group-head">
                    <h4>{t('desktop.flows.notificationsQuietMode')}</h4>
                  </div>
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
                  <div class="inspector-calm-list">
                    <div class="inspector-subpage-row">
                      <span class="inspector-subpage-row-info">
                        <Icon name="eyeOff" />
                        <span class="inspector-subpage-row-copy">
                          <strong>{t('desktop.flows.quietWhenNoUpdate')}</strong>
                        </span>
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

                <section class="inspector-subpage-group">
                  <div class="inspector-subpage-group-head">
                    <h4>{t('desktop.flows.preRunGuard0Token')}</h4>
                  </div>
                  <Show
                    when={flowHasWorkspace()}
                    fallback={
                      <div class="inspector-subpage-banner">
                        <span>{t('desktop.flows.bindWorkspaceForGuard')}</span>
                      </div>
                    }
                  >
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
                      <div class="inspector-calm-list">
                        <div class="inspector-subpage-row">
                          <span class="inspector-subpage-row-info">
                            <Icon name="clock" />
                            <span class="inspector-subpage-row-copy">
                              <strong>{t('desktop.flows.applyOnManualRuns')}</strong>
                            </span>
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
                  </Show>
                </section>
              </div>
            </Match>
          </Switch>
        }
      >
        {(step) => (
          <FlowNodeInspector
            flow={props.flow}
            step={step()}
            instructionDraft={props.instructionDrafts?.[step().id]}
            onDraftInstruction={props.onDraftInstruction}
            registerFlush={props.registerFlush}
            isLoopTarget={loopTargetIds().has(step().id)}
            stepState={props.stepResults?.[step().id]}
            readOnly={props.flow.archived}
            onChange={(patch, targetStepId) => {
              const id = targetStepId ?? step()?.id;
              if (id) props.onUpdateStep?.(id, patch);
            }}
            onSetConnection={props.onSetConnection}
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

      <Show when={confirmWorkspaceWrite()}>
        <Modal
          title={t('desktop.execution.enableWorkspaceWriteConfirmTitle')}
          onClose={() => setConfirmWorkspaceWrite(false)}
        >
          <div class="live-stack">
            <p>{t('desktop.execution.enableWorkspaceWriteConfirmBody')}</p>
            <div class="dialog-footer-actions">
              <Action onClick={() => setConfirmWorkspaceWrite(false)}>{t('desktop.base.cancel')}</Action>
              <Action
                primary
                onClick={() => {
                  setConfirmWorkspaceWrite(false);
                  saveFlowPatch({ allowWorkspaceWrite: true });
                }}
              >
                {t('desktop.execution.enable')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={confirmRollbackVersion()}>
        {(ver) => (
          <Modal
            title={t('desktop.execution.rollbackElevateConfirmTitle')}
            onClose={() => setConfirmRollbackVersion(undefined)}
          >
            <div class="live-stack">
              <p>{t('desktop.execution.rollbackElevateConfirmBody', { version: ver() })}</p>
              <div class="dialog-footer-actions">
                <Action onClick={() => setConfirmRollbackVersion(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action
                  primary
                  onClick={() => {
                    const target = ver();
                    setConfirmRollbackVersion(undefined);
                    executeRollback(target, true);
                  }}
                >
                  {t('desktop.flows.restoreVersionAs', { version: props.flow.version + 1 })}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </>
  );
}
