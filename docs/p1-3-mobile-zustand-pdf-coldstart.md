# P1-3: Mobile Single-Source Zustand Store Migration, Streaming PDF Memory/Theme Optimization & Cold-Start Bloat Removal

## Overview

This document specifies four targeted performance and memory improvements in the TideHand mobile client (`apps/mobile`) while preserving 100% API compatibility and keeping the Expo native OTA fingerprint (`apps/mobile/package.json` and `apps/mobile/app.config.ts`) completely untouched.

---

## 1. Single-Source Zustand Store Architecture & `usePathname()` Isolation

### Problem

- `RemoteAppProvider` (`apps/mobile/src/context/RemoteAppContext.tsx`) previously maintained 34 React `useState` slices and mirrored them into the 5 Zustand stores (`useHostSessionStore`, `useRosterStore`, `useChatStore`, `useFlowStore`, `useAttentionStore`) via `useRemoteStoreSync` `useEffect` hooks. Every single workspace mutation triggered two commits: a React state commit on `RemoteAppProvider` followed by a post-commit Zustand patch.
- `RemoteAppProvider` and `RootNavigator` (`apps/mobile/app/_layout.tsx`) both subscribed to `usePathname()`, causing top-level shell re-renders on every route transition.

### Design

1. **Zustand as the sole source of truth (`apps/mobile/src/stores/remoteStoreSetters.ts`)**:
   - Export `createRemoteStoreSetters()` and `createRemoteStoreRefs()` returning `React.Dispatch<React.SetStateAction<T>>`-compatible setters and `React.MutableRefObject<T>`-compatible store-backed refs.
   - Each setter reads current slice state synchronously from `use*Store.getState()`, evaluates functional updaters (`prev => next`), short-circuits when `Object.is(prev, next)` is true, and writes directly to the corresponding Zustand store (`patch(...)` or `syncAttentions(...)`).
   - Language updates synchronously update `setCurrentMobileLanguage(next)` alongside `useHostSessionStore`.
   - `setConnectionState` writes through `useHostSessionStore.getState().patch({ connectionState })` so `hostOnlineEpoch` transitions remain atomic.
   - `setAttentions` and `setAllPendingAttentions` write through `useAttentionStore.getState().syncAttentions(...)` so `pendingAttentionCount` stays atomically derived.
   - Store-backed refs (`languageRef`, `relayEnvRef`, `activeHostRef`, `demoModeRef`, `hydrationStateRef`, `botsRef`, `conversationsByBotRef`, `groupSessionsByChatRef`) read live state from Zustand on `.current` access and route `.current = val` writes through the idempotent store setter, ensuring zero stale reads and zero duplicate notifications across all extracted `context/remote-app/*` hooks.
2. **Eliminate `useRemoteStoreSync.ts` mirror effects**:
   - Delete `apps/mobile/src/context/remote-app/useRemoteStoreSync.ts`.
   - Move the Android non-GMS foreground keepalive hydration and sync into `useOsAndPushLifecycle.ts` driven by `useHostSessionStore.subscribe(...)`, avoiding any React re-renders on `RemoteAppProvider`.
   - Migrate `useLiveMetaPersistence.ts` and `useOutboxAutoFlush.ts` to subscribe directly to Zustand stores via `.subscribe(...)` instead of taking reactive state props from `RemoteAppProvider`.
   - Ensure all host-switch and revocation-failover transitions (`switchHost`, `removeHost`, `rebuildMultiHostPool`, `onHostRevoked`) dispose/null outgoing controllers (`chatCtrlRef`, `chatCtrlHostIdRef`, `flowCtrlRef`) first and commit a single atomic `useHostSessionStore.patch(...)` updating `activeHost`, `effectiveAcl: null`, `hostSummary: null`, `hydrationState: 'empty'`, and `connectionState` together so synchronous subscribers never observe a torn `(hostB, hostA.effectiveAcl, hostA.online)` snapshot; add defense-in-depth guards in `useLiveMetaPersistence.ts` (`shouldReconcileHostAcl`) and `useOutboxAutoFlush.ts` (controller host ownership + stale-online carryover suppression).
   - Re-apply `language`, `testEntryEnabled`, and `gmsAvailable` boot defaults idempotently in `RemoteAppProvider`'s mount effect (in addition to first-render sync initialization) so React Strict Mode / remount `resetAllRemoteStores()` cleanups restore runtime flags cleanly.
   - Migrate notification category language sync in `useOsAndPushLifecycle.ts` to `useHostSessionStore.subscribe(...)`.
   - `RemoteAppProvider` holds zero `useState` hooks and zero Zustand React subscriptions; `useRemoteActions()` remains referentially stable.
3. **Isolate `usePathname()` into leaf/boundary components**:
   - In `RemoteAppProvider`, replace direct `usePathname()` with a zero-UI memoized leaf `<RemotePathnameTracker pathnameRef={pathnameRef} />` rendered alongside children.
   - In `apps/mobile/app/_layout.tsx`, extract `<DemoSafeAreaInsetsProvider>` around `<AdaptiveTabletShell>` and mount `<DemoPathnameObserver>` (which calls `usePathname()`) ONLY while `demoMode === true`, so non-demo users hold zero `usePathname()` subscriptions at the root layout and `<Stack>` never unmounts across `demoMode` toggles.

### Acceptance Criteria

- `RemoteAppContext.tsx` has 0 `useState` hooks, 0 `usePathname()` calls, and shrinks well below 1,200 lines.
- `useRemoteStoreSync.ts` is removed.
- `RootNavigator` in `apps/mobile/app/_layout.tsx` does not call `usePathname()`.
- Unit tests verify value and functional updater semantics, `Object.is` no-op skipping, single store update per write, `hostOnlineEpoch` and `pendingAttentionCount` derivation, and `useShallow` reference stability.

---

## 2. `MobilePdfPreview` Ref-Backed Chunked Streaming & Live Theme Updates

### Problem

- `MobilePdfPreview` (`apps/mobile/src/components/rich-content/MobilePdfPreview.tsx`) stored up to ~40 MiB Base64 PDF strings in React state (`useState<string | null>`), pinning the payload in React Fiber memory for the lifetime of the preview.
- Transferring chunks into the WebView executed up to ~80 synchronous `injectJavaScript(...)` calls in a single JS tick, freezing the JS thread and starving animations.
- `webViewInstanceKey` included `themeKey` (`theme.scheme` and theme colors), tearing down and recreating the entire WebView, PDF.js runtime, and 40 MiB PDF transfer on any Light/Dark or accent change.

### Design

1. **Ref-backed PDF Base64 storage with immediate post-transfer release**:
   - Hold the Base64 string in `pdfBase64Ref = useRef<string | null>(null)` and track readiness via a lightweight monotonic `pdfPayloadVersion` counter.
   - Clear `pdfBase64Ref.current = null` immediately after `loadPdfCommit` is dispatched (as well as on error, oversize, 0-byte/empty payloads, reload, or unmount), rejecting 0-byte/empty PDFs directly into the error state and gating WebView recovery reloads on `base64 === null` with `!errorMessage` so empty files can never trigger a reload loop.
   - If the WebView process terminates or releases its slot after `pdfBase64Ref` was freed, re-invoke `loadSource()` automatically on the next `{ type: 'ready' }` handshake (hitting `pdfBase64MemoryCache` for small PDFs or re-reading local disk for large PDFs).
2. **Cancellable frame-paced chunk pump (`apps/mobile/src/features/media/pdfChunkPump.ts`)**:
   - Export `schedulePdfChunkTransfer(...)` sending `loadPdfStart`, pumping 3 chunks (`1.5 MiB`) per animation frame (`requestAnimationFrame` with `setTimeout(..., 0)` fallback), and concluding with `loadPdfCommit` + `onComplete()`.
   - Guard every tick with a monotonic `transferId` check, mounted check, live `webViewRef.current` check, and explicit `cancel()` handle so rapid document switches, unmounts, or process terminations abort immediately without overlapping transfers or stale commits.
3. **In-place theme updates without WebView teardown**:
   - Expose `window.__thSetTheme(vars)` inside `buildPdfWebViewHtml` (`apps/mobile/src/features/media/pdfWebViewHtml.ts`) to update `:root` CSS custom properties (`--bg`, `--fg`, `--muted`, `--accent`) in place.
   - Export `buildPdfThemeUpdateScript(themeVars)` (sanitizing all CSS values via `sanitizeCssTokenValue`) and remove `themeKey` from `webViewInstanceKey` and `html` memo dependencies in `MobilePdfPreview.tsx`.
   - Sync live theme changes via `webViewRef.current?.injectJavaScript(buildPdfThemeUpdateScript(...))` whenever `readyTick > 0` or theme colors change.

### Acceptance Criteria

- `MobilePdfPreview` holds no `pdfBase64` React state and clears `pdfBase64Ref.current` upon transfer completion.
- Chunk transfers pump incrementally across ticks and abort cleanly when cancelled mid-flight.
- `window.__thSetTheme` updates `--bg`, `--fg`, `--muted`, and `--accent` CSS variables in place without remounting the WebView or re-transferring PDF bytes.

---

## 3. Cold-Start Bloat Removal (Dead i18n Clones & Lazy KaTeX Fonts)

### Problem

- `apps/mobile/src/i18n/index.ts` eagerly ran `extractBaseDictionary(enMobileCatalog)` and `extractBaseDictionary(zhCNMobileCatalog)` at module load time despite zero production consumers.
- `apps/mobile/app/_layout.tsx` bundled all 12 `KaTeX_*.ttf` fonts (~380 KB) into cold-start `useFonts(APP_FONTS)`, forcing native font registration on startup even when no math formulas are ever rendered.

### Design

1. **Remove eager i18n dictionary clones**:
   - Delete `extractBaseDictionary`, `en`, and `zhCN` exports from `apps/mobile/src/i18n/index.ts`.
   - Update `apps/mobile/src/mobile-wave3.test.ts` to derive `mobile.base.*` keys directly from `enMobileCatalog` and `zhCNMobileCatalog`.
2. **Lazy KaTeX font loading (`apps/mobile/src/features/media/katexFonts.ts`) & Immediate Safe-Area Metrics (`apps/mobile/app/_layout.tsx`)**:
   - Pass `initialMetrics={initialWindowMetrics}` to the root `<SafeAreaProvider>` in `apps/mobile/app/_layout.tsx` so cold-start frames immediately honor iOS status-bar safe-area insets instead of briefly rendering headers at `top: 0`.
   - Remove `KATEX_FONT_ASSETS` and `markKatexFontsLoaded` from `apps/mobile/app/_layout.tsx` so `APP_FONTS` loads only the 4 Geist weights at cold start.
   - Move the 12 static `require('../../../assets/fonts/katex/*.ttf')` asset references into a lazy helper inside `katexFonts.ts` (preserving Metro static bundling while keeping the module safely importable in pure Node unit tests).
   - Export idempotent `ensureKatexFontsLoaded()` calling `Font.loadAsync(...)` once, deduplicating concurrent callers, notifying `subscribeKatexFontsLoaded` listeners upon success, and resetting in-flight state on transient failure so subsequent math renders retry cleanly.
   - Invoke `void ensureKatexFontsLoaded()` inside `MobileKatexMath` (`apps/mobile/src/components/rich-content/MobileKatexMath.tsx`) when `!fontsLoaded`.

### Acceptance Criteria

- Cold-start `APP_FONTS` in `app/_layout.tsx` loads only the 4 Geist fonts.
- `apps/mobile/src/i18n/index.ts` performs zero eager dictionary cloning at module load time.
- `ensureKatexFontsLoaded()` is idempotent, deduplicates concurrent calls, retries after transient errors, and triggers `MobileKatexMath` re-renders via `subscribeKatexFontsLoaded`.

---

## Verification & Gates

- `pnpm lint`
- `pnpm check:code-health`
- `pnpm check:test-hygiene`
- `pnpm check:i18n`
- `pnpm check:theme`
- `pnpm test:mobile`
- `git diff apps/mobile/package.json apps/mobile/app.config.ts` returns empty (zero OTA fingerprint drift).
