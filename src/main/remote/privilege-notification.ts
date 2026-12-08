import { normalizeLocale } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import type { RemotePrivilegeElevationEvent } from './gateway';

export interface HostSecurityNoticePayload {
  title: string;
  body: string;
  path: string;
}

export function dispatchPrivilegeElevationNotification(
  event: RemotePrivilegeElevationEvent,
  settings: { getLanguage?: () => string; notifySecurityEvent?: (p: HostSecurityNoticePayload) => void } | undefined,
  onChange: (detail: { scopes: string[] }) => void,
): void {
  settings?.notifySecurityEvent?.(buildPrivilegeElevationNotification(event, settings?.getLanguage?.() ?? 'en'));
  onChange({ scopes: ['remote'] });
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
