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

/**
 * Pure deep-link interceptor called by `app/+native-intent.ts`.
 * - Strips all query secrets from `tidehand://pair?...` and redirects cleanly to `/pair`;
 * - Parses multi-host push deep links `tidehand://host/<hostId>/(attention|bots|flows|runs)/...`
 *   so the active host switches before opening the target screen (M14 §4).
 */
export function interceptIncomingDeepLink(path: string): string {
  const trimmed = path.trim();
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

  const hostScoped = /^tidehand:\/\/host\/([^/?#]+)\/([^?#]+?)(\?.*)?$/i.exec(trimmed);
  if (hostScoped) {
    const targetHostId = decodeURIComponent(hostScoped[1]!);
    const subPath = hostScoped[2]!.replace(/^\/+/, '');
    const query = hostScoped[3] ?? '';
    setPendingHostSwitchId(targetHostId);

    const attMatch = /^attention\/([^/]+)$/i.exec(subPath);
    if (attMatch) {
      const extraQuery = query.startsWith('?') ? `&${query.slice(1)}` : '';
      return `/(tabs)/inbox?attentionId=${encodeURIComponent(attMatch[1]!)}${extraQuery}`;
    }
    const botSessionMatch = /^bots\/([^/]+)\/sessions\/([^/]+)$/i.exec(subPath);
    if (botSessionMatch) {
      return `/bots/${encodeURIComponent(botSessionMatch[1]!)}?sessionId=${encodeURIComponent(botSessionMatch[2]!)}`;
    }
    const botMatch = /^bots?\/([^/]+)$/i.exec(subPath);
    if (botMatch) {
      return `/bots/${encodeURIComponent(botMatch[1]!)}${query}`;
    }
    const groupSessionMatch = /^groups\/([^/]+)\/([^/]+)$/i.exec(subPath);
    if (groupSessionMatch) {
      return `/groups/${encodeURIComponent(groupSessionMatch[1]!)}?sessionId=${encodeURIComponent(groupSessionMatch[2]!)}`;
    }
    const groupMatch = /^groups\/([^/]+)$/i.exec(subPath);
    if (groupMatch) {
      return `/groups/${encodeURIComponent(groupMatch[1]!)}${query}`;
    }
    const flowMatch = /^(?:flows?|tasks?)\/([^/]+)$/i.exec(subPath);
    if (flowMatch) {
      return `/flows/${encodeURIComponent(flowMatch[1]!)}${query}`;
    }
    const runMatch = /^runs\/([^/]+)$/i.exec(subPath);
    if (runMatch) {
      return `/runs/${encodeURIComponent(runMatch[1]!)}${query}`;
    }
    if (/^runs$/i.test(subPath)) {
      return `/runs${query}`;
    }
    if (/^settings\/(?:mcp|capabilities)$/i.test(subPath)) {
      return '/settings/capabilities?tab=mcp';
    }
    return '/(tabs)/bots';
  }

  const hostNav = /^tidehand:\/\/(bots?|flows?|tasks?|runs?|inbox|settings)(?:\/([^?]+))?(\?.*)?$/i.exec(trimmed);
  if (hostNav) {
    const rawSection = hostNav[1]!.toLowerCase();
    const section =
      rawSection === 'bot' || rawSection === 'bots'
        ? 'bots'
        : rawSection === 'flow' || rawSection === 'flows' || rawSection === 'task' || rawSection === 'tasks'
          ? 'flows'
          : rawSection === 'run' || rawSection === 'runs'
            ? 'runs'
            : rawSection;
    const entityId = hostNav[2];
    const query = hostNav[3] ?? '';
    if (section === 'bots' && entityId) return `/bots/${encodeURIComponent(entityId)}${query}`;
    if (section === 'flows' && entityId) return `/flows/${encodeURIComponent(entityId)}${query}`;
    if (section === 'runs') return entityId ? `/runs/${encodeURIComponent(entityId)}${query}` : `/runs${query}`;
    return `/(tabs)/${section}${query}`;
  }
  return trimmed || '/';
}
