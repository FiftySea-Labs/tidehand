import type { MemoryReadReceipt } from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import { useRemoteContext } from '../../app/remote-context';
import type { Memory } from '../../features/bots/live-types';
import { fetchMemoryForInlineEdit } from '../../features/bots/memory/memory-lookup';
import { MemoryEditorModal } from '../../features/bots/memory/MemoryEditorModal';
import { useI18n } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';

/**
 * Calm L1 inline receipt rail listing the memories referenced during a BOT
 * assistant turn. Collapsed by default (`Referenced N memories ›`), expanding
 * via `<Collapse>` into a 1.5px left guide rail whose rows open
 * `<MemoryEditorModal>` in-place when `canManage` is granted.
 */
export function MemoryReadsFooter(props: {
  botId: string;
  reads: readonly MemoryReadReceipt[];
  disabled?: boolean;
  onOpenMemoryPanel?: () => void;
}) {
  const { t, formatError } = useI18n();
  const remote = useRemoteContext();
  const [expanded, setExpanded] = createSignal(false);
  const [loadingId, setLoadingId] = createSignal<string | null>(null);
  const [editingMemory, setEditingMemory] = createSignal<Memory | undefined>();

  const canManage = () => !props.disabled && remote.canManage();
  const lifecycleSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('memory-lifecycle-v1'));

  const toggleLabel = () =>
    props.reads.length === 1
      ? t('desktop.execution.memoryReads.toggleSingle')
      : t('desktop.execution.memoryReads.toggleMany', { count: props.reads.length });

  function formatMeta(item: MemoryReadReceipt): string {
    const parts: string[] = [
      item.source === 'search' || item.source === 'list'
        ? t('desktop.execution.memoryReads.searched')
        : t('desktop.execution.memoryReads.alwaysOn'),
    ];
    if (item.pinned) parts.push(t('desktop.execution.memoryReads.pinned'));
    if (item.until) parts.push(t('desktop.execution.memoryReads.until', { date: item.until }));
    return parts.join(' · ');
  }

  async function handleOpenMemory(item: MemoryReadReceipt) {
    if (!canManage() || loadingId()) return;
    setLoadingId(item.memoryId);
    try {
      const result = await fetchMemoryForInlineEdit(props.botId, item.memoryId);
      if (result.status === 'deleted' || !result.memory) {
        toast.info(t('desktop.execution.action.memoryUnavailable'), {
          id: `memory-missing-${item.memoryId}`,
        });
        return;
      }
      setEditingMemory(result.memory);
    } catch (err) {
      const formatted = formatError(err);
      const message = formatted.message || t('desktop.execution.action.memoryLoadFailed');
      toast.error(message, {
        id: `memory-load-error-${item.memoryId}`,
        action: {
          label: t('common.action.retry'),
          onClick: () => void handleOpenMemory(item),
        },
      });
    } finally {
      setLoadingId((cur) => (cur === item.memoryId ? null : cur));
    }
  }

  return (
    <Show when={props.reads.length > 0}>
      <div class={['memory-reads-footer', { 'is-open': expanded() }]} data-testid="memory-reads-footer">
        <button
          type="button"
          class="memory-reads-toggle"
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => setExpanded((open) => !open)}
        >
          <span class="memory-reads-chevron" aria-hidden="true">
            <Icon name="next" size="xs" />
          </span>
          <span class="memory-reads-icon" aria-hidden="true">
            <Icon name="sparkles" size="sm" />
          </span>
          <span class="memory-reads-toggle-label">{toggleLabel()}</span>
        </button>
        <Collapse open={expanded()}>
          <div class="memory-reads-rail">
            <For each={props.reads}>
              {(item) => {
                const isLoading = () => loadingId() === item.memoryId;
                return (
                  <Show
                    when={canManage()}
                    fallback={
                      <div class="memory-read-row is-readonly" data-memory-id={item.memoryId}>
                        <span class="memory-read-preview" title={item.preview}>
                          {item.preview}
                        </span>
                        <span class="memory-read-meta">{formatMeta(item)}</span>
                      </div>
                    }
                  >
                    <button
                      type="button"
                      class="memory-read-row"
                      data-memory-id={item.memoryId}
                      disabled={Boolean(loadingId())}
                      aria-busy={isLoading() ? 'true' : undefined}
                      onClick={() => void handleOpenMemory(item)}
                    >
                      <span class="memory-read-preview" title={item.preview}>
                        {item.preview}
                      </span>
                      <span class="memory-read-meta">{formatMeta(item)}</span>
                    </button>
                  </Show>
                );
              }}
            </For>
          </div>
        </Collapse>
        <Show when={editingMemory()}>
          {(memory) => (
            <MemoryEditorModal
              botId={props.botId}
              memory={memory()}
              lifecycleSupported={lifecycleSupported()}
              showQuickActions
              isRemote={remote.isRemote()}
              onOpenMemoryPanel={props.onOpenMemoryPanel}
              onClose={() => setEditingMemory(undefined)}
            />
          )}
        </Show>
      </div>
    </Show>
  );
}
