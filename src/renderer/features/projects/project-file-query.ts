import { createMemo } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { buildRemoteHostAclSignature } from '../../app/remote-privilege-gates';
import type { ProjectFileReadResult } from './live-types';

// A new grant must never join a pending read issued under the previous grant.
export function createProjectFileQuery(input: () => { projectId: string; relPath: string } | undefined) {
  const remote = useRemoteContext();
  const partition = createMemo(() => {
    const host = remote.activeHost();
    return host ? JSON.stringify([host.hostId, buildRemoteHostAclSignature(host.effectiveAcl)]) : 'local';
  });
  return createHostQuery<ProjectFileReadResult>('projects.files.read', input, true, { partition });
}
