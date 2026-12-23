# Zero-Dep EPUB Support, PDF Sidecar Coordinate Highlights, Per-Project Secondary Lock & P1 Polish

## 1. Zero-Dependency EPUB 2/3 Reader, FTS5 Indexer, `docs_read_epub` & Compile `.epub` Export

### Requirements & Architecture

- **Format Registration**: Register `.epub` (`strategy: 'epub'`) in `src/shared/file-formats.ts`, `application/epub+zip` in `src/main/domains/attachments.ts`, and `previewKind: 'epub'` (`LibraryPreviewEpubData`) in `src/shared/library.ts` and `src/main/domains/file-preview.ts` (avoiding all `projector.ts` `STRIPPED_KEYS`).
- **Bounded Zero-Dep Parser (`src/main/domains/epub-reader.ts`)**:
  - Uses `extractBoundedZip` with `MAX_EPUB_READ_BYTES = 20 MiB`, `maxEntries: 2000`, `maxEntryBytes: 16 MiB`, `maxTotalBytes: 64 MiB`, `maxCompressionRatio: 100`, `rejectUnsafePaths: true`, and selective `selectEntry` skipping embedded fonts/images/audio/video.
  - Inspects `META-INF/encryption.xml`: rejects DRM-encrypted archives with `ENCRYPTED_EPUB_UNSUPPORTED` while allowing standard IDPF (`http://www.idpf.org/2008/embedding`) and Adobe (`http://ns.adobe.com/pdf/enc#RC`) font obfuscation algorithms.
  - Linear O(N) non-backtracking XML/XHTML scanner stripping `<head>`, `<script>`, `<style>`, `<svg>`, comments, and prologs; single-pass XML + HTML named entity decoding (preventing double-unescaping); `redactInlineSecrets` applied to all extracted text.
  - Supports EPUB 3 `nav.xhtml` and EPUB 2 `toc.ncx` table-of-contents extraction mapped to 1-based spine chapters, with bounded SHA-256 LRU caching for instant chapter switching.
- **FTS5 Full-Book Indexing (`src/main/domains/projects/indexer-core.ts`)**:
  - Extracts full-book chapter text (`--- [ch.N] Title ---`) into host-local sidecar `<dataRoot>/projects/<projectId>/sidecars/<sha256>.epub.json` and indexes up to `MAX_FTS_BODY_CHARS = 4 MiB` into `project_file_chunks_fts` (alongside any sibling `*.notes.md`).
- **Built-in Tool (`docs_read_epub`, `src/main/domains/epub-tools.ts`)**:
  - Read-only (`L0_auto`, deferred exposure, spill-eligible) chapter-paginated EPUB reader wired into `office-docs-tools.ts`, `builtin-catalog.ts`, `register-tools.ts`, `tool-filter.ts`, `tool-result-cache.ts`, `tool-effect.ts`, and step labels.
- **Chapter-Paginated Preview**:
  - Extends `projects.files.preview` with optional `chapter?: number` (1-based) and enforces a `420_000` UTF-8 byte ceiling + 300-item TOC cap over Remote/Relay.
  - Wired on Desktop (`ProjectEpubPreview.tsx`, `ProjectRichPreview.tsx`, `ProjectNonEditableStage.tsx`, `ProjectFileStage.tsx`) and Mobile (`MobileProjectRichPreview.tsx`, `projectMediaClient.ts`) with TOC navigation and Prev/Next chapter controls.
- **Pure-JS EPUB 3 Writer (`src/main/domains/epub-writer.ts`) & Compile Export**:
  - Extends `ProjectCompileExportFormat` with `'epub'` across host (`compile-export.ts`, `writing-calendar-handlers.ts`, `local-handlers.ts`), Desktop (`ProjectCompileExportModal.tsx`), and Mobile (`projectV6Client.ts`, `ProjectMobileViews.tsx`).
  - Places `'mimetype'` (`application/epub+zip`, exact 20 bytes) as the very first ZIP entry using STORE (`level: 0`).
  - Renders strict valid XHTML5 from `Marked.lexer` AST, packages safe project-relative images into `OEBPS/images/` respecting `excludedSubdirs` and the 16 MiB image budget, and emits both `OEBPS/nav.xhtml` and `OEBPS/toc.ncx`.

## 2. PDF Sidecar Normalized Coordinate Highlights (`projects-v8`)

- **Host-Only Sidecar (`src/main/domains/projects/pdf-annotations.ts`)**:
  - Stored atomically (`0o600` tmp + rename) at `<dataRoot>/projects/<projectId>/parsed/<sha256>/annotations.json`.
  - Zero writes to the user's project folder (100% compatible with `immutableDirs`), content-addressed by PDF SHA-256 so highlights persist transparently across renames and moves.
  - Caps: `<= 500` annotations per PDF, `<= 64` normalized `[0..1]` rects per highlight, `quote <= 2000` chars, `note <= 4000` chars, 5 Editorial colors (`amber`, `coral`, `sage`, `sky`, `lavender`), total JSON `< 420 KiB`.
  - Optional `syncToCompanionNotes` idempotently inserts or updates `<!-- tidehand:hl:<id> --> ... <!-- /tidehand:hl:<id> -->` blocks in `<pdf>.notes.md`.
- **Protocol `projects-v8`**:
  - `projects.files.pdfAnnotations.list` (`PROJECT_READ_ACTIONS`, `capRead('projects-v8')`)
  - `projects.files.pdfAnnotations.upsert` (`PROJECT_COLLABORATE_ACTIONS`, `capWrite('projects-v8')`)
  - `projects.files.pdfAnnotations.delete` (`PROJECT_COLLABORATE_ACTIONS`, `capWrite('projects-v8')`)
  - All 3 enforce `excludedSubdirs`, registered across `gateway-capabilities.ts`, `connectHost.ts`, `action-contracts.ts`, `rpc-policy-evaluators.ts`, `acl-ratchet.test.ts`, and `governance-r3b-architecture.test.ts`.
- **Cross-Platform UI**:
  - Desktop (`ProjectPdfReader.tsx`, `ProjectPdfPageCanvas.tsx`, `ProjectPdfAnnotationsPanel.tsx`): normalizes `range.getClientRects()` strictly within the anchor page with line-merging (`dy <= 0.004`), adds 5-color swatches to the selection bar, renders `.project-pdf-highlight-layer` (`mix-blend-mode: multiply`), and provides an Outline / Highlights drawer tab to jump, recolor, edit note, sync to `.notes.md`, or delete.
  - Mobile (`pdfWebViewHtml.ts`, `MobilePdfPreview.tsx`, `MobileProjectPdfView.tsx`, `MobileProjectPdfAnnotationsSheet.tsx`): extracts deduplicated/merged normalized rects (`<= 64`) inside `emitSelectionNow()`, supports `__pdfViewerCmd({ type: 'setHighlights', highlights })` preserved across `removeSlotNodes`, handles `highlightTap` to open the Editorial edit/recolor/sync/delete bottom sheet, and exposes 5-color swatches in the selection bar.

## 3. Lightweight Client-Local Per-Project Secondary Lock

- Adds `secondaryLock?: boolean` to `ProjectRecord` and `ProjectManifestV1` (Owner-only field on `projects.update`).
- Desktop: adds `appLock.verifyLocalAuth` in `src/main/desktop/app-lock.ts` (verifying Touch ID / macOS `LAContext` or existing local passcode without locking the whole app). `ProjectPage.tsx` gates locked projects behind `ProjectSecondaryLockGate.tsx` using a session-scoped unlocked set cleared on whole-app lock, manual re-lock, or window close. `ProjectSettingsDrawer.tsx` disables enabling `secondaryLock` unless `hasPasscode || systemAuthAvailable` and provides a direct link to Settings -> General -> App Lock.
- Mobile: `useProjectSecondaryLock.ts` + `MobileProjectLockGate.tsx` authenticate via `LocalAuthentication.authenticateAsync` and automatically clear session unlocks when `AppState` transitions to `background` or whole-app lock engages (preserving active sessions across transient `inactive` transitions such as iPad Split View focus changes and iOS system sheets).

## 4. P1 Minor Polish Items

1. **Localized Built-in Pack Flow Blueprints**: Added `descriptionKey?: SharedStaticKey` to `ScenarioPackFlowBlueprint`, added `nameKey`/`descriptionKey` + `en`/`zh-CN` keys for the 4 built-in `overlayFlows` in `builtins-knowledge.ts`, updated `materializeScenarioPackFlows` to localize built-in pack Flow names via `resolveScenarioPackLabel(locale, ...)` while leaving external imports as plain text, and passed effective host/input `locale` from `projects.create` and `projects.templates.apply`.
2. **Dynamic `documentTemplates` New-File UI**: Replaced hardcoded `thesis` menu/pill items in Desktop `ProjectLeftRail.tsx` and Mobile `MobileProjectSheets.tsx` with dynamic entries from `manifest?.documentTemplates` (retaining backend `'thesis'` compatibility), wired `templateId` & `templateVars` across Mobile `projectClient.ts` → `projectActionTypes.ts` → `useProjectActions.ts` → `useMobileProjectFileEditing.ts` → `app/projects/[projectId]/index.tsx`, and enabled 1-tap empty-filename creation + auto-open for date-based templates such as `{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md`.
