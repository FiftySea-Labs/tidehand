import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { mobileToast } from '../../../../components/toast';
import { tMobile, type MobileLanguage } from '../../../../i18n';
import type { MobileTheme } from '../../../../theme/tokens';
import { SettingsSection, SettingsSwitchRow } from '../../../settings/components/SettingsPrimitives';
import { MobileProjectMemoryPanel } from '../../MobileProjectMemoryPanel';
import type { MobileProjectDetail } from '../../projectClient';
import type {
  MobileProjectMemoryFileSummary,
  MobileProjectMemoryProposal,
  MobileProjectUpdateParams,
} from '../../projectGovernanceClient';
import type { MobileProjectSettingsAccess } from '../mobile-project-settings-access';

export function MobileProjectMemorySection(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  detail: MobileProjectDetail;
  botNamesById: ReadonlyMap<string, string>;
  access: MobileProjectSettingsAccess;
  onDirtyChange?: (dirty: boolean) => void;
  onUpdateProject: (patch: Omit<MobileProjectUpdateParams, 'projectId' | 'expectedVersion'>) => Promise<void>;
  onReadMemory: (fileName?: string) => Promise<{ content: string; sha256: string }>;
  onWriteMemory: (content: string, expectedSha256?: string, fileName?: string) => Promise<void>;
  onListMemoryFiles: () => Promise<{ files: MobileProjectMemoryFileSummary[] }>;
  onDeleteMemoryFile: (fileName: string) => Promise<void>;
  onListProposals: () => Promise<{ proposals: MobileProjectMemoryProposal[] }>;
  onApplyProposal: (proposalId: string, forceOverwrite?: boolean) => Promise<void>;
  onRejectProposal: (proposalId: string) => Promise<void>;
}) {
  const { theme, language, detail, access } = props;
  const [savingRollover, setSavingRollover] = useState(false);
  const autoRollover = detail.manifest?.autoRolloverEnabled !== false;

  const toggleRollover = async (next: boolean) => {
    if (!access.canEditMemory || savingRollover) return;
    setSavingRollover(true);
    try {
      await props.onUpdateProject({ autoRolloverEnabled: next });
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabMemory'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setSavingRollover(false);
    }
  };

  return (
    <View style={styles.root}>
      <MobileProjectMemoryPanel
        theme={theme}
        language={language}
        projectId={detail.project.id}
        botNamesById={props.botNamesById}
        readOnly={!access.canEditMemory}
        onDirtyChange={props.onDirtyChange}
        onReadMemory={props.onReadMemory}
        onWriteMemory={props.onWriteMemory}
        onListMemoryFiles={props.onListMemoryFiles}
        onDeleteMemoryFile={props.onDeleteMemoryFile}
        onListProposals={props.onListProposals}
        onApplyProposal={props.onApplyProposal}
        onRejectProposal={props.onRejectProposal}
      />

      {access.canEditMemory ? (
        <SettingsSection footer={tMobile(language, 'mobile.projects.autoRolloverDesc')}>
          <SettingsSwitchRow
            title={tMobile(language, 'mobile.projects.autoRolloverLabel')}
            value={autoRollover}
            disabled={savingRollover}
            onValueChange={(next) => void toggleRollover(next)}
          />
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 18 },
});
