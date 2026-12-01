/**
 * Shared App Icon catalog and cross-platform identifier helpers.
 *
 * Kept in sync with `design/manifest.json` (`appIcons`). Identifiers cross IPC and
 * native mobile bridges and are persisted as written: append new IDs, never rename
 * shipped IDs. Unknown IDs gracefully normalize to `default`.
 */

export const APP_ICON_IDS = [
  'default',
  'porcelain',
  'abyssal',
  'coral',
  'copper',
  'glass',
  'blueprint',
] as const;

export type AppIconId = (typeof APP_ICON_IDS)[number];

export const DEFAULT_APP_ICON_ID: AppIconId = 'default';

export interface AppIconMetadata {
  id: AppIconId;
  labelEn: string;
  labelZh: string;
  isDefault: boolean;
  androidBackground: string;
  /** Native iOS alternate icon set name (`AppIcon-<id>`), or null for the primary icon. */
  iosAlternateName: string | null;
}

const IOS_ALTERNATE_PREFIX = 'AppIcon-';

export const APP_ICON_CATALOG: readonly AppIconMetadata[] = [
  {
    id: 'default',
    labelEn: 'Classic',
    labelZh: '经典暖炭',
    isDefault: true,
    androidBackground: '#1C1B1A',
    iosAlternateName: null,
  },
  {
    id: 'porcelain',
    labelEn: 'Porcelain',
    labelZh: '瓷白暖石',
    isDefault: false,
    androidBackground: '#F5F3F0',
    iosAlternateName: `${IOS_ALTERNATE_PREFIX}porcelain`,
  },
  {
    id: 'abyssal',
    labelEn: 'Abyssal',
    labelZh: '深海潮蓝',
    isDefault: false,
    androidBackground: '#111F33',
    iosAlternateName: `${IOS_ALTERNATE_PREFIX}abyssal`,
  },
  {
    id: 'coral',
    labelEn: 'Coral',
    labelZh: '珊瑚赤潮',
    isDefault: false,
    androidBackground: '#DC523A',
    iosAlternateName: `${IOS_ALTERNATE_PREFIX}coral`,
  },
  {
    id: 'copper',
    labelEn: 'Copper',
    labelZh: '暖铜金属',
    isDefault: false,
    androidBackground: '#1C1816',
    iosAlternateName: `${IOS_ALTERNATE_PREFIX}copper`,
  },
  {
    id: 'glass',
    labelEn: 'Glass',
    labelZh: '凝霜玻璃',
    isDefault: false,
    androidBackground: '#DAE4F0',
    iosAlternateName: `${IOS_ALTERNATE_PREFIX}glass`,
  },
  {
    id: 'blueprint',
    labelEn: 'Line',
    labelZh: '极简线条',
    isDefault: false,
    androidBackground: '#151618',
    iosAlternateName: `${IOS_ALTERNATE_PREFIX}blueprint`,
  },
] as const;

const CATALOG_BY_ID: Readonly<Record<AppIconId, AppIconMetadata>> = Object.fromEntries(
  APP_ICON_CATALOG.map((item) => [item.id, item]),
) as Record<AppIconId, AppIconMetadata>;

export function isAppIconId(value: unknown): value is AppIconId {
  return typeof value === 'string' && (APP_ICON_IDS as readonly string[]).includes(value);
}

export function normalizeAppIconId(value: unknown): AppIconId {
  return isAppIconId(value) ? value : DEFAULT_APP_ICON_ID;
}

export function getAppIconMetadata(id: AppIconId): AppIconMetadata {
  return CATALOG_BY_ID[id] ?? CATALOG_BY_ID[DEFAULT_APP_ICON_ID];
}

export function iosAlternateIconName(id: AppIconId): string | null {
  return getAppIconMetadata(id).iosAlternateName;
}

export function appIconIdFromIosName(name: string | null | undefined): AppIconId {
  if (!name || !name.startsWith(IOS_ALTERNATE_PREFIX)) return DEFAULT_APP_ICON_ID;
  const candidate = name.slice(IOS_ALTERNATE_PREFIX.length);
  return isAppIconId(candidate) && candidate !== DEFAULT_APP_ICON_ID ? candidate : DEFAULT_APP_ICON_ID;
}
