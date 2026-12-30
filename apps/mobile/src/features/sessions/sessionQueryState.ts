import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';

export type SessionSearchScope = 'active' | 'archived' | 'all';

export interface ScopedSessionsResponse {
  scope: string;
  result: SessionsOverviewResponseDto | null;
  stale?: boolean;
  transportFailure?: boolean;
  query: string;
}

export function scopedSessionsView(
  response: ScopedSessionsResponse | null,
  scope: string,
  isOnline: boolean,
  term: string,
) {
  const scoped = response?.scope === scope && isOnline ? response : null;
  const overview = scoped?.result ?? null;
  const overviewNotice = !isOnline
    ? ('offline' as const)
    : term !== (scoped?.query ?? '')
      ? ('searching' as const)
      : scoped?.result === null
        ? ('failed' as const)
        : scoped?.stale
          ? ('stale' as const)
          : overview?.legacyFallback
            ? ('legacy' as const)
            : undefined;
  return { overview, overviewNotice };
}

/** Reuse only a previously authorized complete result for the very same search after a transport timeout. */
export function failedSessionResponse(
  previous: ScopedSessionsResponse | null,
  scope: string,
  query: string,
  hasIdentity: boolean,
  error: unknown,
): ScopedSessionsResponse {
  const code = (error as { code?: unknown } | null)?.code;
  if (
    hasIdentity &&
    (code === 'RPC_TIMEOUT' || code === 'TRANSPORT_CLOSED' || code === 'NETWORK_ERROR') &&
    previous?.scope === scope &&
    previous.query === query &&
    previous.result &&
    !previous.result.legacyFallback
  ) {
    return { ...previous, stale: true };
  }
  const transportFailure =
    hasIdentity && (code === 'RPC_TIMEOUT' || code === 'TRANSPORT_CLOSED' || code === 'NETWORK_ERROR');
  return { scope, query, result: null, ...(transportFailure ? { transportFailure: true } : {}) };
}
