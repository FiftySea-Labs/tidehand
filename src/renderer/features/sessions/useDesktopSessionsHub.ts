import type { SessionHubStatusFilter } from '@tidehand/composer-kit';
import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { type Accessor, createEffect, createMemo, createSignal } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { go } from '../../app/navigation';
import { buildSessionsRoute, parseSessionsRoute } from './sessions-routing';

/**
 * Encapsulates Desktop Sessions Hub live overview query, status/automation filter state,
 * route parsing, and auto-opening the top session when landing on bare `#/sessions`.
 */
export function useDesktopSessionsHub(opts: {
  hostScopeReady: Accessor<boolean>;
  page: Accessor<string>;
  parts: Accessor<string[]>;
}) {
  const [statusFilter, setStatusFilter] = createSignal<SessionHubStatusFilter>('active');
  const [includeAutomation, setIncludeAutomation] = createSignal(false);

  const overview = createHostQuery<SessionsOverviewResponseDto>(
    'sessions.overview',
    () => {
      if (!opts.hostScopeReady() || opts.page() !== 'sessions') return undefined;
      const status = statusFilter();
      return {
        status: status === 'archived' ? 'archived' : status === 'all' ? 'all' : 'active',
        includeAutomation: includeAutomation(),
      };
    },
    true,
    { scopes: ['bot_sessions', 'group_sessions', 'runs', 'attention', 'projects', 'bots', 'group_chats'] },
  );

  const parsedRoute = createMemo(() => parseSessionsRoute(opts.parts()));

  createEffect(
    () => ({
      isSessions: opts.page() === 'sessions',
      empty: parsedRoute().kind === 'empty',
      first: overview.data()?.items?.[0],
    }),
    ({ isSessions, empty, first }) => {
      if (isSessions && empty && first) {
        go(buildSessionsRoute(first));
      }
    },
  );

  return {
    overview,
    parsedRoute,
    statusFilter,
    setStatusFilter,
    includeAutomation,
    setIncludeAutomation,
  };
}
