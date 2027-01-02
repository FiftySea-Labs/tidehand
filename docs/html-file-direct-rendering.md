# Direct HTML File Rendering Across Projects and Workspace Files

## 1. Background & Problem Statement

AI models frequently generate standalone or multi-file `.html` / `.htm` outputs (dashboards, interactive visualizations, slide decks, illustrated assembly guides, formatted reports, calculators, and prototypes) directly inside TideHand Projects and BOT Workspaces.

Previously, TideHand provided zero-egress HTML sandboxing for chat `render_html_preview` blocks, chat attachments, Library previews, and initial direct `.html` rendering via Base64 asset inlining. However, opening multi-image or asset-rich `.html` files across Desktop, Remote Desktop, and Mobile exposed four structural bottlenecks:

1. **Main-Process IPC Input Ceiling Mismatch**: `createActions()` in `src/main/desktop/actions.ts` enforced a flat `DEFAULT_MAX_STRING_CHARS = 800_000` ceiling for every IPC action except `attachments.stageFromData`, silently rejecting `artifactSandbox.registerView` (whose sandbox limit was `4 MiB`) and other legitimately large local payloads (`shareImage.renderPng`, `files.saveText`, `projects.files.write`, `projects.files.saveAsset`, `previewProtocol.registerDataUrl`) with `INVALID_INPUT`.
2. **Swallowed Error Codes & Stale Fallback Copy**: `HtmlArtifactFrame` ignored the actual rejection code from `artifactSandbox.registerView` and always rendered a hardcoded legacy `"512 KB"` message without structured recovery actions (`Open in browser`, `Retry`, `View source`) or visibility into missing/skipped local assets.
3. **Desktop Base64 IPC Round-Trip & Asset Truncation**: Local Desktop preview Base64-encoded local PNGs inside `projects.files.renderHtml`, sent multi-megabyte HTML over IPC to the renderer, and sent the same payload straight back over IPC to `artifactSandbox.registerView` while silently dropping assets over `1 MiB` or `4 MiB` total (and truncating `projects.files.exportPdf` HTML exports under the same tight cap).
4. **Remote & Mobile Single-Frame Ceiling**: Under the `700 KiB` E2EE gateway frame ceiling, `projects.files.renderHtml` capped remote assets at `380 KiB` per file / `560 KiB` total, causing multi-image HTML documents to lose all local images on Remote Desktop and Mobile/iPad without progressive hydration.

## 2. Scope & Confirmed Product Decisions

- **P0 — IPC Budget Alignment & Honest Error / Asset Surfacing**:
  - Replace the single-action exemption in `src/main/desktop/actions.ts` with an explicit per-action budget map (`ACTION_MAX_STRING_CHARS`) aligned to each handler's documented domain ceiling while keeping `DEFAULT_MAX_STRING_CHARS = 800_000` for ordinary control-plane RPCs.
  - Surface structured `HtmlArtifactFrame` L2 fallback cards distinguishing `ARTIFACT_TOO_LARGE` (`4 MiB` sandbox cap) from registration errors (`INVALID_INPUT`, `ARTIFACT_UNAVAILABLE`, etc.), removing hardcoded `"512 KB"` copy, and providing `Open in browser`, `View source`, and `Retry` actions.
  - Surface a quiet L1 left-rail notice whenever local relative assets are missing, blocked, or skipped, with expandable details.
- **P1 — Desktop Protocol-Served Local Assets (`tidehand-artifact://`) & PDF Export Parity**:
  - Serve validated local relative HTML assets directly over Electron's `tidehand-artifact://sandbox/a/<viewId>/<assetId><ext>` protocol with per-view path-prefix CSP, `O_NOFOLLOW` + `dev`/`ino` TOCTOU checks, HTTP `206` Range streaming, `corsEnabled: true` (enabling `@font-face` and `<script type="module">` inside opaque sandboxed iframes), and `artifactSandbox.releaseView` cleanup.
  - Add direct local registration actions `artifactSandbox.registerProjectFile` and `artifactSandbox.registerWorkspaceFile` (eliminating multi-MB Main -> Renderer -> Main IPC round-trips), extend the HTML rewriter to cover `srcset` and inline `style="url(...)"`, support up to `64` local assets (`25 MiB` each streamed from disk with zero main-process heap buffering), and raise `projects.files.exportPdf` HTML asset budgets to `6 MiB` per asset / `24 MiB` total.
- **P2 — Remote Desktop & Mobile / iPad Full Coverage (`html-preview-v2`, Zero Native Changes / OTA-Safe)**:
  - Advertise negotiated capability `html-preview-v2` with additive `deferredAssets`, `skippedAssets`, and `optimizedAssetCount` fields on `projects.files.renderHtml` and `workspace.previewFile` (gracefully downgrading on older Hosts).
  - **Remote Desktop**: Bridge `artifactSandbox.registerProjectFile` / `registerWorkspaceFile` via `preferDeferredAssets: true` and mount `remote-lazy` entries under `tidehand-artifact://sandbox/a/<viewId>/<id>` backed by on-demand E2EE chunked downloads (`downloadProjectFileFromRemoteHost` / `downloadWorkspaceFileFromRemoteHost`) with single-flight deduplication and `hostId:principalId:aclVersion`-fenced caching.
  - **Mobile & iPad (100% Pure JS/TS, OTA-Compatible)**:
    - **Layer 2A (Adaptive Host Image Optimization)**: For remote callers, adaptively resize/encode oversized local raster images via the host `image-encoder` (`maxLongEdgePx: 1200`, alpha-preserving PNG or JPEG `q78 -> q66 -> q56`, SHA-256 disk-cached strictly under host `dataRoot`) so typical multi-image HTML documents render completely on frame 1 inside a single `<= 560 KiB` RPC.
    - **Layer 2B (Progressive Deferred E2EE Hydration)**: Any remaining local assets (`<= 32` assets, `<= 10 MiB` each, `<= 16 MiB` mobile hydration budget) are emitted as `deferredAssets` with `data-th-deferred="<id>"` placeholders; Mobile renders text/layout immediately, shows a quiet L1 hydration progress rail, checks `hostId:principalId:aclVersion`-fenced local cache, pulls missing assets via existing E2EE chunked transfer (`projects.files.downloadInit` / `workspace.downloadInit`), and hydrates them inside `SandboxedWebView` via 512 KiB chunked `injectJavaScript` into `Blob` URLs (`URL.createObjectURL`, revoked on unload) across both `MobileProjectHtmlView` and `SimpleMediaPreviewModal`.
- **Out of scope / unchanged**:
  - Inline chat `render_html_preview` tool keeps its `512_000`-byte model tool-input cap; inline Markdown ` ```html ` blocks keep default-source behavior and ` ```html-preview ` continues defaulting to preview.
  - Zero changes to Mobile native iOS/Android modules or Expo OTA fingerprint.

## 3. Security Model

### 3.1 Default Zero-Egress Sandbox & Per-View Path-Prefix CSP

- Desktop iframes remain strictly `sandbox="allow-scripts allow-forms"` (no `allow-same-origin`, `allow-top-navigation`, or `allow-popups`), `referrerpolicy="no-referrer"`, with prepended `DEVICE_SURFACE_GUARD_SCRIPT`.
- Electron registers `tidehand-artifact` with `{ standard: true, secure: true, supportFetchAPI: false, corsEnabled: true, stream: true }`.
- When a view has registered assets, its HTTP and `<meta>` CSP scope static subresources exclusively to its own view prefix `tidehand-artifact://sandbox/a/<viewId>/`:
  - `default-src 'none'`
  - `script-src 'unsafe-inline' tidehand-artifact://sandbox/a/<viewId>/`
  - `style-src 'unsafe-inline' data: tidehand-artifact://sandbox/a/<viewId>/`
  - `img-src data: blob: tidehand-artifact://sandbox/a/<viewId>/`
  - `font-src data: tidehand-artifact://sandbox/a/<viewId>/`
  - `media-src data: blob: tidehand-artifact://sandbox/a/<viewId>/`
  - `connect-src 'none'`, `worker-src 'none'`, `frame-src 'none'`, `object-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `webrtc 'block'`
- Cross-view isolation is enforced by Chromium CSP3 path-prefix matching; unknown asset tokens return `404`; `/a/<viewId>/` never serves `.html`/`.htm`/`.xhtml`; SVG assets (`image/svg+xml`) always attach `Content-Security-Policy: default-src 'none'; sandbox`; local file reads open with `O_RDONLY | O_NOFOLLOW` and verify `fstat()` `dev`/`ino` against registration metadata to prevent TOCTOU symlink swaps.
- Mobile WebViews keep `originWhitelist={['about:blank', 'data:*']}`, `domStorageEnabled={false}`, `allowFileAccess={false}`, `mixedContentMode="never"`, `connect-src 'none'`, and `onShouldStartLoadWithRequest={isArtifactNavigationAllowed}`, extending only `img-src` / `font-src` / `media-src` with `blob:` when deferred hydration is active.

### 3.2 Ephemeral "Allow External Static Assets" Mode (`allowExternalAssets: true`)

- Remains strictly ephemeral in component memory (`createSignal(false)` / `useState(false)`), resetting immediately on file switch, modal close, or unmount.
- Appends `https:` only to `script-src`, `style-src`, `img-src`, `font-src`, and `media-src` while keeping `connect-src 'none'`, opaque origin, and egress guards intact.

### 3.3 Bounded Relative Asset Resolution & Cache Fencing

Implemented across `src/main/domains/projects/html-asset-rewriter.ts`, `html-preview-bundle.ts`, and `html-remote-optimizer.ts`:

- Resolves only relative paths (`./`, `../`, bare relative paths) against `dirname(relPath)`; skips `http:`, `https:`, `data:`, `blob:`, `mailto:`, `javascript:`, `#`, and `//`.
- Every resolved path passes `resolveSafeProjectPath` (or workspace containment) + `excludedSubdirs` ACL enforcement + `isSensitiveWorkspacePath` + `isSensitiveCredentialPath` + `isZeroFloorProtectedPath`. Rejected paths are classified as `blocked_path` without leaking absolute host paths.
- Supports `<link rel="stylesheet">`, `<script src>` (`.js`/`.mjs`), `<img>`/`<source>` (`src` and `srcset`), `<video poster>`, CSS `url(...)` inside `<style>` blocks, external stylesheets, and inline `style="..."` attributes, while masking HTML comments, `<script>`, and `<style>` blocks and neutralizing `</style` / `</script` breakouts.
- Remote Desktop and Mobile deferred asset caches are partitioned by `hostId:principalId:aclVersion:sha256` and immediately aborted/purged on host switch, disconnect, logout, or `acl.updated`.

## 4. API & RPC Contracts

### 4.1 `projects.files.renderHtml` (Enhanced under `html-preview-v2`)

- **Input**: `{ projectId: string; relPath: string; draftHtml?: string; preferDeferredAssets?: boolean }`
- **Output**:

  ```ts
  {
    relPath: string;
    name: string;
    html: string;
    bytes: number;
    truncated: boolean;
    inlinedAssetCount: number;
    inlinedRelPaths: string[];
    missingLocalAssets: string[];
    skippedAssets?: Array<{
      href: string;
      reason: 'missing' | 'too_large' | 'budget_exceeded' | 'unsupported_type' | 'blocked_path';
      bytes?: number;
    }>;
    deferredAssets?: Array<{
      id: string;
      relPath: string;
      kind: 'image' | 'style' | 'script' | 'font' | 'media';
      mimeType: string;
      bytes: number;
      sha256: string;
    }>;
    optimizedAssetCount?: number;
    blockedExternalCount: number;
    blockedExternalOrigins: string[];
  }
  ```

### 4.2 Desktop Artifact Sandbox IPC (`artifactSandbox.*`)

- `artifactSandbox.registerView({ html, themeCss?, allowExternalAssets? })` -> `{ id, url }` (up to `4 MiB`, matched by `ACTION_MAX_STRING_CHARS` in `actions.ts`).
- `artifactSandbox.registerProjectFile({ projectId, relPath, draftHtml?, themeCss?, allowExternalAssets? })` -> `{ id, url, relPath, name, bytes, protocolAssetCount, inlinedAssetCount, inlinedRelPaths, missingLocalAssets, skippedAssets, blockedExternalCount, blockedExternalOrigins, truncated }` (local direct registration; bridged to remote E2EE lazy serving on Remote Desktop).
- `artifactSandbox.registerWorkspaceFile({ botId, relativePath?, fileToken?, sessionId?, draftHtml?, themeCss?, allowExternalAssets? })` -> same protocol-backed response for `WorkspaceFilePreviewModal`.
- `artifactSandbox.releaseView({ id })` -> `{ released: boolean }` (explicit cleanup on unmount/file switch).

### 4.3 `projects.files.exportPdf`

- Uses `maxSingleAssetBytes = 6 MiB` and `maxTotalBytes = 24 MiB` (up to `64` assets) when bundling `.html` / `.htm` files for local offscreen PDF export.

## 5. UX & Visual Architecture

- **Desktop Projects & Workspace Files**: Frameless `HtmlArtifactFrame` (`variant="stage"`) consumes protocol-backed `preRegisteredUrl` directly without sending multi-MB HTML back over IPC. Displays a quiet L1 rail only when external CDNs are blocked or local assets are missing/skipped, and a calm L2 error fallback card with exact reason/code (`ARTIFACT_TOO_LARGE` vs failure) plus `Open in browser`, `View source`, and `Retry`.
- **Mobile & iPad (`MobileProjectHtmlView` & `SimpleMediaPreviewModal`)**: Frame 1 renders immediately with Layer 2A adaptively compressed images; when Layer 2B `deferredAssets` exist, displays a calm L1 hydration progress strip (`Loading local assets N/M`) with retry on transient network failure and zero broken-image flicker.

## 6. Failure Handling

- **Oversized raw HTML (`> 4 MiB` local / `> 2 MiB` remote)**: Shows L2 fallback notice with exact limit, `View source`, and `Open in browser` / `Share`.
- **Missing, blocked, or oversized local asset**: Never breaks rendering; recorded in `skippedAssets` and surfaced in the quiet L1 local-assets rail without revealing host paths.
- **Transient remote asset transfer error**: Already-hydrated assets remain visible; failed items surface a compact `Retry` control in the L1 rail.
- **Legacy remote hosts (without `html-preview-v2`)**: Seamlessly fall back to existing inline `projects.files.renderHtml` / `file.content`.

## 7. Acceptance Criteria

1. Calling `artifactSandbox.registerView` through `createActions` with a `3.5 MiB` HTML payload succeeds without `INVALID_INPUT`; payloads exceeding `4 MiB` display a structured L2 card referencing `4 MiB` (never `"512 KB"`) with `Open in browser` and `View source`.
2. Opening a multi-image local `.html` file containing six `580 KiB–1.65 MiB` PNGs on Desktop Projects renders all 6 images at original resolution via `tidehand-artifact://sandbox/a/<viewId>/...` with `< 20 KiB` IPC payload, live Split editing, and full-image PDF export.
3. Cross-view asset requests, directory traversal, `excludedSubdirs`, sensitive paths, TOCTOU symlink swaps, HTML smuggling under `/a/`, and outbound `fetch`/`XHR` are blocked by protocol validation and per-view CSP.
4. On Remote Desktop, multi-image HTML files render all 6 images via on-demand E2EE chunked downloads with `hostId:principalId:aclVersion`-fenced caching purged on host switch/disconnect/ACL change.
5. On Mobile/iPad, Layer 2A fits standard multi-image HTML into a single `<= 560 KiB` RPC for immediate frame-1 rendering, Layer 2B progressively hydrates overflow assets via chunked E2EE + `Blob` URLs inside `SandboxedWebView` across both Projects and Workspace previews, and native OTA fingerprint files remain completely untouched.
6. All static quality gates (`biome`, `tsc`, `check:i18n`, `check:terminology`, `check:system-skills`, `check:theme`, `check:code-health`, `check:unused`, `check:agent-context`, `check:bundle-budget`) and Desktop/Renderer/Mobile test suites pass.
