import { createEffect, createSignal } from 'solid-js';
import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { createHostQuery } from '../../app/host';
import type { SessionsSidebarProps } from './SessionsSidebar';
export function useSessionSearch(props: SessionsSidebarProps) {
  const [filterQuery, setFilterQuery] = createSignal('');
  const [searchTerm, setSearchTerm] = createSignal('');
  createEffect(
    () => filterQuery().trim(),
    (query) => {
      setSearchTerm('');
      if (!query) return;
      const timer = setTimeout(() => setSearchTerm(query), 160);
      return () => clearTimeout(timer);
    },
  );
  const search = createHostQuery<SessionsOverviewResponseDto>(
    'sessions.overview',
    () => {
      if (props.readOnly || !searchTerm() || searchTerm() !== filterQuery().trim()) return undefined;
      const status = props.statusFilter;
      return {
        query: searchTerm(),
        includeAutomation: props.includeAutomation,
        status: status === 'all' || status === 'archived' ? status : 'active',
      };
    },
    true,
    {
      partition: () => props.identity ?? '',
      scopes: ['bot_sessions', 'group_sessions', 'runs', 'attention', 'projects', 'bots', 'group_chats'],
    },
  );
  return { filterQuery, setFilterQuery, searchTerm, search };
}
