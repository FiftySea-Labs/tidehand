import { useRef } from 'react';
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
  const latestFlowRef = useRef<MobileFlowSummary | null | undefined>(flow);
  if (
    flow &&
    (!latestFlowRef.current ||
      latestFlowRef.current.id !== flow.id ||
      (flow.version ?? 0) >= (latestFlowRef.current.version ?? 0))
  ) {
    latestFlowRef.current = flow;
  } else if (!flow) {
    latestFlowRef.current = flow;
  }
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveSeqRef = useRef(0);

  if (!flow) return null;
  const showPermission = props.mode ? props.mode === 'permission' : props.visible === true;
  const showCapabilities = props.mode === 'capabilities';
  const showNotifyGuard = props.mode === 'notifyGuard';
  const showModel = props.mode === 'model';

  async function saveModelSelection(
    selection: Record<string, unknown> | null,
    options?: { keepOpen?: boolean },
  ): Promise<boolean> {
    if (!latestFlowRef.current || !props.canEdit) return false;
    const seq = ++saveSeqRef.current;
    const prevQueue = saveQueueRef.current;
    let releaseQueue!: () => void;
    saveQueueRef.current = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await prevQueue;
    try {
      const currentFlow = latestFlowRef.current;
      if (!currentFlow || !props.canEdit) return false;
      const updated = await props.saveFlow(buildFlowPrivilegeSaveInput(currentFlow, { selection }));
      if (!updated) return false;
      latestFlowRef.current = updated;
      // Only propagate to parent state on the latest queued write so intermediate
      // completions during rapid effort/Fast taps never snap the picker back.
      if (seq === saveSeqRef.current) {
        props.onUpdated(updated);
      }
      if (!options?.keepOpen && seq === saveSeqRef.current) props.onClose();
      return true;
    } catch (err) {
      if (seq === saveSeqRef.current && latestFlowRef.current) {
        props.onUpdated(latestFlowRef.current);
      }
      Alert.alert(tMobile(props.language, 'mobile.flows.defaultModel'), formatRemoteErrorMessage(err, props.language));
      return false;
    } finally {
      releaseQueue();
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
        title={tMobile(props.language, 'mobile.flows.defaultModel')}
        language={props.language}
        catalog={props.modelCatalog ?? null}
        botSelection={flow.selection}
        hasOverride={Boolean(flow.selection)}
        overrideTagLabel={tMobile(props.language, 'mobile.bots.modelPickerStatusCustom')}
        excludeOptInEfforts
        allowClear={Boolean(flow.selection)}
        clearLabel={tMobile(props.language, 'mobile.flows.followWorkspaceDefault')}
        onClear={() => void saveModelSelection(null)}
        onSelect={(selection, options) => saveModelSelection(selection, options)}
        onClose={props.onClose}
      />
    </>
  );
}
