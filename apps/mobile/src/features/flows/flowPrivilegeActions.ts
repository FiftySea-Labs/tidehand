import { RemoteProtocolError } from '@tidehand/remote-protocol';
import { confirmMobileFlowRollbackElevation, confirmMobileTrustedMode } from '../../components/PermissionPolicyPicker';
import type { MobileLanguage } from '../../i18n';
import type { MobileAttentionItem } from '../attention/attentionStore';
import { matchesAttentionUpgradeTarget } from '../attention/trustUpgradeEligibility';
import { buildFlowPrivilegeSaveInput } from './flowPrivilegeHelpers';
import type { MobileFlowSummary } from './flowStore';

export function resolveFlowDetailUpgradeTrustedHandler(params: {
  item: MobileAttentionItem;
  allowManageFlow: boolean;
  allowElevatePrivilege: boolean;
  flow: MobileFlowSummary | null;
  language: MobileLanguage;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  respondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { confirmedHighRisk?: boolean },
  ) => Promise<void>;
  onUpdatedFlow: (flow: MobileFlowSummary) => void;
}): (() => Promise<void>) | undefined {
  if (
    !params.allowManageFlow ||
    !params.allowElevatePrivilege ||
    !params.flow ||
    (params.flow.permissionPolicy ?? 'workspace_auto') === 'trusted' ||
    !matchesAttentionUpgradeTarget(params.item.details, { kind: 'flow', id: params.flow.id })
  ) {
    return undefined;
  }
  const targetFlow = params.flow;
  return () =>
    runFlowUpgradeTrustedAndAllow({
      flow: targetFlow,
      attentionId: params.item.id,
      language: params.language,
      saveFlow: params.saveFlow,
      respondAttention: params.respondAttention,
      onUpdatedFlow: params.onUpdatedFlow,
    }).then(() => {});
}

export async function runFlowUpgradeTrustedAndAllow(params: {
  flow: MobileFlowSummary;
  attentionId: string;
  language: MobileLanguage;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  respondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { confirmedHighRisk?: boolean },
  ) => Promise<void>;
  onUpdatedFlow: (flow: MobileFlowSummary) => void;
}): Promise<boolean> {
  if (!(await confirmMobileTrustedMode('flow', params.language))) return false;
  const updated = await params.saveFlow(
    buildFlowPrivilegeSaveInput(params.flow, { permissionPolicy: 'trusted', confirmedHighRisk: true }),
  );
  if (updated) params.onUpdatedFlow(updated);
  try {
    await params.respondAttention(params.attentionId, 'allow', { confirmedHighRisk: true });
  } catch (err) {
    if (!(err instanceof RemoteProtocolError && err.code === 'ATTENTION_INACTIVE')) throw err;
  }
  return true;
}

export async function runFlowRollbackWithConfirmation(params: {
  flow: MobileFlowSummary;
  targetVersion: number;
  language: MobileLanguage;
  rollbackFlowVersion: (input: {
    flowId: string;
    targetVersion: number;
    expectedVersion: number;
    confirmedHighRisk?: boolean;
  }) => Promise<MobileFlowSummary>;
}): Promise<MobileFlowSummary | null> {
  try {
    return await params.rollbackFlowVersion({
      flowId: params.flow.id,
      targetVersion: params.targetVersion,
      expectedVersion: params.flow.version,
    });
  } catch (err) {
    if (!(err instanceof RemoteProtocolError && err.code === 'HIGH_RISK_CONFIRMATION_REQUIRED')) throw err;
    if (!(await confirmMobileFlowRollbackElevation(params.targetVersion, params.language))) return null;
    return await params.rollbackFlowVersion({
      flowId: params.flow.id,
      targetVersion: params.targetVersion,
      expectedVersion: params.flow.version,
      confirmedHighRisk: true,
    });
  }
}
