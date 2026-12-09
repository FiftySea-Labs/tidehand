import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { buildFlowPrivilegeSaveInput } from '../../features/flows/flowPrivilegeHelpers';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import {
  canEnableWorkspaceSkillTrustOnHost,
  canInspectCapabilitiesOnHost,
  canTrustWorkspaceSkillsOnHost,
  formatRemoteErrorMessage,
} from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { CapabilitiesOverviewContent } from '../CapabilitiesOverviewModal';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { confirmMobileCapabilityEnable } from '../PermissionPolicyPicker';
import { Reicon } from '../Reicon';

/**
 * Flow-scoped capabilities sheet exposing Controlled Shell plus per-Flow MCP & Skills
 * opt-out management and workspace skill trust via `CapabilitiesOverviewContent`.
 */
export function FlowCapabilitiesSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null | undefined;
  canElevate: boolean;
  canEdit: boolean;
  initialTab?: 'mcp' | 'skills';
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onUpdated: (flow: MobileFlowSummary) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const actions = useRemoteActions();
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const { flow } = props;
  if (!flow) return null;

  const shellActive = flow.allowShell !== false;
  const canToggleShell = props.canEdit && (shellActive || props.canElevate) && !busy;
  const canManageCaps = props.canEdit && canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities);
  const canTrustWorkspace = canTrustWorkspaceSkillsOnHost(effectiveAcl, hostCapabilities);
  const canEnableWorkspaceTrust = canEnableWorkspaceSkillTrustOnHost(effectiveAcl, hostCapabilities);

  async function handleToggleShell(next: boolean) {
    if (!flow || busy || !props.canEdit) return;
    setErrorText(null);
    if (next && flow.allowShell === false) {
      if (!props.canElevate) {
        setErrorText(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
        return;
      }
      const ok = await confirmMobileCapabilityEnable('shell', props.language);
      if (!ok) return;
    }
    setBusy(true);
    try {
      const updated = await props.saveFlow(
        buildFlowPrivilegeSaveInput(flow, {
          allowShell: next,
          confirmedHighRisk: next && flow.allowShell === false,
        }),
      );
      if (updated) props.onUpdated(updated);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.86}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.appsAndSkills')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {errorText ? (
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{errorText}</Text>
        ) : null}

        <CapabilitiesOverviewContent
          active={props.visible}
          language={props.language}
          executor={{ kind: 'flow', id: flow.id }}
          initialTab={props.initialTab}
          canManage={canManageCaps}
          canTrustWorkspace={canTrustWorkspace}
          canEnableWorkspaceTrust={canEnableWorkspaceTrust}
          allowShell={shellActive}
          canToggleShell={canToggleShell}
          onToggleShell={handleToggleShell}
          hostKey={activeHost?.hostId}
          isOnline={connectionState.kind === 'online'}
          onListMcpServers={actions.listMcpServers}
          onListMcpOptOuts={actions.listMcpOptOuts}
          onSetMcpEnabled={actions.setMcpServerEnabled}
          onBindMcpToBot={actions.bindMcpServerToBot}
          onUnbindMcpFromBot={actions.unbindMcpServerFromBot}
          onListSkills={actions.listSkills}
          onListSystemSkills={actions.listSystemSkills}
          onListExecutorSkills={actions.listSkillsForExecutor}
          onInspectSkill={actions.inspectSkill}
          onSetSkillEnabled={actions.setSkillEnabled}
          onBindSkillToBot={actions.bindSkillToBot}
          onUnbindSkillFromBot={actions.unbindSkillFromBot}
          onTrustWorkspaceSkills={actions.trustWorkspaceSkills}
        />
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: {
    padding: 16,
    gap: 12,
    paddingBottom: 32,
  },
});
