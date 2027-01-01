import { ProjectReading } from './ProjectReading';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { ProjectReadinessSummary } from '../../../shared/plugins';
import type { ProjectQuickAction } from '../../../shared/projects';
import { resolveScenarioPackLabel } from '../../../shared/scenario-packs';
import { createHostQuery } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';
import type { Bot } from '../bots/live-types';
import type { ProjectActiveSelection, ProjectDetailResponse, ProjectRecord } from './live-types';
import { ProjectIdentityBadge } from './ProjectIdentityBadge';

function iconForQuickAction(qa: ProjectQuickAction): IconName {
  if (qa.kind === 'capture_modal') return 'feather';
  if (qa.kind === 'run_flow') return 'flow';
  if (qa.kind === 'run_automation') return 'clock';
  if (qa.kind === 'dispatch_group') return 'users';
  if (qa.kind === 'a2ui_form') return 'checklist';
  return 'sparkles';
}

export function ProjectStudioLanding(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  leadBot?: Bot;
  actions: readonly ProjectQuickAction[];
  onTriggerAction: (qa: ProjectQuickAction) => void;
  onSelectEntry?: (sel: ProjectActiveSelection) => void;
  onOpenSettings?: () => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [dismissedIds, setDismissedIds] = createSignal<ReadonlySet<string>>(new Set());

  const readinessQuery = createHostQuery<ProjectReadinessSummary>(
    'projects.readiness.get',
    () => (!remote.isRemote() ? { projectId: props.project.id } : undefined),
    false,
  );

  const readinessParts = createMemo(() => {
    const r = readinessQuery.data();
    if (!r?.hasPendingItems || dismissedIds().has(props.project.id)) return [];
    const parts: string[] = [];
    if (r.pendingAutomationsCount > 0) {
      parts.push(
        t(
          r.pendingAutomationsCount === 1
            ? 'desktop.projects.packPreviewAutomationSingular'
            : 'desktop.projects.packPreviewAutomations',
          { count: r.pendingAutomationsCount },
        ),
      );
    }
    if (r.missingRecommendedPlugins.length > 0) {
      parts.push(
        t(
          r.missingRecommendedPlugins.length === 1
            ? 'desktop.projects.packPreviewPluginSingular'
            : 'desktop.projects.packPreviewPlugins',
          { count: r.missingRecommendedPlugins.length },
        ),
      );
    }
    if (r.needsLanGuidance) {
      parts.push(t('desktop.projects.readinessLanHint'));
    }
    return parts;
  });

  const memberCount = () =>
    new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]).size +
    (props.project.groupChatIds?.length ?? 0);
  const protectedCount = () => props.detail?.manifest?.immutableDirs?.length ?? 0;
  const pinnedFiles = () => props.detail?.manifest?.pinnedFiles ?? [];

  return (
    <div class="project-studio-landing">
      <div class="project-studio-hero">
        <div class="project-studio-title-row">
          <ProjectIdentityBadge
            projectId={props.project.id}
            icon={props.project.icon}
            color={props.project.color}
            templateId={props.project.templateId}
            leadBot={props.leadBot}
            showLeadAvatar
            size="lg"
          />
          <div>
            <h1 class="project-studio-title">{props.project.name}</h1>
            <div class="project-studio-meta-line" style={{ 'margin-top': '4px' }}>
              <Show when={props.detail?.folderLabel}>
                <span>{props.detail?.folderLabel}</span>
                <span>·</span>
              </Show>
              <span>
                {t(
                  memberCount() === 1 ? 'desktop.projects.studioMemberSingular' : 'desktop.projects.studioMembersCount',
                  { count: memberCount() },
                )}
              </span>
              <Show when={protectedCount() > 0}>
                <span>·</span>
                <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}>
                  <Icon name="shield" size="xs" />
                  {t('desktop.projects.studioProtectedCount', { count: protectedCount() })}
                </span>
              </Show>
            </div>
          </div>
        </div>

        <Show
          when={
            props.project.syncEnvFlags &&
            (props.project.syncEnvFlags.isGitRepo ||
              props.project.syncEnvFlags.isObsidianVault ||
              props.project.syncEnvFlags.isCloudSynced)
              ? props.project.syncEnvFlags
              : undefined
          }
        >
          {(flags) => (
            <div class="project-studio-meta-line">
              <Show when={flags().isGitRepo}>
                <span class="project-env-pill">
                  <Icon name="fork" size="xs" />
                  {t('desktop.projects.envGitBadge')}
                </span>
              </Show>
              <Show when={flags().isObsidianVault}>
                <span class="project-env-pill">
                  <Icon name="library" size="xs" />
                  {t('desktop.projects.envObsidianBadge')}
                </span>
              </Show>
              <Show when={flags().isCloudSynced}>
                <span class="project-env-pill">
                  <Icon name="cloud" size="xs" />
                  {t('desktop.projects.envCloudBadge')}
                </span>
              </Show>
            </div>
          )}
        </Show>
      </div>

      <Show when={readinessParts().length > 0}>
        <div class="project-studio-readiness-rail">
          <span class="project-studio-readiness-text">{readinessParts().join(' · ')}</span>
          <div class="project-studio-readiness-actions">
            <Show when={props.onOpenSettings}>
              <button type="button" class="project-rollover-link" onClick={() => props.onOpenSettings?.()}>
                <span>{t('desktop.projects.readinessConfigure')}</span>
                <Icon name="next" size="xs" />
              </button>
            </Show>
            <button
              type="button"
              class="project-collar-dismiss"
              aria-label={t('desktop.base.close')}
              onClick={() => setDismissedIds((prev) => new Set([...prev, props.project.id]))}
            >
              <Icon name="close" size="xs" />
            </button>
          </div>
        </div>
      </Show>

      <Show when={props.actions.length > 0}>
        <div>
          <div class="project-studio-section-title">{t('desktop.projects.studioQuickActions')}</div>
          <div class="project-studio-actions-grid">
            <For each={props.actions}>
              {(qa, idx) => (
                <button
                  type="button"
                  class="project-studio-action-card"
                  style={{ '--stagger-i': String(idx()) }}
                  onClick={() => props.onTriggerAction(qa)}
                >
                  <span class="project-studio-action-icon">
                    <Icon name={iconForQuickAction(qa)} size="sm" />
                  </span>
                  <span class="project-studio-action-label">
                    {resolveScenarioPackLabel(language(), qa.labelKey, qa.label)}
                  </span>
                  <span class="project-studio-action-arrow" aria-hidden="true">
                    <Icon name="next" size="xs" />
                  </span>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show
        when={
          !props.project.secondaryLock &&
          !props.project.privacyIsolated &&
          !props.detail?.manifest?.secondaryLock &&
          !props.detail?.manifest?.privacyIsolated
        }
      >
        <ProjectReading projectId={props.project.id} onOpen={props.onSelectEntry} hideWhenDisabled />
      </Show>
      <Show when={pinnedFiles().length > 0 && props.onSelectEntry}>
        <div>
          <div class="project-studio-section-title">{t('desktop.projects.studioRecentPinned')}</div>
          <div class="project-studio-pinned-rail">
            <For each={pinnedFiles()}>
              {(relPath) => (
                <button
                  type="button"
                  class="project-ghost-btn"
                  onClick={() => props.onSelectEntry?.({ kind: 'file', relPath })}
                >
                  <Icon name={relPath.endsWith('.pdf') ? 'filePdf' : 'pin'} size="xs" />
                  <span>{relPath.split('/').pop() ?? relPath}</span>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
    </div>
  );
}
