import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const { resolveMacNotarizeConfig } = require('./resolve-signing-identity.cjs');

/**
 * Builds `xcrun notarytool submit` CLI arguments from supported Apple credential
 * sources without printing secrets to logs.
 */
export function buildNotarytoolSubmitArgs(dmgPath, notarizeConfig) {
  const args = ['notarytool', 'submit', dmgPath, '--wait'];
  if (notarizeConfig.keychainProfile) {
    args.push('--keychain-profile', notarizeConfig.keychainProfile);
    if (notarizeConfig.keychain) {
      args.push('--keychain', notarizeConfig.keychain);
    }
    return args;
  }
  if (notarizeConfig.appleApiKey && notarizeConfig.appleApiKeyId && notarizeConfig.appleApiIssuer) {
    args.push(
      '--key',
      notarizeConfig.appleApiKey,
      '--key-id',
      notarizeConfig.appleApiKeyId,
      '--issuer',
      notarizeConfig.appleApiIssuer,
    );
    return args;
  }
  if (notarizeConfig.appleId && notarizeConfig.appleIdPassword && notarizeConfig.teamId) {
    args.push(
      '--apple-id',
      notarizeConfig.appleId,
      '--password',
      notarizeConfig.appleIdPassword,
      '--team-id',
      notarizeConfig.teamId,
    );
    return args;
  }
  throw new Error('No valid Apple notarization credentials configured.');
}

async function notarizeAndStapleDmg(dmgPath, notarizeConfig) {
  const fullPath = resolve(dmgPath);
  if (!existsSync(fullPath)) throw new Error(`DMG not found: ${fullPath}`);

  console.info(`[tidehand:notarize-dmg] Submitting ${fullPath} to Apple notarytool...`);
  const submitArgs = buildNotarytoolSubmitArgs(fullPath, notarizeConfig);
  const { stdout } = await execFileAsync('/usr/bin/xcrun', submitArgs, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!/status:\s*Accepted/i.test(stdout)) {
    throw new Error(`Notarization did not return Accepted status for ${fullPath}:\n${stdout}`);
  }
  console.info(`[tidehand:notarize-dmg] Stapling notarization ticket to ${fullPath}...`);
  await execFileAsync('/usr/bin/xcrun', ['stapler', 'staple', fullPath], { encoding: 'utf8' });
  await execFileAsync('/usr/bin/xcrun', ['stapler', 'validate', fullPath], { encoding: 'utf8' });
  console.info(`[tidehand:notarize-dmg] OK ${fullPath}`);
}

async function main() {
  const notarizeConfig = resolveMacNotarizeConfig(process.env);
  if (!notarizeConfig) {
    console.info('[tidehand:notarize-dmg] Skipping DMG notarization (no Apple notarization env vars configured).');
    process.exit(0);
  }
  const args = process.argv.slice(2);
  const targetIdx = args.indexOf('--dmg');
  const distIdx = args.indexOf('--dist-dir');
  const distDir = distIdx !== -1 ? resolve(args[distIdx + 1]) : resolve('dist');
  const dmgs =
    targetIdx !== -1
      ? [resolve(args[targetIdx + 1])]
      : existsSync(distDir)
        ? readdirSync(distDir)
            .filter((f) => f.endsWith('.dmg'))
            .map((f) => join(distDir, f))
        : [];

  if (dmgs.length === 0) {
    throw new Error(`No .dmg files found to notarize in ${distDir}.`);
  }
  for (const dmg of dmgs) {
    await notarizeAndStapleDmg(dmg, notarizeConfig);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
