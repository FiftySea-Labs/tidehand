import type { Item, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';

type DirectoryGrantRow = Item & {
  executor?: { kind?: string; id?: string };
  toolName?: string;
  access?: string;
  resourcePath?: string;
  revoked?: boolean;
  expiresAt?: number;
  ruleId?: string;
  purpose?: string;
};

/**
 * Collects active non-rule read-only and writable granted directory paths
 * for a BOT so prompt context stays aligned with live directory grants.
 */
export function collectBotPromptDirectoryGrants(
  store: Store,
  botId: string,
  nowMs: number,
): { readGrantDirs: string[]; writeGrantDirs: string[] } {
  const readSet = new Set<string>();
  const writeSet = new Set<string>();
  for (const grant of store.list<DirectoryGrantRow>(STORE_TABLES.grants)) {
    if (grant.revoked) continue;
    if (grant.expiresAt && grant.expiresAt <= nowMs) continue;
    if (grant.executor?.kind !== 'bot' || grant.executor?.id !== botId) continue;
    const dir = typeof grant.resourcePath === 'string' ? grant.resourcePath : '';
    if (!dir) continue;
    if (grant.toolName === 'write_file' && grant.access === 'write' && !grant.ruleId && !grant.purpose) {
      writeSet.add(dir);
    } else if (grant.toolName === 'read_file' && !grant.ruleId && !grant.purpose) {
      readSet.add(dir);
    }
  }
  return { readGrantDirs: [...readSet], writeGrantDirs: [...writeSet] };
}
