import { createMemo, Show } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { go as navigateTo } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { DiscoveredSkill, McpImportPreviewItem } from './capability-types';

/**
 * Calm, non-blocking inline notice displayed inside external Harness setup flows
 * (Claude Code, Codex, OpenCode, Antigravity, DeepSeek Harness, ACP agents).
 * Explains TideHand's isolation boundary and links directly to one-click Skill / MCP import
 * when unimported local extensions are detected on the machine.
 */
export function ExternalHarnessImportBanner(props: { onNavigate?: () => void }) {
  const { t } = usePreferences();
  const discoveredSkills = createHostQuery<DiscoveredSkill[]>('skills.discover', () => ({}), true);
  const discoveredMcps = createHostQuery<{ sourcesScanned: string[]; entries: McpImportPreviewItem[] }>(
    'tools.discoverLocalConfigs',
    () => ({}),
    true,
  );

  const pendingSkillCount = createMemo(
    () => (discoveredSkills.data() ?? []).filter((item) => !item.alreadyAdded).length,
  );
  const pendingMcpCount = createMemo(
    () => (discoveredMcps.data()?.entries ?? []).filter((item) => item.valid && !item.duplicateOf).length,
  );

  function go(route: string) {
    props.onNavigate?.();
    navigateTo(route);
  }

  return (
    <div class="harness-isolation-notice" data-testid="external-harness-import-banner">
      <Icon name="shield" size="sm" />
      <div class="harness-isolation-copy">
        <span>{t('desktop.settingsModels.harnessIsolationNotice')}</span>
        <Show when={pendingSkillCount() > 0 || pendingMcpCount() > 0}>
          <span class="harness-isolation-links">
            <Show when={pendingSkillCount() > 0}>
              <button type="button" class="text-link" onClick={() => go('settings/skills?open=discover')}>
                {t('desktop.settingsModels.harnessImportSkillsLink', { count: pendingSkillCount() })}
              </button>
            </Show>
            <Show when={pendingSkillCount() > 0 && pendingMcpCount() > 0}>
              <span class="muted">·</span>
            </Show>
            <Show when={pendingMcpCount() > 0}>
              <button type="button" class="text-link" onClick={() => go('settings/mcp?open=import-local')}>
                {t('desktop.settingsModels.harnessImportMcpsLink', { count: pendingMcpCount() })}
              </button>
            </Show>
          </span>
        </Show>
      </div>
    </div>
  );
}
