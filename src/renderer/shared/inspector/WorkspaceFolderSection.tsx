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
  const { tr } = usePreferences();
  const remote = useRemoteContext();
  const remoteWorkspaceReason = () =>
    tr(
      'Workspace folders and directory grants can only be changed on the host computer.',
      '工作区与目录授权暂不支持中继模式修改，请在被控主机本机操作。',
    );
  const grants = createHostQuery<Grant[]>('grants.list', () => (remote.isRemote() ? undefined : {}), true);
  const action = createHostAction();
  const hasBoundWorkspace = () => Boolean(props.workspacePath || props.hasWorkspace);
  const displayWorkspaceLabel = () => {
    if (props.workspacePath) {
      if (isInternalBotWorkspacePath(props.workspacePath, props.executor.kind)) {
        return props.workspaceLabel?.trim() || tr('Default workspace', '默认隔离工作区');
      }
      return shortFolderName(props.workspacePath);
    }
    if (props.hasWorkspace) return props.workspaceLabel?.trim() || tr('Default workspace', '默认隔离工作区');
    return tr('No workspace bound', '未绑定工作区');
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
        <h3>{tr('Workspace & folders', '工作区与目录')}</h3>
        <Show when={!props.archived}>
          <RemoteLockBox inline reason={remoteWorkspaceReason()}>
            <button type="button" class="text-link" onClick={() => void addAuthorizedFolder()}>
              {tr('+ Read-only', '+ 只读目录')}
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
                title={tr(`Open ${props.workspacePath} in Finder`, `在 Finder 中打开 ${props.workspacePath}`)}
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
                  {tr('Default', '使用默认')}
                </button>
              </Show>
              <button type="button" class="text-link" onClick={() => void pickWorkspace()}>
                {hasBoundWorkspace() ? tr('Change', '更换') : tr('Bind', '绑定')}
              </button>
              <Show when={hasBoundWorkspace()}>
                <button
                  type="button"
                  class="mini-icon-btn"
                  title={tr('Clear workspace', '解绑工作区')}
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
                <span class="inspector-path-tag">{tr('Read-only', '只读')}</span>
              </span>
              <Show when={!props.archived}>
                <button
                  type="button"
                  class="mini-icon-btn danger"
                  title={tr('Revoke folder', '移除授权')}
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
