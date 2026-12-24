#!/usr/bin/env node
/**
 * Static i18n quality gate for TideHand.
 *
 * Enforces:
 * 1. Exact catalog parity across `packages/i18n/src/catalogs/en` and `zh-CN`
 *    (matching files, keys, placeholder sets, plural shapes, and non-empty values).
 * 2. Glossary discipline from `packages/i18n/glossary.json` on translated catalogs.
 * 3. Zero inline language branching (`tr()`, `isZh`, `language === 'zh-CN'`),
 *    inline bilingual fields (`labelZh`, `titleZh`, etc.), or raw CJK UI strings
 *    in application source files (enforced with an optional ratchet baseline
 *    `packages/i18n/baseline.json` during staged migration; zero-tolerance once removed).
 * 4. Orphan i18n key ratchet (`packages/i18n/orphan-baseline.json`):
 *    - Extracts every leaf key from `packages/i18n/src/catalogs/en`.
 *    - Collects referenced keys across production source files via exact string literals
 *      and 2+ segment dynamic prefixes from template expressions (`` `a.b.${x}` ``) and
 *      string concatenation (`'a.b.' + x`). Plain string literals never mask namespaces.
 *    - Fails if any NEW unreferenced key appears outside `orphan-baseline.json`.
 *
 * Usage:
 *   node --import tsx scripts/check-i18n.mjs
 *   node --import tsx scripts/check-i18n.mjs --update-baseline
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

export const ROOT = resolve(import.meta.dirname, '..');
const I18N_ROOT = join(ROOT, 'packages', 'i18n');
const CATALOGS_DIR = join(I18N_ROOT, 'src', 'catalogs');
const GLOSSARY_PATH = join(I18N_ROOT, 'glossary.json');
const BASELINE_PATH = join(I18N_ROOT, 'baseline.json');
export const ORPHAN_BASELINE_PATH = join(I18N_ROOT, 'orphan-baseline.json');

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const TS_CODE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORE_DIRS = new Set(['node_modules', '.git', '.worktree', 'dist', 'out', 'ios', 'android', '.expo']);

/**
 * Explicitly exempt non-UI files containing intentional multilingual matching
 * patterns, bilingual AI tool search aliases, or language preference plumbing.
 */
const EXEMPT_CODE_FILES = new Set([
  // Language preference plumbing (persisting/validating locale values)
  'src/renderer/i18n/preferences.tsx',
  'src/renderer/i18n/context.tsx',
  'src/main/i18n.ts',
  'apps/mobile/src/i18n/index.ts',
  'apps/mobile/src/i18n/context.tsx',
  // Intentional bilingual AI tool searchAlias metadata
  'src/main/capabilities/control-search.ts',
  'src/main/capabilities/product-catalog.ts',
  'src/main/domains/engineering-tools.ts',
  'src/main/domains/office-docs-tools.ts',
  'src/main/domains/bot-lifecycle-tools.ts',
  'src/main/domains/bot-collab-tools.ts',
  'src/main/domains/flow-lifecycle-tools.ts',
  'src/main/domains/skill-lifecycle-tools.ts',
  'src/main/domains/skill-learning-tools.ts',
  'src/main/domains/ask-user-tool.ts',
  'src/main/domains/channel-outbound-tools.ts',
  'src/main/domains/secret-handoff-tools.ts',
  'src/main/domains/object-calls.ts',
  // Multilingual safety / intent heuristic regexes & bilingual issue report template
  'src/main/browser/safety.ts',
  'src/main/policy/run-guardrails.ts',
  'src/main/runtime/plan-continuation.ts',
  'src/main/domains/group-mentions.ts',
  'src/main/domains/session-title/heuristics.ts',
  'src/main/domains/session-title/prompt.ts',
  'src/main/diagnostics/bundle.ts',
]);

/**
 * Files allowed to hold the locale validation guard (`=== 'en' || === 'zh-CN'`)
 * purely for protocol/storage validation (zero UI copy).
 */
const LOCALE_VALIDATION_FILES = new Set([
  'src/main/index.ts',
  'src/main/core/settings.ts',
  'apps/mobile/src/context/RemoteAppContext.tsx',
  'src/shared/settings-places.ts',
]);

function walkFiles(dir, out = [], exts = CODE_EXTS) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out, exts);
    else if (exts.has(extname(entry))) out.push(full);
  }
  return out;
}

function isTestFile(rel) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel) || rel.startsWith('tests/') || rel.includes('/__tests__/');
}

function extractPlaceholders(value) {
  const texts = typeof value === 'string' ? [value] : Object.values(value).filter((v) => typeof v === 'string');
  const set = new Set();
  for (const text of texts) {
    for (const match of text.matchAll(/\{(\w+)\}/g)) {
      if (match[1]) set.add(match[1]);
    }
  }
  return set;
}

function flattenCatalogObject(modExports) {
  const exported = Object.values(modExports).find((val) => val && typeof val === 'object' && !Array.isArray(val));
  return exported && typeof exported === 'object' ? exported : null;
}

// ---------------------------------------------------------------------------
// 1. Catalog parity & glossary checks
// ---------------------------------------------------------------------------

export async function checkCatalogs(errors = []) {
  const enDir = join(CATALOGS_DIR, 'en');
  const zhDir = join(CATALOGS_DIR, 'zh-CN');
  const allEnKeys = new Set();

  if (!existsSync(enDir) || !existsSync(zhDir)) {
    errors.push('Missing packages/i18n/src/catalogs/en or zh-CN directory.');
    return { allEnKeys: [] };
  }

  const enFiles = walkFiles(enDir)
    .map((f) => relative(enDir, f).replace(/\\/g, '/'))
    .sort();
  const zhFiles = walkFiles(zhDir)
    .map((f) => relative(zhDir, f).replace(/\\/g, '/'))
    .sort();

  const enFileSet = new Set(enFiles);
  const zhFileSet = new Set(zhFiles);

  for (const rel of enFiles) {
    if (!zhFileSet.has(rel)) errors.push(`Missing zh-CN catalog mirror for en/${rel}`);
  }
  for (const rel of zhFiles) {
    if (!enFileSet.has(rel)) errors.push(`Extra zh-CN catalog without en mirror: zh-CN/${rel}`);
  }

  const glossary = existsSync(GLOSSARY_PATH) ? JSON.parse(readFileSync(GLOSSARY_PATH, 'utf8')) : { rules: [] };
  const compileGlossaryRules = (locale) =>
    (glossary.rules ?? [])
      .filter((r) => r.locale === locale)
      .map((r) => ({
        ...r,
        compiledPatterns: (r.forbiddenPatterns ?? []).map((p) => new RegExp(p, locale === 'en' ? 'i' : '')),
      }));
  const zhGlossaryRules = compileGlossaryRules('zh-CN');
  const enGlossaryRules = compileGlossaryRules('en');

  for (const rel of enFiles) {
    if (!zhFileSet.has(rel)) continue;
    const enMod = await import(pathToFileURL(join(enDir, rel)).href);
    const zhMod = await import(pathToFileURL(join(zhDir, rel)).href);
    const enObj = flattenCatalogObject(enMod);
    const zhObj = flattenCatalogObject(zhMod);

    if (!enObj) {
      errors.push(`Catalog en/${rel} does not export a message record.`);
      continue;
    }
    if (!zhObj) {
      errors.push(`Catalog zh-CN/${rel} does not export a message record.`);
      continue;
    }

    const enKeys = Object.keys(enObj);
    const zhKeys = Object.keys(zhObj);
    const enKeySet = new Set(enKeys);
    const zhKeySet = new Set(zhKeys);

    for (const key of enKeys) {
      allEnKeys.add(key);
      if (!zhKeySet.has(key)) {
        errors.push(`Missing zh-CN translation for "${key}" in zh-CN/${rel}`);
        continue;
      }
      const enVal = enObj[key];
      const zhVal = zhObj[key];
      const enIsPlural = typeof enVal !== 'string';
      const zhIsPlural = typeof zhVal !== 'string';
      if (enIsPlural !== zhIsPlural) {
        errors.push(`Shape mismatch for "${key}" in zh-CN/${rel} (string vs plural object).`);
        continue;
      }
      if (!enIsPlural && enVal.trim().length === 0) {
        errors.push(`Empty English message for "${key}" in en/${rel}`);
      }
      if (!zhIsPlural && zhVal.trim().length === 0) {
        errors.push(`Empty zh-CN message for "${key}" in zh-CN/${rel}`);
      }
      if (enIsPlural) {
        if (typeof enVal.one !== 'string' || typeof enVal.other !== 'string') {
          errors.push(`English plural "${key}" in en/${rel} must define both "one" and "other".`);
        }
        if (typeof zhVal.other !== 'string' || zhVal.other.trim().length === 0) {
          errors.push(`zh-CN plural "${key}" in zh-CN/${rel} must define non-empty "other".`);
        }
      }

      const enPh = extractPlaceholders(enVal);
      const zhPh = extractPlaceholders(zhVal);
      for (const p of enPh) {
        if (!zhPh.has(p)) {
          errors.push(`Placeholder "{${p}}" missing in zh-CN translation of "${key}" (zh-CN/${rel}).`);
        }
      }
      for (const p of zhPh) {
        if (!enPh.has(p)) {
          errors.push(`Unexpected placeholder "{${p}}" in zh-CN translation of "${key}" (zh-CN/${rel}).`);
        }
      }

      // Glossary checks on en and zh-CN strings
      const runGlossaryRules = (localeLabel, catalogRel, rawVal, rules) => {
        const texts =
          typeof rawVal === 'string' ? [rawVal] : Object.values(rawVal).filter((v) => typeof v === 'string');
        for (const text of texts) {
          for (const rule of rules) {
            for (const bad of rule.forbidden ?? []) {
              if (text.includes(bad)) {
                errors.push(
                  `Glossary violation [${rule.id}] in ${localeLabel}/${catalogRel} ("${key}"): found "${bad}", use "${rule.preferred}" instead.`,
                );
              }
            }
            for (const re of rule.compiledPatterns ?? []) {
              const m = re.exec(text);
              if (m) {
                errors.push(
                  `Glossary violation [${rule.id}] in ${localeLabel}/${catalogRel} ("${key}"): matched "${m[0]}", use "${rule.preferred}" instead.`,
                );
              }
            }
          }
        }
      };
      runGlossaryRules('en', rel, enVal, enGlossaryRules);
      runGlossaryRules('zh-CN', rel, zhVal, zhGlossaryRules);
    }

    for (const key of zhKeys) {
      if (!enKeySet.has(key)) {
        errors.push(`Orphan zh-CN key "${key}" in zh-CN/${rel} (not present in en/${rel}).`);
      }
    }
  }

  return { allEnKeys: [...allEnKeys].sort() };
}

// ---------------------------------------------------------------------------
// 2. Source code anti-regression checks (tr(), language branches, bilingual fields, CJK)
// ---------------------------------------------------------------------------

const TR_CALL_RE = /(?<![.\w])(?:prefs\??\.|preferences\??\.)?tr\s*\(/g;
const TR_DECL_RE = /(?:const|let|function)\s+tr\s*(?:=|\()/g;
const LANG_BRANCH_RE =
  /\b(?:isZh|isChinese|isEnglish)\b|\b(?:language|lang|locale|appLanguage)\s*(?:\(\))?\s*(?:===|!==|==|!=)\s*['"`]zh(?:-CN|-Hans)?['"`]|\b(?:language|lang|locale|appLanguage)\s*(?:\(\))?\s*(?:===|!==|==|!=)\s*['"`]en(?:-[A-Z]+)?['"`]|\b(?:language|lang|locale)\s*(?:\(\))?\.startsWith\(\s*['"`]zh['"`]\s*\)/g;
const BILINGUAL_FIELD_RE =
  /\b(?:label|title|name|description|summary|subtitle|text|message|hint|placeholder|body|detail|reason|cta|action|badge|status|group|category)(?:Zh|En|Cn)\b|\{\s*en\s*:\s*['"`][^'"`\n]+['"`]\s*,\s*(?:zh|'zh-CN'|"zh-CN")\s*:/g;

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, '');
}

export function scanCodeViolations(errors = [], options = {}) {
  const { updateBaseline = false } = options;
  const scanRoots = ['src', 'apps/mobile/src', 'apps/mobile/app', 'packages'];
  const current = {};

  for (const dir of scanRoots) {
    for (const full of walkFiles(join(ROOT, dir))) {
      const rel = relative(ROOT, full).replace(/\\/g, '/');
      if (isTestFile(rel)) continue;
      if (rel.startsWith('packages/i18n/')) continue;
      if (EXEMPT_CODE_FILES.has(rel)) continue;

      const raw = readFileSync(full, 'utf8');
      const stripped = stripComments(raw);

      const trMatches = stripped.match(TR_CALL_RE) ?? [];
      const trDecls = stripped.match(TR_DECL_RE) ?? [];
      const trCount = Math.max(0, trMatches.length - trDecls.length);

      let branchCount = (stripped.match(LANG_BRANCH_RE) ?? []).length;
      if (LOCALE_VALIDATION_FILES.has(rel)) {
        // Subtract pure validation checks (`=== 'en' || ... === 'zh-CN'`) that return no UI copy.
        const validationOnly =
          stripped.match(/(?:===|!==)\s*['"]en['"]\s*(?:\|\||&&)\s*[\w.?()]+\s*(?:===|!==)\s*['"]zh-CN['"]/g)?.length ??
          0;
        const validationOnlyRev =
          stripped.match(/(?:===|!==)\s*['"]zh-CN['"]\s*(?:\|\||&&)\s*[\w.?()]+\s*(?:===|!==)\s*['"]en['"]/g)?.length ??
          0;
        branchCount = Math.max(0, branchCount - (validationOnly + validationOnlyRev) * 2);
      }

      const bilingualCount = (stripped.match(BILINGUAL_FIELD_RE) ?? []).length;

      let cjkLines = 0;
      for (const line of stripped.split('\n')) {
        if (/[\u4e00-\u9fff]/.test(line)) cjkLines++;
      }

      if (trCount > 0 || branchCount > 0 || bilingualCount > 0 || cjkLines > 0) {
        current[rel] = {
          tr: trCount,
          branch: branchCount,
          bilingual: bilingualCount,
          cjk: cjkLines,
        };
      }
    }
  }

  const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));

  if (updateBaseline) {
    // Only maintain `baseline.json` if inline violations exist or the file already exists.
    // When inline violations are zero and the file is absent, keep zero-tolerance mode.
    if (existsSync(BASELINE_PATH) || Object.keys(sorted).length > 0) {
      writeFileSync(BASELINE_PATH, `${JSON.stringify({ schemaVersion: 1, files: sorted }, null, 2)}\n`);
      console.log(`Updated i18n migration baseline (${Object.keys(sorted).length} files tracked).`);
    }
    return;
  }

  if (!existsSync(BASELINE_PATH)) {
    for (const [rel, counts] of Object.entries(sorted)) {
      errors.push(
        `Inline i18n violation in ${rel}: tr=${counts.tr}, branch=${counts.branch}, bilingual=${counts.bilingual}, cjk=${counts.cjk}`,
      );
    }
    return;
  }

  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  const allowed = baseline.files ?? {};

  for (const [rel, counts] of Object.entries(sorted)) {
    const prev = allowed[rel];
    if (!prev) {
      errors.push(
        `New inline i18n violation in ${rel} (not in baseline): tr=${counts.tr}, branch=${counts.branch}, bilingual=${counts.bilingual}, cjk=${counts.cjk}`,
      );
      continue;
    }
    for (const metric of ['tr', 'branch', 'bilingual', 'cjk']) {
      if (counts[metric] > (prev[metric] ?? 0)) {
        errors.push(
          `i18n regression in ${rel}: ${metric} increased from ${prev[metric] ?? 0} to ${counts[metric]}. Use @tidehand/i18n instead.`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Orphan i18n key ratchet
// ---------------------------------------------------------------------------

const DOTTED_KEY_RE = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/;
// Require at least 2 dotted segments (e.g. `desktop.library.`) so single-segment
// prefixes such as `desktop.` or `onboarding.` can never mask an entire catalog namespace.
const DOTTED_PREFIX_RE = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]*)*\.$/;

function extractLeftmostConcatPrefix(node) {
  let cur = node;
  while (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    cur = cur.left;
  }
  if (ts.isStringLiteralLike(cur)) {
    return cur.text;
  }
  return null;
}

/**
 * Extracts exact i18n key references and dynamic key prefixes from a single source file
 * using the TypeScript AST parser.
 */
export function extractKeyReferencesFromSource(relPath, content) {
  const normalizedPath = relPath.replace(/\\/g, '/');
  const scriptKind =
    normalizedPath.endsWith('.tsx') || normalizedPath.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(normalizedPath, content, ts.ScriptTarget.Latest, false, scriptKind);

  const exactKeys = new Set();
  const dynamicPrefixes = new Set();

  function addPrefixCandidate(text) {
    if (!text || text.length < 3 || !text.includes('.')) return;
    if (DOTTED_PREFIX_RE.test(text)) {
      dynamicPrefixes.add(text);
    }
  }

  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const text = node.text;
      // Plain string literals only count as exact key matches; never add them to
      // `dynamicPrefixes` so checks like `action.startsWith('desktop.')` cannot
      // mask entire i18n namespaces.
      if (text.includes('.') && DOTTED_KEY_RE.test(text)) {
        exactKeys.add(text);
      }
    } else if (ts.isTemplateExpression(node)) {
      const head = node.head.text;
      addPrefixCandidate(head);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const leftPrefix = extractLeftmostConcatPrefix(node);
      if (leftPrefix) {
        addPrefixCandidate(leftPrefix);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return { exactKeys, dynamicPrefixes };
}

/**
 * Computes unreferenced catalog keys given the full `en` catalog key list and
 * collected exact + dynamic prefix references.
 */
export function findOrphanKeys(allKeys, exactKeys, dynamicPrefixes) {
  const prefixes = [...dynamicPrefixes];
  const orphans = [];

  for (const key of allKeys) {
    if (exactKeys.has(key)) continue;
    let matchedPrefix = false;
    for (const prefix of prefixes) {
      if (key.startsWith(prefix)) {
        matchedPrefix = true;
        break;
      }
    }
    if (!matchedPrefix) {
      orphans.push(key);
    }
  }

  return orphans.sort();
}

/**
 * Compares currently unreferenced i18n keys against the frozen orphan baseline.
 */
export function compareOrphanKeysAgainstBaseline(currentOrphans, baselineOrphans) {
  const currentSet = new Set(currentOrphans);
  const baselineSet = new Set(baselineOrphans);

  const newOrphans = [];
  for (const key of currentOrphans) {
    if (!baselineSet.has(key)) {
      newOrphans.push(key);
    }
  }

  const resolvedOrphans = [];
  for (const key of baselineOrphans) {
    if (!currentSet.has(key)) {
      resolvedOrphans.push(key);
    }
  }

  return {
    newOrphans: newOrphans.sort(),
    resolvedOrphans: resolvedOrphans.sort(),
  };
}

export function scanOrphanKeys(allEnKeys, repoRoot = ROOT) {
  const exactKeys = new Set();
  const dynamicPrefixes = new Set();
  const scanRoots = ['src', 'apps/mobile/src', 'apps/mobile/app', 'packages'];
  let scannedFiles = 0;

  for (const dir of scanRoots) {
    for (const full of walkFiles(join(repoRoot, dir), [], TS_CODE_EXTS)) {
      const rel = relative(repoRoot, full).replace(/\\/g, '/');
      if (isTestFile(rel) || rel.endsWith('.d.ts')) continue;
      if (rel.startsWith('packages/i18n/src/catalogs/')) continue;
      if (dir === 'packages' && !/^packages\/[^/]+\/src\//.test(rel)) continue;

      scannedFiles++;
      const content = readFileSync(full, 'utf8');
      const refs = extractKeyReferencesFromSource(rel, content);
      for (const k of refs.exactKeys) exactKeys.add(k);
      for (const p of refs.dynamicPrefixes) dynamicPrefixes.add(p);
    }
  }

  const orphans = findOrphanKeys(allEnKeys, exactKeys, dynamicPrefixes);
  return {
    scannedFiles,
    totalKeys: allEnKeys.length,
    referencedKeys: allEnKeys.length - orphans.length,
    orphans,
  };
}

async function runCli() {
  const args = new Set(process.argv.slice(2));
  const updateBaseline = args.has('--update-baseline');
  const allowIncrease = args.has('--allow-increase');
  const errors = [];

  const { allEnKeys } = await checkCatalogs(errors);
  scanCodeViolations(errors, { updateBaseline });

  const orphanScan = scanOrphanKeys(allEnKeys, ROOT);

  if (updateBaseline) {
    if (errors.length > 0) {
      console.error(`ERROR: Cannot update i18n orphan baseline while ${errors.length} catalog/inline error(s) exist:`);
      for (const err of errors.slice(0, 40)) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    if (existsSync(ORPHAN_BASELINE_PATH) && !allowIncrease) {
      const existing = JSON.parse(readFileSync(ORPHAN_BASELINE_PATH, 'utf8'));
      const { newOrphans } = compareOrphanKeysAgainstBaseline(orphanScan.orphans, existing.orphans ?? []);
      if (newOrphans.length > 0) {
        console.error(
          `ERROR: Refusing to raise i18n orphan baseline with ${newOrphans.length} new orphan key(s) without --allow-increase:`,
        );
        for (const k of newOrphans.slice(0, 40)) console.error(`  - ${k}`);
        process.exit(1);
      }
    }
    const payload = {
      schemaVersion: 1,
      orphanCount: orphanScan.orphans.length,
      orphans: orphanScan.orphans,
    };
    writeFileSync(ORPHAN_BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(
      `Updated i18n orphan baseline (${orphanScan.totalKeys} keys across ${orphanScan.scannedFiles} production files): ` +
        `referenced=${orphanScan.referencedKeys}, orphans=${orphanScan.orphans.length}.`,
    );
    return;
  }

  let resolvedOrphans = [];
  if (!existsSync(ORPHAN_BASELINE_PATH)) {
    errors.push(
      `Missing i18n orphan baseline at ${relative(ROOT, ORPHAN_BASELINE_PATH)}. Run \`pnpm check:i18n -- --update-baseline\` first.`,
    );
  } else {
    const baseline = JSON.parse(readFileSync(ORPHAN_BASELINE_PATH, 'utf8'));
    const cmp = compareOrphanKeysAgainstBaseline(orphanScan.orphans, baseline.orphans ?? []);
    resolvedOrphans = cmp.resolvedOrphans;
    for (const key of cmp.newOrphans) {
      errors.push(
        `New unreferenced i18n key "${key}" (not in packages/i18n/orphan-baseline.json). Reference it in production code or remove it from both en and zh-CN catalogs.`,
      );
    }
  }

  if (errors.length > 0) {
    console.error(`i18n check failed with ${errors.length} error(s):`);
    for (const err of errors.slice(0, 60)) {
      console.error(`  - ${err}`);
    }
    if (errors.length > 60) {
      console.error(`  ... and ${errors.length - 60} more.`);
    }
    process.exit(1);
  }

  console.log(
    `OK i18n: ${orphanScan.totalKeys} keys verified across ${orphanScan.scannedFiles} files ` +
      `(referenced=${orphanScan.referencedKeys}, orphans=${orphanScan.orphans.length}, newOrphans=0).`,
  );
  if (resolvedOrphans.length > 0) {
    console.log(
      `TIP: ${resolvedOrphans.length} previously orphaned i18n key(s) were cleaned up or referenced. ` +
        'Run `pnpm check:i18n -- --update-baseline` to tighten packages/i18n/orphan-baseline.json.',
    );
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
