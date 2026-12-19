import { createMemo, createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews, requestId } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Flow } from '../flows/live-types';
import type { ProjectRecord } from './live-types';

export function ProjectFlowsView(props: { project: ProjectRecord; flows: readonly Flow[]; canManage: boolean }) {
  const { t } = usePreferences();
  const [linking, setLinking] = createSignal(false);
  const [selectedFlowId, setSelectedFlowId] = createSignal('');

  const boundFlows = createMemo(() => {
    const idSet = new Set(props.project.flowIds ?? []);
    return props.flows.filter((f) => idSet.has(f.id) && !f.archived);
  });

  const availableFlows = createMemo(() => {
    const idSet = new Set(props.project.flowIds ?? []);
    return props.flows.filter((f) => !idSet.has(f.id) && !f.archived);
  });

  const availableFlowOptions = createMemo(() => availableFlows().map((f) => ({ value: f.id, label: f.name })));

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
      toast.success(t('desktop.projects.runFlow'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div class="project-subview-scroll">
      <div class="project-subview-measure">
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '12px' }}>
          <h2 style={{ margin: 0, 'font-size': '16px', 'font-weight': 600 }}>{t('desktop.projects.flowsTitle')}</h2>
          <Show when={props.canManage && availableFlows().length > 0}>
            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
              <SelectMenu
                value={selectedFlowId() || availableFlows()[0]?.id || ''}
                options={availableFlowOptions()}
                onChange={setSelectedFlowId}
                variant="compact"
                ariaLabel={t('desktop.projects.linkFlow')}
              />
              <button
                type="button"
                class="project-neutral-cta"
                disabled={linking()}
                onClick={() => void handleLinkFlow()}
              >
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.linkFlow')}</span>
              </button>
            </div>
          </Show>
        </div>

        <Show when={boundFlows().length > 0} fallback={<p class="sidebar-empty">{t('desktop.projects.flowsEmpty')}</p>}>
          <For each={boundFlows()}>
            {(flow) => (
              <div class="project-flow-row">
                <div style={{ 'min-width': 0 }}>
                  <div style={{ 'font-weight': 600, 'font-size': '14px' }}>{flow.name}</div>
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
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
