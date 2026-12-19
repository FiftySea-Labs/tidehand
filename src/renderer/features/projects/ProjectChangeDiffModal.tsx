import { createSignal, For, Show } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { toast } from '../../ui/toast';

interface TurnChangeFileDiffItem {
  path: string;
  status?: string;
  additions?: number;
  deletions?: number;
  unifiedDiff?: string;
}

interface TurnChangeDetailResponse {
  id: string;
  botId?: string;
  sessionId?: string;
  status?: string;
  unifiedDiff?: string;
  diffs?: TurnChangeFileDiffItem[];
}

function buildTurnChangeTarget(cs: TurnChangeSetSummary): Record<string, string> | undefined {
  if (!cs.id) return undefined;
  if (typeof cs.botId === 'string' && cs.botId.startsWith('flow:')) {
    return { changeSetId: cs.id, flowId: cs.botId.slice(5) };
  }
  if (cs.botId && cs.sessionId) {
    return { changeSetId: cs.id, botId: cs.botId, sessionId: cs.sessionId };
  }
  return undefined;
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
    () => buildTurnChangeTarget(props.changeSet),
    false,
  );

  async function handleUndo() {
    const target = buildTurnChangeTarget(props.changeSet);
    if (!target) return;
    setUndoing(true);
    try {
      await invoke('turnChanges.applyAction', { ...target, action: 'undo' });
      toast.success(t('desktop.projects.changeUndone'));
      props.onUndone?.();
      props.onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoing(false);
    }
  }

  const displayedDiffs = (): TurnChangeFileDiffItem[] =>
    detail.data()?.diffs ??
    (props.changeSet.files ?? []).map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    }));

  return (
    <Modal title={t('desktop.projects.aiChangeDetailTitle')} onClose={props.onClose}>
      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
        <Show
          when={displayedDiffs().length > 0}
          fallback={<p class="sidebar-empty">{t('desktop.projects.noAiChanges')}</p>}
        >
          <For each={displayedDiffs()}>
            {(file) => (
              <div class="project-l2-card">
                <div style={{ display: 'flex', 'justify-content': 'space-between', 'margin-bottom': '6px' }}>
                  <strong>{file.path}</strong>
                  <span class="project-conv-meta">
                    {file.status ?? 'modified'}
                    {typeof file.additions === 'number' || typeof file.deletions === 'number'
                      ? ` · +${file.additions ?? 0} -${file.deletions ?? 0}`
                      : ''}
                  </span>
                </div>
                <Show when={file.unifiedDiff}>
                  <pre class="project-diff-box" style={{ margin: 0, 'max-height': '220px' }}>
                    {file.unifiedDiff}
                  </pre>
                </Show>
              </div>
            )}
          </For>
        </Show>

        <div class="project-modal-actions">
          <Show
            when={
              props.changeSet.botId &&
              !props.changeSet.botId.startsWith('flow:') &&
              props.changeSet.sessionId &&
              props.onJumpToSession
            }
          >
            <Action
              onClick={() => {
                props.onJumpToSession?.(props.changeSet.botId!, props.changeSet.sessionId!);
                props.onClose();
              }}
            >
              {t('desktop.projects.jumpToConversation')}
            </Action>
          </Show>
          <Show when={Boolean(buildTurnChangeTarget(props.changeSet)) && detail.data()?.status !== 'undone'}>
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
