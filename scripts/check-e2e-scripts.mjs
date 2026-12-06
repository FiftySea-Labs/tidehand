#!/usr/bin/env node
/**
 * AST-backed anti-rot static guard for Desktop E2E, UI Audit, and historical smoke scripts.
 *
 * Ensures standalone `.mjs` scripts under `tests/` never silently rot even when not
 * executed on every Linux PR runner:
 *  1. Recursively discovers every `.mjs` script under `tests/` and syntax-checks it via `node --check`.
 *  2. Parses the module AST via TypeScript (`ts.createSourceFile`) to verify only real
 *     `ImportDeclaration`, `ExportDeclaration`, and dynamic `import()` relative specifiers
 *     resolve to real files on disk (never fooled by imports inside template literals).
 *  3. Verifies any script calling `resolvePackagedAppExecutable` or `resolveElectronLaunchSpec`
 *     actually binds that identifier via a top-level AST import.
 *  4. Blocks retired Electron Forge binary paths (`out/TideHand-<platform>-*`) in favor of
 *     `tests/e2e/resolve-app.mjs` (`dist/` / `out/main/index.cjs`).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const RETIRED_FORGE_PATH_RE = /out\/TideHand-(?:darwin|win32|linux)-/;
const RESOLVER_HELPERS = new Set(['resolvePackagedAppExecutable', 'resolveElectronLaunchSpec']);

function collectMjsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectMjsFiles(full, out);
    } else if (stat.isFile() && entry.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

function isFile(filePath) {
  return existsSync(filePath) && statSync(filePath).isFile();
}

const scripts = collectMjsFiles(join(repoRoot, 'tests')).sort();

if (scripts.length === 0) {
  console.error('ERROR: No E2E/smoke .mjs scripts found under tests/.');
  process.exit(1);
}

const errors = [];

for (const scriptPath of scripts) {
  const rel = relative(repoRoot, scriptPath).replaceAll('\\', '/');
  const syntax = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
  if (syntax.status !== 0) {
    errors.push(`[syntax] ${rel}: ${(syntax.stderr || syntax.stdout || 'parse error').trim()}`);
  }

  const content = readFileSync(scriptPath, 'utf8');
  const retiredMatch = content.match(RETIRED_FORGE_PATH_RE);
  if (retiredMatch) {
    errors.push(
      `[retired-path] ${rel}: references retired path "${retiredMatch[0]}". Use resolvePackagedAppExecutable() from tests/e2e/resolve-app.mjs instead.`,
    );
  }

  const sourceFile = ts.createSourceFile(scriptPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const relativeSpecifiers = [];
  const topLevelBindings = new Set();
  const calledHelpers = new Set();

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        relativeSpecifiers.push(spec);
      }
      const clause = stmt.importClause;
      if (clause?.name) topLevelBindings.add(clause.name.text);
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          topLevelBindings.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            topLevelBindings.add(el.name.text);
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        relativeSpecifiers.push(spec);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      topLevelBindings.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) topLevelBindings.add(decl.name.text);
      }
    }
  }

  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const spec = node.arguments[0].text;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        relativeSpecifiers.push(spec);
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && RESOLVER_HELPERS.has(node.expression.text)) {
      calledHelpers.add(node.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  for (const helper of calledHelpers) {
    if (!topLevelBindings.has(helper)) {
      errors.push(`[missing-import] ${rel}: calls ${helper}() without a top-level import or declaration.`);
    }
  }

  for (const specifier of relativeSpecifiers) {
    const base = resolve(dirname(scriptPath), specifier);
    const candidates = [
      base,
      `${base}.mjs`,
      `${base}.js`,
      `${base}.ts`,
      join(base, 'index.mjs'),
      join(base, 'index.js'),
    ];
    if (!candidates.some((c) => isFile(c))) {
      errors.push(`[broken-import] ${rel}: relative import "${specifier}" does not resolve to an existing file.`);
    }
  }
}

if (errors.length > 0) {
  console.error(`ERROR: E2E anti-rot check failed with ${errors.length} issue(s):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `OK check:e2e: ${scripts.length} E2E/smoke scripts verified via AST (syntax, relative imports, bindings, current dist/ path).`,
);
