# Mobile Video Upload, iOS Picker Modal Race Fix, 50 MiB Remote Upload & Desktop Video Preview

## 1. Background & Root Causes

Real-world iOS usage uncovered four coupled issues across TideHand's mobile attachment picker, error feedback, remote upload ceiling, and desktop video preview pipeline:

1. **Mobile photo library cannot select videos**:
   - `apps/mobile/src/features/media/pickerClient.ts` hardcodes `mediaTypes: ['images']` in `selectPhotosFromLibrary` (and `selectPhotoFromCamera`). iOS `PHPickerViewController` and Android Photo Picker therefore hide all videos.
   - Even if videos were selectable, `selectPhotosFromLibrary` hardcodes `isImage: true`, fallback `.jpg` filename, and `image/jpeg` MIME type, which would route videos into `preprocessMobileImageForUpload` and image thumbnail caching.
   - `useBotAttachmentMedia.ts` calls `readPickedFileBytes(uri)` without first validating file size against the upload ceiling, and `readPickedFileBytes` reads the entire file into Hermes JS heap as a single Base64 string before decoding to `Uint8Array`, risking memory pressure or OOM on large phone videos.
2. **Mobile "Files" picker fails permanently with `Different document picking in progress`**:
   - In `apps/mobile/src/components/bot-chat/BotChatScreenModals.tsx`, `BotAttachSheet` (wrapped in `KeyboardAwareBottomSheet` → `SafeModal` → RN `<Modal animationType="fade">`) wires `onTriggerSlash` and `onTriggerMention` through `queueModalAfterDismiss(...)`, and Flow import modals similarly use `scheduleAfterDismiss(...)`, but `onPickAttachment` is wired directly to `handlePickAndUpload`.
   - `handlePickAndUpload` calls `setShowAttachSheet(false)` and immediately invokes `DocumentPicker.getDocumentAsync(...)` in the same tick while UIKit is still dismissing the `<Modal>` `UIViewController`.
   - In `expo-document-picker`'s iOS module (`DocumentPickerModule.swift`), `pickingContext` is assigned **before** `currentVc.present(documentPickerVC, animated: true)`. When UIKit silently drops the presentation during modal dismissal, neither `didPickDocumentsAt` nor `didCancelPicking` ever fires, permanently leaking `pickingContext != nil`. Every subsequent tap on "Files" throws `PickingInProgressException` (`Different document picking in progress. Await other document picking first`) until the app is force-killed.
3. **Error toast displays a checkmark (`✓`) icon and raw native exception text**:
   - `apps/mobile/app/bots/[botId]/index.tsx` (and `groups/[groupId]/index.tsx`) routes all `flashNotice(text)` calls through `mobileToast.neutral(text)`, whose icon in `MobileToastHost.tsx` is `TONE_ICON.neutral = 'check'`.
   - Picker and upload failures in `useBotAttachmentMedia.ts` call `flashNotice(code)` with raw native error strings instead of using `mobileToast.error(...)` and localized user-friendly error copy.
4. **Remote upload ceiling mismatch (20 MiB vs. 50 MiB) & Desktop video preview gaps**:
   - Local Host storage (`src/shared/attachments.ts`) and remote chunked downloads (`src/main/remote/transfer.ts`) already support **50 MiB** (`MAX_ATTACHMENT_BYTES`), whereas remote uploads (`MAX_REMOTE_UPLOAD_BYTES` / `MOBILE_MAX_UPLOAD_BYTES`) were capped at **20 MiB** — too tight for common short phone videos.
   - `src/main/domains/attachments.ts` (`MIME_BY_EXT`) omits common video extensions (`.mp4`, `.mov`, `.m4v`, `.webm`, `.mkv`, `.ogv`, `.avi`), so Desktop uploads via `attachments.stageFromPath` are stored as `application/octet-stream`.
   - Desktop's `file-preview.ts`, `preview-protocol.ts`, `AttachmentPreviewModal.tsx`, and `LibraryPreviewInspector.tsx` lack a `'video'` preview path, HTTP `Range` (`206 Partial Content`) support on `tidehand-preview://`, and `tidehand-preview:` in `media-src` CSP, so clicking any uploaded video on Desktop shows "unsupported binary preview".

---

## 2. Design & Contracts

### 2.1 Mobile Picker Modal-Dismiss Coordination, Reentrancy Guard & Error Toasts

- **Modal dismiss handoff (`apps/mobile/src/components/bot-chat/BotChatScreenModals.tsx`)**:
  - When `BotAttachSheet` triggers `onPickAttachment(kind)` for any native modal picker or system pasteboard read (`'file'`, `'library'`, `'camera'`, `'clipboard'`), close `BotAttachSheet` (`setShowAttachSheet(false)`) and schedule `onPickAttachment(kind)` via `queueModalAfterDismiss(...)` so UIKit completes `<SafeModal>` dismissal before `UIDocumentPickerViewController`, `PHPickerViewController`, `UIImagePickerController`, or the iOS 16+ system paste permission alert presents.
- **In-flight picker guard (`apps/mobile/src/features/media/pickerClient.ts`)**:
  - Maintain module-level single-flight guards for document picking and media picking so rapid double-taps cannot launch concurrent native pickers.
  - Normalize native `PickingInProgress` errors into a typed error code (`DOCUMENT_PICKER_BUSY`) and keep permission denials typed (`CAMERA_PERMISSION_DENIED`, `PHOTO_PERMISSION_DENIED`).
- **Toast severity & friendly error formatting (`apps/mobile/app/bots/[botId]/index.tsx`, `useBotAttachmentMedia.ts`)**:
  - Extend `flashNotice` with an optional `tone?: MobileToastTone` parameter (`flashNotice(text, tone = 'neutral')`) forwarding to `mobileToast.show(text, { tone })`.
  - Route picker errors, permission denials, oversized attachment rejections, and upload failures to `tone: 'error'` (renders `closeCircle` + danger hairline border) and map known codes (`ATTACHMENT_TOO_LARGE` with dynamic `{maxMb}`, `ATTACHMENT_EMPTY`, `CAMERA_PERMISSION_DENIED`, `PHOTO_PERMISSION_DENIED`, `DOCUMENT_PICKER_BUSY`, `CLIPBOARD_NO_IMAGE`) through localized i18n copy rather than raw native stack messages.

### 2.2 Mobile Photo Library Video Selection, Pre-Read Size Guard & Direct Binary Read

- **Library media picker (`apps/mobile/src/features/media/pickerClient.ts`)**:
  - Keep `selectPhotoFromLibrary()` (used by Flow `image` inputs) and `avatarCache.ts` restricted to `mediaTypes: ['images']`.
  - Add `selectMediaFromLibrary(maxSelection = 4)` (or options parameter on `selectPhotosFromLibrary` with `allowVideos?: boolean`) used by 1:1 BOT chat's Photos tile:
    - Passes `mediaTypes: ['images', 'videos']`.
    - On iOS, sets `videoExportPreset` to `ImagePicker.VideoExportPreset.MediumQuality` when `Send original photos` (`getUploadFullQualityEnabled()`) is off, and `ImagePicker.VideoExportPreset.Passthrough` when enabled, keeping typical iPhone videos compact while letting power users opt into originals.
    - Classifies each asset via `asset.type === 'video'` (falling back to MIME/extension):
      - Video assets get `isImage: false`, `isVideo: true`, accurate MIME (`video/mp4`, `video/quicktime`, etc.), fallback `.mp4` extension, `skipUploadPreprocess: true`, and optional `durationMs`.
      - Image assets preserve existing preprocessing behavior.
- **Zero-Base64 native read & pre-read size validation (`apps/mobile/src/features/media/nativeFileIo.ts`, `pickerClient.ts`, `useBotAttachmentMedia.ts`)**:
  - Add `getLocalFileSize(uri)` and `readLocalFileBytes(uri)` in `nativeFileIo.ts`:
    - `readLocalFileBytes(uri)` prefers `expo-file-system/next`'s `new File(uri).bytes()` (direct native `Uint8Array`, eliminating the ~1.33× Base64 UTF-16 string copy in Hermes), falling back cleanly to `FileSystem.readAsStringAsync(..., Base64)`.
  - In `useBotAttachmentMedia.ts` (`uploadAssetForItem`):
    - Before calling `readPickedFileBytes`, check `asset.fileSize ?? (await getLocalFileSize(prepared.uri))` against `MOBILE_MAX_UPLOAD_BYTES` (`50 MiB`). Reject oversized files immediately with `RemoteProtocolError('ATTACHMENT_TOO_LARGE', { maxBytes: MOBILE_MAX_UPLOAD_BYTES })` without loading them into RAM.
- **Native SHA-256 on mobile upload (`apps/mobile/src/features/media/transferClient.ts`)**:
  - Reuse `computeMobileSha256Hex` (prefers native `expo-crypto`, then `SubtleCrypto`, then `@noble/hashes`) for full-file SHA-256 hashing during upload, avoiding duplicate multi-megabyte buffer copies and JS-thread stalls.

### 2.3 Align Remote Upload Limit to 50 MiB & Host Video MIME Map

- **50 MiB remote upload limit**:
  - Raise `MAX_REMOTE_UPLOAD_BYTES` in `src/main/remote/transfer.ts` from `20 * 1024 * 1024` to `MAX_ATTACHMENT_BYTES` (`50 * 1024 * 1024`).
  - Raise `MOBILE_MAX_UPLOAD_BYTES` in `apps/mobile/src/features/media/transferClient.ts` from `20 * 1024 * 1024` to `50 * 1024 * 1024`.
  - `src/main/remote-client/transfers.ts` imports `MAX_REMOTE_UPLOAD_BYTES`, so Desktop-to-Desktop remote uploads automatically align to `50 MiB`.
  - **Backward compatibility with older Hosts**: If a newer Mobile/Desktop client attempts to upload a `21–50 MiB` file to an older Host still enforcing `20 MiB`, the Host rejects `remote.transferInit` with `ATTACHMENT_TOO_LARGE { maxBytes: 20_971_520 }`, and the client formats the Host's authoritative `maxBytes` into a clear localized message.
  - **External IM channels & native composer paste unchanged**: Telegram/Feishu/Slack/Discord inbound limits remain governed by their external platform caps (e.g., 20 MiB), and native OS clipboard paste (`MAX_PASTED_FILE_BYTES`) intentionally remains capped at 20 MiB while explicit photo/video/file picker uploads support up to 50 MiB.
  - **Host chunk staging**: `createRemoteTransferManager` already spills incoming `256 KiB` chunks to disk (`<stagingDir>/<index>.part`) and commits via `options.stageBuffer` (bypassing Electron IPC Base64 serialization).
- **Host video MIME inference (`src/main/domains/attachments.ts`)**:
  - Add `.mp4` (`video/mp4`), `.m4v` (`video/x-m4v`), `.mov` (`video/quicktime`), `.webm` (`video/webm`), `.mkv` (`video/x-matroska`), `.ogv` (`video/ogg`), and `.avi` (`video/x-msvideo`) to `MIME_BY_EXT`, and treat generic `application/octet-stream` / `binary/octet-stream` as unspecified so extension-based MIME resolution upgrades legacy/OS-generic video uploads cleanly.

### 2.4 Desktop Video Preview & HTTP Range Streaming

- **`tidehand-preview://` Range streaming (`src/main/desktop/preview-protocol.ts`, `src/main/index.ts`, `src/main/desktop/security.ts`)**:
  - Raise `MAX_PREVIEW_PROTOCOL_BYTES` to `MAX_ATTACHMENT_BYTES` (`50 * 1024 * 1024`) and enforce an aggregate `160 MiB` (`MAX_TOTAL_PREVIEW_BUFFER_BYTES`) FIFO buffer budget with SHA-256 deduplication for remote buffers.
  - Allow Chromium-playable video MIME types in `ALLOWED_PREVIEW_MIMES` (`INLINE_PLAYABLE_VIDEO_MIMES`): `video/mp4`, `video/webm`, `video/quicktime`, `video/x-m4v`, `video/ogg`, `video/x-matroska`.
  - Enforce `GET`/`HEAD` (`405 Method Not Allowed` otherwise) and strict RFC 9110 decimal `Range: bytes=<start>-<end>` (`206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, `416 Range Not Satisfiable`, plus concurrent truncation handling). For disk-backed `file` entries, read only the requested slice via `fs/promises` `open()` + `fileHandle.read(...)` instead of loading 50 MiB into RAM on every seek.
  - Register `PREVIEW_SCHEME` with `stream: true` in `src/main/index.ts`.
  - Extend `media-src` in `src/main/desktop/security.ts` (`buildMainWindowCsp`) from `["'self'", 'blob:']` to `["'self'", 'blob:', 'tidehand-preview:']`, preserving zero external network egress.
- **Unified preview classification (`src/main/domains/file-preview.ts`, `src/shared/library.ts`)**:
  - Extend `UnifiedFilePreviewKind` and `LibraryPreviewPayload['previewKind']` with `'video'`.
  - For Chromium-playable video files (`isInlinePlayableVideo(meta.name, meta.mimeType)`):
    - Local non-thumbnail previews `<= 50 MiB` return `{ previewKind: 'video' }` via metadata/stat fast-path without reading 50 MiB synchronously into main-process RAM (streamed via `tidehand-preview://`, zero Base64 over IPC).
    - Remote non-thumbnail previews `<= 50 MiB` return `{ previewKind: 'video', reason: 'TRANSFER_REQUIRED' }` so the Desktop remote bridge downloads the file via E2EE chunks and registers a `tidehand-preview://` buffer URL directly in the local Desktop main process (`previewUrl`), downgrading cleanly to `unsupported` whenever no `previewUrl` can be produced (e.g. remote `ws:*` docs or unsupported containers like `.avi`).
    - Library thumbnails (`thumbnail: true`) keep the existing `video-preview-v1` poster frame flow.
- **Desktop remote bridge (`src/main/desktop/remote-action-bridge.ts`, `src/main/desktop/host-router.ts`)**:
  - In `attachments.read`, `artifacts.read`, and `library.preview` (non-thumbnail), when a remote file is an inline-playable video `<= 50 MiB`, register its downloaded bytes with `registerPreviewBuffer` and return `{ previewKind: 'video', previewUrl: registered.url }`.
- **Desktop UI (`AttachmentPreviewModal.tsx`, `LibraryPreviewInspector.tsx`, `WorkspaceFilePreviewModal.tsx`, `MessageAttachmentGallery.tsx`, `rich-blocks-and-artifacts.css`)**:
  - Render `<video controls preload="metadata" playsinline src={videoPreviewUrl()} class="attachment-video-player" />` inside a calm L2 surface container (zero nested box-in-box clutter) with clean error fallback (`Retry` inside the alert card, alongside header `Show in Finder` / `Save to this Mac` actions), suppressing sidebar video playback while the Library fullscreen modal is open to avoid dual audio tracks.
  - Keep `MessageAttachmentGallery.tsx` rendering video attachments with the semantic video icon and metadata chip (plus play indicator) that opens `AttachmentPreviewModal` directly.

---

## 3. Failure Handling & Security Invariants

- **Zero relaxation of M18 Default-Deny ACL**: All remote uploads (`remote.transferInit`) and downloads continue running through `evalTransferInitPolicy`; `tidehand-preview://` remains strictly opaque-UUID token-gated with 30-minute TTL, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and no external network egress in CSP.
- **Graceful codec/playback fallback**: If Chromium cannot decode a specific video codec (e.g., proprietary AVI/HEVC streams), Desktop displays a calm L2 error fallback with Retry and Show in Finder / Save actions.
- **Oversized video rejection without memory spike**: Mobile checks file size before reading bytes and aborts cleanly with a red error toast showing the exact MB cap.

---

## 4. Acceptance Criteria

- **AC-1 (iOS Document Picker Modal Handoff)**: Tapping "Files" in `BotAttachSheet` waits for `BotAttachSheet`'s `<SafeModal>` `onDismiss` transition before calling `DocumentPicker.getDocumentAsync`, preventing UIKit presentation drops and `PickingInProgressException`; concurrent triggers are blocked by a single-flight guard.
- **AC-2 (Error Toast Semantics)**: Picker/upload errors on Mobile render with `tone: 'error'` (error icon + danger border, never a checkmark) and localized messages instead of raw native exception strings.
- **AC-3 (Mobile Library Video Upload)**: Selecting a video from Mobile Photos (`mediaTypes: ['images', 'videos']`) preserves `isImage: false`, accurate video MIME/extension, bypasses image preprocessing, enforces pre-read `50 MiB` size validation, and uploads cleanly via E2EE chunks.
- **AC-4 (50 MiB Remote Upload Parity)**: Both Host (`MAX_REMOTE_UPLOAD_BYTES`) and clients (`MOBILE_MAX_UPLOAD_BYTES`, Desktop remote client) accept chunked uploads up to `50 MiB` and reject `> 50 MiB` with `ATTACHMENT_TOO_LARGE { maxBytes: 52428800 }`.
- **AC-5 (Host Video MIME & Desktop Video Preview)**: Host `classifyAttachment` resolves `.mp4`/`.mov`/`.m4v`/`.webm`/`.mkv`/`.ogv`/`.avi` to accurate `video/*` MIMEs; `tidehand-preview://` serves video MIMEs up to `50 MiB` with HTTP `206 Partial Content` Range support and `media-src` CSP allowance; Desktop `AttachmentPreviewModal` and `LibraryPreviewInspector` play local and remote video attachments/artifacts/library items cleanly.
