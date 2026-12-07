#!/usr/bin/env node
/**
 * Mechanical code-health and architectural-boundary AST gate for TideHand.
 *
 * Enforces three anti-regression invariants across production TS/TSX source files
 * (`src/`, `apps/mobile/src/`, `apps/mobile/app/`, `packages/`):
 *  1. Monolith file-size ratchet (`MONOLITH_LINE_THRESHOLD = 1200`, `HARD_LINE_CEILING = 2200`):
 *     - No production file may ever exceed `HARD_LINE_CEILING` lines.
 *     - New files exceeding `MONOLITH_LINE_THRESHOLD` lines fail immediately.
 *     - Existing files in `(1200, 2200]` are frozen at their baseline line count in
 *       `scripts/code-health-baseline.json` and may only shrink.
 *  2. Strict cross-layer import isolation (0 exemptions):
 *     - `src/renderer/**` must not import from `src/main/**`.
 *     - `src/shared/**` must not import from `src/main/**` or `src/renderer/**`.
 *     - `packages/**` must not import from `src/**` or `apps/**`.
 *     - `apps/mobile/**` must not import from `src/main/**` or `src/renderer/**`.
 *  3. Undocumented silent empty `catch {}` ratchet:
 *     - Empty `catch` blocks with zero statements and no explanatory comment (`//` or `/*`)
 *       are frozen per-file in `scripts/code-health-baseline.json` and may only decrease.
 *     - Intentional no-op catches carrying an explanatory comment (e.g. `// Best-effort cleanup`)
 *       are permitted.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const DEFAULT_BASELINE_PATH = join(REPO_ROOT, 'scripts', 'code-health-baseline.json');

export const MONOLITH_LINE_THRESHOLD = 1200;
export const HARD_LINE_CEILING = 2200;

const SCAN_ROOTS = ['src', 'apps/mobile/src', 'apps/mobile/app', 'packages', 'services'];
const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  '.worktree',
  '.expo',
  '.vite',
  '.turbo',
  '.wrangler',
  'dist',
  'build',
  'out',
  'coverage',
  'ios',
  'android',
  '__tests__',
]);

const SOURCE_FILE_PATTERN = /\.(ts|tsx)$/;
const IGNORED_FILE_PATTERN = /\.(test|spec)\.(ts|tsx)$|\.d\.ts$/;

/**
 * Counts physical lines identically to `wc -l` (ignoring a single trailing newline).
 */
export function countSourceLines(content) {
  if (!content) return 0;
  const trimmed = content.endsWith('\n') ? content.slice(0, content.endsWith('\r\n') ? -2 : -1) : content;
  if (!trimmed) return 1;
  return trimmed.split(/\r?\n/).length;
}

/**
 * Checks whether a normalized repo-relative target path violates the source layer's boundary.
 */
export function checkCrossLayerTarget(sourceRelPath, targetRelPath) {
  const src = sourceRelPath.replaceAll('\\', '/');
  const target = targetRelPath.replaceAll('\\', '/');

  if (src.startsWith('src/renderer/') && (target === 'src/main' || target.startsWith('src/main/'))) {
    return 'Desktop renderer (`src/renderer/**`) must not import from main process (`src/main/**`). Move shared contracts to `src/shared/`.';
  }
  if (
    src.startsWith('src/shared/') &&
    (target === 'src/main' ||
      target.startsWith('src/main/') ||
      target === 'src/renderer' ||
      target.startsWith('src/renderer/'))
  ) {
    return 'Shared contracts (`src/shared/**`) must not import from `src/main/**` or `src/renderer/**`.';
  }
  if (
    src.startsWith('packages/') &&
    (target === 'src' || target.startsWith('src/') || target === 'apps' || target.startsWith('apps/'))
  ) {
    return 'Workspace packages (`packages/**`) must stay platform-agnostic and never import from `src/**` or `apps/**`.';
  }
  if (
    src.startsWith('services/') &&
    (target === 'src' || target.startsWith('src/') || target === 'apps' || target.startsWith('apps/'))
  ) {
    return 'Cloud worker services (`services/**`) must stay decoupled from `src/**` and `apps/**`. Share contracts via `packages/*`.';
  }
  if (
    src.startsWith('apps/mobile/') &&
    (target === 'src/main' ||
      target.startsWith('src/main/') ||
      target === 'src/renderer' ||
      target.startsWith('src/renderer/'))
  ) {
    return 'Mobile client (`apps/mobile/**`) must not import from desktop `src/main/**` or `src/renderer/**`. Share code via `packages/*`.';
  }
  if (
    src.startsWith('src/main/models/') &&
    (target === 'src/main/domains' ||
      target.startsWith('src/main/domains/') ||
      target === 'src/main/usage' ||
      target.startsWith('src/main/usage/'))
  ) {
    return 'Model harnesses (`src/main/models/**`) must not import from `src/main/domains/**` or `src/main/usage/**`. Move shared helpers to `src/main/policy/` or `src/shared/`.';
  }
  if (src.startsWith('src/main/remote/') && (target === 'src/main/domains' || target.startsWith('src/main/domains/'))) {
    return 'Remote transport/ACL layer (`src/main/remote/**`) must not import from `src/main/domains/**`. Move shared helpers to `src/main/policy/`, `src/main/platform/`, or `src/shared/`.';
  }
  if (
    src.startsWith('src/main/runtime/') &&
    (target === 'src/main/domains' ||
      target.startsWith('src/main/domains/') ||
      target === 'src/main/models' ||
      target.startsWith('src/main/models/'))
  ) {
    return 'Runtime kernel (`src/main/runtime/**`) must not import from `src/main/domains/**` or `src/main/models/**`. Depend on interfaces in `src/shared/host.ts`.';
  }
  if (
    src.startsWith('src/main/context/') &&
    (target === 'src/main/domains' || target.startsWith('src/main/domains/'))
  ) {
    return 'Context assembly (`src/main/context/**`) must not import from `src/main/domains/**`. Keep context helpers pure.';
  }
  if (
    src.startsWith('src/main/capabilities/') &&
    (target === 'src/main/domains' || target.startsWith('src/main/domains/'))
  ) {
    return 'Capabilities layer (`src/main/capabilities/**`) must not import from `src/main/domains/**`. Move pure helpers to `src/main/policy/` or `src/main/skills/`.';
  }
  if (src.startsWith('src/main/tools/') && (target === 'src/main/domains' || target.startsWith('src/main/domains/'))) {
    return 'Tool framework (`src/main/tools/**`) must not import from `src/main/domains/**`. Place domain-wired runners in `src/main/domains/tools/`.';
  }
  return null;
}

function resolveRelativeTarget(relPath, specifier, repoRoot) {
  if (!specifier.startsWith('.')) return null;
  const absSourceDir = dirname(join(repoRoot, relPath));
  const absTarget = resolve(absSourceDir, specifier);
  return relative(repoRoot, absTarget).replaceAll('\\', '/');
}

const STORE_CRUD_METHODS = new Set(['get', 'list', 'put', 'remove', 'search']);

function isStoreReceiver(node) {
  if (ts.isIdentifier(node) && node.text === 'store') return true;
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'store') return true;
  return false;
}

function isRawStoreTableCall(node) {
  if (!ts.isCallExpression(node) || node.arguments.length < 1) return false;
  // Detect helper pattern: read(store, 'table_name', ...)
  if (
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'read' &&
    node.arguments.length >= 2 &&
    isStoreReceiver(node.arguments[0]) &&
    ts.isStringLiteralLike(node.arguments[1])
  ) {
    return true;
  }
  if (!ts.isStringLiteralLike(node.arguments[0])) return false;
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  if (!STORE_CRUD_METHODS.has(node.expression.name.text)) return false;
  return isStoreReceiver(node.expression.expression);
}

/**
 * Analyzes a single production TS/TSX file via the TypeScript AST parser.
 */
export function analyzeSourceFile(relPath, content, repoRoot = REPO_ROOT) {
  const normalizedPath = relPath.replaceAll('\\', '/');
  const scriptKind = normalizedPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(normalizedPath, content, ts.ScriptTarget.Latest, true, scriptKind);

  const lineCount = countSourceLines(content);
  const crossLayerViolations = [];
  const emptyCatchLines = [];
  const rawStoreTableLines = [];
  const trackRawStoreTables = normalizedPath.startsWith('src/main/');

  function inspectSpecifier(specifierText, node) {
    const targetRel = resolveRelativeTarget(normalizedPath, specifierText, repoRoot);
    if (!targetRel) return;
    const reason = checkCrossLayerTarget(normalizedPath, targetRel);
    if (reason) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      crossLayerViolations.push({
        line: line + 1,
        specifier: specifierText,
        target: targetRel,
        reason,
      });
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      inspectSpecifier(node.moduleSpecifier.text, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      inspectSpecifier(node.moduleSpecifier.text, node);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      inspectSpecifier(node.moduleReference.expression.text, node);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      inspectSpecifier(node.argument.literal.text, node);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      inspectSpecifier(node.arguments[0].text, node);
    } else if (ts.isCatchClause(node) && node.block.statements.every(ts.isEmptyStatement)) {
      const inner = content.slice(node.block.getStart(sourceFile) + 1, node.block.getEnd() - 1);
      const hasComment = inner.includes('//') || inner.includes('/*');
      if (!hasComment) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        emptyCatchLines.push(line + 1);
      }
    } else if (trackRawStoreTables && isRawStoreTableCall(node)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      rawStoreTableLines.push(line + 1);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return {
    relPath: normalizedPath,
    lineCount,
    crossLayerViolations,
    emptyCatchLines,
    rawStoreTableLines,
  };
}

function collectSourceFiles(repoRoot) {
  const results = [];

  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (EXCLUDED_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (SOURCE_FILE_PATTERN.test(entry) && !IGNORED_FILE_PATTERN.test(entry)) {
        results.push(relative(repoRoot, full).replaceAll('\\', '/'));
      }
    }
  }

  for (const root of SCAN_ROOTS) {
    walk(join(repoRoot, root));
  }

  return results.sort();
}

export function scanRepository(repoRoot = REPO_ROOT) {
  const relFiles = collectSourceFiles(repoRoot);
  const oversizedFiles = {};
  const emptyCatches = {};
  const rawStoreTableCalls = {};
  const crossLayerViolations = [];
  const analyses = [];

  for (const relPath of relFiles) {
    const content = readFileSync(join(repoRoot, relPath), 'utf8');
    const analysis = analyzeSourceFile(relPath, content, repoRoot);
    analyses.push(analysis);

    if (analysis.lineCount > MONOLITH_LINE_THRESHOLD) {
      oversizedFiles[relPath] = analysis.lineCount;
    }
    if (analysis.emptyCatchLines.length > 0) {
      emptyCatches[relPath] = analysis.emptyCatchLines.length;
    }
    if (analysis.rawStoreTableLines.length > 0) {
      rawStoreTableCalls[relPath] = analysis.rawStoreTableLines.length;
    }
    for (const v of analysis.crossLayerViolations) {
      crossLayerViolations.push({ relPath, ...v });
    }
  }

  return {
    totalFiles: relFiles.length,
    analyses,
    crossLayerViolations,
    snapshot: {
      schemaVersion: 1,
      monolithThreshold: MONOLITH_LINE_THRESHOLD,
      hardLineCeiling: HARD_LINE_CEILING,
      oversizedFiles,
      emptyCatches,
      rawStoreTableCalls,
    },
  };
}

/**
 * Compares the current scan snapshot against the frozen code-health baseline ratchet.
 */
export function compareAgainstBaseline(currentSnapshot, baseline, crossLayerViolations = []) {
  const violations = [];
  const improvements = [];

  // 1. Cross-layer import isolation (strict zero)
  for (const item of crossLayerViolations) {
    violations.push(
      `[crossLayerImport] ${item.relPath}:${item.line} imports "${item.specifier}" (${item.target}). ${item.reason}`,
    );
  }

  const baselineOversized = baseline?.oversizedFiles ?? {};
  const baselineEmptyCatches = baseline?.emptyCatches ?? {};
  const baselineRawStoreTables = baseline?.rawStoreTableCalls;

  // 2. Monolith file-size ratchet + hard ceiling
  for (const [relPath, lineCount] of Object.entries(currentSnapshot.oversizedFiles)) {
    if (lineCount > HARD_LINE_CEILING) {
      violations.push(
        `[hardLineCeiling] ${relPath}: ${lineCount} lines exceeds hard ceiling ${HARD_LINE_CEILING}. ` +
          'Decompose this module into focused submodules.',
      );
      continue;
    }
    const allowed = baselineOversized[relPath];
    if (allowed === undefined) {
      violations.push(
        `[monolithRatchet] ${relPath}: new file has ${lineCount} lines (> ${MONOLITH_LINE_THRESHOLD}). ` +
          'Keep new production modules <= 1200 lines by splitting cohesive helpers/subcomponents.',
      );
    } else if (lineCount > allowed) {
      violations.push(
        `[monolithRatchet] ${relPath}: ${lineCount} lines > baseline ${allowed}. ` +
          'Extract cohesive helpers or subcomponents instead of growing an existing monolith.',
      );
    }
  }

  // 3. Undocumented silent empty catch ratchet
  for (const [relPath, count] of Object.entries(currentSnapshot.emptyCatches)) {
    const allowed = baselineEmptyCatches[relPath] ?? 0;
    if (count > allowed) {
      violations.push(
        `[emptyCatch] ${relPath}: ${count} undocumented empty catch block(s) > baseline ${allowed}. ` +
          'Handle/log the error, or add a brief inline comment (e.g. `// Best-effort cleanup`) inside the catch block.',
      );
    }
  }

  // 4. Raw string literal store table ratchet (`STORE_TABLES.*` SSoT)
  if (baselineRawStoreTables !== undefined) {
    for (const [relPath, count] of Object.entries(currentSnapshot.rawStoreTableCalls ?? {})) {
      const allowed = baselineRawStoreTables[relPath] ?? 0;
      if (count > allowed) {
        violations.push(
          `[rawStoreTable] ${relPath}: ${count} raw string store table call(s) > baseline ${allowed}. ` +
            'Use typed constants from `STORE_TABLES` in `src/shared/store-tables.ts`.',
        );
      }
    }
    for (const [relPath, prevCount] of Object.entries(baselineRawStoreTables)) {
      const curCount = currentSnapshot.rawStoreTableCalls?.[relPath] ?? 0;
      if (curCount < prevCount) {
        improvements.push(`${relPath} rawStoreTableCalls decreased (${prevCount} -> ${curCount})`);
      }
    }
  }

  // Detect tighten-able baseline entries
  for (const [relPath, prevLines] of Object.entries(baselineOversized)) {
    const curLines = currentSnapshot.oversizedFiles[relPath];
    if (curLines === undefined) {
      improvements.push(`${relPath} dropped <= ${MONOLITH_LINE_THRESHOLD} lines (was ${prevLines})`);
    } else if (curLines < prevLines) {
      improvements.push(`${relPath} shrank (${prevLines} -> ${curLines} lines)`);
    }
  }
  for (const [relPath, prevCount] of Object.entries(baselineEmptyCatches)) {
    const curCount = currentSnapshot.emptyCatches[relPath] ?? 0;
    if (curCount < prevCount) {
      improvements.push(`${relPath} emptyCatches decreased (${prevCount} -> ${curCount})`);
    }
  }

  return { violations, improvements };
}

function summarizeSnapshot(snapshot) {
  const oversizedCount = Object.keys(snapshot.oversizedFiles).length;
  let totalEmptyCatches = 0;
  for (const n of Object.values(snapshot.emptyCatches)) {
    totalEmptyCatches += n;
  }
  let totalRawStoreTableCalls = 0;
  for (const n of Object.values(snapshot.rawStoreTableCalls ?? {})) {
    totalRawStoreTableCalls += n;
  }
  return {
    oversizedCount,
    emptyCatchFiles: Object.keys(snapshot.emptyCatches).length,
    totalEmptyCatches,
    rawStoreTableFiles: Object.keys(snapshot.rawStoreTableCalls ?? {}).length,
    totalRawStoreTableCalls,
  };
}

function runCli() {
  const args = new Set(process.argv.slice(2));
  const updateBaseline = args.has('--update-baseline');
  const allowIncrease = args.has('--allow-increase');

  const { totalFiles, crossLayerViolations, snapshot } = scanRepository(REPO_ROOT);
  const summary = summarizeSnapshot(snapshot);

  if (updateBaseline) {
    if (crossLayerViolations.length > 0) {
      console.error(
        `ERROR: Cannot update baseline while ${crossLayerViolations.length} cross-layer import violation(s) exist:`,
      );
      for (const v of crossLayerViolations) {
        console.error(`  - ${v.relPath}:${v.line}: ${v.specifier} -> ${v.target} (${v.reason})`);
      }
      process.exit(1);
    }
    const hardCeilingBreaches = Object.entries(snapshot.oversizedFiles).filter(
      ([, lines]) => lines > HARD_LINE_CEILING,
    );
    if (hardCeilingBreaches.length > 0) {
      console.error(
        `ERROR: Cannot update baseline while ${hardCeilingBreaches.length} file(s) exceed HARD_LINE_CEILING (${HARD_LINE_CEILING} lines):`,
      );
      for (const [relPath, lines] of hardCeilingBreaches) {
        console.error(`  - ${relPath}: ${lines} lines > ${HARD_LINE_CEILING}`);
      }
      process.exit(1);
    }
    if (existsSync(DEFAULT_BASELINE_PATH) && !allowIncrease) {
      const existing = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
      const { violations } = compareAgainstBaseline(snapshot, existing, crossLayerViolations);
      if (violations.length > 0) {
        console.error('ERROR: Refusing to raise code-health baseline without --allow-increase:');
        for (const v of violations) console.error(`  - ${v}`);
        process.exit(1);
      }
    }
    writeFileSync(DEFAULT_BASELINE_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    console.log(
      `Updated code-health baseline (${totalFiles} production files scanned): ` +
        `oversizedFiles(>${MONOLITH_LINE_THRESHOLD}L)=${summary.oversizedCount}, ` +
        `emptyCatches=${summary.totalEmptyCatches} (${summary.emptyCatchFiles} files), ` +
        `rawStoreTableCalls=${summary.totalRawStoreTableCalls}, crossLayerImports=0.`,
    );
    return;
  }

  if (!existsSync(DEFAULT_BASELINE_PATH)) {
    console.error(`ERROR: Missing baseline file at ${DEFAULT_BASELINE_PATH}. Run with --update-baseline first.`);
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
  const { violations, improvements } = compareAgainstBaseline(snapshot, baseline, crossLayerViolations);

  if (violations.length > 0) {
    console.error(`ERROR: Code health gate failed with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }

  console.log(
    `OK code-health: ${totalFiles} production files verified ` +
      `(oversizedFiles=${summary.oversizedCount}, hardCeiling<=${HARD_LINE_CEILING}L, ` +
      `emptyCatches=${summary.totalEmptyCatches}, rawStoreTableCalls=${summary.totalRawStoreTableCalls}, crossLayerImports=0).`,
  );
  if (improvements.length > 0) {
    console.log(
      `TIP: Code health debt decreased in ${improvements.length} entry(s). ` +
        'Run `pnpm check:code-health -- --update-baseline` to tighten the ratchet.',
    );
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
