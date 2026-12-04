import type { DesktopStaticKey } from '@tidehand/i18n/desktop';
import type { SettingsPlaceId } from '../../../../shared/settings-places';

export interface SettingsSearchRuntimeContext {
  platform: 'darwin' | 'win32' | 'linux' | 'web';
  isDesktop: boolean;
  isRemoteHost: boolean;
  canManage: boolean;
}

export interface SettingSearchOptionMeta {
  value: string;
  labelKey: DesktopStaticKey;
  descriptionKey?: DesktopStaticKey;
  isVisible?: (ctx: SettingsSearchRuntimeContext) => boolean;
}

export interface SettingSearchEntry {
  /** Globally unique stable ID, e.g. 'appearance.fontSize'. */
  id: string;
  /** Target SettingsPlaceId validated against SETTINGS_PLACES. */
  placeId: SettingsPlaceId;
  /** Optional sub-tab inside a multi-tab settings page (e.g. 'local' | 'connected' in mcp). */
  subTab?: string;
  /** Exact DOM anchor (`data-setting-target="<anchorId>"`) to scroll to and highlight. */
  anchorId: string;
  /** Visible parent anchor when the exact control is hidden/unmounted. */
  fallbackAnchorId?: string;
  /** Collapsible panel ID to auto-expand before scrolling. */
  expandSectionId?: string;
  /** Localized display title & parent section heading. */
  titleKey: DesktopStaticKey;
  sectionKey: DesktopStaticKey;
  descriptionKey?: DesktopStaticKey;
  /** Optional additional synonym group keys from the i18n catalog. */
  synonymKeys?: readonly DesktopStaticKey[];
  /** Indexable enum/select options so users can search option labels directly. */
  options?: readonly SettingSearchOptionMeta[];
  /** Legacy IDs preserved for backwards-compatible deep links. */
  legacyAliases?: readonly string[];
  /** Dynamic visibility predicate; hidden items never leak into search results. */
  isVisible?: (ctx: SettingsSearchRuntimeContext) => boolean;
}

export interface SettingSearchModule {
  id: string;
  order: number;
  entries: readonly SettingSearchEntry[];
}

export function defineSettingsSearch<const T extends readonly SettingSearchEntry[]>(entries: T): T {
  return entries;
}
