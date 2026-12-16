import { createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { ErrorNotice } from '../../../ui/live';

export interface SessionWorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  dirtyCount: number;
  managed: boolean;
}

/**
 * Auto-hiding collapsible footer dock for active Git worktrees.
 * Renders nothing when zero active worktrees exist (new worktree creation stays
 * accessible from the top toolbar menu) so the file tree stretches cleanly to the bottom.
 */
export function WorktreeFooterBar(props: {
  worktrees: readonly SessionWorktreeInfo[];
  busy: boolean;
  error?: unknown;
  archived?: boolean;
  onCreate: () => void;
  onRemove: (item: SessionWorktreeInfo) => void;
}) {
  const { t } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);

  return (
    <Show when={props.worktrees.length > 0 || Boolean(props.error)}>
      <div class={['worktree-footer-bar', { 'is-expanded': expanded() }]}>
        <button
          type="button"
          class="worktree-footer-toggle"
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => setExpanded((v) => !v)}
        >
          <span class="worktree-footer-summary">
            <span class="worktree-footer-dot" aria-hidden="true" />
            <span>{t('desktop.bots.worktreeActiveCount', { count: props.worktrees.length })}</span>
          </span>
          <Icon name={expanded() ? 'down' : 'up'} size="xs" />
        </button>
        <Show when={expanded()}>
          <div class="worktree-footer-body">
            <ErrorNotice error={props.error} showCode={false} />
            <ul class="worktree-list">
              <For each={props.worktrees}>
                {(item) => (
                  <li class="worktree-row">
                    <span class="worktree-branch" title={item.path}>
                      {item.branch ?? item.path}
                      <Show when={item.dirtyCount > 0}>
                        <span class="muted"> · {item.dirtyCount}*</span>
                      </Show>
                    </span>
                    <button type="button" class="text-link" disabled={props.busy} onClick={() => props.onRemove(item)}>
                      {t('common.action.remove')}
                    </button>
                  </li>
                )}
              </For>
            </ul>
            <Show when={!props.archived}>
              <div class="worktree-footer-actions">
                <button type="button" class="text-link" disabled={props.busy} onClick={props.onCreate}>
                  {props.busy ? t('desktop.bots.working') : t('desktop.bots.newGitWorktree')}
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
