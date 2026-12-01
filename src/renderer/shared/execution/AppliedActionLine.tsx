import { For, Show } from 'solid-js';
import type { ControlActionRecord, ControlActionUndoResult } from '../../../shared/host';
import { isValidSettingsRoutePath } from '../../../shared/settings-places';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';

const ENTITY_ROUTE_RE = /^(?:bots|flows)\/[A-Za-z0-9._-]+$/;

function resolveActionNavigation(
  item: ControlActionRecord,
): { path: string; labelEn: string; labelZh: string } | undefined {
  const candidate = item.targetRoute ?? item.settingsPath;
  if (!candidate) return undefined;
  if (isValidSettingsRoutePath(candidate)) {
    return item.kind === 'settings_link'
      ? { path: candidate, labelEn: 'Open Settings', labelZh: '打开设置' }
      : { path: candidate, labelEn: 'View', labelZh: '查看' };
  }
  if (ENTITY_ROUTE_RE.test(candidate)) {
    if (candidate.startsWith('bots/')) {
      return { path: candidate, labelEn: 'Open BOT', labelZh: '打开 BOT' };
    }
    if (candidate.startsWith('flows/')) {
      return { path: candidate, labelEn: 'Open Flow', labelZh: '打开 Flow' };
    }
  }
  return undefined;
}

/**
 * Minimalist one-line receipt with conflict-checked Undo for control-plane
 * actions (BOTs, Skills, Flows, schedules, memories, product settings) and
 * clickable deep-link rows for Settings or newly created/updated entities.
 */
export function AppliedActionList(props: { actions: ControlActionRecord[]; disabled?: boolean }) {
  const { tr } = usePreferences();
  const undoAction = createHostAction();

  function handleUndo(item: ControlActionRecord) {
    if (props.disabled || item.undone || item.kind === 'settings_link' || undoAction.pending()) return;
    void undoAction.execute(
      () => invoke<ControlActionUndoResult>('controlActions.undo', { actionId: item.id }),
      () => refreshHostViews(),
    );
  }

  function handleNavigate(path?: string) {
    if (!path) return;
    if (!isValidSettingsRoutePath(path) && !ENTITY_ROUTE_RE.test(path)) return;
    go(path);
  }

  return (
    <Show when={props.actions.length > 0}>
      <div class="applied-action-list" role="region" aria-label={tr('Applied actions', '已执行操作')}>
        <For each={props.actions}>
          {(item) => {
            const isLinkOnly = () => item.kind === 'settings_link';
            const navTarget = () => (!item.undone || isLinkOnly() ? resolveActionNavigation(item) : undefined);
            return (
              <div class={['applied-action-line', { 'is-undone': item.undone, 'is-link': isLinkOnly() }]}>
                <span class="applied-action-icon">
                  <Icon name={isLinkOnly() ? 'settings' : item.undone ? 'refresh' : 'check'} />
                </span>
                <span class="applied-action-summary" title={item.summary}>
                  {item.summary}
                </span>
                <div class="applied-action-controls">
                  <Show when={navTarget()}>
                    {(target) => (
                      <button
                        type="button"
                        class={isLinkOnly() ? 'applied-action-link-btn is-primary' : 'applied-action-link-btn'}
                        onClick={() => handleNavigate(target().path)}
                      >
                        {tr(target().labelEn, target().labelZh)}
                      </button>
                    )}
                  </Show>
                  <Show when={!isLinkOnly()}>
                    <Show
                      when={!item.undone}
                      fallback={<span class="applied-action-badge">{tr('Undone', '已撤销')}</span>}
                    >
                      <Show when={!props.disabled}>
                        <button
                          type="button"
                          class="applied-action-undo-btn"
                          disabled={undoAction.pending()}
                          onClick={() => handleUndo(item)}
                        >
                          {tr('Undo', '撤销')}
                        </button>
                      </Show>
                    </Show>
                  </Show>
                </div>
              </div>
            );
          }}
        </For>
        <ErrorNotice error={undoAction.error()} />
      </div>
    </Show>
  );
}
