import { createSignal, Match, Show, Switch, untrack } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { GroupChat } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectDetailResponse,
  ProjectLeftRailTab,
  ProjectListItem,
  ProjectTopTab,
} from './live-types';
import { ProjectChatPane } from './ProjectChatPane';
import { ProjectFileStage } from './ProjectFileStage';
import { ProjectFlowsView } from './ProjectFlowsView';
import { ProjectLeftRail } from './ProjectLeftRail';
import { ProjectSchedulesView } from './ProjectSchedulesView';
import { ProjectSearchModal } from './ProjectSearchModal';
import { ProjectSettingsDrawer } from './ProjectSettingsDrawer';
import './projects.css';

export function ProjectPage(props: {
  project: ProjectListItem;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  flows: readonly Flow[];
  canManage: boolean;
  onCollapseGlobalSidebar?: () => void;
}) {
  const { t } = usePreferences();
  const [topTab, setTopTab] = createSignal<ProjectTopTab>('home');
  const [railOpen, setRailOpen] = createSignal(true);
  const [railTab, setRailTab] = createSignal<ProjectLeftRailTab>('files');
  const [selection, setSelection] = createSignal<ProjectActiveSelection>();
  const [chatMode, setChatMode] = createSignal<ProjectChatMode>('full');
  const [activeEntity, setActiveEntity] = createSignal<ProjectActiveEntity>({
    kind: 'bot',
    id: untrack(() => props.project.leadBotId),
  });
  const [activeSessionId, setActiveSessionId] = createSignal<string>();
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [searchState, setSearchState] = createSignal<{ open: boolean; initialQuery?: string }>({ open: false });
  const [externalInsert, setExternalInsert] = createSignal<{ nonce: number; text?: string; fileRelPath?: string }>();
  const [fileStageDirty, setFileStageDirty] = createSignal(false);
  const [pendingSwitchAction, setPendingSwitchAction] = createSignal<() => void>();
  const [fileRefreshTick, setFileRefreshTick] = createSignal(0);

  const detail = createHostQuery<ProjectDetailResponse>('projects.get', () => ({ projectId: props.project.id }), true);

  // Reset active state cleanly only when switching to a different project ID.
  createKeyedEffect(
    () => props.project.id,
    () => {
      setTopTab('home');
      setSelection(undefined);
      setChatMode('full');
      setActiveEntity({ kind: 'bot', id: props.project.leadBotId });
      setActiveSessionId(undefined);
      setSettingsOpen(false);
      setSearchState({ open: false });

      // Support deep-link `?file=<relPath>` from global Cmd+K search.
      try {
        const hash = window.location.hash;
        const qIdx = hash.indexOf('?');
        if (qIdx >= 0) {
          const sp = new URLSearchParams(hash.slice(qIdx + 1));
          const fileParam = sp.get('file');
          if (fileParam) {
            setSelection({ kind: 'file', relPath: fileParam });
            setChatMode('split');
            props.onCollapseGlobalSidebar?.();
          }
        }
      } catch {
        // Ignore hash parsing failures.
      }
    },
  );

  // Global project shortcuts: Cmd+P / Cmd+Shift+F open full-project search modal.
  createKeyedEffect(
    () => props.project.id,
    () => {
      const onKey = (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === 'p' || (e.shiftKey && e.key.toLowerCase() === 'f'))) {
          e.preventDefault();
          setSearchState({ open: true });
        }
      };
      window.addEventListener('keydown', onKey);
      return () => {
        window.removeEventListener('keydown', onKey);
      };
    },
  );

  const canWrite = () =>
    props.canManage || props.project.remoteGrantMode === 'collaborate' || props.project.remoteGrantMode === 'manage';

  function runWithUnsavedGuard(action: () => void) {
    if (fileStageDirty()) {
      setPendingSwitchAction(() => action);
      return;
    }
    action();
  }

  function handleSelectEntry(next: ProjectActiveSelection | undefined) {
    const apply = () => {
      setFileStageDirty(false);
      setSelection(next);
      if (next) {
        // Spatial continuity: auto-collapse outer global sidebar when opening a file/folder beside chat.
        props.onCollapseGlobalSidebar?.();
        if (chatMode() === 'full') setChatMode('split');
      } else {
        setChatMode('full');
      }
    };
    if (next?.relPath !== selection()?.relPath || next?.kind !== selection()?.kind) {
      runWithUnsavedGuard(apply);
    } else {
      apply();
    }
  }

  function handleSelectConversation(conv: ProjectConversationSummary) {
    setActiveEntity({ kind: conv.kind, id: conv.entityId });
    setActiveSessionId(conv.sessionId);
    if (selection() && chatMode() === 'minimized') {
      setChatMode('floating');
    }
  }

  const pendingConsents = () =>
    (detail.data()?.automations ?? []).filter((a) => a.status === 'pending_consent').length ||
    (props.project.pendingConsentCount ?? 0);

  return (
    <main id="main-content" class="project-shell" tabindex={-1}>
      <header class="project-header">
        <div class="project-header-left">
          <div class="project-tabs" role="tablist">
            {(
              [
                ['home', 'desktop.projects.tabHome'],
                ['flows', 'desktop.projects.tabFlows'],
                ['schedules', 'desktop.projects.tabSchedules'],
              ] as const
            ).map(([tab, labelKey]) => (
              <button
                type="button"
                role="tab"
                aria-selected={topTab() === tab ? 'true' : 'false'}
                class={['project-tab-btn', { 'is-active': topTab() === tab }]}
                onClick={() => runWithUnsavedGuard(() => setTopTab(tab))}
              >
                <span>{t(labelKey)}</span>
                <Show when={tab === 'schedules' && pendingConsents() > 0}>
                  <span class="project-tab-dot" aria-hidden="true" />
                </Show>
              </button>
            ))}
          </div>
        </div>

        <div class="project-header-center">
          <div class="project-title-pill">
            <Icon name="folder" size="sm" />
            <span class="project-title-name">{props.project.name}</span>
            <Show when={props.project.folderLabel && props.project.folderLabel !== props.project.name}>
              <span class="project-title-sep">·</span>
              <span class="project-title-folder">{props.project.folderLabel}</span>
            </Show>
          </div>
        </div>

        <div class="project-header-right">
          <button
            type="button"
            class="icon-button"
            title={t('desktop.projects.searchProjectTitle')}
            onClick={() => setSearchState({ open: true })}
          >
            <Icon name="search" size="md" />
          </button>
          <Show when={topTab() === 'home'}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.toggleRail')}
              aria-pressed={railOpen() ? 'true' : 'false'}
              onClick={() => setRailOpen((v) => !v)}
            >
              <Icon name="sidebarLeft" size="md" />
            </button>
          </Show>
          <button
            type="button"
            class="icon-button"
            title={t('desktop.projects.settingsTitle')}
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="more" size="md" />
          </button>
        </div>
      </header>

      <div class="project-body">
        <Switch>
          <Match when={topTab() === 'home'}>
            <Show when={railOpen()}>
              <ProjectLeftRail
                project={detail.data()?.project ?? props.project}
                bots={props.bots}
                groupChats={props.groupChats}
                railTab={railTab()}
                onRailTabChange={setRailTab}
                selection={selection()}
                onSelectEntry={handleSelectEntry}
                activeSessionId={activeSessionId()}
                onSelectConversation={handleSelectConversation}
                onNewConversation={() => {
                  setActiveSessionId(undefined);
                  setSelection(undefined);
                  setChatMode('full');
                }}
                onOpenSearch={(q) => setSearchState({ open: true, initialQuery: q })}
                onQuoteFileToChat={(relPath) => setExternalInsert({ nonce: Date.now(), fileRelPath: relPath })}
                canWrite={canWrite()}
                canManage={props.canManage}
                fileRefreshTick={fileRefreshTick()}
                onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
              />
            </Show>

            <div class="project-stage">
              <Show when={selection()}>
                {(sel) => (
                  <ProjectFileStage
                    project={detail.data()?.project ?? props.project}
                    manifest={detail.data()?.manifest}
                    selection={sel()}
                    isFullWidth={chatMode() !== 'split'}
                    canWrite={canWrite()}
                    canManage={props.canManage}
                    onSelectEntry={handleSelectEntry}
                    onOpenConversation={handleSelectConversation}
                    onOpenSearchWithQuery={(q) => setSearchState({ open: true, initialQuery: q })}
                    onAskAiSelection={({ relPath, selectedText, promptPrefix }) =>
                      setExternalInsert({
                        nonce: Date.now(),
                        fileRelPath: relPath,
                        text: `${promptPrefix}\n\n> ${selectedText}`,
                      })
                    }
                    onQuoteFileToChat={(relPath) => setExternalInsert({ nonce: Date.now(), fileRelPath: relPath })}
                    onDirtyChange={setFileStageDirty}
                    onFileMutated={() => setFileRefreshTick((v) => v + 1)}
                  />
                )}
              </Show>

              <ProjectChatPane
                project={detail.data()?.project ?? props.project}
                bots={props.bots}
                groupChats={props.groupChats}
                activeEntity={activeEntity()}
                onChangeEntity={setActiveEntity}
                activeSessionId={activeSessionId()}
                onChangeSession={setActiveSessionId}
                selection={selection()}
                actions={detail.data()?.manifest?.actions ?? []}
                inboxDir={detail.data()?.manifest?.inboxDir ?? '00-Inbox'}
                externalInsert={externalInsert()}
                onOpenTab={setTopTab}
                onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
                chatMode={selection() ? chatMode() : 'full'}
                onChangeChatMode={setChatMode}
              />
            </div>
          </Match>

          <Match when={topTab() === 'flows'}>
            <ProjectFlowsView
              project={detail.data()?.project ?? props.project}
              flows={props.flows}
              canManage={props.canManage}
            />
          </Match>

          <Match when={topTab() === 'schedules'}>
            <ProjectSchedulesView project={detail.data()?.project ?? props.project} canManage={props.canManage} />
          </Match>
        </Switch>
      </div>

      <Show when={settingsOpen()}>
        <ProjectSettingsDrawer
          project={detail.data()?.project ?? props.project}
          detail={detail.data()}
          bots={props.bots}
          groupChats={props.groupChats}
          canManage={props.canManage}
          onOpenProjectRules={(relPath) => {
            setSettingsOpen(false);
            setTopTab('home');
            handleSelectEntry({ kind: 'file', relPath });
          }}
          onClose={() => setSettingsOpen(false)}
        />
      </Show>

      <Show when={searchState().open}>
        <ProjectSearchModal
          projectId={props.project.id}
          initialQuery={searchState().initialQuery}
          onOpenFile={(relPath, lineNumber) => {
            setTopTab('home');
            handleSelectEntry({ kind: 'file', relPath, lineNumber });
          }}
          onOpenConversation={(conv) => {
            setTopTab('home');
            handleSelectConversation(conv);
          }}
          onClose={() => setSearchState({ open: false })}
        />
      </Show>
      <Show when={pendingSwitchAction()}>
        {(action) => (
          <Modal title={t('desktop.projects.unsavedTitle')} onClose={() => setPendingSwitchAction(undefined)}>
            <p>{t('desktop.projects.unsavedDesc')}</p>
            <div class="project-modal-actions">
              <Action onClick={() => setPendingSwitchAction(undefined)}>{t('desktop.projects.unsavedStay')}</Action>
              <button
                type="button"
                class="project-neutral-cta"
                onClick={() => {
                  const fn = action();
                  setPendingSwitchAction(undefined);
                  setFileStageDirty(false);
                  const rel = selection()?.relPath;
                  if (rel) {
                    try {
                      sessionStorage.removeItem(`tidehand:proj-draft:${props.project.id}:${rel}`);
                    } catch {
                      // Ignore storage errors.
                    }
                  }
                  fn();
                }}
              >
                {t('desktop.projects.unsavedDiscard')}
              </button>
            </div>
          </Modal>
        )}
      </Show>
    </main>
  );
}
