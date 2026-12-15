# Remote Image Preview (P0) & Mobile Upload Compression (P1)

## Background & Problem Statement

End-to-end Relay/Remote image transfer currently ships full original bytes for almost all image surfaces:

1. **Downlink bottleneck (Host → Relay → Mobile / Remote Desktop)**:
   - Chat image tiles (1:1 BOT, Group Chat), AI-generated images (`generate_image` and Codex `image_generation`), and Workspace Library images `> 450 KiB` pull the full original file over `remote.transferInit` + `remote.transferPullChunk` (`256 KiB` chunks, Base64 +33% overhead, Relay sliding window concurrency `2`).
   - A typical 3–6 MiB AI-generated PNG or Retina screenshot requires 12–25 encrypted chunks across multiple Relay RTTs just to render a `196×148` or `280px` chat tile.
2. **Uplink bottleneck (Mobile → Relay → Host)**:
   - `apps/mobile/src/features/media/pickerClient.ts` passes hardcoded `quality: 0.72` (camera) / `0.78` (photo library) without bounding pixel dimensions. Modern 12 MP–48 MP phone photos (`4032×3024` or larger) still upload at 2–5 MiB.
   - Screenshots (`screenshotQuickAttach.ts`), native pasted images (`TideHandComposerPaste`), clipboard PNGs, and OS-shared images upload uncompressed originals up to `20 MiB`.
   - Users currently have no way to opt into true original-quality photo uploads (because `ImagePicker` hardcodes `0.72`/`0.78`).

### Architectural Trade-offs

We evaluated two primary approaches for Host-side downlink preview generation and Mobile uplink preprocessing:

- **Dedicated native image pipeline (`sharp`) vs. Electron built-in `nativeImage`**:
  - Adding `sharp` enables WebP output and streaming decode, but introduces platform-specific native binaries into Electron packaging and cross-platform builds.
  - Reusing Electron's built-in `nativeImage` produces bounded JPEG / alpha-preserving PNG previews (`512 / 1024 / 1440` tiers, `<= 450 KiB` inline) with zero additional native dependencies on Host, backed by a content-addressed memory LRU + disk cache and negotiated via `attachment-preview-v1`.
- **Mobile uplink adaptive resizing (`expo-image-manipulator`)**:
  - Bounds camera, library, paste, screenshot, and share image uploads to `2048px` long edge with an `800px` short-edge floor (protecting tall scrolling phone screenshots from becoming illegible), `12 MP` total pixel cap, JPEG `0.8` for photos `> 400 KiB`, PNG-preserving resize for PNG/WebP, HEIC-to-JPEG transcode, GIF/SVG/AVIF skip, `30 MiB` decode guard, strict "keep original if compressed output is not smaller" invariant, and a user-facing **Send original photos** preference.

### Design Principles

1. **Zero-knowledge Relay invariant**: Relay servers (`packages/remote-relay`, `services/relay-cf`) remain strictly opaque ciphertext forwarders. All image encoding occurs exclusively on the Host (downlink preview derivatives) or sending client (uplink preprocessing).
2. **Never destroy originals**: Downlink compression is strictly an opt-in, derived preview representation. Byte-exact originals remain authoritative on Host and are always fetched on "View original", Save to Photos, Share, Export, or Image Annotation burn-in, preserving end-to-end SHA-256 verification.
3. **Zero new native Host dependencies in P0**: Reuse Electron's existing `nativeImage` encoder (`src/main/desktop/electron-image-encoder.ts`) instead of adding `sharp`, keeping desktop packaging, cross-platform builds, and headless server fallback simple.
4. **OTA-friendly phasing**: P0 requires zero new native Mobile modules and can ship immediately (including via Mobile OTA). P1 introduces `expo-image-manipulator` on Mobile with graceful runtime fallback when running on older native binaries, taking full effect on the next local native iOS/Android build.

---

## P0 Design: Downlink On-Demand Image Preview (`attachment-preview-v1`)

### 1. Protocol Capability & Action Contract

- **Capability constant** (`packages/remote-protocol/src/types.ts`):
  - Add `export const ATTACHMENT_PREVIEW_CAPABILITY = 'attachment-preview-v1';`.
  - Advertise in:
    - Host: `src/main/remote/gateway.ts` (`SUPPORTED_CAPABILITIES`)
    - Desktop Remote Client: `src/main/remote-client/capabilities.ts` (`DESKTOP_REMOTE_CAPABILITY_LIST`)
    - Mobile Client: `apps/mobile/src/transport/connectHost.ts` (`MOBILE_REMOTE_CAPABILITIES`)
- **Action contract** (`packages/remote-protocol/src/action-contracts.ts`):
  - Register `'remote.attachmentPreview': capRead(ATTACHMENT_PREVIEW_CAPABILITY, { coalescable: true })`.
- **Projector binary bypass** (`src/main/remote/projector.ts`):
  - Add `'remote.attachmentPreview'` alongside `'remote.transferPullChunk'`, `'remote.workspaceReadImage'`, `'avatars.get'`, and `'avatars.upload'` so free-text/path redaction never mutates `base64`.

### 2. RPC Schema: `remote.attachmentPreview`

#### Request Input

```ts
export interface RemoteAttachmentPreviewInput {
  /** Target source kind; defaults to 'attachment'. */
  kind?: 'attachment' | 'artifact';
  /** Required when kind === 'attachment'. */
  attachmentId?: string;
  /** Optional owner scoping check for attachments. */
  owner?: { kind: 'bot' | 'flow'; id: string };
  /** Required when kind === 'artifact'. */
  runId?: string;
  /** Required when kind === 'artifact'. */
  artifactId?: string;
  /**
   * Requested maximum long edge in pixels.
   * Host buckets to discrete tiers (`512 | 1024 | 1440`) for high cache hit rates.
   * Defaults to `1024`.
   */
  maxEdge?: number;
}
```

#### Response Payload

```ts
export interface RemoteAttachmentPreviewResult {
  name: string;
  mimeType: string;
  /** Byte length of the returned inline payload (or 0 when reason === 'TRANSFER_REQUIRED'). */
  bytes: number;
  /** Byte length of the authoritative original file on Host. */
  originalBytes: number;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  /** True if returned bytes are a downscaled/re-encoded preview; false if original bytes are returned verbatim. */
  preview: boolean;
  /** True when the client may pull the byte-exact original via `remote.transferInit` (`direction: 'download'`). */
  fullAvailable: boolean;
  /** Present when payload fits within the 450 KiB inline frame budget. */
  base64?: string;
  /** Set when no inline payload is returned so clients fall back cleanly to chunked download. */
  reason?: 'TRANSFER_REQUIRED' | 'UNSUPPORTED_FORMAT' | 'ENCODER_UNAVAILABLE' | 'SOURCE_TOO_LARGE';
}
```

### 3. Host Preview Engine & Caching (`src/main/remote/attachment-preview.ts`)

#### Constants & Tier Bucketing

| Parameter                                            | Value                       | Rationale                                                                                                                      |
| ---------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `PREVIEW_INLINE_MAX_BYTES`                           | `450 * 1024` (450 KiB)      | Matches `MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES`; Base64 (~600 KiB) fits comfortably under `MAX_FRAME_BYTES` (1 MiB) in 1 RTT |
| `PREVIEW_SMALL_PASSTHROUGH_BYTES`                    | `256 * 1024` (256 KiB)      | Small images already transfer in 1 frame; skip CPU re-encoding when dimensions also fit `tierEdge`                             |
| `PREVIEW_EDGE_TIERS`                                 | `[512, 1024, 1440]`         | Quantize requested `maxEdge` (`<= 512 -> 512`, `<= 1024 -> 1024`, else `1440`) to maximize cache hit ratio across surfaces     |
| `PREVIEW_PASS1_JPEG_QUALITY`                         | `82`                        | Crisp visual quality for chat tiles and library cards                                                                          |
| `PREVIEW_PASS2_EDGE_CAP`                             | `768`                       | Fallback edge when Pass 1 still exceeds `450 KiB`                                                                              |
| `PREVIEW_PASS2_JPEG_QUALITY`                         | `70`                        | Fallback JPEG quality when Pass 1 still exceeds `450 KiB`                                                                      |
| `PREVIEW_MAX_SOURCE_BYTES`                           | `48 * 1024 * 1024` (48 MiB) | Guards memory while accommodating large camera/ProRAW exports                                                                  |
| `PREVIEW_MAX_SOURCE_PIXELS`                          | `64_000_000` (64 MP)        | Protects against image decompression bombs                                                                                     |
| `PREVIEW_RENDER_TIMEOUT_MS`                          | `5_000`                     | Prevents slow decodes from stalling RPCs; falls back to `TRANSFER_REQUIRED`                                                    |
| `PREVIEW_MAX_CONCURRENT_ENCODES`                     | `2`                         | Bounded worker semaphore preventing Electron main-thread starvation on multi-image bursts                                      |
| `PREVIEW_MEMORY_CACHE_MAX_ENTRIES` / `BYTES` / `TTL` | `32` / `16 MiB` / `5 min`   | Zero-disk-I/O hot hits for active conversations                                                                                |
| `PREVIEW_DISK_CACHE_MAX_BYTES` / `MAX_AGE`           | `256 MiB` / `30 days`       | Content-addressed disk cache under `<dataRoot>/cache/attachment-previews/`                                                     |

#### Encoding & Format Rules

Extend `ImageEncoderAdapter` (`src/main/platform/image-encoder.ts` & `src/main/desktop/electron-image-encoder.ts`) with an optional `encodePreview(raw, options)` method (graceful fallback to existing `resizeAndEncode` if omitted):

1. **Format sniffing & skip rules**:
   - Non-image MIME/format → return `{ preview: false, fullAvailable: true, reason: 'UNSUPPORTED_FORMAT', ... }`.
   - `image/svg+xml`, `image/gif`, `image/avif`, or animated WebP (detected via RIFF `ANIM`/`ANMF` chunk inspection) → never rasterize or flatten animation:
     - If `originalBytes <= 450 KiB`: return original verbatim (`preview: false`).
     - Otherwise: return `{ preview: false, fullAvailable: true, reason: 'TRANSFER_REQUIRED', ... }`.
   - `originalBytes > 48 MiB` or `originalWidth * originalHeight > 64_000_000` → return `reason: 'SOURCE_TOO_LARGE'` with `fullAvailable: originalBytes <= 50 MiB`.
2. **Small-image fast path**:
   - If `originalBytes <= 256 KiB` AND `(originalWidth && originalHeight && Math.max(originalWidth, originalHeight) <= tierEdge)`: return original verbatim (`preview: false`, zero re-encode).
3. **Raster encoding via Electron `nativeImage`**:
   - Decode via `nativeImage.createFromBuffer(raw)`. Resize only when `Math.max(w, h) > tierEdge` (never upscale), preserving aspect ratio (`quality: 'good'`).
   - **Alpha preservation**: When source is `image/png` (or static `image/webp`) and `hasTransparentPixels(resized.toBitmap())` is true (checking alpha byte `< 255`), encode with `resized.toPNG()`; otherwise encode with `resized.toJPEG(quality)`.
   - **Two-pass 450 KiB fit**:
     - Pass 1: `maxLongEdgePx = tierEdge`, `quality = 82` (or PNG if transparent).
     - Pass 2 (if Pass 1 `> 450 KiB`): retry `maxLongEdgePx = Math.min(tierEdge, 768)`, `quality = 70` (or resized PNG if transparent).
   - **Strict size-win invariant**: Accept the encoded preview ONLY if `encoded.bytes.byteLength > 0 && encoded.bytes.byteLength < originalBytes && encoded.bytes.byteLength <= 450 KiB`.
   - If encoding fails, times out (`5s`), encoder is absent (headless Host), or output cannot fit `<= 450 KiB`:
     - If `originalBytes <= 450 KiB`, return original verbatim (`preview: false`).
     - Otherwise return `{ preview: false, fullAvailable: true, reason: 'TRANSFER_REQUIRED', ... }`.
4. **Concurrency & Cache Isolation**:
   - Single-flight deduplication keyed by `v1:${tierEdge}:${sha256}` so simultaneous fetches for the same attachment across multiple devices or UI mounts execute only one encode.
   - Disk cache path `<dataRoot>/cache/attachment-previews/v1-${tierEdge}-${sha256}.${ext}` written atomically (`.tmp` → `rename`, `0o600` file / `0o700` dir) and pruned opportunistically every 64 writes.
   - Source-passthrough negative marker (`v1-${tierEdge}-${sha256}.src`) avoids re-attempting unshrinkable images.

### 4. Host ACL Enforcement (M18 Default-Deny)

- Add `'remote.attachmentPreview'` to `RPC_ACL_POLICIES` (`src/main/remote/acl/rpc-policies.ts`) using a shared helper extracted from `evalTransferInitPolicy` (`src/main/remote/acl/rpc-policy-evaluators.ts`):
  - Requires `policy.capabilities.artifactDownload === true`.
  - For `kind === 'attachment'` (default): runs the exact same run/flow/group/bot/session/uploader-principal checks as `remote.transferInit` (`direction: 'download', kind: 'attachment'`). Unauthorized or missing IDs uniformly return `ATTACHMENT_NOT_FOUND`.
  - For `kind === 'artifact'`: checks `resolveRunAccess(ctx.store, policy, run).readable`. Unauthorized or missing runs return `RUN_NOT_FOUND`.
- ACL evaluation ALWAYS runs before touching the preview cache or filesystem.
- Update `src/main/remote/acl-completeness.test.ts` and `src/main/remote/acl/acl-ratchet.test.ts`.

### 5. Client Interactions & Progressive Upgrade (Desktop + Mobile)

#### Desktop Remote Client

- **`attachments.read` bridge (`src/main/desktop/remote-action-bridge.ts`)**:
  - Accept optional `variant?: 'preview' | 'full'` (default `'full'`).
  - When `variant === 'preview'` and the connected remote Host negotiated `attachment-preview-v1`:
    1. Call `remote.attachmentPreview` (`kind: 'attachment'`, `attachmentId`, `owner`, `maxEdge: input.maxEdge ?? 1024`).
    2. If `base64` is returned, respond with `{ meta, base64, dataUrl, preview: res.preview, fullAvailable: res.fullAvailable }`.
    3. If `reason === 'TRANSFER_REQUIRED'` (or older Host without `attachment-preview-v1`), transparently fall back to `downloadAttachmentFromRemoteHost`.
  - When `variant === 'full'` (or omitted): always pull byte-exact original via `downloadAttachmentFromRemoteHost`.
- **Surfaces**:
  - `src/renderer/shared/execution/MessageAttachmentGallery.tsx`: passes `variant: 'preview'` for inline chat image tiles (1:1 BOT & Group Chat). Local Host ignores `variant` and serves direct local reads with zero overhead.
  - `src/renderer/shared/execution/AttachmentPreviewModal.tsx`: opens full preview using `variant: 'full'` (ensuring crisp zoom, Export, and `burnAnnotationsToPng` always operate on byte-exact originals).
  - `src/renderer/features/library/LibraryGridCard.tsx` + `remote-action-bridge.ts` (`library.preview`): when `library.preview` returns `reason: 'TRANSFER_REQUIRED'` for an image and `input.thumbnail === true` (grid card) or initial inspector preview, call `remote.attachmentPreview` (`maxEdge: 512` for grid card, `1024` for inspector) before falling back to full chunked download; Export (`library.revealOrOpen`) always downloads the original.

#### Mobile Client (`apps/mobile/src/`)

- **Transport & Cache Separation**:
  - Add `fetchAttachmentPreview(client, params)` in `apps/mobile/src/features/files/diffAndFilesStore.ts` and expose `downloadAttachmentPreview` from `useFilesAndBotLifecycleActions.ts`.
  - Store preview files separately from originals inside `getHostArtifactsDir(hostId)`:
    - Preview file: `att-prev-<tier>-<attachmentId>.<ext>`
    - Original file: `att-<attachmentId>-<safeName>` (existing path, unchanged)
  - **Original-always-wins cache rule**: Before requesting a preview, check whether the original file already exists in local cache (e.g., freshly uploaded by this device or previously viewed in full quality). If present, return the original URI immediately with `isPreview: false`.
- **Chat Tiles, Group Chat & AI Image Generation**:
  - `useBotChatResourceActions.ts`, `useGroupAttachmentPreview.ts`, and `MobileImageGenerationBlock.tsx`:
    - When Host supports `attachment-preview-v1`, resolve inline tile images via `downloadAttachmentPreview` (`maxEdge: 1024`) first, falling back to `downloadAttachmentChunked` only on `TRANSFER_REQUIRED` or legacy Host.
- **Full-Screen Lightbox (`MobileImageLightbox.tsx`) & Save/Share**:
  - Extend `MobileGalleryImageItem` with optional:
    - `isPreview?: boolean`
    - `originalBytes?: number`
    - `resolveOriginalUri?: () => Promise<string | undefined>`
  - Opening the lightbox displays the already-cached preview URI immediately (zero blank wait).
  - When `isPreview === true` and `resolveOriginalUri` is provided, render a quiet, restrained pill button in the bottom lightbox bar (`View original · 4.2 MB` / `查看原图 · 4.2 MB`, using neutral translucent glass styling matching existing lightbox controls). Tapping it fetches the byte-exact original via `downloadAttachmentChunked` with inline progress, swaps the rendered image smoothly, and removes the pill.
  - **Mandatory original upgrade on Save & Share**: Tapping "Save to Photos" or "Share" while `isPreview === true` automatically invokes `resolveOriginalUri()` first (showing a brief loading indicator on the action button) and saves/shares the original bytes — never silently saving a downscaled preview.
- **Mobile Library (`LibraryDetailModal.tsx`)**:
  - When `library.preview` returns `reason: 'TRANSFER_REQUIRED'` for an image and Host supports `attachment-preview-v1`, fetch `remote.attachmentPreview` (`maxEdge: 1024`) for instant inline preview, and wire `resolveOriginalUri` so lightbox "View original", Save, and Share fetch the full original via `downloadBinaryToLocal`.

---

## P1 Design: Mobile Uplink Image Preprocessing & Full-Quality Toggle

### 1. Native Dependency & Graceful Fallback

- Add `expo-image-manipulator` (`~13.1.x`, matching Expo SDK `~53.0.0`) to `apps/mobile/package.json`.
- Dynamically import `expo-image-manipulator` behind a cached capability probe (`isImageManipulatorAvailable()`):
  - **New native build (module present)**: `ImagePicker` uses `quality: 1` (preventing double JPEG compression) and delegates all resizing/compression to the unified `preprocessMobileImageForUpload()` pipeline.
  - **Legacy OTA binary (module absent)**: Gracefully falls back to existing `ImagePicker` quality (`0.72` camera / `0.78` library) when `fullQuality === false`, or `quality: 1` when `fullQuality === true`, without crashing.

### 2. Pure Dimension Planner & Preprocessing Rules

Create two cohesive, unit-testable modules in `apps/mobile/src/features/media/`:

1. **`uploadImageResize.ts`** (pure math, zero native imports):
   - `UPLOAD_IMAGE_MAX_LONG_EDGE = 2048` px
   - `UPLOAD_IMAGE_MIN_SHORT_EDGE = 800` px (protects tall scrolling phone screenshots such as `1170×8000` from shrinking below `800px` wide)
   - `UPLOAD_IMAGE_MAX_PIXELS = 12_000_000` (12 MP ceiling)
   - `UPLOAD_IMAGE_HARD_MAX_LONG_EDGE = 16_384` px (GPU texture safety limit)
   - `planUploadImageResize(width, height)` returns `{ width, height, longEdge } | null` (returns `null` when image already satisfies `longEdge <= 2048 && totalPixels <= 12_000_000`).

2. **`uploadImagePreprocess.ts`**:
   - Constants:
     - `MOBILE_UPLOAD_JPEG_QUALITY = 0.8`
     - `MOBILE_UPLOAD_HEIC_JPEG_QUALITY = 0.85`
     - `MOBILE_UPLOAD_SKIP_BYTES = 400 * 1024` (400 KiB)
     - `MOBILE_PREPROCESS_MAX_SOURCE_BYTES = 30 * 1024 * 1024` (30 MiB decode memory guard)
   - **Decision Matrix (`planMobileImageUploadPreprocess`)**:

| Input Condition                                       | Action                          | Output Format & Quality                                                                                                                                                    |
| ----------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User preference `fullQuality === true`                | **Skip**                        | Original bytes unchanged                                                                                                                                                   |
| Source is Document Picker (`Files`)                   | **Skip**                        | Original bytes unchanged (explicit raw file transfer)                                                                                                                      |
| Non-image, `image/gif`, `image/svg+xml`, `image/avif` | **Skip**                        | Original bytes unchanged (preserve animation/vector)                                                                                                                       |
| File size `> 30 MiB` or size unreadable (`<= 0`)      | **Skip (fail-closed)**          | Original bytes (subject to 20 MiB upload cap)                                                                                                                              |
| `image/heic` / `image/heif` (any size)                | **Transcode + optional resize** | `image/jpeg`, `quality: 0.85`, resize if `planUploadImageResize` returns target (improves cross-platform & AI provider compatibility)                                      |
| `image/png` or `image/webp`                           | **Resize only if oversized**    | If `planUploadImageResize` is `null` → **Skip**; otherwise resize and keep lossless `image/png` (`compress: 1`) so text/code screenshots stay sharp and alpha is preserved |
| `image/jpeg` (and other raster photos)                | **Resize and/or re-encode**     | If `!needsResize && size <= 400 KiB` → **Skip**; otherwise apply `resize` (if needed) + `image/jpeg`, `quality: 0.8`                                                       |

- **Strict size-win & cleanup invariants**:
  - After encoding to a temporary cache URI, stat the output file size.
  - Keep the processed output ONLY when `outputBytes > 0 && outputBytes < originalBytes` (except mandatory HEIC → JPEG transcode when `originalBytes > 0`, where JPEG is kept as long as `outputBytes <= 20 MiB`).
  - If output is not smaller or any native error occurs, delete the temp file immediately and return the original asset unchanged.
  - Always call `.release()` on `ImageManipulator` context/image objects in `finally` blocks to prevent native iOS/Android bitmap memory leaks.
  - Clean up generated temporary preprocess files after upload completes, aborts, or composer resets (matching `cleanupPastedTempUri` lifecycle).

### 3. Entry-Point Coverage on Mobile

Wire `preprocessMobileImageForUpload` into all photo/media attachment pipelines:

- **1:1 BOT Chat** (`apps/mobile/src/features/bots/useBotAttachmentMedia.ts`): Camera, Photo Library, Screenshot Quick-Attach, Native Paste (`TideHandComposerPaste`), Clipboard Image, OS Incoming Share. (Excludes `selectDocumentFile`.)
- **Flow Run Input Sheet** (`apps/mobile/src/components/FlowRunInputSheet.tsx`): image fields picked via `selectPhotoFromLibrary`.
- **Schedule Editor Modal** (`apps/mobile/src/components/ScheduleEditorModal.tsx`): image fields picked via `selectPhotoFromLibrary`.
- **Desktop Remote Client**: Remains original-by-default (no silent quality degradation for desktop design assets or HiDPI screenshots).

### 4. User Preference: "Send Original Images" (`fullQuality`)

- **Preference Store** (`apps/mobile/src/features/media/uploadImagePreferences.ts`):
  - Persisted via `expo-secure-store` (or MMKV/SecureStore matching `screenshotQuickAttach.ts` pattern: key `tidehand.mobile.upload_full_quality.v1`, default `false`).
  - Exposes `useUploadFullQualityEnabled()`, `getUploadFullQualityEnabled()`, `setUploadFullQualityEnabled(enabled)`, `hydrateUploadFullQualityPreference()`.
- **Settings UI** (`apps/mobile/src/features/settings/sections/DeviceCapabilitiesSectionContent.tsx`):
  - Add a clean single-row `CompactSwitch` in the Media/Composer group (right beside "Screenshot Quick-Attach"), adhering strictly to `AGENTS.md` minimalism (no explanatory paragraph bloat, clean short title + localized concise label):
    - EN: `Send original photos` (default Off)
    - ZH: `发送原图` (default 关闭)
  - Hydrate on app startup alongside `hydrateScreenshotQuickAttachPreference()`.
- **i18n, System Skills & Product Catalog Sync**:
  - Add localized keys in `packages/i18n/src/catalogs/{en,zh-CN}/mobile/` (for `Send original photos`, `View original`, loading/failed states).
  - Update `resources/system-skills/` (with a new monotonic `_versions/*.md` record) and `src/main/capabilities/product-catalog.ts` documenting the new Mobile "Send original photos" setting and progressive remote image preview behavior; verify with `pnpm check:system-skills`.

---

## Impact, Failure Handling & Security

1. **Backwards Compatibility**:
   - **New Client + Legacy Host** (lacks `attachment-preview-v1`): Clients check `hostCapabilities.has('attachment-preview-v1')` and automatically use existing `downloadAttachmentChunked` / `downloadAttachmentFromRemoteHost` with zero extra RPC failures.
   - **Legacy Client + New Host**: Existing `remote.transferInit` / `remote.transferPullChunk` and `library.preview` contracts are untouched.
   - **Older Mobile Native Binary + P1 OTA JS**: Dynamic import guard detects missing `expo-image-manipulator` and falls back to `ImagePicker` quality (`0.72`/`0.78` when `fullQuality === false`, `1.0` when `fullQuality === true`).
2. **Failure Handling**:
   - Host preview decode errors, corrupt images, headless no-op encoder, or 5s timeout never fail image viewing: Host returns `{ preview: false, fullAvailable: true, reason: 'TRANSFER_REQUIRED' }` (or original if `<= 450 KiB`), and clients automatically fall back to chunked original download.
   - Mobile uplink preprocessing errors or oversized `> 30 MiB` inputs fail open to original bytes (enforced by existing `20 MiB` upload cap) and clean up any partial temporary files.
3. **Security & Privacy Invariants**:
   - `remote.attachmentPreview` enforces identical M18 Default-Deny ACL rules as `remote.transferInit` (`direction: 'download'`) before any cache read or disk access; unauthorized callers receive `ATTACHMENT_NOT_FOUND` / `RUN_NOT_FOUND` without leaking existence.
   - Preview disk cache lives strictly under `<dataRoot>/cache/attachment-previews/` with `0o700` directory and `0o600` file permissions, keyed by cryptographic SHA-256 content hash (no raw filenames or user paths).
   - Removing a host or wiping offline media cache on Mobile clears both `att-prev-*` and `att-*` caches cleanly.

---

## Rollout Plan

1. **Phase 1 (P0 — Downlink Preview, OTA-compatible)**:
   - Protocol capability & action contract (`packages/remote-protocol`).
   - Host encoder alpha-preserving preview + disk/memory cache + `remote.attachmentPreview` handler + M18 ACL (`src/main/`).
   - Desktop remote bridge (`attachments.read` `variant: 'preview'`, `MessageAttachmentGallery`, `LibraryGridCard`).
   - Mobile preview fetcher, dual cache (`att-prev-*` vs `att-*`), `MobileImageLightbox` "View original" + auto-original Save/Share, `MobileImageGenerationBlock`, and `LibraryDetailModal`.
2. **Phase 2 (P1 — Mobile Uplink Preprocessing & Setting, Native Build)**:
   - Install `expo-image-manipulator` in `apps/mobile/package.json`.
   - Implement `uploadImageResize.ts`, `uploadImagePreprocess.ts`, and `uploadImagePreferences.ts`.
   - Wire into Mobile composer, Flow run inputs, Schedule editor, and Settings UI + i18n + System Skills / Product Catalog sync.
   - Local iOS/Android native build verification.

---

## Acceptance Criteria

### P0 Acceptance Criteria

1. **Protocol & ACL tests**:
   - `attachment-preview-v1` is negotiated between Host, Desktop Remote Client, and Mobile Client.
   - `remote.attachmentPreview` enforces M18 Default-Deny ACL identically to `remote.transferInit` (blocks non-owners without `artifactDownload`, blocks cross-session/cross-principal/ungranted BOT/Group/Flow attachments with `ATTACHMENT_NOT_FOUND`, passes `acl-completeness.test.ts` and `acl-ratchet.test.ts`).
2. **Host preview engine unit tests**:
   - Small images (`<= 256 KiB` & within `tierEdge`) pass through verbatim (`preview: false`).
   - Large opaque PNG/JPEG (`> 450 KiB`) downscales to `<= 450 KiB` JPEG (`preview: true`, `bytes < originalBytes`), with Pass 2 fallback (`768px / q70`) when Pass 1 exceeds `450 KiB`.
   - Transparent PNG preserves alpha channel as resized PNG instead of flattening to opaque JPEG.
   - SVG, GIF, AVIF, and animated WebP are never flattened (verbatim if `<= 450 KiB`, else `reason: 'TRANSFER_REQUIRED'`).
   - Headless/no-op encoder and timeout cleanly return `reason: 'TRANSFER_REQUIRED'` (`fullAvailable: true`).
   - Single-flight deduplication and disk/memory cache hit without re-encoding; cache pruning respects max byte/age bounds.
3. **Desktop & Mobile client integration tests**:
   - Chat tiles and AI-generated images over Remote fetch `remote.attachmentPreview` (1 RTT) when Host supports `attachment-preview-v1`, and fall back to chunked original download on `TRANSFER_REQUIRED` or legacy Host.
   - If the original is already cached locally on Mobile, no preview RPC is issued.
   - Opening Mobile Lightbox displays preview immediately with a "View original" pill; tapping "View original", "Save", or "Share" fetches and uses the byte-exact original.
   - Desktop `AttachmentPreviewModal` (zoom, export, annotation burn-in) always uses byte-exact original bytes.

### P1 Acceptance Criteria

4. **Pure planner & preprocessing unit tests**:
   - `planUploadImageResize` caps standard 4:3 / 16:9 photos at `2048px` long edge, keeps tall scrolling screenshots (`1170×8000`) at `>= 800px` short edge within `12 MP`, and returns `null` when already within limits.
   - `preprocessMobileImageForUpload` skips GIF/SVG/AVIF, skips `> 30 MiB` fail-closed, skips PNG/WebP that don't need resize, preserves PNG when resizing screenshots, transcodes HEIC to JPEG (`0.85`), compresses large JPEG (`> 400 KiB`) at `0.8`, reverts to original if output is not smaller, releases native handles, and cleans up temp files.
   - Enabling `fullQuality` bypasses both `ImagePicker` compression (`quality: 1`) and `preprocessMobileImageForUpload`.
   - Missing `expo-image-manipulator` native module falls back cleanly without throwing.
   - Document Picker (`Files`) bypasses image preprocessing and uploads byte-exact files.
5. **Catalog & Full Build Checks**:
   - `pnpm check:system-skills`, `pnpm check`, `pnpm --filter @tidehand/mobile typecheck`, and `pnpm --filter @tidehand/mobile test` all pass with zero errors.
