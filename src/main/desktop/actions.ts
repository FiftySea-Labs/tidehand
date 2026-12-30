import { randomUUID } from 'node:crypto';
import { HostError, type Data, type Handlers, type HostResponse } from '../../shared/host';
import { buildErrorRef, extractErrorDiagnostic } from '../diagnostics/error-ref';
import { createLogger } from '../diagnostics/logger';

const log = createLogger('ipc');
const SLOW_ACTION_MS = 300;
const DEFAULT_STUCK_ACTION_MS = 15_000;
const DEFAULT_LONG_RUNNING_STUCK_ACTION_MS = 120_000;
const QUIET_ACTIONS = new Set(['diagnostics.tail', 'diagnostics.getState']);
/**
 * Actions that block on native OS open/save dialogs where user think-time is unbounded;
 * never emit false-positive `ipc/STUCK_PENDING` warnings for them.
 */
const INTERACTIVE_DIALOG_ACTIONS = new Set([
  'files.select',
  'files.selectMultiple',
  'files.saveText',
  'artifacts.export',
  'library.revealOrOpen',
  'diagnostics.exportBundle',
  'diagnostics.pickBackupLocation',
  'diagnostics.exportMigrationArchive',
  'diagnostics.pickAndInspectMigrationArchive',
  'usage.export',
  'models.pickImportFile',
  'models.importFromFile',
]);
/**
 * Legitimately long-running runtime downloads, model probes, OAuth handshakes,
 * LLM builder turns, and OS permission prompts that routinely exceed 15s.
 */
const LONG_RUNNING_ACTIONS = new Set([
  'models.prepareRuntime',
  'models.updateRuntime',
  'models.updateAllRuntimes',
  'models.restorePinnedRuntime',
  'models.test',
  'models.testConnection',
  'models.login',
  'models.completeCodexLogin',
  'models.startOAuth',
  'flows.builder.send',
  'onboarding.planBlueprint',
  'systemPermissions.request',
  'diagnostics.createBackup',
  'diagnostics.restoreBackup',
  'diagnostics.setBackupLocation',
  'diagnostics.resetBackupLocation',
  'diagnostics.reclaimDatabaseSpace',
  'diagnostics.importMigrationArchive',
  'diagnostics.getStorageOverview',
]);

const DEFAULT_MAX_STRING_CHARS = 800_000;
// Base64 encoding expands 50 MiB raw attachments by 4/3 (~70 MB of characters).
const ATTACHMENT_DATA_MAX_STRING_CHARS = Math.ceil(50 * 1024 * 1024 * 1.4) + 16_384;

function valid(value: unknown, depth: number, state: { nodes: number; size: number; maxSize: number }): boolean {
  if (++state.nodes > 15_000 || depth > 16) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    state.size += value.length;
    return state.size <= state.maxSize;
  }
  if (Array.isArray(value)) return value.every((item) => valid(item, depth + 1, state));
  if (typeof value !== 'object' || !value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(
    ([key, item]) =>
      key.length < 160 &&
      key !== '__proto__' &&
      key !== 'constructor' &&
      (item === undefined || valid(item, depth + 1, state)),
  );
}

export interface CreateActionsOptions {
  onSessionMutation?: (action: string, input: Data) => void;
  onTrace?: (span: { category: 'ipc'; name: string; durationMs: number; ok: boolean; errorCode?: string }) => void;
  /** Emits a single warning if a non-quiet IPC handler stays pending longer than this threshold (defaults to 15000ms). */
  stuckActionMs?: number;
  /** Higher pending threshold for legitimately long-running actions (defaults to 120000ms). */
  longRunningStuckActionMs?: number;
  /** Optional logger override for deterministic unit testing. */
  logger?: Pick<typeof log, 'warn' | 'error' | 'trace'>;
}

export function createActions(handlers: Handlers, options: CreateActionsOptions = {}) {
  const actionLog = options.logger ?? log;
  const stuckActionMs = options.stuckActionMs ?? DEFAULT_STUCK_ACTION_MS;
  const longRunningStuckActionMs = options.longRunningStuckActionMs ?? DEFAULT_LONG_RUNNING_STUCK_ACTION_MS;
  return async (name: unknown, input: unknown = {}): Promise<HostResponse> => {
    const reqId = randomUUID().slice(0, 8);
    if (typeof name !== 'string' || !Object.hasOwn(handlers, name)) {
      actionLog.warn('Action unavailable', { action: String(name) }, { reqId, errRef: 'ipc/ACTION_UNAVAILABLE' });
      return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
    }
    const maxSize = name === 'attachments.stageFromData' ? ATTACHMENT_DATA_MAX_STRING_CHARS : DEFAULT_MAX_STRING_CHARS;
    if (
      !input ||
      Array.isArray(input) ||
      typeof input !== 'object' ||
      !valid(input, 0, { nodes: 0, size: 0, maxSize })
    ) {
      actionLog.warn('Invalid action input', { action: name }, { reqId, errRef: 'ipc/INVALID_INPUT' });
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }
    const startedAt = Date.now();
    const runId = typeof (input as Data).runId === 'string' ? ((input as Data).runId as string) : undefined;
    let stuckTimer: ReturnType<typeof setTimeout> | undefined;
    const effectiveStuckMs = LONG_RUNNING_ACTIONS.has(name) ? longRunningStuckActionMs : stuckActionMs;
    if (
      !QUIET_ACTIONS.has(name) &&
      !INTERACTIVE_DIALOG_ACTIONS.has(name) &&
      Number.isFinite(effectiveStuckMs) &&
      effectiveStuckMs > 0
    ) {
      stuckTimer = setTimeout(() => {
        actionLog.warn(
          `IPC action still pending: ${name}`,
          { action: name, elapsedMs: Date.now() - startedAt },
          { reqId, runId, errRef: 'ipc/STUCK_PENDING' },
        );
      }, effectiveStuckMs);
      stuckTimer.unref?.();
    }
    try {
      const value = await handlers[name](input as Data);
      if (
        /^(conversations|groupChats\.sessions)\.(create|rename|archive|restore|delete|setPinned|markUnread)$/.test(name)
      ) {
        try {
          options.onSessionMutation?.(name, input as Data);
        } catch {
          actionLog.warn('Failed to invalidate session views', { action: name });
        }
      }
      const durationMs = Date.now() - startedAt;
      if (!QUIET_ACTIONS.has(name)) {
        if (durationMs >= SLOW_ACTION_MS) {
          actionLog.warn(`Slow IPC action: ${name}`, { action: name, durationMs }, { reqId, runId });
          options.onTrace?.({ category: 'ipc', name, durationMs, ok: true });
        } else {
          actionLog.trace(`IPC ok: ${name}`, { action: name, durationMs }, { reqId, runId });
        }
      }
      return { ok: true, value };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const diag = extractErrorDiagnostic(error, 'ipc', { action: name, durationMs });
      if (error instanceof HostError) {
        actionLog.warn(`IPC host error: ${name} -> ${error.code}`, diag.details, {
          reqId,
          runId,
          errRef: diag.errRef,
        });
        options.onTrace?.({ category: 'ipc', name, durationMs, ok: false, errorCode: error.code });
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      const errRef = buildErrorRef(error, 'ipc');
      actionLog.error(`IPC unexpected failure: ${name}`, { action: name, durationMs, error }, { reqId, runId, errRef });
      options.onTrace?.({ category: 'ipc', name, durationMs, ok: false, errorCode: 'APPLICATION_ERROR' });
      return { ok: false, error: { code: 'APPLICATION_ERROR', details: { errRef } } };
    } finally {
      if (stuckTimer !== undefined) {
        clearTimeout(stuckTimer);
      }
    }
  };
}
