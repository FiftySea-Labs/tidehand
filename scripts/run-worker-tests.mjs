#!/usr/bin/env node
/**
 * Runs typecheck and tests for all Cloudflare Worker packages and services in sequence.
 * Mirrors the `test-workers` CI job so local `pnpm test:workers` and `pnpm check:all`
 * validate the exact same worker surface.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function runPnpm(args, label) {
  console.log(`\n==> ${label}`);
  const npmExecPath = process.env.npm_execpath;
  const isPnpmExec = npmExecPath && /pnpm/i.test(npmExecPath) && existsSync(npmExecPath);
  const cmd = isPnpmExec ? process.execPath : 'pnpm';
  const finalArgs = isPnpmExec ? [npmExecPath, ...args] : args;

  const result = spawnSync(cmd, finalArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
  });

  if (result.error) {
    console.error(`ERROR [${label}]: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const standaloneServices = ['services/push-cf', 'services/relay-cf', 'services/telemetry-cf'];

for (const svc of standaloneServices) {
  const nodeModulesDir = join(repoRoot, svc, 'node_modules');
  if (!existsSync(nodeModulesDir)) {
    console.error(
      `ERROR: Missing dependencies in ${svc}/node_modules.\n` +
        `Install them first with: pnpm --dir ${svc} install --frozen-lockfile --ignore-workspace`,
    );
    process.exit(1);
  }
}

runPnpm(['--filter', '@tidehand/mobile-updates-worker', 'typecheck'], 'mobile-updates-worker: typecheck');
runPnpm(['--filter', '@tidehand/mobile-updates-worker', 'test'], 'mobile-updates-worker: test');
runPnpm(['--filter', '@tidehand/desktop-updates-worker', 'typecheck'], 'desktop-updates-worker: typecheck');
runPnpm(['--filter', '@tidehand/desktop-updates-worker', 'test'], 'desktop-updates-worker: test');

for (const svc of standaloneServices) {
  runPnpm(['--dir', svc, 'typecheck'], `${svc}: typecheck`);
  runPnpm(['--dir', svc, 'test'], `${svc}: test`);
}

console.log('\nOK all Cloudflare Worker typechecks and tests passed.');
