import type { SessionHubStatusFilter } from '@tidehand/composer-kit';
import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { type Accessor, createEffect, createMemo, createSignal } from 'solid-js';
import { createHostQuery } from '../../app/host';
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
}) {
  const [statusFilter, setStatusFilter] = createSignal<SessionHubStatusFilter>('active');
  const [includeAutomation, setIncludeAutomation] = createSignal(readSessionsPrefs().includeAutomation);
  const [deletedKeys, setDeletedKeys] = createSignal<ReadonlySet<string>>(new Set());

  const archiveFilter = (): 'active' | 'archived' | 'all' => {
    const status = statusFilter();
    return status === 'archived' || status === 'all' ? status : 'active';
  };
  const overview = createHostQuery<SessionsOverviewResponseDto>(
    'sessions.overview',
    () => {
      if (!opts.hostScopeReady() || opts.page() !== 'sessions') return undefined;
      return {
        status: archiveFilter(),
        includeAutomation: includeAutomation(),
      };
    },
    true,
    { scopes: ['bot_sessions', 'group_sessions', 'runs', 'attention', 'projects', 'bots', 'group_chats'] },
  );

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
        isSessions: opts.page() === 'sessions',
        empty: parsedRoute().kind === 'empty',
        first,
      };
    },
    ({ isSessions, empty, first }) => {
      if (isSessions && empty && first && !first.isLegacyEntityFallback) {
        go(buildSessionsRoute(first));
      }
    },
  );

  return {
    overview,
    parsedRoute,
    archiveFilter,
    statusFilter,
    setStatusFilter,
    includeAutomation,
    setIncludeAutomation,
    markSessionDeleted,
  };
}
