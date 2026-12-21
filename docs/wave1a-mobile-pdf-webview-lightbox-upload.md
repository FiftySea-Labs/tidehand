# Wave 1A: Mobile PDF CJK CMaps, WebView Recovery, Lightbox Sharpness, and Weak-Network Upload Hardening

## Scope & Goals

This document specifies four high-ROI mobile hardening improvements:

1. **Mobile PDF Non-Embedded CJK Font Rendering (`pdf-cmaps.cgz` + `BinaryDataFactory`)**
   - Desktop's `ProjectPdfReader.tsx` already configures local `pdfjs/cmaps` and `useSystemFonts: true`, whereas Mobile's zero-egress `pdfWebViewHtml.ts` passed no CMap factory. PDFs using non-embedded CJK CID fonts (`UniGB-UCS2-H`, `UniCNS-UCS2-H`, `UniJIS-UCS2-H`, `UniKS-UCS2-H`) silently rendered blank pages.
   - Extend `apps/mobile/scripts/build-pdf-webview-runtime.mjs` to bundle `pdfjs-dist/cmaps/*.bcmap` (with Adobe license notice and `--check` verification) into a lazy-loaded `apps/mobile/assets/webview-runtimes/pdf-cmaps.cgz` asset (0 bytes loaded at app startup, 100% OTA-compatible).
   - Inside `pdfWebViewHtml.ts`, pass `useSystemFonts: true`, `cMapPacked: true`, and a `BinaryDataFactory` that fetches only the requested `.bcmap` file on demand over the WebView bridge (`cmapRequest` / `cmapResponse`), keeping WebView memory lean.

2. **WebView Lifetime Race Guard & Background Memory Pressure Eviction**
   - Add a monotonic instance-lifetime guard inside `SandboxedWebView.tsx` so stale `onRenderProcessGone` / `onContentProcessDidTerminate` / `onError` / `onLoadEnd` callbacks from a terminated or superseded `<WebView>` cannot corrupt a newly mounted instance, and reset `crashed` state whenever `source` changes.
   - Add `apps/mobile/src/features/memory/memoryPressure.ts` (wired into `useOsAndPushLifecycle.ts`) to evict idle cached chat sessions (`useChatStore.messagesBySession` excluding active sessions, active streaming runs, and outbox-pending sessions), `richContentCache`, and lazy WebView runtime caches (`pdfRuntimeAsset`, `mermaidRuntimeAsset`, `katexRuntimeAsset`) upon iOS `memoryWarning` or confirmed background memory trim with a 5-minute cooldown.

3. **Mobile Image Lightbox Full-Resolution Pinch-Zoom Decoding**
   - In `MobileImageLightbox.tsx`, track active zoom state (`isActive && scale.value > 1.01`) via `useAnimatedReaction` and pass `allowDownscaling={!pageZoomed}` with `transition={0}` on `<ExpoImage>` (keeping `key` stable to avoid flashes) so pinch-zoomed images decode at native resolution while resting/inactive pages remain downscaled and memory-safe.

4. **Weak-Network Mobile Upload Resilience & `rpc-client` Teardown Fix**
   - Fix `packages/remote-protocol/src/rpc-client.ts` `teardown()` to notify all pending `bulkAckListeners` with `TRANSPORT_CLOSED` before clearing, eliminating permanent hangs when a socket drops mid-upload.
   - In `apps/mobile/src/features/media/transferClient.ts`, add a `60s` foreground idle stall timeout paused while the app is backgrounded (`subscribeEffectiveAppState`) and restarted on foreground resume, plus a bounded `3`-retry resume loop (`resumeTransferId`) that resets its failure counter on forward chunk progress and stops immediately on deterministic errors.
   - In `apps/mobile/src/features/bots/durableOutbox.ts`, cap transient retries for attachment-bearing entries at `3` attempts (`MAX_UPLOAD_RETRY_ATTEMPTS`) before transitioning to `failed`, resetting `attempts` to `0` on explicit manual `retryEntry`.

## Security, Compatibility, and Failure Handling

- Zero network egress is added to `PDF_WEBVIEW_CSP` (`default-src 'none'`); `cmapRequest` validates filenames strictly against `^[A-Za-z0-9._-]{1,80}\.bcmap$`.
- Memory pressure eviction never drops active conversation state, active run streams, or unsent `durableOutbox` entries, and degrades gracefully when optional native trim modules are absent (100% JS OTA safe).
- No remote protocol breaking changes are introduced; `rpc-client.ts` teardown strictly improves client failure propagation.

## Acceptance Criteria

1. `node apps/mobile/scripts/build-pdf-webview-runtime.mjs --check` passes and verifies both `pdf.cgz` and `pdf-cmaps.cgz`.
2. Automated PDF smoke test confirms a synthetic non-embedded CJK PDF renders glyphs with the bundled `BinaryDataFactory` and `pdfWebViewHtml.test.ts` verifies `cmapRequest`/`cmapResponse` round-trips and invalid filename rejection.
3. `SandboxedWebView` ignores stale termination callbacks after `source`/`remountKey` changes and resets `crashed` on source switch; `memoryPressure.test.ts` verifies cooldown, active/outbox preservation, and cache eviction.
4. `MobileImageLightbox` disables `allowDownscaling` only while active and zoomed (`> 1.01`) without remounting `<ExpoImage>`.
5. `rpc-client.ts` teardown immediately rejects in-flight chunk streaming with `TRANSPORT_CLOSED`; `transferClient` pauses the 60s stall timer in background, resumes on foreground, retries transient drops up to 3 times via `resumeTransferId`, and `durableOutbox` stops attachment retries after 3 attempts and resets attempts on manual retry.
