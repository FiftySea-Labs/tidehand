# 2026-12-23 — P0-2 Projects `.xlsx` In-Place Cell & Formula Editing (`projects-v9`)

## Changes

- Added main-process WASM `.xlsx` spreadsheet editing engine (`src/main/domains/projects/spreadsheet-editor.ts` powered by `@betteroffice/xlsx` Apache-2.0, unpacked via `electron-builder.config.cjs` `asarUnpack`, zero renderer CSP changes and zero mobile native/WASM deps) with strict project path containment, symlink/realpath validation, `excludedSubdirs` anti-oracle isolation, `immutableDirs` non-owner denial, Owner/`collaborate` ACL enforcement, 25 MiB workbook cap, per-file serial write queue, stale `sha256` optimistic conflict checks, atomic mode-preserving temp-file writes, and FTS5 reindexing.
- Extended host-local File History (`src/main/domains/projects/file-history.ts` and `projects.files.history.restore`) to capture and restore reversible binary workbook snapshots (`<id>.bin`) strictly inside host `dataRoot` before every `.xlsx` cell mutation.
- Advertised remote capability `projects-v9` across Host Gateway, Desktop Remote Client, and Mobile Remote Client with `projects.spreadsheet.readSheet`, `projects.spreadsheet.readCell` (`project_read`), and `projects.spreadsheet.editCell` (`project_collaborate`) RPCs.
- Added Desktop `ProjectSpreadsheetEditor.tsx` (formula bar, sticky A/1 headers, sheet tabs, inline/Enter/F2 editing, live recalculated dependent cell highlights, conflict reload, read-only reason rail, and File History toolbar button for `.xlsx`) and Mobile `MobileProjectSpreadsheetView.tsx` (tap-to-edit bottom sheet with formula preview and live dependent recalculation, falling back gracefully on older hosts lacking `projects-v9`).
- Updated `tidehand-office-and-deliverables` System Skill, `product-catalog.ts`, and `en` + `zh-CN` i18n catalogs in sync.
