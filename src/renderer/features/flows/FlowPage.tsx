import { resolveEntityAvatarState, resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createSignal, createUniqueId, For, Show } from 'solid-js';
import {
  resolveFlowGraph,
  type FlowEdge,
  type FlowStepExecutionState,
  type FlowViewport,
} from '../../../shared/flow-graph';
import type { Data, Run } from '../../../shared/host';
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
import { Action, ChoiceGroup, Empty, Field, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading } from '../../ui/live';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { runToAvatarSnapshot } from '../../shared/avatar/live-state';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { FlowAvatar } from './FlowAvatar';
import { FlowCanvas } from './canvas/FlowCanvas';
import { FlowEditor } from './FlowEditor';
import { FlowHandoffModal } from './FlowHandoffModal';
import { FlowInspector } from './FlowInspector';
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

export function FlowPage(props: { flow: Flow; panel: WorkspacePanel; runId?: string; reuseRunId?: string }) {
  const { t } = usePreferences();
  const [surface, setSurface] = createSignal<'canvas' | 'runs'>(props.runId ? 'runs' : 'canvas');
  const [selectedStepId, setSelectedStepId] = createSignal<string | undefined>();
  const [starting, setStarting] = createSignal(false);
  const [startStepOptions, setStartStepOptions] = createSignal<
    { fromStepId?: string; onlyStepId?: string } | undefined
  >();
  const [rerunTarget, setRerunTarget] = createSignal<Run>();
  const [handoffTarget, setHandoffTarget] = createSignal<Run>();
  const [editing, setEditing] = createSignal(false);
  const [importing, setImporting] = createSignal(false);
  const [importText, setImportText] = createSignal('');
  const [archiveConfirm, setArchiveConfirm] = createSignal(false);
  const [notice, setNotice] = createSignal<string>();
  const [graphSaveError, setGraphSaveError] = createSignal<unknown>();
  const quickAction = createHostAction();
  let commitChain: Promise<void> = Promise.resolve();
  let queuedGraphState: { flowId: string; version: number; steps: FlowStep[]; edges: FlowEdge[] } | undefined;
  const moreMenuId = createUniqueId();
  let moreMenuRef: HTMLDivElement | undefined;

  const history = createHostQuery<Run[]>('flows.history', () => ({ flowId: props.flow.id }), true);
  const fromHistory = () => history.data()?.find((item) => item.id === props.runId);
  const requested = createHostQuery<Run>(
    'runs.get',
    () => (props.runId && !fromHistory() ? { runId: props.runId } : undefined),
    true,
  );
  const prior = createHostQuery<Run>('runs.get', () => (props.reuseRunId ? { runId: props.reuseRunId } : undefined));
  const owns = (item?: Run) => item?.request.executor.kind === 'flow' && item.request.executor.id === props.flow.id;
  const selected = () =>
    props.runId ? (fromHistory() ?? (owns(requested.data()) ? requested.data() : undefined)) : history.data()?.[0];
  const activeRun = () =>
    (history.data() ?? []).find((run) => activeRunStatuses.has(run.status) && run.status !== 'queued');
  const flowLiveState = () =>
    resolveEntityAvatarState({
      runs: (history.data() ?? []).map((run) => runToAvatarSnapshot(run, { selected: true })),
      archived: props.flow.archived,
      paused: props.flow.paused,
    });
  const flowPath = () => `flows/${props.flow.id}`;

  function showNotice(text: string) {
    setNotice(text);
    setTimeout(() => {
      if (notice() === text) setNotice(undefined);
    }, 3200);
  }

  function showRun(runId: string) {
    setStarting(false);
    setStartStepOptions(undefined);
    setRerunTarget(undefined);
    refreshHostViews();
    go(`${flowPath()}/runs/${runId}`);
  }

  function handlePrimaryRunClick() {
    if (props.flow.archived) return;
    setStartStepOptions(undefined);
    // Zero-field Flows start immediately with one click; parameterized Flows open the input form.
    if (props.flow.inputFields.length === 0) {
      void quickAction.execute(
        () => invoke<{ runId: string }>('flows.start', { flowId: props.flow.id, requestId: requestId(), input: {} }),
        (res) => showRun(res.runId),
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
    const layout = next.layout ?? props.flow.layout;
    const baseVersion =
      queuedGraphState && queuedGraphState.flowId === flowId
        ? Math.max(queuedGraphState.version, props.flow.version)
        : props.flow.version;
    queuedGraphState = { flowId, version: baseVersion, steps: next.steps, edges: next.edges };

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

  function updateSelectedStep(stepId: string, patch: Partial<FlowStep>) {
    if (props.flow.archived) return;
    const graph = currentGraph();
    const nextSteps = graph.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
    commitGraph({ steps: nextSteps, edges: graph.edges });
  }

  function deleteSelectedStep(stepId: string) {
    if (props.flow.archived) return;
    const graph = currentGraph();
    if (graph.steps.length <= 1) return;
    setSelectedStepId(undefined);
    const nextSteps = graph.steps.filter((s) => s.id !== stepId);
    const nextEdges = graph.edges.filter((e) => e.from !== stepId && e.to !== stepId);
    commitGraph({ steps: nextSteps, edges: nextEdges });
  }

  function needsRequiredInputPrompt(): boolean {
    if (selected()) return false;
    return props.flow.inputFields.some((f) => f.required && (f.defaultValue === undefined || f.defaultValue === ''));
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
      () => {
        refreshHostViews();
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
      () => {
        refreshHostViews();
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
        panel={props.panel}
        name={props.flow.name}
        inspectorLabel={t('desktop.base.flowDetails')}
        inspectorTitle={props.flow.name}
        inspectorSubtitle={t('desktop.flows.stepsMeta', {
          version: props.flow.version,
          count: props.flow.steps.length,
        })}
        onEditInspectorIdentity={!selectedStepId() ? () => setEditing(true) : undefined}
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
          <div class="inspector-more-wrap">
            <button
              type="button"
              class="icon-button inspector-chrome-btn"
              popovertarget={moreMenuId}
              aria-label={t('common.action.moreActions')}
              title={t('common.action.moreActions')}
            >
              <Icon name="more" />
            </button>
            <div ref={moreMenuRef} id={moreMenuId} popover="auto" class="action-popover inspector-more-menu">
              <button
                type="button"
                class="nav-link"
                onClick={() => {
                  moreMenuRef?.hidePopover?.();
                  setEditing(true);
                }}
              >
                <Icon name="edit" />
                <span>{t('desktop.base.edit')}</span>
              </button>
              <button
                type="button"
                class="nav-link danger-link"
                onClick={() => {
                  moreMenuRef?.hidePopover?.();
                  setArchiveConfirm(true);
                }}
              >
                <Icon name="trash" />
                <span>{props.flow.archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}</span>
              </button>
            </div>
          </div>
        }
        inspector={
          <Show when={props.panel.open}>
            <FlowInspector
              flow={props.flow}
              liveState={flowLiveState()}
              selectedStepId={selectedStepId()}
              stepResults={stepResults()}
              onSelectStep={setSelectedStepId}
              onUpdateStep={updateSelectedStep}
              onDeleteStep={deleteSelectedStep}
              onRunFromStep={runFromStep}
              onRunSoloStep={runSoloStep}
            />
          </Show>
        }
      >
        <div class="flow-runs flow-workspace-shell">
          <Show when={notice()}>
            {(msg) => (
              <div class="chat-toast" role="status">
                {msg()}
              </div>
            )}
          </Show>

          <div class="flow-workspace-topbar">
            <div class="flow-workspace-topbar-left">
              <ChoiceGroup
                label={t('desktop.flows.flowView')}
                items={[
                  { value: 'canvas', label: t('desktop.flows.canvas') },
                  { value: 'runs', label: t('desktop.base.runHistory') },
                ]}
                value={surface()}
                onChange={setSurface}
              />
              <Show when={props.flow.paused}>
                <span class="flow-paused-badge">{t('common.state.paused')}</span>
              </Show>
            </div>
            <div class="flow-header-actions">
              <Show
                when={activeRun()}
                fallback={
                  <>
                    <Show when={props.flow.inputFields.length === 0 && !props.flow.archived}>
                      <Action icon="sliders" onClick={() => setStarting(true)}>
                        {t('desktop.flows.options')}
                      </Action>
                    </Show>
                    <Action
                      icon="play"
                      primary
                      disabled={props.flow.archived || quickAction.pending()}
                      onClick={handlePrimaryRunClick}
                    >
                      {t('desktop.base.run')}
                    </Action>
                  </>
                }
              >
                {(running) => (
                  <Action
                    icon="close"
                    disabled={running().status === 'cancelling' || quickAction.pending()}
                    onClick={() => cancelRun(running().id)}
                  >
                    {running().status === 'cancelling' ? t('desktop.flows.stopping') : t('common.action.stop')}
                  </Action>
                )}
              </Show>
            </div>
          </div>

          <ErrorNotice error={graphSaveError() ?? quickAction.error()} />

          <Show when={surface() === 'canvas'}>
            <InlineAttentionCard runs={selected() ? [selected()!] : []} executorKind="flow" />
            <FlowCanvas
              flow={props.flow}
              selectedStepId={selectedStepId()}
              stepResults={stepResults()}
              readOnly={props.flow.archived}
              onSelectStep={handleSelectStep}
              onCommitGraph={commitGraph}
              onRunFromStep={runFromStep}
              onRunSoloStep={runSoloStep}
              onTogglePaused={togglePaused}
              onExportFlow={exportFlowFile}
              onImportFlow={() => setImporting(true)}
            />
          </Show>

          <Show when={surface() === 'runs'}>
            <Loading active={history.loading()} />
            <ErrorNotice error={history.error()} onRetry={history.refresh} />

            <Show when={history.data()}>
              {(list) => (
                <FlowRunList
                  flowId={props.flow.id}
                  runs={list()}
                  selectedId={selected()?.id}
                  onCancelQueued={cancelRun}
                />
              )}
            </Show>

            <Loading active={requested.loading()} />
            <ErrorNotice error={requested.error()} onRetry={requested.refresh} />

            <Show when={selected()}>
              {(run) => (
                <FlowRunViewport
                  flow={props.flow}
                  run={run()}
                  onSelectRun={showRun}
                  onRerun={(target) => setRerunTarget(target)}
                  onHandoff={(target) => setHandoffTarget(target)}
                  onNotice={showNotice}
                />
              )}
            </Show>

            <Show when={props.reuseRunId && !props.flow.archived}>
              <Loading active={prior.loading()} />
              <ErrorNotice error={prior.error()} onRetry={prior.refresh} />
            </Show>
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
          onClose={() => {
            setStarting(false);
            setStartStepOptions(undefined);
          }}
          onStart={showRun}
        />
      </Show>
      <Show when={rerunTarget()}>
        {(target) => (
          <FlowStartModal
            flow={props.flow}
            previousRunId={target().id}
            previousInput={target().request.input}
            onClose={() => setRerunTarget(undefined)}
            onStart={showRun}
          />
        )}
      </Show>
      <Show when={props.reuseRunId && !props.flow.archived && owns(prior.data())}>
        <FlowStartModal
          flow={props.flow}
          previousRunId={props.reuseRunId}
          previousInput={prior.data()?.request.input}
          onClose={() => go(flowPath())}
          onStart={showRun}
        />
      </Show>
      <Show when={handoffTarget()}>
        {(target) => <FlowHandoffModal flow={props.flow} run={target()} onClose={() => setHandoffTarget(undefined)} />}
      </Show>
      <Show when={editing()}>
        <Modal title={t('desktop.base.edit')} onClose={() => setEditing(false)}>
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
            <div class="dialog-footer-actions">
              <Action onClick={() => setArchiveConfirm(false)}>{t('desktop.base.cancel')}</Action>
              <CommandButton
                primary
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
