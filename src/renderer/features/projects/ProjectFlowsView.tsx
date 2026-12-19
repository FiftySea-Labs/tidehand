import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Flow } from '../flows/live-types';
import type { ProjectRecord } from './live-types';

interface FlowRunLite {
  id: string;
  status: string;
  createdAt?: number;
  request?: { executor?: { kind?: string; id?: string } };
}

export function ProjectFlowsView(props: { project: ProjectRecord; flows: readonly Flow[]; canManage: boolean }) {
  const { t } = usePreferences();
  const [linking, setLinking] = createSignal(false);
  const [selectedFlowId, setSelectedFlowId] = createSignal('');
  const [createOpen, setCreateOpen] = createSignal(false);
  const [newFlowName, setNewFlowName] = createSignal('');
  const [newFlowGoal, setNewFlowGoal] = createSignal('');

  const runsQuery = createHostQuery<FlowRunLite[] | { runs?: FlowRunLite[] }>('runs.list', () => ({}), false);

  const boundFlows = createMemo(() => {
    const idSet = new Set(props.project.flowIds ?? []);
    return props.flows.filter((f) => idSet.has(f.id) && !f.archived);
  });

  const availableFlows = createMemo(() => {
    const idSet = new Set(props.project.flowIds ?? []);
    return props.flows.filter((f) => !idSet.has(f.id) && !f.archived);
  });

  const availableFlowOptions = createMemo(() => availableFlows().map((f) => ({ value: f.id, label: f.name })));

  const latestRunByFlow = createMemo(() => {
    const raw = runsQuery.data();
    const list = Array.isArray(raw) ? raw : (raw?.runs ?? []);
    const map = new Map<string, FlowRunLite>();
    for (const r of list) {
      if (r.request?.executor?.kind !== 'flow' || !r.request.executor.id) continue;
      const prev = map.get(r.request.executor.id);
      if (!prev || (r.createdAt ?? 0) > (prev.createdAt ?? 0)) {
        map.set(r.request.executor.id, r);
      }
    }
    return map;
  });

  async function handleLinkFlow() {
    const flowId = selectedFlowId() || availableFlows()[0]?.id;
    if (!flowId) return;
    setLinking(true);
    try {
      await invoke('projects.linkEntity', {
        projectId: props.project.id,
        entityKind: 'flow',
        entityId: flowId,
      });
      setSelectedFlowId('');
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLinking(false);
    }
  }

  async function handleUnlinkFlow(flowId: string) {
    try {
      await invoke('projects.unlinkEntity', {
        projectId: props.project.id,
        entityKind: 'flow',
        entityId: flowId,
      });
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunFlow(flowId: string) {
    try {
      await invoke('flows.start', { flowId, input: {}, requestId: requestId() });
      runsQuery.refresh();
      toast.success(t('desktop.projects.runFlow'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateProjectFlow(e: Event) {
    e.preventDefault();
    if (!newFlowName().trim()) return;
    try {
      const saved = await invoke<{ id?: string; flow?: { id: string } }>('flows.save', {
        name: newFlowName().trim(),
        goal: newFlowGoal().trim() || `Project workflow for ${props.project.name}`,
        steps: [
          {
            id: 'step-1',
            title: newFlowName().trim(),
            botId: props.project.leadBotId,
            prompt: newFlowGoal().trim() || `Execute ${newFlowName().trim()} inside project ${props.project.name}.`,
          },
        ],
      });
      const fid = saved.flow?.id ?? saved.id;
      if (fid) {
        await invoke('projects.linkEntity', {
          projectId: props.project.id,
          entityKind: 'flow',
          entityId: fid,
        });
      }
      setCreateOpen(false);
      setNewFlowName('');
      setNewFlowGoal('');
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div class="project-subview-scroll">
      <div class="project-subview-measure">
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            gap: '12px',
            'flex-wrap': 'wrap',
          }}
        >
          <h2 style={{ margin: 0, 'font-size': '16px', 'font-weight': 600 }}>{t('desktop.projects.flowsTitle')}</h2>
          <Show when={props.canManage}>
            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
              <Show when={availableFlows().length > 0}>
                <SelectMenu
                  value={selectedFlowId() || availableFlows()[0]?.id || ''}
                  options={availableFlowOptions()}
                  onChange={setSelectedFlowId}
                  variant="compact"
                  ariaLabel={t('desktop.projects.linkFlow')}
                />
                <button
                  type="button"
                  class="project-ghost-btn"
                  disabled={linking()}
                  onClick={() => void handleLinkFlow()}
                >
                  <Icon name="plus" size="xs" />
                  <span>{t('desktop.projects.linkFlow')}</span>
                </button>
              </Show>
              <button type="button" class="project-neutral-cta" onClick={() => setCreateOpen(true)}>
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.newProjectFlow')}</span>
              </button>
            </div>
          </Show>
        </div>

        <Show when={boundFlows().length > 0} fallback={<p class="sidebar-empty">{t('desktop.projects.flowsEmpty')}</p>}>
          <For each={boundFlows()}>
            {(flow) => {
              const latestRun = () => latestRunByFlow().get(flow.id);
              return (
                <div class="project-flow-row">
                  <div style={{ 'min-width': 0 }}>
                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                      <span style={{ 'font-weight': 600, 'font-size': '14px' }}>{flow.name}</span>
                      <Show when={latestRun()}>{(run) => <span class="project-tree-tag">{run().status}</span>}</Show>
                    </div>
                    <div class="project-conv-meta">{flow.goal || flow.id}</div>
                  </div>
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-shrink': 0 }}>
                    <button type="button" class="project-ghost-btn" onClick={() => go(`flows/${flow.id}`)}>
                      <Icon name="arrowUpRight" size="xs" />
                      <span>{t('desktop.projects.openFlow')}</span>
                    </button>
                    <button type="button" class="project-neutral-cta" onClick={() => void handleRunFlow(flow.id)}>
                      <Icon name="play" size="xs" />
                      <span>{t('desktop.projects.runFlow')}</span>
                    </button>
                    <Show when={props.canManage}>
                      <button
                        type="button"
                        class="icon-button"
                        title={t('desktop.projects.unlinkFlow')}
                        aria-label={t('desktop.projects.unlinkFlow')}
                        onClick={() => void handleUnlinkFlow(flow.id)}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>
        </Show>
      </div>

      <Show when={createOpen()}>
        <Modal title={t('desktop.projects.newProjectFlow')} onClose={() => setCreateOpen(false)}>
          <form class="form" onSubmit={(e) => void handleCreateProjectFlow(e)}>
            <Field
              label={t('desktop.projects.colName')}
              value={newFlowName()}
              placeholder="Weekly Portfolio Review"
              onInput={setNewFlowName}
              required
            />
            <Field
              label={t('desktop.projects.flowGoalLabel')}
              value={newFlowGoal()}
              placeholder="Summarize weekly changes across 02-Targets and 05-Journal"
              onInput={setNewFlowGoal}
            />
            <div class="project-modal-actions">
              <Action onClick={() => setCreateOpen(false)}>{t('desktop.projects.cancelEdit')}</Action>
              <button type="submit" class="project-neutral-cta">
                {t('desktop.projects.saveFile')}
              </button>
            </div>
          </form>
        </Modal>
      </Show>
    </div>
  );
}
