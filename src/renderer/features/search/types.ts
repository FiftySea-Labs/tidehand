import type { IconName } from '../../ui/icons';

export type SearchResultGroup = 'recent' | 'settings' | 'actions' | 'models' | 'entities' | 'fulltext';

export type SearchScope = 'all' | 'settings' | 'commands' | 'entities';

export interface SearchHitItem {
  id: string;
  group: SearchResultGroup;
  title: string;
  subtitle?: string;
  badge?: string;
  icon: IconName;
  score: number;
  accentIcon?: boolean;
  /** Optional `[start, end)` highlight ranges on `title`. */
  titleHighlights?: readonly [number, number][];
  execute: () => void | Promise<void>;
}

export interface SearchProviderInput {
  rawQuery: string;
  query: string;
  scope: SearchScope;
  inSettings: boolean;
  recentIds: ReadonlySet<string>;
}

export interface SearchProvider {
  id: string;
  scopes: readonly SearchScope[];
  searchSync?: (input: SearchProviderInput) => SearchHitItem[];
}
