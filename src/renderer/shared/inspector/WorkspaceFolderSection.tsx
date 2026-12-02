import { For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import type { Grant } from '../../features/settings/capability-types';

const DEFAULT_BOT_WORKSPACE_PATTERN = /(?:^|[\\/])bots[\\/][0-9a-f-]{8,}(?:$|[\\/]?)$/i;

function shortFolderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}

function isInternalBotWorkspacePath(path: string, kind: ObjectRef['kind']): boolean {
  return kind === 'bot' && DEFAULT_BOT_WORKSPACE_PATTERN.test(path.trim());
}

/**
 * Bound workspace directory and F10 read-only folder grants section shared by BOT and Flow inspectors.
 */
export function WorkspaceFolderSection(props: {
  executor: ObjectRef;
  workspacePath?: string;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  archived?: boolean;
  onSaveWorkspace: (path: string) => void;
  onUseDefaultWorkspace?: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const remoteWorkspaceReason = () => t('desktop.execution.workspaceFoldersAndDirectoryGrants');
  const grants = createHostQuery<Grant[]>('grants.list', () => (remote.isRemote() ? undefined : {}), true);
  const action = createHostAction();
  const hasBoundWorkspace = () => Boolean(props.workspacePath || props.hasWorkspace);
  const displayWorkspaceLabel = () => {
    if (props.workspacePath) {
      if (isInternalBotWorkspacePath(props.workspacePath, props.executor.kind)) {
        return props.workspaceLabel?.trim() || t('desktop.execution.defaultWorkspace');
      }
      return shortFolderName(props.workspacePath);
    }
    if (props.hasWorkspace) return props.workspaceLabel?.trim() || t('desktop.execution.defaultWorkspace');
    return t('desktop.execution.noWorkspaceBound');
  };

  const folderGrants = () =>
    (grants.data() ?? []).filter(
      (grant) =>
        grant.executor.kind === props.executor.kind &&
        grant.executor.id === props.executor.id &&
        grant.toolName === 'read_file' &&
        !!grant.resourcePath,
    );

  async function pickWorkspace() {
    const selected = await invoke<string | undefined>('files.select', { kind: 'directory' });
    if (selected) props.onSaveWorkspace(selected);
  }

  function revealWorkspace() {
    if (props.executor.kind !== 'bot' || !props.workspacePath) return;
    void action.execute(() => invoke('bots.revealWorkspace', { botId: props.executor.id }));
  }

  async function addAuthorizedFolder() {
    const selected = await invoke<string | undefined>('files.select', { kind: 'directory' });
    if (!selected) return;
    void action.execute(
      () =>
        invoke('grants.save', {
          executor: props.executor,
          toolName: 'read_file',
          resourcePath: selected,
          access: 'read',
        }),
      refreshHostViews,
    );
  }

  function revokeFolder(grant: Grant) {
    void action.execute(
      () =>
        invoke('grants.revoke', {
          id: grant.id,
          expectedVersion: grant.version,
        }),
      refreshHostViews,
    );
  }

  return (
    <section class="detail-section">
      <div class="inspector-section-head">
        <h3>{t('desktop.execution.workspaceFolders')}</h3>
        <Show when={!props.archived}>
          <RemoteLockBox inline reason={remoteWorkspaceReason()}>
            <button type="button" class="text-link" onClick={() => void addAuthorizedFolder()}>
              {t('desktop.execution.readOnly')}
            </button>
          </RemoteLockBox>
        </Show>
      </div>
      <ErrorNotice error={action.error()} />
      <div class="inspector-group">
        <div class="inspector-group-row">
          <span class="inspector-group-label inspector-path-label">
            <Icon name="folder" />
            <Show
              when={!remote.isRemote() && props.workspacePath && props.executor.kind === 'bot'}
              fallback={
                <span class="inspector-path-copy" title={props.workspacePath ?? props.workspaceLabel}>
                  {displayWorkspaceLabel()}
                </span>
              }
            >
              <button
                type="button"
                class="inspector-path-link"
                title={t('desktop.execution.openInFinder', { workspacePath: props.workspacePath ?? '' })}
                onClick={revealWorkspace}
              >
                {displayWorkspaceLabel()}
              </button>
            </Show>
          </span>
          <Show when={!props.archived}>
            <RemoteLockBox inline class="inspector-inline-actions" reason={remoteWorkspaceReason()}>
              <Show when={!hasBoundWorkspace() && props.onUseDefaultWorkspace}>
                <button type="button" class="text-link" onClick={() => props.onUseDefaultWorkspace?.()}>
                  {t('desktop.execution.default')}
                </button>
              </Show>
              <button type="button" class="text-link" onClick={() => void pickWorkspace()}>
                {hasBoundWorkspace() ? t('desktop.execution.change') : t('desktop.execution.bind')}
              </button>
              <Show when={hasBoundWorkspace()}>
                <button
                  type="button"
                  class="mini-icon-btn"
                  title={t('desktop.execution.clearWorkspace')}
                  onClick={() => props.onSaveWorkspace('')}
                >
                  <Icon name="close" />
                </button>
              </Show>
            </RemoteLockBox>
          </Show>
        </div>
        <For each={folderGrants()}>
          {(grant) => (
            <div class="inspector-group-row">
              <span class="inspector-group-label inspector-path-label">
                <Icon name="folder" />
                <span class="inspector-path-copy" title={grant.resourcePath}>
                  {shortFolderName(grant.resourcePath ?? '')}
                </span>
                <span class="inspector-path-tag">{t('common.state.readOnly')}</span>
              </span>
              <Show when={!props.archived}>
                <button
                  type="button"
                  class="mini-icon-btn danger"
                  title={t('desktop.execution.revokeFolder')}
                  onClick={() => revokeFolder(grant)}
                >
                  <Icon name="close" />
                </button>
              </Show>
            </div>
          )}
        </For>
      </div>
    </section>
  );
}
