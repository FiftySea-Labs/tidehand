#!/usr/bin/env node
/**
 * Extracts a compact offline model-spec snapshot from `@earendil-works/pi-ai`'s
 * bundled `dist/providers/data/*.json` catalog into
 * `src/shared/provider-catalog/pi-model-specs.json`.
 *
 * Compact per-model keys:
 * - `c`: context window tokens (positive integer)
 * - `o`: max output tokens (positive integer, optional)
 * - `i`: 1 when image input is supported (optional)
 * - `r`: 1 when reasoning/thinking is supported (optional)
 * - `a`: 1 when Anthropic adaptive thinking is forced (optional)
 *
 * Usage:
 *   node scripts/sync-pi-model-specs.mjs         # regenerate snapshot
 *   node scripts/sync-pi-model-specs.mjs --check # verify snapshot is up to date
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SOURCE_DIR = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data');
const TARGET_PATH = join(REPO_ROOT, 'src', 'shared', 'provider-catalog', 'pi-model-specs.json');

function buildSnapshot() {
  if (!existsSync(SOURCE_DIR)) {
    throw new Error(`Pi-AI provider data directory not found at ${SOURCE_DIR}`);
  }
  const files = readdirSync(SOURCE_DIR)
    .filter((file) => file.endsWith('.json') && !file.startsWith('.'))
    .sort();

  const providers = {};
  let totalModels = 0;

  for (const file of files) {
    const providerId = file.slice(0, -'.json'.length);
    const raw = JSON.parse(readFileSync(join(SOURCE_DIR, file), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;

    const entries = new Map();
    for (const group of Object.values(raw)) {
      if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
      for (const spec of Object.values(group)) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
        if (typeof spec.type === 'string' && spec.type !== 'chat') continue;
        const modelId = typeof spec.id === 'string' ? spec.id.trim() : '';
        if (!modelId) continue;
        const contextWindow = spec.contextWindow;
        if (typeof contextWindow !== 'number' || !Number.isInteger(contextWindow) || contextWindow <= 0) continue;

        const compact = { c: contextWindow };
        if (typeof spec.maxTokens === 'number' && Number.isInteger(spec.maxTokens) && spec.maxTokens > 0) {
          compact.o = spec.maxTokens;
        }
        if (Array.isArray(spec.input) && spec.input.includes('image')) {
          compact.i = 1;
        }
        if (spec.reasoning === true) {
          compact.r = 1;
        }
        if (spec.compat && typeof spec.compat === 'object' && spec.compat.forceAdaptiveThinking === true) {
          compact.a = 1;
        }

        const prev = entries.get(modelId);
        if (!prev || compact.c > prev.c) {
          entries.set(modelId, compact);
        }
      }
    }

    if (entries.size > 0) {
      const sortedModels = {};
      for (const id of [...entries.keys()].sort()) {
        sortedModels[id] = entries.get(id);
        totalModels += 1;
      }
      providers[providerId] = sortedModels;
    }
  }

  // Format with deterministic single-line per-model objects matching Biome JSON formatting.
  const lines = ['{', '  "schemaVersion": 1,', '  "providers": {'];
  const providerIds = Object.keys(providers).sort();
  providerIds.forEach((providerId, pIdx) => {
    lines.push(`    ${JSON.stringify(providerId)}: {`);
    const modelIds = Object.keys(providers[providerId]);
    modelIds.forEach((modelId, mIdx) => {
      const spec = providers[providerId][modelId];
      const fields = Object.entries(spec)
        .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
        .join(', ');
      const comma = mIdx < modelIds.length - 1 ? ',' : '';
      const singleLine = `      ${JSON.stringify(modelId)}: { ${fields} }${comma}`;
      if (singleLine.length <= 120) {
        lines.push(singleLine);
      } else {
        lines.push(`      ${JSON.stringify(modelId)}: {`);
        const entriesArr = Object.entries(spec);
        entriesArr.forEach(([k, v], eIdx) => {
          const eComma = eIdx < entriesArr.length - 1 ? ',' : '';
          lines.push(`        ${JSON.stringify(k)}: ${JSON.stringify(v)}${eComma}`);
        });
        lines.push(`      }${comma}`);
      }
    });
    const pComma = pIdx < providerIds.length - 1 ? ',' : '';
    lines.push(`    }${pComma}`);
  });
  lines.push('  }', '}', '');

  return { content: lines.join('\n'), providerCount: providerIds.length, totalModels };
}

const checkOnly = process.argv.includes('--check');
const { content, providerCount, totalModels } = buildSnapshot();

if (checkOnly) {
  const existing = existsSync(TARGET_PATH) ? readFileSync(TARGET_PATH, 'utf8') : '';
  if (existing !== content) {
    console.error(
      `pi-model-specs.json is out of sync with @earendil-works/pi-ai (${providerCount} providers, ${totalModels} models). Run: node scripts/sync-pi-model-specs.mjs`,
    );
    process.exit(1);
  }
  console.log(`pi-model-specs.json is up to date (${providerCount} providers, ${totalModels} models).`);
} else {
  writeFileSync(TARGET_PATH, content, 'utf8');
  console.log(`Generated ${TARGET_PATH} (${providerCount} providers, ${totalModels} models).`);
}
