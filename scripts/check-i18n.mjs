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
 *
 * Usage:
 *   node scripts/check-i18n.mjs
 *   node scripts/check-i18n.mjs --update-baseline
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const I18N_ROOT = join(ROOT, 'packages', 'i18n');
const CATALOGS_DIR = join(I18N_ROOT, 'src', 'catalogs');
const GLOSSARY_PATH = join(I18N_ROOT, 'glossary.json');
const BASELINE_PATH = join(I18N_ROOT, 'baseline.json');
const UPDATE_BASELINE = process.argv.includes('--update-baseline');

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'ios', 'android', '.expo']);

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

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (CODE_EXTS.has(extname(entry))) out.push(full);
  }
  return out;
}

function isTestFile(rel) {
  return /\.(test|spec)\.[jt]sx?$/.test(rel) || rel.startsWith('tests/');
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

const errors = [];

// ---------------------------------------------------------------------------
// 1. Catalog parity & glossary checks
// ---------------------------------------------------------------------------

async function checkCatalogs() {
  const enDir = join(CATALOGS_DIR, 'en');
  const zhDir = join(CATALOGS_DIR, 'zh-CN');

  if (!existsSync(enDir) || !existsSync(zhDir)) {
    errors.push('Missing packages/i18n/src/catalogs/en or zh-CN directory.');
    return;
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

function scanCodeViolations() {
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

  if (UPDATE_BASELINE) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify({ schemaVersion: 1, files: sorted }, null, 2)}\n`);
    console.log(`Updated i18n migration baseline (${Object.keys(sorted).length} files tracked).`);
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

await checkCatalogs();
scanCodeViolations();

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

console.log('i18n check passed.');
