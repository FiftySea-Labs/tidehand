import { createSignal, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../../ui/components';
import { CheckField, LiveForm } from '../../../ui/live';
import { toast } from '../../../ui/toast';
import type { Memory, MemorySuggestion, MemoryTier } from '../live-types';

function addDaysLocalIso(days: number): string {
  const target = new Date(Date.now() + days * 86_400_000);
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function MemoryEditorModal(props: {
  botId: string;
  memory?: Memory;
  candidate?: MemorySuggestion;
  lifecycleSupported?: boolean;
  showQuickActions?: boolean;
  isRemote?: boolean;
  onOpenMemoryPanel?: () => void;
  onClose: () => void;
}) {
  const { t, formatError } = usePreferences();
  const lifecycle = () => props.lifecycleSupported !== false;
  const [body, setBody] = createSignal(props.memory?.text ?? props.candidate?.text ?? '');
  const [tier, setTier] = createSignal<MemoryTier>(props.memory?.tier === 'searchable' ? 'searchable' : 'essential');
  const [pinned, setPinned] = createSignal(Boolean(props.memory?.pinned));
  const [until, setUntil] = createSignal(props.memory?.until ?? props.candidate?.until ?? '');
  const [quickBusy, setQuickBusy] = createSignal(false);
  const [confirmDelete, setConfirmDelete] = createSignal(false);

  const isRetired = () => props.memory?.status === 'retired';
  const isPaused = () =>
    props.memory !== undefined && (props.memory.status === 'paused' || props.memory.enabled === false) && !isRetired();

  function handlePinToggle(next: boolean) {
    setPinned(next);
    if (next) setTier('essential');
  }

  function handleTierChange(next: MemoryTier) {
    setTier(next);
    if (next === 'searchable') setPinned(false);
  }

  async function handlePauseOrResume() {
    const memory = props.memory;
    if (!memory || quickBusy()) return;
    setQuickBusy(true);
    try {
      if (isRetired()) {
        await invoke('memory.restoreRetired', {
          botId: props.botId,
          id: memory.id,
          expectedVersion: memory.version,
        });
        toast.info(t('desktop.execution.memoryReads.resumedNotice'));
      } else {
        const nextEnabled = isPaused();
        await invoke('memory.setEnabled', {
          botId: props.botId,
          id: memory.id,
          expectedVersion: memory.version,
          enabled: nextEnabled,
        });
        toast.info(
          t(nextEnabled ? 'desktop.execution.memoryReads.resumedNotice' : 'desktop.execution.memoryReads.pausedNotice'),
        );
      }
      refreshHostViews();
      props.onClose();
    } catch (err) {
      toast.error(formatError(err).message);
    } finally {
      setQuickBusy(false);
    }
  }

  async function handleDelete() {
    const memory = props.memory;
    if (!memory || quickBusy()) return;
    if (!confirmDelete()) {
      setConfirmDelete(true);
      return;
    }
    setQuickBusy(true);
    try {
      await invoke('memory.delete', {
        botId: props.botId,
        id: memory.id,
        expectedVersion: memory.version,
      });
      toast.info(t('desktop.execution.memoryReads.deletedNotice'));
      refreshHostViews();
      props.onClose();
    } catch (err) {
      toast.error(formatError(err).message);
    } finally {
      setQuickBusy(false);
    }
  }

  function handleOpenPanel() {
    props.onClose();
    props.onOpenMemoryPanel?.();
  }

  return (
    <Modal
      title={
        props.candidate
          ? t('desktop.bots.reviewSuggestion')
          : t(props.memory ? 'desktop.base.memory' : 'desktop.base.newMemory')
      }
      onClose={props.onClose}
    >
      <Show when={isRetired()}>
        <p class="muted memory-editor-status-note">{t('desktop.execution.memoryReads.retiredNotice')}</p>
      </Show>
      <LiveForm
        disabled={!body().trim() || quickBusy()}
        label={props.candidate ? t('desktop.bots.applySuggestion') : undefined}
        onSubmit={() => {
          const cleanUntil = until().trim() || undefined;
          const lifecyclePayload = lifecycle() ? { pinned: pinned(), until: cleanUntil ?? null } : {};
          if (props.candidate) {
            return invoke('memory.applyCandidate', {
              botId: props.botId,
              candidateId: props.candidate.id,
              expectedVersion: props.candidate.version,
              text: body(),
              tier: tier(),
              ...lifecyclePayload,
            });
          }
          return invoke('memory.save', {
            botId: props.botId,
            id: props.memory?.id,
            expectedVersion: props.memory?.version,
            text: body(),
            tier: tier(),
            ...lifecyclePayload,
          });
        }}
        onSuccess={props.onClose}
      >
        <Field label={t('desktop.base.memory')} required multiline value={body()} onInput={setBody} />
        <div class="field">
          <span>{t('desktop.bots.injectionMode')}</span>
          <ChoiceGroup<MemoryTier>
            label={t('desktop.bots.injectionMode')}
            value={tier()}
            items={[
              { value: 'essential', label: t('desktop.bots.alwaysOn8Kb') },
              { value: 'searchable', label: t('desktop.bots.onDemandSearch') },
            ]}
            onChange={handleTierChange}
          />
        </div>
        {lifecycle() ? (
          <>
            <CheckField label={t('desktop.bots.memoryPinInEssential')} checked={pinned()} onChange={handlePinToggle} />
            <div class="field">
              <span>{t('desktop.bots.memoryExpiry')}</span>
              <div class="memory-expiry-presets">
                <Action onClick={() => setUntil('')}>{t('desktop.bots.memoryExpiryForever')}</Action>
                <Action onClick={() => setUntil(addDaysLocalIso(7))}>{t('desktop.bots.memoryExpiry7d')}</Action>
                <Action onClick={() => setUntil(addDaysLocalIso(30))}>{t('desktop.bots.memoryExpiry30d')}</Action>
              </div>
              <Field label={t('desktop.bots.memoryExpiryCustom')} type="date" value={until()} onInput={setUntil} />
            </div>
          </>
        ) : null}
      </LiveForm>
      <Show when={props.showQuickActions && props.memory}>
        <div class="memory-editor-quick-actions">
          <div class="memory-editor-quick-left">
            <Show when={isRetired() || !props.isRemote}>
              <button
                type="button"
                class="memory-editor-quick-btn"
                disabled={quickBusy()}
                onClick={() => void handlePauseOrResume()}
              >
                {isRetired() || isPaused()
                  ? t('desktop.execution.memoryReads.resume')
                  : t('desktop.execution.memoryReads.pause')}
              </button>
            </Show>
            <button
              type="button"
              class={['memory-editor-quick-btn', { 'is-danger': confirmDelete() }]}
              disabled={quickBusy()}
              onClick={() => void handleDelete()}
            >
              {confirmDelete() ? t('desktop.execution.memoryReads.confirmDelete') : t('common.action.delete')}
            </button>
          </div>
          <Show when={props.onOpenMemoryPanel}>
            <button type="button" class="memory-editor-quick-btn" disabled={quickBusy()} onClick={handleOpenPanel}>
              {t('desktop.execution.memoryReads.openPanel')}
            </button>
          </Show>
        </div>
      </Show>
    </Modal>
  );
}
