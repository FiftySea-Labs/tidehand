/**
 * Deep link parser for `tidehand://` URLs.
 * Supports pairing links, direct entity/project/remote host navigation,
 * prefill-only `ask` links, and strict fail-closed `mcp/install` links
 * while rejecting malformed or traversal paths.
 */

import { type McpInstallLinkResult, parseMcpInstallUrl } from '../../shared/mcp-install-link';

export type TideHandDeepLink =
  | { kind: 'pair'; uri: string }
  | { kind: 'navigate'; path: string }
  | { kind: 'host_navigate'; hostId: string; path: string }
  | { kind: 'ask'; prompt?: string; botId?: string; projectId?: string }
  | { kind: 'project'; projectId: string; filePath?: string }
  | { kind: 'mcp_install'; request: McpInstallLinkResult };

export const MAX_DEEP_LINK_URL_LENGTH = 16_384;
export const MAX_ASK_PROMPT_LENGTH = 4_096;
export const MAX_PROJECT_REL_PATH_LENGTH = 512;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_SETTINGS_ANCHOR_RE = /^[A-Za-z0-9._-]{1,96}$/;
const SAFE_SETTINGS_FOCUS_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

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
 * Validates a relative file path inside a Project for `tidehand://project/<id>/file?path=<relPath>`.
 * Strictly rejects traversal (`..`, `.`), leading `/`, backslashes `\`, Windows drive prefixes,
 * null bytes, and control characters.
 */
export function validateSafeProjectRelPath(rawPath: string | null | undefined): string | undefined {
  if (typeof rawPath !== 'string') return undefined;
  if (!rawPath || rawPath.length > MAX_PROJECT_REL_PATH_LENGTH) return undefined;
  if (rawPath.includes('\0') || CONTROL_CHAR_RE.test(rawPath)) return undefined;
  if (rawPath.startsWith('/') || rawPath.includes('\\') || WINDOWS_DRIVE_RE.test(rawPath)) return undefined;

  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return undefined;
    if (seg.includes('\0') || CONTROL_CHAR_RE.test(seg) || WINDOWS_DRIVE_RE.test(seg)) return undefined;
  }
  return segments.join('/');
}

/**
 * Parses a `tidehand://` URL into a validated internal navigation, pairing, ask-prefill,
 * project-file, or MCP-install review action.
 * Returns `null` for unsupported schemes, unknown routes, or unsafe path segments.
 */
export function parseTideHandDeepLink(rawUrl: string): TideHandDeepLink | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_URL_LENGTH) return null;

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
    if (trimmed.length > 4_096) return null;
    return { kind: 'pair', uri: trimmed };
  }

  if (host === 'mcp') {
    const mcpResult = parseMcpInstallUrl(trimmed);
    if (!mcpResult) return null;
    return { kind: 'mcp_install', request: mcpResult };
  }

  if (host === 'ask') {
    if (segments.length > 0) return null;
    const rawPrompt = parsed.searchParams.get('prompt');
    let prompt: string | undefined;
    if (rawPrompt !== null) {
      if (rawPrompt.includes('\0') || rawPrompt.length > MAX_ASK_PROMPT_LENGTH) return null;
      prompt = rawPrompt;
    }

    const rawBotId = parsed.searchParams.get('botId');
    let botId: string | undefined;
    if (rawBotId !== null && rawBotId.trim() !== '') {
      const checked = safeSegment(rawBotId);
      if (!checked) return null;
      botId = checked;
    }

    const rawProjectId = parsed.searchParams.get('projectId');
    let projectId: string | undefined;
    if (rawProjectId !== null && rawProjectId.trim() !== '') {
      const checked = safeSegment(rawProjectId);
      if (!checked) return null;
      projectId = checked;
    }

    return {
      kind: 'ask',
      ...(prompt !== undefined ? { prompt } : {}),
      ...(botId ? { botId } : {}),
      ...(projectId ? { projectId } : {}),
    };
  }

  if (host === 'project' || host === 'projects') {
    const projectId = safeSegment(segments[0]);
    if (!projectId) return null;
    if (segments.length === 1) {
      const inlineFileParam = parsed.searchParams.get('file') ?? parsed.searchParams.get('path');
      if (inlineFileParam !== null) {
        const safeRel = validateSafeProjectRelPath(inlineFileParam);
        if (!safeRel) return null;
        return { kind: 'project', projectId, filePath: safeRel };
      }
      return { kind: 'project', projectId };
    }
    if (segments.length === 2 && segments[1]?.toLowerCase() === 'file') {
      const rawPath = parsed.searchParams.get('path');
      const safeRel = validateSafeProjectRelPath(rawPath);
      if (!safeRel) return null;
      return { kind: 'project', projectId, filePath: safeRel };
    }
    return null;
  }

  if (trimmed.length > 4_096) return null;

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
