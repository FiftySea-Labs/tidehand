#!/usr/bin/env node
/**
 * Release mirror uploader for TideHand Desktop updates (Cloudflare R2).
 *
 * Publishes signed desktop artifacts from `--dist-dir` into the shared private
 * Cloudflare R2 bucket (`tidehand-mobile-updates`) under the `desktop/` prefix
 * backing `https://ota.tidehand.app/desktop` in atomic pointer order:
 *   1. Versioned binaries and `.blockmap` files (immutable)
 *   2. Aggregated `desktop/releases-notes.json` (retaining last 20 versions)
 *   3. Platform manifests (`desktop/latest-mac.yml`, `desktop/latest.yml`, `desktop/latest-linux*.yml`, `desktop/SHA256SUMS.txt`)
 *
 * Uses S3-compatible R2 SigV4 automatically in CI (`CLOUDFLARE_ACCOUNT_ID`,
 * `MOBILE_OTA_R2_ACCESS_KEY_ID`, `MOBILE_OTA_R2_SECRET_ACCESS_KEY`), or falls
 * back to local `npx wrangler r2 object put/get --remote`.
 *
 * Usage:
 *   node scripts/publish-desktop-mirror.mjs --dist-dir dist [--bucket tidehand-mobile-updates] [--prefix desktop] [--dry-run]
 *   node scripts/publish-desktop-mirror.mjs --dist-dir dist --bucket tidehand-mobile-updates \
 *     --version 0.1.40 --notes-en notes-en.md --notes-zh notes-zh.md
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readR2MirrorText, uploadR2MirrorFile } from './r2-mirror-io.mjs';

const MAX_RELEASE_NOTES_ENTRIES = 20;
export const MANIFEST_RE = /^(?:latest|beta)(?:-mac|-linux|-linux-arm64)?\.yml$/;
export const ARTIFACT_RE =
  /^TideHand-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-(?:mac|win|linux)-(?:arm64|x64|x86_64|universal)\.(?:zip|zip\.blockmap|dmg|exe|exe\.blockmap|AppImage)$/;

function parseArgs(argv) {
  const args = {
    distDir: 'dist',
    bucket: 'tidehand-mobile-updates',
    prefix: 'desktop',
    mirrorUrl: 'https://ota.tidehand.app/desktop',
    version: '',
    notesEnFile: '',
    notesZhFile: '',
    allowResetNotes: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dist-dir') args.distDir = argv[++i] ?? args.distDir;
    else if (flag === '--bucket') args.bucket = argv[++i] ?? args.bucket;
    else if (flag === '--prefix') args.prefix = (argv[++i] ?? '').replace(/^\/+|\/+$/g, '');
    else if (flag === '--mirror-url') args.mirrorUrl = argv[++i] ?? args.mirrorUrl;
    else if (flag === '--version') args.version = (argv[++i] ?? '').replace(/^v/i, '');
    else if (flag === '--notes-en') args.notesEnFile = argv[++i] ?? '';
    else if (flag === '--notes-zh') args.notesZhFile = argv[++i] ?? '';
    else if (flag === '--allow-reset-notes') args.allowResetNotes = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--help' || flag === '-h') {
      console.info(
        'Usage: node scripts/publish-desktop-mirror.mjs --dist-dir dist [--bucket tidehand-mobile-updates] [--prefix desktop] [--mirror-url https://ota.tidehand.app/desktop] [--version X.Y.Z] [--notes-en FILE] [--notes-zh FILE] [--allow-reset-notes] [--dry-run]',
      );
      process.exit(0);
    }
  }
  return args;
}

function objectKeyFor(prefix, name) {
  return prefix ? `${prefix}/${name}` : name;
}

function extractManifestArtifactRefs(manifestYaml) {
  const refs = [];
  for (const rawLine of manifestYaml.split(/\r?\n/)) {
    const match = /^\s*-?\s*url:\s*['"]?([^'"\s#]+)['"]?/.exec(rawLine);
    if (match?.[1]) {
      const base = match[1].split('/').pop();
      if (base) refs.push(base);
    }
  }
  return refs;
}

export function assertManifestPayloadsPresent(distPath, manifestFiles, payloadSet) {
  for (const manifestName of manifestFiles) {
    if (!MANIFEST_RE.test(manifestName)) continue;
    const content = readFileSync(join(distPath, manifestName), 'utf8');
    const refs = extractManifestArtifactRefs(content);
    if (refs.length === 0) {
      throw new Error(`Manifest ${manifestName} references no desktop artifacts.`);
    }
    for (const ref of refs) {
      if (!payloadSet.has(ref)) {
        throw new Error(`Manifest ${manifestName} references missing payload artifact: ${ref}`);
      }
      if ((ref.endsWith('.zip') || ref.endsWith('.exe')) && !payloadSet.has(`${ref}.blockmap`)) {
        throw new Error(`Manifest ${manifestName} is missing required differential blockmap: ${ref}.blockmap`);
      }
    }
  }
}

function contentTypeFor(name) {
  if (name.endsWith('.yml')) return 'text/yaml; charset=utf-8';
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (name.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function cacheControlFor(name) {
  if (ARTIFACT_RE.test(name)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=60, stale-while-revalidate=60';
}

async function uploadObject(bucket, prefix, fileName, filePath, dryRun) {
  await uploadR2MirrorFile({
    bucket,
    key: objectKeyFor(prefix, fileName),
    filePath,
    contentType: contentTypeFor(fileName),
    cacheControl: cacheControlFor(fileName),
    dryRun,
  });
}

async function fetchExistingReleaseNotes(bucket, prefix, mirrorUrl, allowResetNotes, dryRun) {
  if (!dryRun) {
    const key = objectKeyFor(prefix, 'releases-notes.json');
    let rawText;
    try {
      rawText = await readR2MirrorText({ bucket, key });
    } catch (error) {
      if (allowResetNotes) return [];
      throw new Error(
        `Failed to read authoritative ${key} directly from R2 bucket ${bucket}: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-notes to overwrite history intentionally.`,
      );
    }
    if (rawText === null) return [];
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (error) {
      if (allowResetNotes) return [];
      throw new Error(
        `Existing ${key} in R2 bucket ${bucket} is malformed JSON: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-notes to rebuild.`,
      );
    }
    if (!Array.isArray(data?.releases)) {
      if (allowResetNotes) return [];
      throw new Error(`Existing ${key} in R2 bucket ${bucket} is missing a "releases" array.`);
    }
    return data.releases;
  }

  const endpoint = `${mirrorUrl.replace(/\/+$/, '')}/releases-notes.json`;
  let res;
  try {
    res = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    if (allowResetNotes) return [];
    throw new Error(
      `Failed to fetch existing releases-notes.json from ${endpoint}: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-notes to overwrite history intentionally.`,
    );
  }
  if (res.status === 404) {
    return [];
  }
  if (!res.ok) {
    if (allowResetNotes) return [];
    throw new Error(
      `Refusing to overwrite releases-notes.json because ${endpoint} returned HTTP ${res.status}. Pass --allow-reset-notes to reset history intentionally.`,
    );
  }
  let data;
  try {
    data = await res.json();
  } catch (error) {
    if (allowResetNotes) return [];
    throw new Error(
      `Existing releases-notes.json at ${endpoint} is malformed JSON: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-notes to rebuild.`,
    );
  }
  if (!Array.isArray(data?.releases)) {
    if (allowResetNotes) return [];
    throw new Error(`Existing releases-notes.json at ${endpoint} is missing a "releases" array.`);
  }
  return data.releases;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const distPath = resolve(args.distDir);
  if (!existsSync(distPath)) {
    throw new Error(`Distribution directory not found: ${distPath}`);
  }

  const entries = readdirSync(distPath).filter((name) => {
    const full = join(distPath, name);
    return statSync(full).isFile();
  });

  const payloadFiles = entries.filter((name) => ARTIFACT_RE.test(name)).sort();
  const manifestFiles = entries.filter((name) => MANIFEST_RE.test(name) || name === 'SHA256SUMS.txt').sort();

  if (payloadFiles.length === 0 || manifestFiles.length === 0) {
    throw new Error(
      `Expected signed desktop artifacts and manifests in ${distPath} (found ${payloadFiles.length} payloads, ${manifestFiles.length} manifests).`,
    );
  }

  assertManifestPayloadsPresent(distPath, manifestFiles, new Set(payloadFiles));

  if (args.notesEnFile && !existsSync(args.notesEnFile)) {
    throw new Error(`English release notes file not found: ${args.notesEnFile}`);
  }
  if (args.notesZhFile && !existsSync(args.notesZhFile)) {
    throw new Error(`Chinese release notes file not found: ${args.notesZhFile}`);
  }

  console.info(
    `[mirror] Uploading ${payloadFiles.length} versioned payloads first, then ${manifestFiles.length} manifests to ${args.bucket}/${args.prefix || '(root)'}${args.dryRun ? ' (dry-run)' : ''}.`,
  );

  for (const name of payloadFiles) {
    await uploadObject(args.bucket, args.prefix, name, join(distPath, name), args.dryRun);
  }

  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
  const targetVersion = args.version || String(pkg.version ?? '').trim();
  const notesEn = args.notesEnFile ? readFileSync(args.notesEnFile, 'utf8').trim() : '';
  const notesZh = args.notesZhFile ? readFileSync(args.notesZhFile, 'utf8').trim() : '';

  if (targetVersion && (notesEn || notesZh)) {
    const existing = await fetchExistingReleaseNotes(
      args.bucket,
      args.prefix,
      args.mirrorUrl,
      args.allowResetNotes,
      args.dryRun,
    );
    const filtered = existing.filter((item) => item && item.version !== targetVersion);
    const nextEntry = {
      version: targetVersion,
      publishedAt: new Date().toISOString(),
      notes: notesEn || notesZh,
      notesByLocale: {
        ...(notesEn ? { en: notesEn } : {}),
        ...(notesZh ? { 'zh-CN': notesZh } : {}),
      },
    };
    const doc = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      releases: [nextEntry, ...filtered].slice(0, MAX_RELEASE_NOTES_ENTRIES),
    };
    const scratchDir = join(tmpdir(), `tidehand-mirror-notes-${Date.now()}`);
    mkdirSync(scratchDir, { recursive: true });
    const notesPath = join(scratchDir, 'releases-notes.json');
    try {
      writeFileSync(notesPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      await uploadObject(args.bucket, args.prefix, 'releases-notes.json', notesPath, args.dryRun);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  for (const name of manifestFiles) {
    await uploadObject(args.bucket, args.prefix, name, join(distPath, name), args.dryRun);
  }

  console.info(
    `[mirror] Completed ${args.dryRun ? 'dry-run ' : ''}sync for ${args.bucket}/${args.prefix || '(root)'}.`,
  );
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
