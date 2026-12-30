import { AppState } from 'react-native';
import { useHostSessionStore, useRosterStore } from '../../stores/remoteStores';
import { resolveProjectCacheFence, type ProjectCacheSecurityFence } from './projectOfflineCache';
import { isMobileProjectUnlocked } from './useProjectSecondaryLock';
import { canEditProjectRemotely } from './projectClient';
export function canWriteOffline(fence: ProjectCacheSecurityFence, projectId: string) {
  const state = useHostSessionStore.getState();
  const live = resolveProjectCacheFence(state.activeHost?.hostId, state.effectiveAcl);
  const project = useRosterStore.getState().projects.find((p) => p.id === projectId);
  return (
    !state.demoMode &&
    AppState.currentState !== 'background' &&
    live?.hostId === fence.hostId &&
    live.principalId === fence.principalId &&
    live.aclVersion === fence.aclVersion &&
    !!project &&
    !project.archived &&
    canEditProjectRemotely(state.effectiveAcl, project.remoteGrantMode, projectId) &&
    (!project.secondaryLock || isMobileProjectUnlocked(projectId))
  );
}
