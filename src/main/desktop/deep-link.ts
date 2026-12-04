/**
 * Deep link parser for `tidehand://` URLs.
 * Supports M19 desktop-to-desktop pairing links as well as direct entity and
 * remote host navigation links while rejecting malformed or traversal paths.
 */

export type TideHandDeepLink =
  | { kind: 'pair'; uri: string }
  | { kind: 'navigate'; path: string }
  | { kind: 'host_navigate'; hostId: string; path: string };

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_SETTINGS_ANCHOR_RE = /^[A-Za-z0-9._-]{1,96}$/;
const SAFE_SETTINGS_FOCUS_RE = /^[A-Za-z0-9._:-]{1,96}$/;

const ALLOWED_SETTINGS_SECTIONS = new Set([
  'overview',
  'general',
  'appearance',
  'notifications',
  'shortcuts',
  'models',
  'voice',
  'usage',
  'mcp',
  'skills',
  'channels',
  'local-capabilities',
  'permissions',
  'remote',
  'data',
  'updates',
  'diagnostics',
]);

function safeSegment(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value).trim();
  } catch {
    return undefined;
  }
  if (!decoded || decoded === '.' || decoded === '..' || !SAFE_SEGMENT_RE.test(decoded)) {
    return undefined;
  }
  return decoded;
}

/**
 * Parses a `tidehand://` URL into a validated internal navigation or pairing action.
 * Returns `null` for unsupported schemes, unknown routes, or unsafe path segments.
 */
export function parseTideHandDeepLink(rawUrl: string): TideHandDeepLink | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4_096) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol.toLowerCase() !== 'tidehand:') return null;

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (host === 'pair') {
    return { kind: 'pair', uri: trimmed };
  }

  if (host === 'home' || host === 'runs' || host === 'schedules' || host === 'inbox' || host === 'attention') {
    return { kind: 'navigate', path: host === 'attention' ? 'inbox' : host };
  }

  if (host === 'run') {
    const runId = safeSegment(segments[0]);
    return { kind: 'navigate', path: runId ? `runs/${runId}` : 'runs' };
  }

  if (host === 'bot' || host === 'bots') {
    const botId = safeSegment(segments[0]);
    if (!botId) return { kind: 'navigate', path: 'home' };
    return { kind: 'navigate', path: `bots/${botId}` };
  }

  if (host === 'flow' || host === 'flows' || host === 'task' || host === 'tasks') {
    const flowId = safeSegment(segments[0]);
    if (!flowId) return { kind: 'navigate', path: 'home' };
    return { kind: 'navigate', path: `flows/${flowId}` };
  }

  if (host === 'settings') {
    const section = (segments[0] ?? 'overview').toLowerCase();
    if (!ALLOWED_SETTINGS_SECTIONS.has(section)) return { kind: 'navigate', path: 'settings/overview' };
    let basePath = `settings/${section}`;
    const sub = segments[1]?.toLowerCase();
    if (section === 'models' && (sub === 'routes' || sub === 'runtimes')) {
      basePath = `settings/models/${sub}`;
    } else if (section === 'mcp' && (sub === 'local' || sub === 'connected')) {
      basePath = `settings/mcp/${sub}`;
    }
    const safeQuery = new URLSearchParams();
    const targetParam = parsed.searchParams.get('target');
    if (targetParam && SAFE_SETTINGS_ANCHOR_RE.test(targetParam)) safeQuery.set('target', targetParam);
    const expandParam = parsed.searchParams.get('expand');
    if (expandParam && SAFE_SETTINGS_ANCHOR_RE.test(expandParam)) safeQuery.set('expand', expandParam);
    const focusParam = parsed.searchParams.get('focus');
    if (focusParam && SAFE_SETTINGS_FOCUS_RE.test(focusParam)) safeQuery.set('focus', focusParam);
    const actionParam = parsed.searchParams.get('action');
    if (actionParam === 'add' || actionParam === 'focus_credential') safeQuery.set('action', actionParam);
    const qs = safeQuery.toString();
    return { kind: 'navigate', path: qs ? `${basePath}?${qs}` : basePath };
  }

  if (host === 'host') {
    const hostId = safeSegment(segments[0]);
    if (!hostId) return null;
    const area = (segments[1] ?? '').toLowerCase();
    if (area === 'attention' || area === 'inbox') {
      return { kind: 'host_navigate', hostId, path: 'inbox' };
    }
    if (area === 'runs' || area === 'run') {
      const runId = safeSegment(segments[2]);
      return { kind: 'host_navigate', hostId, path: runId ? `runs/${runId}` : 'runs' };
    }
    if (area === 'bots' || area === 'bot') {
      const botId = safeSegment(segments[2]);
      return { kind: 'host_navigate', hostId, path: botId ? `bots/${botId}` : 'home' };
    }
    if (area === 'flows' || area === 'flow' || area === 'tasks' || area === 'task') {
      const flowId = safeSegment(segments[2]);
      return { kind: 'host_navigate', hostId, path: flowId ? `flows/${flowId}` : 'home' };
    }
    return { kind: 'host_navigate', hostId, path: 'home' };
  }

  return null;
}
