/**
 * Safe allowlisted mobile action handoff contracts (`mobile-action-handoff-v1`).
 *
 * Security & privacy invariants:
 * - Only four explicit user-tap actions are permitted: `open_maps`,
 *   `add_calendar_event`, `schedule_local_reminder`, and `share_text`.
 * - Actions NEVER auto-execute; every invocation requires a deliberate tap.
 * - Arbitrary URL schemes, shell commands, or unbounded payloads are rejected.
 */

import { normalizeMobileLocationSnapshot, type MobileLocationSnapshot } from './mobile-context';

export const MOBILE_ACTION_HANDOFF_CAPABILITY = 'mobile-action-handoff-v1';

export const MAX_MOBILE_ACTIONS_PER_CARD = 4;
export const MAX_REMINDER_DELAY_MINUTES = 43_200; // 30 days
export const MAX_MOBILE_ACTION_CARD_BYTES = 8_192;

export type MobileMapsAction = {
  id: string;
  kind: 'open_maps';
  label: string;
  query: string;
  latitude?: number;
  longitude?: number;
};

export type MobileCalendarAction = {
  id: string;
  kind: 'add_calendar_event';
  label: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  notes?: string;
};

export type MobileReminderAction = {
  id: string;
  kind: 'schedule_local_reminder';
  label: string;
  title: string;
  body?: string;
  triggerAt?: string;
  delayMinutes?: number;
};

export type MobileShareTextAction = {
  id: string;
  kind: 'share_text';
  label: string;
  title?: string;
  text: string;
};

export type MobileHandoffAction =
  | MobileMapsAction
  | MobileCalendarAction
  | MobileReminderAction
  | MobileShareTextAction;

export type MobileActionCardBlock = {
  id: string;
  kind: 'mobile_actions';
  title: string;
  description?: string;
  actions: MobileHandoffAction[];
};

const SAFE_ACTION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const UTF8_ENCODER = new TextEncoder();
const MAX_REMINDER_WINDOW_MS = MAX_REMINDER_DELAY_MINUTES * 60_000;
const MIN_REMINDER_AHEAD_MS = 5_000;

function cleanString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function isBoundedCoord(raw: unknown, min: number, max: number): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= min && raw <= max;
}

function parseIsoDateMs(raw: unknown): { iso: string; ms: number } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

export function normalizeMobileHandoffAction(raw: unknown, index: number): MobileHandoffAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawId =
    typeof rec.id === 'string' && SAFE_ACTION_ID_RE.test(rec.id.trim()) ? rec.id.trim() : `act-${index + 1}`;
  const label = cleanString(rec.label, 80);
  if (!label) return null;

  switch (rec.kind) {
    case 'open_maps': {
      const query = cleanString(rec.query, 200);
      if (!query) return null;
      const hasLat = rec.latitude !== undefined && rec.latitude !== null;
      const hasLng = rec.longitude !== undefined && rec.longitude !== null;
      if (hasLat !== hasLng) return null;
      if (hasLat && hasLng) {
        if (!isBoundedCoord(rec.latitude, -90, 90) || !isBoundedCoord(rec.longitude, -180, 180)) {
          return null;
        }
        return {
          id: rawId,
          kind: 'open_maps',
          label,
          query,
          latitude: rec.latitude,
          longitude: rec.longitude,
        };
      }
      return { id: rawId, kind: 'open_maps', label, query };
    }

    case 'add_calendar_event': {
      const title = cleanString(rec.title, 140);
      const start = parseIsoDateMs(rec.startAt);
      const end = parseIsoDateMs(rec.endAt);
      if (!title || !start || !end || end.ms <= start.ms) return null;
      const location = cleanString(rec.location, 200);
      const notes = cleanString(rec.notes, 1_000);
      return {
        id: rawId,
        kind: 'add_calendar_event',
        label,
        title,
        startAt: start.iso,
        endAt: end.iso,
        ...(location ? { location } : {}),
        ...(notes ? { notes } : {}),
      };
    }

    case 'schedule_local_reminder': {
      const title = cleanString(rec.title, 140);
      if (!title) return null;
      const body = cleanString(rec.body, 400);
      const parsedTrigger = rec.triggerAt !== undefined ? parseIsoDateMs(rec.triggerAt) : null;
      const delayMinutes =
        typeof rec.delayMinutes === 'number' &&
        Number.isFinite(rec.delayMinutes) &&
        rec.delayMinutes >= 1 &&
        rec.delayMinutes <= MAX_REMINDER_DELAY_MINUTES
          ? Math.round(rec.delayMinutes)
          : undefined;
      if (!parsedTrigger && delayMinutes === undefined) return null;
      return {
        id: rawId,
        kind: 'schedule_local_reminder',
        label,
        title,
        ...(body ? { body } : {}),
        ...(parsedTrigger ? { triggerAt: parsedTrigger.iso } : {}),
        ...(delayMinutes !== undefined ? { delayMinutes } : {}),
      };
    }

    case 'share_text': {
      const text = cleanString(rec.text, 2_000);
      if (!text) return null;
      const title = cleanString(rec.title, 140);
      return {
        id: rawId,
        kind: 'share_text',
        label,
        ...(title ? { title } : {}),
        text,
      };
    }

    default:
      return null;
  }
}

export function normalizeMobileActionCard(raw: unknown): MobileActionCardBlock | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== 'mobile_actions') return null;
  const id = cleanString(rec.id, 120);
  const title = cleanString(rec.title, 120);
  if (!id || !title || !Array.isArray(rec.actions)) return null;
  if (rec.actions.length === 0 || rec.actions.length > MAX_MOBILE_ACTIONS_PER_CARD) return null;

  const seenIds = new Set<string>();
  const actions: MobileHandoffAction[] = [];
  for (let i = 0; i < rec.actions.length; i++) {
    const normalized = normalizeMobileHandoffAction(rec.actions[i], i);
    if (!normalized || seenIds.has(normalized.id)) return null;
    seenIds.add(normalized.id);
    actions.push(normalized);
  }
  const description = cleanString(rec.description, 400);
  const block: MobileActionCardBlock = {
    id,
    kind: 'mobile_actions',
    title,
    ...(description ? { description } : {}),
    actions,
  };
  if (UTF8_ENCODER.encode(JSON.stringify(block)).byteLength > MAX_MOBILE_ACTION_CARD_BYTES) return null;
  return block;
}

function encodeGeoLabel(value: string): string {
  return encodeURIComponent(value).replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/**
 * Converts a validated `MobileLocationSnapshot` into a safe `open_maps` action.
 * City snapshots strictly omit coordinates; precise snapshots include validated
 * latitude and longitude for exact navigation.
 */
export function buildOpenMapsActionForLocation(
  rawLocation: MobileLocationSnapshot | null | undefined,
  id = 'message-location',
): MobileMapsAction | null {
  const location = normalizeMobileLocationSnapshot(rawLocation);
  if (!location) return null;
  const safeId = SAFE_ACTION_ID_RE.test(id) ? id : 'message-location';
  const query = cleanString(location.label, 200);
  if (!query) return null;
  const label = cleanString(location.label, 80) ?? query.slice(0, 80);
  if (
    location.precision === 'precise' &&
    isBoundedCoord(location.latitude, -90, 90) &&
    isBoundedCoord(location.longitude, -180, 180)
  ) {
    return {
      id: safeId,
      kind: 'open_maps',
      label,
      query,
      latitude: location.latitude,
      longitude: location.longitude,
    };
  }
  return {
    id: safeId,
    kind: 'open_maps',
    label,
    query,
  };
}

/**
 * Builds a platform-appropriate safe Maps navigation URL for `open_maps`.
 */
export function buildSafeMapsUrl(
  action: Pick<MobileMapsAction, 'query' | 'latitude' | 'longitude'>,
  platform: 'ios' | 'android' | 'web' | 'google_web',
): string {
  const safeQuery = cleanString(action.query, 200) ?? '';
  const encodedQuery = encodeURIComponent(safeQuery);
  const hasCoords = isBoundedCoord(action.latitude, -90, 90) && isBoundedCoord(action.longitude, -180, 180);
  if (platform === 'ios') {
    return hasCoords
      ? `maps://?q=${encodedQuery}&ll=${action.latitude},${action.longitude}`
      : `maps://?q=${encodedQuery}`;
  }
  if (platform === 'android') {
    const geoLabel = encodeGeoLabel(safeQuery);
    return hasCoords
      ? `geo:${action.latitude},${action.longitude}?q=${action.latitude},${action.longitude}(${geoLabel})`
      : `geo:0,0?q=${geoLabel}`;
  }
  if (platform === 'google_web') {
    return hasCoords
      ? `https://www.google.com/maps/search/?api=1&query=${action.latitude},${action.longitude}`
      : `https://www.google.com/maps/search/?api=1&query=${encodedQuery}`;
  }
  return hasCoords
    ? `https://maps.apple.com/?q=${encodedQuery}&ll=${action.latitude},${action.longitude}`
    : `https://maps.apple.com/?q=${encodedQuery}`;
}

/**
 * Resolves a reminder action into a future trigger Date within (now, now + 30d],
 * clamped at least 5 seconds ahead to avoid instant misfires.
 */
export function resolveReminderTriggerDate(
  action: Pick<MobileReminderAction, 'triggerAt' | 'delayMinutes'>,
  nowMs = Date.now(),
): Date | null {
  if (action.triggerAt) {
    const targetMs = Date.parse(action.triggerAt);
    if (Number.isNaN(targetMs)) return null;
    if (targetMs <= nowMs) return null;
    if (targetMs > nowMs + MAX_REMINDER_WINDOW_MS) return null;
    return new Date(Math.max(targetMs, nowMs + MIN_REMINDER_AHEAD_MS));
  }
  if (
    typeof action.delayMinutes === 'number' &&
    Number.isFinite(action.delayMinutes) &&
    action.delayMinutes >= 1 &&
    action.delayMinutes <= MAX_REMINDER_DELAY_MINUTES
  ) {
    return new Date(nowMs + Math.round(action.delayMinutes) * 60_000);
  }
  return null;
}

function escapeIcsText(value: string): string {
  return value
    .replace(CONTROL_CHAR_RE, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

function formatIcsUtc(iso: string): string {
  return new Date(iso)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Generates an RFC 5545 `.ics` file for graceful Desktop calendar handoff.
 */
export function buildCalendarIcsContent(action: MobileCalendarAction, uid = `tidehand-${action.id}`): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TideHand//Mobile Action Handoff//EN',
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(uid)}@tidehand.app`,
    `DTSTAMP:${formatIcsUtc(new Date().toISOString())}`,
    `DTSTART:${formatIcsUtc(action.startAt)}`,
    `DTEND:${formatIcsUtc(action.endAt)}`,
    `SUMMARY:${escapeIcsText(action.title)}`,
    ...(action.location ? [`LOCATION:${escapeIcsText(action.location)}`] : []),
    ...(action.notes ? [`DESCRIPTION:${escapeIcsText(action.notes)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}
