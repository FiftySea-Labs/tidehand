import type { BotGrantMode, PrincipalRolePreset } from '@tidehand/remote-protocol';
import type { AclBotOption, PrincipalAclPolicyView, PrincipalSavePayload } from '../PrincipalAclDrawer';
import type { PairingRoleDraft, RemoteDesktopState, RemoteDeviceView } from './types';

export function parseCustomDirectEndpoints(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function hasSensitivePairingBotSelected(
  draft: PairingRoleDraft,
  availableBots: readonly AclBotOption[],
): boolean {
  if (draft.role === 'owner' || draft.targetPrincipalId !== '__new__') return false;
  return draft.grantedBotIds.some((id) => {
    const bot = availableBots.find((b) => b.id === id);
    return Boolean(
      bot && (bot.workspacePath || bot.permissionPolicy === 'trusted' || bot.permissionPolicy === 'workspace_auto'),
    );
  });
}

export function buildPairingDecisionPayload(
  requestId: string,
  approve: boolean,
  draft: PairingRoleDraft,
  fallbackDeviceName?: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { requestId, approve };
  if (approve && draft.role !== 'owner') {
    if (draft.targetPrincipalId !== '__new__') {
      payload.principalId = draft.targetPrincipalId;
    } else {
      const mode: BotGrantMode = draft.role === 'viewer' ? 'read_only' : 'chat_isolated';
      const grants: Record<string, BotGrantMode> = {};
      for (const botId of draft.grantedBotIds) grants[botId] = mode;
      payload.newPrincipal = {
        displayName: draft.newMemberName.trim() || fallbackDeviceName || 'Family member',
        preset: draft.role as PrincipalRolePreset,
        bots: { grants },
      };
    }
  }
  return payload;
}

export function applyPreviewDecidePairing(
  prev: RemoteDesktopState,
  requestId: string,
  approve: boolean,
  draft: PairingRoleDraft,
  now = Date.now(),
): RemoteDesktopState {
  const req = prev.pendingPairings.find((p) => p.requestId === requestId);
  const remaining = prev.pendingPairings.filter((p) => p.requestId !== requestId);
  if (!approve || !req) return { ...prev, pendingPairings: remaining };

  let assignedPrincipalId = 'owner';
  let nextPrincipals = prev.principals;
  if (draft.role !== 'owner') {
    if (draft.targetPrincipalId !== '__new__') {
      assignedPrincipalId = draft.targetPrincipalId;
    } else {
      const newId = `member:preview-${now}`;
      assignedPrincipalId = newId;
      const mode: BotGrantMode = draft.role === 'viewer' ? 'read_only' : 'chat_isolated';
      const grants: Record<string, BotGrantMode> = {};
      for (const botId of draft.grantedBotIds) grants[botId] = mode;
      const created: PrincipalAclPolicyView = {
        id: newId,
        version: 1,
        displayName: draft.newMemberName.trim() || req.deviceName,
        preset: draft.role,
        bots: { defaultMode: 'none', grants, canCreateDedicatedBot: false },
        flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
        capabilities: {
          approvalAuthority: draft.role === 'viewer' ? 'none' : 'delegate_to_owner',
          workspaceBrowseAndDiff: false,
          workspaceApplyUndo: false,
          artifactDownload: true,
          attachmentUpload: draft.role !== 'viewer',
          canSelectBotModel: false,
          memoryAccess: draft.role === 'viewer' ? 'none' : 'dedicated_only',
          allowHostMcpAndCua: false,
        },
        notifications: {
          receiveOwnRunResults: true,
          receiveAuthorizedFlowResults: false,
          receiveApprovals: false,
        },
        createdAt: now,
        updatedAt: now,
      };
      nextPrincipals = [...prev.principals, created];
    }
  }

  const added: RemoteDeviceView = {
    id: req.deviceId,
    version: 1,
    name: req.deviceName,
    platform: req.platform === 'ios' || req.platform === 'android' ? req.platform : 'unknown',
    clientKind: 'mobile',
    principalId: assignedPrincipalId,
    publicKey: 'preview-approved',
    authEpoch: 1,
    status: 'active',
    pairedAt: now,
    lastSeenAt: now,
  };
  return { ...prev, pendingPairings: remaining, devices: [added, ...prev.devices], principals: nextPrincipals };
}

export function applyPreviewSaveDeviceAcl(
  prev: RemoteDesktopState,
  device: RemoteDeviceView,
  params: { assignPrincipalId?: string; savePrincipal?: PrincipalSavePayload },
  now = Date.now(),
): RemoteDesktopState {
  let nextPrincipals = prev.principals;
  let nextPrincipalId = params.assignPrincipalId ?? device.principalId;
  if (params.savePrincipal) {
    const savedId = params.savePrincipal.id ?? `member:preview-${now}`;
    nextPrincipalId = savedId;
    const existing = prev.principals.find((p) => p.id === savedId);
    const nextRecord: PrincipalAclPolicyView = {
      id: savedId,
      version: (existing?.version ?? 0) + 1,
      displayName: params.savePrincipal.displayName,
      preset: params.savePrincipal.preset,
      bots: {
        defaultMode: 'none',
        grants: params.savePrincipal.bots.grants,
        canCreateDedicatedBot: params.savePrincipal.bots.canCreateDedicatedBot === true,
        ...(params.savePrincipal.bots.maxDedicatedBots !== undefined
          ? { maxDedicatedBots: params.savePrincipal.bots.maxDedicatedBots }
          : {}),
      },
      ...(params.savePrincipal.groups
        ? { groups: { defaultMode: 'none' as const, grants: params.savePrincipal.groups.grants } }
        : {}),
      flows: {
        defaultMode: 'none',
        grants: params.savePrincipal.flows.grants,
        canToggleSchedules: params.savePrincipal.flows.canToggleSchedules,
        canManagePersonalSchedules: params.savePrincipal.flows.canManagePersonalSchedules === true,
        ...(params.savePrincipal.flows.maxPersonalSchedules !== undefined
          ? { maxPersonalSchedules: params.savePrincipal.flows.maxPersonalSchedules }
          : {}),
      },
      ...(params.savePrincipal.projects
        ? {
            projects: {
              defaultMode: 'none' as const,
              grants: params.savePrincipal.projects.grants,
              ...(params.savePrincipal.projects.scopes ? { scopes: params.savePrincipal.projects.scopes } : {}),
            },
          }
        : {}),
      capabilities: params.savePrincipal.capabilities,
      notifications: params.savePrincipal.notifications,
      ...(params.savePrincipal.quota ? { quota: params.savePrincipal.quota } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    nextPrincipals = existing
      ? prev.principals.map((p) => (p.id === savedId ? nextRecord : p))
      : [...prev.principals, nextRecord];
  }
  return {
    ...prev,
    principals: nextPrincipals,
    devices: prev.devices.map((d) => (d.id === device.id ? { ...d, principalId: nextPrincipalId } : d)),
  };
}
