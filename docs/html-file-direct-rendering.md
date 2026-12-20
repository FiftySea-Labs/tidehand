# Direct HTML File Rendering Across Projects and Workspace Files

## 1. Background & Problem Statement

AI models frequently generate standalone or multi-file `.html` / `.htm` outputs (dashboards, interactive visualizations, slide decks, formatted reports, calculators, and prototypes) directly inside TideHand Projects and BOT Workspaces.

Previously, TideHand already provided zero-egress HTML sandboxing for chat `render_html_preview` blocks, chat attachments, and Library previews, but opening `.html` / `.htm` files directly in Projects and remote Workspaces had several gaps:

1. **Projects Desktop**: `.html` and `.htm` are classified as `tier: 'editable'` in `src/main/policy/project-scope.ts`, so `ProjectFileStage` routed them into `ProjectEditableDocView`, which fell back to raw `<pre>` source text whenever `isMarkdownFile` was `false`. The HTML branch inside `ProjectRichPreview` was unreachable for editable HTML files.
2. **Projects Mobile & iPad**: `MobileProjectFileViewer` hit the same `tier === 'editable'` branch and fell through to unstyled plain `<Text>` because `.html`/`.htm` were neither Markdown nor in `CODE_EXTS`. Even the unreachable fallback in `MobileProjectRichPreview` disabled JavaScript (`javaScriptEnabled={false}`) and omitted theme CSS injection.
3. **BOT Workspace Files (Remote Desktop & Modal Chrome)**: `WorkspaceFilePreviewModal` classified remote `.html`/`.htm` files as `'text'` instead of `'html'`, and local HTML previews embedded a card-framed `HtmlArtifactFrame` (with its own header and `720px` height cap) inside a modal that already had its own `Preview / Edit` controls.
4. **Shared HTML File Rendering Limits**:
   - `MAX_ARTIFACT_BYTES` (`512 KB`) in `src/main/desktop/artifact-sandbox.ts` was smaller than `readProjectFile` (`2 MiB` local / `1 MiB` remote), causing rich AI-generated HTML reports to fail with `ARTIFACT_TOO_LARGE`.
   - Because sandboxed iframes intentionally omit `allow-same-origin` (`sandbox="allow-scripts allow-forms"`), relative local references (`./styles.css`, `./app.js`, `./assets/chart.png`) could not load inside the opaque (`null`) iframe origin.
   - When AI-generated HTML referenced external CDNs (e.g. Tailwind CDN, Chart.js, Google Fonts), the zero-egress CSP blocked them silently without surfacing an explanation, a one-click browser escape hatch, or an ephemeral per-file opt-in.
   - Projects toolbar PDF export (`projects.files.exportPdf`) only formatted Markdown files and did not support direct `.html`/`.htm` export.

## 2. Scope & Confirmed Product Decisions

- **In scope**:
  - Direct rendered preview + source editing + side-by-side Split live preview for `.html` / `.htm` files in **Projects** (Desktop, Mobile, iPad, and Remote hosts).
  - Fixed remote detection and frameless stage rendering in **BOT Workspace Files** (`WorkspaceFilePreviewModal`).
  - Host-side bounded relative asset inlining (`./style.css`, `./app.js`, `./img.png`, CSS `url(...)`) working identically across Local Desktop, Remote Desktop, and Mobile/iPad without relaxing iframe sandbox origin isolation.
  - Default **Zero-Egress** CSP with quiet L1 external-resource detection bar, one-click external browser / share escape hatch, and an **ephemeral per-file** "Allow external static assets" toggle (never persisted; resets on file switch or unmount).
  - Projects toolbar **Export PDF** for `.html` / `.htm` files on Local Desktop (reusing Electron's offscreen PDF renderer with bundled zero-egress HTML).
  - Upgraded artifact sandbox capacity (`4 MiB` per view, `32 MiB` total FIFO memory cap) and aligned file preview text caps (`2 MiB` local / `1 MiB` remote for HTML).
- **Out of scope / unchanged**:
  - Inline chat Markdown ` ```html ` fenced blocks keep their existing default-source behavior; ` ```html-preview ` continues defaulting to preview.

## 3. Security Model

### 3.1 Default Zero-Egress Sandbox (Unchanged Invariant)

- Desktop iframes continue serving from isolated `tidehand-artifact://sandbox/<id>.html` with `sandbox="allow-scripts allow-forms"`, `referrerpolicy="no-referrer"`, HTTP `Content-Security-Policy: ARTIFACT_SANDBOX_CSP`, and prepended `DEVICE_SURFACE_GUARD_SCRIPT`.
- Mobile WebViews continue using `SandboxedWebView` with `originWhitelist={['about:blank', 'data:*']}`, `domStorageEnabled={false}`, `allowFileAccess={false}`, `mixedContentMode="never"`, `onShouldStartLoadWithRequest={isArtifactNavigationAllowed}`, and prepended `buildSandboxedArtifactDocument`.

### 3.2 Ephemeral "Allow External Static Assets" Mode (`allowExternalAssets: true`)

When a user explicitly toggles the per-file switch after seeing the L1 external-resource notice:

- **Strictly ephemeral**: stored only in component memory (`createSignal(false)` / `useState(false)`), immediately reset when navigating to another file, closing the modal, or unmounting. Never persisted in SQLite, settings, or `localStorage`.
- **Bounded CSP (`ARTIFACT_EXTERNAL_ASSETS_CSP`)**:
  - Permits **HTTPS-only** static subresources: `script-src 'unsafe-inline' https:`, `style-src 'unsafe-inline' data: https:`, `img-src data: https:`, `font-src data: https:`, `media-src data: https:`.
  - **Still strictly blocks**: `default-src 'none'`, `connect-src 'none'` (`fetch`/`XHR`/`WebSocket`/`EventSource`/`sendBeacon` remain blocked in both CSP and `ARTIFACT_EGRESS_GUARD_BODY`), `worker-src 'none'`, `frame-src 'none'`, `object-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `webrtc 'block'`, `sandbox="allow-scripts allow-forms"` (no `allow-same-origin`, `allow-top-navigation`, or `allow-popups`), and `Referrer-Policy: no-referrer`.

### 3.3 Bounded Relative Asset Inlining

Implemented in `src/main/domains/projects/html-preview-bundle.ts` (and reused for local workspace HTML files):

- Resolves only relative asset paths (`./`, `../`, bare relative paths) against `dirname(relPath)`; skips `http:`, `https:`, `data:`, `blob:`, `mailto:`, `javascript:`, `#`, and protocol-relative `//`.
- Every resolved path must pass `resolveSafeProjectPath` (or workspace `resolveSafePath`) + `excludedSubdirs` ACL enforcement + `isSensitiveWorkspacePath` + `isSensitiveCredentialPath` + `isZeroFloorProtectedPath`. Out-of-root, symlink-escaped, excluded, or sensitive targets are silently rejected without leaking absolute host paths.
- Supported inline transforms:
  - `<link rel="stylesheet" href="...">` -> `<style data-th-inlined="...">...</style>` (neutralizing `</style` breakout; one-level relative `url(...)` in CSS rewritten to `data:` URIs for allowed image/font types).
  - `<script src="..."></script>` (`.js`/`.mjs` only) -> `<script data-th-inlined="...">...</script>` (neutralizing `</script` breakout).
  - `<img src="...">`, `<source src="...">`, `<video poster="...">` (allowed image/SVG/media MIME types) -> `data:<mime>;base64,...`.
- Hard budgets:
  - Max `32` inlined local assets per document.
  - Max `1 MiB` per individual local asset locally (`380 KiB` for remote callers).
  - Max `4 MiB` total bundled HTML locally (`560 KiB` for remote callers, staying strictly below `gateway.ts`'s `700 KiB` plaintext frame ceiling after JSON escaping and metadata overhead).
- Static external resource detector (`detectExternalHtmlResources`) performs a strict linear `O(N)` two-stage scan across `<script>`, subresource `<link>` rels, `<img>`, `<source>`, `<audio>`, `<video>`, `<iframe>`, `<embed>`, `<image>` (`src`/`href`/`poster`/`srcset`, ignoring `data-*`), and CSS `@import` / `url(...)` inside `<style>` blocks and `style="..."` attributes, returning `{ blockedExternalCount, blockedExternalOrigins }` (deduplicated hostnames, capped at 12).

## 4. API & RPC Contracts

### 4.1 `projects.files.renderHtml`

- **Access**: Added to `PROJECT_READ_ACTIONS` (`project_read` ACL, respecting per-principal `excludedSubdirs`).
- **Input**:

  ```ts
  {
    projectId: string;
    relPath: string;
    draftHtml?: string; // optional unsaved draft for live Split preview
  }
  ```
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
    blockedExternalCount: number;
    blockedExternalOrigins: string[];
  }
  ```

### 4.2 `artifactSandbox.registerView` (Local Desktop IPC)

- **Input**: `{ html: string; themeCss?: string; allowExternalAssets?: boolean }`
- **Behavior**: Registers bounded HTML up to `4 MiB` with `32 MiB` aggregate FIFO eviction (`MAX_STORED_ARTIFACTS = 32`). Each stored view remembers its `csp` header (`ARTIFACT_SANDBOX_CSP` vs `ARTIFACT_EXTERNAL_ASSETS_CSP`) and returns `{ id, url }`.

### 4.3 `projects.files.exportPdf` (Local Desktop IPC)

- Extended to detect `.html` / `.htm` files in `buildProjectExportHtmlFromDisk`: bundles relative local assets via `bundleProjectHtmlPreview` (zero-egress) and renders directly through `createElectronOffscreenRenderer().renderHtmlToPdf({ html, title, pageSize: 'A4', printBackground: true })`.

### 4.4 `workspace.previewFile`

- For `.html` / `.htm` files, runs the same bounded relative-asset inliner scoped to the BOT's authorized workspace root and attaches `blockedExternalCount` / `blockedExternalOrigins` to the preview payload.

## 5. UX & Visual Architecture

### 5.1 Projects Desktop (`ProjectFileStage`)

- `.html` / `.htm` keep `tier: 'editable'` and enter a dedicated `isHtmlFile` workflow:
  - **Toolbar**: `Preview | Split | Source` segmented control (when writable & full-width; `Preview | Source` when read-only or compact), `Reload`, `Export PDF` (local Desktop), plus existing `Mention in chat`, `Reveal in Finder`, `Open in external app`, and `Related conversations`.
  - **Canvas**: Full-width `.project-doc-measure.is-wide`, frameless `HtmlArtifactFrame` (`variant="stage"`), auto-filling stage height (`min-height: 520px`, full-height in Split and Preview).
  - **Split View**: CodeMirror 6 HTML editor on left + debounced (`250ms`) live bundled HTML preview on right.
  - **External Resource Notice**: Calm L1 left-rail bar above the iframe only when `blockedExternalCount > 0`, showing blocked hostnames, an ephemeral `Allow external assets` toggle (`Revert to offline sandbox` when active), and a one-click `Open in browser` button on local Desktop.
  - **Live Hot-Reload**: External/AI edits via `lastFsDelta` automatically refresh `fileQuery` and `htmlRenderQuery` when not dirty.

### 5.2 BOT Workspace Files Desktop (`WorkspaceFilePreviewModal`)

- Remote branch detects `.html` / `.htm` as `previewKind: 'html'` and defaults to `preview`.
- Uses `HtmlArtifactFrame` with `variant="stage"`, removing duplicate card headers and `720px` clipping, and exposes the same ephemeral L1 external-resource bar when external CDNs are detected.

### 5.3 Projects Mobile & iPad (`MobileProjectFileViewer`)

- `.html` / `.htm` files render immediately in `MobileProjectHtmlView`:
  - Full-height `SandboxedWebView` with `javaScriptEnabled={true}`, `buildMobileArtifactThemeCss(theme)`, `enableResizeBridge: true`, and dynamic height adjustment.
  - Calls `projects.files.renderHtml` when supported by host (`supportsV2` / graceful fallback to `file.content` + client-side external URL detection on older hosts or offline cache).
  - Viewer bar provides `Preview / Source` toggle, `Expand` (fullscreen sheet), `Edit` (when writable, with `Preview` draft toggle), and `Share`.
  - Shows matching L1 external-resource bar with ephemeral `Allow external assets` toggle and `Share` action when external CDNs are present.

## 6. Failure Handling

- **Oversized HTML (`> 4 MiB` local / `> 560 KiB` remote bundle)**: Gracefully shows bounded fallback notice with source view & `Open in browser` / `Share` action rather than crashing or hanging the renderer.
- **Missing or blocked local asset**: Silently skipped (recorded in `missingLocalAssets`) without breaking document rendering or disclosing host paths.
- **Older remote host without `projects.files.renderHtml`**: Mobile and Remote Desktop fall back seamlessly to rendering `file.content` directly with client-side external URL detection.
- **External link clicks inside HTML**: Always intercepted via `artifact/open-link` with explicit confirmation bar on Desktop and `isArtifactNavigationAllowed` guard on Mobile.

## 7. Acceptance Criteria

1. Opening any `.html` / `.htm` file in Desktop Projects immediately renders it in a full-width frameless sandboxed stage, with `Preview | Split | Source` switching, CodeMirror 6 HTML editing, live Split preview, `Reload`, and `Export PDF` working cleanly.
2. Opening any `.html` / `.htm` file in Mobile/iPad Projects renders it with interactive JS and host theme variables, supports `Preview / Source / Edit` toggling, and works offline/on older hosts via graceful fallback.
3. Multi-file HTML referencing `./style.css`, `./app.js`, and `./img.png` renders styles, scripts, and images across Desktop, Remote Desktop, and Mobile while blocking path traversal, symlinks, `.env`, and `excludedSubdirs`.
4. HTML referencing external CDNs stays strictly zero-egress by default, displays the L1 notice bar with hostnames, supports one-click external open, and loads HTTPS static assets only after the user enables the ephemeral per-file toggle (automatically resetting on file switch/unmount while keeping `connect-src 'none'` and opaque origin intact).
5. Remote Desktop `WorkspaceFilePreviewModal` renders `.html` / `.htm` files directly without duplicate toolbars.
6. `pnpm check:system-skills`, `pnpm check:i18n`, `pnpm check:terminology`, typecheck, and unit tests all pass.
