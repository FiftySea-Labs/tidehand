import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../../../i18n';
import type { MobileBotSummary } from '../../../bots/botChatStore';
import type { MobileFlowSummary } from '../../../flows/flowStore';
import type { MobileGroupChat } from '../../../groups/groupChatStore';
import { SettingsInfoRow, SettingsSection, SettingsSwitchRow } from '../../../settings/components/SettingsPrimitives';
import type { MobileProjectSummary } from '../../projectClient';
import type { MobileProjectSettingsAccess } from '../mobile-project-settings-access';

export function MobileProjectMembersSection(props: {
  language: MobileLanguage;
  project: MobileProjectSummary;
  allBots: readonly MobileBotSummary[];
  allGroups: readonly MobileGroupChat[];
  allFlows: readonly MobileFlowSummary[];
  access: MobileProjectSettingsAccess;
  onLinkEntity: (kind: 'bot' | 'group' | 'flow', entityId: string) => Promise<void>;
  onUnlinkEntity: (kind: 'bot' | 'group' | 'flow', entityId: string) => Promise<void>;
}) {
  const { language, project, access } = props;
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const boundBotIds = new Set([project.leadBotId, ...(project.memberBotIds ?? [])]);
  const boundGroupIds = new Set(project.groupChatIds ?? []);
  const boundFlowIds = new Set(project.flowIds ?? []);

  const bots = props.allBots
    .filter((b) => !b.archived && (access.canEditMembers || boundBotIds.has(b.id)))
    .sort((a, b) => {
      if (a.id === project.leadBotId) return -1;
      if (b.id === project.leadBotId) return 1;
      return (boundBotIds.has(a.id) ? 0 : 1) - (boundBotIds.has(b.id) ? 0 : 1);
    });
  const groups = props.allGroups.filter((g) => !g.archived && (access.canEditMembers || boundGroupIds.has(g.id)));
  const flows = props.allFlows.filter((f) => !f.archived && (access.canEditMembers || boundFlowIds.has(f.id)));

  const toggle = async (kind: 'bot' | 'group' | 'flow', id: string, linked: boolean) => {
    if (!access.canEditMembers || busyKey) return;
    setBusyKey(`${kind}:${id}`);
    try {
      if (linked) await props.onUnlinkEntity(kind, id);
      else await props.onLinkEntity(kind, id);
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabMembers'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <View style={styles.root}>
      <SettingsSection title="BOTs">
        {bots.map((bot) => {
          const isLead = bot.id === project.leadBotId;
          const linked = boundBotIds.has(bot.id);
          if (!access.canEditMembers) {
            return (
              <SettingsInfoRow
                key={bot.id}
                label={bot.name}
                value={isLead ? tMobile(language, 'mobile.projects.leadBadge') : ''}
              />
            );
          }
          return (
            <SettingsSwitchRow
              key={bot.id}
              title={bot.name}
              subtitle={isLead ? tMobile(language, 'mobile.projects.leadBadge') : undefined}
              value={linked}
              disabled={isLead || busyKey === `bot:${bot.id}`}
              onValueChange={() => void toggle('bot', bot.id, linked)}
            />
          );
        })}
      </SettingsSection>

      {groups.length > 0 ? (
        <SettingsSection title={tMobile(language, 'mobile.workspace.groups')}>
          {groups.map((g) => {
            const linked = boundGroupIds.has(g.id);
            if (!access.canEditMembers) {
              return <SettingsInfoRow key={g.id} label={g.name} value="" />;
            }
            return (
              <SettingsSwitchRow
                key={g.id}
                title={g.name}
                value={linked}
                disabled={busyKey === `group:${g.id}`}
                onValueChange={() => void toggle('group', g.id, linked)}
              />
            );
          })}
        </SettingsSection>
      ) : null}

      {flows.length > 0 ? (
        <SettingsSection title={tMobile(language, 'mobile.projects.tabFlows')}>
          {flows.map((f) => {
            const linked = boundFlowIds.has(f.id);
            if (!access.canEditMembers) {
              return <SettingsInfoRow key={f.id} label={f.name} value="" />;
            }
            return (
              <SettingsSwitchRow
                key={f.id}
                title={f.name}
                value={linked}
                disabled={busyKey === `flow:${f.id}`}
                onValueChange={() => void toggle('flow', f.id, linked)}
              />
            );
          })}
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 18 },
});
