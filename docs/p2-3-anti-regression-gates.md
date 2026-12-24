# P2-3: Anti-Regression Quality Gates Upgrade

## Overview

This document specifies the Wave 2 anti-regression quality gate upgrades for TideHand. It establishes zero-dependency, deterministic static and build-output gates that lock in architectural, bundle-size, database-query, CSS-size, dead-code, and i18n hygiene gains achieved across Wave 1 and Wave 2 without introducing new npm dependencies or lockfile churn.

## Reference Architecture Evaluation

Before designing the gates, two industry-standard static guard patterns were evaluated for applicability to TideHand:

1. **Knip (`knip.config.ts`) + Biome `correctness/noNodejsModules` Pattern**
   - **Adopted (`noNodejsModules`)**: TideHand's `biome.json` already enforces `correctness/noNodejsModules: "error"` on platform-agnostic workspace packages (`packages/composer-kit`, `packages/remote-protocol`, `packages/remote-client`, `packages/i18n`, `packages/avatar-kit`, `packages/telemetry`, excluding `packages/remote-protocol/src/crypto/node.ts`).
   - **Deferred (`knip`)**: Adding `knip` as a devDependency would expand the supply chain, churn `pnpm-lock.yaml`, and require ongoing custom plugin/ignore maintenance across TideHand's four runtimes (Electron main/preload/renderer with SolidJS + Vite/Rolldown, Expo Router React Native mobile, standalone Node server, and Cloudflare Workers). Furthermore, Knip does not natively provide per-entry ratchet baselines (`--update-baseline`) for incremental debt burn-down.
   - **Decision**: Implement a zero-dependency TypeScript AST gate (`scripts/check-unused.mjs`) using Node built-ins plus the already-installed `typescript` compiler API, paired with a ratchet baseline (`scripts/unused-baseline.json`).

2. **Two-Tier `STRICT_RULES` vs `RATCHET_RULES` Engineering Guard Pattern**
   - **Adopted (`STRICT_RULES` vs `RATCHET_RULES`)**: Separating strict zero-tolerance architectural invariants (e.g., cross-layer import isolation, hard line ceiling, zero legacy KaTeX `.woff`/`.ttf` assets, mobile `_layout.tsx` eager font ban, bundle size ceilings) from ratcheted legacy debt (monolith TS/TSX files, monolith CSS files, big-table `store.list` calls, raw store table literals, empty catches, orphan i18n keys, unused files/exports) lets CI block regressions immediately while allowing existing debt to burn down monotonically.
   - **Baseline discipline**: Every ratchet gate supports `--update-baseline` to tighten baselines when debt shrinks, and refuses to raise existing baselines unless `--allow-increase` is explicitly passed (or strict invariants are clean).

## Gate Specifications

### 1. Code Health & Architectural Gate (`scripts/check-code-health.mjs`)

Baseline file: `scripts/code-health-baseline.json` (schema preserved and extended).

#### Existing Rules (Preserved)

- **Rule 1 (TS/TSX Monolith Ratchet + Hard Ceiling)**: `MONOLITH_LINE_THRESHOLD = 1200`, `HARD_LINE_CEILING = 2200` across `src/`, `apps/mobile/src/`, `apps/mobile/app/`, `packages/`, `services/` (excluding tests and `.d.ts`).
- **Rule 2 (Strict Cross-Layer Import Isolation)**: Zero exemptions across renderer/main/shared/packages/services/mobile and main-process internal layers.
- **Rule 3 (Undocumented Empty Catch Ratchet)**: Empty `catch {}` blocks without inline comments (`//` or `/*`).
- **Rule 4 (Raw String Store Table Ratchet)**: Raw string literals in `store.{get,list,put,remove,search}` under `src/main/`.

#### New Rules

- **Rule 5 — Big-Table `store.list` AST Ratchet (`bigTableListCalls`)**:
  - **Scope**: `src/main/**/*.ts` (excluding `*.test.ts`, `*.spec.ts`, `*.d.ts`).
  - **High-volume tables**: `messages`, `group_messages`, `runs`, `memories`, `artifacts`, `attachments`.
  - **AST detection**: Matches `CallExpression` nodes where:
    - The callee is either a `PropertyAccessExpression` whose property name is strictly `list` (`store.list(...)`) OR an `ElementAccessExpression` with string literal `'list'` (`store['list'](...)`), so indexed helpers such as `listRecentRuns`, `listBySession`, or `listPage` are ignored.
    - The receiver resolves to `store` or `*.store` (e.g. `store.list(...)`, `this.store.list(...)`, `deps.store.list(...)`, `ctx.store.list(...)`, `params.store.list(...)`), unwrapping parentheses and non-null assertions.
    - The first argument resolves (unwrapping parentheses, `as`, `satisfies`, and non-null assertions) to either a string literal (`'messages'`, `"runs"`, `` `memories` ``) OR a `STORE_TABLES.<name>` / `STORE_TABLES['<name>']` reference whose table name is in the 6 high-volume tables.
  - **Ratchet**: Freezes per-file counts in `code-health-baseline.json` under `bigTableListCalls`. Fails on any new file or count increase; prints a tighten tip when counts decrease.

- **Wave 1 Baseline Reconciliation (`main@2c06f912`) & Wave 2 Tightening Sequence**:
  - When bootstrapping Rules 5–6 on `main@2c06f912`, `scripts/code-health-baseline.json` was reconciled with the exact physical line counts already present on `main` from Wave 1 performance PRs (`#518`, `#519`, `#520`):
    1. `src/main/browser/electron-views.ts`: `1270 → 1294` (+24 lines from `#519` bounded LRU/TTL `dormant` Map and persistent partition cleanup).
    2. `src/main/core/host.ts`: `1225 → 1227` (+2 lines from `#519` WAL checkpointer lifecycle wiring).
    3. `src/main/domains/library.ts`: `1322 → 1333` (+11 lines from `#519` bounded `workspaceDocCache` and LRU `fileHashCache`).
    4. `src/renderer/features/bots/BotComposer.tsx`: `1361 → 1363` (+2 lines from `#518` streaming reveal observer / scoped refresh update).
    - Simultaneously tightened in the same snapshot: `apps/mobile/src/context/RemoteAppContext.tsx` dropped below `1200` lines and was removed from `oversizedFiles` (`#520`), `src/main/runtime/runs.ts` shrank `1504 → 1502`, and `src/renderer/features/bots/BotPage.tsx` shrank `1460 → 1453`.
  - **Merge & final tightening sequence**: Wave 2 PRs merge in order `#523 → #524 → #525`, followed by a final `--update-baseline` pass across `check:code-health`, `check:i18n`, and `check:unused` on `main` once `#523` and `#524` land so all ratchets lock tightly onto post-Wave-2 counts.

- **Rule 6 — CSS Monolith File-Size Ratchet (`oversizedCssFiles`)**:
  - **Scope**: `src/renderer/**/*.css`.
  - **Threshold**: `CSS_MONOLITH_LINE_THRESHOLD = 1200` (`cssMonolithThreshold: 1200` in baseline JSON).
  - **Ratchet**: Freezes existing CSS files exceeding 1,200 physical lines in `code-health-baseline.json` under `oversizedCssFiles`. Fails on any new CSS file > 1,200 lines or any line-count increase in an existing oversized CSS file; prints a tighten tip when files shrink or drop to ≤ 1,200 lines.

- **Watch-Zone Visibility (Non-Blocking)**:
  - CLI summary reports the count of TS/TSX files and CSS files in the `[1000, 1200]` line watch zone (`WATCH_ZONE_MIN_LINES = 1000`) so files approaching the 1,200-line ceiling are surfaced before breaching the gate.

### 2. Static i18n & Orphan Key Gate (`scripts/check-i18n.mjs`)

Baseline file: `packages/i18n/orphan-baseline.json` (sorted array of grandfathered orphan keys).

#### Existing Rules (Preserved)

- Exact `en` ↔ `zh-CN` catalog parity (files, keys, placeholders, plural shapes, non-empty values).
- Glossary enforcement from `packages/i18n/glossary.json`.
- Zero-tolerance inline i18n branching (`tr()`, `isZh`, bilingual fields, raw CJK strings in non-exempt production source).

#### New Rule — Orphan Key Ratchet

- **Catalog extraction**: Collects every leaf key from `packages/i18n/src/catalogs/en/**/*.ts`.
- **Reference extraction**: Scans production code files under `src/`, `apps/mobile/src/`, `apps/mobile/app/`, and `packages/*/src/` (excluding `packages/i18n/src/catalogs/` and test/spec files) using TypeScript AST parsing (no comment/regex false positives):
  1. **Exact string literals**: `'a.b.c'`, `"a.b.c"`, or no-substitution template literal `` `a.b.c` `` matching a catalog key (covers direct `t('...')` calls, object maps, property/enum lookup tables, and arrays). Plain string literals never contribute to `dynamicPrefixes`, preventing business-logic prefix checks such as `action.startsWith('desktop.')` or `'inbox.'` from masking entire namespaces.
  2. **Template-literal prefixes (≥ 2 dotted segments)**: `` `a.b.${expr}` `` extracts the static head prefix only when it contains at least two dotted segments ending with `.` (`/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]*)*\.$/`, e.g., `desktop.library.category.`) and marks all catalog keys starting with that prefix as referenced.
  3. **Dynamic string concatenation (≥ 2 dotted segments)**: `'a.b.' + expr` (or left-nested binary `+` expressions starting with a 2+ segment dotted string literal prefix) marks all catalog keys starting with that prefix as referenced.
  4. **Property/enum lookup patterns**: Dynamic member access over lookup tables or string-valued object literals is covered because all exact string-literal key values inside lookup objects/maps/switches are collected.
- **Ratchet semantics**:
  - Compares unreferenced keys against `packages/i18n/orphan-baseline.json`.
  - Fails CI if any unreferenced key is NOT present in `orphan-baseline.json`.
  - Prints a tightening tip if any key in `orphan-baseline.json` was removed from catalogs or became referenced.
  - `--update-baseline` regenerates `packages/i18n/orphan-baseline.json` cleanly (without recreating the retired inline-i18n `packages/i18n/baseline.json`).
  - Performance target: `< 5s`.

### 3. Dead Code & Unused File Gate (`scripts/check-unused.mjs`)

NPM script: `pnpm check:unused` (wired into `pnpm check` and CI `quality-gates`).
Baseline file: `scripts/unused-baseline.json`.

#### Scope

- Audited production `.ts`/`.tsx` files under `src/`, `apps/mobile/src/`, and `packages/*/src/` (excluding `__tests__/`, `*.test.*`, `*.spec.*`, `*.d.ts`, `*.stories.*`).
- Additional consumer roots scanned for incoming edges (so library files consumed by routes, workers, or scripts are never falsely flagged): `apps/mobile/app/`, `apps/mobile/index.*`, `apps/mobile/app.config.ts`, `scripts/`, `services/*/src/`, `apps/site/src/`, `vite.*.mts`, `electron-builder.config.cjs`. String-literal entrypoint discovery (`literalPaths`) is restricted strictly to build/bundler configs (`scripts/build-*.mjs`, `vite.*.mts`, `electron-builder.config.cjs`, `apps/mobile/app.config.ts`) so audit scripts like `scripts/check-i18n.mjs` never promote allowlisted paths into fake entrypoints.
- Test files under `tests/` and any `*.test.*`, `*.spec.*`, or `__tests__/**` files under `src/`, `apps/mobile/src/`, and `packages/` are scanned as external symbol-reference consumers for `deadExports` without turning unreachable production files into live entrypoints.

#### Checks

1. **Unused Production Files (`unusedFiles`)**:
   - Builds the module dependency graph from `import`, `export ... from`, `import = require(...)`, dynamic `import(...)`, `require(...)`, and `import('...')` type imports, resolving relative specifiers, `tsconfig.json` / `apps/mobile/tsconfig.json` path aliases (`@/*`, `@tidehand/*`), and workspace `package.json` `exports`/`main`/`bin` entries.
   - Traversal roots (documented entrypoints):
     - Desktop main/preload/workers: `src/main/index.ts`, `src/main/preload.ts`, `src/main/browser/page-preload.ts`, `src/main/browser/service-worker-preload.ts`, `src/main/desktop/video-worker-preload.ts`, `src/main/desktop/video-worker.ts`, `src/main/server/cli.ts`.
     - Desktop renderer: `src/renderer/index.tsx` (and any `<script src>` in `index.html`).
     - Mobile: `apps/mobile/app/**/*.{ts,tsx}`, `apps/mobile/index.*`, `apps/mobile/app.config.ts`.
     - Workspace packages: all `packages/*/src/index.ts`, all `package.json` `exports`/`main`/`bin` targets, `packages/remote-relay/src/cli.ts`, `packages/mobile-updates-worker/src/index.ts`.
     - Build/tooling scripts & edge services referencing audited files: `scripts/**`, `services/*/src/**`, `vite.*.mts`, `electron-builder.config.cjs`.
   - Any audited production file unreachable from these roots is flagged under `unusedFiles`.

2. **Truly Dead Exported Value Symbols (`deadExports`)**:
   - Inspects non-barrel, non-entrypoint audited files.
   - Detects named exported `function`, `const`/`let`, and `class` declarations (`export function foo`, `export const bar = ...`, `export class Baz`) that have:
     - **0 external references** across all scanned production/consumer files (including transitive barrel re-exports, namespace imports `import * as ns`, and dynamic `import()`), AND
     - **≤ 1 identifier occurrence** inside the defining file (i.e. only the declaration identifier itself; not even referenced internally).
   - **False-positive protections**:
     - Barrel files (files that only re-export or whose primary export surface is `export ... from`) and entrypoint files are excluded from `deadExports`.
     - Namespace imports (`import * as X from './mod'`), dynamic `import('./mod')`, and `require('./mod')` mark all exports of `./mod` as used.
     - `export * from './mod'` propagates usage when the re-exporting barrel is an entrypoint, wildcard-imported, or when a consumer imports a matching symbol name from the barrel.
     - Type-only exports (`export type`, `export interface`) are excluded to avoid flagging public contract types consumed via inference or external tooling.

#### Ratchet & Performance

- Compares `unusedFiles` and `deadExports` (`relPath#symbolName`) against `scripts/unused-baseline.json`.
- Fails on any new unused file or new dead export; prints a tighten tip when debt shrinks; supports `--update-baseline` and `--allow-increase`.
- Performance target: `< 8s`.

### 4. Desktop & Mobile Bundle Budget Gate (`scripts/check-bundle-budget.mjs`)

NPM script: `pnpm check:bundle-budget` (wired into `pnpm check:all` after `pnpm build:desktop`, and into `.github/workflows/ci.yml` `test-desktop` job after `pnpm build:desktop`).

#### Enforced Budgets (Strict, Non-Ratcheted)

| Target                                                                         | Budget                  | Purpose                                                                      |
| ------------------------------------------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------- |
| Entry JS from `out/renderer/index.html` (`out/renderer/assets/index-*.js`)     | ≤ 150 KiB (153,600 B)   | Protects desktop renderer entry shell cold-start parse cost                  |
| `out/renderer/assets/App-*.js`                                                 | ≤ 950 KiB (972,800 B)   | Prevents lazy-loaded routes/features from leaking back into main App chunk   |
| `out/renderer/assets/OverlayRoot-*.js`                                         | ≤ 100 KiB (102,400 B)   | Keeps overlay/modal shell lightweight                                        |
| Entry CSS from `out/renderer/index.html` (`out/renderer/assets/index-*.css`)   | ≤ 100 KiB (102,400 B)   | Prevents entry stylesheet bloat on first paint                               |
| `out/renderer/assets/App-*.css`                                                | ≤ 300 KiB (307,200 B)   | Guards main App stylesheet size against unbounded growth                     |
| Legacy KaTeX `.woff` / `.ttf` in `out/renderer/assets/`                        | === 0                   | Enforces `.woff2`-only KaTeX font stripping (`stripLegacyKatexFontsPlugin`)  |
| `out/main/index.cjs`                                                           | ≤ 7.5 MiB (7,864,320 B) | Guards main-process bundle size against accidental heavy dependency bundling |
| `apps/mobile/app/_layout.tsx` `KaTeX_` imports, re-exports, `require`/`import` | === 0                   | Protects mobile cold-start time by ensuring KaTeX fonts remain lazy-loaded   |

Entry JS and entry CSS filenames are resolved directly from `out/renderer/index.html` `<script src>` and `<link rel="stylesheet" href>` tags (falling back to `index-*.js` / `index-*.css` globs only if `index.html` is absent), preventing future lazy route chunks named `index-*.js` from being mis-accumulated into entry budgets.

## Testability & Failure Handling

- All four scripts guard CLI execution behind `import.meta.url === pathToFileURL(resolve(process.argv[1])).href` and export pure analysis/comparison helpers so unit tests in `tests/guards/anti-regression-gates.test.ts` exercise both passing and failing synthetic inputs without mutating `out/` or repository baselines.
- Every gate exits non-zero with concise, actionable diagnostics identifying the exact file/symbol/budget breached and the remediation step.

## Acceptance Criteria

1. `pnpm check:code-health` enforces Rules 1–6 (including `bigTableListCalls` and `oversizedCssFiles`) and reports watch-zone counts (`1000–1200` lines). Baseline updated cleanly on `main@2c06f912` (removing `RemoteAppContext.tsx` from `oversizedFiles`).
2. `pnpm check:i18n` runs in `< 5s`, passes with `packages/i18n/orphan-baseline.json`, and fails on newly introduced orphan keys while protecting dynamic template/concat prefixes.
3. `pnpm check:unused` runs in `< 8s`, passes with `scripts/unused-baseline.json`, is wired into `pnpm check`, and catches new unreferenced production files and truly dead exported values.
4. `pnpm build:desktop && pnpm check:bundle-budget` passes with real asset measurements printed against budgets, is wired into `pnpm check:all` and CI `test-desktop`, and fails on oversized bundles, legacy `.woff`/`.ttf` KaTeX assets, or eager `KaTeX_` font imports in `apps/mobile/app/_layout.tsx`.
5. `tests/guards/anti-regression-gates.test.ts` and `tests/guards/code-health.test.ts` pass completely.
6. Zero new npm dependencies; `pnpm-lock.yaml`, `src/`, `apps/`, `packages/*/src/`, `scripts/build-desktop.mjs`, `vite.renderer.config.mts`, and `biome.json` remain untouched.
