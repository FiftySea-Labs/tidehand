#!/usr/bin/env node
/**
 * Test hygiene AST gate and ratchet for TideHand.
 *
 * Enforces three regression-prevention invariants across all test files:
 *  1. `sourceReads`: Prevents new static source-file regex/string tests outside `tests/guards/`.
 *  2. `realWaits`: Prevents new unannotated real-time waits (>= 100ms) that cause flaky/slow tests.
 *     Intentional real-time waits must carry a `// real-wait: <reason>` comment on the same or
 *     immediately preceding line.
 *  3. `batchNamedFiles`: Prevents new iteration-batch test filenames (`*-p0.test.ts`,
 *     `*-batch2.test.ts`, `*-wave3.test.ts`, etc.); new tests must be named by domain or journey.
 *
 * Existing debt is frozen in `scripts/test-hygiene-baseline.json` and may only decrease.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const DEFAULT_BASELINE_PATH = join(REPO_ROOT, 'scripts', 'test-hygiene-baseline.json');

const SCAN_ROOTS = ['tests', 'src', 'packages', 'apps/mobile/src', 'services'];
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
]);

const TEST_FILE_PATTERN = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;
const BATCH_NAME_PATTERN =
  /(?:^|[-_])(p[012][ab]?|phase\d+|batch\d+|batch-[a-z]|wave\d+|m1[789]|cr-t\d+|dogfood|followup|closure|remediation|alignment)(?:[-_.]|$)/i;
const SOURCE_PATH_LITERAL_PATTERN =
  /(?:^|[\\/])(?:src|apps|packages|services|scripts|design|\.github)(?:[\\/]|$)|\.(?:tsx|css)$|^(?:package\.json|biome\.json|LICENSE|NOTICE|AGENTS\.md|electron-builder\.config\.cjs)$/;
const REPO_ROOT_IDENTIFIER_PATTERN = /^(?:repoRoot|mobileRoot|ROOT|REPO_ROOT|PROJECT_ROOT|DESKTOP_ROOT)$/;
const TEMP_DIR_IDENTIFIER_PATTERN = /(?:tmp|temp|mkdtemp|dir|wsDir|artifact|profile|fixture|export|workspace|sandbox)/i;
const REAL_WAIT_COMMENT_PATTERN = /\/\/\s*real-wait:\s*\S+/;
const REAL_WAIT_THRESHOLD_MS = 100;

/**
 * Returns true if the test file lives under `tests/guards/`, where static source checks
 * are explicitly permitted for architectural and contract invariants.
 */
export function isGuardExemptPath(relPath) {
  const normalized = relPath.replaceAll('\\', '/');
  return normalized.startsWith('tests/guards/');
}

/**
 * Returns true if a test file's basename follows a temporary iteration-batch naming pattern.
 */
export function isBatchNamedTestFile(relPath) {
  return BATCH_NAME_PATTERN.test(basename(relPath));
}

function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isReadFileCall(node) {
  const name = getCalleeName(node.expression);
  return name === 'readFileSync' || name === 'readFile';
}

function subtreeReferencesRepoSource(argNode) {
  let hasSourceLiteral = false;
  let hasRepoRootId = false;
  let hasTempMarker = false;

  function visit(n) {
    if (ts.isStringLiteralLike(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      if (SOURCE_PATH_LITERAL_PATTERN.test(n.text)) {
        hasSourceLiteral = true;
      }
    } else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      if (SOURCE_PATH_LITERAL_PATTERN.test(n.text)) {
        hasSourceLiteral = true;
      }
    } else if (ts.isIdentifier(n)) {
      if (REPO_ROOT_IDENTIFIER_PATTERN.test(n.text)) {
        hasRepoRootId = true;
      }
      if (TEMP_DIR_IDENTIFIER_PATTERN.test(n.text)) {
        hasTempMarker = true;
      }
    }
    ts.forEachChild(n, visit);
  }

  visit(argNode);
  if (hasSourceLiteral) return true;
  if (hasRepoRootId && !hasTempMarker) return true;
  return false;
}

function getNumericLiteralValue(expr) {
  if (!expr) return null;
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (ts.isParenthesizedExpression(expr)) return getNumericLiteralValue(expr.expression);
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) return getNumericLiteralValue(expr.expression);
  return null;
}

function isDeadlineOrAbortCallback(fnNode) {
  if (!fnNode || (!ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode))) return false;
  let callsAbortOrReject = false;
  let callsResolve = false;
  function visit(n) {
    if (ts.isCallExpression(n)) {
      const name = getCalleeName(n.expression);
      if (name === 'abort' || name === 'reject') callsAbortOrReject = true;
      if (name === 'resolve') callsResolve = true;
    } else if (ts.isThrowStatement(n)) {
      callsAbortOrReject = true;
    }
    ts.forEachChild(n, visit);
  }
  visit(fnNode.body);
  return callsAbortOrReject && !callsResolve;
}

function hasRealWaitAnnotation(sourceText, sourceFile, node) {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const lines = sourceText.split(/\r?\n/);
  const currentLine = lines[line] ?? '';
  const prevLine = line > 0 ? (lines[line - 1] ?? '') : '';
  return REAL_WAIT_COMMENT_PATTERN.test(currentLine) || REAL_WAIT_COMMENT_PATTERN.test(prevLine);
}

/**
 * Analyzes a single test file's source text using the TypeScript AST parser.
 */
export function analyzeTestFileContent(relPath, content) {
  const normalizedPath = relPath.replaceAll('\\', '/');
  const scriptKind =
    normalizedPath.endsWith('.tsx') || normalizedPath.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(normalizedPath, content, ts.ScriptTarget.Latest, true, scriptKind);

  const exemptSourceReads = isGuardExemptPath(normalizedPath);
  const sourceReadLines = [];
  const realWaitLines = [];

  function visit(node) {
    if (ts.isCallExpression(node)) {
      // 1. Static source-file reads outside `tests/guards/`
      if (!exemptSourceReads && isReadFileCall(node) && node.arguments.length >= 1) {
        const firstArg = node.arguments[0];
        if (firstArg && subtreeReferencesRepoSource(firstArg)) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          sourceReadLines.push(line + 1);
        }
      }

      // 2. Unannotated real waits >= 100ms
      const callee = getCalleeName(node.expression);
      if (callee === 'setTimeout' || callee === 'sleep' || callee === 'delay') {
        let delayMs = null;
        let skipDeadline = false;
        if (callee === 'setTimeout') {
          if (node.arguments.length >= 2) {
            delayMs = getNumericLiteralValue(node.arguments[1]);
            skipDeadline = isDeadlineOrAbortCallback(node.arguments[0]);
          } else if (node.arguments.length === 1) {
            // `node:timers/promises` `setTimeout(ms)`
            delayMs = getNumericLiteralValue(node.arguments[0]);
          }
        } else if (node.arguments.length >= 1) {
          delayMs = getNumericLiteralValue(node.arguments[0]);
        }

        if (
          delayMs !== null &&
          delayMs >= REAL_WAIT_THRESHOLD_MS &&
          !skipDeadline &&
          !hasRealWaitAnnotation(content, sourceFile, node)
        ) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          realWaitLines.push(line + 1);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return {
    relPath: normalizedPath,
    sourceReads: sourceReadLines.length,
    sourceReadLines,
    realWaits: realWaitLines.length,
    realWaitLines,
    batchNamed: isBatchNamedTestFile(normalizedPath),
  };
}

function collectTestFiles(repoRoot) {
  const results = [];

  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (EXCLUDED_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (TEST_FILE_PATTERN.test(entry)) {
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
  const relFiles = collectTestFiles(repoRoot);
  const files = {};
  const batchNamedFiles = [];
  const analyses = [];

  for (const relPath of relFiles) {
    const content = readFileSync(join(repoRoot, relPath), 'utf8');
    const analysis = analyzeTestFileContent(relPath, content);
    analyses.push(analysis);
    if (analysis.sourceReads > 0 || analysis.realWaits > 0) {
      files[relPath] = {
        sourceReads: analysis.sourceReads,
        realWaits: analysis.realWaits,
      };
    }
    if (analysis.batchNamed) {
      batchNamedFiles.push(relPath);
    }
  }

  return {
    totalFiles: relFiles.length,
    analyses,
    snapshot: {
      schemaVersion: 1,
      files,
      batchNamedFiles: batchNamedFiles.sort(),
    },
  };
}

/**
 * Compares the current scan snapshot against the frozen baseline ratchet.
 */
export function compareAgainstBaseline(currentSnapshot, baseline) {
  const violations = [];
  const improvements = [];

  const baselineFiles = baseline?.files ?? {};
  const baselineBatchSet = new Set(baseline?.batchNamedFiles ?? []);
  const currentBatchSet = new Set(currentSnapshot.batchNamedFiles);

  // Check per-file counts against baseline
  for (const [relPath, counts] of Object.entries(currentSnapshot.files)) {
    const base = baselineFiles[relPath] ?? { sourceReads: 0, realWaits: 0 };
    if (counts.sourceReads > base.sourceReads) {
      violations.push(
        `[sourceReads] ${relPath}: ${counts.sourceReads} > baseline ${base.sourceReads}. ` +
          'Prefer behavioral or DOM/component tests, or place intentional static contract invariants under tests/guards/.',
      );
    }
    if (counts.realWaits > base.realWaits) {
      violations.push(
        `[realWaits] ${relPath}: ${counts.realWaits} > baseline ${base.realWaits}. ` +
          'Avoid >=100ms real waits, or annotate intentional waits with `// real-wait: <reason>`.',
      );
    }
  }

  // Check for newly introduced batch-named test files
  for (const relPath of currentSnapshot.batchNamedFiles) {
    if (!baselineBatchSet.has(relPath)) {
      violations.push(
        `[batchNamedFiles] ${relPath}: new iteration-batch test filename is forbidden. ` +
          'Name tests by domain or user journey (e.g. `src/main/tools/approval-pipeline.test.ts` or `tests/journeys/gp02-tool-approval.test.ts`).',
      );
    }
  }

  // Detect tighten-able baseline entries (non-blocking improvements)
  for (const [relPath, base] of Object.entries(baselineFiles)) {
    const cur = currentSnapshot.files[relPath] ?? { sourceReads: 0, realWaits: 0 };
    if (cur.sourceReads < base.sourceReads || cur.realWaits < base.realWaits) {
      improvements.push(
        `${relPath} (sourceReads: ${base.sourceReads}->${cur.sourceReads}, realWaits: ${base.realWaits}->${cur.realWaits})`,
      );
    }
  }
  for (const relPath of baselineBatchSet) {
    if (!currentBatchSet.has(relPath)) {
      improvements.push(`removed batch-named test ${relPath}`);
    }
  }

  return { violations, improvements };
}

function summarizeSnapshot(snapshot) {
  let totalSourceReads = 0;
  let totalRealWaits = 0;
  for (const counts of Object.values(snapshot.files)) {
    totalSourceReads += counts.sourceReads;
    totalRealWaits += counts.realWaits;
  }
  return {
    filesWithDebt: Object.keys(snapshot.files).length,
    totalSourceReads,
    totalRealWaits,
    batchNamedFiles: snapshot.batchNamedFiles.length,
  };
}

function runCli() {
  const args = new Set(process.argv.slice(2));
  const updateBaseline = args.has('--update-baseline');
  const allowIncrease = args.has('--allow-increase');

  const { totalFiles, snapshot } = scanRepository(REPO_ROOT);
  const summary = summarizeSnapshot(snapshot);

  if (updateBaseline) {
    if (existsSync(DEFAULT_BASELINE_PATH) && !allowIncrease) {
      const existing = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
      const { violations } = compareAgainstBaseline(snapshot, existing);
      if (violations.length > 0) {
        console.error('ERROR: Refusing to raise test-hygiene baseline without --allow-increase:');
        for (const v of violations) console.error(`  - ${v}`);
        process.exit(1);
      }
    }
    writeFileSync(DEFAULT_BASELINE_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    console.log(
      `Updated test-hygiene baseline (${totalFiles} test files scanned): ` +
        `sourceReads=${summary.totalSourceReads} (${summary.filesWithDebt} files), ` +
        `realWaits=${summary.totalRealWaits}, batchNamedFiles=${summary.batchNamedFiles}.`,
    );
    return;
  }

  if (!existsSync(DEFAULT_BASELINE_PATH)) {
    console.error(`ERROR: Missing baseline file at ${DEFAULT_BASELINE_PATH}. Run with --update-baseline first.`);
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
  const { violations, improvements } = compareAgainstBaseline(snapshot, baseline);

  if (violations.length > 0) {
    console.error(`ERROR: Test hygiene gate failed with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }

  console.log(
    `OK test-hygiene: ${totalFiles} test files verified ` +
      `(baseline ratchet: sourceReads=${summary.totalSourceReads}, realWaits=${summary.totalRealWaits}, batchNamedFiles=${summary.batchNamedFiles}).`,
  );
  if (improvements.length > 0) {
    console.log(
      `TIP: Test hygiene debt decreased in ${improvements.length} entry(s). ` +
        'Run `pnpm check:test-hygiene -- --update-baseline` to tighten the ratchet.',
    );
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
