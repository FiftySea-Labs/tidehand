import { resolveEntityAvatarState, resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import {
  makeEdgeId,
  resolveFlowGraph,
  type FlowBranch,
  type FlowEdge,
  type FlowPoint,
  type FlowStepExecutionState,
  type FlowViewport,
} from '../../../shared/flow-graph';
import type { Data, Run } from '../../../shared/host';
import { EntityActionMenu } from '../../app/EntityActionMenu';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  invoke,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { go, href } from '../../app/navigation';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, IconButton, Modal, PageHead } from '../../ui/components';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading } from '../../ui/live';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { runToAvatarSnapshot } from '../../shared/avatar/live-state';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import {
  FlowOptimizationBody,
  parseFlowOptimizationView,
  type FlowOptimizationBotOption,
  type FlowOptimizationPayloadView,
} from '../operations/inbox/FlowOptimizationBody';
import { FlowAvatar } from './FlowAvatar';
import { FlowCanvas } from './canvas/FlowCanvas';
import { FlowEditor } from './FlowEditor';
import { FlowHandoffModal } from './FlowHandoffModal';
import { FlowInspector, type FlowInspectorSubpage } from './FlowInspector';
import { consumeInspectorSectionFromHash, highlightInspectorTarget } from '../../shared/inspector/inspector-anchor';
import { FlowRunList } from './FlowRunList';
import { FlowRunViewport } from './FlowRunViewport';
import { FlowStartModal } from './FlowStartModal';
import type { Flow, FlowStep } from './live-types';
import '../../shared/execution/execution.css';
import './flows.css';

export function DesktopFlowCatalog(props: { flows: Flow[]; onNew: () => void; initial?: 'active' | 'archived' }) {
  const { t } = usePreferences();
  const [view, setView] = createSignal<'active' | 'archived'>(props.initial ?? 'active');
  const visible = () => props.flows.filter((flow) => flow.archived === (view() === 'archived'));
  return (
    <section class="page">
      <PageHead
        title={t('desktop.base.flows')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('desktop.base.newFlow')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.flows')}
        items={[
          { value: 'active', label: t('desktop.base.active') },
          { value: 'archived', label: t('desktop.base.archived') },
        ]}
        value={view()}
        onChange={setView}
      />
      <Show
        when={visible().length}
        fallback={
          <Empty
            icon="checklist"
            label={t(view() === 'archived' ? 'desktop.base.noArchivedFlows' : 'desktop.base.noFlows')}
          />
        }
      >
        <div class="entry-list">
          <For each={visible()}>
            {(flow) => (
              <a class="entry" href={href(`flows/${flow.id}`)}>
                <FlowAvatar flow={flow} size="medium" state={flow.paused ? 'offline' : 'idle'} />
                <span class="entry-copy">
                  <strong>{flow.name}</strong>
                  <span>{flow.goal}</span>
                </span>
                <Icon name="next" />
              </a>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}

export function FlowPage(props: {
  flow: Flow;
  panel: WorkspacePanel;
  remoteActive?: boolean;
  runId?: string;
  reuseRunId?: string;
}) {
  const { t } = usePreferences();
  const [surface, setSurface] = createSignal<'canvas' | 'runs'>(props.runId ? 'runs' : 'canvas');
  const [viewedRunId, setViewedRunId] = createSignal<string | undefined>(props.runId);
  const [selectedStepId, setSelectedStepId] = createSignal<string | undefined>();
  const [inspectorSubpage, setInspectorSubpage] = createSignal<FlowInspectorSubpage>('none');
  createKeyedEffect(
    () => props.flow.id,
    (flowId) => {
      setSelectedStepId(undefined);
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
  const [importing, setImporting] = createSignal(false);
  const [importText, setImportText] = createSignal('');
  const [archiveConfirm, setArchiveConfirm] = createSignal(false);
  const [archiveError, setArchiveError] = createSignal<unknown>();
  const [notice, setNotice] = createSignal<string>();
  const [retroExpanded, setRetroExpanded] = createSignal(false);
  const [graphSaveError, setGraphSaveError] = createSignal<unknown>();
  const quickAction = createHostAction();
  const retroQuery = createHostQuery<{
    flowId: string;
    inFlight: boolean;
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
  let commitChain: Promise<void> = Promise.resolve();
  let queuedGraphState:
    | { flowId: string; version: number; steps: FlowStep[]; edges: FlowEdge[]; layout?: Flow['layout'] }
    | undefined;
  let canvasDeleteStep: ((stepId: string) => void) | undefined;
  const moreMenuId = createUniqueId();
  let moreMenuRef: HTMLDivElement | undefined;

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
  const fromHistory = () => history.data()?.find((item) => item.id === activeRunId());
  const targetRunId = createMemo(() => activeRunId() ?? history.data()?.[0]?.id);
  const requested = createHostQuery<Run>(
    'runs.get',
    () => (targetRunId() ? { runId: targetRunId() } : undefined),
    true,
  );
  const prior = createHostQuery<Run>('runs.get', () => (props.reuseRunId ? { runId: props.reuseRunId } : undefined));
  const owns = (item?: Run) => item?.request.executor.kind === 'flow' && item.request.executor.id === props.flow.id;
  const selected = () => {
    const id = targetRunId();
    const full = owns(requested.data()) && requested.data()?.id === id ? requested.data() : undefined;
    return full ?? (activeRunId() ? fromHistory() : history.data()?.[0]);
  };
  const activeRun = () =>
    (history.data() ?? []).find((run) => activeRunStatuses.has(run.status) && run.status !== 'queued');
  const hasAttentionOrLive = () =>
    (history.data() ?? []).some(
      (run) => activeRunStatuses.has(run.status) || run.status === 'waiting_approval' || run.status === 'waiting_input',
    );
  const flowLiveState = () =>
    resolveEntityAvatarState({
      runs: (history.data() ?? []).map((run) => runToAvatarSnapshot(run, { selected: true })),
      archived: props.flow.archived,
      paused: props.flow.paused,
    });
  const flowPath = () => `flows/${props.flow.id}`;

  const activeProgress = createMemo(() => {
    const running = activeRun();
    if (!running) return undefined;
    const total = props.flow.steps.length;
    const results = running.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;
    if (!results) return { done: 0, total };
    let done = 0;
    for (const st of Object.values(results)) {
      if (st.status === 'succeeded' || st.status === 'cached' || st.status === 'skipped') done += 1;
    }
    return { done, total };
  });

  function showNotice(text: string) {
    setNotice(text);
    setTimeout(() => {
      if (notice() === text) setNotice(undefined);
    }, 3200);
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

  function handlePrimaryRunClick() {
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

  const stepResults = () => selected()?.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;

  function handleSelectStep(stepId: string | undefined) {
    setSelectedStepId(stepId);
    if (stepId && !props.panel.open) {
      props.panel.toggle();
    }
  }

  function currentGraph(): { steps: FlowStep[]; edges: FlowEdge[] } {
    if (
      queuedGraphState &&
      queuedGraphState.flowId === props.flow.id &&
      queuedGraphState.version >= props.flow.version
    ) {
      return { steps: queuedGraphState.steps, edges: queuedGraphState.edges };
    }
    const resolved = resolveFlowGraph(
      props.flow.steps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
      props.flow.edges,
    );
    return { steps: resolved.steps, edges: resolved.edges };
  }

  function commitGraph(next: { steps: FlowStep[]; edges: FlowEdge[]; layout?: { viewport: FlowViewport } }) {
    if (props.flow.archived) return;
    const flowId = props.flow.id;
    const layout =
      next.layout ?? (queuedGraphState?.flowId === flowId ? queuedGraphState.layout : undefined) ?? props.flow.layout;
    const baseVersion =
      queuedGraphState && queuedGraphState.flowId === flowId
        ? Math.max(queuedGraphState.version, props.flow.version)
        : props.flow.version;
    queuedGraphState = { flowId, version: baseVersion, steps: next.steps, edges: next.edges, layout };

    commitChain = commitChain
      .catch(() => {})
      .then(async () => {
        setGraphSaveError(undefined);
        const expectedVersion =
          queuedGraphState && queuedGraphState.flowId === flowId
            ? Math.max(queuedGraphState.version, props.flow.version)
            : props.flow.version;
        try {
          const saved = await invoke<Flow>('flows.save', {
            id: flowId,
            expectedVersion,
            name: props.flow.name,
            goal: props.flow.goal,
            steps: next.steps,
            edges: next.edges,
            ...(layout ? { layout } : {}),
            executionMode: 'dag',
            inputFields: props.flow.inputFields,
            output: props.flow.output,
            completion: props.flow.completion,
          });
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = { ...queuedGraphState, version: saved.version };
          }
          refreshHostViews();
        } catch (err) {
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = undefined;
          }
          setGraphSaveError(err);
        }
      });
  }

  function commitLayout(next: { positions: Record<string, FlowPoint>; layout: { viewport: FlowViewport } }) {
    if (props.flow.archived) return;
    const flowId = props.flow.id;
    // Synchronously stage updated positions into queuedGraphState so an immediate
    // subsequent inspector edit never reverts the dragged node to stale coordinates.
    const base = currentGraph();
    const baseVersion =
      queuedGraphState && queuedGraphState.flowId === flowId
        ? Math.max(queuedGraphState.version, props.flow.version)
        : props.flow.version;
    queuedGraphState = {
      flowId,
      version: baseVersion,
      steps: base.steps.map((s) => (next.positions[s.id] ? { ...s, position: next.positions[s.id] } : s)),
      edges: base.edges,
      layout: next.layout,
    };

    commitChain = commitChain
      .catch(() => {})
      .then(async () => {
        setGraphSaveError(undefined);
        try {
          const saved = await invoke<Flow>('flows.saveLayout', {
            flowId,
            positions: next.positions,
            layout: next.layout,
          });
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = {
              ...queuedGraphState,
              version: Math.max(queuedGraphState.version, saved.version),
              steps: queuedGraphState.steps.map((s) =>
                next.positions[s.id] ? { ...s, position: next.positions[s.id] } : s,
              ),
              layout: next.layout,
            };
          }
          refreshHostViews();
        } catch (err) {
          setGraphSaveError(err);
        }
      });
  }

  function updateSelectedStep(stepId: string, patch: Partial<FlowStep>) {
    if (props.flow.archived) return;
    const graph = currentGraph();
    const nextSteps = graph.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
    commitGraph({ steps: nextSteps, edges: graph.edges });
  }

  function setStepConnection(fromStepId: string, targetStepId: string | undefined, branch?: FlowBranch) {
    if (props.flow.archived) return;
    const graph = currentGraph();
    const nextEdges = graph.edges.filter((e) => !(e.from === fromStepId && (e.branch ?? undefined) === branch));
    if (targetStepId && targetStepId !== fromStepId) {
      nextEdges.push({
        id: makeEdgeId(fromStepId, targetStepId, branch),
        from: fromStepId,
        to: targetStepId,
        ...(branch ? { branch } : {}),
      });
    }
    commitGraph({ steps: graph.steps, edges: nextEdges });
  }

  function deleteSelectedStep(stepId: string) {
    if (props.flow.archived) return;
    if (surface() === 'canvas' && canvasDeleteStep) {
      canvasDeleteStep(stepId);
      return;
    }
    const graph = currentGraph();
    if (graph.steps.length <= 1) return;
    setSelectedStepId(undefined);
    const nextSteps = graph.steps.filter((s) => s.id !== stepId);
    const nextEdges = graph.edges.filter((e) => e.from !== stepId && e.to !== stepId);
    commitGraph({ steps: nextSteps, edges: nextEdges });
  }

  function needsRequiredInputPrompt(): boolean {
    const priorInput = selected()?.request.input;
    return props.flow.inputFields.some((f) => {
      if (!f.required) return false;
      const hasDefault = f.defaultValue !== undefined && f.defaultValue !== '';
      if (hasDefault) return false;
      const priorVal = priorInput?.[f.name];
      if (priorVal === undefined || priorVal === null || priorVal === '') return true;
      if (Array.isArray(priorVal) && priorVal.length === 0) return true;
      return false;
    });
  }

  function runFromStep(stepId: string) {
    if (props.flow.archived) return;
    if (needsRequiredInputPrompt()) {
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

  function runSoloStep(stepId: string) {
    if (props.flow.archived) return;
    if (needsRequiredInputPrompt()) {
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

  function togglePaused() {
    if (props.flow.archived) return;
    void quickAction.execute(
      () =>
        invoke('flows.setPaused', {
          flowId: props.flow.id,
          expectedVersion: props.flow.version,
          paused: !props.flow.paused,
        }),
      () => {
        refreshHostViews();
        showNotice(props.flow.paused ? t('desktop.flows.flowResumed') : t('desktop.flows.flowPaused'));
      },
    );
  }

  function exportFlowFile() {
    void quickAction.execute(
      () => invoke<Data>('flows.exportFile', { flowId: props.flow.id }),
      (bundle) => {
        const json = JSON.stringify(bundle, null, 2);
        void navigator.clipboard?.writeText(json).catch(() => {});
        try {
          const blob = new Blob([json], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${props.flow.name.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || 'flow'}.flow.json`;
          a.click();
          URL.revokeObjectURL(url);
        } catch {
          // Clipboard fallback already succeeded.
        }
        showNotice(t('desktop.flows.exportedFlowJsonSecretsChecked'));
      },
    );
  }

  function submitImport() {
    let parsed: Data;
    try {
      parsed = JSON.parse(importText()) as Data;
    } catch {
      showNotice(t('desktop.flows.invalidJsonFormat'));
      return;
    }
    void quickAction.execute(
      () => invoke<{ flow: Flow }>('flows.importFile', { payload: parsed }),
      (res) => {
        setImporting(false);
        setImportText('');
        refreshHostViews();
        go(`flows/${res.flow.id}`);
        showNotice(t('desktop.flows.importedFlowPausedByDefault'));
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
                      disabled={props.flow.archived || quickAction.pending()}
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
                      disabled={quickAction.pending()}
                      onClick={() => {
                        setRunMenuOpen(false);
                        handlePrimaryRunClick();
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
                      onClick={() => {
                        setRunMenuOpen(false);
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
          selectedStepId() ? (
            (() => {
              const idx = props.flow.steps.findIndex((s) => s.id === selectedStepId());
              const step = idx >= 0 ? props.flow.steps[idx] : undefined;
              const label = step
                ? `${idx + 1}. ${step.title?.trim() || step.instruction}`
                : t('desktop.flows.flowOverview');
              return (
                <button
                  type="button"
                  class="inspector-header-back is-subpage-title"
                  title={label}
                  onClick={() => setSelectedStepId(undefined)}
                >
                  <Icon name="back" />
                  <span>{label}</span>
                </button>
              );
            })()
          ) : inspectorSubpage() !== 'none' ? (
            <button
              type="button"
              class="inspector-header-back is-subpage-title"
              onClick={() => setInspectorSubpage('none')}
            >
              <Icon name="back" />
              <span>
                {inspectorSubpage() === 'definition'
                  ? t('desktop.flows.stepsAndDefinition')
                  : inspectorSubpage() === 'workspace'
                    ? t('desktop.execution.workspaceFolders')
                    : inspectorSubpage() === 'guard'
                      ? t('desktop.flows.notificationsAndGuard')
                      : t('desktop.execution.appsSkills')}
              </span>
            </button>
          ) : undefined
        }
        inspectorMark={
          <AvatarPickerPopover
            entity="flow"
            entityId={props.flow.id}
            name={props.flow.name}
            value={resolveFlowAvatar(props.flow)}
            disabled={props.flow.archived}
            onChange={(next: EntityAvatarConfig) => {
              void quickAction.execute(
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
                    avatar: next,
                  }),
                () => {
                  refreshHostViews();
                },
              );
            }}
          >
            <FlowAvatar flow={props.flow} size="small" state={flowLiveState()} />
          </AvatarPickerPopover>
        }
        mark={<FlowAvatar flow={props.flow} size="small" state={flowLiveState()} />}
        inspectorActions={
          <Show
            when={selectedStepId()}
            fallback={
              <Show
                when={inspectorSubpage() === 'none'}
                fallback={
                  <>
                    <Show when={inspectorSubpage() === 'capabilities'}>
                      <a
                        class="icon-button inspector-chrome-btn"
                        href={href('settings/mcp')}
                        title={t('desktop.execution.openGlobalCapabilities')}
                        aria-label={t('desktop.execution.openGlobalCapabilities')}
                      >
                        <Icon name="settings" />
                      </a>
                    </Show>
                    <Show when={inspectorSubpage() === 'definition' && !props.flow.archived}>
                      <IconButton
                        class="inspector-chrome-btn"
                        icon="edit"
                        label={t('desktop.flows.editBasics')}
                        onClick={() => setEditing(true)}
                      />
                    </Show>
                  </>
                }
              >
                <div class="inspector-more-wrap">
                  <button
                    type="button"
                    class="icon-button inspector-chrome-btn"
                    aria-haspopup="menu"
                    aria-expanded={inspectorMenuAnchor() ? 'true' : 'false'}
                    aria-label={t('common.action.moreActions')}
                    title={t('common.action.moreActions')}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (inspectorMenuAnchor()) {
                        setInspectorMenuAnchor(undefined);
                        return;
                      }
                      const rect = e.currentTarget.getBoundingClientRect();
                      setInspectorMenuAnchor({ x: rect.right - 216, y: rect.bottom + 6 });
                    }}
                  >
                    <Icon name="more" />
                  </button>
                  <Show when={inspectorMenuAnchor()}>
                    {(anchor) => (
                      <EntityActionMenu
                        target={{
                          kind: 'flow',
                          id: props.flow.id,
                          groupId: props.flow.groupId,
                          archived: props.flow.archived,
                          paused: props.flow.paused,
                        }}
                        anchor={anchor()}
                        onClose={() => setInspectorMenuAnchor(undefined)}
                      />
                    )}
                  </Show>
                </div>
              </Show>
            }
          >
            {(stepId) => (
              <Show when={!props.flow.archived && props.flow.steps.length > 1}>
                <IconButton
                  class="inspector-chrome-btn"
                  icon="trash"
                  label={t('desktop.flows.deleteStep')}
                  onClick={() => deleteSelectedStep(stepId())}
                />
              </Show>
            )}
          </Show>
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
              onUpdateStep={updateSelectedStep}
              onSetConnection={setStepConnection}
              onRunFromStep={runFromStep}
              onRunSoloStep={runSoloStep}
            />
          </Show>
        }
      >
        <div class="flow-workspace-shell">
          <Show when={notice()}>
            {(msg) => (
              <div class="chat-toast" role="status">
                {msg()}
              </div>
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
                  <InlineAttentionCard runs={[run()]} executorKind="flow" />
                </div>
              )}
            </Show>
            <FlowCanvas
              flow={props.flow}
              selectedStepId={selectedStepId()}
              runs={history.data()}
              selectedRun={selected()}
              stepResults={stepResults()}
              readOnly={props.flow.archived}
              onSelectStep={handleSelectStep}
              onSelectRun={(runId) => setViewedRunId(runId)}
              onOpenRunResult={openRunInRunsPane}
              onEditBasics={!props.flow.archived ? () => setEditing(true) : undefined}
              onCommitGraph={commitGraph}
              onCommitLayout={commitLayout}
              onRunFromStep={runFromStep}
              onRegisterDeleteStep={(fn) => {
                canvasDeleteStep = fn;
              }}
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
                              (history.data() ?? []).some(
                                (r) =>
                                  (r.result?.definitionVersion ?? props.flow.version) === props.flow.version &&
                                  (r.status === 'failed' ||
                                    r.status === 'partial' ||
                                    r.status === 'interrupted' ||
                                    Boolean(r.result?.browserAuthRequired) ||
                                    Boolean(r.result?.unattendedBlocked)),
                              ))
                          }
                        >
                          <div class="flow-retro-strip is-subtle">
                            <span class="flow-retro-dot" aria-hidden="true" />
                            <span class="flow-retro-strip-text">
                              {retroInFlight()
                                ? t('desktop.flows.analyzingFailures')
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
                                {t('desktop.flows.analyzeFailures')}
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
                          onRerun={(target) => setRerunTarget(target)}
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

      <Show when={importing()}>
        <Modal title={t('desktop.flows.importFlowFlowJson')} onClose={() => setImporting(false)}>
          <div class="live-stack">
            <Field
              label={t('desktop.flows.pasteExportedFlowJson')}
              multiline
              value={importText()}
              onInput={setImportText}
            />
            <div class="dialog-footer-actions">
              <Action onClick={() => setImporting(false)}>{t('desktop.base.cancel')}</Action>
              <Action primary disabled={!importText().trim() || quickAction.pending()} onClick={submitImport}>
                {t('desktop.flows.importPaused')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={starting()}>
        <FlowStartModal
          flow={props.flow}
          fromStepId={startStepOptions()?.fromStepId}
          onlyStepId={startStepOptions()?.onlyStepId}
          initialShowOverride={startWithModelOverride()}
          onClose={() => {
            setStarting(false);
            setStartWithModelOverride(false);
            setStartStepOptions(undefined);
          }}
          onStart={(runId) => focusRun(runId, surface() === 'runs')}
        />
      </Show>
      <Show when={rerunTarget()}>
        {(target) => (
          <FlowStartModal
            flow={props.flow}
            previousRunId={target().id}
            previousInput={target().request.input}
            onClose={() => setRerunTarget(undefined)}
            onStart={(runId) => focusRun(runId, true)}
          />
        )}
      </Show>
      <Show when={props.reuseRunId && !props.flow.archived && owns(prior.data())}>
        <FlowStartModal
          flow={props.flow}
          previousRunId={props.reuseRunId}
          previousInput={prior.data()?.request.input}
          onClose={() => go(flowPath())}
          onStart={(runId) => focusRun(runId, true)}
        />
      </Show>
      <Show when={handoffTarget()}>
        {(target) => <FlowHandoffModal flow={props.flow} run={target()} onClose={() => setHandoffTarget(undefined)} />}
      </Show>
      <Show when={editing()}>
        <Modal title={t('desktop.flows.editBasics')} onClose={() => setEditing(false)}>
          <FlowEditor
            flow={props.flow}
            onSave={() => {
              setEditing(false);
              refreshHostViews();
            }}
          />
        </Modal>
      </Show>
      <Show when={archiveConfirm()}>
        <Modal
          title={props.flow.archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}
          onClose={() => setArchiveConfirm(false)}
        >
          <div class="live-stack">
            <p>
              {props.flow.archived
                ? t('desktop.flows.restoreThisFlowToActive')
                : t('desktop.flows.archiveThisFlowAndStop')}
            </p>
            <ErrorNotice error={archiveError()} />
            <div class="dialog-footer-actions">
              <Action
                onClick={() => {
                  setArchiveError(undefined);
                  setArchiveConfirm(false);
                }}
              >
                {t('desktop.base.cancel')}
              </Action>
              <CommandButton
                primary
                suppressInlineError
                onError={setArchiveError}
                action={props.flow.archived ? 'flows.restore' : 'flows.archive'}
                label={props.flow.archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}
                input={() => ({ id: props.flow.id, expectedVersion: props.flow.version })}
                onSuccess={() => {
                  setArchiveConfirm(false);
                  if (props.flow.archived) go('flows/archived');
                }}
              />
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
