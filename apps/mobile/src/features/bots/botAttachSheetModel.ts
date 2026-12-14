/**
 * Pure layout & visibility model for the Mobile composer `+` bottom sheet.
 * Kept free of React Native imports so unit tests execute directly under Node.
 */

export type MobileAttachSourceKind = 'camera' | 'library' | 'clipboard' | 'file';

export type MobileAttachMediaTileKind = Exclude<MobileAttachSourceKind, 'clipboard'>;

export interface BotAttachMediaTileSpec {
  readonly kind: MobileAttachMediaTileKind;
  readonly icon: 'camera' | 'image' | 'file';
  readonly labelKey: 'mobile.bots.attachTileCamera' | 'mobile.bots.attachTilePhotos' | 'mobile.bots.attachTileFiles';
  readonly a11yKey: 'chatAttachCamera' | 'chatAttachLibrary' | 'chatAttachFile';
  readonly testID: string;
}

export const BOT_ATTACH_MEDIA_TILES: readonly BotAttachMediaTileSpec[] = [
  {
    kind: 'camera',
    icon: 'camera',
    labelKey: 'mobile.bots.attachTileCamera',
    a11yKey: 'chatAttachCamera',
    testID: 'bot.attachSheet.camera',
  },
  {
    kind: 'library',
    icon: 'image',
    labelKey: 'mobile.bots.attachTilePhotos',
    a11yKey: 'chatAttachLibrary',
    testID: 'bot.attachSheet.library',
  },
  {
    kind: 'file',
    icon: 'file',
    labelKey: 'mobile.bots.attachTileFiles',
    a11yKey: 'chatAttachFile',
    testID: 'bot.attachSheet.file',
  },
] as const;

export type BotAttachShortcutKind = 'slash' | 'mention';

export interface BotAttachSheetVisibilityInput {
  hasClipboardImage: boolean;
  hasSlash: boolean;
  hasMention: boolean;
  locationEnabled: boolean;
}

export interface BotAttachSheetSections {
  readonly mediaTiles: readonly BotAttachMediaTileSpec[];
  readonly showClipboardShortcut: boolean;
  readonly shortcutItems: readonly BotAttachShortcutKind[];
  readonly showQuickInputSection: boolean;
  readonly showLocationSection: boolean;
  readonly showLocationDivider: boolean;
}

/**
 * Resolves the deterministic section visibility of the 1:1 BOT `+` sheet:
 * - Always shows the 3-column media tile strip (Camera / Photos / Files).
 * - Shows the clipboard image paste strip only when an image is detected on the clipboard.
 * - Shows the Quick input section only when `/` or `@` handlers are available.
 * - Shows the single-row dual-pill Share location entry only when location capability is enabled.
 */
export function resolveBotAttachSheetSections(input: BotAttachSheetVisibilityInput): BotAttachSheetSections {
  const shortcutItems: BotAttachShortcutKind[] = [];
  if (input.hasSlash) shortcutItems.push('slash');
  if (input.hasMention) shortcutItems.push('mention');
  const showQuickInputSection = shortcutItems.length > 0;
  const showLocationSection = Boolean(input.locationEnabled);

  return {
    mediaTiles: BOT_ATTACH_MEDIA_TILES,
    showClipboardShortcut: Boolean(input.hasClipboardImage),
    shortcutItems,
    showQuickInputSection,
    showLocationSection,
    showLocationDivider: showLocationSection,
  };
}

/**
 * Executes an async clipboard image metadata check with guaranteed silent fallback to `false`.
 */
export async function runSafeClipboardImageCheck(checkFn: () => Promise<boolean>): Promise<boolean> {
  try {
    return Boolean(await checkFn());
  } catch {
    return false;
  }
}

export interface LatestClipboardCheckRunner {
  refresh: (checkFn: () => Promise<boolean>, onResult: (hasImage: boolean) => void) => Promise<void>;
  cancel: () => void;
}

/**
 * Coordinates concurrent clipboard metadata refreshes with monotonic request sequencing
 * and cancellation so out-of-order or post-close responses never overwrite newer state.
 */
export function createLatestClipboardCheckRunner(): LatestClipboardCheckRunner {
  let cancelled = false;
  let latestSeq = 0;

  return {
    async refresh(checkFn, onResult) {
      const seq = ++latestSeq;
      const hasImage = await runSafeClipboardImageCheck(checkFn);
      if (!cancelled && seq === latestSeq) {
        onResult(hasImage);
      }
    },
    cancel() {
      cancelled = true;
    },
  };
}
