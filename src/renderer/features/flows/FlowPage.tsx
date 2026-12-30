import { resolveEntityAvatarState, resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { FlowStepExecutionState } from '../../../shared/flow-graph';
import type { Run } from '../../../shared/host';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  invoke,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty } from '../../ui/components';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { collectReadonlyDelegatedRunIds, runToAvatarSnapshot } from '../../shared/avatar/live-state';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { hasScopedPendingAttention } from '../bots/page/session-attention-state';
import { isPending } from '../operations/DesktopAttention';
import type { AttentionItem } from '../operations/live-types';
import {
  FlowOptimizationBody,
  parseFlowOptimizationView,
  type FlowOptimizationBotOption,
  type FlowOptimizationPayloadView,
} from '../operations/inbox/FlowOptimizationBody';
import { FlowAvatar } from './FlowAvatar';
import { FlowBuilderDrawer } from './builder/FlowBuilderDrawer';
import type { FlowBuilderStepDiffItem } from './builder/flow-builder-diff';
import { FlowCanvas } from './canvas/FlowCanvas';
import { FlowInspector, type FlowInspectorSubpage } from './FlowInspector';
import { consumeInspectorSectionFromHash, highlightInspectorTarget } from '../../shared/inspector/inspector-anchor';
import { FlowRunList } from './FlowRunList';
import { FlowRunViewport } from './FlowRunViewport';
import type { Flow } from './live-types';
import { createFlowGraphController } from './page/flow-graph-controller';
import {
  computeActiveRunProgress,
  hasFlowRetrospectiveCandidate,
  needsRequiredFlowInputPrompt,
} from './page/flow-page-helpers';
import { FlowInspectorActions, FlowInspectorLeading } from './page/FlowInspectorChrome';
import { FlowPageModals } from './page/FlowPageModals';
import { createRemoteFlowRunOverlay, mergeRemoteRunOverlay } from '../bots/page/createRemoteRunOverlay';
import '../../shared/execution/execution.css';
import './flows.css';

export { DesktopFlowCatalog } from './page/DesktopFlowCatalog';

export function FlowPage(props: {
  flow: Flow;
  panel: WorkspacePanel;
  remoteActive?: boolean;
  runId?: string;
  reuseRunId?: string;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [surface, setSurface] = createSignal<'canvas' | 'runs'>(props.runId ? 'runs' : 'canvas');
  const [viewedRunId, setViewedRunId] = createSignal<string | undefined>(props.runId);
  const [selectedStepId, setSelectedStepId] = createSignal<string | undefined>();
  const [aiHighlightedStepIds, setAiHighlightedStepIds] = createSignal<ReadonlySet<string>>(new Set());
  let aiHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (aiHighlightTimer !== undefined) {
      clearTimeout(aiHighlightTimer);
      aiHighlightTimer = undefined;
    }
  });
  const [inspectorSubpage, setInspectorSubpage] = createSignal<FlowInspectorSubpage>('none');
  createKeyedEffect(
    () => props.flow.id,
    (flowId) => {
      setSelectedStepId(undefined);
      setAiHighlightedStepIds(new Set<string>());
      if (aiHighlightTimer !== undefined) {
        clearTimeout(aiHighlightTimer);
        aiHighlightTimer = undefined;
      }
      let cleanupHighlight: (() => void) | undefined;
      const applyInspectorDeepLink = () => {
        const section = consumeInspectorSectionFromHash('flow', flowId);
        if (!section) return false;
        if (!props.panel.open) props.panel.toggle();
        if (section === 'workspace') {
          setInspectorSubpage('workspace');
        } else if (section === 'capabilities' || section === 'shell') {
          setInspectorSubpage('capabilities');
        } else {
          setInspectorSubpage('none');
        }
        cleanupHighlight?.();
        cleanupHighlight = highlightInspectorTarget(section);
        return true;
      };
      if (!applyInspectorDeepLink()) {
        setInspectorSubpage('none');
      }
      const onHashChange = () => {
        applyInspectorDeepLink();
      };
      window.addEventListener('hashchange', onHashChange);
      return () => {
        window.removeEventListener('hashchange', onHashChange);
        cleanupHighlight?.();
      };
    },
    { skipInitial: false },
  );
  const [starting, setStarting] = createSignal(false);
  const [startWithModelOverride, setStartWithModelOverride] = createSignal(false);
  const [runMenuOpen, setRunMenuOpen] = createSignal(false);
  let runSplitRef: HTMLDivElement | undefined;
  const [startStepOptions, setStartStepOptions] = createSignal<
    { fromStepId?: string; onlyStepId?: string } | undefined
  >();
  const [rerunTarget, setRerunTarget] = createSignal<Run>();
  const [handoffTarget, setHandoffTarget] = createSignal<Run>();
  const [inspectorMenuAnchor, setInspectorMenuAnchor] = createSignal<{ x: number; y: number }>();
  const [editing, setEditing] = createSignal(false);
  const [retroExpanded, setRetroExpanded] = createSignal(false);
  const [instructionDrafts, setInstructionDrafts] = createSignal<Record<string, string>>({});
  const [preparingRun, setPreparingRun] = createSignal(false);
  let flushInspector: (() => void) | undefined;
  let pageActive = true;
  onCleanup(() => {
    pageActive = false;
  });
  const invalidStep = createMemo(() =>
    props.flow.steps.find((s) => {
      const draft = instructionDrafts()[s.id];
      return typeof draft === 'string' && !draft.trim();
    }),
  );
  createKeyedEffect(
    () => props.flow.id,
    () => setInstructionDrafts({}),
  );
  createEffect(
    () => props.flow.steps,
    (steps) => {
      setInstructionDrafts((prev) => {
        const outstanding = Object.entries(prev).filter(([id, text]) => {
          const step = steps.find((s) => s.id === id);
          return step && (!text.trim() || step.instruction.trim() !== text.trim());
        });
        return outstanding.length === Object.keys(prev).length ? prev : Object.fromEntries(outstanding);
      });
    },
  );
  const [graphSaveError, setGraphSaveError] = createSignal<unknown>();
  const quickAction = createHostAction();
  const retroQuery = createHostQuery<{
    flowId: string;
    inFlight: boolean;
    lastFailure?: {
      at: number;
      reason: string;
      detail?: string;
      runId?: string;
      flowVersion: number;
    };
    items: Array<Record<string, unknown>>;
  }>('flows.retrospective.list', () => ({ flowId: props.flow.id }));
  const handoffBotsQuery = createHostQuery<Array<{ id: string; name: string; archived?: boolean }>>(
    'bots.list',
    () => ({}),
  );
  const activeBotOptions = createMemo<FlowOptimizationBotOption[]>(() =>
    (handoffBotsQuery.data() ?? []).filter((b) => !b.archived).map((b) => ({ id: b.id, name: b.name })),
  );
  const pendingRetroSuggestion = createMemo<FlowOptimizationPayloadView | undefined>(() => {
    const raw = retroQuery.data()?.items?.[0];
    if (!raw || raw.status !== 'pending') return undefined;
    return parseFlowOptimizationView(raw, {
      ref: String(raw.id ?? ''),
      flowId: props.flow.id,
      flowName: props.flow.name,
      title: String(raw.title ?? ''),
      summary: String(raw.summary ?? ''),
    });
  });
  const retroInFlight = () => retroQuery.data()?.inFlight === true;
  const lastRetroFailure = () => retroQuery.data()?.lastFailure;
  const retroForbidden = () => {
    const err = retroQuery.error() as { code?: string } | undefined;
    return err?.code === 'ACL_FORBIDDEN';
  };
  createKeyedEffect(
    () => props.flow.id,
    () => {
      setRetroExpanded(false);
    },
  );
  const graphController = createFlowGraphController({
    getFlow: () => props.flow,
    getSurface: surface,
    onError: setGraphSaveError,
    onClearSelectedStep: () => setSelectedStepId(undefined),
  });

  // Keep viewed run & surface reactive when navigating between `/flows/:id` and `/flows/:id/runs/:runId`
  createEffect(
    () => props.runId,
    (nextRunId, prevRunId) => {
      if (nextRunId && nextRunId !== prevRunId) {
        setViewedRunId(nextRunId);
        setSurface('runs');
      } else if (!nextRunId && prevRunId) {
        setSurface('canvas');
      }
    },
  );

  const history = createHostQuery<Run[]>('flows.history', () => ({ flowId: props.flow.id }), true);
  const activeRunId = () => viewedRunId() ?? props.runId;
  const targetRunId = createMemo(() => activeRunId() ?? history.data()?.[0]?.id);
  const { remoteLiveByRun } = createRemoteFlowRunOverlay({
    flowId: () => props.flow.id,
    runs: () => history.data() ?? [],
    selectedRunId: targetRunId,
    isRemote: () => remote.isRemote(),
    activeHostId: () => remote.activeHost()?.hostId,
  });
  const liveHistory = createMemo(() => {
    const live = remoteLiveByRun();
    return (history.data() ?? []).map((item) => mergeRemoteRunOverlay(item, live[item.id]));
  });
  const fromHistory = () => liveHistory().find((item) => item.id === activeRunId());
  const requested = createHostQuery<Run>(
    'runs.get',
    () => (targetRunId() ? { runId: targetRunId() } : undefined),
    true,
  );
  const prior = createHostQuery<Run>('runs.get', () => (props.reuseRunId ? { runId: props.reuseRunId } : undefined));
  const owns = (item?: Run) => item?.request.executor.kind === 'flow' && item.request.executor.id === props.flow.id;
  const selected = () => {
    const id = targetRunId();
    const rawFull = owns(requested.data()) && requested.data()?.id === id ? requested.data() : undefined;
    const base = rawFull ?? (activeRunId() ? fromHistory() : liveHistory()[0]);
    if (!base) return undefined;
    return mergeRemoteRunOverlay(base, remoteLiveByRun()[base.id]);
  };
  const activeRun = () => liveHistory().find((run) => activeRunStatuses.has(run.status) && run.status !== 'queued');
  const hasAttentionOrLive = () =>
    liveHistory().some(
      (run) => activeRunStatuses.has(run.status) || run.status === 'waiting_approval' || run.status === 'waiting_input',
    );
  const liveAttentions = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const flowLiveState = () => {
    if (
      !props.flow.archived &&
      hasScopedPendingAttention(liveAttentions.data(), liveHistory(), { flowId: props.flow.id })
    ) {
      return 'waiting' as const;
    }
    const readonlyDelegatedRunIds = collectReadonlyDelegatedRunIds(liveAttentions.data() ?? [], isPending);
    return resolveEntityAvatarState({
      runs: liveHistory().map((run) => runToAvatarSnapshot(run, { selected: true, readonlyDelegatedRunIds })),
      archived: props.flow.archived,
      paused: props.flow.paused,
    });
  };
  const flowPath = () => `flows/${props.flow.id}`;

  const activeProgress = createMemo(() => {
    const running = activeRun();
    if (!running) return undefined;
    const results = running.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;
    return computeActiveRunProgress(results, props.flow.steps.length);
  });

  function showNotice(text: string) {
    toast.success(text);
  }

  function focusRun(runId: string, switchToRuns: boolean) {
    setStarting(false);
    setStartWithModelOverride(false);
    setStartStepOptions(undefined);
    setRerunTarget(undefined);
    setViewedRunId(runId);
    refreshHostViews();
    if (switchToRuns) {
      setSurface('runs');
      go(`${flowPath()}/runs/${runId}`);
    }
  }

  const [runsStageShellEl, setRunsStageShellEl] = createSignal<HTMLDivElement>();
  const [runsStageScrollEl, setRunsStageScrollEl] = createSignal<HTMLDivElement>();

  function openRunInRunsPane(runId: string) {
    setViewedRunId(runId);
    setSurface('runs');
    go(`${flowPath()}/runs/${runId}`);
  }

  async function readyToRun() {
    if (preparingRun() || quickAction.pending() || props.flow.archived) return false;
    flushInspector?.();
    const invalid = invalidStep();
    if (invalid) {
      handleSelectStep(invalid.id);
      showNotice(t('desktop.flows.instructionRequired'));
      return false;
    }
    setPreparingRun(true);
    try {
      const ok = await graphController.waitForSave(instructionDrafts);
      if (pageActive && !ok && !graphSaveError()) showNotice(t('desktop.flows.instructionNotSaved'));
      return pageActive && ok && !invalidStep();
    } finally {
      setPreparingRun(false);
    }
  }

  async function handlePrimaryRunClick() {
    if (!(await readyToRun())) return;
    if (props.flow.archived) return;
    setStartStepOptions(undefined);
    if (props.flow.inputFields.length === 0) {
      void quickAction.execute(
        () => invoke<{ runId: string }>('flows.start', { flowId: props.flow.id, requestId: requestId(), input: {} }),
        (res) => focusRun(res.runId, surface() === 'runs'),
      );
      return;
    }
    setStarting(true);
  }

  function cancelRun(runId: string) {
    void quickAction.execute(() => invoke('runs.cancel', { runId }), refreshHostViews);
  }

  function resumeQueuedRun(runId: string) {
    void quickAction.execute(() => invoke('runs.resumePausedQueue', { runId }), refreshHostViews);
  }

  const stepResults = () => selected()?.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;

  function handleSelectStep(stepId: string | undefined) {
    setSelectedStepId(stepId);
    if (stepId && !props.panel.open) {
      props.panel.toggle();
    }
  }

  function handleBuilderAfterEdit(result: { flowVersion: number; stepDiff: FlowBuilderStepDiffItem[] }) {
    refreshHostViews();
    const changedIds = new Set(result.stepDiff.filter((item) => item.change !== 'removed').map((item) => item.stepId));
    if (aiHighlightTimer !== undefined) {
      clearTimeout(aiHighlightTimer);
      aiHighlightTimer = undefined;
    }
    if (changedIds.size > 0) {
      setAiHighlightedStepIds(changedIds);
      aiHighlightTimer = setTimeout(() => {
        setAiHighlightedStepIds(new Set<string>());
        aiHighlightTimer = undefined;
      }, 3500);
    }
  }

  async function handleBuilderRollback(input: { targetVersion: number; expectedVersion: number }) {
    const restored = await invoke<Flow>('flows.rollbackVersion', {
      flowId: props.flow.id,
      targetVersion: input.targetVersion,
      expectedVersion: input.expectedVersion,
    });
    refreshHostViews();
    showNotice(
      t('desktop.flows.restoredVersionToast', {
        from: input.targetVersion,
        to: restored?.version ?? input.expectedVersion + 1,
      }),
    );
  }

  async function runFromStep(stepId: string) {
    if (!(await readyToRun())) return;
    if (needsRequiredFlowInputPrompt(props.flow.inputFields, selected()?.request.input)) {
      setStartStepOptions({ fromStepId: stepId });
      setStarting(true);
      return;
    }
    void quickAction.execute(
      () =>
        invoke<{ runId: string }>('flows.start', {
          flowId: props.flow.id,
          requestId: requestId(),
          input: selected()?.request.input ?? {},
          fromStepId: stepId,
        }),
      (res) => {
        focusRun(res.runId, false);
        showNotice(t('desktop.flows.startedFromStep', { stepId }));
      },
    );
  }

  async function runSoloStep(stepId: string) {
    if (!(await readyToRun())) return;
    if (needsRequiredFlowInputPrompt(props.flow.inputFields, selected()?.request.input)) {
      setStartStepOptions({ onlyStepId: stepId });
      setStarting(true);
      return;
    }
    void quickAction.execute(
      () =>
        invoke<{ runId: string }>('flows.start', {
          flowId: props.flow.id,
          requestId: requestId(),
          input: selected()?.request.input ?? {},
          onlyStepId: stepId,
        }),
      (res) => {
        focusRun(res.runId, false);
        showNotice(t('desktop.flows.runningStepSolo', { stepId }));
      },
    );
  }

  return (
    <>
      <WorkspaceLayout
        fullBleed
        panel={props.panel}
        name={props.flow.name}
        inspectorLabel={t('desktop.base.flowDetails')}
        inspectorTitle={props.flow.name}
        inspectorSubtitle={
          props.flow.paused
            ? `${t('common.state.paused')} · ${t('desktop.flows.stepsMeta', {
                version: props.flow.version,
                count: props.flow.steps.length,
              })}`
            : t('desktop.flows.stepsMeta', {
                version: props.flow.version,
                count: props.flow.steps.length,
              })
        }
        onEditInspectorIdentity={
          !selectedStepId() && inspectorSubpage() === 'none' && !props.flow.archived
            ? () => setEditing(true)
            : undefined
        }
        headerLeading={
          <div class="flow-header-seg-wrap">
            <ChoiceGroup
              label={t('desktop.flows.flowView')}
              items={[
                { value: 'canvas', label: t('desktop.flows.canvas') },
                { value: 'runs', label: t('desktop.base.runs') },
              ]}
              value={surface()}
              onChange={(next) => {
                setSurface(next);
                if (next === 'canvas') {
                  if (props.runId) go(flowPath());
                } else if (selected()) {
                  go(`${flowPath()}/runs/${selected()!.id}`);
                }
              }}
            />
            <Show when={hasAttentionOrLive() && surface() === 'canvas'}>
              <span class="flow-header-live-dot" title={t('desktop.flows.inProgress')} />
            </Show>
            <Show when={props.flow.paused}>
              <span class="flow-paused-dot" title={t('common.state.paused')} />
            </Show>
          </div>
        }
        actions={
          <div class="flow-header-actions">
            <Show
              when={activeRun()}
              fallback={
                <Show
                  when={props.flow.inputFields.length === 0 && !props.flow.archived}
                  fallback={
                    <Action
                      icon="play"
                      primary
                      disabled={
                        Boolean(invalidStep()) || preparingRun() || props.flow.archived || quickAction.pending()
                      }
                      onClick={handlePrimaryRunClick}
                    >
                      {t('desktop.base.run')}
                    </Action>
                  }
                >
                  <div ref={runSplitRef} class="flow-run-split">
                    <button
                      type="button"
                      class="flow-run-split-main"
                      disabled={Boolean(invalidStep()) || preparingRun() || quickAction.pending()}
                      onClick={() => {
                        setRunMenuOpen(false);
                        void handlePrimaryRunClick();
                      }}
                    >
                      <Icon name="play" size="sm" />
                      <span>{t('desktop.base.run')}</span>
                    </button>
                    <span class="flow-run-split-divider" aria-hidden="true" />
                    <button
                      type="button"
                      class={['flow-run-split-toggle', { 'is-open': runMenuOpen() }]}
                      disabled={quickAction.pending()}
                      aria-haspopup="menu"
                      aria-expanded={runMenuOpen() ? 'true' : 'false'}
                      aria-label={t('desktop.flows.runOptions')}
                      title={t('desktop.flows.runOptions')}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRunMenuOpen((open) => !open);
                      }}
                    >
                      <Icon name="down" size="xs" />
                    </button>
                  </div>
                  <AnchoredMenuPortal
                    open={runMenuOpen()}
                    anchorEl={runSplitRef}
                    align="end"
                    minWidth={200}
                    class="sidebar-context-menu flow-run-menu"
                    onClose={() => setRunMenuOpen(false)}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      class="nav-link"
                      onClick={async () => {
                        setRunMenuOpen(false);
                        if (!(await readyToRun())) return;
                        setStartWithModelOverride(true);
                        setStarting(true);
                      }}
                    >
                      <Icon name="sparkles" size="sm" />
                      <span>{t('desktop.flows.runWithAnotherModel')}</span>
                    </button>
                  </AnchoredMenuPortal>
                </Show>
              }
            >
              {(running) => (
                <>
                  <Show when={activeProgress()}>
                    {(prog) => (
                      <span class="flow-header-progress">
                        {t('desktop.flows.stepsProgress', { done: prog().done, total: prog().total })}
                      </span>
                    )}
                  </Show>
                  <Action
                    icon="close"
                    disabled={running().status === 'cancelling' || quickAction.pending()}
                    onClick={() => cancelRun(running().id)}
                  >
                    {running().status === 'cancelling' ? t('desktop.flows.stopping') : t('common.action.stop')}
                  </Action>
                </>
              )}
            </Show>
          </div>
        }
        inspectorLeading={
          selectedStepId() || inspectorSubpage() !== 'none' ? (
            <FlowInspectorLeading
              flow={props.flow}
              selectedStepId={selectedStepId()}
              inspectorSubpage={inspectorSubpage()}
              onClearSelectedStep={() => setSelectedStepId(undefined)}
              onClearSubpage={() => setInspectorSubpage('none')}
            />
          ) : undefined
        }
        inspectorMark={
          <AvatarPickerPopover
            entity="flow"
            entityId={props.flow.id}
            name={props.flow.name}
            value={resolveFlowAvatar(props.flow)}
            disabled={props.flow.archived || quickAction.pending() || (remote.isRemote() && !remote.canManage())}
            onChange={(next: EntityAvatarConfig) => {
              void quickAction.execute(
                () =>
                  invoke('flows.save', {
                    id: props.flow.id,
                    expectedVersion: props.flow.version,
                    avatar: next,
                  }),
                () => {
                  refreshHostViews();
                },
              );
            }}
          >
            <FlowAvatar flow={props.flow} size="small" state={flowLiveState()} alive hoverWake />
          </AvatarPickerPopover>
        }
        mark={<FlowAvatar flow={props.flow} size="small" state={flowLiveState()} alive hoverWake />}
        inspectorActions={
          <FlowInspectorActions
            flow={props.flow}
            selectedStepId={selectedStepId()}
            inspectorSubpage={inspectorSubpage()}
            inspectorMenuAnchor={inspectorMenuAnchor()}
            onSetInspectorMenuAnchor={setInspectorMenuAnchor}
            onEditBasics={() => setEditing(true)}
            onDeleteStep={graphController.deleteSelectedStep}
          />
        }
        inspector={
          <Show when={props.panel.open}>
            <FlowInspector
              flow={props.flow}
              liveState={flowLiveState()}
              selectedStepId={selectedStepId()}
              subpage={inspectorSubpage()}
              onSubpageChange={setInspectorSubpage}
              stepResults={stepResults()}
              onSelectStep={handleSelectStep}
              onEditBasics={() => setEditing(true)}
              instructionDrafts={instructionDrafts()}
              onDraftInstruction={(id, value) => setInstructionDrafts((prev) => ({ ...prev, [id]: value }))}
              registerFlush={(flush) => {
                flushInspector = flush;
              }}
              onUpdateStep={graphController.updateSelectedStep}
              onSetConnection={graphController.setStepConnection}
              onRunFromStep={runFromStep}
              onRunSoloStep={runSoloStep}
            />
          </Show>
        }
      >
        <div class="flow-workspace-shell">
          <Show when={invalidStep()}>
            {(step) => (
              <button type="button" class="text-link" onClick={() => handleSelectStep(step().id)}>
                {step().title || step().id} · {t('desktop.flows.instructionRequired')}
              </button>
            )}
          </Show>
          <Show when={graphSaveError() ?? quickAction.error()}>
            <div class="flow-error-banner">
              <ErrorNotice error={graphSaveError() ?? quickAction.error()} />
            </div>
          </Show>

          <Show when={surface() === 'canvas'}>
            <Show when={selected()}>
              {(run) => (
                <div class="flow-canvas-attention-dock">
                  <InlineAttentionCard
                    runs={[run()]}
                    executorKind="flow"
                    flow={props.flow}
                    lineageScope={{ flowId: props.flow.id }}
                  />
                </div>
              )}
            </Show>
            <FlowCanvas
              flow={props.flow}
              selectedStepId={selectedStepId()}
              highlightedStepIds={aiHighlightedStepIds()}
              runs={history.data()}
              selectedRun={selected()}
              stepResults={stepResults()}
              readOnly={props.flow.archived}
              onSelectStep={handleSelectStep}
              onSelectRun={(runId) => setViewedRunId(runId)}
              onOpenRunResult={openRunInRunsPane}
              onEditBasics={!props.flow.archived ? () => setEditing(true) : undefined}
              onCommitGraph={graphController.commitGraph}
              onCommitLayout={graphController.commitLayout}
              onRunFromStep={runFromStep}
              onRegisterDeleteStep={graphController.registerCanvasDeleteStep}
            />
            <FlowBuilderDrawer
              flow={props.flow}
              selectedStepId={selectedStepId()}
              readOnly={props.flow.archived || (remote.isRemote() && !remote.canManage())}
              onFocusStep={(stepId) => {
                if (props.flow.steps.some((step) => step.id === stepId)) {
                  handleSelectStep(stepId);
                }
              }}
              onAfterEdit={handleBuilderAfterEdit}
              onRollbackVersion={handleBuilderRollback}
            />
          </Show>

          <Show when={surface() === 'runs'}>
            <div class="flow-runs-split">
              <aside class="flow-runs-rail" aria-label={t('desktop.base.runHistory')}>
                <Loading active={history.loading()} />
                <ErrorNotice error={history.error()} onRetry={history.refresh} />
                <Show when={history.data()}>
                  {(list) => (
                    <FlowRunList
                      flowId={props.flow.id}
                      runs={list()}
                      selectedId={selected()?.id}
                      onSelect={openRunInRunsPane}
                      onResumeQueued={resumeQueuedRun}
                      onCancelQueued={cancelRun}
                    />
                  )}
                </Show>
              </aside>
              <div ref={setRunsStageShellEl} class="flow-runs-stage-shell">
                <div ref={setRunsStageScrollEl} class="flow-runs-stage">
                  <div class="flow-runs-stage-inner">
                    <Loading active={requested.loading()} />
                    <ErrorNotice error={requested.error()} onRetry={requested.refresh} />

                    <Show
                      when={pendingRetroSuggestion()}
                      fallback={
                        <Show
                          when={
                            !props.flow.archived &&
                            !retroForbidden() &&
                            (retroInFlight() ||
                              Boolean(lastRetroFailure()) ||
                              hasFlowRetrospectiveCandidate(history.data() ?? [], props.flow.version))
                          }
                        >
                          <div class="flow-retro-strip is-subtle">
                            <span
                              class={
                                !retroInFlight() && lastRetroFailure() ? 'flow-retro-dot is-error' : 'flow-retro-dot'
                              }
                              aria-hidden="true"
                            />
                            <span
                              class="flow-retro-strip-text"
                              title={!retroInFlight() ? lastRetroFailure()?.detail : undefined}
                            >
                              {retroInFlight()
                                ? t('desktop.flows.analyzingFailures')
                                : lastRetroFailure()
                                  ? t('desktop.flows.analysisFailed')
                                  : t('desktop.flows.suggestionStrip', { version: props.flow.version })}
                            </span>
                            <Show when={!retroInFlight()}>
                              <button
                                type="button"
                                class="flow-retro-strip-btn"
                                disabled={quickAction.pending()}
                                onClick={() => {
                                  void quickAction.execute(
                                    () => invoke('flows.retrospective.trigger', { flowId: props.flow.id }),
                                    () => {
                                      showNotice(t('desktop.flows.analysisQueued'));
                                      retroQuery.refresh();
                                      refreshHostViews();
                                    },
                                  );
                                }}
                              >
                                {lastRetroFailure()
                                  ? t('desktop.flows.retryAnalysis')
                                  : t('desktop.flows.analyzeFailures')}
                              </button>
                            </Show>
                          </div>
                        </Show>
                      }
                    >
                      {(suggestion) => (
                        <div class="flow-retro-wrap">
                          <div class="flow-retro-strip">
                            <span class="flow-retro-dot" aria-hidden="true" />
                            <span class="flow-retro-strip-text">
                              <strong>
                                {t('desktop.flows.suggestionStrip', { version: suggestion().baseFlowVersion })}
                              </strong>
                              {' · '}
                              <span>{suggestion().title}</span>
                            </span>
                            <button
                              type="button"
                              class="flow-retro-strip-btn"
                              aria-expanded={retroExpanded() ? 'true' : 'false'}
                              onClick={() => setRetroExpanded((v) => !v)}
                            >
                              {retroExpanded()
                                ? t('desktop.flows.hideSuggestion')
                                : t('desktop.flows.reviewSuggestion')}
                            </button>
                          </div>
                          <Show when={retroExpanded()}>
                            <div class="flow-retro-disclosure">
                              <FlowOptimizationBody
                                view={suggestion()}
                                busy={quickAction.pending()}
                                remoteActive={props.remoteActive}
                                defaultExpanded
                                bots={activeBotOptions()}
                                onOpenRun={(_fid, runId) => openRunInRunsPane(runId)}
                                onOpenBrowserProfile={(profileKey) => {
                                  void invoke('browser.openWindow', { profileKey }).catch(() => {});
                                }}
                                onApply={(view) => {
                                  void quickAction.execute(
                                    () =>
                                      invoke<{ flow: { version: number } }>('flows.retrospective.apply', {
                                        suggestionId: view.suggestionId,
                                        expectedFlowVersion: view.baseFlowVersion,
                                      }),
                                    (res) => {
                                      setRetroExpanded(false);
                                      const nextVer = (res as { flow?: { version?: number } })?.flow?.version;
                                      showNotice(
                                        t('inbox.flowOpt.appliedToast', {
                                          name: props.flow.name,
                                          version: nextVer ?? view.baseFlowVersion + 1,
                                        }),
                                      );
                                      retroQuery.refresh();
                                      refreshHostViews();
                                    },
                                  );
                                }}
                                onDismiss={(view) => {
                                  void quickAction.execute(
                                    () =>
                                      invoke('flows.retrospective.dismiss', {
                                        suggestionId: view.suggestionId,
                                      }),
                                    () => {
                                      setRetroExpanded(false);
                                      retroQuery.refresh();
                                      refreshHostViews();
                                    },
                                  );
                                }}
                                onHandoffToBot={(view, botId) => {
                                  void quickAction.execute(
                                    () =>
                                      invoke<{ botId: string; sessionId: string }>('flows.retrospective.handoffToBot', {
                                        suggestionId: view.suggestionId,
                                        ...(botId ? { botId } : {}),
                                        requestId: requestId(),
                                      }),
                                    (res) => {
                                      const target = res as { botId?: string; sessionId?: string };
                                      setRetroExpanded(false);
                                      retroQuery.refresh();
                                      refreshHostViews();
                                      if (target.botId) {
                                        go(
                                          target.sessionId
                                            ? `bots/${target.botId}/${target.sessionId}`
                                            : `bots/${target.botId}`,
                                        );
                                      }
                                    },
                                  );
                                }}
                              />
                            </div>
                          </Show>
                        </div>
                      )}
                    </Show>

                    <Show
                      when={selected()}
                      fallback={
                        <Show when={!history.loading()}>
                          <Empty icon="clock" label={t('desktop.base.noRuns')} />
                        </Show>
                      }
                    >
                      {(run) => (
                        <FlowRunViewport
                          flow={props.flow}
                          run={run()}
                          onSelectRun={openRunInRunsPane}
                          onRerun={async (target) => {
                            if (await readyToRun()) setRerunTarget(target);
                          }}
                          onHandoff={(target) => setHandoffTarget(target)}
                          onRunFromStep={runFromStep}
                          onRunSoloStep={runSoloStep}
                          onNotice={showNotice}
                          scrollStage={runsStageShellEl()}
                          scrollContainer={runsStageScrollEl()}
                        />
                      )}
                    </Show>

                    <Show when={props.reuseRunId && !props.flow.archived}>
                      <Loading active={prior.loading()} />
                      <ErrorNotice error={prior.error()} onRetry={prior.refresh} />
                    </Show>
                  </div>
                </div>
              </div>
            </div>
          </Show>
        </div>
      </WorkspaceLayout>

      <FlowPageModals
        flow={props.flow}
        flowPath={flowPath()}
        surface={surface()}
        starting={starting()}
        startStepOptions={startStepOptions()}
        initialShowOverride={startWithModelOverride()}
        onCloseStart={() => {
          setStarting(false);
          setStartWithModelOverride(false);
          setStartStepOptions(undefined);
        }}
        onFocusRun={focusRun}
        rerunTarget={rerunTarget()}
        onCloseRerun={() => setRerunTarget(undefined)}
        reuseRunId={invalidStep() || graphSaveError() ? undefined : props.reuseRunId}
        priorRun={prior.data()}
        ownsPriorRun={owns(prior.data())}
        handoffTarget={handoffTarget()}
        onCloseHandoff={() => setHandoffTarget(undefined)}
        editing={editing()}
        onCloseEdit={() => setEditing(false)}
      />
    </>
  );
}
