import { randomUUID } from 'node:crypto';
import { normalizeLocale } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { RemotePrivilegeElevationEvent } from './gateway';

export const HOST_SECURITY_ALERTS_TABLE = STORE_TABLES.host_security_alerts;
export const HOST_SECURITY_ALERT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_HOST_SECURITY_ALERTS = 100;

export interface HostSecurityNoticePayload {
  title: string;
  body: string;
  path: string;
}

export interface HostSecurityAlertRecord extends Item {
  id: string;
  kind: 'remote_privilege_elevated';
  createdAt: number;
  deviceId: string;
  deviceName: string;
  clientKind?: 'mobile' | 'desktop';
  route?: 'lan' | 'overlay' | 'relay';
  action: string;
  entityKind: 'bot' | 'flow';
  entityId?: string;
  entityName?: string;
  fields: string[];
  summary: string;
  title: string;
  body: string;
  path: string;
}

/**
 * Persists a durable host-local security alert for a committed remote privilege
 * elevation so it remains visible in the Desktop Unified Inbox even if an OS
 * notification banner is missed or dismissed.
 */
export function persistPrivilegeElevationAlert(
  store: Store,
  event: RemotePrivilegeElevationEvent,
  language = 'en',
  nowMs: number = Date.now(),
): HostSecurityAlertRecord {
  const payload = buildPrivilegeElevationNotification(event, language);
  const record: HostSecurityAlertRecord = {
    id: event.alertId ?? randomUUID(),
    kind: 'remote_privilege_elevated',
    createdAt: nowMs,
    deviceId: event.deviceId,
    deviceName: event.deviceName,
    ...(event.clientKind ? { clientKind: event.clientKind } : {}),
    ...(event.route ? { route: event.route } : {}),
    action: event.action,
    entityKind: event.entityKind,
    ...(event.entityId ? { entityId: event.entityId } : {}),
    ...(event.entityName ? { entityName: event.entityName } : {}),
    fields: [...event.fields],
    summary: event.summary,
    title: payload.title,
    body: payload.body,
    path: payload.path,
  };
  store.put<HostSecurityAlertRecord>(HOST_SECURITY_ALERTS_TABLE, record);

  const cutoff = nowMs - HOST_SECURITY_ALERT_TTL_MS;
  const rows = store
    .list<HostSecurityAlertRecord>(HOST_SECURITY_ALERTS_TABLE)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.createdAt < cutoff || i >= MAX_HOST_SECURITY_ALERTS) {
      store.remove(HOST_SECURITY_ALERTS_TABLE, row.id);
    }
  }
  return record;
}

export function dispatchPrivilegeElevationNotification(
  event: RemotePrivilegeElevationEvent,
  settings: { getLanguage?: () => string; notifySecurityEvent?: (p: HostSecurityNoticePayload) => void } | undefined,
  onChange: (detail: { scopes: string[] }) => void,
  store?: Store,
): void {
  const language = settings?.getLanguage?.() ?? 'en';
  if (store && !event.alertId) {
    persistPrivilegeElevationAlert(store, event, language);
  }
  settings?.notifySecurityEvent?.(buildPrivilegeElevationNotification(event, language));
  onChange({ scopes: ['remote', HOST_SECURITY_ALERTS_TABLE] });
}

/**
 * Formats a localized macOS desktop security notification for a remote owner
 * privilege elevation event so the host user always sees auditable feedback.
 */
export function buildPrivilegeElevationNotification(
  event: RemotePrivilegeElevationEvent,
  language: string,
): HostSecurityNoticePayload {
  const t = translateForMain(normalizeLocale(language));
  const entity = event.entityName || event.entityId || (event.entityKind === 'flow' ? 'Flow' : 'BOT');
  const path =
    event.entityKind === 'flow' && event.entityId
      ? `flows/${event.entityId}`
      : event.entityKind === 'bot' && event.entityId
        ? `bots/${event.entityId}`
        : 'settings/remote';
  const title = t('main.notifications.remotePrivilegeElevatedTitle');
  const body =
    event.entityKind === 'flow'
      ? t('main.notifications.remotePrivilegeElevatedFlow', {
          device: event.deviceName || event.deviceId,
          entity,
          changes: event.summary,
        })
      : t('main.notifications.remotePrivilegeElevatedBot', {
          device: event.deviceName || event.deviceId,
          entity,
          changes: event.summary,
        });
  return { title, body, path };
}
