import { parsePairUri, type PairUriPayload } from '@tidehand/remote-protocol';
import { ingestIncomingShareUri } from '../features/share/incomingShareStore';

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

function encodeSegment(raw: string): string {
  return encodeURIComponent(safeDecodeSegment(raw));
}

function appendExtraQuery(baseWithQuery: string, query: string): string {
  const extra = query.startsWith('?') ? query.slice(1) : '';
  return extra ? `${baseWithQuery}&${extra}` : baseWithQuery;
}

/**
 * Resolves the post-scheme / post-host subpath of a `tidehand://` deep link
 * into a concrete Expo Router href, or `null` when unrecognized.
 */
function resolveMobileEntityRoute(subPath: string, query: string): string | null {
  const normalized = subPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) return null;

  const attMatch = /^attention\/([^/]+)$/i.exec(normalized);
  if (attMatch) {
    return appendExtraQuery(`/(tabs)/inbox?attentionId=${encodeSegment(attMatch[1]!)}`, query);
  }
  if (/^(?:attention|inbox)$/i.test(normalized)) {
    return `/(tabs)/inbox${query}`;
  }

  const botSessionMatch = /^bots?\/([^/]+)\/sessions\/([^/]+)$/i.exec(normalized);
  if (botSessionMatch) {
    return appendExtraQuery(
      `/bots/${encodeSegment(botSessionMatch[1]!)}?sessionId=${encodeSegment(botSessionMatch[2]!)}`,
      query,
    );
  }
  const botMatch = /^bots?\/([^/]+)$/i.exec(normalized);
  if (botMatch) {
    return `/bots/${encodeSegment(botMatch[1]!)}${query}`;
  }
  if (/^bots?$/i.test(normalized)) {
    return `/(tabs)/bots${query}`;
  }

  const groupSessionMatch = /^groups?\/([^/]+)(?:\/sessions)?\/([^/]+)$/i.exec(normalized);
  if (groupSessionMatch) {
    return appendExtraQuery(
      `/groups/${encodeSegment(groupSessionMatch[1]!)}?sessionId=${encodeSegment(groupSessionMatch[2]!)}`,
      query,
    );
  }
  const groupMatch = /^groups?\/([^/]+)$/i.exec(normalized);
  if (groupMatch) {
    return `/groups/${encodeSegment(groupMatch[1]!)}${query}`;
  }

  const flowRunMatch = /^(?:flows?|tasks?)\/([^/]+)\/runs\/([^/]+)$/i.exec(normalized);
  if (flowRunMatch) {
    return `/flows/${encodeSegment(flowRunMatch[1]!)}/runs/${encodeSegment(flowRunMatch[2]!)}${query}`;
  }
  const flowMatch = /^(?:flows?|tasks?)\/([^/]+)$/i.exec(normalized);
  if (flowMatch) {
    return `/flows/${encodeSegment(flowMatch[1]!)}${query}`;
  }
  if (/^(?:flows?|tasks?)$/i.test(normalized)) {
    return `/(tabs)/flows${query}`;
  }

  const runMatch = /^runs?\/([^/]+)$/i.exec(normalized);
  if (runMatch) {
    return `/runs/${encodeSegment(runMatch[1]!)}${query}`;
  }
  if (/^runs?$/i.test(normalized)) {
    return `/runs${query}`;
  }

  const scheduleMatch = /^schedules?\/([^/]+)$/i.exec(normalized);
  if (scheduleMatch) {
    return `/schedules/${encodeSegment(scheduleMatch[1]!)}${query}`;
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

/**
 * Pure deep-link interceptor called by `app/+native-intent.ts` and notification tap handlers.
 * - Strips all query secrets from `tidehand://pair?...` and redirects cleanly to `/pair`;
 * - Parses multi-host push deep links `tidehand://host/<hostId>[/<subPath>]`
 *   so the active host switches before opening the target screen (M14 §4);
 * - Resolves host-less `tidehand://...` links via the same route table and falls back
 *   safely to `/` for bare or unrecognized `tidehand://` URIs so Expo Router never shows
 *   its built-in Unmatched Route screen.
 */
export function interceptIncomingDeepLink(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '/';

  if (/^tidehand:\/\/pair(?:\?|$)/i.test(trimmed)) {
    setPendingPairUri(trimmed);
    return '/pair';
  }
  if (/^tidehand:\/\/share(?:\?|$)/i.test(trimmed)) {
    ingestIncomingShareUri(trimmed);
    return '/incoming-share';
  }
  if (/^tidehand:\/\/dataUrl=/i.test(trimmed)) {
    return '/incoming-share';
  }

  const hostScoped = /^tidehand:\/\/\/?host\/([^/?#]+)(?:\/([^?#]*))?(\?[^#]*)?(?:#.*)?$/i.exec(trimmed);
  if (hostScoped) {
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
