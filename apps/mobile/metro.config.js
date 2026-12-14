const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

function normalizeCommit(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'none' || lower === 'n/a') return '';
  if (/^[0-9a-f]{7,40}$/.test(lower)) return lower.slice(0, 7);
  return trimmed.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 16);
}

function resolveMobileGitCommit() {
  const candidates = [
    process.env.EXPO_PUBLIC_GIT_COMMIT,
    process.env.TIDEHAND_GIT_COMMIT,
    process.env.GITHUB_SHA,
    process.env.EAS_BUILD_GIT_COMMIT_HASH,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeCommit(candidate);
    if (normalized) return normalized;
  }
  try {
    const fromGit = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const normalized = normalizeCommit(fromGit);
    if (normalized) return normalized;
  } catch {
    // Fallback cleanly when `.git` is unavailable.
  }
  return 'unknown';
}

// Inject commit and optional official-build telemetry targets into Metro's Babel
// inline env without mutating `app.config.ts` (preserving Expo's native `fingerprint`
// runtimeVersion). Community self-builds leave these empty (0 outbound telemetry bytes).
process.env.EXPO_PUBLIC_GIT_COMMIT = resolveMobileGitCommit();
process.env.EXPO_PUBLIC_TIDEHAND_TELEMETRY_ENDPOINT =
  process.env.EXPO_PUBLIC_TIDEHAND_TELEMETRY_ENDPOINT || process.env.TIDEHAND_TELEMETRY_ENDPOINT || '';
process.env.EXPO_PUBLIC_TIDEHAND_SENTRY_DSN =
  process.env.EXPO_PUBLIC_TIDEHAND_SENTRY_DSN || process.env.TIDEHAND_SENTRY_DSN_MOBILE || '';
process.env.EXPO_PUBLIC_TIDEHAND_TELEMETRY_ENV =
  process.env.EXPO_PUBLIC_TIDEHAND_TELEMETRY_ENV || process.env.TIDEHAND_TELEMETRY_ENV || 'production';

const config = getDefaultConfig(projectRoot);
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];
config.resolver.unstable_enablePackageExports = true;
config.resolver.assetExts = Array.from(new Set([...(config.resolver.assetExts || []), 'cgz']));

module.exports = config;
