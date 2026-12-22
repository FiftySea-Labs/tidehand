import { createEffect, createSignal, Show } from 'solid-js';
import type { DelegatedEntityManagementGrants, ShellAccessMode } from '@tidehand/remote-protocol';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { SwitchField } from '../../../ui/live';
import { SelectMenu } from '../../../ui/SelectMenu';
import type { PrincipalAclPolicyView } from '../PrincipalAclDrawer';
import { countActiveHighRiskGrants, type PendingHighRiskConfirmation } from './acl-drawer-helpers';

/**
 * Collapsible "Advanced & High-Risk Permissions" section inside `PrincipalAclDrawer`.
 * All options default to OFF and require Tier 1 or Tier 2 modal confirmation when enabled.
 */
export function AdvancedHighRiskSection(props: {
  principalKey: string;
  capabilities: PrincipalAclPolicyView['capabilities'];
  onPatchCapabilities: (patch: Partial<PrincipalAclPolicyView['capabilities']>) => void;
  onRequestConfirm: (req: PendingHighRiskConfirmation) => void;
}) {
  const { t } = usePreferences();
  const activeCount = () => countActiveHighRiskGrants(props.capabilities);
  const [expanded, setExpanded] = createSignal(activeCount() > 0);
  createEffect(
    () => props.principalKey,
    () => {
      setExpanded(countActiveHighRiskGrants(props.capabilities) > 0);
    },
  );

  const shellMode = (): ShellAccessMode => props.capabilities.shellAccess ?? 'none';
  const entityMgmt = (): DelegatedEntityManagementGrants => props.capabilities.entityManagement ?? {};

  function handleShellChange(next: ShellAccessMode) {
    if (next === shellMode()) return;
    if (next === 'none') {
      props.onPatchCapabilities({ shellAccess: 'none' });
      return;
    }
    if (next === 'sandboxed') {
      if (shellMode() === 'unsandboxed') {
        // Downgrading from unsandboxed -> sandboxed needs no confirmation.
        props.onPatchCapabilities({ shellAccess: 'sandboxed' });
        return;
      }
      props.onRequestConfirm({
        tier: 1,
        titleKey: 'desktop.settingsRemote.highRiskModalTier1Title',
        bodyKey: 'desktop.settingsRemote.highRiskShellSandboxedBody',
        onConfirm: () => props.onPatchCapabilities({ shellAccess: 'sandboxed' }),
      });
      return;
    }
    props.onRequestConfirm({
      tier: 2,
      titleKey: 'desktop.settingsRemote.highRiskModalTier2Title',
      bodyKey: 'desktop.settingsRemote.highRiskShellUnsandboxedBody',
      onConfirm: () => props.onPatchCapabilities({ shellAccess: 'unsandboxed' }),
    });
  }

  function handleBooleanHighRisk(params: {
    checked: boolean;
    tier: 1 | 2;
    bodyKey: string;
    patch: Partial<PrincipalAclPolicyView['capabilities']>;
    offPatch: Partial<PrincipalAclPolicyView['capabilities']>;
  }) {
    if (!params.checked) {
      props.onPatchCapabilities(params.offPatch);
      return;
    }
    props.onRequestConfirm({
      tier: params.tier,
      titleKey:
        params.tier === 2
          ? 'desktop.settingsRemote.highRiskModalTier2Title'
          : 'desktop.settingsRemote.highRiskModalTier1Title',
      bodyKey: params.bodyKey,
      onConfirm: () => props.onPatchCapabilities(params.patch),
    });
  }

  function handleEntityMgmtToggle(key: keyof DelegatedEntityManagementGrants, scopeLabel: string, checked: boolean) {
    const apply = (val: boolean) => {
      const next: DelegatedEntityManagementGrants = { ...entityMgmt(), [key]: val || undefined };
      const cleaned: DelegatedEntityManagementGrants = {};
      if (next.flows) cleaned.flows = true;
      if (next.schedules) cleaned.schedules = true;
      if (next.projects) cleaned.projects = true;
      if (next.groups) cleaned.groups = true;
      props.onPatchCapabilities({ entityManagement: Object.keys(cleaned).length > 0 ? cleaned : undefined });
    };
    if (!checked) {
      apply(false);
      return;
    }
    props.onRequestConfirm({
      tier: 1,
      titleKey: 'desktop.settingsRemote.highRiskModalTier1Title',
      bodyKey: 'desktop.settingsRemote.highRiskEntityMgmtBody',
      bodyParams: { scope: scopeLabel },
      onConfirm: () => apply(true),
    });
  }

  return (
    <div class="remote-acl-section remote-acl-advanced-section" data-testid="acl-advanced-highrisk-section">
      <button
        type="button"
        class="remote-acl-advanced-toggle"
        aria-expanded={expanded() ? 'true' : 'false'}
        onClick={() => setExpanded((v) => !v)}
        data-testid="acl-advanced-highrisk-toggle"
      >
        <span class="remote-acl-advanced-title">
          <Icon name="shield" size="sm" />
          <span>{t('desktop.settingsRemote.advancedHighRiskTitle')}</span>
          <Show when={activeCount() > 0}>
            <span class="remote-acl-advanced-badge">
              {t('desktop.settingsRemote.advancedHighRiskActiveCount', { count: activeCount() })}
            </span>
          </Show>
        </span>
        <Icon name={expanded() ? 'up' : 'down'} size="sm" />
      </button>

      <div class={['remote-acl-collapse', { 'is-open': expanded() }]}>
        <div class="remote-acl-collapse-inner">
          <div class="setting-row">
            <div class="setting-label">
              <span>{t('desktop.settingsRemote.shellAccessLabel')}</span>
            </div>
            <SelectMenu
              variant="compact"
              align="end"
              class="setting-select remote-acl-mode-select"
              ariaLabel={t('desktop.settingsRemote.shellAccessLabel')}
              value={shellMode()}
              options={[
                { value: 'none', label: t('desktop.settingsRemote.shellAccessNone') },
                { value: 'sandboxed', label: t('desktop.settingsRemote.shellAccessSandboxed') },
                { value: 'unsandboxed', label: t('desktop.settingsRemote.shellAccessUnsandboxed') },
              ]}
              onChange={(next) => handleShellChange(next as ShellAccessMode)}
            />
          </div>

          <div class="setting-row">
            <SwitchField
              label={t('desktop.settingsRemote.allowTrustedMode')}
              description={t('desktop.settingsRemote.allowTrustedModeDesc')}
              checked={props.capabilities.allowTrustedMode === true}
              onChange={(checked) =>
                handleBooleanHighRisk({
                  checked,
                  tier: 2,
                  bodyKey: 'desktop.settingsRemote.highRiskTrustedBody',
                  patch: { allowTrustedMode: true },
                  offPatch: { allowTrustedMode: false },
                })
              }
            />
          </div>

          <div class="setting-row">
            <SwitchField
              label={t('desktop.settingsRemote.allowHostGlobalMcpBrowser')}
              description={t('desktop.settingsRemote.keepOffForFamilySharing')}
              checked={props.capabilities.allowHostMcpAndCua}
              onChange={(checked) =>
                handleBooleanHighRisk({
                  checked,
                  tier: 1,
                  bodyKey: 'desktop.settingsRemote.highRiskMcpBody',
                  patch: { allowHostMcpAndCua: true },
                  offPatch: { allowHostMcpAndCua: false },
                })
              }
            />
          </div>

          <div class="setting-row">
            <SwitchField
              label={t('desktop.settingsRemote.allowOverlayDirect')}
              description={t('desktop.settingsRemote.allowOverlayDirectDesc')}
              checked={props.capabilities.allowOverlayDirect === true}
              onChange={(checked) =>
                handleBooleanHighRisk({
                  checked,
                  tier: 1,
                  bodyKey: 'desktop.settingsRemote.highRiskOverlayBody',
                  patch: { allowOverlayDirect: true },
                  offPatch: { allowOverlayDirect: false },
                })
              }
            />
          </div>

          <div class="setting-row">
            <SwitchField
              label={t('desktop.settingsRemote.allowHostUpdates')}
              description={t('desktop.settingsRemote.allowHostUpdatesDesc')}
              checked={props.capabilities.allowHostUpdates === true}
              onChange={(checked) =>
                handleBooleanHighRisk({
                  checked,
                  tier: 1,
                  bodyKey: 'desktop.settingsRemote.highRiskHostUpdatesBody',
                  patch: { allowHostUpdates: true },
                  offPatch: { allowHostUpdates: false },
                })
              }
            />
          </div>

          <div class="remote-acl-entity-mgmt-group">
            <span class="remote-acl-entity-mgmt-label">{t('desktop.settingsRemote.delegatedManagementLabel')}</span>
            <div class="outbound-mcp-check-grid">
              <label class="outbound-mcp-check">
                <input
                  type="checkbox"
                  checked={entityMgmt().flows === true}
                  onChange={(e) => {
                    const next = e.currentTarget.checked;
                    if (next) e.currentTarget.checked = false;
                    handleEntityMgmtToggle('flows', t('desktop.settingsRemote.manageFlows'), next);
                  }}
                />
                <span>{t('desktop.settingsRemote.manageFlows')}</span>
              </label>
              <label class="outbound-mcp-check">
                <input
                  type="checkbox"
                  checked={entityMgmt().schedules === true}
                  onChange={(e) => {
                    const next = e.currentTarget.checked;
                    if (next) e.currentTarget.checked = false;
                    handleEntityMgmtToggle('schedules', t('desktop.settingsRemote.manageSchedules'), next);
                  }}
                />
                <span>{t('desktop.settingsRemote.manageSchedules')}</span>
              </label>
              <label class="outbound-mcp-check">
                <input
                  type="checkbox"
                  checked={entityMgmt().projects === true}
                  onChange={(e) => {
                    const next = e.currentTarget.checked;
                    if (next) e.currentTarget.checked = false;
                    handleEntityMgmtToggle('projects', t('desktop.settingsRemote.manageProjects'), next);
                  }}
                />
                <span>{t('desktop.settingsRemote.manageProjects')}</span>
              </label>
              <label class="outbound-mcp-check">
                <input
                  type="checkbox"
                  checked={entityMgmt().groups === true}
                  onChange={(e) => {
                    const next = e.currentTarget.checked;
                    if (next) e.currentTarget.checked = false;
                    handleEntityMgmtToggle('groups', t('desktop.settingsRemote.manageGroups'), next);
                  }}
                />
                <span>{t('desktop.settingsRemote.manageGroups')}</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
