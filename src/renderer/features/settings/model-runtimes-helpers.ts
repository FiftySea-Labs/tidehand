import type {
  ManagedRuntime,
  RuntimeSourcePreference,
  RuntimeStatus,
  ToolRuntimeId,
  ToolRuntimeSnapshot,
} from '../../../shared/model-runtimes';

export type FailedRuntimeAction =
  | { kind: 'update'; id: ManagedRuntime; mode: 'latest' | 'pinned'; displayName: string }
  | { kind: 'updateAll' }
  | { kind: 'check'; ids?: ToolRuntimeId[]; displayName?: string }
  | { kind: 'source'; id: ManagedRuntime; preference: RuntimeSourcePreference; displayName: string }
  | { kind: 'prefs'; patch: { autoCheck?: boolean; autoUpdateManaged?: boolean } };

export type RuntimeStatusKey =
  | { kind: 'checking'; tone: 'muted' }
  | { kind: 'pending_apply'; tone: 'accent' }
  | { kind: 'install_failed'; tone: 'danger' }
  | { kind: 'update_failed'; tone: 'danger' }
  | { kind: 'update_available'; version: string; tone: 'accent' | 'muted' }
  | { kind: 'check_failed'; tone: 'danger' }
  | { kind: 'up_to_date'; tone: 'muted' }
  | { kind: 'not_checked'; tone: 'muted' }
  | { kind: 'empty'; tone: 'muted' };

export function resolveRuntimeStatusKey(
  tool: ToolRuntimeSnapshot,
  options: {
    checkingAll: boolean;
    checkingId?: ToolRuntimeId;
    liveStatus?: RuntimeStatus;
  },
): RuntimeStatusKey {
  if (options.checkingAll || options.checkingId === tool.id || tool.checkStatus === 'checking') {
    return { kind: 'checking', tone: 'muted' };
  }
  const livePhase = options.liveStatus?.phase;
  const liveWorking =
    livePhase === 'locating' || livePhase === 'downloading' || livePhase === 'verifying' || livePhase === 'installing';
  if (!liveWorking && tool.phase === 'pending_apply') {
    return { kind: 'pending_apply', tone: 'accent' };
  }
  const effectivePhase = livePhase ?? tool.phase;
  if (effectivePhase === 'failed' && (tool.source === 'missing' || tool.source === 'managed')) {
    return tool.source === 'missing'
      ? { kind: 'install_failed', tone: 'danger' }
      : { kind: 'update_failed', tone: 'danger' };
  }
  if (tool.updateAvailable && tool.latestVersion) {
    return { kind: 'update_available', version: tool.latestVersion, tone: 'accent' };
  }
  if (tool.checkStatus === 'failed') {
    return { kind: 'check_failed', tone: 'danger' };
  }
  if (tool.source === 'missing') {
    return tool.latestVersion
      ? { kind: 'update_available', version: tool.latestVersion, tone: 'muted' }
      : { kind: 'empty', tone: 'muted' };
  }
  if (tool.checkStatus === 'checked' || tool.checkedAt) {
    return { kind: 'up_to_date', tone: 'muted' };
  }
  return { kind: 'not_checked', tone: 'muted' };
}

export function resolveFailedActionToolName(
  queryError: unknown,
  actionError: unknown,
  lastFailedAction: FailedRuntimeAction | undefined,
): string | undefined {
  if (queryError || !actionError || !lastFailedAction) return undefined;
  return 'displayName' in lastFailedAction ? lastFailedAction.displayName : undefined;
}
