import { createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { AttentionCardView } from '../../shared/execution/AttentionCardView';
import { ChoiceGroup, Empty, PageHead } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import type { AttentionItem } from './live-types';

export function isPending(item: AttentionItem) {
  return ['pending', 'waiting'].includes(item.status);
}

/**
 * Desktop Operations Inbox (`/inbox`).
 * Reuses the unified `AttentionCardView` so Inbox approvals match inline cards
 * across risk styling, two-step high-risk confirmation, scoped remembers, and raw JSON toggle.
 */
export function DesktopAttention() {
  const { t } = usePreferences();
  const [view, setView] = createSignal<'pending' | 'resolved'>('pending');
  const items = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const action = createHostAction();
  const visible = () => (items.data() ?? []).filter((item) => isPending(item) === (view() === 'pending'));

  function respond(
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { rememberForSession?: boolean; rememberRule?: boolean; answer?: string },
  ) {
    const isApproval = item.kind === 'approval';
    void action.execute(
      () =>
        invoke('attention.respond', {
          attentionId: item.id,
          expectedVersion: item.version,
          requestId: requestId(),
          decision,
          ...(decision === 'allow' && isApproval ? { confirmedHighRisk: true } : {}),
          ...(options?.rememberForSession && isApproval && decision === 'allow' ? { rememberForSession: true } : {}),
          ...(options?.rememberRule && isApproval && decision === 'allow' ? { rememberRule: true } : {}),
          answer: decision === 'allow' && !isApproval ? options?.answer : undefined,
        }),
      () => refreshHostViews(),
    );
  }

  return (
    <section class="page">
      <PageHead title={t('desktop.base.inbox')} />
      <ChoiceGroup
        label={t('desktop.base.inbox')}
        items={[
          { value: 'pending', label: t('desktop.base.pending') },
          { value: 'resolved', label: t('desktop.base.resolved') },
        ]}
        value={view()}
        onChange={setView}
      />
      <Loading active={items.loading()} />
      <ErrorNotice error={items.error()} onRetry={items.refresh} />
      <Show
        when={visible().length}
        fallback={
          <Show when={!items.loading()}>
            <Empty
              icon="inbox"
              label={t(view() === 'pending' ? 'desktop.base.noPending' : 'desktop.base.noResolved')}
            />
          </Show>
        }
      >
        <div class="sem-inbox-list">
          <For each={visible()}>
            {(item) => (
              <AttentionCardView
                item={item}
                surface="inbox"
                pending={isPending(item)}
                actionPending={action.pending()}
                error={action.error()}
                onRespond={respond}
              />
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}
