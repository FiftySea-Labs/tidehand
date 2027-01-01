import type { EffectiveAclView, ProjectGrantMode } from '@tidehand/remote-protocol';
import { canEditProjectRemotely, type MobileProjectQuickAction } from './projectClient';

export interface PadProjectGeometry {
  useWideSplit: boolean;
  padRailWidth: number;
  padChatWidth: number;
  shouldDefaultSplitChat: boolean;
}

export function resolvePadProjectGeometry(width: number): PadProjectGeometry {
  const useWideSplit = width >= 900;
  return {
    useWideSplit,
    padRailWidth: width >= 1200 ? 264 : 238,
    padChatWidth: width >= 1160 ? 356 : 312,
    // Align with Desktop: give opened documents full stage width by default; open split chat on demand.
    shouldDefaultSplitChat: false,
  };
}

export interface MobileProjectEffectivePermissions {
  effectiveGrantMode: ProjectGrantMode | undefined;
  isOwner: boolean;
  canEdit: boolean;
  canChat: boolean;
  showSettings: boolean;
}

/**
 * Resolves live Project permissions prioritizing the push-updated `effectiveAcl.projectModes`
 * over cached `detail.remoteGrantMode` so live `view_only` downgrades take effect immediately
 * without waiting for a `projects.get` round-trip. Enforces read-only mode in offline Demo Mode
 * even though Demo Mode sets `effectiveAcl.isOwner = true` for interactive Demo BOTs and Flows.
 */
export function resolveMobileProjectPermissions(params: {
  projectId?: string;
  isOnline: boolean;
  effectiveAcl: EffectiveAclView | null;
  detailGrantMode?: ProjectGrantMode;
  rosterGrantMode?: ProjectGrantMode;
  demoMode?: boolean;
}): MobileProjectEffectivePermissions {
  const isDemoMode = Boolean(params.demoMode);
  const effectiveGrantMode =
    params.projectId && params.effectiveAcl?.projectModes !== undefined
      ? (params.effectiveAcl.projectModes[params.projectId] ?? 'none')
      : (params.detailGrantMode ?? params.rosterGrantMode);
  const isOwner = !isDemoMode && Boolean(params.effectiveAcl?.isOwner);
  const canEdit =
    !isDemoMode && params.isOnline && canEditProjectRemotely(params.effectiveAcl, effectiveGrantMode, params.projectId);
  const canChat =
    params.isOnline &&
    (Boolean(params.effectiveAcl?.isOwner) || effectiveGrantMode === 'collaborate' || effectiveGrantMode === 'manage');
  return {
    effectiveGrantMode,
    isOwner,
    canEdit,
    canChat,
    showSettings: Boolean(params.projectId),
  };
}

export function filterProjectQuickActionsByAcl(
  actions: readonly MobileProjectQuickAction[] | undefined,
  perms: Pick<MobileProjectEffectivePermissions, 'canEdit' | 'canChat'>,
): MobileProjectQuickAction[] {
  return (actions ?? []).filter((qa) => {
    if (qa.kind === 'capture_modal') return perms.canEdit;
    if (qa.kind === 'prompt_bot' || qa.kind === 'run_automation') return perms.canChat;
    return true;
  });
}
