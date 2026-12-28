import type { RuntimeFetch } from '../../models/runtimes/download';
import type { CreateComputerUseOptions, MacPermissionsSnapshot } from '../../integrations/computer-use';
import type { PowerBlocker } from '../../remote';
import type { CoreSettingsHooks } from '../settings';
import type { SecretBackend } from '../secrets';

export interface CoreHostPlatformHooks {
  secretBackend: SecretBackend;
  fetchRuntimeAsset?: RuntimeFetch;
  powerBlocker?: PowerBlocker;
  settingsHooks?: Pick<CoreSettingsHooks, 'revealData' | 'openLoginItemsSettings' | 'notify'>;
  openExternalUrl?: (url: string) => Promise<void>;
  openPath?: (targetPath: string) => Promise<boolean>;
  showItemInFolder?: (targetPath: string) => void;
  previewFile?: (targetPath: string, displayName?: string) => boolean;
  trashItem?: (targetPath: string) => Promise<void>;
  copyToClipboard?: (text: string) => boolean;
  setBadgeCount?: (count: number) => void;
  showOpenDialog?: (options: {
    kind: 'file' | 'directory';
    multiSelections?: boolean;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string[] | undefined>;
  showSaveDialog?: (options: {
    defaultPath: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | undefined>;
  probeMacPermissions?: () => MacPermissionsSnapshot;
  probeMicPermission?: () => 'granted' | 'denied' | 'not-determined' | 'unsupported';
  requestMicPermission?: () => Promise<'granted' | 'denied' | 'unsupported'>;
  notifyMacAttention?: () => void;
  computerSafety?: CreateComputerUseOptions['safety'];
}
