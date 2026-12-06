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

function detectBootedTargets() {
  const targets = [];
  if (process.platform === 'darwin') {
    const sim = spawnSync('xcrun', ['simctl', 'list', 'devices', 'booted'], { encoding: 'utf8' });
    if (!sim.error && sim.status === 0) {
      const bootedIos = (sim.stdout || '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.includes('(Booted)'));
      for (const line of bootedIos) targets.push(`iOS: ${line}`);
    }
  }
  const adb = spawnSync('adb', ['devices'], { encoding: 'utf8' });
  if (!adb.error && adb.status === 0) {
    const bootedAndroid = (adb.stdout || '')
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => /\bdevice$/.test(line));
    for (const line of bootedAndroid) targets.push(`Android: ${line.split(/\s+/)[0]}`);
  }
  return targets;
}

// Step 2: Check local maestro CLI presence and booted simulator/emulator targets.
const probe = spawnSync('maestro', ['--version'], { encoding: 'utf8' });
const targets = detectBootedTargets();
if (probe.error || probe.status !== 0) {
  if (dryRun) {
    console.log(
      `INFO: \`maestro\` CLI not installed locally (dry-run validation passed; booted targets: ${targets.length}).`,
    );
    process.exit(0);
  }
  console.error(
    'ERROR: `maestro` CLI not found on PATH.\n' +
      'Install Maestro locally (`curl -Ls "https://get.maestro.mobile.dev" | bash`) and boot an iOS Simulator or Android Emulator before running local mobile E2E.',
  );
  process.exit(1);
}

if (dryRun) {
  console.log(
    `OK local Maestro ready (${(probe.stdout || '').trim()}; booted targets: ${targets.length > 0 ? targets.join(', ') : 'none'}).`,
  );
  process.exit(0);
}

if (targets.length === 0) {
  console.error(
    'ERROR: No booted iOS Simulator or Android Emulator detected.\n' +
      'Boot a simulator (`open -a Simulator`) or start an Android AVD, then re-run `pnpm test:e2e:mobile:local`.',
  );
  process.exit(1);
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
