/**
 * Parses and consumes one-shot `?file=` and `?sessionId=` deep-link query parameters
 * from a Desktop Project hash route (`#/projects/:projectId?...`) without losing any
 * unrelated query parameters.
 */
export function consumeProjectHashParams(projectId: string): { file?: string; sessionId?: string } | null {
  try {
    const hash = window.location.hash;
    const qIdx = hash.indexOf('?');
    if (qIdx < 0) return null;
    const hashPath = hash.slice(0, qIdx).replace(/^#\/?/, '');
    if (hashPath !== `projects/${projectId}`) return null;
    const sp = new URLSearchParams(hash.slice(qIdx + 1));
    const file = sp.get('file') ?? undefined;
    const sessionId = sp.get('sessionId') ?? undefined;
    if (!file && !sessionId) return null;
    if (file) sp.delete('file');
    if (sessionId) sp.delete('sessionId');
    const remaining = sp.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}#/${hashPath}${remaining ? `?${remaining}` : ''}`,
    );
    return { ...(file ? { file } : {}), ...(sessionId ? { sessionId } : {}) };
  } catch {
    return null;
  }
}
