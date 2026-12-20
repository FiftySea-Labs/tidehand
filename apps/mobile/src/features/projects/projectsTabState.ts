import type { ConnectionState } from '@tidehand/remote-protocol';

export type ProjectsTabHydrationState = 'empty' | 'cached' | 'live';
export type ProjectsTabViewState = 'loading' | 'unsupported' | 'ready';

export interface ProjectsTabViewStateInput {
  supported: boolean;
  capabilitiesCount: number;
  loading: boolean;
  itemCount: number;
  isOnline: boolean;
  demoMode: boolean;
  hydrationState: ProjectsTabHydrationState;
  connectionKind: ConnectionState['kind'];
}

/**
 * Resolves whether the Projects tab should display a loading spinner, the
 * legacy-host upgrade empty state, or the project list (including offline cache).
 *
 * Prevents false `unsupportedHost` flashes during cold start or right after a
 * host switch when `clearWorkspaceView()` temporarily resets `hostCapabilities`
 * to an empty set before handshake/cache hydration completes.
 */
export function resolveProjectsTabViewState(input: ProjectsTabViewStateInput): ProjectsTabViewState {
  if (input.supported) {
    return input.loading && input.itemCount === 0 ? 'loading' : 'ready';
  }
  if (input.demoMode) {
    return 'unsupported';
  }
  if (input.connectionKind === 'connecting' && input.capabilitiesCount === 0) {
    return 'loading';
  }
  // Only declare the host unsupported once capabilities are authoritative (online
  // handshake completed or hydrated non-empty capability set from offline cache).
  if (input.isOnline || input.capabilitiesCount > 0) {
    return 'unsupported';
  }
  // Offline with unknown capabilities (never cached yet): show offline banner/list
  // instead of misleadingly asking the user to upgrade Desktop.
  return 'ready';
}

/**
 * Guards async `listProjects()` completions against host switches and overlapping
 * refreshes so stale responses from a previous host never clobber the active host.
 */
export function isStaleProjectsLoad(params: {
  requestSeq: number;
  latestSeq: number;
  requestHostId: string | null;
  currentHostId: string | null;
}): boolean {
  return params.requestSeq !== params.latestSeq || params.requestHostId !== params.currentHostId;
}
