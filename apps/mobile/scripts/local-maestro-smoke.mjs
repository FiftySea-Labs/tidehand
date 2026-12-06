#!/usr/bin/env node
/**
 * Local pre-release Maestro smoke runner for TideHand Mobile.
 *
 * 1. Always runs static flow & testID validation (`validate-maestro-flows.mjs`).
 * 2. When invoked with `--dry-run`, exits after verifying flows and local CLI availability.
 * 3. Otherwise runs all YAML flows under `apps/mobile/e2e/maestro/` against the active
 *    iOS Simulator or Android Emulator via the local `maestro` CLI.
 */

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(__dirname, '..');
const maestroDir = join(mobileRoot, 'e2e', 'maestro');
const dryRun = process.argv.includes('--dry-run');

// Step 1: Always validate YAML headers and testID anchors against mobile source.
const lint = spawnSync(process.execPath, [join(__dirname, 'validate-maestro-flows.mjs')], {
  cwd: mobileRoot,
  stdio: 'inherit',
});
if (lint.status !== 0) {
  process.exit(lint.status ?? 1);
}

// Step 2: Check local maestro CLI presence.
const probe = spawnSync('maestro', ['--version'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0) {
  if (dryRun) {
    console.log('INFO: `maestro` CLI not installed locally (dry-run validation passed).');
    process.exit(0);
  }
  console.error(
    'ERROR: `maestro` CLI not found on PATH.\n' +
      'Install Maestro locally (`curl -Ls "https://get.maestro.mobile.dev" | bash`) and boot an iOS Simulator or Android Emulator before running local mobile E2E.',
  );
  process.exit(1);
}

if (dryRun) {
  console.log(`OK local Maestro ready (${(probe.stdout || '').trim()}).`);
  process.exit(0);
}

const run = spawnSync('maestro', ['test', maestroDir], {
  cwd: mobileRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    APP_ID: process.env.APP_ID ?? 'app.tidehand.mobile',
  },
});
process.exit(run.status ?? 1);
