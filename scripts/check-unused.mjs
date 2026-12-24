#!/usr/bin/env node
/**
 * Zero-dependency TypeScript AST dead-code and unused-file ratchet gate for TideHand.
 *
 * Audits production `.ts`/`.tsx` files in `src/`, `apps/mobile/src/`, and `packages/*\/src/`
 * (excluding tests, `.d.ts`, and `.stories.*`) for two classes of dead code:
 *  1. Unused production files (`unusedFiles`):
 *     Files unreachable in the static/dynamic import & re-export graph starting from
 *     documented desktop, server, mobile, package, worker, and script entrypoints.
 *  2. Truly dead exported value symbols (`deadExports`):
 *     In reachable, non-barrel, non-entrypoint files, exported `function` / `const` / `let` /
 *     `class` declarations that have 0 external references across the repo AND <= 1 identifier
 *     occurrence inside their defining file (never even referenced internally).
 *
 * Usage:
 *   node scripts/check-unused.mjs
 *   node scripts/check-unused.mjs --update-baseline
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const DEFAULT_UNUSED_BASELINE_PATH = join(REPO_ROOT, 'scripts', 'unused-baseline.json');

const AUDITED_ROOTS = ['src', 'apps/mobile/src', 'packages'];
const CONSUMER_ROOTS = ['apps/mobile/app', 'scripts', 'services', 'apps/site/src'];
const TEST_REF_ROOTS = ['tests', 'src', 'apps/mobile/src', 'packages'];
const ROOT_CONFIG_FILES = [
  'apps/mobile/index.js',
  'apps/mobile/index.ts',
  'apps/mobile/index.tsx',
  'apps/mobile/app.config.ts',
  'vite.renderer.config.mts',
  'vitest.renderer.config.mts',
  'electron-builder.config.cjs',
];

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

// Restrict literal-path entrypoint extraction strictly to build/bundler configs so
// audit scripts (e.g. `scripts/check-i18n.mjs` allowlists) never turn listed files
// into fake entrypoints.
const BUILD_CONFIG_FILE_PATTERNS = [
  /^scripts\/build-[^/]+\.mjs$/,
  /^vite\.[^/]+\.mts$/,
  /^electron-builder\.config\.cjs$/,
  /^apps\/mobile\/app\.config\.ts$/,
];

export function isBuildConfigFile(relPath) {
  const normalized = toPosix(relPath);
  return BUILD_CONFIG_FILE_PATTERNS.some((re) => re.test(normalized));
}

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const CONSUMER_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_AUDITED_PATTERN = /\.(test|spec|stories)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const PLATFORM_SUFFIXES = ['', '.native', '.ios', '.android', '.web'];
const RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const STATIC_ENTRYPOINTS = [
  'src/main/index.ts',
  'src/main/preload.ts',
  'src/main/browser/page-preload.ts',
  'src/main/browser/service-worker-preload.ts',
  'src/main/desktop/video-worker-preload.ts',
  'src/main/desktop/video-worker.ts',
  'src/main/server/cli.ts',
  'src/renderer/index.tsx',
  'packages/remote-relay/src/cli.ts',
  'packages/mobile-updates-worker/src/index.ts',
];

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function walkFiles(dir, exts, out = [], options = {}) {
  const { skipTestsDir = false } = options;
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIRS.has(entry)) continue;
    if (skipTestsDir && entry === '__tests__') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, exts, out, options);
    } else if (exts.has(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

function stripJsonComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
    .replace(/,\s*([}\]])/g, '$1');
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(stripJsonComments(readFileSync(filePath, 'utf8')));
  } catch {
    // Ignore malformed optional config files.
    return null;
  }
}

/**
 * Collects workspace package aliases and entrypoints from `package.json` and `tsconfig.json`.
 */
function buildResolutionConfig(repoRoot) {
  const exactAliases = new Map();
  const prefixAliases = [];
  const mobilePrefixAliases = [];
  const discoveredEntrypoints = new Set();

  for (const ep of STATIC_ENTRYPOINTS) {
    if (existsSync(join(repoRoot, ep))) {
      discoveredEntrypoints.add(ep);
    }
  }

  // Parse index.html <script src="..."> entrypoints
  const indexHtmlPath = join(repoRoot, 'index.html');
  if (existsSync(indexHtmlPath)) {
    const html = readFileSync(indexHtmlPath, 'utf8');
    for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
      const raw = match[1].replace(/^\/+/, '');
      if (existsSync(join(repoRoot, raw))) {
        discoveredEntrypoints.add(toPosix(raw));
      }
    }
  }

  // Parse workspace packages/*/package.json and wrangler configs
  const packagesDir = join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const dirName of readdirSync(packagesDir)) {
      const pkgDir = join(packagesDir, dirName);
      if (!statSync(pkgDir).isDirectory()) continue;

      const defaultIndex = toPosix(join('packages', dirName, 'src', 'index.ts'));
      if (existsSync(join(repoRoot, defaultIndex))) {
        discoveredEntrypoints.add(defaultIndex);
      }

      const pkgJson = readJsonSafe(join(pkgDir, 'package.json'));
      if (pkgJson) {
        const pkgName = pkgJson.name;
        const recordTarget = (relTarget, subpath) => {
          if (typeof relTarget !== 'string') return;
          const resolved = toPosix(relative(repoRoot, resolve(pkgDir, relTarget)));
          if (existsSync(join(repoRoot, resolved))) {
            discoveredEntrypoints.add(resolved);
          }
          if (pkgName && subpath !== undefined) {
            const aliasKey = subpath === '.' ? pkgName : `${pkgName}/${subpath.replace(/^\.\//, '')}`;
            exactAliases.set(aliasKey, resolved);
          }
        };

        if (typeof pkgJson.main === 'string') recordTarget(pkgJson.main, '.');
        if (typeof pkgJson.bin === 'string') {
          recordTarget(pkgJson.bin, undefined);
        } else if (pkgJson.bin && typeof pkgJson.bin === 'object') {
          for (const target of Object.values(pkgJson.bin)) recordTarget(target, undefined);
        }
        if (typeof pkgJson.exports === 'string') {
          recordTarget(pkgJson.exports, '.');
        } else if (pkgJson.exports && typeof pkgJson.exports === 'object') {
          for (const [subpath, target] of Object.entries(pkgJson.exports)) {
            if (typeof target === 'string') {
              recordTarget(target, subpath);
            } else if (target && typeof target === 'object') {
              const chosen = target.import ?? target.default ?? target.types;
              if (typeof chosen === 'string') recordTarget(chosen, subpath);
            }
          }
        }
      }

      for (const wranglerFile of ['wrangler.jsonc', 'wrangler.json']) {
        const wrangler = readJsonSafe(join(pkgDir, wranglerFile));
        if (wrangler && typeof wrangler.main === 'string') {
          const resolved = toPosix(relative(repoRoot, resolve(pkgDir, wrangler.main)));
          if (existsSync(join(repoRoot, resolved))) {
            discoveredEntrypoints.add(resolved);
          }
        }
      }
    }
  }

  // Load tsconfig path mappings
  const loadTsPaths = (tsconfigRel, baseDirRel, targetPrefixList) => {
    const cfg = readJsonSafe(join(repoRoot, tsconfigRel));
    const paths = cfg?.compilerOptions?.paths;
    if (!paths || typeof paths !== 'object') return;
    const baseDir = join(repoRoot, baseDirRel);
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets) || targets.length === 0 || typeof targets[0] !== 'string') continue;
      if (pattern.endsWith('/*') && targets[0].endsWith('/*')) {
        const prefix = pattern.slice(0, -1);
        const targetDir = toPosix(relative(repoRoot, resolve(baseDir, targets[0].slice(0, -1))));
        targetPrefixList.push({ prefix, targetDir });
      } else {
        const resolved = toPosix(relative(repoRoot, resolve(baseDir, targets[0])));
        exactAliases.set(pattern, resolved);
      }
    }
  };

  loadTsPaths('tsconfig.json', '.', prefixAliases);
  loadTsPaths('apps/mobile/tsconfig.json', 'apps/mobile', mobilePrefixAliases);

  return {
    exactAliases,
    prefixAliases,
    mobilePrefixAliases,
    discoveredEntrypoints,
  };
}

function resolveCandidatePaths(basePosixPath, knownFiles) {
  const matches = [];
  const seen = new Set();

  const addIfKnown = (p) => {
    const normalized = toPosix(p);
    if (knownFiles.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      matches.push(normalized);
    }
  };

  addIfKnown(basePosixPath);

  // Strip TS-in-ESM `.js` / `.mjs` / `.cjs` / `.jsx` extension if pointing at `.ts`/`.tsx`
  const stripped = basePosixPath.replace(/\.[cm]?[jt]sx?$/, '');

  for (const suffix of PLATFORM_SUFFIXES) {
    for (const ext of RESOLVE_EXTS) {
      addIfKnown(`${stripped}${suffix}${ext}`);
      if (stripped !== basePosixPath) {
        addIfKnown(`${basePosixPath}${suffix}${ext}`);
      }
    }
  }

  for (const suffix of PLATFORM_SUFFIXES) {
    for (const ext of RESOLVE_EXTS) {
      addIfKnown(`${basePosixPath}/index${suffix}${ext}`);
    }
  }

  return matches;
}

function resolveModuleSpecifier(fromRelPath, specifier, knownFiles, resolutionConfig) {
  if (!specifier || specifier.startsWith('node:')) return [];

  // Strip query suffixes (e.g. `?raw`, `?url`, `?worker`)
  const cleanSpec = specifier.split('?')[0].split('#')[0];
  if (!cleanSpec) return [];

  if (cleanSpec.startsWith('.')) {
    const absDir = dirname(resolve('/', fromRelPath));
    const targetPosix = resolve(absDir, cleanSpec).replace(/^\/+/, '');
    return resolveCandidatePaths(targetPosix, knownFiles);
  }

  if (resolutionConfig.exactAliases.has(cleanSpec)) {
    return resolveCandidatePaths(resolutionConfig.exactAliases.get(cleanSpec), knownFiles);
  }

  const prefixes = fromRelPath.startsWith('apps/mobile/')
    ? [...resolutionConfig.mobilePrefixAliases, ...resolutionConfig.prefixAliases]
    : resolutionConfig.prefixAliases;

  for (const { prefix, targetDir } of prefixes) {
    if (cleanSpec.startsWith(prefix)) {
      const rest = cleanSpec.slice(prefix.length);
      return resolveCandidatePaths(`${targetDir}/${rest}`, knownFiles);
    }
  }

  // Fallback for direct subpath imports into `@tidehand/<pkg>/<subpath>`
  if (cleanSpec.startsWith('@tidehand/')) {
    const parts = cleanSpec.split('/');
    if (parts.length >= 3) {
      const pkgDir = parts[1];
      const sub = parts.slice(2).join('/');
      return resolveCandidatePaths(`packages/${pkgDir}/src/${sub}`, knownFiles);
    }
  }

  return [];
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDeclareModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword));
}

function collectBindingNames(nameNode, out) {
  if (ts.isIdentifier(nameNode)) {
    out.push(nameNode.text);
    return;
  }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

function isNonReferenceIdentifier(node, parent) {
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isImportSpecifier(parent) && parent.propertyName === node) return true;
  if (ts.isExportSpecifier(parent)) return true;
  return false;
}

/**
 * Parses a single TS/TSX/JS source file via the TypeScript AST to extract:
 * - Outgoing imports/re-exports/dynamic imports
 * - Local named value exports (`function`, `const`/`let`/`var`, `class`)
 * - Internal identifier occurrence counts
 * - Whether the file is a barrel module
 */
export function parseModuleAst(relPath, content) {
  const normalizedPath = toPosix(relPath);
  const scriptKind =
    normalizedPath.endsWith('.tsx') || normalizedPath.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : normalizedPath.endsWith('.js') || normalizedPath.endsWith('.mjs') || normalizedPath.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(normalizedPath, content, ts.ScriptTarget.Latest, false, scriptKind);

  /** @type {Array<{ specifier: string, named: Set<string>, hasNamespace: boolean, isDynamic: boolean, isReExport: boolean, reExportPairs: Array<{ imported: string, exported: string }>, isStarReExport: boolean }>} */
  const edges = [];
  /** @type {Array<{ exportedName: string, localName: string }>} */
  const valueExports = [];
  const topLevelValueDecls = new Set();
  const localExportSpecifiers = [];
  const identifierCounts = new Map();
  const literalPaths = [];
  let reExportCount = 0;

  function recordIdent(name) {
    identifierCounts.set(name, (identifierCounts.get(name) ?? 0) + 1);
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && !hasDeclareModifier(stmt)) {
      topLevelValueDecls.add(stmt.name.text);
      if (hasExportModifier(stmt) && !stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
        valueExports.push({ exportedName: stmt.name.text, localName: stmt.name.text });
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name && !hasDeclareModifier(stmt)) {
      topLevelValueDecls.add(stmt.name.text);
      if (hasExportModifier(stmt) && !stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
        valueExports.push({ exportedName: stmt.name.text, localName: stmt.name.text });
      }
    } else if (ts.isVariableStatement(stmt) && !hasDeclareModifier(stmt)) {
      const names = [];
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, names);
      }
      for (const name of names) {
        topLevelValueDecls.add(name);
        if (hasExportModifier(stmt)) {
          valueExports.push({ exportedName: name, localName: name });
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && !stmt.isTypeOnly) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.isTypeOnly) continue;
          const localName = (spec.propertyName ?? spec.name).text;
          const exportedName = spec.name.text;
          localExportSpecifiers.push({ exportedName, localName });
        }
      }
    }
  }

  const exportedAlready = new Set(valueExports.map((e) => e.exportedName));
  for (const spec of localExportSpecifiers) {
    if (topLevelValueDecls.has(spec.localName) && !exportedAlready.has(spec.exportedName)) {
      valueExports.push(spec);
      exportedAlready.add(spec.exportedName);
    }
  }

  function visit(node, parent) {
    if (ts.isIdentifier(node)) {
      if (!isNonReferenceIdentifier(node, parent)) {
        recordIdent(node.text);
      }
    } else if (ts.isStringLiteralLike(node)) {
      const text = node.text;
      if (/^(?:src|packages|apps)\/[a-zA-Z0-9_./-]+\.[cm]?[jt]sx?$/.test(text)) {
        literalPaths.push(text);
      }
    }

    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const named = new Set();
      let hasNamespace = false;
      const clause = node.importClause;
      if (clause) {
        if (clause.name) named.add('default');
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hasNamespace = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              named.add((el.propertyName ?? el.name).text);
            }
          }
        }
      }
      edges.push({
        specifier,
        named,
        hasNamespace,
        isDynamic: false,
        isReExport: false,
        reExportPairs: [],
        isStarReExport: false,
      });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      reExportCount++;
      const specifier = node.moduleSpecifier.text;
      const named = new Set();
      const reExportPairs = [];
      let hasNamespace = false;
      let isStarReExport = false;

      if (!node.exportClause) {
        isStarReExport = true;
      } else if (ts.isNamespaceExport(node.exportClause)) {
        hasNamespace = true;
      } else if (ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          const imported = (el.propertyName ?? el.name).text;
          const exported = el.name.text;
          named.add(imported);
          reExportPairs.push({ imported, exported });
        }
      }
      edges.push({
        specifier,
        named,
        hasNamespace,
        isDynamic: false,
        isReExport: true,
        reExportPairs,
        isStarReExport,
      });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      edges.push({
        specifier: node.moduleReference.expression.text,
        named: new Set(),
        hasNamespace: true,
        isDynamic: true,
        isReExport: false,
        reExportPairs: [],
        isStarReExport: false,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      const named = new Set();
      if (node.qualifier && ts.isIdentifier(node.qualifier)) {
        named.add(node.qualifier.text);
      }
      edges.push({
        specifier: node.argument.literal.text,
        named,
        hasNamespace: false,
        isDynamic: false,
        isReExport: false,
        reExportPairs: [],
        isStarReExport: false,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      edges.push({
        specifier: node.arguments[0].text,
        named: new Set(),
        hasNamespace: true,
        isDynamic: true,
        isReExport: false,
        reExportPairs: [],
        isStarReExport: false,
      });
    }

    ts.forEachChild(node, (child) => visit(child, node));
  }

  visit(sourceFile, null);

  const fileName = basename(normalizedPath);
  const isBarrel =
    reExportCount > 0 && (topLevelValueDecls.size === 0 || fileName === 'index.ts' || fileName === 'index.tsx');

  return {
    relPath: normalizedPath,
    edges,
    valueExports,
    identifierCounts,
    literalPaths,
    isBarrel,
  };
}

/**
 * Pure graph analyzer for unused files and truly dead exported value symbols.
 * Accepts an in-memory map of files for fast deterministic unit testing.
 */
export function analyzeUnusedModuleGraph({
  files,
  auditedFiles,
  entrypoints,
  testRefFiles = {},
  resolutionConfig = {
    exactAliases: new Map(),
    prefixAliases: [],
    mobilePrefixAliases: [],
    discoveredEntrypoints: new Set(),
  },
}) {
  const knownFiles = new Set(Object.keys(files).map(toPosix));
  const auditedSet = new Set([...auditedFiles].map(toPosix));
  const entrypointSet = new Set([...entrypoints].map(toPosix));

  /** @type {Map<string, ReturnType<typeof parseModuleAst>>} */
  const parsedMap = new Map();
  for (const [rawPath, content] of Object.entries(files)) {
    const relPath = toPosix(rawPath);
    parsedMap.set(relPath, parseModuleAst(relPath, content));
  }

  // Resolve edges per file and discover string-literal file references from scripts/configs
  /** @type {Map<string, Array<{ targets: string[], named: Set<string>, hasNamespace: boolean, isDynamic: boolean, isReExport: boolean, reExportPairs: Array<{ imported: string, exported: string }>, isStarReExport: boolean }>>} */
  const resolvedEdges = new Map();
  for (const [relPath, parsed] of parsedMap.entries()) {
    const fileEdges = [];
    for (const edge of parsed.edges) {
      const targets = resolveModuleSpecifier(relPath, edge.specifier, knownFiles, resolutionConfig);
      if (targets.length > 0) {
        fileEdges.push({ ...edge, targets });
      }
    }
    resolvedEdges.set(relPath, fileEdges);

    // Only extract string-literal entrypoints from build/bundler config files
    // (never from audit/check scripts like `scripts/check-i18n.mjs` whose allowlists
    // contain production file paths as strings).
    if (!auditedSet.has(relPath) && isBuildConfigFile(relPath)) {
      for (const lit of parsed.literalPaths) {
        if (knownFiles.has(lit)) {
          entrypointSet.add(lit);
        }
      }
    }
  }

  // 1. Reachability BFS from entrypoints + all non-audited consumer files
  const reachable = new Set();
  const queue = [];
  for (const ep of entrypointSet) {
    if (knownFiles.has(ep) && !reachable.has(ep)) {
      reachable.add(ep);
      queue.push(ep);
    }
  }
  for (const relPath of knownFiles) {
    if (!auditedSet.has(relPath) && !reachable.has(relPath)) {
      reachable.add(relPath);
      queue.push(relPath);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    for (const edge of resolvedEdges.get(current) ?? []) {
      for (const target of edge.targets) {
        if (!reachable.has(target)) {
          reachable.add(target);
          queue.push(target);
        }
      }
    }
  }

  const unusedFiles = [];
  for (const relPath of auditedSet) {
    if (!reachable.has(relPath)) {
      unusedFiles.push(relPath);
    }
  }
  unusedFiles.sort();

  // 2. External symbol reference tracking & barrel propagation
  /** @type {Map<string, Set<string>>} */
  const externalRefs = new Map();
  const wildcardUsed = new Set();

  function addRef(target, sym) {
    let set = externalRefs.get(target);
    if (!set) {
      set = new Set();
      externalRefs.set(target, set);
    }
    if (set.has(sym)) return false;
    set.add(sym);
    return true;
  }

  for (const relPath of reachable) {
    for (const edge of resolvedEdges.get(relPath) ?? []) {
      if (edge.isReExport) continue;
      for (const target of edge.targets) {
        if (edge.hasNamespace || edge.isDynamic) {
          wildcardUsed.add(target);
        } else {
          for (const sym of edge.named) {
            addRef(target, sym);
          }
        }
      }
    }
  }

  // Test files count as external symbol references for `deadExports` (e.g. `*ForTest` hooks)
  // WITHOUT making unreferenced production modules reachable for `unusedFiles`.
  for (const [rawTestPath, content] of Object.entries(testRefFiles)) {
    const relTestPath = toPosix(rawTestPath);
    const parsed = parseModuleAst(relTestPath, content);
    for (const edge of parsed.edges) {
      if (edge.isReExport) continue;
      const targets = resolveModuleSpecifier(relTestPath, edge.specifier, knownFiles, resolutionConfig);
      for (const target of targets) {
        if (edge.hasNamespace || edge.isDynamic) {
          wildcardUsed.add(target);
        } else {
          for (const sym of edge.named) {
            addRef(target, sym);
          }
        }
      }
    }
  }

  // Propagate through re-export chains until fixed point
  let changed = true;
  let guard = 0;
  while (changed && guard < 32) {
    changed = false;
    guard++;
    for (const relPath of reachable) {
      const isPublicOrWildcard = entrypointSet.has(relPath) || wildcardUsed.has(relPath);
      const consumerRefs = externalRefs.get(relPath);

      for (const edge of resolvedEdges.get(relPath) ?? []) {
        if (!edge.isReExport) continue;
        for (const target of edge.targets) {
          if (edge.hasNamespace) {
            if (!wildcardUsed.has(target)) {
              wildcardUsed.add(target);
              changed = true;
            }
            continue;
          }
          if (edge.isStarReExport) {
            if (isPublicOrWildcard) {
              if (!wildcardUsed.has(target)) {
                wildcardUsed.add(target);
                changed = true;
              }
            } else if (consumerRefs) {
              for (const sym of consumerRefs) {
                if (addRef(target, sym)) changed = true;
              }
            }
          } else {
            for (const pair of edge.reExportPairs) {
              if (isPublicOrWildcard || consumerRefs?.has(pair.exported)) {
                if (addRef(target, pair.imported)) changed = true;
              }
            }
          }
        }
      }
    }
  }

  // 3. Identify truly dead exported value symbols in reachable non-barrel, non-entrypoint files
  const deadExports = [];
  for (const relPath of [...auditedSet].sort()) {
    if (!reachable.has(relPath)) continue;
    if (entrypointSet.has(relPath)) continue;
    if (wildcardUsed.has(relPath)) continue;

    const parsed = parsedMap.get(relPath);
    if (!parsed || parsed.isBarrel) continue;

    const targetRefs = externalRefs.get(relPath);
    for (const exp of parsed.valueExports) {
      if (targetRefs?.has(exp.exportedName)) continue;
      const internalCount = parsed.identifierCounts.get(exp.localName) ?? 0;
      if (internalCount <= 1) {
        deadExports.push(`${relPath}#${exp.exportedName}`);
      }
    }
  }
  deadExports.sort();

  return {
    auditedFileCount: auditedSet.size,
    reachableFileCount: [...auditedSet].filter((f) => reachable.has(f)).length,
    unusedFiles,
    deadExports,
  };
}

/**
 * Compares current unused files and dead exports against the frozen ratchet baseline.
 */
export function compareUnusedAgainstBaseline(current, baseline) {
  const violations = [];
  const improvements = [];

  const baselineUnusedFiles = new Set(baseline?.unusedFiles ?? []);
  const baselineDeadExports = new Set(baseline?.deadExports ?? []);
  const currentUnusedFiles = new Set(current.unusedFiles ?? []);
  const currentDeadExports = new Set(current.deadExports ?? []);

  for (const file of current.unusedFiles ?? []) {
    if (!baselineUnusedFiles.has(file)) {
      violations.push(
        `[unusedFile] ${file}: production file is unreachable from any entrypoint. Import it or delete the dead module.`,
      );
    }
  }
  for (const file of baselineUnusedFiles) {
    if (!currentUnusedFiles.has(file)) {
      improvements.push(`unusedFile resolved: ${file}`);
    }
  }

  for (const entry of current.deadExports ?? []) {
    if (!baselineDeadExports.has(entry)) {
      violations.push(
        `[deadExport] ${entry}: exported value has 0 external references and is unused internally. Remove the export or dead symbol.`,
      );
    }
  }
  for (const entry of baselineDeadExports) {
    if (!currentDeadExports.has(entry)) {
      improvements.push(`deadExport resolved: ${entry}`);
    }
  }

  return { violations, improvements };
}

export function scanUnusedRepository(repoRoot = REPO_ROOT) {
  const resolutionConfig = buildResolutionConfig(repoRoot);
  const files = {};
  const auditedFiles = new Set();

  // Collect audited production files (excluding `__tests__/` directories and test/story/dts files)
  for (const root of AUDITED_ROOTS) {
    const absRoot = join(repoRoot, root);
    for (const full of walkFiles(absRoot, TS_EXTS, [], { skipTestsDir: true })) {
      const rel = toPosix(relative(repoRoot, full));
      if (IGNORED_AUDITED_PATTERN.test(rel) || rel.includes('/__tests__/')) continue;
      if (root === 'packages' && !/^packages\/[^/]+\/src\//.test(rel)) continue;
      auditedFiles.add(rel);
      files[rel] = readFileSync(full, 'utf8');
    }
  }

  // Collect consumer files (routes, scripts, workers, configs)
  for (const root of CONSUMER_ROOTS) {
    const absRoot = join(repoRoot, root);
    for (const full of walkFiles(absRoot, CONSUMER_EXTS, [], { skipTestsDir: true })) {
      const rel = toPosix(relative(repoRoot, full));
      if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(rel) || rel.includes('/__tests__/')) continue;
      if (!(rel in files)) {
        files[rel] = readFileSync(full, 'utf8');
      }
    }
  }
  for (const rel of ROOT_CONFIG_FILES) {
    const full = join(repoRoot, rel);
    if (existsSync(full) && !(rel in files)) {
      files[rel] = readFileSync(full, 'utf8');
    }
  }

  // Collect test files (including `__tests__/` directories) solely as external
  // symbol-reference consumers (never reachability roots)
  const testRefFiles = {};
  for (const root of TEST_REF_ROOTS) {
    const absRoot = join(repoRoot, root);
    for (const full of walkFiles(absRoot, CONSUMER_EXTS)) {
      const rel = toPosix(relative(repoRoot, full));
      const isTest = root === 'tests' || rel.includes('/__tests__/') || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
      if (!isTest || rel.endsWith('.d.ts')) continue;
      if (!(rel in files) && !(rel in testRefFiles)) {
        testRefFiles[rel] = readFileSync(full, 'utf8');
      }
    }
  }

  const result = analyzeUnusedModuleGraph({
    files,
    auditedFiles,
    entrypoints: resolutionConfig.discoveredEntrypoints,
    testRefFiles,
    resolutionConfig,
  });

  return {
    ...result,
    totalScannedFiles: Object.keys(files).length + Object.keys(testRefFiles).length,
    snapshot: {
      schemaVersion: 1,
      unusedFiles: result.unusedFiles,
      deadExports: result.deadExports,
    },
  };
}

function runCli() {
  const args = new Set(process.argv.slice(2));
  const updateBaseline = args.has('--update-baseline');
  const allowIncrease = args.has('--allow-increase');

  const scan = scanUnusedRepository(REPO_ROOT);

  if (updateBaseline) {
    if (existsSync(DEFAULT_UNUSED_BASELINE_PATH) && !allowIncrease) {
      const existing = JSON.parse(readFileSync(DEFAULT_UNUSED_BASELINE_PATH, 'utf8'));
      const { violations } = compareUnusedAgainstBaseline(scan.snapshot, existing);
      if (violations.length > 0) {
        console.error('ERROR: Refusing to raise unused-code baseline without --allow-increase:');
        for (const v of violations.slice(0, 40)) console.error(`  - ${v}`);
        process.exit(1);
      }
    }
    writeFileSync(DEFAULT_UNUSED_BASELINE_PATH, `${JSON.stringify(scan.snapshot, null, 2)}\n`, 'utf8');
    console.log(
      `Updated unused-code baseline (${scan.auditedFileCount} audited / ${scan.totalScannedFiles} total files): ` +
        `unusedFiles=${scan.unusedFiles.length}, deadExports=${scan.deadExports.length}.`,
    );
    return;
  }

  if (!existsSync(DEFAULT_UNUSED_BASELINE_PATH)) {
    console.error(
      `ERROR: Missing baseline file at ${relative(REPO_ROOT, DEFAULT_UNUSED_BASELINE_PATH)}. ` +
        'Run `pnpm check:unused -- --update-baseline` first.',
    );
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(DEFAULT_UNUSED_BASELINE_PATH, 'utf8'));
  const { violations, improvements } = compareUnusedAgainstBaseline(scan.snapshot, baseline);

  if (violations.length > 0) {
    console.error(`ERROR: Unused-code gate failed with ${violations.length} violation(s):`);
    for (const v of violations.slice(0, 60)) console.error(`  - ${v}`);
    if (violations.length > 60) {
      console.error(`  ... and ${violations.length - 60} more.`);
    }
    process.exit(1);
  }

  console.log(
    `OK unused-code: ${scan.auditedFileCount} audited production files verified ` +
      `(unusedFiles=${scan.unusedFiles.length}, deadExports=${scan.deadExports.length}, regressions=0).`,
  );
  if (improvements.length > 0) {
    console.log(
      `TIP: Dead-code debt decreased in ${improvements.length} entry(s). ` +
        'Run `pnpm check:unused -- --update-baseline` to tighten scripts/unused-baseline.json.',
    );
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
