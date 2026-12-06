import { Show } from 'solid-js';
import { EntityActionMenu } from '../../../app/EntityActionMenu';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { IconButton } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import type { FlowInspectorSubpage } from '../FlowInspector';
import type { Flow } from '../live-types';
import { formatFlowStepBackLabel } from './flow-page-helpers';

export function FlowInspectorLeading(props: {
  flow: Flow;
  selectedStepId: string | undefined;
  inspectorSubpage: FlowInspectorSubpage;
  onClearSelectedStep: () => void;
  onClearSubpage: () => void;
}) {
  const { t } = usePreferences();

  return (
    <Show
      when={props.selectedStepId}
      fallback={
        <Show when={props.inspectorSubpage !== 'none'}>
          <button type="button" class="inspector-header-back is-subpage-title" onClick={props.onClearSubpage}>
            <Icon name="back" />
            <span>
              {props.inspectorSubpage === 'definition'
                ? t('desktop.flows.stepsAndDefinition')
                : props.inspectorSubpage === 'workspace'
                  ? t('desktop.execution.workspaceFolders')
                  : props.inspectorSubpage === 'guard'
                    ? t('desktop.flows.notificationsAndGuard')
                    : t('desktop.execution.appsSkills')}
            </span>
          </button>
        </Show>
      }
    >
      {(stepId) => {
        const label = () => formatFlowStepBackLabel(props.flow.steps, stepId(), t('desktop.flows.flowOverview'));
        return (
          <button
            type="button"
            class="inspector-header-back is-subpage-title"
            title={label()}
            onClick={props.onClearSelectedStep}
          >
            <Icon name="back" />
            <span>{label()}</span>
          </button>
        );
      }}
    </Show>
  );
}

export function FlowInspectorActions(props: {
  flow: Flow;
  selectedStepId: string | undefined;
  inspectorSubpage: FlowInspectorSubpage;
  inspectorMenuAnchor: { x: number; y: number } | undefined;
  onSetInspectorMenuAnchor: (anchor: { x: number; y: number } | undefined) => void;
  onEditBasics: () => void;
  onDeleteStep: (stepId: string) => void;
}) {
  const { t } = usePreferences();

  return (
    <Show
      when={props.selectedStepId}
      fallback={
        <Show
          when={props.inspectorSubpage === 'none'}
          fallback={
            <>
              <Show when={props.inspectorSubpage === 'capabilities'}>
                <a
                  class="icon-button inspector-chrome-btn"
                  href={href('settings/mcp')}
                  title={t('desktop.execution.openGlobalCapabilities')}
                  aria-label={t('desktop.execution.openGlobalCapabilities')}
                >
                  <Icon name="settings" />
                </a>
              </Show>
              <Show when={props.inspectorSubpage === 'definition' && !props.flow.archived}>
                <IconButton
                  class="inspector-chrome-btn"
                  icon="edit"
                  label={t('desktop.flows.editBasics')}
                  onClick={props.onEditBasics}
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
              aria-expanded={props.inspectorMenuAnchor ? 'true' : 'false'}
              aria-label={t('common.action.moreActions')}
              title={t('common.action.moreActions')}
              onClick={(e) => {
                e.stopPropagation();
                if (props.inspectorMenuAnchor) {
                  props.onSetInspectorMenuAnchor(undefined);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                props.onSetInspectorMenuAnchor({ x: rect.right - 216, y: rect.bottom + 6 });
              }}
            >
              <Icon name="more" />
            </button>
            <Show when={props.inspectorMenuAnchor}>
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
                  onClose={() => props.onSetInspectorMenuAnchor(undefined)}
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
            onClick={() => props.onDeleteStep(stepId())}
          />
        </Show>
      )}
    </Show>
  );
}
