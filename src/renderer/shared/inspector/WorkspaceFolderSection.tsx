import type { JSX } from '@solidjs/web';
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

export interface WorkspaceFolderProps {
  executor: ObjectRef;
  workspacePath?: string;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  archived?: boolean;
  onSaveWorkspace: (path: string) => void;
  onUseDefaultWorkspace?: () => void;
}

function useWorkspaceFolderModel(props: WorkspaceFolderProps) {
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

  return {
    remote,
    remoteWorkspaceReason,
    action,
    hasBoundWorkspace,
    displayWorkspaceLabel,
    folderGrants,
    pickWorkspace,
    revealWorkspace,
    addAuthorizedFolder,
    revokeFolder,
  };
}

/**
 * Compact single-row Workspace summary inside the Runtime section of the Overview tab.
 * Reveals a quick "Show in Finder" icon on hover and drills into `WorkspaceDetailSubpage` on click.
 */
export function WorkspaceSummaryRow(props: WorkspaceFolderProps & { onOpenDetail: () => void }) {
  const { t } = usePreferences();
  const model = useWorkspaceFolderModel(props);
  const canReveal = () => !model.remote.isRemote() && Boolean(props.workspacePath) && props.executor.kind === 'bot';

  const summaryLabel = () => {
    const base = model.displayWorkspaceLabel();
    const extra = model.folderGrants().length;
    return extra > 0 ? `${base} · ${t('desktop.execution.extraFoldersCount', { count: extra })}` : base;
  };

  return (
    <div class="inspector-group-row inspector-hover-row inspector-summary-link-row">
      <button
        type="button"
        class="inspector-summary-link-main"
        title={props.workspacePath ?? props.workspaceLabel}
        onClick={() => props.onOpenDetail()}
      >
        <span class="inspector-group-label">
          <Icon name="folder" />
          <span>{t('desktop.execution.workspace')}</span>
        </span>
        <span class="inspector-group-pill">
          <span>{summaryLabel()}</span>
          <Icon name="next" />
        </span>
      </button>
      <Show when={canReveal()}>
        <div class="inspector-hover-actions">
          <button
            type="button"
            class="mini-icon-btn"
            title={t('desktop.execution.openInFinder', { workspacePath: props.workspacePath ?? '' })}
            aria-label={t('desktop.execution.showInFinder')}
            onClick={(e) => {
              e.stopPropagation();
              model.revealWorkspace();
            }}
          >
            <Icon name="folder" />
          </button>
        </div>
      </Show>
    </div>
  );
}

/**
 * In-inspector drill-down subpage for managing the primary workspace directory and
 * read-only folder grants.
 */
export function WorkspaceDetailSubpage(props: WorkspaceFolderProps & { extraContent?: JSX.Element }) {
  const { t } = usePreferences();
  const model = useWorkspaceFolderModel(props);

  return (
    <div class="inspector-subpage">
      <ErrorNotice error={model.action.error()} />

      <section class="inspector-subpage-group">
        <div class="inspector-subpage-group-head">
          <h4>{t('desktop.execution.primaryWorkspace')}</h4>
        </div>
        <div class="inspector-calm-list">
          <div class="inspector-subpage-row">
            <span class="inspector-subpage-row-info">
              <Icon name="folder" />
              <span class="inspector-subpage-row-copy">
                <Show
                  when={!model.remote.isRemote() && props.workspacePath && props.executor.kind === 'bot'}
                  fallback={
                    <strong title={props.workspacePath ?? props.workspaceLabel}>{model.displayWorkspaceLabel()}</strong>
                  }
                >
                  <button
                    type="button"
                    class="inspector-path-link"
                    title={t('desktop.execution.openInFinder', { workspacePath: props.workspacePath ?? '' })}
                    onClick={model.revealWorkspace}
                  >
                    {model.displayWorkspaceLabel()}
                  </button>
                </Show>
                <Show when={props.workspacePath}>
                  <small title={props.workspacePath}>{shortFolderName(props.workspacePath ?? '')}</small>
                </Show>
              </span>
            </span>
            <Show when={!props.archived}>
              <RemoteLockBox inline class="inspector-inline-actions" reason={model.remoteWorkspaceReason()}>
                <Show when={!model.hasBoundWorkspace() && props.onUseDefaultWorkspace}>
                  <button type="button" class="inspector-subpage-reset" onClick={() => props.onUseDefaultWorkspace?.()}>
                    {t('desktop.execution.default')}
                  </button>
                </Show>
                <button type="button" class="inspector-subpage-reset" onClick={() => void model.pickWorkspace()}>
                  {model.hasBoundWorkspace() ? t('desktop.execution.change') : t('desktop.execution.bind')}
                </button>
                <Show when={model.hasBoundWorkspace()}>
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
          {props.extraContent}
        </div>
      </section>

      <section class="inspector-subpage-group">
        <div class="inspector-subpage-group-head">
          <h4>{t('desktop.execution.readOnlyFolders')}</h4>
          <Show when={!props.archived}>
            <RemoteLockBox inline reason={model.remoteWorkspaceReason()}>
              <button type="button" class="inspector-subpage-reset" onClick={() => void model.addAuthorizedFolder()}>
                {t('desktop.execution.readOnly')}
              </button>
            </RemoteLockBox>
          </Show>
        </div>
        <div class="inspector-calm-list">
          <Show
            when={model.folderGrants().length > 0}
            fallback={
              <div class="inspector-subpage-banner">
                <span>{t('desktop.execution.noReadOnlyFolders')}</span>
              </div>
            }
          >
            <For each={model.folderGrants()}>
              {(grant) => (
                <div class="inspector-subpage-row">
                  <span class="inspector-subpage-row-info">
                    <Icon name="folder" />
                    <span class="inspector-subpage-row-copy">
                      <strong title={grant.resourcePath}>{shortFolderName(grant.resourcePath ?? '')}</strong>
                      <small>{t('common.state.readOnly')}</small>
                    </span>
                  </span>
                  <Show when={!props.archived}>
                    <button
                      type="button"
                      class="mini-icon-btn danger"
                      title={t('desktop.execution.revokeFolder')}
                      onClick={() => model.revokeFolder(grant)}
                    >
                      <Icon name="close" />
                    </button>
                  </Show>
                </div>
              )}
            </For>
          </Show>
        </div>
      </section>
    </div>
  );
}

/**
 * Bound workspace directory and F10 read-only folder grants section shared by Flow inspectors.
 */
export function WorkspaceFolderSection(props: WorkspaceFolderProps) {
  const { t } = usePreferences();
  const model = useWorkspaceFolderModel(props);

  return (
    <section class="detail-section inspector-calm-section">
      <div class="inspector-section-head">
        <h3>{t('desktop.execution.workspaceFolders')}</h3>
        <Show when={!props.archived}>
          <RemoteLockBox inline reason={model.remoteWorkspaceReason()}>
            <button type="button" class="inspector-subpage-reset" onClick={() => void model.addAuthorizedFolder()}>
              {t('desktop.execution.readOnly')}
            </button>
          </RemoteLockBox>
        </Show>
      </div>
      <ErrorNotice error={model.action.error()} />
      <div class="inspector-calm-list">
        <div class="inspector-group-row inspector-hover-row">
          <span class="inspector-group-label inspector-path-label">
            <Icon name="folder" />
            <Show
              when={!model.remote.isRemote() && props.workspacePath && props.executor.kind === 'bot'}
              fallback={
                <span class="inspector-path-copy" title={props.workspacePath ?? props.workspaceLabel}>
                  {model.displayWorkspaceLabel()}
                </span>
              }
            >
              <button
                type="button"
                class="inspector-path-link"
                title={t('desktop.execution.openInFinder', { workspacePath: props.workspacePath ?? '' })}
                onClick={model.revealWorkspace}
              >
                {model.displayWorkspaceLabel()}
              </button>
            </Show>
          </span>
          <Show when={!props.archived}>
            <RemoteLockBox
              inline
              class="inspector-inline-actions inspector-hover-actions"
              reason={model.remoteWorkspaceReason()}
            >
              <Show when={!model.hasBoundWorkspace() && props.onUseDefaultWorkspace}>
                <button type="button" class="inspector-subpage-reset" onClick={() => props.onUseDefaultWorkspace?.()}>
                  {t('desktop.execution.default')}
                </button>
              </Show>
              <button type="button" class="inspector-subpage-reset" onClick={() => void model.pickWorkspace()}>
                {model.hasBoundWorkspace() ? t('desktop.execution.change') : t('desktop.execution.bind')}
              </button>
              <Show when={model.hasBoundWorkspace()}>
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
        <For each={model.folderGrants()}>
          {(grant) => (
            <div class="inspector-group-row inspector-hover-row">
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
                  class="mini-icon-btn danger inspector-hover-actions"
                  title={t('desktop.execution.revokeFolder')}
                  onClick={() => model.revokeFolder(grant)}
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
