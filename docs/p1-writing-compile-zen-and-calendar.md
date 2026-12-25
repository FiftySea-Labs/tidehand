# P1-3: Long-Form Writing Engineering (Cross-File Word Count, Multi-Chapter Compile Export, Desktop Zen Mode) & Generic Calendar/Timeline Folder View (`projects-v6`)

## 1. Overview & Motivation

TideHand Projects power long-form writing (novels, theses, documentation), daily journaling (`01-Daily/YYYY/YYYY-MM/YYYY-MM-DD.md`), and semester/editorial scheduling (`02-Assignments`, `01-Topics`, `04-Chapters`). This specification covers four cohesive capabilities shipped under the `projects-v6` remote protocol capability:

1. **Zero-Extra-I/O Cross-File Word Count**: Persist CJK-aware `wordCount` and `charCount` directly on `ProjectFileIndexRecord` during existing indexing passes, surface O(1) per-file and folder-level counts in `listProjectDir`, and expose `projects.files.wordCountSummary` with optional `word_target` progress tracking.
2. **Multi-Chapter Compile Export (`md` | `html` | `pdf` | `docx`)**: Extract and upgrade the zero-dependency `fflate` OOXML `.docx` writer into `src/main/domains/office-docs-docx-writer.ts`, and implement `src/main/domains/projects/compile-export.ts` supporting ordered multi-chapter compilation with per-chapter relative image rebasing, code-fence-aware `[[wiki-link]]` rendering, optional TOC, chapter page breaks, and Desktop/Mobile export flows.
3. **Desktop Zen Mode (`Cmd+Alt+F` / `Ctrl+Alt+F`)**: Distraction-free centered reading and writing (`max-width: 740px`) that snapshots and losslessly restores global sidebar, project left rail, chat pane, and outline state while preserving the continuous top Electron frameless drag strip and guarding `Escape` against active modals, menus, or CodeMirror search/autocomplete overlays.
4. **Generic Calendar & Narrative Timeline Folder View (`projects.files.listTimeline`)**: Zero-hardcoding index-backed recursive folder listing (depth `<= 4`, max `500` items) powering both an ISO Month Calendar grid (with one-click daily note creation in `dailyNote` folders and overdue warnings) and an L1 left-rail narrative/chronological timeline across Desktop and Mobile. Per-folder view mode (`list | table | gallery | calendar`), Calendar sub-mode (`month | timeline`), and selected date field preferences are persisted client-locally per `(hostId, projectId, relDir)` — see [project-folder-view-memory.md](./project-folder-view-memory.md).

## 2. Data Model & Manifest Contracts

### 2.1 Index & Directory Entry Extensions (`src/shared/projects.ts`)

- `ProjectFileIndexRecord`:
  - `wordCount?: number` — CJK characters + Latin words computed via `computeMarkdownDocumentStats(baseBody)`.
  - `charCount?: number` — Non-newline character count of `baseBody`.
  - Automatic backfill: `prepareIndexPayload` bypasses its mtime/size skip guard whenever `isCountableTextExt(ext) && existing.wordCount === undefined` (`.md`, `.markdown`, `.txt`).
- `ProjectFileEntry`:
  - `wordCount?: number` — O(1) lookup from `project_file_index` in `projects.files.listDir` (and recursive sum for directories excluding `excludedSubdirs`).
- `ProjectDirectoryPropertySchema`:
  - `defaultView?: 'list' | 'table' | 'gallery' | 'calendar'`
  - `dateField?: string` (validated against `/^[a-zA-Z0-9_-]{1,64}$/` in `sanitizePropertySchemas`).
- Scenario Pack defaults (`src/main/domains/projects/scenario-packs/builtins-knowledge.ts`):
  - `personal-ops-v1` (`journal` focus mode) `01-Daily`: `defaultView: 'calendar', dateField: 'date'`
  - `academic-research-v1` (`semester` focus mode) `02-Assignments`: `defaultView: 'calendar', dateField: 'due'`
  - `content-studio-v1` (`novel` focus mode) `04-Chapters`: `defaultView: 'calendar', dateField: 'timeline_day'`

### 2.2 RPC Contracts (`projects-v6`)

Registered across `packages/remote-protocol/src/action-contracts.ts`, `src/main/remote/gateway-capabilities.ts`, `src/main/remote-client/capabilities.ts`, and `apps/mobile/src/transport/connectHost.ts`:

| Action                             | Access Tier               | ACL Rule                                   | Description                                                                                                                                                                                                                                                                                                                                                   |
| :--------------------------------- | :------------------------ | :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `projects.files.wordCountSummary`  | `capRead('projects-v6')`  | `project_read`                             | Aggregates `totalWords`, `totalChars`, `fileCount`, optional `targetWords` (sum of numeric `frontmatter.word_target`), and `bySubdir` under `relDir`, strictly honoring `excludedSubdirs`.                                                                                                                                                                    |
| `projects.files.listTimeline`      | `capRead('projects-v6')`  | `project_read`                             | Reads `project_file_index` recursively under `relDir` (depth `<= 4`, max `500` items, `excludedSubdirs` filtered, optional `dateFrom`/`dateTo` retaining undated notes so Month views can surface them below the grid), returning `{ relDir, inferredDateField, availableDateFields, axisKind: 'iso_date' \| 'narrative', items }`.                           |
| `projects.files.compileExport`     | `capWrite('projects-v6')` | `evalProjectCompileExportPolicy` (non-LLM) | Compiles ordered chapters into `md \| html \| pdf \| docx`. Allows `view_only` when returning bounded bytes/base64 (`outputRelPath` omitted); requires `collaborate` + `immutableDirs` check when writing `outputRelPath` inside the project. Mobile presents format choices in a cross-platform modal sheet (avoiding Android's 3-button `AlertDialog` cap). |
| `projects.files.compileExportSave` | Local Desktop only        | Local host handler                         | Runs `compileProjectDocuments` and saves the compiled output via `platform.showSaveDialog`.                                                                                                                                                                                                                                                                   |

## 3. Security Invariants & Failure Handling

- **Excluded Subdirectories (`excludedSubdirs`)**: Enforced across `wordCountSummary`, `listDir` directory rollups, `listTimeline`, chapter discovery in `compileExport`, per-chapter relative image resolution, and optional `outputRelPath` writes.
- **Per-Chapter Image Rebasing**: Every chapter resolves relative images against its **own** `relPath` before concatenation, enforcing `resolveSafeProjectPath`, `excludedSubdirs`, `MAX_SINGLE_EXPORT_IMAGE_BYTES = 6 MiB`, and shared `MAX_EXPORT_INLINE_IMAGE_BYTES = 16 MiB` total cap across all chapters. External `http(s)://` images are never fetched (zero-egress).
- **Code-Fence-Aware Wiki-Links**: `replaceWikiLinksOutsideCodeFences()` skips fenced code blocks (` ``` ` / `~~~`) and inline code spans so literal `[[...]]` syntax inside code samples is preserved verbatim in both single-file and multi-chapter exports.
- **Compile Output Bounds**: Total output is capped at `25 MiB` (`MAX_COMPILE_OUTPUT_BYTES`), and inline RPC base64 responses are capped at `12 MiB` (`MAX_COMPILE_RPC_RETURN_BYTES`). Writes to `outputRelPath` respect `immutableDirs` and path-traversal guards.
- **Zen Mode Escape & Window Safety**:
  - Top `38px` continuous `-webkit-app-region: drag` strip remains unobstructed; hover-reveal Exit Zen pill (`no-drag`) sits in the top-right corner clear of macOS traffic lights (`left: 82px/122px`).
  - `Escape` exits Zen Mode only when `!e.defaultPrevented` and no `<dialog>`, `.modal`, `.anchored-menu-portal`, `.cm-search`, `.cm-tooltip-autocomplete`, or inline AI diff bar is open.
- **Graceful Degradation**: Mobile gracefully gates `Calendar` timeline and `Compile & Share` on `projects-v6` capability negotiation.

## 4. Acceptance Criteria

1. Opening an existing indexed project automatically backfills `wordCount`/`charCount` without manual reindex; `wordCountSummary` returns accurate totals, `targetWords`, and `bySubdir` while excluding `excludedSubdirs`.
2. `compileExport` produces valid `.md`, `.html`, `.pdf` (when offscreen renderer is available), and OOXML `.docx` ZIP archives containing headings, bold/italic/code runs, lists, GFM tables, TOC, and chapter page breaks; relative images from nested chapter folders resolve cleanly against each chapter's own directory, and `[[wiki-links]]` inside fenced code blocks remain untouched.
3. Desktop Zen Mode (`Cmd+Alt+F` / `Ctrl+Alt+F`) hides global sidebar, left rail, chat pane, and outline, centers prose at `max-width: 740px`, preserves window dragging, refuses to exit on `Escape` when search/dialogs/menus are open, and restores all four panel states accurately on exit.
4. `listTimeline` traverses nested `01-Daily/2026/2026-12/...` directories (depth `<= 4`), auto-detects `date`/`due`/`timeline_day` without hardcoded folder names, sorts ISO dates chronologically and narrative chapters by `(volume, chapter)` + natural order, and renders Month Calendar & Narrative Timeline views on Desktop and Mobile.
5. All workspace gates (`typecheck`, `check:i18n`, `check:code-health`, `check:system-skills`, `check:test-hygiene`, `apps/mobile typecheck`, `acl-ratchet.test.ts`, `governance-r3b-architecture.test.ts`, `select-menu.test.ts`, and new unit tests) pass.
