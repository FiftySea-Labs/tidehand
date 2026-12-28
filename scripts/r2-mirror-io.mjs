#!/usr/bin/env node
/**
 * Shared Cloudflare R2 object I/O helper for Desktop and Android release mirror
 * uploaders (`scripts/publish-desktop-mirror.mjs` and `scripts/publish-android-mirror.mjs`).
 *
 * Transport selection:
 * - **S3-compatible R2 SigV4 mode** (default in CI): automatically used when
 *   `CLOUDFLARE_ACCOUNT_ID`, `MOBILE_OTA_R2_ACCESS_KEY_ID`, and
 *   `MOBILE_OTA_R2_SECRET_ACCESS_KEY` are configured. Streams large installer
 *   binaries directly to `https://<accountId>.r2.cloudflarestorage.com/<bucket>/<key>`
 *   using `UNSIGNED-PAYLOAD` with retry/backoff and zero external SDK dependencies.
 * - **Wrangler CLI mode** (default for local dev with `wrangler login`): falls back
 *   to `npx wrangler r2 object put/get ... --remote`.
 */

import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';

const DEFAULT_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1_500;

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function encodeR2ObjectKey(key) {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Resolves whether S3-compatible R2 credentials are present in `env`.
 * Returns the S3 config object when complete, or `null` to use local `wrangler`.
 */
export function resolveR2S3Config(env = process.env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  const accessKeyId = env.MOBILE_OTA_R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = env.MOBILE_OTA_R2_SECRET_ACCESS_KEY?.trim() || '';
  if (!accountId || !accessKeyId || !secretAccessKey) {
    return null;
  }
  const endpoint =
    env.MOBILE_OTA_R2_ENDPOINT?.trim().replace(/\/+$/, '') || `https://${accountId}.r2.cloudflarestorage.com`;
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    endpoint,
    region: 'auto',
  };
}

/**
 * Builds AWS Signature Version 4 headers for an S3-compatible Cloudflare R2
 * request (`GET` or streaming `PUT` with `UNSIGNED-PAYLOAD`).
 */
export function buildR2MirrorSigV4Headers({
  method,
  url,
  payloadHash,
  contentType,
  cacheControl,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  now = new Date(),
}) {
  const service = 's3';
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const canonicalHeadersList = [
    ['host', url.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  if (contentType) {
    canonicalHeadersList.push(['content-type', contentType]);
  }
  if (cacheControl) {
    canonicalHeadersList.push(['cache-control', cacheControl]);
  }
  canonicalHeadersList.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalHeaders = canonicalHeadersList.map(([k, v]) => `${k}:${v.trim()}\n`).join('');
  const signedHeaders = canonicalHeadersList.map(([k]) => k).join(';');
  const canonicalRequest = [
    method,
    url.pathname,
    url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const headers = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (contentType) headers['content-type'] = contentType;
  if (cacheControl) headers['cache-control'] = cacheControl;
  return headers;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function buildObjectUrl(s3, bucket, key) {
  const cleanBucket = bucket.replace(/^\/+|\/+$/g, '');
  return new URL(`${s3.endpoint}/${encodeURIComponent(cleanBucket)}/${encodeR2ObjectKey(key)}`);
}

/**
 * Uploads a local file to Cloudflare R2 (`bucket`/`key`) using S3 SigV4 when
 * R2 access keys are configured, or `npx wrangler r2 object put --remote` locally.
 */
export async function uploadR2MirrorFile({
  bucket,
  key,
  filePath,
  contentType,
  cacheControl,
  dryRun = false,
  env = process.env,
  fetchImpl = fetch,
}) {
  const s3 = resolveR2S3Config(env);
  if (dryRun) {
    const mode = s3 ? 'r2-s3' : 'wrangler';
    console.info(`[dry-run:${mode}] PUT ${bucket}/${key} (${contentType}; ${cacheControl}) <- ${filePath}`);
    return;
  }

  if (!s3) {
    const cmdArgs = [
      'wrangler',
      'r2',
      'object',
      'put',
      `${bucket}/${key}`,
      '--file',
      filePath,
      '--content-type',
      contentType,
      '--cache-control',
      cacheControl,
      '--remote',
    ];
    const result = spawnSync('npx', cmdArgs, { stdio: 'inherit', env });
    if (result.status !== 0) {
      throw new Error(
        `Failed uploading ${key} to R2 bucket ${bucket} via wrangler (exit ${result.status ?? 'unknown'})`,
      );
    }
    return;
  }

  const size = statSync(filePath).size;
  const url = buildObjectUrl(s3, bucket, key);
  let lastError;
  for (let attempt = 1; attempt <= DEFAULT_RETRIES; attempt += 1) {
    const headers = buildR2MirrorSigV4Headers({
      method: 'PUT',
      url,
      payloadHash: 'UNSIGNED-PAYLOAD',
      contentType,
      cacheControl,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      region: s3.region,
    });
    headers['content-length'] = String(size);

    const stream = Readable.toWeb(createReadStream(filePath));
    try {
      const res = await fetchImpl(url, {
        method: 'PUT',
        headers,
        body: stream,
        duplex: 'half',
      });
      if (res.ok) {
        console.info(`[r2-s3] Uploaded ${bucket}/${key} (${size} bytes)`);
        return;
      }
      const errText = await res.text().catch(() => '');
      lastError = new Error(`R2 PUT ${bucket}/${key} failed (HTTP ${res.status}): ${errText.slice(0, 240)}`);
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        throw lastError;
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
    if (attempt < DEFAULT_RETRIES) {
      const waitMs = RETRY_BASE_DELAY_MS * attempt;
      console.warn(`[r2-s3] Retry ${attempt}/${DEFAULT_RETRIES - 1} for ${bucket}/${key} in ${waitMs}ms...`);
      await sleep(waitMs);
    }
  }
  throw lastError ?? new Error(`Failed uploading ${bucket}/${key} to R2.`);
}

/**
 * Reads a UTF-8 text object directly from Cloudflare R2 (`bucket`/`key`),
 * returning `null` on 404/NoSuchKey and throwing on transport/auth errors.
 */
export async function readR2MirrorText({ bucket, key, env = process.env, fetchImpl = fetch }) {
  const s3 = resolveR2S3Config(env);
  if (!s3) {
    const result = spawnSync('npx', ['wrangler', 'r2', 'object', 'get', `${bucket}/${key}`, '--pipe', '--remote'], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? '');
      if (/does not exist|nosuchkey|not found|404/i.test(stderr)) {
        return null;
      }
      throw new Error(
        `Failed to read ${bucket}/${key} directly from R2 via wrangler: ${stderr.trim() || `exit ${result.status ?? 'unknown'}`}`,
      );
    }
    return result.stdout;
  }

  const url = buildObjectUrl(s3, bucket, key);
  const headers = buildR2MirrorSigV4Headers({
    method: 'GET',
    url,
    payloadHash: sha256Hex(''),
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
    region: s3.region,
  });
  const res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`R2 GET ${bucket}/${key} failed (HTTP ${res.status}): ${errText.slice(0, 240)}`);
  }
  return await res.text();
}
