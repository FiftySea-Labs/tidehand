/**
 * Shared release and download URL constants for the TideHand landing page
 * and its Cloudflare Worker edge redirector.
 */

export const GITHUB_REPO = 'FiftySea-Labs/tidehand';
export const RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
export const LATEST_RELEASE_URL = `${RELEASES_URL}/latest`;
export const LATEST_MAC_MANIFEST_URL = `${LATEST_RELEASE_URL}/download/latest-mac.yml`;
export const LATEST_WIN_MANIFEST_URL = `${LATEST_RELEASE_URL}/download/latest.yml`;
export const RELEASES_ATOM_URL = `${RELEASES_URL}.atom`;
export const GITHUB_GIT_UPLOAD_PACK_URL = `https://github.com/${GITHUB_REPO}.git/git-upload-pack`;
export const GITHUB_MOBILE_TAGS_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/git/matching-refs/tags/mobile-v`;
export const GITHUB_RELEASE_BY_TAG_API_PREFIX = `https://api.github.com/repos/${GITHUB_REPO}/releases/tags/`;
export const GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100`;
export const GITHUB_LATEST_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const TESTFLIGHT_URL = 'https://testflight.apple.com/join/YjJfxQmq';

export const DOWNLOAD_ROUTES = {
  macArm64: '/download/mac-arm64',
  macX64: '/download/mac-x64',
  macDefault: '/download/mac',
  winX64: '/download/win-x64',
  winDefault: '/download/win',
  sha256: '/download/sha256',
  ios: '/download/ios',
  android: '/download/android',
  api: '/api/release',
} as const;

export interface ReleaseApiPayload {
  ok: boolean;
  fallback: boolean;
  source: 'manifest' | 'atom' | 'api' | 'fallback';
  version: string | null;
  tag: string | null;
  releaseDate: string | null;
  releaseUrl: string;
  downloads: {
    macArm64: string;
    macX64: string;
    winX64: string;
    sha256: string;
    ios: string;
    android: string;
  };
}
