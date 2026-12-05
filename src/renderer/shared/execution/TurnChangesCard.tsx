import { createSignal, For, Show } from 'solid-js';
import type { TurnChangeActionResult, TurnChangeSetSummary } from '../../../shared/host';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';

const MAX_VISIBLE_FILES = 3;

/**
 * Shared compact workspace file change summary with conflict-checked Undo/Reapply
 * and one-click unified diff inspection for both BOT turns and Flow runs.
 */
export function TurnChangesCard(props: {
  botId?: string;
  sessionId?: string;
  flowId?: string;
  changeSet: TurnChangeSetSummary;
  disabled?: boolean;
  onInspectDiff: (changeSet: TurnChangeSetSummary, initialFile?: string) => void;
}) {
  const { t } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);
  const action = createHostAction();

  const visibleFiles = () => (expanded() ? props.changeSet.files : props.changeSet.files.slice(0, MAX_VISIBLE_FILES));
  const hiddenCount = () => Math.max(0, props.changeSet.files.length - MAX_VISIBLE_FILES);
  const isUndone = () => props.changeSet.workspaceState === 'undone';

  function toggleUndoReapply() {
    if (props.disabled || !props.changeSet.isReversible || action.pending()) return;
    const nextAction = isUndone() ? 'reapply' : 'undo';
    const payload = props.flowId
      ? {
          flowId: props.flowId,
          changeSetId: props.changeSet.id,
          action: nextAction,
          ...(nextAction === 'undo' ? { confirmedHighRisk: true } : {}),
        }
      : {
          botId: props.botId,
          sessionId: props.sessionId,
          changeSetId: props.changeSet.id,
          action: nextAction,
          ...(nextAction === 'undo' ? { confirmedHighRisk: true } : {}),
        };
    void action.execute(
      () => invoke<TurnChangeActionResult>('turnChanges.applyAction', payload),
      () => refreshHostViews(),
    );
  }

  return (
    <section
      class={['turn-changes-card', { 'is-undone': isUndone() }]}
      aria-label={t('desktop.execution.workspaceFileChanges')}
    >
      <div class="turn-changes-head">
        <div class="turn-changes-meta">
          <Icon name="file" />
          <span class="turn-changes-title">
            {t('desktop.execution.filesChanged', { count: props.changeSet.fileCount })}
          </span>
          <span class="turn-changes-stats">
            <Show when={props.changeSet.additions > 0}>
              <span class="diff-stat-add">+{props.changeSet.additions}</span>
            </Show>
            <Show when={props.changeSet.deletions > 0}>
              <span class="diff-stat-del">-{props.changeSet.deletions}</span>
            </Show>
          </span>
          <Show when={isUndone()}>
            <span class="turn-changes-badge">{t('desktop.execution.undone')}</span>
          </Show>
          <Show when={props.changeSet.state === 'partial'}>
            <span class="turn-changes-badge is-warning" title={props.changeSet.incompleteReasons.join(', ')}>
              {t('desktop.execution.partial')}
            </span>
          </Show>
        </div>

        <div class="turn-changes-actions">
          <Show when={props.changeSet.isReversible && !props.disabled}>
            <button type="button" class="turn-changes-undo-btn" disabled={action.pending()} onClick={toggleUndoReapply}>
              {isUndone() ? t('desktop.execution.reapply') : t('desktop.execution.undo')}
            </button>
          </Show>
          <button type="button" class="turn-changes-diff-btn" onClick={() => props.onInspectDiff(props.changeSet)}>
            {t('desktop.execution.diff')}
          </button>
        </div>
      </div>

      <ErrorNotice error={action.error()} />

      <ul class="turn-changes-files">
        <For each={visibleFiles()}>
          {(file) => (
            <li>
              <button
                type="button"
                class="turn-change-file-row"
                onClick={() => props.onInspectDiff(props.changeSet, file.path)}
              >
                <span class={`turn-file-status is-${file.status}`}>
                  {file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'}
                </span>
                <span class="turn-file-path" title={file.path}>
                  {file.path}
                </span>
                <span class="turn-changes-stats">
                  <Show when={file.additions > 0}>
                    <span class="diff-stat-add">+{file.additions}</span>
                  </Show>
                  <Show when={file.deletions > 0}>
                    <span class="diff-stat-del">-{file.deletions}</span>
                  </Show>
                </span>
              </button>
            </li>
          )}
        </For>
      </ul>

      <Show when={hiddenCount() > 0}>
        <button type="button" class="turn-changes-more" onClick={() => setExpanded((v) => !v)}>
          {expanded() ? t('desktop.bots.showLess') : t('desktop.execution.showMore', { p0: hiddenCount() })}
          <Icon name={expanded() ? 'up' : 'down'} />
        </button>
      </Show>
    </section>
  );
}
