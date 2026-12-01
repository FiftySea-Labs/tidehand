import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeReleaseVersion, parseBuilderManifestYaml } from './verify-update-artifacts.mjs';

/**
 * Merges arm64 and x64 macOS update manifests (`latest-mac.yml`, `beta-mac.yml`, or any
 * prerelease `<channel>-mac.yml`) produced on separate CI runners into a single
 * dual-architecture manifest accepted by `electron-updater`.
 */
export function mergeMacManifests(manifestTexts, options = {}) {
  if (manifestTexts.length === 0) throw new Error('At least one macOS manifest is required.');
  const expectedVersion = options.expectedVersion
    ? normalizeReleaseVersion(options.expectedVersion)
    : null;
  let version = null;
  let releaseDate = null;
  const filesByUrl = new Map();

  for (const text of manifestTexts) {
    const parsed = parseBuilderManifestYaml(text);
    if (!parsed.version) throw new Error('Manifest missing version field.');
    const normalizedVersion = normalizeReleaseVersion(parsed.version);
    if (version && version !== normalizedVersion) {
      throw new Error(`Version mismatch across manifests: ${version} vs ${normalizedVersion}`);
    }
    if (expectedVersion && normalizedVersion !== expectedVersion) {
      throw new Error(
        `Manifest version "${normalizedVersion}" does not match expected version "${expectedVersion}".`,
      );
    }
    version = normalizedVersion;
    const dateMatch = /^releaseDate:\s*['"]?([^'"\r\n]+)['"]?/m.exec(text);
    if (dateMatch && !releaseDate) releaseDate = dateMatch[1].trim();
    for (const file of parsed.files) {
      if (filesByUrl.has(file.url)) {
        throw new Error(`Duplicate artifact entry across macOS manifests: ${file.url}`);
      }
      filesByUrl.set(file.url, file);
    }
  }

  const files = [...filesByUrl.values()].sort((a, b) => a.url.localeCompare(b.url));
  if (files.length === 0) throw new Error('Merged manifest contains no files.');

  if (options.requireDualArch) {
    const hasArm64 = files.some((f) => f.url.includes('arm64'));
    const hasX64 = files.some((f) => !f.url.includes('arm64'));
    if (!hasArm64 || !hasX64) {
      throw new Error(
        `Merged macOS manifest must include both arm64 and x64 entries (got: ${files.map((f) => f.url).join(', ')}).`,
      );
    }
  }

  const primary = files.find((f) => f.url.includes('arm64')) ?? files[0];

  const lines = [`version: ${version}`, 'files:'];
  for (const f of files) {
    lines.push(`  - url: ${f.url}`);
    lines.push(`    sha512: ${f.sha512}`);
    lines.push(`    size: ${f.size}`);
    if (typeof f.blockMapSize === 'number') {
      lines.push(`    blockMapSize: ${f.blockMapSize}`);
    }
  }
  lines.push(`path: ${primary.url}`);
  lines.push(`sha512: ${primary.sha512}`);
  lines.push(`releaseDate: '${releaseDate ?? new Date().toISOString()}'`);
  return `${lines.join('\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  if (outIdx === -1 || !args[outIdx + 1]) {
    throw new Error(
      'Usage: node scripts/merge-mac-update-manifests.mjs <a.yml> <b.yml> --out <merged.yml> [--expected-version <ver>] [--require-dual-arch]',
    );
  }
  const outPath = resolve(args[outIdx + 1]);
  const expectedVerIdx = args.indexOf('--expected-version');
  const expectedVersion = expectedVerIdx !== -1 ? args[expectedVerIdx + 1] : undefined;
  const requireDualArch = args.includes('--require-dual-arch');

  const skipIndices = new Set([outIdx, outIdx + 1]);
  if (expectedVerIdx !== -1) {
    skipIndices.add(expectedVerIdx);
    skipIndices.add(expectedVerIdx + 1);
  }
  const inputs = args.filter((arg, i) => !skipIndices.has(i) && arg !== '--require-dual-arch');
  const merged = mergeMacManifests(
    inputs.map((p) => readFileSync(resolve(p), 'utf8')),
    { expectedVersion, requireDualArch },
  );
  writeFileSync(outPath, merged, 'utf8');
  console.info(`[tidehand:merge-mac-manifests] wrote ${outPath}`);
}
