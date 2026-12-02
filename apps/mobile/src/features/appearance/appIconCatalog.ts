/**
 * Pure platform-agnostic Mobile App Icon catalog and native identifier helpers.
 *
 * Kept free of React Native imports so Node unit tests and Expo config tooling
 * can verify catalog parity directly.
 */

import type { SharedStaticKey } from '@tidehand/i18n/shared';

export const MOBILE_APP_ICON_IDS = [
  'default',
  'porcelain',
  'abyssal',
  'coral',
  'copper',
  'glass',
  'blueprint',
] as const;

export type MobileAppIconId = (typeof MOBILE_APP_ICON_IDS)[number];

export interface MobileAppIconDescriptor {
  id: MobileAppIconId;
  labelKey: SharedStaticKey;
  iosAlternateName: string | null;
}

const IOS_ALTERNATE_PREFIX = 'AppIcon-';

export const MOBILE_APP_ICON_CATALOG: readonly MobileAppIconDescriptor[] = [
  { id: 'default', labelKey: 'presets.appIcon.default', iosAlternateName: null },
  { id: 'porcelain', labelKey: 'presets.appIcon.porcelain', iosAlternateName: `${IOS_ALTERNATE_PREFIX}porcelain` },
  { id: 'abyssal', labelKey: 'presets.appIcon.abyssal', iosAlternateName: `${IOS_ALTERNATE_PREFIX}abyssal` },
  { id: 'coral', labelKey: 'presets.appIcon.coral', iosAlternateName: `${IOS_ALTERNATE_PREFIX}coral` },
  { id: 'copper', labelKey: 'presets.appIcon.copper', iosAlternateName: `${IOS_ALTERNATE_PREFIX}copper` },
  { id: 'glass', labelKey: 'presets.appIcon.glass', iosAlternateName: `${IOS_ALTERNATE_PREFIX}glass` },
  { id: 'blueprint', labelKey: 'presets.appIcon.blueprint', iosAlternateName: `${IOS_ALTERNATE_PREFIX}blueprint` },
] as const;

export function isMobileAppIconId(value: unknown): value is MobileAppIconId {
  return typeof value === 'string' && (MOBILE_APP_ICON_IDS as readonly string[]).includes(value);
}

export function normalizeMobileAppIconId(value: unknown): MobileAppIconId {
  return isMobileAppIconId(value) ? value : 'default';
}

export function toNativeAppIconName(id: MobileAppIconId, os: string): string | null {
  if (os === 'ios') {
    return id === 'default' ? null : `${IOS_ALTERNATE_PREFIX}${id}`;
  }
  return id;
}

export function fromNativeAppIconName(raw: string | null | undefined, os: string): MobileAppIconId {
  if (!raw) return 'default';
  if (os === 'ios') {
    if (!raw.startsWith(IOS_ALTERNATE_PREFIX)) return 'default';
    return normalizeMobileAppIconId(raw.slice(IOS_ALTERNATE_PREFIX.length));
  }
  return normalizeMobileAppIconId(raw);
}

export function filterCompiledIcons(availableNativeNames: readonly string[], os: string): MobileAppIconDescriptor[] {
  const compiledIds = new Set<MobileAppIconId>(['default']);
  for (const name of availableNativeNames) {
    compiledIds.add(fromNativeAppIconName(name, os));
  }
  return MOBILE_APP_ICON_CATALOG.filter((item) => compiledIds.has(item.id));
}
