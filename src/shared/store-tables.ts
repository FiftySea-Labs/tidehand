import type { ApprovalRuleRecord, ControlActionRecord, Data, Item, Run, TurnChangeSetSummary } from './host';

/**
 * Minimal structural record definitions for core SQLite store tables.
 * Each extends `Item` so existing dynamic field reads remain 100% compatible
 * while giving `store.get` / `store.list` / `store.put` concrete default types.
 */
export type StoredBotRecord = Item & {
  name?: string;
  role?: string;
  workspacePath?: string;
  allowShell?: boolean;
  permissionPolicy?: string;
  historyEpoch?: number;
  archivedAt?: number;
};

export type StoredFlowRecord = Item & {
  name?: string;
  goal?: string;
  workspacePath?: string;
  allowShell?: boolean;
  permissionPolicy?: string;
  steps?: Data[];
  archivedAt?: number;
};

export type StoredSessionRecord = Item & {
  botId?: string;
  title?: string;
  archivedAt?: number;
  createdAt?: number;
  updatedAt?: number;
};

export type StoredMessageRecord = Item & {
  botId?: string;
  sessionId?: string;
  role?: string;
  text?: string;
  createdAt?: number;
};

export type StoredAttentionRecord = Item & {
  runId?: string;
  kind?: string;
  status?: string;
  details?: Data;
  createdAt?: number;
};

export type StoredScheduleRecord = Item & {
  name?: string;
  enabled?: boolean;
  executor?: { kind: 'bot' | 'flow'; id: string };
  cron?: string;
};

export type StoredToolReceiptRecord = Item & {
  runId?: string;
  toolName?: string;
  status?: string;
  summary?: string;
  createdAt?: number;
};

export type StoredGroupChatRecord = Item & {
  name?: string;
  memberBotIds?: string[];
  archivedAt?: number;
};

/**
 * Canonical SQLite table name -> record type map.
 * Used by `Store` overloads in `src/shared/host.ts` to provide compile-time
 * type inference for well-known tables without breaking dynamic/plugin tables.
 */
export interface StoreTableRecordMap {
  bots: StoredBotRecord;
  flows: StoredFlowRecord;
  sessions: StoredSessionRecord;
  messages: StoredMessageRecord;
  runs: Run;
  run_events: Item & { runId?: string; seq?: number; type?: string; data?: Data };
  attention_requests: StoredAttentionRecord;
  schedules: StoredScheduleRecord;
  control_actions: ControlActionRecord;
  approval_rules: ApprovalRuleRecord;
  turn_changes: TurnChangeSetSummary;
  tool_receipts: StoredToolReceiptRecord;
  group_chats: StoredGroupChatRecord;
  group_sessions: Item & { groupChatId?: string; title?: string };
  group_messages: Item & { groupChatId?: string; groupSessionId?: string; text?: string };
  memory: Item & { botId?: string; content?: string; tier?: string };
  skills: Item & { slug?: string; name?: string; enabled?: boolean };
  mcp_servers: Item & { name?: string; enabled?: boolean };
  attachments: Item & { name?: string; mimeType?: string; size?: number };
  artifacts: Item & { runId?: string; title?: string; kind?: string };
  bot_groups: Item & { name?: string; order?: number };
  flow_groups: Item & { name?: string; order?: number };
}

export type KnownStoreTable = keyof StoreTableRecordMap;
