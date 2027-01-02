import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { makeProjectFsEventKey, useFlowStore, useHostSessionStore, useRosterStore } from '../../stores/remoteStores';
import { hostSupportsProjectsV2, type MobileProjectDetail } from './projectClient';
import { resolveMobileProjectPermissions } from './projectLayoutAndAcl';
import { resolveProjectCacheFence } from './projectOfflineCache';
import { hostSupportsProjectsV3 } from './projectV3Client';
import { hostSupportsProjectsV6 } from './projectV6Client';
import { hasProjectsV10Capability } from './projectV10Client';
import { useProjectActiveGroupMembers, useProjectBoundMembers } from './useProjectInitialSessionSync';

/**
 * Shared reactive host, roster, capability, security-fence, and permission context
 * consumed by both `/projects/[projectId]` and `/projects/[projectId]/file`.
 */
export function useProjectDetailContext(
  projectId: string | undefined,
  detail: MobileProjectDetail | null,
  activeEntity?: { kind: 'bot' | 'group'; id: string } | null,
) {
  const { language, effectiveAcl, hostCapabilities, activeHost, connectionState, hostOnlineEpoch, demoMode } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
        activeHost: s.activeHost,
        connectionState: s.connectionState,
        hostOnlineEpoch: s.hostOnlineEpoch,
        demoMode: s.demoMode,
      })),
    );
  const activeHostId = activeHost?.hostId ?? 'default';
  const fsEventKey = projectId ? makeProjectFsEventKey(activeHostId, projectId) : '';
  const { bots, groupChats, projects, projectFsEvent } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      groupChats: s.groupChats,
      projects: s.projects,
      projectFsEvent: fsEventKey ? s.projectFsEventsByKey[fsEventKey] : undefined,
    })),
  );
  const { flows, schedules: globalSchedules } = useFlowStore(
    useShallow((s) => ({ flows: s.flows, schedules: s.schedules })),
  );
  const isOnline = connectionState.kind === 'online';
  // Demo RPC reads are local. A paired host's late disconnect must not hide fixture conversations.
  const canLoadProject = isOnline || demoMode;
  const supportsV2 = hostSupportsProjectsV2(hostCapabilities);
  const supportsV3 = hostSupportsProjectsV3(hostCapabilities);
  const supportsV6 = hostSupportsProjectsV6(hostCapabilities);
  const supportsV7 = hostCapabilities.has('projects-v7');
  const supportsV9 = hostCapabilities.has('projects-v9');
  const supportsV10 = hasProjectsV10Capability(hostCapabilities);
  const cacheFence = useMemo(
    () => (demoMode ? null : resolveProjectCacheFence(activeHost?.hostId, effectiveAcl)),
    [activeHost?.hostId, effectiveAcl, demoMode],
  );
  const rosterSummary = useMemo(() => projects.find((p) => p.id === projectId) ?? null, [projectId, projects]);
  const perms = useMemo(
    () =>
      resolveMobileProjectPermissions({
        projectId,
        isOnline,
        effectiveAcl,
        detailGrantMode: detail?.remoteGrantMode,
        rosterGrantMode: rosterSummary?.remoteGrantMode,
        demoMode,
      }),
    [demoMode, detail?.remoteGrantMode, effectiveAcl, isOnline, projectId, rosterSummary?.remoteGrantMode],
  );
  const fenceKey = demoMode
    ? 'demo:owner:0'
    : `${activeHost?.hostId || 'default'}:${cacheFence?.principalId ?? 'owner'}:${cacheFence?.aclVersion ?? 0}`;

  const boundMembers = useProjectBoundMembers(detail, bots, groupChats);
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeBot = activeEntity?.kind === 'bot' ? botsById.get(activeEntity.id) : undefined;
  const activeGroup = activeEntity?.kind === 'group' ? groupChats.find((g) => g.id === activeEntity.id) : undefined;
  const activeGroupMembers = useProjectActiveGroupMembers(activeGroup, botsById);
  const activeName = boundMembers.find((m) => m.kind === activeEntity?.kind && m.id === activeEntity?.id)?.name ?? '';

  const projectFlows = useMemo(
    () => flows.filter((f) => detail?.project.flowIds?.includes(f.id)),
    [detail?.project.flowIds, flows],
  );
  const canSwitchProject = useMemo(
    () => projects.some((p) => !p.archived && p.id !== projectId),
    [projectId, projects],
  );

  return {
    language,
    effectiveAcl,
    hostCapabilities,
    activeHost,
    activeHostId,
    connectionState,
    hostOnlineEpoch,
    demoMode,
    fsEventKey,
    bots,
    groupChats,
    projects,
    projectFsEvent,
    flows,
    projectFlows,
    canSwitchProject,
    globalSchedules,
    isOnline,
    canLoadProject,
    supportsV2,
    supportsV3,
    supportsV6,
    supportsV7,
    supportsV9,
    supportsV10,
    cacheFence,
    fenceKey,
    rosterSummary,
    perms,
    boundMembers,
    activeBot,
    activeGroup,
    activeGroupMembers,
    activeName,
  };
}
