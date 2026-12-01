import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isUpdatePlatform, pointerKey } from '../packages/mobile-updates-worker/src/protocol';
import { resolveGitCommit } from './build-info.mjs';
import {
  createFilesystemOtaStore,
  createR2OtaStore,
  generateOtaCodeSigningCertificate,
  loadExpoClientConfig,
  loadExpoExportBundleAndAssets,
  publishSignedOtaUpdate,
  rollbackOtaToEmbedded,
  setOtaRolloutPercentage,
  type ExpoAssetInput,
  type OtaObjectStore,
} from './mobile-ota-lib';

function readArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
}

function requireArg(args: string[], flag: string): string {
  const value = readArg(args, flag);
  if (!value) throw new Error(`Missing required argument ${flag}`);
  return value;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    console.info('Usage: tsx scripts/mobile-ota.ts <keygen|publish|rollout|rollback|status> [options]');
    process.exit(1);
  }

  if (command === 'keygen') {
    const outDir = resolve(readArg(rest, '--out-dir') ?? 'ota-keys');
    const certOutPath = readArg(rest, '--cert-out')
      ? resolve(readArg(rest, '--cert-out')!)
      : join(outDir, 'ota-cert.pem');
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    mkdirSync(resolve(certOutPath, '..'), { recursive: true });
    const { privateKeyPem, certificatePem, publicKeyPem } = generateOtaCodeSigningCertificate();
    writeFileSync(join(outDir, 'ota-private.pem'), privateKeyPem, { mode: 0o600 });
    writeFileSync(join(outDir, 'ota-public.pem'), publicKeyPem, { mode: 0o644 });
    writeFileSync(certOutPath, certificatePem, { mode: 0o644 });
    console.info(
      `[mobile-ota] generated RSA-2048 private key in ${outDir} and X.509 code-signing cert at ${certOutPath}`,
    );
    return;
  }

  const r2Bucket = readArg(rest, '--r2-bucket') ?? process.env.MOBILE_OTA_R2_BUCKET?.trim();
  let store: OtaObjectStore;
  if (r2Bucket) {
    const accountId = readArg(rest, '--r2-account-id') ?? process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
    const accessKeyId = process.env.MOBILE_OTA_R2_ACCESS_KEY_ID?.trim() ?? '';
    const secretAccessKey = process.env.MOBILE_OTA_R2_SECRET_ACCESS_KEY?.trim() ?? '';
    if (!accountId || !accessKeyId || !secretAccessKey) {
      throw new Error(
        'R2 OTA mode requires CLOUDFLARE_ACCOUNT_ID, MOBILE_OTA_R2_ACCESS_KEY_ID, and MOBILE_OTA_R2_SECRET_ACCESS_KEY.',
      );
    }
    store = createR2OtaStore({
      accountId,
      bucket: r2Bucket,
      accessKeyId,
      secretAccessKey,
      endpoint: process.env.MOBILE_OTA_R2_ENDPOINT?.trim() || undefined,
    });
  } else {
    const outDir = resolve(readArg(rest, '--store-dir') ?? '.ota-store');
    store = createFilesystemOtaStore(outDir);
  }
  const channel = requireArg(rest, '--channel');
  const platform = requireArg(rest, '--platform');
  if (!isUpdatePlatform(platform)) throw new Error(`Invalid platform "${platform}"`);
  const runtimeVersion = requireArg(rest, '--runtime-version');

  if (command === 'status') {
    const text = await store.getText(pointerKey(channel, platform, runtimeVersion));
    console.info(text ?? '(no pointer published)');
    return;
  }

  if (command === 'rollout') {
    const rollout = Number.parseInt(requireArg(rest, '--rollout'), 10);
    const updated = await setOtaRolloutPercentage({ store, channel, platform, runtimeVersion, rollout });
    console.info(`[mobile-ota] rollout updated to ${rollout}%: ${JSON.stringify(updated.target)}`);
    return;
  }

  const privateKeyPath = readArg(rest, '--private-key');
  const privateKeyPem = privateKeyPath
    ? readFileSync(resolve(privateKeyPath), 'utf8')
    : (process.env.MOBILE_OTA_SIGNING_PRIVATE_KEY ?? '');
  if (!privateKeyPem.trim()) {
    throw new Error('Provide --private-key <path> or set MOBILE_OTA_SIGNING_PRIVATE_KEY.');
  }

  if (command === 'rollback') {
    const updated = await rollbackOtaToEmbedded({
      store,
      channel,
      platform,
      runtimeVersion,
      privateKeyPem,
    });
    console.info(`[mobile-ota] signed rollBackToEmbedded published at ${updated.updatedAt}`);
    return;
  }

  if (command === 'publish') {
    const exportDir = readArg(rest, '--export-dir');
    const bundleArg = readArg(rest, '--bundle');
    if (!exportDir && !bundleArg) {
      throw new Error('Provide --export-dir <expo-export-dir> (recommended) or --bundle <bundle-file>.');
    }
    const expoConfigPath = requireArg(rest, '--expo-config');
    const expoClient = loadExpoClientConfig(expoConfigPath);
    const assetsBaseUrl = requireArg(rest, '--assets-url');
    const rollout = Number.parseInt(readArg(rest, '--rollout') ?? '100', 10);
    const commit = readArg(rest, '--commit') ?? resolveGitCommit();
    const message = readArg(rest, '--message') ?? 'OTA update';
    let launchAsset: ExpoAssetInput;
    let extraAssets: ExpoAssetInput[] = [];
    if (exportDir) {
      ({ launchAsset, extraAssets } = loadExpoExportBundleAndAssets(exportDir, platform));
    } else {
      launchAsset = {
        filePath: resolve(bundleArg!),
        key: 'bundle',
        contentType: 'application/javascript',
        fileExtension: '.bundle',
      };
    }
    const result = await publishSignedOtaUpdate({
      store,
      channel,
      platform,
      runtimeVersion,
      assetsBaseUrl,
      launchAsset,
      extraAssets,
      privateKeyPem,
      commit,
      message,
      rollout,
      expoClient,
    });
    console.info(
      `[mobile-ota] published update ${result.updateId} (${result.assetHashes.length} assets, scheme=${String(expoClient.scheme)}) -> ${result.pointerKey}`,
    );
    return;
  }

  throw new Error(`Unknown command "${command}"`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('mobile-ota.ts')) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
