# P0-2: Desktop Cold-Start Unblocking, Renderer Code Splitting, Overlay Split, i18n/KaTeX Slimming & `models.directory` Bug Fix

## 1. Problem Statement & Baseline Measurements

Audit of the Desktop Electron build (`pnpm build:desktop`) and startup path revealed six compounding performance and correctness issues:

| Metric / Area                                             | Baseline Measurement                                                                            | Root Cause                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer entry JS (`out/renderer/assets/index-*.js`)      | **5.80 MiB** (6,077,852 bytes)                                                                  | Zero Solid `lazy()` route/subsystem splits; all routes (Projects/CodeMirror, Settings, Flows, Library, Runs, Schedules, Inbox, GroupChat), heavy modals, xterm terminal, preview-only modules, and both desktop i18n locales are eagerly imported into one monolithic chunk. |
| Renderer entry CSS (`out/renderer/assets/index-*.css`)    | **699 KiB** (715,934 bytes)                                                                     | All route, settings, terminal (`xterm.css`), editor, and overlay stylesheets are eagerly imported into the root entry bundle.                                                                                                                                                |
| Overlay windows (`#overlay/island`, `#overlay/mini-dock`) | Loads full **5.80 MiB** entry JS + **699 KiB** CSS                                              | `src/renderer/index.tsx` statically imports both `App` and `OverlayRoot`.                                                                                                                                                                                                    |
| KaTeX JS duplication                                      | **2 copies**: bundled inside `index-*.js` + separate `katex-*.js` (**253 KiB** / 258,703 bytes) | Root depends on `katex@0.19.1` while `mermaid` resolves nested `katex@0.18.10`, causing Rolldown to emit two copies.                                                                                                                                                         |
| KaTeX font assets (`out/renderer/assets/KaTeX_*`)         | **59 files / 1,048 KiB** (1,072,948 bytes)                                                      | `katex/dist/katex.min.css` references `.woff2`, `.woff`, and `.ttf` for every face; 40 `.woff`/`.ttf` files (**816,780 bytes**) are dead in Electron Chromium 134 (`.woff2` is 100% supported; 19 `.woff2` files = 256,168 bytes).                                           |
| Desktop i18n catalogs                                     | Both `en` (~364 KiB src) and `zh-CN` (~376 KiB src) bundled eagerly                             | `src/renderer/i18n/preferences.tsx` imports `translateForDesktop` statically, and `zh-CN/desktop/*.ts` uses value imports of `enDesktop*` inside `defineTranslation(...)`.                                                                                                   |
| Main process bundle (`out/main/index.cjs`)                | **10.10 MiB** (10,589,236 bytes)                                                                | `buildMainAndPreload` in `scripts/build-desktop.mjs` hardcodes `minify: false` even in production mode.                                                                                                                                                                      |
| Main process cold-start path (`src/main/index.ts`)        | Blocking pre-window work                                                                        | `domains.startWatchers()`, `remoteClients.start()`, OS tray creation + `syncTrayState()`, and background startup tasks run synchronously before `createWindow()` returns and flushes window paint.                                                                           |
| Confirmed runtime bug                                     | `EmbeddedBotChatPane.tsx:148` invokes `'models.directory'`                                      | Host RPC action is `'models.list'`; `'models.directory'` does not exist, so embedded panes without `props.models` fail to load model metadata.                                                                                                                               |
| Dead Vite config                                          | `optimizeDeps: { exclude: ['solid-recharts'] }`                                                 | `solid-recharts` is not a dependency in `package.json`; dead config exists in `vite.renderer.config.mts`, `scripts/build-desktop.mjs`, and `scripts/dev-desktop.mjs`.                                                                                                        |

---

## 2. Design & Implementation Plan

### 2.1 Fix `EmbeddedBotChatPane` `'models.directory'` Bug

- In `src/renderer/features/bots/EmbeddedBotChatPane.tsx:148`, change `'models.directory'` to `'models.list'`.
- Add a focused Vitest regression test (`tests/renderer/embedded-bot-chat-pane-models.test.tsx`) verifying that `EmbeddedBotChatPane` invokes `'models.list'` (and never `'models.directory'`) when `props.models` is `undefined`, and skips the query when `props.models` is passed explicitly.

### 2.2 Split `OverlayRoot` vs `App` Entry (`src/renderer/index.tsx`)

- Replace static imports of `App` and `OverlayRoot` with SolidJS 2.0 `lazy()`:
  - `const App = lazy(() => import('./app/App'), { export: 'App' });`
  - `const OverlayRoot = lazy(() => import('./features/overlay/OverlayRoot'), { export: 'OverlayRoot' });`
- Wrap the root branch in SolidJS 2.0's `<Loading>` suspense boundary (`Loading as SolidLoading` from `'solid-js'`).
- Kick off preloading of the active root chunk (`overlayRoute ? OverlayRoot.preload().catch(() => {}) : App.preload().catch(() => {})`) in parallel with loading the active desktop locale (`loadDesktopLocale(initialLocale)`) before calling `render()`, eliminating request waterfalls, preventing spurious `unhandledrejection` diagnostics on chunk-load errors, and preventing any flash of raw i18n keys.
- Verify `OverlayRoot` (`OverlayStatusIsland`, `OverlayMiniDock`) pulls zero CodeMirror, xterm, mermaid, pdfjs, Settings, Projects, Flows, or full `App` modules.

### 2.3 SolidJS `lazy()` Route & Heavy Subsystem Splitting

Note: TideHand uses **SolidJS 2.0.4**, where `<Loading>` (imported as `SolidLoading` when `Loading` from `ui/live` is in scope) is the suspense boundary for `lazy()` components, and `lazy(loader, { export: 'Name' })` natively binds named exports.

1. **`src/renderer/app/DesktopContent.tsx`**:
   - Convert heavy routes to `lazy(..., { export })` wrapped in `<SolidLoading fallback={<Loading active />}>` (or calm empty fallback matching each slot to avoid layout jank):
     - `ProjectPage` (splits CodeMirror 6, `@lezer/*`, `yaml`, `diff`, `ProjectPdfReader`)
     - `Settings` (splits Settings pages, `PrincipalAclDrawer`, `qrcode`, `UsageSettings`, bilingual settings search matcher)
     - `FlowPage` and `DesktopFlowCatalog` (splits `FlowCanvas`, `FlowBuilderDrawer`)
     - `DesktopLibrary`, `DesktopRuns`, `DesktopSchedules`, `DesktopAttention`, `GroupChatPage`, `FirstVisit`, `DesktopBotCatalog`, `WorkspaceLaunchpad`
2. **`src/renderer/app/App.tsx` & `src/renderer/app/AppDialogs.tsx`**:
   - Move the 3-line `isPending(item: AttentionItem)` helper into `src/renderer/features/operations/live-types.ts` (and re-export it from `DesktopAttention.tsx` for backwards compatibility) so `App.tsx` does not pull `DesktopAttention` / `InboxPage` eagerly.
   - Lazy-load `AppPreviewContent` in `App.tsx` (only ever rendered in non-Electron browser preview mode, never in desktop runtime).
   - Lazy-load on-demand modal bodies in `AppDialogs.tsx` (`SearchDialog`, `ConnectRemoteHostModal`, `ProjectCreateModal`, `BotEditor`, `BotForm`, `FlowEditor`, `FlowForm`, `GroupCreateForm`, `GroupManageForm`, `ScheduleEditor`, `ScheduleForm`, `WorkspaceLaunchpad`) with `<SolidLoading>` placed **outside** `<Modal>` so `dialog.showModal()` runs only after the lazy form resolves (preserving `<input autofocus>` and eliminating empty modal flash). Crucially, lazy-loading `SearchDialog` keeps `settings/search/matcher.ts` (which indexes both `en` and `zh-CN` catalogs) out of the initial desktop chunk.
3. **`src/renderer/features/bots/BotPage.tsx` & `BotPageModals.tsx`**:
   - Lazy-load `WorkspaceTerminalPane` (splits `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-web-links`, `xterm.css` completely out of the initial chat chunk). Guard mounting with a sticky `terminalEverOpened` signal so the xterm chunk is never fetched until the user toggles the terminal open, while preserving PTY hide/reopen lifecycle thereafter.
   - Lazy-load `SecondarySessionPane` (split-pane view) and on-demand heavy modals inside `BotPageModals.tsx` (`AttachmentPreviewModal`, `TurnDiffModal`, `ConversationSharePreviewModal`, `BotEditor`, `DeleteBotModal`, `GroupCreateForm`, `RewindPreviewModal`).
4. **`src/renderer/features/settings/Settings.tsx` & `ModelConnections.tsx`**:
   - Lazy-load Settings tab views (`SettingsOverview`, `GeneralSettings`, `AppearanceSettings`, `DesktopNotifications`, `ShortcutsSettings`, `DataBackupSettings`, `UpdatesAboutSettings`, `DiagnosticsSettings`, `ModelConnections`, `ModelRoutes`, `ModelRuntimes`, `DictationSettings`, `UsageSettings`, `SkillSettings`, `McpSettings`, `ChannelSettings`, `RemoteSettings`, `PermissionSettings`, `SetupForm`) inside `<SolidLoading fallback={<Loading active />}>`.
   - Lazy-load `ProviderDetail`, `ProviderWizard`, and `ProviderImport` in `ModelConnections.tsx`.
5. **Dead config cleanup**:
   - Remove `optimizeDeps: { exclude: ['solid-recharts'] }` from `vite.renderer.config.mts`, `scripts/build-desktop.mjs`, and `scripts/dev-desktop.mjs`.

### 2.4 Lazy Desktop Locale Loading (`@tidehand/i18n/desktop-lazy`)

- Keep `packages/i18n/src/desktop.ts` (`translateForDesktop`, `enDesktopCatalog`, `zhCNDesktopCatalog`) 100% synchronous and backwards-compatible for existing tests and bilingual search helpers.
- Convert `packages/i18n/src/catalogs/zh-CN/desktop/*.ts` and shared `packages/i18n/src/catalogs/zh-CN/*.ts` catalogs from runtime `defineTranslation(en*, { ... })` to `import type` + `ExactTranslation<typeof en*>`, preserving identical TypeScript compile-time key/shape validation while completely eliminating runtime imports of `en` catalogs from `zh-CN` chunks.
- Split shared catalogs into per-locale modules (`packages/i18n/src/shared-en.ts`, `packages/i18n/src/shared-zh-CN.ts`, re-exported from `shared.ts`) so each lazy desktop locale loads only its own shared + desktop catalog, and narrow `packages/i18n/src/status-format.ts` to import only `enDomain`/`zhCNDomain` (exported via `"./status"` in `packages/i18n/package.json`).
- Add `packages/i18n/src/desktop-lazy.ts` (exported via `"./desktop-lazy"` in `packages/i18n/package.json`):
  - `loadDesktopLocale(locale)`: dynamically imports ONLY the requested locale's desktop + shared catalogs, builds and caches its `DesktopTranslate`, and deduplicates concurrent loads.
  - `getLoadedDesktopTranslator(locale)`: synchronous cache lookup.
  - `registerDesktopTranslator(locale, translator)`: synchronous registration hook (used by `tests/renderer/vitest-setup.ts` so all jsdom unit tests run synchronously with zero async boilerplate).
- Update `src/renderer/i18n/preferences.tsx` to import directly from `@tidehand/i18n/desktop-lazy`, `@tidehand/i18n/format`, `@tidehand/i18n/errors`, and `@tidehand/i18n/status` (avoiding the `@tidehand/i18n` barrel so `shared-zh-CN` and `presets` stay out of `index.html` `modulepreload` chunks):
  - Read initial language synchronously from `localStorage` (`readStoredLanguage()`).
  - Use the already-primed active locale translator synchronously on first render (primed by `src/renderer/index.tsx` before `render()`, or by `tests/renderer/vitest-setup.ts` in tests).
  - On runtime language switch, keep displaying the previously loaded locale until the target locale chunk finishes loading (~2–5 ms from local disk), then reactively flip via a signal so zero raw i18n keys ever flash.

### 2.5 KaTeX Chunk Deduplication & Dead Font Stripping

- Add a shared Vite helper module (`scripts/vite-renderer-plugins.mjs`) used by `scripts/build-desktop.mjs`, `vite.renderer.config.mts`, and `scripts/dev-desktop.mjs`:
  - **`stripLegacyKatexFontsPlugin()`**: transforms both minified `katex/dist/katex.min.css` and unminified `katex/dist/katex.css` (`/,\s*url\(["']?[^)"']+\.(?:woff|ttf)["']?\)\s*format\(["'][^"']+["']\)/g`) to strip `.woff` and `.ttf` fallbacks inside `@font-face` rules, keeping 100% of `.woff2` rules intact and removing all 40 dead `.woff`/`.ttf` files (~817 KiB).
  - **`resolve.dedupe: ['katex']`** plus **`resolve.alias`** / Rolldown `build.rolldownOptions.output.codeSplitting` group for `katex` so both TideHand's Markdown/Project math renderer and `mermaid` resolve to the single root `katex` package in one shared `katex-*.js` chunk with zero duplication.

### 2.6 Main Process Bundle Minification & Safe Cold-Start Deferral

1. **`scripts/build-desktop.mjs`**:
   - Change `minify: false` to `minify: mode === 'production'` in `buildMainAndPreload`, while preserving `sourcemap: mode === 'development' ? true : hiddenSourcemaps ? 'hidden' : false`.
2. **`src/main/core/host.ts` & `src/main/index.ts`**:
   - Add an optional `deferWatchers?: boolean` adapter flag on `createCoreHost` (default `false` so existing tests and headless server are unaffected) and expose `host.startWatchers()` on `CoreHost`.
   - In `src/main/index.ts` (`startDesktopApp()`):
     - Keep all window-critical and IPC-critical setup BEFORE `createWindow()`: fault guards, ShipIt/update reconciliation, start-attempts crash-loop check, `installMainWindowSecurity`, custom protocol handlers, `appearance`, `createDesktopHost` (with `deferWatchers: true`), `setMenu(host.getLanguage())`, `remoteClients` instantiation, `hostRouter` wiring, `wakeCoordinator`, `child-process-gone` listener, and `workbench.startAppLock()`.
     - Call `createWindow()` immediately once IPC routing and app-lock state are ready so the window starts rendering right away.
     - Defer non-window-blocking background startup work to a `setImmediate()` callback immediately after `createWindow()`, wrapping each deferred task in an isolated `try/catch` (logging via `mainLog.error`) so one subsystem failure cannot abort the others, and storing the `Immediate` handle to cancel via `clearImmediate(...)` on `before-quit` / update install:
       - `host.startWatchers()`
       - `remoteClients.start()`
       - `tray = createDesktopTray(...)` + `syncTrayState()`
       - `workbench.startOverlays()`
       - `host.updates.startBackgroundPolling()`
       - `idleUpdateTimer` (`setInterval(..., 60_000)`)
     - Guard the deferred callback with `if (quitting) return;` and cancel `deferredStartupImmediate` during shutdown so rapid quit during startup never leaks timers or tray handles.

---

## 3. Failure Handling & Compatibility

- **i18n fallback**: If a lazy locale chunk fails to load, `PreferencesProvider` falls back gracefully to any loaded locale or returns the key without throwing. Existing `@tidehand/i18n/desktop` synchronous exports remain untouched.
- **Suspense boundaries**: Every `lazy()` route and modal sits inside a `<SolidLoading>` boundary (and existing `AppErrorBoundary` / `SectionErrorBoundary`), preventing uncaught promise rejections or broken blank screens.
- **IPC readiness**: `ipcMain.handle('tidehand:invoke', ...)`, `host`, `hostRouter`, `appearance`, and `workbench.startAppLock()` are all initialized synchronously before `createWindow()` executes `loadFile()`, eliminating startup IPC race conditions.
- **Shutdown safety**: Deferred post-window startup checks `quitting` before starting watchers, remote clients, tray, overlays, or update timers.

---

## 4. Quantitative Acceptance Criteria

1. `EmbeddedBotChatPane` queries `'models.list'` (regression test passes).
2. `out/renderer/assets/index-*.js` and `out/renderer/index.html` entry + `modulepreload` JS drop significantly from the **5.80 MiB** monolithic entry; `OverlayRoot` is strictly decoupled from `App` and loads < 1.0 MiB total transitive JS (zero CodeMirror, xterm, mermaid, pdfjs, Settings, or Projects).
3. Inactive desktop i18n locale stays in a separate lazy chunk and is not bundled into the active locale or initial `index.html` `modulepreload` set.
4. KaTeX is deduplicated to a single shared chunk (zero duplicate copy between renderer and mermaid).
5. `out/renderer/assets/KaTeX_*.{woff,ttf}` count is **0** (all 19 `.woff2` fonts preserved).
6. `out/main/index.cjs` drops from **10.10 MiB** to **~5.7 MiB** via production minification and runs cleanly.
7. All quality gates and tests pass 100%:
   - `pnpm lint`
   - `pnpm typecheck`
   - `pnpm check:code-health`
   - `pnpm check:test-hygiene`
   - `pnpm check:i18n`
   - `pnpm check:theme`
   - `pnpm test`
   - `pnpm test:ui`
   - `pnpm build:desktop`
   - `pnpm build:server`

---

## 5. Measured Results (Before vs After)

All measurements below are taken directly from `out/renderer/` and `out/main/` after `pnpm build:desktop` on the rebased `origin/main` tree:

| Artifact / Metric                                 | Before                                | After                                                                                                                                                                                          | Delta                                        |
| ------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `out/renderer/assets/index-*.js` (entry script)   | 5.80 MiB (6,077,852 B)                | **55.1 KiB** (56,391 B)                                                                                                                                                                        | **-99.1%**                                   |
| `index.html` entry + `modulepreload` JS (6 files) | 5.80 MiB (6,077,852 B)                | **425.8 KiB** (436,034 B): `index` 55.1 + `preferences` 271.5 + `domain` (en/zh) 96.0 + `preload-helper` 1.7 + `message` 1.6 KiB                                                               | **-92.8%** (0 `presets` / 0 `shared-zh-CN`)  |
| Overlay `OverlayRoot-*.js` chunk & total JS graph | Loaded full 5.80 MiB `index-*.js`     | Chunk **26.3 KiB** (26,961 B); full transitive static graph (11 files incl. entry + `optimistic-send` + shared): **961.2 KiB** (984,257 B), 0 CodeMirror/xterm/mermaid/pdfjs/Settings/Projects | **-83.8%** total Overlay JS                  |
| Desktop `App-*.js` chunk & total JS graph         | Bundled inside 5.80 MiB entry         | Chunk **605.2 KiB** (619,707 B); full transitive static graph (`Entry + App`, 46 files): **2.45 MiB** (2,567,733 B)                                                                            | **-57.8%** total initial Desktop JS          |
| `out/renderer/assets/index-*.css`                 | 699.2 KiB (715,934 B)                 | **26.9 KiB** (27,586 B) (`OverlayRoot`: +11.5 KiB / 11,770 B; `App`: +287.5 KiB / 294,410 B)                                                                                                   | **-96.1%** entry / **-94.5%** overlay CSS    |
| Lazy heavy chunks split out of entry              | 0 Solid `lazy()` splits               | `ProjectPage` 691.9 KiB, `WorkspaceTerminalPane` 334.9 KiB, `DesktopAttention` 67.4 KiB, `Settings` 19.4 KiB + lazy tabs                                                                       | Split on demand                              |
| Lazy desktop i18n locale chunks                   | Both locales eager in entry           | `en` **312.9 KiB** (320,434 B) / `zh-CN` **318.8 KiB** (326,461 B); `shared-en` 85.9 KiB / `shared-zh-CN` 85.7 KiB                                                                             | Inactive desktop locale never loaded at boot |
| KaTeX JS chunks                                   | 2 copies (`index-*.js` + 253 KiB dup) | **1** shared chunk `katex-*.js` (**253.0 KiB** / 259,056 B)                                                                                                                                    | **-100%** duplication                        |
| KaTeX font assets (`KaTeX_*`)                     | 59 files / 1,047.8 KiB (1,072,948 B)  | **19 `.woff2` files / 250.2 KiB** (256,168 B), **0 `.woff`/`.ttf`**                                                                                                                            | **-76.1%** (-816.8 KiB / -40 files)          |
| `out/main/index.cjs`                              | 10.10 MiB (10,589,236 B)              | **5.66 MiB** (5,933,163 B)                                                                                                                                                                     | **-44.0%**                                   |
