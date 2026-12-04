import { createSignal } from 'solid-js';
import { invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../../ui/components';
import { CheckField, LiveForm } from '../../../ui/live';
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
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const lifecycle = () => props.lifecycleSupported !== false;
  const [body, setBody] = createSignal(props.memory?.text ?? props.candidate?.text ?? '');
  const [tier, setTier] = createSignal<MemoryTier>(props.memory?.tier === 'searchable' ? 'searchable' : 'essential');
  const [pinned, setPinned] = createSignal(Boolean(props.memory?.pinned));
  const [until, setUntil] = createSignal(props.memory?.until ?? props.candidate?.until ?? '');

  function handlePinToggle(next: boolean) {
    setPinned(next);
    if (next) setTier('essential');
  }

  function handleTierChange(next: MemoryTier) {
    setTier(next);
    if (next === 'searchable') setPinned(false);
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
      <LiveForm
        disabled={!body().trim()}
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
    </Modal>
  );
}
