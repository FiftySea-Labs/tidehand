import type { MobileProjectConversationSummary as Row } from './projectClient';

export type ConversationSearchRequest = {
  query: string;
  source: readonly Row[];
  search?: (query: string) => Promise<Row[]>;
  active?: boolean;
  revision: number;
};
export type SearchSnapshot = { request: ConversationSearchRequest; rows: Row[] };

/** The consumer checks request identity in render as well as cancelling late responses. */
export function startConversationSearch(
  request: ConversationSearchRequest,
  debounced: string,
  publish: (value: SearchSnapshot | null) => void,
) {
  publish(null);
  const { query, search } = request;
  if (!search || !query || query !== debounced.trim() || request.active === false) return;
  let cancelled = false;
  void search(query)
    .then((rows) => {
      if (!cancelled) publish({ request, rows });
    })
    .catch(() => {
      if (!cancelled) publish(null);
    });
  return () => {
    cancelled = true;
  };
}
