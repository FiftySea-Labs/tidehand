declare const __TIDEHAND_TEST_BUILD__: boolean | undefined;

export interface DesktopTestBuildInput {
  isPackaged: boolean;
  appVersion?: string;
  env?: NodeJS.ProcessEnv;
  buildFlag?: boolean;
}

const PRERELEASE_VERSION_PATTERN = /-(?:alpha|beta|rc|test|dev|canary|staging|preview)(?:\.[0-9A-Za-z-]+)?$/i;

/** Reads the Vite compile-time test-build flag injected by `scripts/build-desktop.mjs`. */
export function readCompiledTestBuildFlag(): boolean {
  return typeof __TIDEHAND_TEST_BUILD__ === 'boolean' ? __TIDEHAND_TEST_BUILD__ : false;
}

/**
 * Determines whether the desktop test-build environment switcher (Production <-> Staging)
 * should be exposed. Formal packaged production builds (`isPackaged: true`, clean SemVer,
 * no test flag) strictly return `false`.
 */
export function isDesktopTestBuild(input: DesktopTestBuildInput): boolean {
  if (!input.isPackaged) return true;
  if (input.buildFlag ?? readCompiledTestBuildFlag()) return true;
  if (input.env?.TIDEHAND_TEST_BUILD === '1') return true;
  if (typeof input.appVersion === 'string' && PRERELEASE_VERSION_PATTERN.test(input.appVersion.trim())) {
    return true;
  }
  return false;
}
