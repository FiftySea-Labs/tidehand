import type { CachedConversationMeta, CachedSessionSnapshot, CachedGroupSessionSnapshot } from './workspace-cache';
import { MAX_CACHED_SESSIONS, MAX_CACHED_GROUP_SESSIONS, MAX_PAGES_CACHE_BYTES, utf8ByteLength } from './cache-budgets';

export interface WorkspacePagesDocument {
  v: 2;
  schemaRev?: 3;
  hostId: string;
  savedAt: number;
  writeId: string;
  conversationsByBot?: Record<string, CachedConversationMeta[]>;
  recentSessions: CachedSessionSnapshot[];
  recentGroupSessions?: CachedGroupSessionSnapshot[];
}

export function serializePagesWithBudget(doc: WorkspacePagesDocument): string {
  let current: WorkspacePagesDocument = doc;
  let serialized = JSON.stringify(current);
  if (utf8ByteLength(serialized) <= MAX_PAGES_CACHE_BYTES) return serialized;

  const shrinkLimits: ReadonlyArray<{ sessions: number; groupSessions: number; messages: number }> = [
    { sessions: MAX_CACHED_SESSIONS, groupSessions: MAX_CACHED_GROUP_SESSIONS, messages: 15 },
    { sessions: 4, groupSessions: 2, messages: 15 },
    { sessions: 2, groupSessions: 1, messages: 10 },
  ];
  for (const step of shrinkLimits) {
    current = {
      ...doc,
      recentSessions: doc.recentSessions
        .slice(0, step.sessions)
        .map((s) => ({ ...s, messages: s.messages.slice(-step.messages) })),
      recentGroupSessions: (doc.recentGroupSessions ?? [])
        .slice(0, step.groupSessions)
        .map((s) => ({ ...s, messages: s.messages.slice(-step.messages) })),
    };
    serialized = JSON.stringify(current);
    if (utf8ByteLength(serialized) <= MAX_PAGES_CACHE_BYTES) return serialized;
  }

  // Final fallback: keep conversation lists only.
  return JSON.stringify({
    ...doc,
    recentSessions: [],
    recentGroupSessions: [],
  });
}
