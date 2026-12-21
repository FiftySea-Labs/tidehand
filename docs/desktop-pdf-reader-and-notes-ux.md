# Desktop PDF Reader & Companion Notes UX Redesign

## Problem Statement

Users reading PDFs and taking companion Markdown notes (`*.notes.md`) in Desktop Projects encountered four core usability defects:

1. **Excessive horizontal margins across all PDF view modes (`PDF 原文` / `原文 ↔ 伴生笔记` / `伴生笔记`)**:
   - `ProjectFileStage` excluded `.pdf` files from `wideStage()`, confining the entire PDF reader and split notes container inside `.project-doc-measure { max-width: 760px; margin: 0 auto; }` with outer `padding: 20px 28px 36px` and brittle `height: calc(100vh - 170px)` double scrolling.
   - Switching between the three modes left wide blank gutters on both sides while cramping wide PDFs and wrapping the PDF toolbar onto multiple rows.
2. **Unreadable 50/50 split layout & horizontal clipping in `Fit width` mode**:
   - `.project-pdf-split` split the narrow container equally (`1fr 1fr`), starving the fixed-layout PDF canvas while giving half the screen to short companion notes, with no resize handle and no narrow-stage fallback when side-by-side Project Chat is open.
   - `ProjectPdfReader` clamped `Fit width` scale at `>= 0.5` and did not reactively resize inactive page placeholders when scale changed, causing wide/landscape PDFs to clip on the right edge.
3. **Underpowered "Notes-only" (`伴生笔记`) experience and editing friction**:
   - Notes-only mode rendered inside a nested L2 card without full Project Markdown capabilities (no `[[wiki-link]]` preprocessing, no interactive GFM task checkboxes, no outline TOC, no Live Preview / Source mode switch, no AI selection micro-bar, no one-click `[p.N]` page anchor insertion, no Copy Markdown or Open Standalone Note actions, and a bare-text empty state).
   - Pressing `⌘S` / clicking Save exited edit mode unexpectedly, and clipping a PDF quote while editing companion notes wrote stale disk content and overwrote unsaved edits.
   - Opening a PDF without existing companion notes defaulted to an empty split view instead of unobstructed full-width PDF reading.
4. **Distorted / altered text when selecting text inside a PDF**:
   - `ProjectPdfReader` used `pdfjs-dist@6.5.x` `TextLayer` without setting `--total-scale-factor`, `--scale-round-x/y`, `--text-scale-factor`, `--min-font-size-inv`, or the `font-size` / `transform` / `.markedContent` CSS rules required by PDF.js 6.x.
   - Global `::selection { color: var(--text); }` in `src/renderer/ui/base.css` made the misaligned invisible `TextLayer` spans render in solid foreground color over the canvas during selection, visually altering and doubling the selected characters while misaligning hit-testing.

## Design & Contracts

### 1. Full-Width, Compact-Gutter PDF Stage (All 3 Modes)

- `ProjectFileStage` treats `.pdf` files as full-width full-height stages (`.project-file-body.is-pdf-stage`, `.project-doc-measure.is-wide.is-pdf-stage`) with compact consistent padding (`10px 14px 14px`) and `overflow: hidden` so the stage fills 100% of available height without outer double scrollbars.
- All three modes (`source`, `split`, `notes`) share the exact same outer alignment and compact margins via a single slim unified mode bar (`SlidingSegmentedControl` `size="sm"`) with no duplicate page counter.
- Smart initial mode per opened PDF file:
  - Opens in `split` when companion notes already exist (`file.capability.companionNotesRelPath` is set).
  - Opens in `source` when no companion notes exist yet, switching automatically to `split` when the user clips a quote or creates notes.

### 2. PDF-First Resizable Split Layout & Responsive Scaling

- `.project-pdf-split` uses a PDF-first horizontal flex split:
  - PDF reader pane: `flex: 1 1 0; min-width: 0; height: 100%;` (always receives the majority of width and all extra space on wide monitors).
  - Resizable divider (`.project-split-resizer`) with double-click reset and `localStorage` persistence (`tidehand.project.pdfNotesWidth`).
  - Companion Notes pane: default `360px` width, dynamically clamped to `[280px, Math.min(540, Math.floor(stageWidth * 0.48))]` so PDF always keeps `>= 52%` width.
- Narrow-stage responsive fallback: when measured `.project-pdf-stage-body` width `< 780px` (e.g. when Project Chat is also open in split mode on a smaller laptop), `.project-pdf-split` automatically switches to `.is-stacked` (vertical split: PDF on top with full readable width, Notes below) so neither pane is crushed.
- `ProjectPdfReader` fixes:
  - Accurate `Fit width` calculation (`available = Math.max(160, containerWidth - 32)`, scale lower bound `0.2`) so wide PDFs never clip horizontally.
  - Per-page unscaled intrinsic dimensions cached so both active and inactive pages resize immediately on zoom or split resize.
  - Compact single-row toolbar with `@container` responsive label collapsing, `-` / `+` zoom buttons, and `⌘+` / `⌘-` / `⌘0` shortcuts.

### 3. First-Class Companion Notes (`原文 ↔ 伴生笔记` & `伴生笔记`)

- **Notes-only (`伴生笔记`) editorial canvas**: removes the nested box-in-box card wrapper in Notes-only mode so notes breathe directly on `--surface` at full stage width (matching the PDF stage's compact horizontal padding), with an optional right-side `ProjectOutlineRail` when headings exist.
- **Full Project Markdown parity**:
  - `preprocessProjectReadingMarkdown` for `[[wiki-links]]` and relative links;
  - `handleProjectReadingClick` + `interactiveTaskCheckboxes` so `- [ ]` tasks toggle and save directly in Read mode;
  - `resolveLocalImageUrl` and `onOpenImageLightbox`;
  - `onAskAiSelection` inside `ProjectMarkdownEditor`.
- **Smooth note-taking workflow**:
  - Mode segmented toggle (`阅读` / `实时预览` / `源码`) right in the notes header when writable;
  - `⌘S` and Save persist in-place without kicking the user out of edit mode; explicit `完成` / switching to `阅读` exits edit mode cleanly;
  - One-click **插入页码 (`[p.N]`)** button while editing to insert the currently viewed PDF page anchor;
  - **Clip-while-editing integrity**: clipping a quote from the PDF while actively editing notes appends directly into `notesDraft` and saves/syncs cleanly without losing unsaved edits;
  - **Referenced pages strip**: displays unique `[p.N]` page anchors detected in the notes so clicking any pill jumps directly to that PDF page in `split` view;
  - **Utility actions**: Copy Markdown, Ask Lead BOT to summarize the PDF into companion notes, and Open `.notes.md` as a standalone project document;
  - **Actionable empty state**: clear primary actions to start writing notes or ask the Lead BOT to summarize the PDF with `[p.N]` citations;
  - **Localized default heading**: `# <stem> 笔记` (zh-CN) / `# <stem> Notes` (en) without redundant `.pdf` suffix.

### 4. Pixel-Accurate PDF TextLayer & Clean Selection (`pdfjs-dist@6.5.x`)

- Set `--scale-factor`, `--total-scale-factor`, `--scale-round-x: 1px`, and `--scale-round-y: 1px` on `.project-pdf-text-layer` before `TextLayer` construction, and match canvas CSS pixel sizing with `Math.floor(viewport.width)` / `Math.floor(viewport.height)` (matching PDF.js `setLayerDimensions`).
- Implement the full PDF.js 6.x `.project-pdf-text-layer` CSS rules (`--min-font-size`, `--text-scale-factor`, `--min-font-size-inv`, `font-size: calc(var(--text-scale-factor) * var(--font-height))`, `transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv))`, `.markedContent { display: contents; }`, and `.endOfContent` drag-selection boundary).
- Override global `::selection` strictly inside `.project-pdf-text-layer` with `color: transparent` and a translucent accent highlight (`color-mix(in srgb, var(--accent) 26%, transparent)`) so selected characters never double-render or visually change.
- Upgrade `.project-pdf-selection-bar` with a `Copy` button alongside `Clip to notes` and `Ask Lead BOT`, `onMouseDown` focus preservation, automatic bottom-flip near the top edge, and `selectionchange` cleanup.
- Highlight matching text spans inside `.project-pdf-text-layer` during in-PDF `⌘F` find.

## Acceptance Criteria

- Switching between `PDF 原文`, `原文 ↔ 伴生笔记`, and `伴生笔记` maintains compact, consistent horizontal margins with zero excessive blank gutters and zero horizontal clipping of wide PDFs in `Fit width` mode.
- In `原文 ↔ 伴生笔记`, the PDF pane defaults to the majority width (~66–75%), can be resized via drag (double-click resets), and falls back cleanly to stacked vertical split below `780px` stage width.
- Selecting text in the PDF produces a crisp translucent highlight aligned directly over the canvas glyphs with zero visible text distortion/doubling, extracts the exact selected text, and supports Copy, Clip to notes (including while actively editing notes), and Ask Lead BOT.
- In `伴生笔记` mode, users can read with full Markdown parity (clickable `[p.N]` page jumps, interactive checkboxes, wiki-links, outline TOC), switch between Read / Live Preview / Source, save with `⌘S` without losing edit mode, insert `[p.N]` anchors, copy Markdown, open the standalone `.notes.md` file, or trigger a Lead BOT PDF summary from an empty or existing note.
- All automated checks (`pnpm lint`, `pnpm typecheck`, `pnpm check:theme`, `pnpm check:i18n`, `pnpm check:code-health`, `pnpm test:ui`, `pnpm test`) and live Chromium Playwright visual/interaction verification pass.

## Mobile (Phone & iPad) Parity Redesign

### Problems Identified

1. **iPad 50/50 split & missing mode switcher**: `MobileProjectPdfView` hid the segmented control whenever `effectiveWide` was true, forcing a permanent `1:1` split even when no companion notes existed and preventing iPad users from reading PDF full-width or focusing on Notes-only.
2. **Wasted margins, hardcoded height & scroll conflicts**: `MobileProjectFileViewer` wrapped `MobileProjectPdfView` in an outer `<ScrollView>` with `padding: 16` and a hardcoded `height: 520` canvas box, causing scroll gesture conflicts with the PDF WebView and losing 50+ pt horizontally on phones.
3. **Missing WebView reflow & TextLayer selection**: `pdfWebViewHtml.ts` rendered `<canvas>` only without `ResizeObserver` reflow or `pdfjsLib.TextLayer` + transparent `::selection` CSS, so switching iPad split↔source or rotating left pages stale, and long-press text selection/clipping was unavailable.
4. **Bare Notes-only view**: Companion notes lacked a frameless full-height Notes-only canvas, cited-pages quick-jump rail, interactive task checkboxes, `+ p.N` anchor insertion, in-place Save vs Done, Copy Markdown, Open Standalone Note, AI summarize/refine actions, and an actionable empty state.

### Design

- **Full-height compact stage (`MobileProjectFileViewer` + `MobileProjectPdfView`)**: PDFs render directly in a `flex: 1` container (no outer `ScrollView`, no `height: 520`). On Phone (`< 720pt`), the PDF canvas sits flush edge-to-edge without nested card borders (`#pages` `4px` horizontal padding) with bottom safe-area inset clearance on the inline toolbar and Notes reading/editing area; on iPad (`>= 720pt`), `Split` uses `10pt` outer padding and a calm side-by-side layout.
- **Instant mode switching & iPad auto-split**: The inline `MobilePdfPreview` stays mounted behind an opaque layer across `PDF` / `Split` / `Notes` switches (using `slotPriority="inline"`, pausing hidden `ResizeObserver` reflows via `setVisible`, clearing stale selection/search state on hide, and releasing the inline WebView on Android while Fullscreen Modal is open so Android's 3-slot pool never evicts unrelated previews). Decoded Base64 is cached in a bounded, disk-freshness-verified (`size` + `modificationTime`), background-evicted and host-wipe-cleared memory LRU (`<= 8 MiB` single / `<= 12 MiB` total). Loading overlay tracks explicit `slotAvailable && !hasStatus && !passwordReason` so 0-page PDFs and Android slot-evicted fallbacks never stall behind a spinner. On iPad, when the stage widens across the `720pt` threshold (`!wasCanSplit && metrics.canSplit`, e.g. tapping `Full document` or rotating to landscape) and the user has not manually picked a mode for the current file, a PDF with companion notes automatically upgrades into `Split`.
- **WebView TextLayer, selection bridge, deterministic page jumps & resize reflow (`pdfWebViewHtml.ts` + `MobilePdfPreview.tsx` + `InlinePdfCitationChips.tsx`)**: Renders PDF.js 6.x `TextLayer` with `--total-scale-factor`, `--text-scale-factor`, `font-size`/`transform`, `.endOfContent`, and `::selection { color: transparent; }` over each page canvas; debounces `ResizeObserver` / `window.resize` reflow while re-anchoring `scrollTop` to the current page and recovering cleanly from `0×0` collapsed containers; clears pending jumps/timers in `resetDocument()`; uses strictly monotonic `pdfJumpSeq` (deduplicated against external `targetPageSeq`) and deterministic `viewportEl.scrollTop` jumps + search step scroll guards so citation jumps never drift or revert; renders inline `[p.N]` citation chips through a memoized `InlinePdfCitationChip` with ref-backed dedup and single-node accessibility; and respects bottom safe-area insets in both Phone inline and Fullscreen Modal toolbars.
- **Full Companion Notes ergonomics**: Frameless Notes-only canvas, cited `[p.N]` quick-jump rail, `selectable` reading with interactive task checkboxes, full-height frameless Markdown editor (`fillHeight` + `frameless` with keyboard-height avoidance, `minHeight: 0` compression, `flexGrow: 0` on both formatting and wiki-link toolbars, and zero nested border cards), `+ p.N` anchor insertion, in-place Save vs Done, clip-while-editing draft preservation, Copy Markdown, Open Standalone Note, and actionable empty state (`Start writing` + `Summarize PDF with AI`).
