#!/usr/bin/env node
/**
 * Desktop & Mobile bundle-budget anti-regression gate for TideHand.
 *
 * Enforces strict post-build ceilings on `out/` Desktop artifacts and a static
 * cold-start guard on Mobile's root layout:
 *  1. Entry JS from `out/renderer/index.html` (`out/renderer/assets/index-*.js`) <= 150 KiB
 *  2. `out/renderer/assets/App-*.js` <= 950 KiB
 *  3. `out/renderer/assets/OverlayRoot-*.js` <= 100 KiB
 *  4. Entry CSS from `out/renderer/index.html` (`out/renderer/assets/index-*.css`) <= 100 KiB
 *  5. `out/renderer/assets/App-*.css` <= 300 KiB
 *  6. Zero legacy KaTeX `.woff` or `.ttf` files in `out/renderer/assets/` (only `.woff2` allowed)
 *  7. `out/main/index.cjs` <= 7.5 MiB
 *  8. `apps/mobile/app/_layout.tsx` must not import, re-export, or require/import `KaTeX_` font assets.
 *
 * Usage:
 *   pnpm build:desktop && node scripts/check-bundle-budget.mjs
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');

const KIB = 1024;
const MIB = 1024 * 1024;

export const BUNDLE_BUDGETS = Object.freeze({
  rendererIndexJsBytes: 150 * KIB,
  rendererAppJsBytes: 950 * KIB,
  rendererOverlayRootJsBytes: 100 * KIB,
  rendererIndexCssBytes: 100 * KIB,
  rendererAppCssBytes: 300 * KIB,
  mainIndexCjsBytes: Math.round(7.5 * MIB),
});

const RENDERER_BUDGET_SPECS = [
  {
    id: 'rendererIndexJs',
    label: 'out/renderer/assets/index-*.js',
    pattern: /^index-[A-Za-z0-9_-]+\.js$/,
    htmlEntryKind: 'js',
    budgetKey: 'rendererIndexJsBytes',
    unit: 'KiB',
  },
  {
    id: 'rendererAppJs',
    label: 'out/renderer/assets/App-*.js',
    pattern: /^App-[A-Za-z0-9_-]+\.js$/,
    budgetKey: 'rendererAppJsBytes',
    unit: 'KiB',
  },
  {
    id: 'rendererOverlayRootJs',
    label: 'out/renderer/assets/OverlayRoot-*.js',
    pattern: /^OverlayRoot-[A-Za-z0-9_-]+\.js$/,
    budgetKey: 'rendererOverlayRootJsBytes',
    unit: 'KiB',
  },
  {
    id: 'rendererIndexCss',
    label: 'out/renderer/assets/index-*.css',
    pattern: /^index-[A-Za-z0-9_-]+\.css$/,
    htmlEntryKind: 'css',
    budgetKey: 'rendererIndexCssBytes',
    unit: 'KiB',
  },
  {
    id: 'rendererAppCss',
    label: 'out/renderer/assets/App-*.css',
    pattern: /^App-[A-Za-z0-9_-]+\.css$/,
    budgetKey: 'rendererAppCssBytes',
    unit: 'KiB',
  },
];

const LEGACY_KATEX_FONT_RE = /^KaTeX_.*\.(?:woff|ttf)$/i;
const KATEX_WOFF2_FONT_RE = /^KaTeX_.*\.woff2$/i;
const KATEX_FONT_SPECIFIER_RE = /KaTeX_/i;

export function formatBytes(bytes, unit = 'KiB') {
  if (unit === 'MiB') {
    return `${(bytes / MIB).toFixed(2)} MiB`;
  }
  return `${(bytes / KIB).toFixed(2)} KiB`;
}

/**
 * Parses `<script src="...">` and `<link rel="stylesheet" href="...">` tags from
 * `out/renderer/index.html` to locate exact entry JS and entry CSS filenames inside
 * `out/renderer/assets/` without accidentally accumulating lazy `index-*.js` route chunks.
 */
export function parseRendererIndexHtmlEntries(indexHtml) {
  if (typeof indexHtml !== 'string' || !indexHtml.trim()) {
    return { entryJsFiles: null, entryCssFiles: null };
  }

  const entryJsFiles = [];
  const seenJs = new Set();
  for (const match of indexHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const clean = match[1].split('?')[0].split('#')[0];
    const assetMatch = /(?:^|\/)assets\/([^/]+\.js)$/i.exec(clean);
    if (assetMatch && !seenJs.has(assetMatch[1])) {
      seenJs.add(assetMatch[1]);
      entryJsFiles.push(assetMatch[1]);
    }
  }

  const entryCssFiles = [];
  const seenCss = new Set();
  for (const tagMatch of indexHtml.matchAll(/<link\b[^>]*>/gi)) {
    const tag = tagMatch[0];
    if (!/\brel=["']stylesheet["']/i.test(tag)) continue;
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag);
    if (!hrefMatch) continue;
    const clean = hrefMatch[1].split('?')[0].split('#')[0];
    const assetMatch = /(?:^|\/)assets\/([^/]+\.css)$/i.exec(clean);
    if (assetMatch && !seenCss.has(assetMatch[1])) {
      seenCss.add(assetMatch[1]);
      entryCssFiles.push(assetMatch[1]);
    }
  }

  return {
    entryJsFiles: entryJsFiles.length > 0 ? entryJsFiles.sort() : null,
    entryCssFiles: entryCssFiles.length > 0 ? entryCssFiles.sort() : null,
  };
}

/**
 * Validates desktop renderer asset sizes and verifies zero legacy KaTeX `.woff`/`.ttf` fonts.
 * Pure helper accepting `{ [fileName]: byteSize }` so unit tests do not touch `out/`.
 * When `options.rendererIndexHtml` is provided, entry JS and entry CSS files are located
 * directly from `index.html` `<script>` and `<link rel="stylesheet">` tags (falling back
 * to glob patterns only when `index.html` is absent).
 */
export function validateRendererAssets(assetSizeMap, budgets = BUNDLE_BUDGETS, options = {}) {
  const violations = [];
  const measurements = [];
  const sizeMap = assetSizeMap ?? {};
  const entries = Object.entries(sizeMap);
  const { entryJsFiles, entryCssFiles } = parseRendererIndexHtmlEntries(options?.rendererIndexHtml);

  for (const spec of RENDERER_BUDGET_SPECS) {
    const budgetBytes = budgets[spec.budgetKey];
    const htmlResolvedNames =
      spec.htmlEntryKind === 'js' ? entryJsFiles : spec.htmlEntryKind === 'css' ? entryCssFiles : null;

    let matching;
    if (htmlResolvedNames && htmlResolvedNames.length > 0) {
      const missingFromAssets = htmlResolvedNames.filter((name) => !(name in sizeMap));
      if (missingFromAssets.length > 0) {
        violations.push(
          `[missingAsset] ${spec.label}: out/renderer/index.html references missing asset(s) ` +
            `${missingFromAssets.join(', ')} in out/renderer/assets/. Run \`pnpm build:desktop\` first.`,
        );
        continue;
      }
      matching = htmlResolvedNames.map((name) => [name, sizeMap[name]]);
    } else {
      matching = entries.filter(([name]) => spec.pattern.test(name)).sort(([a], [b]) => a.localeCompare(b));
      if (matching.length === 0) {
        violations.push(
          `[missingAsset] ${spec.label}: expected built asset was not found in out/renderer/assets/. Run \`pnpm build:desktop\` first.`,
        );
        continue;
      }
    }
    const totalBytes = matching.reduce((sum, [, size]) => sum + size, 0);
    const files = matching.map(([name]) => name);
    measurements.push({
      id: spec.id,
      label: spec.label,
      files,
      bytes: totalBytes,
      budgetBytes,
      unit: spec.unit,
    });
    if (totalBytes > budgetBytes) {
      violations.push(
        `[bundleBudget] ${spec.label} (${files.join(', ')}): ${formatBytes(totalBytes, spec.unit)} ` +
          `(${totalBytes} B) exceeds budget ${formatBytes(budgetBytes, spec.unit)} (${budgetBytes} B). ` +
          'Code-split heavy dependencies behind dynamic import() or trim eager imports.',
      );
    }
  }

  const legacyKatexFonts = entries
    .map(([name]) => name)
    .filter((name) => LEGACY_KATEX_FONT_RE.test(name))
    .sort();
  const woff2KatexFonts = entries
    .map(([name]) => name)
    .filter((name) => KATEX_WOFF2_FONT_RE.test(name))
    .sort();

  measurements.push({
    id: 'legacyKatexFonts',
    label: 'out/renderer/assets/KaTeX_*.{woff,ttf}',
    files: legacyKatexFonts,
    bytes: legacyKatexFonts.length,
    budgetBytes: 0,
    unit: 'files',
    woff2Count: woff2KatexFonts.length,
  });

  if (legacyKatexFonts.length > 0) {
    violations.push(
      `[legacyKatexFont] Found ${legacyKatexFonts.length} legacy KaTeX .woff/.ttf asset(s) in out/renderer/assets/: ` +
        `${legacyKatexFonts.slice(0, 6).join(', ')}${legacyKatexFonts.length > 6 ? ', ...' : ''}. ` +
        'Only .woff2 KaTeX fonts are permitted (check stripLegacyKatexFontsPlugin in scripts/vite-renderer-plugins.mjs).',
    );
  }

  return { violations, measurements };
}

/**
 * Validates the Electron main-process bundle size (`out/main/index.cjs`).
 */
export function validateMainBundle(mainSizeBytes, budgets = BUNDLE_BUDGETS) {
  const violations = [];
  const budgetBytes = budgets.mainIndexCjsBytes;

  if (typeof mainSizeBytes !== 'number' || !Number.isFinite(mainSizeBytes) || mainSizeBytes < 0) {
    violations.push(
      '[missingAsset] out/main/index.cjs: main bundle not found. Run `pnpm build:desktop` before checking bundle budgets.',
    );
    return { violations, measurement: null };
  }

  const measurement = {
    id: 'mainIndexCjs',
    label: 'out/main/index.cjs',
    files: ['index.cjs'],
    bytes: mainSizeBytes,
    budgetBytes,
    unit: 'MiB',
  };

  if (mainSizeBytes > budgetBytes) {
    violations.push(
      `[bundleBudget] out/main/index.cjs: ${formatBytes(mainSizeBytes, 'MiB')} (${mainSizeBytes} B) ` +
        `exceeds budget ${formatBytes(budgetBytes, 'MiB')} (${budgetBytes} B). ` +
        'Ensure heavy runtime dependencies remain externalized or lazily loaded.',
    );
  }

  return { violations, measurement };
}

/**
 * AST check ensuring `apps/mobile/app/_layout.tsx` never statically imports or requires
 * `KaTeX_` font assets on cold start.
 */
export function checkMobileLayoutEagerKatex(sourceContent, relPath = 'apps/mobile/app/_layout.tsx') {
  const violations = [];
  if (typeof sourceContent !== 'string') {
    violations.push(`[missingAsset] ${relPath}: mobile root layout file could not be read.`);
    return violations;
  }

  const sourceFile = ts.createSourceFile(relPath, sourceContent, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  function reportIfKatex(specifier, node) {
    if (!KATEX_FONT_SPECIFIER_RE.test(specifier)) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    violations.push(
      `[mobileColdStartFont] ${relPath}:${line + 1} statically loads KaTeX font asset "${specifier}". ` +
        'Keep KaTeX fonts lazy-loaded outside the root layout to protect mobile cold-start time.',
    );
  }

  function extractKatexTemplateText(tpl) {
    if (KATEX_FONT_SPECIFIER_RE.test(tpl.head.text)) {
      return tpl.getText(sourceFile);
    }
    for (const span of tpl.templateSpans) {
      if (KATEX_FONT_SPECIFIER_RE.test(span.literal.text)) {
        return tpl.getText(sourceFile);
      }
    }
    return null;
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      reportIfKatex(node.moduleSpecifier.text, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      reportIfKatex(node.moduleSpecifier.text, node);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      reportIfKatex(node.moduleReference.expression.text, node);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0];
      if (ts.isStringLiteralLike(arg)) {
        reportIfKatex(arg.text, node);
      } else if (ts.isTemplateExpression(arg)) {
        const matched = extractKatexTemplateText(arg);
        if (matched) {
          reportIfKatex(matched, node);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

/**
 * Pure composite bundle budget evaluator suitable for unit tests and CLI use.
 */
export function evaluateBundleBudgets({
  rendererAssets,
  rendererIndexHtml = null,
  mainBundleBytes,
  mobileLayoutSource,
  budgets = BUNDLE_BUDGETS,
}) {
  const rendererResult = validateRendererAssets(rendererAssets, budgets, { rendererIndexHtml });
  const mainResult = validateMainBundle(mainBundleBytes, budgets);
  const mobileViolations = checkMobileLayoutEagerKatex(mobileLayoutSource);

  const violations = [...rendererResult.violations, ...mainResult.violations, ...mobileViolations];
  const measurements = [...rendererResult.measurements, ...(mainResult.measurement ? [mainResult.measurement] : [])];

  return {
    ok: violations.length === 0,
    violations,
    measurements,
  };
}

export function collectBundleInputsFromDisk(repoRoot = REPO_ROOT) {
  const rendererAssetsDir = join(repoRoot, 'out', 'renderer', 'assets');
  const rendererAssets = {};
  if (existsSync(rendererAssetsDir)) {
    for (const entry of readdirSync(rendererAssetsDir)) {
      const full = join(rendererAssetsDir, entry);
      const st = statSync(full);
      if (st.isFile()) {
        rendererAssets[entry] = st.size;
      }
    }
  }

  const rendererIndexHtmlPath = join(repoRoot, 'out', 'renderer', 'index.html');
  const rendererIndexHtml = existsSync(rendererIndexHtmlPath) ? readFileSync(rendererIndexHtmlPath, 'utf8') : null;

  const mainBundlePath = join(repoRoot, 'out', 'main', 'index.cjs');
  const mainBundleBytes = existsSync(mainBundlePath) ? statSync(mainBundlePath).size : null;

  const mobileLayoutPath = join(repoRoot, 'apps', 'mobile', 'app', '_layout.tsx');
  const mobileLayoutSource = existsSync(mobileLayoutPath) ? readFileSync(mobileLayoutPath, 'utf8') : null;

  return {
    rendererAssets,
    rendererIndexHtml,
    mainBundleBytes,
    mobileLayoutSource,
  };
}

function runCli() {
  const inputs = collectBundleInputsFromDisk(REPO_ROOT);
  const { ok, violations, measurements } = evaluateBundleBudgets(inputs);

  for (const m of measurements) {
    if (m.unit === 'files') {
      console.log(`  ${m.label}: ${m.bytes} file(s) (budget === 0; woff2=${m.woff2Count})`);
    } else {
      const pct = ((m.bytes / m.budgetBytes) * 100).toFixed(1);
      console.log(`  ${m.label}: ${formatBytes(m.bytes, m.unit)} / ${formatBytes(m.budgetBytes, m.unit)} (${pct}%)`);
    }
  }
  console.log('  apps/mobile/app/_layout.tsx eager KaTeX fonts: checked');

  if (!ok) {
    console.error(`ERROR: Bundle budget gate failed with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }

  console.log('OK bundle-budget: all desktop bundle ceilings and mobile cold-start font guards passed.');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
