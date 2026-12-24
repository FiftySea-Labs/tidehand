import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUNDLE_BUDGETS,
  checkMobileLayoutEagerKatex,
  evaluateBundleBudgets,
  validateMainBundle,
  validateRendererAssets,
} from '../../scripts/check-bundle-budget.mjs';
import {
  analyzeCssFile,
  analyzeSourceFile,
  CSS_MONOLITH_LINE_THRESHOLD,
  compareAgainstBaseline,
  HARD_LINE_CEILING,
  MONOLITH_LINE_THRESHOLD,
} from '../../scripts/check-code-health.mjs';
import {
  compareOrphanKeysAgainstBaseline,
  extractKeyReferencesFromSource,
  findOrphanKeys,
} from '../../scripts/check-i18n.mjs';
import { analyzeUnusedModuleGraph, compareUnusedAgainstBaseline } from '../../scripts/check-unused.mjs';

describe('P2-3 anti-regression quality gates', () => {
  describe('check-code-health: Rule 5 big-table store.list AST ratchet', () => {
    it('flags full-table store.list() on all 6 high-volume tables via string literals and STORE_TABLES.*', () => {
      const sample = [
        "import { STORE_TABLES } from '../../shared/store-tables';",
        'export function scanBigTables(store: any, deps: any, ctx: any) {',
        "  store.list('messages');",
        '  deps.store.list<any>(STORE_TABLES.runs);',
        '  this.store.list(STORE_TABLES.group_messages);',
        "  ctx.store.list('memories');",
        '  store.list(STORE_TABLES.artifacts);',
        "  store.list(STORE_TABLES['attachments']);",
        '  // Allowed: small tables and indexed query helpers',
        "  store.list('bots');",
        '  store.list(STORE_TABLES.flows);',
        '  store.listRecentRuns({ limit: 20 });',
        '  deps.store.listBySession(STORE_TABLES.messages, "s1");',
        '  store.get(STORE_TABLES.messages, "m1");',
        '}',
      ].join('\n');

      const analysis = analyzeSourceFile('src/main/domains/sample-big-table.ts', sample);
      assert.deepEqual(analysis.bigTableListLines, [3, 4, 5, 6, 7, 8]);
    });

    it('enforces bigTableListCalls ratchet increases and reports improvements', () => {
      const baseline = {
        schemaVersion: 1,
        monolithThreshold: MONOLITH_LINE_THRESHOLD,
        hardLineCeiling: HARD_LINE_CEILING,
        cssMonolithThreshold: CSS_MONOLITH_LINE_THRESHOLD,
        oversizedFiles: {},
        oversizedCssFiles: {},
        emptyCatches: {},
        bigTableListCalls: {
          'src/main/domains/legacy.ts': 2,
          'src/main/domains/improved.ts': 3,
        },
      };

      const current = {
        ...baseline,
        bigTableListCalls: {
          'src/main/domains/legacy.ts': 3, // regressed
          'src/main/domains/new-scan.ts': 1, // new file
          'src/main/domains/improved.ts': 1, // improved
        },
      };

      const { violations, improvements } = compareAgainstBaseline(current, baseline, []);
      assert.equal(violations.length, 2);
      assert.ok(violations.some((v) => v.includes('[bigTableList]') && v.includes('src/main/domains/legacy.ts')));
      assert.ok(violations.some((v) => v.includes('[bigTableList]') && v.includes('src/main/domains/new-scan.ts')));
      assert.ok(improvements.some((i) => i.includes('src/main/domains/improved.ts')));
    });
  });

  describe('check-code-health: Rule 6 CSS monolith file-size ratchet', () => {
    it('flags CSS files > 1200 lines and allows CSS files <= 1200 lines', () => {
      const exact1200 = Array.from({ length: 1200 }, (_, i) => `.c-${i} { color: red; }`).join('\n');
      const over1200 = Array.from({ length: 1201 }, (_, i) => `.c-${i} { color: red; }`).join('\n');

      const okCss = analyzeCssFile('src/renderer/features/demo/ok.css', exact1200);
      assert.equal(okCss.lineCount, 1200);
      assert.equal(okCss.oversized, false);
      assert.equal(okCss.inWatchZone, true);

      const bigCss = analyzeCssFile('src/renderer/features/demo/big.css', over1200);
      assert.equal(bigCss.lineCount, 1201);
      assert.equal(bigCss.oversized, true);

      const baseline = {
        schemaVersion: 1,
        monolithThreshold: MONOLITH_LINE_THRESHOLD,
        hardLineCeiling: HARD_LINE_CEILING,
        cssMonolithThreshold: CSS_MONOLITH_LINE_THRESHOLD,
        oversizedFiles: {},
        oversizedCssFiles: {
          'src/renderer/features/projects/projects.css': 4900,
          'src/renderer/features/usage/usage.css': 1500,
        },
        emptyCatches: {},
        bigTableListCalls: {},
      };

      const current = {
        ...baseline,
        oversizedCssFiles: {
          'src/renderer/features/projects/projects.css': 4910, // grew
          'src/renderer/features/demo/big.css': 1201, // new CSS monolith
          'src/renderer/features/usage/usage.css': 1300, // shrank
        },
      };

      const { violations, improvements } = compareAgainstBaseline(current, baseline, []);
      assert.equal(violations.length, 2);
      assert.ok(violations.some((v) => v.includes('[cssMonolithRatchet]') && v.includes('projects.css')));
      assert.ok(violations.some((v) => v.includes('[cssMonolithRatchet]') && v.includes('big.css')));
      assert.ok(improvements.some((i) => i.includes('usage.css')));
    });
  });

  describe('check-i18n: orphan key ratchet', () => {
    it('detects new unreferenced keys while protecting exact refs, template prefixes, and string concatenation', () => {
      const catalogKeys = [
        'desktop.used.exact',
        'desktop.foo.alpha',
        'desktop.foo.beta',
        'desktop.concat.one',
        'desktop.concat.two',
        'desktop.orphan.legacy',
        'desktop.orphan.newlyAdded',
      ];

      const source = [
        'export function render(t: (k: string) => string, id: string, suffix: string) {',
        "  const a = t('desktop.used.exact');",
        '  const b = t(`desktop.foo.${id}`);',
        "  const c = t('desktop.concat.' + suffix);",
        '  return [a, b, c];',
        '}',
      ].join('\n');

      const refs = extractKeyReferencesFromSource('src/renderer/demo.ts', source);
      const orphans = findOrphanKeys(catalogKeys, refs.exactKeys, refs.dynamicPrefixes);

      assert.deepEqual(orphans, ['desktop.orphan.legacy', 'desktop.orphan.newlyAdded']);

      const cmp = compareOrphanKeysAgainstBaseline(orphans, ['desktop.orphan.legacy', 'desktop.orphan.cleanedUp']);
      assert.deepEqual(cmp.newOrphans, ['desktop.orphan.newlyAdded']);
      assert.deepEqual(cmp.resolvedOrphans, ['desktop.orphan.cleanedUp']);
    });
  });

  describe('check-unused: unused files & truly dead exports ratchet', () => {
    it('flags unreferenced production files and truly dead exported values while sparing barrels and internally used exports', () => {
      const files = {
        'src/main/index.ts': [
          "import { usedFn } from './barrel';",
          "import { activeHelper } from './moduleA';",
          'export const boot = () => [usedFn(), activeHelper()];',
        ].join('\n'),
        'src/main/barrel.ts': "export { usedFn, reExportedFn } from './moduleB';\n",
        'src/main/moduleA.ts': [
          'export function activeHelper() { return internalUsedExport(); }',
          'export function internalUsedExport() { return 42; }',
          'export const trulyDeadConst = 99;',
          'export function trulyDeadFn() { return 0; }',
          'export class TrulyDeadClass {}',
          'export type ExportedTypeOnly = { id: string };',
        ].join('\n'),
        'src/main/moduleB.ts': [
          'export function usedFn() { return 1; }',
          'export function reExportedFn() { return 2; }',
        ].join('\n'),
        'src/main/orphan-file.ts': 'export const orphaned = true;\n',
      };

      const auditedFiles = Object.keys(files);
      const result = analyzeUnusedModuleGraph({
        files,
        auditedFiles,
        entrypoints: ['src/main/index.ts'],
      });

      assert.deepEqual(result.unusedFiles, ['src/main/orphan-file.ts']);
      assert.deepEqual(result.deadExports, [
        'src/main/moduleA.ts#TrulyDeadClass',
        'src/main/moduleA.ts#trulyDeadConst',
        'src/main/moduleA.ts#trulyDeadFn',
        'src/main/moduleB.ts#reExportedFn',
      ]);

      const { violations, improvements } = compareUnusedAgainstBaseline(result, {
        unusedFiles: [],
        deadExports: ['src/main/moduleA.ts#trulyDeadConst', 'src/main/old.ts#cleanedUp'],
      });

      assert.ok(violations.some((v) => v.includes('[unusedFile]') && v.includes('src/main/orphan-file.ts')));
      assert.ok(violations.some((v) => v.includes('[deadExport]') && v.includes('src/main/moduleA.ts#trulyDeadFn')));
      assert.ok(violations.some((v) => v.includes('[deadExport]') && v.includes('src/main/moduleA.ts#TrulyDeadClass')));
      assert.ok(!violations.some((v) => v.includes('trulyDeadConst')));
      assert.ok(improvements.some((i) => i.includes('src/main/old.ts#cleanedUp')));
    });

    it('treats barrel re-exports from entrypoints and namespace/dynamic imports as live', () => {
      const files = {
        'packages/demo/src/index.ts': "export * from './utils';\n",
        'packages/demo/src/utils.ts': 'export const publicApi = 1;\n',
        'src/main/index.ts': "export const load = () => import('./lazy');\n",
        'src/main/lazy.ts': 'export function lazyHandler() { return true; }\n',
      };

      const result = analyzeUnusedModuleGraph({
        files,
        auditedFiles: Object.keys(files),
        entrypoints: ['packages/demo/src/index.ts', 'src/main/index.ts'],
      });

      assert.deepEqual(result.unusedFiles, []);
      assert.deepEqual(result.deadExports, []);
    });
  });

  describe('check-bundle-budget: desktop bundle ceilings & mobile cold-start font guard', () => {
    const validRendererAssets = {
      'index-abc123.js': 80 * 1024,
      'App-def456.js': 600 * 1024,
      'OverlayRoot-ghi789.js': 35 * 1024,
      'index-css123.css': 30 * 1024,
      'KaTeX_Main-Regular-xyz.woff2': 24 * 1024,
    };

    const validMobileLayout = [
      "import { Stack } from 'expo-router';",
      'const APP_FONTS = {',
      "  'Geist-Regular': require('../assets/fonts/Geist-Regular.ttf'),",
      '};',
      'export default function Layout() { return Stack; }',
    ].join('\n');

    it('passes when all desktop bundles and mobile root layout are within budget', () => {
      const res = evaluateBundleBudgets({
        rendererAssets: validRendererAssets,
        mainBundleBytes: 6 * 1024 * 1024,
        mobileLayoutSource: validMobileLayout,
      });
      assert.equal(res.ok, true);
      assert.deepEqual(res.violations, []);
    });

    it('fails with actionable diagnostics on oversized index-*.js and legacy KaTeX .woff/.ttf files', () => {
      const rendererRes = validateRendererAssets({
        ...validRendererAssets,
        'index-abc123.js': BUNDLE_BUDGETS.rendererIndexJsBytes + 1024,
        'KaTeX_Main-Regular-legacy.woff': 18 * 1024,
        'KaTeX_AMS-Regular-legacy.ttf': 30 * 1024,
      });

      assert.equal(rendererRes.violations.length, 2);
      assert.ok(rendererRes.violations.some((v) => v.includes('[bundleBudget]') && v.includes('index-*.js')));
      assert.ok(
        rendererRes.violations.some(
          (v) => v.includes('[legacyKatexFont]') && v.includes('KaTeX_Main-Regular-legacy.woff'),
        ),
      );
    });

    it('fails with actionable diagnostic on oversized out/main/index.cjs', () => {
      const mainRes = validateMainBundle(BUNDLE_BUDGETS.mainIndexCjsBytes + 4096);
      assert.equal(mainRes.violations.length, 1);
      assert.match(mainRes.violations[0]!, /\[bundleBudget\].*out\/main\/index\.cjs/);
    });

    it('fails when apps/mobile/app/_layout.tsx statically imports or requires KaTeX_ font assets', () => {
      const eagerRequireLayout = [
        'const APP_FONTS = {',
        "  'Geist-Regular': require('../assets/fonts/Geist-Regular.ttf'),",
        "  'KaTeX_Main-Regular': require('../assets/fonts/KaTeX_Main-Regular.ttf'),",
        '};',
      ].join('\n');
      const reqViolations = checkMobileLayoutEagerKatex(eagerRequireLayout);
      assert.equal(reqViolations.length, 1);
      assert.match(reqViolations[0]!, /\[mobileColdStartFont\].*KaTeX_Main-Regular\.ttf/);

      const eagerImportLayout =
        "import katexFont from '../assets/fonts/KaTeX_Math-Italic.ttf';\nexport { katexFont };\n";
      const importViolations = checkMobileLayoutEagerKatex(eagerImportLayout);
      assert.equal(importViolations.length, 1);
      assert.match(importViolations[0]!, /\[mobileColdStartFont\].*KaTeX_Math-Italic\.ttf/);
    });
  });
});
