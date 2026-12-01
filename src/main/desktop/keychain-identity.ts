import { isAbsolute, join } from 'node:path';

export interface DesktopAppIdentityInput {
  isPackaged: boolean;
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  defaultAppDataDir: string;
}

export interface DesktopAppIdentity {
  /** Electron `app.name`, which macOS `safeStorage` uses as `<appName> Safe Storage`. */
  appName: 'TideHand' | 'TideHandDev';
  /** Explicit `userData` directory override when isolated from the default packaged profile. */
  userDataDir?: string;
  isolatedDev: boolean;
}

/**
 * Resolves the desktop process's Electron app name and `userData` path so
 * unpackaged dev/test launches use an isolated `TideHandDev Safe Storage`
 * Keychain service and profile directory instead of polluting the packaged
 * `TideHand Safe Storage` Keychain ACL.
 */
export function resolveDesktopAppIdentity(input: DesktopAppIdentityInput): DesktopAppIdentity {
  const testDirectory = input.argv
    .find((value) => value.startsWith('--tidehand-test-data='))
    ?.slice('--tidehand-test-data='.length);
  const validTestDir = testDirectory && isAbsolute(testDirectory) ? testDirectory : undefined;

  if (input.isPackaged) {
    return {
      appName: 'TideHand',
      ...(validTestDir ? { userDataDir: validTestDir } : {}),
      isolatedDev: false,
    };
  }

  if (validTestDir) {
    return {
      appName: 'TideHandDev',
      userDataDir: validTestDir,
      isolatedDev: true,
    };
  }

  if (input.env.TIDEHAND_DEV_SHARE_PROFILE === '1') {
    return {
      appName: 'TideHand',
      isolatedDev: false,
    };
  }

  return {
    appName: 'TideHandDev',
    userDataDir: join(input.defaultAppDataDir, 'TideHandDev'),
    isolatedDev: true,
  };
}
