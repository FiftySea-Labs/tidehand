import { buildEffectiveAclSignature } from '@tidehand/remote-protocol';
import { invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';

export type ProjectWriteResult = { relPath: string; operationId?: string; sha256?: string; undoUntil?: number };
export type ProjectActivity = ProjectWriteResult & {
  at: number;
  kind: 'create' | 'append' | 'write' | 'move' | 'rename' | 'trash';
  state: 'pending' | 'committed' | 'undone';
  previousPath?: string;
  batchId?: string;
  entryKind?: 'file' | 'dir';
};

export function supportsReceipts(remote: ReturnType<typeof useRemoteContext>) {
  return !remote.isRemote() || remote.activeHost()?.capabilities?.includes('project-write-receipts-v1') === true;
}

export function createProjectUndo() {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const scope = () =>
    JSON.stringify([remote.activeHost()?.hostId, buildEffectiveAclSignature(remote.activeHost()?.effectiveAcl)]);
  const pending = new Set<string>();
  return {
    scope,
    undo: async (projectId: string, result: ProjectWriteResult) => {
      const { operationId, sha256 } = result;
      if (!operationId || !sha256 || pending.has(operationId) || !supportsReceipts(remote)) return;
      const origin = scope();
      pending.add(operationId);
      try {
        const outcome = await invoke<{
          relPath: string;
          oldRelPath?: string;
          incomplete?: boolean;
          kind?: 'dir' | 'file';
        }>('projects.operations.undo', { projectId, operationId, expectedAfterVersion: sha256 });
        if (scope() !== origin) return;
        refreshHostViews();
        if (outcome.incomplete) toast.warning(t('desktop.projects.moveIncomplete'));
        else toast.success(t('desktop.projects.operationUndone'));
        return outcome;
      } catch (error) {
        if (scope() === origin) toast.error(formatError(error).message);
      } finally {
        pending.delete(operationId);
      }
    },
  };
}

export function createOperationFeedback() {
  const { t } = usePreferences();
  const { scope, undo } = createProjectUndo();
  return (projectId: string, result: ProjectWriteResult, message: string, open: () => void, unexpected = false) => {
    const identity = scope();
    const route = window.location.hash.split('?')[0];
    const current = () => identity === scope() && window.location.hash.split('?')[0] === route;
    const notify = unexpected ? toast.info : toast.success;
    notify(message, {
      duration: 6000,
      action: {
        label: t('desktop.projects.convActionOpenNote'),
        accent: true,
        onClick: () => {
          if (current()) open();
        },
      },
      secondaryAction:
        !unexpected && result.operationId && result.sha256 && result.undoUntil && result.undoUntil > Date.now()
          ? {
              label: t('common.action.undo'),
              onClick: () => {
                if (current()) void undo(projectId, result);
              },
            }
          : undefined,
    });
  };
}
