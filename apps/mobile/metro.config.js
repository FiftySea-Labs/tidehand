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

// Inject commit into Metro's Babel inline env so both embedded native builds and
// OTA JS exports carry the exact short commit without mutating `app.config.ts`
// (which would otherwise invalidate Expo's native `fingerprint` runtimeVersion).
process.env.EXPO_PUBLIC_GIT_COMMIT = resolveMobileGitCommit();

const config = getDefaultConfig(projectRoot);
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];
config.resolver.unstable_enablePackageExports = true;

module.exports = config;
