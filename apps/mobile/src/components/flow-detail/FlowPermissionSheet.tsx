import { Alert } from 'react-native';
import type { MobileModelCatalog } from '../../features/bots/botChatStore';
import { buildFlowPrivilegeSaveInput } from '../../features/flows/flowPrivilegeHelpers';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { ModelPickerModal } from '../BotModals';
import { EntityPermissionSheet, normalizeMobileExecutorPolicy } from '../PermissionPolicyPicker';
import { FlowCapabilitiesSheet } from './FlowCapabilitiesSheet';
import { FlowNotificationsGuardSheet } from './FlowNotificationsGuardSheet';

export type FlowPrivilegeSheetMode = 'none' | 'permission' | 'capabilities' | 'notifyGuard' | 'model';

/**
 * Flow-scoped unified settings sheet host covering permissions, Apps & Skills
 * (Controlled Shell + MCP/Skills opt-outs), Notifications & Pre-Run Guard,
 * and Flow default model selection.
 */
export function FlowPermissionSheet(props: {
  visible?: boolean;
  mode?: FlowPrivilegeSheetMode;
  language: MobileLanguage;
  flow: MobileFlowSummary | null | undefined;
  canElevate: boolean;
  canEdit: boolean;
  modelCatalog?: MobileModelCatalog | null;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onUpdated: (flow: MobileFlowSummary) => void;
  onClose: () => void;
}) {
  const { flow } = props;
  if (!flow) return null;
  const showPermission = props.mode ? props.mode === 'permission' : props.visible === true;
  const showCapabilities = props.mode === 'capabilities';
  const showNotifyGuard = props.mode === 'notifyGuard';
  const showModel = props.mode === 'model';

  async function saveModelSelection(selection: Record<string, unknown> | null, options?: { keepOpen?: boolean }) {
    if (!flow || !props.canEdit) return;
    try {
      const updated = await props.saveFlow(buildFlowPrivilegeSaveInput(flow, { selection }));
      if (updated) props.onUpdated(updated);
      if (!options?.keepOpen) props.onClose();
    } catch (err) {
      Alert.alert(tMobile(props.language, 'mobile.flows.defaultModel'), formatRemoteErrorMessage(err, props.language));
    }
  }

  return (
    <>
      <EntityPermissionSheet
        visible={showPermission}
        language={props.language}
        entityKind="flow"
        policy={normalizeMobileExecutorPolicy('flow', flow.permissionPolicy)}
        allowWorkspaceWrite={flow.allowWorkspaceWrite === true}
        canElevate={props.canElevate}
        canEdit={props.canEdit}
        onSave={async (patch) => {
          const updated = await props.saveFlow(
            buildFlowPrivilegeSaveInput(flow, {
              permissionPolicy: patch.permissionPolicy,
              allowWorkspaceWrite: patch.allowWorkspaceWrite === true,
              confirmedHighRisk: patch.confirmedHighRisk,
            }),
          );
          if (updated) props.onUpdated(updated);
        }}
        onClose={props.onClose}
      />
      <FlowCapabilitiesSheet
        visible={showCapabilities}
        language={props.language}
        flow={flow}
        canElevate={props.canElevate}
        canEdit={props.canEdit}
        saveFlow={props.saveFlow}
        onUpdated={props.onUpdated}
        onClose={props.onClose}
      />
      <FlowNotificationsGuardSheet
        visible={showNotifyGuard}
        language={props.language}
        flow={flow}
        canEdit={props.canEdit}
        saveFlow={props.saveFlow}
        onUpdated={props.onUpdated}
        onClose={props.onClose}
      />
      <ModelPickerModal
        visible={showModel}
        language={props.language}
        catalog={props.modelCatalog ?? null}
        botSelection={flow.selection}
        excludeOptInEfforts
        allowClear
        clearLabel={tMobile(props.language, 'mobile.flows.followWorkspaceDefault')}
        onClear={() => void saveModelSelection(null)}
        onSelect={(selection, options) => void saveModelSelection(selection, options)}
        onClose={props.onClose}
      />
    </>
  );
}
