import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../channels/redact';

export const REMOTE_AUDIT_TABLE = 'remote_audit_logs';
export const MAX_REMOTE_AUDIT_ROWS = 2_000;
export const REMOTE_AUDIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type RemoteAuditEventType =
  | 'pair.approved'
  | 'pair.rejected'
  | 'session.connected'
  | 'session.disconnected'
  | 'run.started'
  | 'attention.responded'
  | 'attention.cancelled_by_requester'
  | 'high_risk.confirmed'
  | 'privilege.elevated'
  | 'privilege.denied'
  | 'device.revoked'
  | 'device.paused'
  | 'device.resumed'
  | 'remote.toggled'
  | 'acl.updated'
  | 'acl.high_risk_granted'
  | 'host_update.checked'
  | 'host_update.downloaded'
  | 'host_update.install_requested'
  | 'host_update.drain_cancelled';

export function resolveHostUpdateAuditEvent(action: string): RemoteAuditEventType {
  if (action === 'hostUpdates.check') return 'host_update.checked';
  if (
    action === 'hostUpdates.download' ||
    action === 'hostUpdates.pauseDownload' ||
    action === 'hostUpdates.resumeDownload'
  ) {
    return 'host_update.downloaded';
  }
  if (action === 'hostUpdates.cancelPendingRestart') return 'host_update.drain_cancelled';
  return 'host_update.install_requested';
}

export interface RemoteAuditRecord extends Item {
  id: string;
  ts: number;
  deviceId: string;
  deviceName: string;
  route?: 'lan' | 'overlay' | 'relay';
  event: RemoteAuditEventType;
  action?: string;
  summary: string;
  outcome: 'ok' | 'denied' | 'error';
}

const HOST_ABS_PATH_RE =
  /(?:\/(?:Users|private|var|Volumes|Applications|opt|etc|home|tmp)\/[^\s"'`<>|)\]]+|[A-Za-z]:\\[^\s"'`<>|)\]]+)/g;

function sanitizeAuditSummary(raw: string): string {
  const redacted = redactOutboundText(raw).replace(HOST_ABS_PATH_RE, (match) => {
    const leaf = basename(match.replace(/\\/g, '/'));
    return leaf ? `<host>/${leaf}` : '<host-path>';
  });
  return redacted.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Rolling desktop-only audit log for remote mobile operations (M16 §3.2).
 *
 * Privacy & retention invariants:
 * - Never persists full conversation text or secrets;
 * - Every summary is redacted and stripped of absolute host paths;
 * - Automatically retains at most 30 days and at most 2,000 newest entries.
 */
export function createRemoteAuditStore(store: Store, now: () => number = Date.now) {
  function prune(): number {
    const cutoff = now() - REMOTE_AUDIT_TTL_MS;
    const rows = store.list<RemoteAuditRecord>(REMOTE_AUDIT_TABLE).sort((a, b) => b.ts - a.ts);

    let removed = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.ts < cutoff || i >= MAX_REMOTE_AUDIT_ROWS) {
        store.remove(REMOTE_AUDIT_TABLE, row.id);
        removed++;
      }
    }
    return removed;
  }

  function record(entry: {
    deviceId: string;
    deviceName: string;
    route?: 'lan' | 'overlay' | 'relay';
    event: RemoteAuditEventType;
    action?: string;
    summary: string;
    outcome: 'ok' | 'denied' | 'error';
  }): RemoteAuditRecord {
    const row: RemoteAuditRecord = {
      id: randomUUID(),
      ts: now(),
      deviceId: entry.deviceId.slice(0, 128),
      deviceName: sanitizeAuditSummary(entry.deviceName || entry.deviceId).slice(0, 80),
      ...(entry.route ? { route: entry.route } : {}),
      event: entry.event,
      ...(entry.action ? { action: entry.action.slice(0, 96) } : {}),
      summary: sanitizeAuditSummary(entry.summary),
      outcome: entry.outcome,
    };
    store.put<RemoteAuditRecord>(REMOTE_AUDIT_TABLE, row);
    prune();
    return row;
  }

  function list(options: { limit?: number; deviceId?: string } = {}): RemoteAuditRecord[] {
    prune();
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const filterDevice = options.deviceId?.trim();
    return store
      .list<RemoteAuditRecord>(REMOTE_AUDIT_TABLE)
      .filter((row) => (!filterDevice ? true : row.deviceId === filterDevice))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
  }

  return { record, list, prune };
}

export type RemoteAuditStore = ReturnType<typeof createRemoteAuditStore>;

export function recordAttentionGatewayAudit(params: {
  audit?: RemoteAuditStore;
  store: Store;
  deviceId: string;
  deviceName: string;
  action: 'attention.respond' | 'attention.cancelRequest';
  input: Record<string, unknown>;
  ok: boolean;
  locationRequestType: string;
}): void {
  if (!params.audit) return;
  if (params.action === 'attention.cancelRequest') {
    params.audit.record({
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      event: 'attention.cancelled_by_requester',
      action: params.action,
      summary: 'Requester cancelled pending approval request',
      outcome: params.ok ? 'ok' : 'error',
    });
    return;
  }
  const decision = params.input.decision === 'deny' ? 'deny' : 'allow';
  const highRisk = params.input.confirmedHighRisk === true;
  const attentionId = typeof params.input.attentionId === 'string' ? params.input.attentionId.trim() : '';
  const attentionRecord = attentionId
    ? params.store.get<Item & { details?: Record<string, unknown> }>(STORE_TABLES.attention_requests, attentionId)
    : undefined;
  const isLocationRequest = attentionRecord?.details?.type === params.locationRequestType;
  params.audit.record({
    deviceId: params.deviceId,
    deviceName: params.deviceName,
    event: highRisk ? 'high_risk.confirmed' : 'attention.responded',
    action: params.action,
    summary: isLocationRequest
      ? `Location ${decision === 'allow' ? 'shared' : 'declined'}`
      : `Attention ${decision}${highRisk ? ' (high-risk confirmed)' : ''}`,
    outcome: params.ok ? 'ok' : 'error',
  });
}
