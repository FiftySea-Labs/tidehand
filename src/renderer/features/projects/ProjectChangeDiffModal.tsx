import { createSignal, For, Show } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { toast } from '../../ui/toast';

interface TurnChangeFileDetail {
  path: string;
  action?: string;
  diff?: string;
  added?: number;
  removed?: number;
}

interface TurnChangeDetailResponse {
  id: string;
  botId?: string;
  sessionId?: string;
  createdAt?: number;
  files?: TurnChangeFileDetail[];
  canUndo?: boolean;
}

export function ProjectChangeDiffModal(props: {
  changeSet: TurnChangeSetSummary;
  onJumpToSession?: (botId: string, sessionId: string) => void;
  onUndone?: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [undoing, setUndoing] = createSignal(false);

  const detail = createHostQuery<TurnChangeDetailResponse>(
    'turnChanges.get',
    () => ({ id: props.changeSet.id }),
    false,
  );

  async function handleUndo() {
    setUndoing(true);
    try {
      await invoke('turnChanges.undo', { id: props.changeSet.id });
      toast.success(t('desktop.projects.changeUndone'));
      props.onUndone?.();
      props.onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoing(false);
    }
  }

  return (
    <Modal title={t('desktop.projects.aiChangeDetailTitle')} onClose={props.onClose}>
      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
        <Show
          when={(detail.data()?.files?.length ?? props.changeSet.files?.length ?? 0) > 0}
          fallback={<p class="sidebar-empty">{t('desktop.projects.noAiChanges')}</p>}
        >
          <For each={detail.data()?.files ?? (props.changeSet.files as TurnChangeFileDetail[] | undefined) ?? []}>
            {(file) => (
              <div class="project-l2-card">
                <div style={{ display: 'flex', 'justify-content': 'space-between', 'margin-bottom': '6px' }}>
                  <strong>{file.path}</strong>
                  <span class="project-conv-meta">
                    {file.action ?? 'modified'}
                    {typeof file.added === 'number' || typeof file.removed === 'number'
                      ? ` · +${file.added ?? 0} -${file.removed ?? 0}`
                      : ''}
                  </span>
                </div>
                <Show when={file.diff}>
                  <pre class="project-diff-box" style={{ margin: 0, 'max-height': '220px' }}>
                    {file.diff}
                  </pre>
                </Show>
              </div>
            )}
          </For>
        </Show>

        <div class="project-modal-actions">
          <Show when={props.changeSet.botId && props.changeSet.sessionId && props.onJumpToSession}>
            <Action
              onClick={() => {
                props.onJumpToSession?.(props.changeSet.botId!, props.changeSet.sessionId!);
                props.onClose();
              }}
            >
              {t('desktop.projects.jumpToConversation')}
            </Action>
          </Show>
          <Show when={detail.data()?.canUndo !== false}>
            <button type="button" class="project-neutral-cta" disabled={undoing()} onClick={() => void handleUndo()}>
              {undoing() ? t('desktop.projects.saving') : t('desktop.projects.undoChange')}
            </button>
          </Show>
          <Action onClick={props.onClose}>{t('desktop.projects.cancelEdit')}</Action>
        </div>
      </div>
    </Modal>
  );
}
