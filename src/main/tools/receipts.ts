import type { Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

export type ToolReceiptStatus = 'waiting' | 'intent' | 'confirmed' | 'failed' | 'unknown';

export interface ToolReceiptBase {
  readonly id: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly fingerprint: string;
}

export interface ToolReceiptWriter {
  markWaiting(): void;
  markIntent(): void;
  markConfirmed(): void;
  markFailed(errorCode: string): void;
  markUnknown(errorCode?: string): void;
}

/**
 * Shared `tool_receipts` state-machine writer used across host tool execution and
 * embedded MCP Apps so receipt transitions stay identical and auditable.
 */
export function createToolReceiptWriter(store: Store, base: ToolReceiptBase): ToolReceiptWriter {
  const write = (status: ToolReceiptStatus, error?: string) => {
    store.put(STORE_TABLES.tool_receipts, {
      ...base,
      status,
      ...(error ? { error } : {}),
      updatedAt: Date.now(),
    });
  };
  return {
    markWaiting: () => write('waiting'),
    markIntent: () => write('intent'),
    markConfirmed: () => write('confirmed'),
    markFailed: (errorCode: string) => write('failed', errorCode),
    markUnknown: (errorCode?: string) => write('unknown', errorCode),
  };
}
