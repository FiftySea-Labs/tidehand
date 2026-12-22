# 2026-12-22 — P1-2 Long-Form Writing Engineering & Generic Calendar/Timeline Folder View (`projects-v6`)

- Added zero-extra-I/O cross-file `wordCount` / `charCount` indexing with automatic backfill, O(1) `listDir` word counts, and `projects.files.wordCountSummary` (`projects-v6`) with `word_target` progress tracking and `excludedSubdirs` isolation.
- Extracted and upgraded the zero-dependency `fflate` OOXML `.docx` writer (`src/main/domains/office-docs-docx-writer.ts`) and added multi-chapter compile export (`projects.files.compileExport` under `projects-v6`, plus Desktop `projects.files.compileExportSave`) supporting `.md`, `.html`, `.pdf`, and `.docx` with per-chapter relative image rebasing, code-fence-aware `[[wiki-link]]` rendering, optional TOC, and chapter page breaks.
- Added Desktop Zen Mode (`Cmd+Alt+F` / `Ctrl+Alt+F`) with lossless panel-state restoration, preserved frameless drag strip, centered `740px` prose canvas, and safe `Escape` gating.
- Added generic index-backed `projects.files.listTimeline` (`projects-v6`), `defaultView` / `dateField` manifest schema fields (`01-Daily`, `02-Assignments`, `04-Chapters`), and Desktop/Mobile Calendar & Narrative Timeline folder views.
- Updated `tidehand-longform-fiction`, `tidehand-personal-journaling`, and `src/main/capabilities/product-catalog.ts` in sync.
