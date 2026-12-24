import { createSignal, For, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { formatUnsentDraftForCopy, type UnsentFormDraftRecord } from './unsent-form-draft-store';

/**
 * Calm read-only display of retained non-secret text answers from an interactive
 * A2UI form or `ask_user` card that closed unsent (Stop, new message, disconnect, etc.).
 * Follows TideHand's L1 frameless left-rail grammar with a one-click Copy action.
 */
export function UnsentFormDraftPanel(props: {
  draft: UnsentFormDraftRecord;
  heading?: string;
  onDismiss?: () => void;
}) {
  const { t } = usePreferences();
  const [copiedId, setCopiedId] = createSignal<string | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copyTimer));

  async function copyText(id: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  }

  return (
    <div class="unsent-draft-panel" data-testid="unsent-form-draft-panel">
      <div class="unsent-draft-head">
        <span class="unsent-draft-title">{props.heading ?? t('desktop.execution.unsentDraftPreserved')}</span>
        <div class="unsent-draft-actions">
          <button
            type="button"
            class="unsent-draft-copy-btn"
            aria-label={t('common.action.copy')}
            onClick={() => void copyText('__all__', formatUnsentDraftForCopy(props.draft.entries))}
          >
            <Icon name={copiedId() === '__all__' ? 'check' : 'copy'} size="xs" />
            <span>{copiedId() === '__all__' ? t('desktop.execution.copied') : t('common.action.copy')}</span>
          </button>
          <Show when={props.onDismiss}>
            {(dismiss) => (
              <button
                type="button"
                class="mini-icon-btn"
                aria-label={t('common.action.close')}
                title={t('common.action.close')}
                onClick={() => dismiss()()}
              >
                <Icon name="close" size="xs" />
              </button>
            )}
          </Show>
        </div>
      </div>
      <dl class="unsent-draft-list">
        <For each={props.draft.entries}>
          {(entry) => (
            <div class="unsent-draft-row">
              <Show when={entry.label}>
                <dt class="unsent-draft-label">{entry.label}</dt>
              </Show>
              <dd class="unsent-draft-value-row">
                <span class="unsent-draft-value">{entry.value}</span>
                <Show when={props.draft.entries.length > 1}>
                  <button
                    type="button"
                    class="unsent-draft-row-copy"
                    aria-label={t('common.action.copy')}
                    title={t('common.action.copy')}
                    onClick={() => void copyText(entry.fieldId, entry.value)}
                  >
                    <Icon name={copiedId() === entry.fieldId ? 'check' : 'copy'} size="xs" />
                  </button>
                </Show>
              </dd>
            </div>
          )}
        </For>
      </dl>
    </div>
  );
}
