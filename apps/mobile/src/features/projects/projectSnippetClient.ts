import {
  PROJECT_SNIPPET_MAX_NAME,
  PROJECT_SNIPPET_MAX_TEXT,
  PROJECT_SNIPPETS_CAPABILITY,
  PROJECT_SNIPPETS_V2,
  buildEffectiveAclSignature,
  canCollaborateProject,
  RemoteProtocolError,
  resolveProjectAclMode,
  type ProjectSnippet,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import type { HostSessionStoreState } from '../../stores/remoteStores';

type HostState = Pick<
  HostSessionStoreState,
  'activeHost' | 'connectionState' | 'demoMode' | 'hostCapabilities' | 'hostOnlineEpoch' | 'effectiveAcl'
>;

export interface ProjectSnippetTarget {
  hostId: string;
  projectId: string;
  relPath?: string;
}

export interface ProjectSnippetScope extends ProjectSnippetTarget {
  epoch: number;
  acl: string;
  writable: boolean;
  advanced?: boolean;
}

export function projectSnippetAccess(target: ProjectSnippetTarget, state: HostState) {
  if (state.connectionState.kind !== 'online' || target.hostId !== state.activeHost?.hostId) return 'offline';
  if (state.demoMode || !state.hostCapabilities.has(PROJECT_SNIPPETS_CAPABILITY)) return 'unsupported';
  const acl = state.effectiveAcl;
  const ctx = { isLocal: false, acl };
  const project = { id: target.projectId };
  if (!acl?.principalId || !target.projectId || resolveProjectAclMode(ctx, project) === 'none') return 'denied';
  return {
    ...target,
    epoch: state.hostOnlineEpoch,
    acl: buildEffectiveAclSignature(acl),
    writable: canCollaborateProject(ctx, project),
    advanced: state.hostCapabilities.has(PROJECT_SNIPPETS_V2),
  };
}

export function isCurrentSnippetScope(scope: ProjectSnippetScope, state: HostState) {
  const current = projectSnippetAccess(scope, state);
  return typeof current !== 'string' && scope.epoch === current.epoch && scope.acl === current.acl;
}

export function validSnippetName(name: string) {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= PROJECT_SNIPPET_MAX_NAME && !/[\r\n\u2028\u2029]/.test(trimmed);
}

export function validSnippetText(text: string) {
  return text.length <= PROJECT_SNIPPET_MAX_TEXT && text.trim().length > 0;
}

/** Each action is bound to the identity and connection that opened the library. */
export function createProjectSnippetActions(getRpc: () => RemoteRpcClient | null, getState: () => HostState) {
  async function request<T>(
    scope: ProjectSnippetScope,
    action: 'list' | 'save' | 'delete' | 'update',
    fields: Record<string, unknown> = {},
  ): Promise<T> {
    const rpc = getRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const access = projectSnippetAccess(scope, getState());
    if (
      typeof access === 'string' ||
      access.epoch !== scope.epoch ||
      access.acl !== scope.acl ||
      (action !== 'list' && !access.writable) ||
      (action === 'update' && !access.advanced)
    )
      throw new RemoteProtocolError('ACL_FORBIDDEN');

    const result = await rpc.invoke<T>(`projects.snippets.${action}`, { projectId: scope.projectId, ...fields });
    if (rpc !== getRpc() || !isCurrentSnippetScope(scope, getState())) throw new RemoteProtocolError('ACL_FORBIDDEN');
    return result;
  }
  return {
    async list(scope: ProjectSnippetScope) {
      const result = await request<{ snippets: ProjectSnippet[] }>(scope, 'list');
      return result.snippets;
    },
    async save(scope: ProjectSnippetScope, name: string, text: string, metadata: Partial<ProjectSnippet> = {}) {
      if (!validSnippetName(name) || !validSnippetText(text)) throw new RemoteProtocolError('INVALID_FIELD');
      const extra = scope.advanced
        ? {
            ...metadata,
            ...(scope.relPath &&
            !metadata.sourceRelPath &&
            (text.includes('](') || text.includes('[[') || text.includes(']:'))
              ? { sourceRelPath: scope.relPath }
              : {}),
          }
        : {};
      const result = await request<{ snippet: ProjectSnippet }>(scope, 'save', { ...extra, name: name.trim(), text });
      return result.snippet;
    },
    async update(scope: ProjectSnippetScope, item: ProjectSnippet, patch: Partial<ProjectSnippet>) {
      const result = await request<{ snippet: ProjectSnippet }>(scope, 'update', {
        id: item.id,
        expectedRevision: item.revision ?? 0,
        patch,
        mutationId: crypto.randomUUID(),
      });
      return result.snippet;
    },
    async remove(scope: ProjectSnippetScope, id: string, revision?: number) {
      const result = await request<{ deleted: boolean }>(scope, 'delete', {
        id,
        ...(revision !== undefined ? { expectedRevision: revision } : {}),
      });
      return result.deleted;
    },
  };
}
