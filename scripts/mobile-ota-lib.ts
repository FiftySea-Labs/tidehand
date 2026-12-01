import { execFileSync } from 'node:child_process';
import { createHash, createHmac, createSign, createVerify, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  assetKey,
  decodeUpdatePointer,
  pointerKey,
  SIGNING_ALGORITHM,
  SIGNING_KEY_ID,
  updateKey,
  type StoredUpdate,
  type UpdatePlatform,
  type UpdatePointer,
} from '../packages/mobile-updates-worker/src/protocol';

export interface OtaObjectStore {
  getText(key: string): Promise<string | null>;
  put(key: string, body: Buffer | string, contentType: string): Promise<void>;
}

export interface ExpoAssetInput {
  filePath: string;
  key: string;
  contentType: string;
  fileExtension: string;
}

export interface PublishOtaInput {
  store: OtaObjectStore;
  channel: string;
  platform: UpdatePlatform;
  runtimeVersion: string;
  assetsBaseUrl: string;
  launchAsset: ExpoAssetInput;
  extraAssets?: ExpoAssetInput[];
  privateKeyPem: string;
  commit: string;
  message: string;
  rollout?: number;
  /**
   * Public Expo client config (`expo config --type public --json`) embedded at
   * `manifest.extra.expoClient` so `expo-constants` (`Constants.expoConfig`) and
   * `expo-linking` (`scheme`) remain available when running a non-embedded OTA update.
   */
  expoClient?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  now?: () => Date;
}

const MIME_BY_EXT: Record<string, string> = {
  '.hbc': 'application/javascript',
  '.js': 'application/javascript',
  '.bundle': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function hasValidExpoScheme(expoClient: Record<string, unknown>): boolean {
  const scheme = expoClient.scheme;
  if (typeof scheme === 'string' && scheme.trim().length > 0) return true;
  if (Array.isArray(scheme)) {
    return scheme.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
  }
  return false;
}

/**
 * Parses and validates a public Expo config JSON file (`expo config --type public --json`)
 * for inclusion in `manifest.extra.expoClient`.
 */
export function loadExpoClientConfig(configPath: string): Record<string, unknown> {
  const raw = readFileSync(resolve(configPath), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid Expo config JSON at ${configPath}: expected a JSON object.`);
  }
  const config = parsed as Record<string, unknown>;
  if (!hasValidExpoScheme(config)) {
    throw new Error(
      `Invalid Expo config at ${configPath}: missing non-empty "scheme" required by expo-linking during OTA boot.`,
    );
  }
  return config;
}

interface ExpoExportMetadata {
  fileMetadata?: Record<
    string,
    {
      bundle?: string;
      assets?: Array<{ path: string; ext: string }>;
    }
  >;
}

/**
 * Loads the exported launch bundle and all static assets from an `expo export`
 * output directory (`metadata.json`) for the requested platform.
 */
export function loadExpoExportBundleAndAssets(
  exportDir: string,
  platform: UpdatePlatform,
): { launchAsset: ExpoAssetInput; extraAssets: ExpoAssetInput[] } {
  const root = resolve(exportDir);
  const metadataPath = join(root, 'metadata.json');
  const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as ExpoExportMetadata;
  const platformMeta = metadata.fileMetadata?.[platform];
  if (!platformMeta?.bundle) {
    throw new Error(`Missing fileMetadata.${platform}.bundle in ${metadataPath}`);
  }
  const bundleFilePath = join(root, platformMeta.bundle);
  const bundleExt = extname(platformMeta.bundle).toLowerCase() || '.bundle';
  const bundleKey = createHash('md5').update(readFileSync(bundleFilePath)).digest('hex');
  const launchAsset: ExpoAssetInput = {
    filePath: bundleFilePath,
    key: bundleKey,
    contentType: MIME_BY_EXT[bundleExt] ?? 'application/javascript',
    fileExtension: bundleExt,
  };

  const extraAssets: ExpoAssetInput[] = (platformMeta.assets ?? []).map((asset) => {
    const normalizedExt = asset.ext.startsWith('.') ? asset.ext.toLowerCase() : `.${asset.ext.toLowerCase()}`;
    const assetPath = join(root, asset.path);
    return {
      filePath: assetPath,
      key: basename(asset.path),
      contentType: MIME_BY_EXT[normalizedExt] ?? 'application/octet-stream',
      fileExtension: normalizedExt,
    };
  });

  return { launchAsset, extraAssets };
}

/** Computes content-addressed base64url SHA-256 hash matching Expo Updates asset format. */
export function sha256Base64Url(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

/** Signs a UTF-8 JSON manifest or directive body using RSA-SHA256 in Expo SFV format. */
export function signExpoPart(body: string, privateKeyPem: string, keyId: string = SIGNING_KEY_ID): string {
  const signer = createSign('RSA-SHA256');
  signer.update(body, 'utf8');
  signer.end();
  const sigB64 = signer.sign(privateKeyPem, 'base64');
  return `sig="${sigB64}", keyid="${keyId}", alg="${SIGNING_ALGORITHM}"`;
}

/** Verifies an Expo SFV `expo-signature` header against a public key or X.509 certificate PEM. */
export function verifyExpoPartSignature(body: string, signatureHeader: string, publicKeyOrCertPem: string): boolean {
  const sigMatch = /sig="([^"]+)"/.exec(signatureHeader);
  if (!sigMatch) return false;
  const verifier = createVerify('RSA-SHA256');
  verifier.update(body, 'utf8');
  verifier.end();
  return verifier.verify(publicKeyOrCertPem, sigMatch[1]!, 'base64');
}

/** Generates a fresh RSA-2048 signing keypair for local/self-hosted OTA signing. */
export function generateOtaSigningKeypair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

/**
 * Generates an Expo Updates compatible RSA-2048 private key and self-signed
 * X.509 code-signing certificate (`-----BEGIN CERTIFICATE-----` with EKU `codeSigning`).
 */
export function generateOtaCodeSigningCertificate(options: {
  commonName?: string;
  validDays?: number;
} = {}): { privateKeyPem: string; certificatePem: string; publicKeyPem: string } {
  const { privateKeyPem, publicKeyPem } = generateOtaSigningKeypair();
  const commonName = options.commonName ?? 'TideHand Mobile OTA';
  const validDays = options.validDays ?? 3650;
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-ota-cert-'));
  try {
    const keyPath = join(workDir, 'key.pem');
    const certPath = join(workDir, 'cert.pem');
    const cfgPath = join(workDir, 'openssl.cnf');
    writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });
    writeFileSync(
      cfgPath,
      [
        '[req]',
        'distinguished_name = req_dn',
        'x509_extensions = v3_codesign',
        'prompt = no',
        '',
        '[req_dn]',
        `CN = ${commonName}`,
        '',
        '[v3_codesign]',
        'basicConstraints = critical, CA:FALSE',
        'keyUsage = critical, digitalSignature',
        'extendedKeyUsage = critical, codeSigning',
      ].join('\n'),
      'utf8',
    );
    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-x509',
        '-sha256',
        '-key',
        keyPath,
        '-out',
        certPath,
        '-days',
        String(validDays),
        '-config',
        cfgPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const certificatePem = readFileSync(certPath, 'utf8');
    return { privateKeyPem, certificatePem, publicKeyPem };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** Creates a local-directory object store for self-hosting or dry-run E2E testing. */
export function createFilesystemOtaStore(rootDir: string): OtaObjectStore {
  return {
    async getText(key) {
      try {
        return readFileSync(join(rootDir, key), 'utf8');
      } catch {
        return null;
      }
    },
    async put(key, body) {
      const target = join(rootDir, key);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    },
  };
}

export interface R2OtaStoreConfig {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional custom S3-compatible endpoint (defaults to `https://<accountId>.r2.cloudflarestorage.com`). */
  endpoint?: string;
  region?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeR2ObjectKey(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Signs an S3-compatible Cloudflare R2 request using AWS Signature Version 4
 * without external SDK dependencies (M07 / OTA P0-1).
 */
export function buildR2SigV4Headers(params: {
  method: 'GET' | 'PUT';
  url: URL;
  payload: Buffer | string;
  contentType?: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  now?: Date;
}): Record<string, string> {
  const region = params.region ?? 'auto';
  const service = 's3';
  const date = params.now ?? new Date();
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(params.payload);

  const canonicalHeadersList: Array<[string, string]> = [
    ['host', params.url.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  if (params.contentType) {
    canonicalHeadersList.push(['content-type', params.contentType]);
  }
  canonicalHeadersList.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalHeaders = canonicalHeadersList.map(([k, v]) => `${k}:${v.trim()}\n`).join('');
  const signedHeaders = canonicalHeadersList.map(([k]) => k).join(';');
  const canonicalRequest = [
    params.method,
    params.url.pathname,
    params.url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const headers: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (params.contentType) {
    headers['content-type'] = params.contentType;
  }
  return headers;
}

/**
 * Creates a Cloudflare R2 S3-compatible object store so CI `publish`, `rollout`,
 * `rollback`, and `status` read and write the live OTA bucket directly.
 */
export function createR2OtaStore(config: R2OtaStoreConfig): OtaObjectStore {
  const fetchImpl = config.fetchImpl ?? fetch;
  const baseEndpoint = (
    config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`
  ).replace(/\/+$/, '');
  const bucket = config.bucket.replace(/^\/+|\/+$/g, '');

  const buildUrl = (key: string): URL =>
    new URL(`${baseEndpoint}/${encodeURIComponent(bucket)}/${encodeR2ObjectKey(key)}`);

  return {
    async getText(key) {
      const url = buildUrl(key);
      const headers = buildR2SigV4Headers({
        method: 'GET',
        url,
        payload: '',
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        region: config.region,
        now: config.now?.(),
      });
      const res = await fetchImpl(url, { method: 'GET', headers });
      if (res.status === 404) return null;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`R2 GET ${key} failed (${res.status}): ${body.slice(0, 200)}`);
      }
      return await res.text();
    },

    async put(key, body, contentType) {
      const url = buildUrl(key);
      const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
      const headers = buildR2SigV4Headers({
        method: 'PUT',
        url,
        payload,
        contentType,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        region: config.region,
        now: config.now?.(),
      });
      const res = await fetchImpl(url, {
        method: 'PUT',
        headers,
        body: new Uint8Array(payload),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`R2 PUT ${key} failed (${res.status}): ${errBody.slice(0, 200)}`);
      }
    },
  };
}

/**
 * Publishes an offline-signed Expo Updates Protocol v1 release in strict safe order:
 * 1. Upload all immutable assets (`assets/<hash>`);
 * 2. Upload the immutable signed update manifest (`updates/<id>.json`);
 * 3. Atomically update the channel/platform/runtime pointer (`pointers/...json`).
 */
export async function publishSignedOtaUpdate(input: PublishOtaInput): Promise<{
  updateId: string;
  pointerKey: string;
  assetHashes: string[];
}> {
  const rollout = input.rollout ?? 100;
  if (!Number.isInteger(rollout) || rollout < 1 || rollout > 100) {
    throw new Error(`Invalid rollout percentage: ${rollout}`);
  }
  const now = (input.now ?? (() => new Date()))();
  const createdAt = now.toISOString();
  const updateId = randomUUID();
  // Strip trailing slashes and any redundant `/assets` suffix so callers passing
  // either `https://ota.tidehand.app` or `https://ota.tidehand.app/assets` always
  // emit valid `<origin>/assets/<hash>` URLs.
  const base = input.assetsBaseUrl.replace(/\/+$/, '').replace(/\/assets$/i, '');
  const uploadedHashes: string[] = [];

  const uploadAsset = async (asset: ExpoAssetInput) => {
    const bytes = readFileSync(asset.filePath);
    const hash = sha256Base64Url(bytes);
    await input.store.put(assetKey(hash), bytes, asset.contentType);
    uploadedHashes.push(hash);
    return {
      hash,
      key: asset.key,
      contentType: asset.contentType,
      fileExtension: asset.fileExtension,
      url: `${base}/assets/${hash}`,
    };
  };

  // Step 1: upload all assets before publishing manifest or pointer.
  const launchAssetDescriptor = await uploadAsset(input.launchAsset);
  const extraAssetDescriptors = [];
  for (const asset of input.extraAssets ?? []) {
    extraAssetDescriptors.push(await uploadAsset(asset));
  }

  const resolvedExtra: Record<string, unknown> = {
    ...(input.extra ?? {}),
    ...(input.expoClient ? { expoClient: input.expoClient } : {}),
  };
  const embeddedExpoClient = resolvedExtra.expoClient;
  if (
    embeddedExpoClient !== undefined &&
    (!embeddedExpoClient ||
      typeof embeddedExpoClient !== 'object' ||
      Array.isArray(embeddedExpoClient) ||
      !hasValidExpoScheme(embeddedExpoClient as Record<string, unknown>))
  ) {
    throw new Error('Invalid manifest extra.expoClient: expected an Expo config object with a non-empty "scheme".');
  }

  const manifestObj = {
    id: updateId,
    createdAt,
    runtimeVersion: input.runtimeVersion,
    launchAsset: launchAssetDescriptor,
    assets: extraAssetDescriptors,
    metadata: {
      channel: input.channel,
      commit: input.commit,
    },
    extra: resolvedExtra,
  };
  const manifestText = JSON.stringify(manifestObj);
  const signature = signExpoPart(manifestText, input.privateKeyPem);

  // Step 2: write immutable signed update record.
  const storedUpdate: StoredUpdate = {
    version: 1,
    id: updateId,
    createdAt,
    platform: input.platform,
    runtimeVersion: input.runtimeVersion,
    channel: input.channel,
    manifest: manifestText,
    signature,
    commit: input.commit,
    message: input.message,
    republishOf: null,
  };
  await input.store.put(updateKey(updateId), JSON.stringify(storedUpdate, null, 2), 'application/json');

  // Step 3: update channel/platform/runtime pointer (preserving baseId for staged rollouts).
  const pKey = pointerKey(input.channel, input.platform, input.runtimeVersion);
  const prevText = await input.store.getText(pKey);
  const prev = prevText ? decodeUpdatePointer(prevText) : null;
  const previousActiveId = prev?.target.kind === 'update' ? prev.target.id : null;
  const nextPointer: UpdatePointer = {
    version: 1,
    updatedAt: createdAt,
    target: {
      kind: 'update',
      id: updateId,
      rollout,
      baseId: rollout < 100 ? previousActiveId : null,
    },
    history: [
      { at: createdAt, action: `publish:${rollout}%`, id: updateId },
      ...(prev?.history ?? []),
    ].slice(0, 50),
  };
  await input.store.put(pKey, JSON.stringify(nextPointer, null, 2), 'application/json');

  return { updateId, pointerKey: pKey, assetHashes: uploadedHashes };
}

/** Updates staged rollout percentage (1..100) for an already-published pointer. */
export async function setOtaRolloutPercentage(options: {
  store: OtaObjectStore;
  channel: string;
  platform: UpdatePlatform;
  runtimeVersion: string;
  rollout: number;
  now?: () => Date;
}): Promise<UpdatePointer> {
  if (!Number.isInteger(options.rollout) || options.rollout < 1 || options.rollout > 100) {
    throw new Error(`Invalid rollout percentage: ${options.rollout}`);
  }
  const pKey = pointerKey(options.channel, options.platform, options.runtimeVersion);
  const currentText = await options.store.getText(pKey);
  const current = currentText ? decodeUpdatePointer(currentText) : null;
  if (!current || current.target.kind !== 'update') {
    throw new Error(`No active update pointer found at ${pKey}`);
  }
  const updatedAt = (options.now ?? (() => new Date()))().toISOString();
  const next: UpdatePointer = {
    version: 1,
    updatedAt,
    target: {
      ...current.target,
      rollout: options.rollout,
      baseId: options.rollout === 100 ? null : current.target.baseId,
    },
    history: [
      { at: updatedAt, action: `rollout:${options.rollout}%`, id: current.target.id },
      ...current.history,
    ].slice(0, 50),
  };
  await options.store.put(pKey, JSON.stringify(next, null, 2), 'application/json');
  return next;
}

/** Publishes a signed `rollBackToEmbedded` directive so devices revert to the binary bundle within 30s. */
export async function rollbackOtaToEmbedded(options: {
  store: OtaObjectStore;
  channel: string;
  platform: UpdatePlatform;
  runtimeVersion: string;
  privateKeyPem: string;
  now?: () => Date;
}): Promise<UpdatePointer> {
  const pKey = pointerKey(options.channel, options.platform, options.runtimeVersion);
  const prevText = await options.store.getText(pKey);
  const prev = prevText ? decodeUpdatePointer(prevText) : null;
  const createdAt = (options.now ?? (() => new Date()))().toISOString();
  const directiveBody = JSON.stringify({
    type: 'rollBackToEmbedded',
    parameters: { commitTime: createdAt },
  });
  const signature = signExpoPart(directiveBody, options.privateKeyPem);
  const next: UpdatePointer = {
    version: 1,
    updatedAt: createdAt,
    target: {
      kind: 'embedded',
      directive: { body: directiveBody, signature },
    },
    history: [
      { at: createdAt, action: 'rollback:embedded', id: null },
      ...(prev?.history ?? []),
    ].slice(0, 50),
  };
  await options.store.put(pKey, JSON.stringify(next, null, 2), 'application/json');
  return next;
}
