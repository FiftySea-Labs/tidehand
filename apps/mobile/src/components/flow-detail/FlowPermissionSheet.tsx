import { FlowCapabilitiesSheet } from './FlowCapabilitiesSheet';
import { EntityPermissionSheet, normalizeMobileExecutorPolicy } from '../PermissionPolicyPicker';
import { buildFlowPrivilegeSaveInput } from '../../features/flows/flowPrivilegeHelpers';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import type { MobileLanguage } from '../../i18n';

/**
 * Flow-scoped wrapper around `EntityPermissionSheet` that builds the full
 * `remote.flowSave` payload and updates local Flow state on save.
 */
export function FlowPermissionSheet(props: {
  visible?: boolean;
  mode?: 'none' | 'permission' | 'capabilities';
  language: MobileLanguage;
  flow: MobileFlowSummary | null | undefined;
  canElevate: boolean;
  canEdit: boolean;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onUpdated: (flow: MobileFlowSummary) => void;
  onClose: () => void;
}) {
  const { flow } = props;
  if (!flow) return null;
  const showPermission = props.mode ? props.mode === 'permission' : props.visible === true;
  const showCapabilities = props.mode === 'capabilities';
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
    </>
  );
}
