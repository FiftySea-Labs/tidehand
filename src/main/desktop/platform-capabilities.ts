export interface PlatformCapabilities {
  platform: NodeJS.Platform;
  arch: string;
  windowChrome: 'traffic_lights' | 'window_controls';
  cuaSupported: boolean;
  keyringAvailable: boolean;
  keyringFallbackHint?: string;
  touchIdAvailable: boolean;
  systemAuthAvailable: boolean;
}

export function detectPlatformCapabilities(
  options: {
    platform?: NodeJS.Platform;
    arch?: string;
    safeStorageAvailable?: boolean;
    touchIdAvailable?: boolean;
    systemAuthAvailable?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): PlatformCapabilities {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const safeStorageAvailable = options.safeStorageAvailable ?? (platform === 'darwin' || platform === 'win32');

  const isLinux = platform === 'linux';
  const hasLinuxSecretService = Boolean(
    env.DBUS_SESSION_BUS_ADDRESS || env.GNOME_KEYRING_CONTROL || env.KDE_FULL_SESSION,
  );
  const keyringAvailable = isLinux ? safeStorageAvailable && hasLinuxSecretService : safeStorageAvailable;
  const touchIdAvailable = options.touchIdAvailable ?? false;
  const systemAuthAvailable = options.systemAuthAvailable ?? touchIdAvailable;

  return {
    platform,
    arch,
    windowChrome: platform === 'darwin' ? 'traffic_lights' : 'window_controls',
    cuaSupported: platform === 'darwin',
    keyringAvailable,
    touchIdAvailable,
    systemAuthAvailable,
    ...(!keyringAvailable && isLinux
      ? {
          keyringFallbackHint:
            'No desktop Secret Service / Keyring detected. Install gnome-keyring or kwallet, or use encrypted local vault passphrase mode.',
        }
      : {}),
  };
}
