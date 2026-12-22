import { HostError, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { terminal } from './common';

export function normalizeGroupMembers(
  raw: unknown,
  maxMembers: number,
  assertActiveBot: (botId: string) => unknown,
): string[] {
  if (!Array.isArray(raw)) throw new HostError('INVALID_FIELD', { field: 'memberBotIds' });
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const botId = item.trim();
    if (seen.has(botId)) continue;
    assertActiveBot(botId);
    seen.add(botId);
    out.push(botId);
    if (out.length > maxMembers) {
      throw new HostError('GROUP_MEMBER_LIMIT_EXCEEDED', { max: maxMembers });
    }
  }
  if (out.length < 1) throw new HostError('GROUP_MEMBERS_REQUIRED');
  return out;
}

export function collectActiveSpeakingBotIds(store: Store, groupChatId: string): Set<string> {
  const active = new Set<string>();
  for (const run of store.list<Run>(STORE_TABLES.runs)) {
    if (
      run.request.trigger === 'group_message' &&
      run.request.target.groupChatId === groupChatId &&
      !terminal.has(run.status)
    ) {
      active.add(run.request.executor.id);
    }
  }
  return active;
}
