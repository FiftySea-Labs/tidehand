import type { SessionHubStatusFilter } from '@tidehand/composer-kit';
import type { RemoteHostPublicEntry } from '../remote/remote-clients-types';
import type { SessionHubItemLike } from '@tidehand/composer-kit';
import type { SessionPreview, CachedOverview, SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { type Accessor, createEffect, createMemo, createSignal } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { readSessionsPrefs } from './sessions-prefs';
import { buildSessionsRoute, parseSessionsRoute } from './sessions-routing';

/**
 * Encapsulates Desktop Sessions Hub live overview query, persisted filter state,
 * route parsing, deleted-item suppression (preventing bounce-back), and auto-opening
 * the top session when landing on bare `#/sessions`.
 */
export function useDesktopSessionsHub(opts: {
  hostScopeReady: Accessor<boolean>;
  page: Accessor<string>;
  parts: Accessor<string[]>;
  activeRemoteHost?: Accessor<RemoteHostPublicEntry | undefined>;
  activeHostId?: Accessor<string>;
}) {
  const [preferredStatus, saveStatus] = createSignal<SessionHubStatusFilter>('active');
  const [viewingCache, viewCached] = createSignal(false);
  const statusFilter = (): SessionHubStatusFilter => (viewingCache() && offline() ? 'active' : preferredStatus());
  const setStatusFilter = (next: SessionHubStatusFilter) => {
    viewCached(false);
    saveStatus(next);
  };
  const [includeAutomation, setIncludeAutomation] = createSignal(readSessionsPrefs().includeAutomation);
  const [deletedKeys, setDeletedKeys] = createSignal<ReadonlySet<string>>(new Set());

  const archiveFilter = (): 'active' | 'archived' | 'all' => {
    const status = statusFilter();
    return status === 'archived' || status === 'all' ? status : 'active';
  };
  const remote = () => opts.activeRemoteHost?.();
  const host = () => opts.activeHostId?.() ?? 'local';
  const offline = () => host() !== 'local' && remote()?.connectionState.kind !== 'online';
  const identity = createMemo(() =>
    JSON.stringify([host(), remote()?.fingerprint, remote()?.pairedAt, remote()?.effectiveAcl]),
  );
  createEffect(
    () => [host(), offline()],
    () => {
      viewCached(false);
    },
  );
  const connectionIdentity = () => JSON.stringify([identity(), offline(), remote()?.directoryRevision]);
  const live = createHostQuery<SessionsOverviewResponseDto>(
    'sessions.overview',
    () => {
      if (offline() || !opts.hostScopeReady() || opts.page() !== 'sessions') return undefined;
      return {
        status: archiveFilter(),
        includeAutomation: includeAutomation(),
      };
    },
    true,
    {
      partition: connectionIdentity,
      scopes: ['bot_sessions', 'group_sessions', 'runs', 'attention', 'projects', 'bots', 'group_chats'],
    },
  );

  const cached = createHostQuery<CachedOverview | null>(
    'remoteClients.sessionDirectory',
    () => {
      if (
        !opts.hostScopeReady() ||
        opts.page() !== 'sessions' ||
        !remote()?.effectiveAcl?.isOwner ||
        statusFilter() !== 'active'
      )
        return undefined;
      return { hostId: host(), includeAutomation: includeAutomation() };
    },
    false,
    { cache: 'none', partition: connectionIdentity },
  );
  const [expired, setExpired] = createSignal<number>();
  createEffect(
    () => cached.data()?.expiresAt,
    (expires) => {
      if (!expires) return;
      if (expires <= Date.now()) {
        setExpired(expires);
        return;
      }
      const timer = setTimeout(() => setExpired(expires), expires - Date.now());
      return () => clearTimeout(timer);
    },
  );
  const snapshot = createMemo(() => {
    const value = cached.data();
    if (!value || expired() === value.expiresAt || value.expiresAt <= Date.now()) return;
    return value;
  });
  const transportError = () =>
    ['RPC_TIMEOUT', 'HOST_OFFLINE', 'TRANSPORT_CLOSED', 'NETWORK_ERROR'].includes(
      (live.error() as { code?: string })?.code ?? '',
    );
  const fallback = () => offline() || (!live.data() && (transportError() || live.loading()));
  const readonly = () => offline() || !!live.error() || !!(fallback() && snapshot());
  const overview = {
    ...live,
    data: () => (fallback() ? snapshot() : live.error() && !transportError() ? undefined : live.data()),
    loading: () => !snapshot() && (offline() ? cached.loading() : live.loading()),
    refresh: () => {
      const current = host();
      if (current === 'local') {
        live.refresh();
        return;
      }
      void invoke('remoteClients.sessionDirectory', { hostId: current, refresh: true })
        .catch(() => null)
        .then(() => {
          if (current !== host()) return;
          cached.refresh();
          live.refresh();
        });
    },
  };
  const [preview, setPreview] = createSignal<
    SessionPreview & { title: string; sessionId: string; kind: 'bot' | 'group' }
  >();
  let request = 0;
  let inspected = false;
  createEffect(
    () => [opts.page(), identity()] as const,
    () => {
      inspected = false;
    },
  );
  function closePreview() {
    request++;
    setPreview(undefined);
  }
  createEffect(
    () => [identity(), snapshot(), opts.page(), readonly()] as const,
    () => {
      closePreview();
    },
  );
  createEffect(
    () => preview()?.expiresAt,
    (expires) => {
      if (!expires) return;
      const timer = setTimeout(closePreview, Math.max(0, expires - Date.now()));
      return () => clearTimeout(timer);
    },
  );
  async function openCached(item: SessionHubItemLike) {
    if (!snapshot() || !readonly()) return false;
    inspected = true;
    const ticket = ++request,
      id = identity();
    const result = await invoke<SessionPreview | null>('remoteClients.sessionDirectory', {
      hostId: host(),
      includeAutomation: includeAutomation(),
      target: { kind: item.kind, entityId: item.entityId, sessionId: item.sessionId, projectId: item.projectId },
    }).catch(() => null);
    if (id !== identity() || ticket !== request || !readonly() || !snapshot()) return true;
    if (!result || result.expiresAt <= Date.now()) return false;
    setPreview({ ...result, title: item.title, sessionId: item.sessionId, kind: item.kind });
    return true;
  }
  // Prune suppressed deleted keys once fresh host data arrives without them.
  createEffect(
    () => overview.data()?.generatedAt,
    () => {
      const items = overview.data()?.items;
      if (!items || deletedKeys().size === 0) return;
      const present = new Set(items.map((i) => `${i.kind}:${i.sessionId}`));
      setDeletedKeys((prev) => {
        const next = new Set<string>();
        for (const key of prev) {
          if (present.has(key)) next.add(key);
        }
        return next.size === prev.size ? prev : next;
      });
    },
  );

  function markSessionDeleted(kind: 'bot' | 'group', sessionId: string) {
    setDeletedKeys((prev) => {
      const next = new Set(prev);
      next.add(`${kind}:${sessionId}`);
      return next;
    });
  }

  const parsedRoute = createMemo(() => parseSessionsRoute(opts.parts()));

  createEffect(
    () => {
      const suppressed = deletedKeys();
      const items = overview.data()?.items ?? [];
      const first = items.find((item) => !suppressed.has(`${item.kind}:${item.sessionId}`));
      return {
        isSessions: opts.page() === 'sessions' && !readonly(),
        empty: parsedRoute().kind === 'empty',
        first,
      };
    },
    ({ isSessions, empty, first }) => {
      if (!inspected && isSessions && empty && first && !first.isLegacyEntityFallback) {
        go(buildSessionsRoute(first));
      }
    },
  );

  return {
    overview,
    readonly,
    offline,
    identity,
    openCached,
    preview,
    closePreview,
    parsedRoute,
    archiveFilter,
    statusFilter,
    setStatusFilter,
    viewCached: () => viewCached(true),
    includeAutomation,
    setIncludeAutomation,
    markSessionDeleted,
  };
}
