const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isSafeRelativeProjectFile(rawEncoded: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawEncoded);
  } catch {
    return false;
  }
  if (!decoded || decoded.length > 512) return false;
  if (
    decoded.startsWith('/') ||
    decoded.includes('\\') ||
    WINDOWS_DRIVE_RE.test(decoded) ||
    CONTROL_CHAR_RE.test(decoded)
  ) {
    return false;
  }
  return decoded.split('/').every((seg) => Boolean(seg) && seg !== '.' && seg !== '..' && !WINDOWS_DRIVE_RE.test(seg));
}

// Only the canonical file route may carry a query into a new desktop window.
export function projectWindowRoute(projectId: string, path: string, hostId: string) {
  return `projects/${projectId}?file=${encodeURIComponent(path)}&host=${encodeURIComponent(hostId)}`;
}

export function parseProjectWindowRoute(route: string) {
  if (route.length > 6144) return;
  const match = /^projects\/([A-Za-z0-9._:-]{1,128})\?file=([^&]+)&host=([^&]+)$/.exec(route);
  if (!match) return;
  const [, id, file, host] = match;
  if (id === '.' || id === '..' || !isSafeRelativeProjectFile(file)) return;
  try {
    const hostId = decodeURIComponent(host);
    if (!hostId || hostId.length > 256 || CONTROL_CHAR_RE.test(hostId)) return;
    const path = decodeURIComponent(file);
    if (projectWindowRoute(id, path, hostId) === route) return { projectId: id, path, hostId };
  } catch {
    return;
  }
}

/** Distinguish a rejected file request from an ordinary blank window. */
export function projectWindowRequestError(raw: unknown, activeHost: string) {
  if (typeof raw !== 'string') return;
  const route = raw.trim().replace(/^#?\/*/, '');
  if (!route.startsWith('projects/') || !route.includes('?')) return;
  const target = parseProjectWindowRoute(route);
  if (!target) return 'INVALID_FIELD';
  if (target.hostId !== activeHost) return 'HOST_CHANGED';
}
