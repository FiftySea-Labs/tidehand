import { useEffect, useMemo, useState } from 'react';
import type { MobileProjectConversationSummary as Row } from './projectClient';
import {
  startConversationSearch,
  type ConversationSearchRequest,
  type SearchSnapshot,
} from './projectConversationSearch';

/** Host rows define search freshness. Streaming changes only affect the local projection. */
export function useProjectConversationSearch(
  params: ConversationSearchRequest & {
    debouncedQuery: string;
    enrich?: (rows: readonly Row[]) => Row[];
  },
) {
  const { source, search, query, active, revision, debouncedQuery, enrich } = params;
  const [snapshot, setSnapshot] = useState<SearchSnapshot | null>(null);
  const request = useMemo(
    () => ({ source, search, query, active, revision }),
    [source, search, query, active, revision],
  );
  useEffect(() => startConversationSearch(request, debouncedQuery, setSnapshot), [request, debouncedQuery]);
  const hits = snapshot?.request === request ? snapshot.rows : undefined;
  const allRows = useMemo(() => enrich?.(source) ?? source, [source, enrich]);
  const sourceConversations = useMemo(() => (hits ? (enrich?.(hits) ?? hits) : allRows), [hits, enrich, allRows]);
  return { sourceConversations, allRows };
}
