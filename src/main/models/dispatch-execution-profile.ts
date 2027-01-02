import type { PreparedRun, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  canAllowInteractiveOwnerProjectMetadataRead,
  collectActiveProjectProtections,
} from '../policy/project-shell-guard';
import { collectActiveManagedSkillDirs } from '../policy/skill-paths';
import { isExternalGroupChannel, isNativeGroupChatRun, isPrivateOwnerNativeGroupChat } from '../policy/trusted-policy';
import { resolveExecutorWorkspace } from '../policy/workspace-scope';
import { collectVerifiedGrantedDirs, resolveExecutionProfile, type ToolExecutionProfile } from './execution-profile';

/**
 * Resolves the native-CLI `ToolExecutionProfile` for a dispatched run, propagating
 * session-scoped secondary read-only workspaces, Owner 1:1 `ownBotSandboxPath`, and
 * `.tidehand/` + `immutableDirs` protections across all active projects.
 */
export function resolveDispatchExecutionProfile(params: {
  store: Store;
  run: Run;
  prepared: PreparedRun;
  nonOwnerOrigin: boolean;
}): ToolExecutionProfile {
  const { store, run, prepared, nonOwnerOrigin } = params;
  const workspacePathHint =
    typeof prepared.metadata?.workspacePath === 'string' && prepared.metadata.workspacePath.trim()
      ? prepared.metadata.workspacePath.trim()
      : undefined;
  const dataRootHint =
    typeof prepared.metadata?.dataRoot === 'string' && prepared.metadata.dataRoot.trim()
      ? prepared.metadata.dataRoot.trim()
      : undefined;
  const isEffectiveNonOwner = nonOwnerOrigin || prepared.metadata?.nonOwner === true;
  const effectiveWs = resolveExecutorWorkspace(
    store,
    run,
    isEffectiveNonOwner ? { id: 'non-owner' } : undefined,
    dataRootHint,
  );
  const { readOnlyDirs: grantedReadOnlyDirs, writableDirs: grantedWritableDirs } = collectVerifiedGrantedDirs(
    store,
    run.request.executor,
    undefined,
    workspacePathHint ?? effectiveWs.workspacePath,
  );
  const secondaryReadOnlyDirs = !isEffectiveNonOwner
    ? (effectiveWs.secondaryWorkspaces ?? []).map((s) => s.rootPath)
    : [];
  const mergedReadOnlyDirs = [...new Set([...grantedReadOnlyDirs, ...secondaryReadOnlyDirs])];
  const projectProtections = collectActiveProjectProtections(store);

  const checkPrivateOwnerGroup = () =>
    isPrivateOwnerNativeGroupChat(store, run, isEffectiveNonOwner ? { id: 'non-owner' } : undefined);
  const privateOwnerGroup = checkPrivateOwnerGroup();
  const isOwnerSkillEligible =
    !isEffectiveNonOwner && !isExternalGroupChannel(run) && (!isNativeGroupChatRun(run) || privateOwnerGroup);
  const allowedSkillDirs = isOwnerSkillEligible
    ? collectActiveManagedSkillDirs(store, run.request.executor, dataRootHint)
    : [];

  const sessionId = typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId : undefined;
  const currentBotSession = sessionId
    ? store.get<{ id: string; visibility?: string; ownerPrincipalId?: string; purpose?: string }>(
        STORE_TABLES.bot_sessions,
        sessionId,
      )
    : undefined;
  const allowProjectMetadataReadOnly = canAllowInteractiveOwnerProjectMetadataRead({
    interactiveTrustedOwner: true,
    excludedSubdirs: effectiveWs.excludedSubdirs,
    origin: run.request.origin,
    session: currentBotSession,
  });

  return resolveExecutionProfile({
    run,
    prepared,
    nonOwner: isEffectiveNonOwner,
    privateOwnerGroup,
    ...(privateOwnerGroup ? { isPrivateOwnerGroupStillValid: checkPrivateOwnerGroup } : {}),
    ...(mergedReadOnlyDirs.length ? { readOnlyDirs: mergedReadOnlyDirs } : {}),
    ...(grantedWritableDirs.length ? { writableDirs: grantedWritableDirs } : {}),
    ...(allowedSkillDirs.length ? { allowedSkillDirs } : {}),
    ...(!isEffectiveNonOwner && effectiveWs.ownBotSandboxPath
      ? { ownBotSandboxPath: effectiveWs.ownBotSandboxPath }
      : {}),
    ...(projectProtections.length ? { projectProtections } : {}),
    ...(!allowProjectMetadataReadOnly ? { allowProjectMetadataReadOnly: false } : {}),
  });
}
