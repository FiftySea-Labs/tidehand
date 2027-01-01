import { EditorView } from '@codemirror/view';
import { Icon } from '../../ui/icons';
import {
  PROJECT_READING_CAPABILITY,
  type ProjectReadingState,
  type ProjectReadingChange,
  type ProjectReadingPosition,
} from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
import { loadProjectDraft, projectDraftScope } from './editor/projectDraftStore';
import type { ProjectActiveSelection, ProjectFileReadResult } from './live-types';

export function ProjectReading(props: {
  projectId: string;
  file?: ProjectFileReadResult;
  onOpen?: (selection: ProjectActiveSelection) => void;
  onClose?: () => void;
  stage?: HTMLElement;
  /** When true (e.g. Project Home empty stage), render only active resumable positions and hide enable/disable links. */
  hideWhenDisabled?: boolean;
}) {
  const remote = useRemoteContext();
  const { t } = usePreferences();
  const supported = () => !remote.isRemote() || remote.activeHost()?.capabilities?.includes(PROJECT_READING_CAPABILITY);
  const host = () => remote.activeHost()?.hostId ?? 'local';
  const query = createHostQuery<ProjectReadingState>(
    'projects.reading.list',
    () => (supported() ? { projectId: props.projectId } : undefined),
    false,
    { cache: 'none' },
  );
  const [busy, setBusy] = createSignal(false);
  const update = async (change: ProjectReadingChange) => {
    if (busy()) return;
    setBusy(true);
    try {
      await invoke('projects.reading.update', { projectId: props.projectId, ...change });
      if (change.action === 'share') toast.success(t('desktop.projects.handoffSent'));
      query.refresh();
      props.onClose?.();
    } catch {
      toast.error(t('desktop.projects.handoffFailed'));
    } finally {
      setBusy(false);
    }
  };
  const share = () => {
    const file = props.file;
    if (!file?.sha256 || !file.content) return;
    const surface = props.stage?.querySelector<HTMLElement>('.project-file-body');
    const scroller =
      surface &&
      [surface, ...surface.querySelectorAll<HTMLElement>('*')].find(
        (el) => el.scrollTop > 0 && el.scrollHeight > el.clientHeight,
      );
    const ratio = scroller ? Math.min(1, scroller.scrollTop / scroller.scrollHeight) : 0;
    let line = 1 + Math.floor((file.content.split('\n').length - 1) * ratio);
    const editorRoot = surface?.querySelector<HTMLElement>('.cm-editor');
    const editor = editorRoot && EditorView.findFromDOM(editorRoot);
    if (editor && surface) {
      if (editor.state.doc.toString() !== file.content.replace(/\r\n/g, '\n')) {
        toast.info(t('desktop.projects.selectionChanged'));
        return;
      }
      const start = Math.max(surface.getBoundingClientRect().top, editor.scrollDOM.getBoundingClientRect().top);
      const visible = Array.from(editor.contentDOM.querySelectorAll<HTMLElement>('.cm-line')).find(
        (el) => el.getBoundingClientRect().bottom > start + 2 && el.textContent?.trim(),
      );
      if (visible) line = editor.state.doc.lineAt(editor.posAtDOM(visible)).number;
    }
    void update({ action: 'share', relPath: file.relPath, sha256: file.sha256, line });
  };
  const open = async (position: ProjectReadingPosition) => {
    const projectId = props.projectId,
      currentHost = host(),
      { relPath } = position;
    try {
      const [file, draft] = await Promise.all([
        invoke<ProjectFileReadResult>('projects.files.read', { projectId, relPath }),
        loadProjectDraft(projectDraftScope(remote.activeHost()), projectId, relPath),
      ]);
      if (host() !== currentHost || projectId !== props.projectId || !query.data()?.positions.includes(position))
        return;
      if (file.sha256 !== position.sha256) toast.info(t('desktop.projects.handoffChanged'));
      props.onOpen?.({
        kind: 'file',
        relPath,
        ...(!draft && file.sha256 === position.sha256 ? { lineNumber: position.line } : {}),
      });
      props.onClose?.();
    } catch {
      toast.error(t('desktop.projects.handoffFailed'));
    }
  };
  const cls = () => (props.onClose ? 'project-popover-item' : 'project-rollover-link');
  return (
    <Show
      when={
        supported() &&
        query.data() &&
        (!props.hideWhenDisabled || (query.data()?.enabled && (query.data()?.positions?.length ?? 0) > 0))
      }
    >
      <Show
        when={query.data()?.enabled}
        fallback={
          <Show when={!props.hideWhenDisabled}>
            <button type="button" class={cls()} disabled={busy()} onClick={() => void update({ action: 'enable' })}>
              {t('desktop.projects.handoffOn')}
            </button>
          </Show>
        }
      >
        <Show when={props.file?.sha256 && props.file?.content && /\.(md|markdown|txt)$/i.test(props.file.relPath)}>
          <button type="button" class={cls()} disabled={busy()} onClick={share}>
            {t('desktop.projects.handoffSend')}
          </button>
        </Show>
        <Show when={props.onOpen}>
          <div class="project-reading-list">
            <For each={query.data()?.positions}>
              {(position) => (
                <div class="project-reading-row">
                  <button type="button" class={cls()} onClick={() => void open(position)} title={position.relPath}>
                    <span>
                      {t('desktop.projects.handoffContinue')} · {position.relPath}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="project-reading-forget"
                    aria-label={t('desktop.projects.forgetReading')}
                    title={t('desktop.projects.forgetReading')}
                    disabled={busy()}
                    onClick={() => void update({ action: 'forget', relPath: position.relPath })}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={!props.hideWhenDisabled}>
          <button type="button" class={cls()} disabled={busy()} onClick={() => void update({ action: 'disable' })}>
            {t('desktop.projects.handoffOff')}
          </button>
        </Show>
      </Show>
    </Show>
  );
}
