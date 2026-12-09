#!/usr/bin/env node
/**
 * Compiles the macOS Objective-C++ Node-API v8 permissions addon directly with
 * Apple clang++ (no node-gyp required). Non-macOS hosts skip cleanly.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = resolve(root, 'native/macos-permissions/macos_permissions.mm');
const outDir = resolve(root, 'out/native');

function resolveNodeIncludeDir() {
  const candidates = [
    process.env.TIDEHAND_NODE_INCLUDE_DIR?.trim(),
    resolve(dirname(process.execPath), '..', 'include', 'node'),
    '/opt/homebrew/include/node',
    '/usr/local/include/node',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(join(dir, 'node_api.h'))) {
      return dir;
    }
  }
  return undefined;
}

export function buildMacosPermissionsAddon(options = {}) {
  if (process.platform !== 'darwin') {
    return { built: false, skipped: true, reason: 'non-darwin' };
  }
  if (!existsSync(sourcePath)) {
    throw new Error(`Missing native source file: ${sourcePath}`);
  }
  const arch = options.arch ?? process.arch;
  const outputPath = resolve(outDir, `macos-permissions-darwin-${arch}.node`);
  const canonicalPath = resolve(outDir, 'macos-permissions.node');

  const force = options.force === true || process.argv.includes('--force');
  if (!force && existsSync(outputPath) && existsSync(canonicalPath)) {
    const srcMtime = statSync(sourcePath).mtimeMs;
    const outMtime = statSync(outputPath).mtimeMs;
    const canonMtime = statSync(canonicalPath).mtimeMs;
    if (outMtime >= srcMtime && canonMtime >= srcMtime) {
      return { built: false, cached: true, outputPath, canonicalPath };
    }
  }

  const includeDir = resolveNodeIncludeDir();
  if (!includeDir) {
    throw new Error('Could not locate node_api.h headers for macOS native permissions addon');
  }

  mkdirSync(outDir, { recursive: true });
  const targetArchFlag = arch === 'x64' ? 'x86_64' : 'arm64';
  const commonArgs = [
    '-std=c++17',
    '-ObjC++',
    '-fobjc-arc',
    '-O2',
    '-shared',
    '-fPIC',
    '-arch',
    targetArchFlag,
    '-mmacosx-version-min=13.0',
    '-undefined',
    'dynamic_lookup',
    '-I',
    includeDir,
    sourcePath,
    '-framework',
    'Foundation',
    '-framework',
    'AppKit',
    '-framework',
    'Carbon',
    '-framework',
    'EventKit',
    '-framework',
    'Contacts',
    '-framework',
    'UserNotifications',
    '-framework',
    'ApplicationServices',
    '-framework',
    'CoreGraphics',
    '-o',
    outputPath,
  ];

  execFileSync('clang++', commonArgs, { stdio: 'inherit' });
  // Keep a canonical filename alongside the arch-tagged artifact for electron-builder extraResources.
  execFileSync('cp', ['-f', outputPath, canonicalPath]);
  return { built: true, outputPath, canonicalPath };
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  const result = buildMacosPermissionsAddon();
  if (result.skipped) {
    console.info('[tidehand:native] macOS permissions addon skipped on non-darwin platform');
  } else if (result.cached) {
    console.info(`[tidehand:native] macOS permissions addon up-to-date: ${result.outputPath}`);
  } else {
    console.info(`[tidehand:native] compiled macOS permissions addon: ${result.outputPath}`);
  }
}
