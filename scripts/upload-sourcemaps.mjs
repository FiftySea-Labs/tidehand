/**
 * Local release helper to upload hidden JavaScript SourceMaps and native debug
 * symbols (iOS dSYM) to Sentry / GlitchTip without requiring CI workflows,
 * and optionally strip `.map` files from build directories before packaging.
 *
 * Usage:
 *   node scripts/upload-sourcemaps.mjs --platform desktop --dir out --clean
 *   node scripts/upload-sourcemaps.mjs --platform mobile-ota --dir apps/mobile/dist --dist <otaUpdateId>
 *   node scripts/upload-sourcemaps.mjs --platform ios-dsym --dir <dSYMsDir>
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBuildInfo } from './build-info.mjs';

const root = resolve(import.meta.dirname, '..');

function loadOptionalEnvFile() {
  const envFile = process.env.TIDEHAND_BUILD_ENV_FILE?.trim();
  if (!envFile) return {};
  const abs = resolve(root, envFile);
  if (!existsSync(abs)) return {};
  const out = {};
  for (const rawLine of readFileSync(abs, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (key) out[key] = value;
  }
  return out;
}

function parseArgs(argv) {
  const args = { platform: 'desktop', dir: 'out', clean: false, dist: '', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--platform' && argv[i + 1]) args.platform = argv[++i];
    else if (token === '--dir' && argv[i + 1]) args.dir = argv[++i];
    else if (token === '--dist' && argv[i + 1]) args.dist = argv[++i];
    else if (token === '--clean') args.clean = true;
    else if (token === '--dry-run') args.dryRun = true;
  }
  return args;
}

export function findSourceMaps(dirPath) {
  const found = [];
  if (!existsSync(dirPath)) return found;
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (extname(entry) === '.map') found.push(full);
    }
  };
  walk(dirPath);
  return found;
}

export function cleanSourceMaps(dirPath) {
  const maps = findSourceMaps(dirPath);
  for (const file of maps) {
    rmSync(file, { force: true });
  }
  return maps.length;
}

function resolveReleaseName(platform, buildInfo) {
  const prefix = platform === 'desktop' ? 'tidehand-desktop' : 'tidehand-mobile';
  return `${prefix}@${buildInfo.appVersion}+${buildInfo.gitCommit}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetDir = resolve(root, args.dir);
  const buildInfo = resolveBuildInfo({ rootDir: root });
  const release = resolveReleaseName(args.platform, buildInfo);
  const env = { ...loadOptionalEnvFile(), ...process.env };

  const authToken = (env.TIDEHAND_SENTRY_AUTH_TOKEN || env.SENTRY_AUTH_TOKEN || '').trim();
  const org = (env.TIDEHAND_SENTRY_ORG || env.SENTRY_ORG || '').trim();
  const project = (
    args.platform === 'desktop'
      ? env.TIDEHAND_SENTRY_PROJECT_DESKTOP || env.SENTRY_PROJECT_DESKTOP || env.SENTRY_PROJECT || ''
      : env.TIDEHAND_SENTRY_PROJECT_MOBILE || env.SENTRY_PROJECT_MOBILE || env.SENTRY_PROJECT || ''
  ).trim();

  if (!authToken || !org || !project) {
    console.info('[tidehand:sourcemaps] SENTRY_AUTH_TOKEN / SENTRY_ORG / SENTRY_PROJECT not set; skipping upload.');
    if (args.clean) {
      const removed = cleanSourceMaps(targetDir);
      console.info(`[tidehand:sourcemaps] cleaned ${removed} .map file(s) from ${args.dir}`);
    }
    return;
  }

  // Align uploaded Desktop URL prefix (`~/out`) with `parseStackFrames` (`app:///out/...`).
  const urlPrefixArgs = args.platform === 'desktop' ? ['--url-prefix', '~/out'] : [];

  const sentryCliArgs =
    args.platform === 'ios-dsym'
      ? ['debug-files', 'upload', '--org', org, '--project', project, targetDir]
      : [
          'sourcemaps',
          'upload',
          '--org',
          org,
          '--project',
          project,
          '--release',
          release,
          ...urlPrefixArgs,
          ...(args.dist ? ['--dist', args.dist] : []),
          targetDir,
        ];

  if (args.dryRun) {
    if (args.platform !== 'ios-dsym') {
      console.info(`[tidehand:sourcemaps] dry-run: npx @sentry/cli sourcemaps inject ${targetDir}`);
    }
    console.info(`[tidehand:sourcemaps] dry-run: npx @sentry/cli ${sentryCliArgs.join(' ')}`);
  } else {
    if (args.platform !== 'ios-dsym') {
      execFileSync('npx', ['--yes', '@sentry/cli', 'sourcemaps', 'inject', targetDir], {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, SENTRY_AUTH_TOKEN: authToken },
      });
    }
    execFileSync('npx', ['--yes', '@sentry/cli', ...sentryCliArgs], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, SENTRY_AUTH_TOKEN: authToken },
    });
  }

  if (args.clean) {
    const removed = cleanSourceMaps(targetDir);
    console.info(`[tidehand:sourcemaps] cleaned ${removed} .map file(s) from ${args.dir}`);
  }
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  main();
}
