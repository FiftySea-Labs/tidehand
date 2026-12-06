import type { Item, Store } from '../../shared/host';
import { redactInlineSecrets } from '../policy/redact';
import {
  queryRecentRunsBySession,
  queryRecentToolReceiptsByRunIds,
  queryRecentTurnChangesBySession,
} from '../storage/indexed-queries';

const IGNORED_LEDGER_TOOLS = new Set(['tool_search', 'tool_describe', 'tool_call']);
const MAX_LEDGER_FILES = 16;
const MAX_LEDGER_TOOLS = 8;

type ToolReceiptRow = Item & {
  runId?: string;
  toolName?: string;
  status?: string;
  error?: string;
  updatedAt?: number;
};

/**
 * Builds a bounded, redacted `<working_state_ledger>` summarizing recent workspace
 * file modifications and tool executions for a session so cross-model / cross-harness
 * handoffs preserve concrete working state alongside the conversation excerpt.
 */
export function buildHandoffWorkingStateLedger(
  store: Store,
  sessionId: string | undefined,
  maxChars = 2_000,
): string | undefined {
  if (!sessionId || maxChars < 120) return undefined;

  const fileStatuses = new Map<string, string>();
  const turnChanges = queryRecentTurnChangesBySession(store, sessionId, 6);

  for (const change of turnChanges) {
    if (!Array.isArray(change.files)) continue;
    for (const file of change.files) {
      if (!file?.path || fileStatuses.has(file.path)) continue;
      const tag = file.status === 'added' ? '+' : file.status === 'deleted' ? '-' : 'M';
      fileStatuses.set(file.path, `${tag} ${file.path}`);
      if (fileStatuses.size >= MAX_LEDGER_FILES) break;
    }
    if (fileStatuses.size >= MAX_LEDGER_FILES) break;
  }

  const sessionRunIds = queryRecentRunsBySession(store, sessionId, 8).map((r) => r.id);

  const toolEntries: string[] = [];
  if (sessionRunIds.length > 0) {
    const receipts = queryRecentToolReceiptsByRunIds<ToolReceiptRow>(store, sessionRunIds, MAX_LEDGER_TOOLS * 2)
      .filter((row) => typeof row.toolName === 'string' && !IGNORED_LEDGER_TOOLS.has(row.toolName))
      .slice(0, MAX_LEDGER_TOOLS);
    for (const row of receipts) {
      const suffix = row.status === 'failed' && row.error ? `failed:${row.error}` : (row.status ?? 'confirmed');
      toolEntries.push(`- ${row.toolName} (${suffix})`);
    }
  }

  if (fileStatuses.size === 0 && toolEntries.length === 0) return undefined;

  const sections: string[] = ['<working_state_ledger>'];
  if (fileStatuses.size > 0) {
    sections.push('Modified workspace files (most recent first):');
    for (const line of fileStatuses.values()) {
      sections.push(`- ${redactInlineSecrets(line)}`);
    }
  }
  if (toolEntries.length > 0) {
    sections.push('Recent executed tools:');
    for (const line of toolEntries) {
      sections.push(redactInlineSecrets(line));
    }
  }
  sections.push('</working_state_ledger>');

  const rendered = sections.join('\n');
  if (rendered.length <= maxChars) return rendered;
  const closingTag = '\n</working_state_ledger>';
  const prefixBudget = Math.max(0, maxChars - closingTag.length);
  return `${rendered.slice(0, prefixBudget)}${closingTag}`;
}
