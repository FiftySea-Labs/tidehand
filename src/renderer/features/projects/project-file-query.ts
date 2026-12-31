import { createMemo } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { buildRemoteHostAclSignature } from '../../app/remote-privilege-gates';
import type { ProjectFileReadResult } from './live-types';

// A new grant must never join a pending read issued under the previous grant.
export function useProjectPartition(project: () => string | undefined) {
  const remote = useRemoteContext();
  return createMemo(() => {
    const host = remote.activeHost();
    return JSON.stringify([host?.hostId ?? 'local', buildRemoteHostAclSignature(host?.effectiveAcl), project()]);
  });
}

export function createProjectFileQuery(input: () => { projectId: string; relPath: string } | undefined) {
  const partition = useProjectPartition(() => input()?.projectId);
  return createHostQuery<ProjectFileReadResult>('projects.files.read', input, true, { partition });
}
