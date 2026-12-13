import {
  formatLocalizedInboxTitle,
  resolveInboxItemKindLabelKey,
  type ResolvedInboxItem,
} from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { timestamp } from '../../../ui/live';

function resolveHandledStatusLabel(
  status: string,
  translate: (key: string, params?: Record<string, string | number>) => string,
): { text: string; tone: 'ok' | 'danger' | 'neutral' } {
  const key = status.toLowerCase();
  if (key === 'approved' || key === 'allowed' || key === 'accepted' || key === 'applied') {
    return {
      text: translate(
        key === 'applied'
          ? 'inbox.flowOpt.status.applied'
          : key === 'accepted'
            ? 'inbox.status.accepted'
            : 'inbox.status.handled',
      ),
      tone: 'ok',
    };
  }
  if (key === 'rolled_back') return { text: translate('inbox.flowOpt.status.rolled_back'), tone: 'neutral' };
  if (key === 'handed_off') return { text: translate('inbox.flowOpt.status.handed_off'), tone: 'neutral' };
  if (key === 'denied' || key === 'rejected') return { text: translate('inbox.status.rejected'), tone: 'danger' };
  if (key === 'dismissed') return { text: translate('inbox.status.dismissed'), tone: 'neutral' };
  if (key === 'stale') return { text: translate('inbox.status.stale'), tone: 'neutral' };
  return { text: status, tone: 'neutral' };
}

export function InboxHandledList(props: {
  items: readonly ResolvedInboxItem[];
  busy: boolean;
  onRestore: (entry: ResolvedInboxItem) => void;
  onRollbackFlowOptimization: (entry: ResolvedInboxItem) => void;
  onRollbackSkillSuggestion: (entry: ResolvedInboxItem) => void;
}) {
  const { t, language } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  return (
    <div class="uinbox-handled-list">
      <For each={props.items}>
        {(entry) => {
          const st = () => resolveHandledStatusLabel(entry.status, translate);
          return (
            <div class="uinbox-handled-row">
              <div class="uinbox-handled-copy">
                <span class="uinbox-handled-title">{formatLocalizedInboxTitle(entry, translate)}</span>
                <span class="uinbox-handled-meta">
                  {entry.entity.name} · {translate(resolveInboxItemKindLabelKey(entry))} ·{' '}
                  {timestamp(entry.resolvedAt, language())}
                </span>
              </div>
              <div class="uinbox-handled-right">
                <span class="uinbox-status-label" data-tone={st().tone}>
                  {st().text}
                </span>
                <Show when={entry.restorable}>
                  <Action disabled={props.busy} onClick={() => props.onRestore(entry)}>
                    {translate('inbox.action.restore')}
                  </Action>
                </Show>
                <Show when={entry.kind === 'flow_optimization' && entry.status === 'applied'}>
                  <Action disabled={props.busy} onClick={() => props.onRollbackFlowOptimization(entry)}>
                    {translate('inbox.flowOpt.rollback')}
                  </Action>
                </Show>
                <Show
                  when={
                    entry.kind === 'skill_learning_suggestion' &&
                    entry.status === 'applied' &&
                    Boolean(entry.rollbackActionId)
                  }
                >
                  <Action disabled={props.busy} onClick={() => props.onRollbackSkillSuggestion(entry)}>
                    {translate('inbox.flowOpt.rollback')}
                  </Action>
                </Show>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );
}
