/**
 * Parses and consumes one-shot `?file=` and `?sessionId=` deep-link query parameters
 * from a Desktop Project hash route (`#/projects/:projectId?...`) without losing any
 * unrelated query parameters.
 */
export function consumeProjectHashParams(
  projectId: string,
): { file?: string; sessionId?: string; hostId?: string; openSettings?: boolean } | null {
  try {
    const hash = window.location.hash;
    const qIdx = hash.indexOf('?');
    if (qIdx < 0) return null;
    const hashPath = hash.slice(0, qIdx).replace(/^#\/?/, '');
    const slashIdx = hashPath.indexOf('/');
    const routePrefix = slashIdx >= 0 ? hashPath.slice(0, slashIdx) : '';
    let routeProjectId = slashIdx >= 0 ? hashPath.slice(slashIdx + 1) : '';
    try {
      routeProjectId = decodeURIComponent(routeProjectId);
    } catch {
      // Keep raw segment on malformed escape sequences.
    }
    if (routePrefix !== 'projects' || routeProjectId !== projectId) return null;
    const sp = new URLSearchParams(hash.slice(qIdx + 1));
    const file = sp.get('file') ?? undefined;
    const sessionId = sp.get('sessionId') ?? undefined;
    const openSettings = sp.get('settings') === '1';
    if (!file && !sessionId && !openSettings) return null;
    const hostId = file ? sp.get('host') : null;
    if (hostId !== null) sp.delete('host');
    if (file) sp.delete('file');
    if (sessionId) sp.delete('sessionId');
    if (openSettings) sp.delete('settings');
    const remaining = sp.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}#/${hashPath}${remaining ? `?${remaining}` : ''}`,
    );
    return {
      ...(hostId !== null ? { hostId } : {}),
      ...(file ? { file } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(openSettings ? { openSettings: true } : {}),
    };
  } catch {
    return null;
  }
}
