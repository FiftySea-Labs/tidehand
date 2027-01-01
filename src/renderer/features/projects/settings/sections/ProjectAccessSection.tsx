import { createSignal, For, Show } from 'solid-js';
import { HostFailure, invoke, refreshHostViews } from '../../../../app/host';
import { go } from '../../../../app/navigation';
import { usePreferences } from '../../../../i18n/preferences';
import { Action, Modal } from '../../../../ui/components';
import { Icon } from '../../../../ui/icons';
import { SwitchField } from '../../../../ui/live';
import { toast } from '../../../../ui/toast';
import type { ProjectDetailResponse, ProjectRecord } from '../../live-types';
import { ProjectSecondaryLockSetting } from '../../ProjectSecondaryLockGate';
import { ProjectSharingSection } from '../../ProjectSharingSection';
import type { ProjectSettingsAccess } from '../project-settings-access';

export function ProjectAccessSection(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  access: ProjectSettingsAccess;
  onJumpToWorkflow?: () => void;
  onCloseSettings: () => void;
}) {
  const { t } = usePreferences();
  const [savingPrivacy, setSavingPrivacy] = createSignal(false);
  const [savingCloudEmb, setSavingCloudEmb] = createSignal(false);
  const [privacyRevokeModalOpen, setPrivacyRevokeModalOpen] = createSignal(false);
  const [fenceDetailsOpen, setFenceDetailsOpen] = createSignal(false);

  const privacyIsolated = () => props.project.privacyIsolated === true;
  const allowCloudEmb = () => props.project.allowCloudEmbeddingsOnIsolated === true;

  async function togglePrivacyIsolated(nextValue: boolean, revokeExistingShares = false) {
    if (!props.access.canEditOwnerSecurity || savingPrivacy()) return;
    setSavingPrivacy(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        privacyIsolated: nextValue,
        ...(revokeExistingShares ? { revokeExistingShares: true } : {}),
      });
      setPrivacyRevokeModalOpen(false);
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      if (err instanceof HostFailure && err.code === 'PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES') {
        setPrivacyRevokeModalOpen(true);
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingPrivacy(false);
    }
  }

  async function toggleCloudEmbeddings(nextValue: boolean) {
    if (!props.access.canEditOwnerSecurity || savingCloudEmb()) return;
    setSavingCloudEmb(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        allowCloudEmbeddingsOnIsolated: nextValue,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCloudEmb(false);
    }
  }

  function grantModeLabel() {
    const mode = props.access.grantMode;
    if (mode === 'manage') return t('desktop.settingsRemote.projectManage');
    if (mode === 'collaborate') return t('desktop.projects.sharingAccessCollaborate');
    if (mode === 'view_only') return t('desktop.projects.sharingAccessViewOnly');
    return t('common.state.readOnly');
  }

  return (
    <Show
      when={props.access.role !== 'member_readonly'}
      fallback={
        <section class="ps-group">
          <div class="ps-group-head">
            <h3 class="ps-group-title">{t('desktop.projects.settingsMyAccessTitle')}</h3>
          </div>
          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsAccessRole')}</span>
            </div>
            <span class="ps-row-value">{grantModeLabel()}</span>
          </div>
          <Show when={props.detail?.conversationMode}>
            {(cm) => (
              <div class="ps-row">
                <div class="ps-row-copy">
                  <span class="ps-row-label">{t('desktop.projects.sharingConversationsLabel')}</span>
                </div>
                <span class="ps-row-value">
                  {cm() === 'shared'
                    ? t('desktop.projects.sharingConvShared')
                    : t('desktop.projects.sharingConvIsolated')}
                </span>
              </div>
            )}
          </Show>
          <div class="ps-l1-note">{t('desktop.projects.settingsReadOnlyMemberNote')}</div>
        </section>
      }
    >
      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsPrivacySection')}</h3>
          <Show when={!props.access.canEditOwnerSecurity}>
            <span class="ps-member-tag">{t('desktop.projects.settingsOwnerOnlyTag')}</span>
          </Show>
        </div>

        <div class="ps-row is-stacked">
          <SwitchField
            label={t('desktop.projects.privacyIsolatedLabel')}
            description={t('desktop.projects.privacyIsolatedDesc')}
            checked={privacyIsolated()}
            disabled={!props.access.canEditOwnerSecurity || savingPrivacy()}
            onChange={(checked) => void togglePrivacyIsolated(checked)}
          />

          <button type="button" class="ps-inline-link" onClick={() => setFenceDetailsOpen((v) => !v)}>
            <span>{t('desktop.projects.settingsPrivacyFenceToggle')}</span>
            <Icon name={fenceDetailsOpen() ? 'up' : 'down'} size="xs" />
          </button>

          <Show when={fenceDetailsOpen()}>
            <div class="ps-l1-rail">
              <ul class="ps-fence-list">
                <li>{t('desktop.projects.settingsPrivacyFencePoint1')}</li>
                <li>{t('desktop.projects.settingsPrivacyFencePoint2')}</li>
                <li>{t('desktop.projects.settingsPrivacyFencePoint3')}</li>
                <li>{t('desktop.projects.settingsPrivacyFencePoint4')}</li>
              </ul>
            </div>
          </Show>

          <Show when={privacyIsolated()}>
            <div class="ps-l1-rail">
              <SwitchField
                label={t('desktop.projects.allowCloudEmbeddingsLabel')}
                description={t('desktop.projects.allowCloudEmbeddingsDesc')}
                checked={allowCloudEmb()}
                disabled={!props.access.canEditOwnerSecurity || savingCloudEmb()}
                onChange={(checked) => void toggleCloudEmbeddings(checked)}
              />
            </div>
          </Show>
        </div>

        <div class="ps-row is-stacked">
          <Show
            when={props.access.canEditOwnerSecurity}
            fallback={
              <div class="ps-row">
                <div class="ps-row-copy">
                  <span class="ps-row-label">{t('desktop.projects.secondaryLockLabel')}</span>
                  <span class="ps-row-desc">{t('desktop.projects.secondaryLockDesc')}</span>
                </div>
                <span class="ps-row-value">
                  {props.project.secondaryLock ? t('common.state.enabled') : t('common.state.disabled')}
                </span>
              </div>
            }
          >
            <ProjectSecondaryLockSetting
              projectId={props.project.id}
              projectVersion={props.project.version}
              enabled={Boolean(props.project.secondaryLock)}
            />
          </Show>
        </div>

        <div class="ps-row is-stacked">
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '12px' }}>
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsImmutableDirs')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsImmutableDirsHint')}</span>
            </div>
            <Show when={props.onJumpToWorkflow}>
              <button type="button" class="ps-inline-link" onClick={() => props.onJumpToWorkflow?.()}>
                <span>{t('desktop.projects.settingsManageInWorkflow')}</span>
                <Icon name="next" size="xs" />
              </button>
            </Show>
          </div>
          <Show
            when={(props.detail?.manifest?.immutableDirs?.length ?? 0) > 0}
            fallback={<div class="ps-l1-note">{t('desktop.projects.settingsImmutableNone')}</div>}
          >
            <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '6px', 'margin-top': '4px' }}>
              <For each={props.detail?.manifest?.immutableDirs ?? []}>
                {(dir) => (
                  <span
                    class="project-tree-tag"
                    style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}
                  >
                    <Icon name="shield" size="xs" />
                    <span>{dir}</span>
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      </section>

      <Show when={props.access.canManageSharing}>
        <section class="ps-group">
          <Show when={privacyIsolated()}>
            <div class="ps-l1-note" style={{ 'margin-bottom': '8px' }}>
              {t('desktop.projects.settingsPrivacySharingWarning')}
            </div>
          </Show>
          <ProjectSharingSection project={props.project} />
          <div style={{ 'margin-top': '10px' }}>
            <button
              type="button"
              class="ps-inline-link"
              onClick={() => {
                props.onCloseSettings();
                go('settings/remote');
              }}
            >
              <span>{t('desktop.projects.settingsManageRemoteMembers')}</span>
              <Icon name="next" size="xs" />
            </button>
          </div>
        </section>
      </Show>

      <Show when={privacyRevokeModalOpen()}>
        <Modal
          title={t('desktop.projects.privacyIsolatedRevokeSharesTitle')}
          onClose={() => setPrivacyRevokeModalOpen(false)}
        >
          <p class="ps-confirm-desc">{t('desktop.projects.privacyIsolatedRevokeSharesDesc')}</p>
          <div class="project-modal-actions">
            <Action onClick={() => setPrivacyRevokeModalOpen(false)}>{t('common.action.cancel')}</Action>
            <button
              type="button"
              class="project-neutral-cta"
              disabled={savingPrivacy()}
              onClick={() => void togglePrivacyIsolated(true, true)}
            >
              {t('desktop.projects.privacyIsolatedRevokeSharesAction')}
            </button>
          </div>
        </Modal>
      </Show>
    </Show>
  );
}
