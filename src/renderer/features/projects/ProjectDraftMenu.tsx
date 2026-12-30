import { buildEffectiveAclSignature } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import { MAX_PROJECT_REMOTE_EDIT_BYTES, type ProjectFileReadResult } from '../../../shared/projects';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { suggestedSelectionTitle } from './editor/project-selection-target';
import type { ProjectActiveSelection } from './live-types';
import type { ProjectEntryDialogState } from './ProjectEntryDialog';
import { newEntryDirectory } from './project-entry-navigation';
import type { DocumentMemory } from './projectDocumentState';

export function validInitialBody(text: string) {
  return (
    !!text.trim() && !text.includes('\0') && new TextEncoder().encode(text).length <= MAX_PROJECT_REMOTE_EDIT_BYTES
  );
}

export function createProjectDraftActions(
  props: {
    project: { id: string };
    selection?: ProjectActiveSelection;
    memory?: DocumentMemory;
    dirty?: boolean;
  },
  actions: {
    open: (request: ProjectEntryDialogState) => void;
    current: () => boolean;
  },
) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const scope = () =>
    JSON.stringify([
      remote.activeHost()?.hostId,
      buildEffectiveAclSignature(remote.activeHost()?.effectiveAcl),
      props.project.id,
    ]);
  const supported = () => !remote.isRemote() || remote.activeHost()?.capabilities?.includes('project-selection-v1');
  const canCopy = () => props.selection?.kind === 'file' && /\.(?:md|markdown)$/i.test(props.selection.relPath);
  async function start(copy: boolean) {
    if (!actions.current() || !supported() || (copy && !canCopy())) {
      toast.info(t('desktop.projects.moduleUnavailable'));
      return;
    }
    const id = props.project.id,
      key = scope();
    const path = props.selection?.relPath;
    const directory = newEntryDirectory(props.selection);
    try {
      let body = '';
      if (copy && path) {
        const editor = props.memory?.editor(path);
        if (editor) body = editor.state.sliceDoc();
        else {
          if (props.dirty) return toast.info(t('desktop.projects.selectionChanged'));
          const result = await invoke<ProjectFileReadResult>('projects.files.read', { projectId: id, relPath: path });
          if (result.relPath !== path || result.truncated || !result.content)
            return toast.info(t('desktop.projects.moduleUnavailable'));
          body = result.content;
        }
      } else {
        // A denied clipboard permission falls back to a user paste in the preview.
        try {
          body = await navigator.clipboard.readText();
        } catch {
          body = '';
        }
      }
      if (!actions.current() || scope() !== key || props.selection?.relPath !== path) return;
      if (!validInitialBody(body)) {
        if (copy) return toast.info(t('desktop.projects.moduleUnavailable'));
        body = '';
      }
      actions.open({
        kind: 'md',
        mode: 'create',
        directory,
        value: suggestedSelectionTitle(body),
        initialContent: body,
        unsaved: copy && props.dirty,
        sourcePath: copy ? path : undefined,
      });
    } catch (err) {
      if (actions.current()) toast.error(formatError(err).message);
    }
  }
  const Menu = () => (
    <Show when={supported()}>
      <Show when={canCopy()}>
        <button type="button" class="project-popover-item" onClick={() => void start(true)}>
          <Icon name="copy" size="sm" />
          <span>{t('desktop.projects.moduleDuplicate')}</span>
        </button>
      </Show>
      <button type="button" class="project-popover-item" onClick={() => void start(false)}>
        <Icon name="file" size="sm" />
        <span>{t('desktop.projects.moduleClipboard')}</span>
      </button>
    </Show>
  );
  return { start, Menu };
}
