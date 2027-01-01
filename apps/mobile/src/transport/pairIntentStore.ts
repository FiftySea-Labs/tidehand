import { parsePairUri, type PairUriPayload } from '@tidehand/remote-protocol';
import { ingestIncomingShareUri, isIncomingShareScreenActive } from '../features/share/incomingShareStore';

/**
 * Strictly in-memory ephemeral store for incoming `tidehand://pair` and
 * multi-host push notification deep links (M04 + M07 + M14).
 *
 * Security invariant:
 * - `pairSecret` and `joinCode` NEVER enter Expo Router query parameters,
 *   history stacks, AsyncStorage, or diagnostic logs.
 * - `consumePendingPairPayload()` is strictly one-shot and immediately clears
 *   the stored payload after read.
 */
let pendingPayload: PairUriPayload | null = null;
let pendingHostSwitchId: string | null = null;
const pairListeners = new Set<(payload: PairUriPayload) => void>();
const hostSwitchListeners = new Set<(hostId: string) => void>();

export function setPendingPairUri(uri: string): PairUriPayload | null {
  try {
    pendingPayload = parsePairUri(uri);
    if (pendingPayload) {
      for (const fn of pairListeners) fn(pendingPayload);
    }
    return pendingPayload;
  } catch {
    pendingPayload = null;
    return null;
  }
}

export function subscribePendingPair(listener: (payload: PairUriPayload) => void): () => void {
  pairListeners.add(listener);
  return () => pairListeners.delete(listener);
}

export function peekPendingPairPayload(): PairUriPayload | null {
  return pendingPayload;
}

export function consumePendingPairPayload(): PairUriPayload | null {
  const current = pendingPayload;
  pendingPayload = null;
  return current;
}

export function clearPendingPairPayload(): void {
  pendingPayload = null;
}

export function setPendingHostSwitchId(hostId: string): void {
  const trimmed = hostId.trim();
  if (!trimmed) return;
  pendingHostSwitchId = trimmed;
  for (const fn of hostSwitchListeners) fn(trimmed);
}

export function consumePendingHostSwitchId(): string | null {
  const current = pendingHostSwitchId;
  pendingHostSwitchId = null;
  return current;
}

export function subscribePendingHostSwitch(listener: (hostId: string) => void): () => void {
  hostSwitchListeners.add(listener);
  return () => hostSwitchListeners.delete(listener);
}

const MOBILE_SETTINGS_SUBROUTES = new Set([
  'notifications',
  'host',
  'diagnostics',
  'usage',
  'appearance',
  'privacy',
  'updates',
  'app-lock',
  'device-capabilities',
]);

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isValidRouteSegment(raw: string): boolean {
  const decoded = safeDecodeSegment(raw).trim();
  if (!decoded || decoded === '.' || decoded === '..') return false;
  if (decoded.includes('/') || decoded.includes('\\')) return false;
  return true;
}

function encodeSafeSegment(raw: string): string | null {
  if (!isValidRouteSegment(raw)) return null;
  return encodeURIComponent(safeDecodeSegment(raw));
}

function appendExtraQuery(baseWithQuery: string, query: string): string {
  const extra = query.startsWith('?') ? query.slice(1) : '';
  return extra ? `${baseWithQuery}&${extra}` : baseWithQuery;
}

export type QuickCaptureDeepLinkMode = 'daily' | 'note' | 'voice' | 'scan';

const VALID_QUICK_CAPTURE_MODES = new Set<QuickCaptureDeepLinkMode>(['daily', 'note', 'voice', 'scan']);
const MAX_QUICK_CAPTURE_TEXT_LENGTH = 2000;

export interface ParsedQuickCaptureQuery {
  mode: QuickCaptureDeepLinkMode;
  projectId?: string;
  text?: string;
}

/**
 * Parses and sanitizes query parameters for `tidehand://quick-capture?...`.
 */
export function parseQuickCaptureQuery(query: string): ParsedQuickCaptureQuery {
  const raw = query.startsWith('?') ? query.slice(1) : query;
  let mode: QuickCaptureDeepLinkMode = 'daily';
  let projectId: string | undefined;
  let text: string | undefined;

  if (raw) {
    for (const pair of raw.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const key = safeDecodeSegment(eq >= 0 ? pair.slice(0, eq) : pair)
        .trim()
        .toLowerCase();
      const valRaw = eq >= 0 ? pair.slice(eq + 1) : '';
      const decodedVal = safeDecodeSegment(valRaw.replace(/\+/g, ' '));
      if (key === 'mode') {
        const candidate = decodedVal.trim().toLowerCase() as QuickCaptureDeepLinkMode;
        if (VALID_QUICK_CAPTURE_MODES.has(candidate)) {
          mode = candidate;
        }
      } else if (key === 'projectid' || key === 'project_id') {
        if (isValidRouteSegment(decodedVal)) {
          projectId = decodedVal.trim();
        }
      } else if (key === 'text' || key === 'note') {
        const cleaned = decodedVal.replace(/\0/g, '').trim();
        if (cleaned) {
          text = cleaned.slice(0, MAX_QUICK_CAPTURE_TEXT_LENGTH);
        }
      }
    }
  }

  return {
    mode,
    ...(projectId ? { projectId } : {}),
    ...(text ? { text } : {}),
  };
}

function buildQuickCaptureHref(query: string): string {
  const parsed = parseQuickCaptureQuery(query);
  const parts: string[] = [`mode=${encodeURIComponent(parsed.mode)}`];
  if (parsed.projectId) {
    parts.push(`projectId=${encodeURIComponent(parsed.projectId)}`);
  }
  if (parsed.text) {
    parts.push(`text=${encodeURIComponent(parsed.text)}`);
  }
  return `/quick-capture?${parts.join('&')}`;
}

/**
 * Resolves the post-scheme / post-host subpath of a `tidehand://` deep link
 * into a concrete Expo Router href, or `null` when unrecognized.
 */
function resolveMobileEntityRoute(subPath: string, query: string): string | null {
  const normalized = subPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) return null;

  if (/^quick-capture$/i.test(normalized)) {
    return buildQuickCaptureHref(query);
  }

  const attMatch = /^attention\/([^/]+)$/i.exec(normalized);
  if (attMatch) {
    const attId = encodeSafeSegment(attMatch[1]!);
    return attId ? appendExtraQuery(`/inbox?attentionId=${attId}`, query) : null;
  }
  if (/^(?:attention|inbox)$/i.test(normalized)) {
    return `/inbox${query}`;
  }

  const projectMatch = /^projects?\/([^/]+)$/i.exec(normalized);
  if (projectMatch) {
    const projectId = encodeSafeSegment(projectMatch[1]!);
    return projectId ? `/projects/${projectId}${query}` : null;
  }
  if (/^sessions?$/i.test(normalized)) {
    return `/(tabs)/sessions${query}`;
  }
  if (/^projects?$/i.test(normalized)) {
    return `/(tabs)/projects${query}`;
  }

  const botSessionMatch = /^bots?\/([^/]+)\/sessions\/([^/]+)$/i.exec(normalized);
  if (botSessionMatch) {
    const botId = encodeSafeSegment(botSessionMatch[1]!);
    const sessionId = encodeSafeSegment(botSessionMatch[2]!);
    return botId && sessionId ? appendExtraQuery(`/bots/${botId}?sessionId=${sessionId}`, query) : null;
  }
  const botMatch = /^bots?\/([^/]+)(?:\/sessions)?$/i.exec(normalized);
  if (botMatch) {
    const botId = encodeSafeSegment(botMatch[1]!);
    return botId ? `/bots/${botId}${query}` : null;
  }
  if (/^bots?$/i.test(normalized)) {
    return `/(tabs)/bots${query}`;
  }

  const groupExplicitSessionMatch = /^groups?\/([^/]+)\/sessions\/([^/]+)$/i.exec(normalized);
  if (groupExplicitSessionMatch) {
    const groupId = encodeSafeSegment(groupExplicitSessionMatch[1]!);
    const sessionId = encodeSafeSegment(groupExplicitSessionMatch[2]!);
    return groupId && sessionId ? appendExtraQuery(`/groups/${groupId}?sessionId=${sessionId}`, query) : null;
  }
  const groupShortSessionMatch = /^groups?\/([^/]+)\/(?!sessions$)([^/]+)$/i.exec(normalized);
  if (groupShortSessionMatch) {
    const groupId = encodeSafeSegment(groupShortSessionMatch[1]!);
    const sessionId = encodeSafeSegment(groupShortSessionMatch[2]!);
    return groupId && sessionId ? appendExtraQuery(`/groups/${groupId}?sessionId=${sessionId}`, query) : null;
  }
  const groupMatch = /^groups?\/([^/]+)(?:\/sessions)?$/i.exec(normalized);
  if (groupMatch) {
    const groupId = encodeSafeSegment(groupMatch[1]!);
    return groupId ? `/groups/${groupId}${query}` : null;
  }

  const flowRunMatch = /^(?:flows?|tasks?)\/([^/]+)\/runs\/([^/]+)$/i.exec(normalized);
  if (flowRunMatch) {
    const flowId = encodeSafeSegment(flowRunMatch[1]!);
    const runId = encodeSafeSegment(flowRunMatch[2]!);
    return flowId && runId ? `/flows/${flowId}/runs/${runId}${query}` : null;
  }
  const flowMatch = /^(?:flows?|tasks?)\/([^/]+)$/i.exec(normalized);
  if (flowMatch) {
    const flowId = encodeSafeSegment(flowMatch[1]!);
    return flowId ? `/flows/${flowId}${query}` : null;
  }
  if (/^(?:flows?|tasks?)$/i.test(normalized)) {
    return `/(tabs)/flows${query}`;
  }

  const runMatch = /^runs?\/([^/]+)$/i.exec(normalized);
  if (runMatch) {
    const runId = encodeSafeSegment(runMatch[1]!);
    return runId ? `/runs/${runId}${query}` : null;
  }
  if (/^runs?$/i.test(normalized)) {
    return `/runs${query}`;
  }

  const scheduleMatch = /^schedules?\/([^/]+)$/i.exec(normalized);
  if (scheduleMatch) {
    const scheduleId = encodeSafeSegment(scheduleMatch[1]!);
    return scheduleId ? `/schedules/${scheduleId}${query}` : null;
  }
  if (/^schedules?$/i.test(normalized)) {
    return `/schedules${query}`;
  }

  if (/^settings\/(?:mcp|capabilities)$/i.test(normalized)) {
    if (/(?:^\?|&)tab=/i.test(query)) {
      return `/settings/capabilities${query}`;
    }
    return appendExtraQuery('/settings/capabilities?tab=mcp', query);
  }
  const settingsSubMatch = /^settings\/([^/]+)$/i.exec(normalized);
  if (settingsSubMatch) {
    const section = safeDecodeSegment(settingsSubMatch[1]!).toLowerCase();
    if (MOBILE_SETTINGS_SUBROUTES.has(section)) {
      return `/settings/${section}${query}`;
    }
    return `/(tabs)/settings${query}`;
  }
  if (/^settings$/i.test(normalized)) {
    return `/(tabs)/settings${query}`;
  }

  return null;
}

export interface InterceptDeepLinkOptions {
  /** True when invoked for the app's cold-start initial URL (`redirectSystemPath({ initial: true })`). */
  initial?: boolean;
  /** Optional override for whether `/incoming-share` is already mounted on the stack. */
  isIncomingShareActive?: boolean;
}

/**
 * Pure deep-link interceptor called by `app/+native-intent.ts` and notification tap handlers.
 * - Strips all query secrets from `tidehand://pair?...` and redirects cleanly to `/pair`;
 * - Defers `tidehand://dataUrl=...` (native share-extension callback URL) to `NativeShareIntentBridge`
 *   so Expo Router never stacks a duplicate `/incoming-share` route on warm start (returns `''`)
 *   and boots the regular home stack on cold start (returns `'/'`);
 * - Parses multi-host push deep links `tidehand://host/<hostId>[/<subPath>]`
 *   so the active host switches before opening the target screen (M14 §4);
 * - Resolves host-less `tidehand://...` links via the same route table and falls back
 *   safely to `/` for bare or unrecognized `tidehand://` URIs so Expo Router never shows
 *   its built-in Unmatched Route screen.
 */
export function interceptIncomingDeepLink(path: string, options?: InterceptDeepLinkOptions): string {
  const trimmed = path.trim();
  if (!trimmed) return '/';

  if (/^tidehand:\/\/\/?pair(?:\?|$)/i.test(trimmed)) {
    setPendingPairUri(trimmed.replace(/^tidehand:\/\/\//i, 'tidehand://'));
    return '/pair';
  }
  if (/^tidehand:\/\/\/?share(?:\?|$)/i.test(trimmed)) {
    const parsed = ingestIncomingShareUri(trimmed.replace(/^tidehand:\/\/\//i, 'tidehand://'), undefined, {
      deferNavigation: Boolean(options?.initial),
    });
    if (!parsed) {
      return options?.initial ? '/' : '';
    }
    if (options?.initial) {
      // Cold start boots `/` (`EntryIndex`) first; `NativeShareIntentBridge` presents
      // `/incoming-share` once `bootReady` settles and App Lock clears.
      return '/';
    }
    const shareActive = options?.isIncomingShareActive ?? isIncomingShareScreenActive();
    if (shareActive) {
      return '';
    }
    return '/incoming-share';
  }
  if (/^tidehand:\/\/\/?dataUrl=/i.test(trimmed)) {
    return options?.initial ? '/' : '';
  }

  const hostScoped = /^tidehand:\/\/\/?host\/([^/?#]+)(?:\/([^?#]*))?(\?[^#]*)?(?:#.*)?$/i.exec(trimmed);
  if (hostScoped) {
    if (!isValidRouteSegment(hostScoped[1]!)) return '/';
    const targetHostId = safeDecodeSegment(hostScoped[1]!);
    const subPath = (hostScoped[2] ?? '').replace(/^\/+|\/+$/g, '');
    const query = hostScoped[3] ?? '';
    setPendingHostSwitchId(targetHostId);
    return resolveMobileEntityRoute(subPath, query) ?? '/(tabs)/bots';
  }

  const schemeMatch = /^tidehand:\/\/([^?#]*?)(\?[^#]*)?(?:#.*)?$/i.exec(trimmed);
  if (schemeMatch) {
    const rawSubPath = (schemeMatch[1] ?? '').replace(/^\/+|\/+$/g, '');
    const query = schemeMatch[2] ?? '';
    if (!rawSubPath) return '/';
    return resolveMobileEntityRoute(rawSubPath, query) ?? '/';
  }

  return trimmed;
}
