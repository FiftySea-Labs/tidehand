# P0-2: Projects `.xlsx` In-Place Cell & Formula Editing (`projects-v9`)

## 1. Overview & Motivation

TideHand Projects previously rendered `.xlsx` and `.xls` workbooks as static read-only HTML/React Native tables via `projects.files.preview` (`projects-v2`), forcing users to leave TideHand for Excel or LibreOffice to make even a single numeric or formula adjustment.

`projects-v9` introduces **in-place `.xlsx` cell and formula editing** across Desktop and Mobile while strictly upholding TideHand's security, offline-first, and OOXML fidelity guarantees:

- **Main-Process WASM Engine**: `@betteroffice/xlsx` (Apache-2.0, Rust/WASM) runs exclusively inside the Electron/Node main process (and headless server), preserving original worksheets, styles, number formats, column widths, and charts untouched during round-trip saves. **Zero renderer CSP changes** (`wasm-unsafe-eval` is never added to Electron renderer CSP) and **zero mobile native/WASM dependencies** (`@betteroffice/xlsx` lives strictly in the root Host `package.json`).
- **Live Formula Recalculation**: Editing any cell value or formula (`=SUM(...)`, cross-sheet references, etc.) recalculates transitive dependent cells immediately and returns the exact list of recalculated cells (`sheetIndex`, `sheetName`, `row`, `col`, `a1`, `displayText`, `isFormula`) for instant UI updates and brief visual confirmation.
- **Safety, ACL & Undo via File History**: Every write enforces strict project root containment, realpath/symlink validation, `excludedSubdirs` anti-oracle isolation, `immutableDirs` non-owner protection, Owner/`collaborate` ACL, 25 MiB size limit, per-file serial execution queue, stale `sha256` optimistic conflict checks, pre-write host-local binary `file-history` snapshots (enabling Undo/Restore through TideHand's existing File History), atomic temp-file write + mode-preserving `chmod` + `rename`, and FTS5 reindexing.
- **Cross-Platform Parity**: Calm Editorial L2 Desktop editor (`ProjectSpreadsheetEditor.tsx` inside `ProjectFileStage.tsx`) and Mobile cell-editing bottom sheet (`MobileProjectSpreadsheetView.tsx` inside `MobileProjectRichPreview.tsx`), with graceful read-only fallback for legacy `.xls`, encrypted/corrupt workbooks, oversized files, locked directories, `view_only` principals, and older remote hosts lacking `projects-v9`.

---

## 2. Step 0 PoC Validation Measurements

Verified locally on Node `v26.13.1` inside this worktree prior to implementation:

| Metric                                                                       | Measured Result                                             |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Package & Version                                                            | `@betteroffice/xlsx@0.7.1`                                  |
| License                                                                      | `Apache-2.0`                                                |
| Unpacked Package Size                                                        | `14,796,202` bytes (`~14.11 MiB`)                           |
| Lean WASM Binary (`xlsx_wasm_lean_bg.wasm`, `{ png: false }`)                | `6,411,355` bytes (`~6.11 MiB`)                             |
| Full WASM Binary (`xlsx_wasm_bg.wasm`)                                       | `7,334,563` bytes (`~6.99 MiB`)                             |
| WASM Init Latency (`initWasm(wasmBytes, { png: false })`)                    | `~22.7 ms` (default resolver: `~23.1 ms`)                   |
| Single Cell Edit + Transitive Recalc (`editCell`)                            | `~4.9 ms`                                                   |
| Round-Trip OOXML Save (`saveWithWarnings`)                                   | `~13.0 ms` (`warnings: []`)                                 |
| Numeric, String, Chinese (`第一季度核心营收（含税）`) Edits                  | Verified exact round-trip                                   |
| Intra-Sheet (`=SUM(B2:B3)`, `=B4*0.2`) & Cross-Sheet (`=Budget!B4*2`) Recalc | Verified (`EditResult.changed: ['B4', 'B5', 'Summary!B1']`) |
| Style (`xl/styles.xml`) & Column Width (`<col width="24">`) Preservation     | Verified preserved verbatim                                 |
| Corrupt ZIP / Encrypted OLE2 (`D0 CF 11 E0`) / Empty / Legacy `.xls`         | Cleanly throws without mutating disk                        |

### Packaging & Runtime Resolution

- `electron-builder.config.cjs`: Add `'node_modules/@betteroffice/xlsx/**/*'` to `asarUnpack` while excluding the unused 7.33 MiB full `xlsx_wasm_bg.wasm` from `files` and `asarUnpack` so only the lean `xlsx_wasm_lean_bg.wasm` binary and JS entrypoints ship as real files on disk in packaged Electron builds.
- `scripts/build-desktop.mjs` & `scripts/build-server.mjs`: Both already externalize all non-`@tidehand/*` entries in root `package.json#dependencies`, so `@betteroffice/xlsx` is never bundled into `out/main/index.cjs` or `out/server/cli.cjs` and resolves cleanly from `node_modules` at runtime.
- `spreadsheet-editor.ts`: Lazily loads `@betteroffice/xlsx` on first call, resolves `dist/generated/xlsx_wasm_lean_bg.wasm` (rewriting `app.asar` to `app.asar.unpacked` if present), passes the `Buffer` to `initWasm(bytes, { png: false })`, and falls back to `initWasm(undefined, { png: false })`.

---

## 3. Protocol & RPC Contract (`projects-v9`)

### 3.1 Capability Advertisement

Add `'projects-v9'` to:

- `BASE_REMOTE_GATEWAY_CAPABILITIES` (`src/main/remote/gateway-capabilities.ts`)
- `DESKTOP_REMOTE_CAPABILITY_LIST` (`src/main/remote-client/capabilities.ts`)
- `MOBILE_REMOTE_CAPABILITIES` (`apps/mobile/src/transport/connectHost.ts`)

### 3.2 Action Contracts (`packages/remote-protocol/src/action-contracts.ts`)

| Action                           | Capability    | Access | Timeout     | ACL Rule              |
| -------------------------------- | ------------- | ------ | ----------- | --------------------- |
| `projects.spreadsheet.readSheet` | `projects-v9` | Read   | `20_000 ms` | `project_read`        |
| `projects.spreadsheet.readCell`  | `projects-v9` | Read   | `15_000 ms` | `project_read`        |
| `projects.spreadsheet.editCell`  | `projects-v9` | Write  | `25_000 ms` | `project_collaborate` |

### 3.3 Request / Response Schemas

#### `projects.spreadsheet.readSheet`

- **Input**:
  - `projectId: string`
  - `relPath: string`
  - `sheetIndex?: number` (0-based; defaults to `0`, clamped to `[0, sheetNames.length - 1]`)
  - `maxRows?: number` (defaults to `100` local / `80` remote; hard cap `250` local / `150` remote, bounded by `5_000` local / `2_400` remote cell window)
  - `maxCols?: number` (defaults to `26` local / `20` remote; hard cap `50` local / `30` remote)
  - `rowOffset?: number` (optional 0-based starting row index for paginated grid reads; defaults to `0`)
  - `colOffset?: number` (optional 0-based starting column index for paginated grid reads; defaults to `0`)
- **Output (`ProjectSpreadsheetSheetResult`)**:

  ```ts
  export type ProjectSpreadsheetReadOnlyReason =
    | 'legacy_xls'
    | 'too_large'
    | 'immutable_dir'
    | 'no_write_permission'
    | 'encrypted_or_unsupported'
    | 'corrupt_workbook';

  export interface ProjectSpreadsheetCellView {
    /** Formatted display value for rendering. */
    v: string;
    /** True when the cell contains a formula (`=...`). */
    f?: boolean;
  }

  export interface ProjectSpreadsheetSheetResult {
    relPath: string;
    name: string;
    ext: string;
    bytes: number;
    sha256: string;
    sheetNames: string[];
    activeSheetIndex: number;
    activeSheetName: string;
    rowCount: number;
    colCount: number;
    truncatedRows: boolean;
    truncatedCols: boolean;
    rows: ProjectSpreadsheetCellView[][];
    editable: boolean;
    readOnlyReason?: ProjectSpreadsheetReadOnlyReason;
  }
  ```
- **Remote Frame Budget Guard**: On remote calls (`isRemote: true`), if serialized UTF-8 payload exceeds `420_000` bytes (well under the `700 KiB` E2EE transport ceiling), trailing rows are trimmed and `truncatedRows: true` is set.
- **Graceful Fallback**: For `.xls` files (`legacy_xls`), files `> 25 MiB` (`too_large`), encrypted/corrupt workbooks (`encrypted_or_unsupported` / `corrupt_workbook`), `readSheet` returns a structured read-only response (using `previewSpreadsheetBuffer` fallback where possible for `.xls` or returning empty grid + explicit `readOnlyReason`) instead of crashing the UI.

#### `projects.spreadsheet.readCell`

- **Input**: `{ projectId: string; relPath: string; sheetIndex: number; row: number; col: number }` (`row`, `col` are 0-based non-negative integers bounded to Excel limits: `row < 1_048_576`, `col < 16_384`).
- **Output (`ProjectSpreadsheetCellReadResult`)**:

  ```ts
  export interface ProjectSpreadsheetCellReadResult {
    relPath: string;
    sheetIndex: number;
    sheetName: string;
    row: number;
    col: number;
    a1: string;
    input: string;
    displayText: string;
    isFormula: boolean;
    sha256: string;
    editable: boolean;
    readOnlyReason?: ProjectSpreadsheetReadOnlyReason;
  }
  ```

#### `projects.spreadsheet.editCell`

- **Input**:

  ```ts
  {
    projectId: string;
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string; // max 32_767 chars (Excel cell limit)
    expectedSha256?: string; // required when isRemote === true
  }
  ```
- **Output (`ProjectSpreadsheetEditCellResult`)**:

  ```ts
  export interface ProjectSpreadsheetRecalculatedCell {
    sheetIndex: number;
    sheetName: string;
    row: number;
    col: number;
    a1: string;
    displayText: string;
    isFormula: boolean;
  }

  export interface ProjectSpreadsheetEditCellResult {
    relPath: string;
    sheetIndex: number;
    sheetName: string;
    row: number;
    col: number;
    a1: string;
    applied: boolean;
    input: string;
    displayText: string;
    isFormula: boolean;
    recalculated: ProjectSpreadsheetRecalculatedCell[];
    sha256: string;
    bytes: number;
    snapshotId?: string;
  }
  ```

---

## 4. Security, Concurrency, History & Failure Handling

1. **Path Containment & Symlinks**: All operations resolve target paths exclusively through `resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true })`, blocking `..`, absolute escapes, dangling symlinks, symlinks pointing outside `realRoot`, `.tidehand/`, `.git/`, and sensitive credential paths. Chat attachments and arbitrary host paths are rejected because only project-relative paths inside an authorized `projectId` are accepted.
2. **ACL & Scope Enforcement**:
   - `excludedSubdirs`: Checked before and after realpath resolution; denied paths throw anti-oracle `HostError('FILE_NOT_FOUND', { relPath })` on read and write.
   - `view_only` / unauthorized guests: Rejected by `PROJECT_RPC_ACL_RULES` (`project_collaborate`) and handler-level `if (!access.canWrite)` check with `HostError('FORBIDDEN')`.
   - `immutableDirs`: Non-owner collaborators cannot edit `.xlsx` files inside `immutableDirs` (`HostError('IMMUTABLE_SOURCE_DIR')`); `readSheet`/`readCell` report `editable: false, readOnlyReason: 'immutable_dir'`.
3. **Size & Format Guards**:
   - Maximum editable workbook size: `25 * 1024 * 1024` bytes (25 MiB). Larger files return `editable: false, readOnlyReason: 'too_large'` on read and `HostError('FILE_TOO_LARGE')` on edit.
   - Non-`.xlsx` extensions (including `.xls`): Read returns `editable: false, readOnlyReason: 'legacy_xls'`; edit throws `HostError('FILE_NOT_EDITABLE')`.
   - Encrypted OLE2 (`D0 CF 11 E0 A1 B1 1A E1`), corrupt ZIP archives, or ZIP bombs (checked via `extractBoundedZip` Central Directory + bounded inflation pre-check for entry count, per-entry size, total uncompressed size, compression ratio, spoofed headers, path traversal, and symlink entries BEFORE `openWorkbook`): Read returns `editable: false, readOnlyReason: 'too_large' | 'encrypted_or_unsupported' | 'corrupt_workbook'`; readCell/editCell reject with `HostError('FILE_TOO_LARGE' | 'FILE_NOT_EDITABLE')` without writing to disk.
4. **Concurrency & Atomicity**:
   - Per-file serial write queue (`serializeForProjectFile`, `Map<string, Promise<unknown>>` keyed by canonical `absPath`) shared by `readCell`, `editCell`, and binary `projects.files.history.restore` guarantees concurrent edits and restores to the same workbook execute sequentially without lost updates.
   - Stale `expectedSha256` throws `HostError('FILE_CONFLICT', { relPath, diskSha256 })` before mutating disk. Remote writes require a non-empty `expectedSha256`.
   - Atomic save writes `.${basename}.${uuid}.tmp` (`mode: 0o600, flag: 'wx'`), preserves original POSIX mode via `chmod(tmp, st.mode & 0o7777)`, then atomically replaces the target via `rename(tmp, absPath)`. Temp files are unlinked in `catch`.
5. **Host-Local Binary File History & Undo/Restore**:
   - Before replacing the `.xlsx` file on disk, `captureProjectBinaryFileSnapshot` writes a host-local snapshot (`<id>.bin`, up to 25 MiB) inside `<dataRoot>/projects/<projectId>/file-history/<pathHash>/` (recording `kind: 'binary'`, `summary: "${sheetName}!${a1}"`, `sha256`, `bytes`, `source: isRemote ? 'mobile' : 'desktop'`), coalesced within 5 minutes and budgeted under an independent `FILE_HISTORY_MAX_PROJECT_BINARY_BYTES` (50 MiB) quota so large `.xlsx` edits never evict text (`.md`/`.csv`) File History snapshots.
   - Existing `projects.files.history.list` lists binary snapshots alongside text snapshots; `projects.files.history.diff` returns a concise binary summary diff (`Binary workbook snapshot — restore to revert`); `projects.files.history.restore` validates `st.isFile()` and the 25 MiB cap inside `serializeForProjectFile`, atomically restores the binary snapshot bytes (capturing a pre-restore snapshot first so restore is itself reversible!), and triggers FTS5 reindex.
6. **Watcher & Indexer Integration**:
   - Calls `projectWatcher.markInternalWrite(project.id, relPath)` before writing, then `indexSingleProjectFile(store, project, relPath, nowFn(), dataRoot)`, `projectIndexer.enqueueSemanticFile(project.id, relPath)`, and `notify()`.

---

## 5. Desktop & Mobile UX Design

### 5.1 Desktop (`ProjectSpreadsheetEditor.tsx` in `ProjectFileStage.tsx`)

- Rendered automatically for `.xlsx` files when local or when the active remote host advertises `projects-v9` (older remote hosts fall back transparently to `ProjectRichPreview`).
- Follows TideHand's calm Editorial L2 surface grammar (matching `ProjectCsvEditor.tsx`, zero nested boxes):
  - **Read-only notice rail** (only when `!editable`): concise localized reason (`legacy_xls`, `too_large`, `immutable_dir`, `no_write_permission`, `encrypted_or_unsupported`, `corrupt_workbook`) without alarming red banners.
  - **Sheet tab bar** (`project-tabs`) when multiple sheets exist, plus sheet metrics (`tabular-nums` row/col count).
  - **Formula bar**: monospace cell address badge (`A1`, `B4`), raw formula/value `<input>` (displaying `=SUM(B2:B3)` for formulas), and inline Save (neutral CTA) / Cancel buttons while editing.
  - **Grid table** (`project-csv-wrap` / `project-csv-table` extended with sticky column letters `A, B, C...` and row numbers `1, 2, 3...`):
    - Click selects a cell and loads its raw formula via `projects.spreadsheet.readCell`.
    - Double-click, `Enter`, or `F2` enters edit mode (typing a printable non-modifier character directly on a selected editable cell also starts editing with that initial character).
    - `Enter` commits, `Escape` cancels (ignored while a save is in-flight so edits cannot be orphaned), inline edit commit/cancel returns keyboard focus to the grid wrapper so immediate arrow-key / `Tab` navigation keeps working seamlessly, and arrow keys / `Tab` navigate cells when not editing.
    - Edited cells and recalculated dependent cells briefly pulse with a calm accent tint (`~1.2s`) using existing semantic CSS tokens (`prefers-reduced-motion` safe).
    - On `FILE_CONFLICT`, shows an inline conflict notice with a one-click **Reload** action.
  - **Toolbar tier badge**: Syncs to `Editable` when the live spreadsheet editor reports `editable: true` and user has write access (keeping `Read-only preview` for `.xls`, corrupt/oversized workbooks, `immutableDirs`, or `view_only` ACL).
  - **File History button & binary summary**: Enabled in `ProjectFileToolbar.tsx` for `.xlsx` files so users can browse and restore pre-edit workbook snapshots via a calm L2 binary snapshot summary card (saved timestamp, source, byte size, edit summary, and one-click Restore without raw unified diff noise).

### 5.2 Mobile (`MobileProjectSpreadsheetView.tsx` wired from `MobileProjectRichPreview.tsx`)

- When viewing an `.xlsx` file online on a host advertising `projects-v9`, loads the workbook via `projects.spreadsheet.readSheet` (falling back seamlessly to `projects.files.preview` on older hosts without `projects-v9`).
- Renders sheet tabs, sticky column letters / row numbers, `tabular-nums` cells, and a subtle read-only status strip when locked/non-editable.
- When `canEdit && sheet.editable`, tapping any cell fetches `projects.spreadsheet.readCell` and opens a clean calm bottom sheet (`Modal`, constrained to `maxWidth: 520, width: '100%', alignSelf: 'center'` so iPad landscape never stretches the dialog edge-to-edge) displaying:
  - Header with cell reference (`Sheet1!B4`) and formula indicator
  - Raw value/formula `TextInput`
  - Current calculated display preview (for formulas)
  - Inline error notice with a one-tap **Retry** action if loading the raw cell value fails (`rawLoadFailed`), rather than leaving Save silently disabled
  - Cancel + Save (`ctaNeutral` neutral inverse CTA) buttons with loading state and stale-`sha256` conflict reload handling
- On successful save, updates the edited cell and all recalculated dependent cells on the active sheet immediately in place and syncs `sha256`.

---

## 6. Acceptance Criteria

1. `@betteroffice/xlsx` is installed exclusively in root Host `package.json`, never in renderer or `apps/mobile/package.json`; renderer CSP is untouched.
2. `projects.spreadsheet.readSheet`, `projects.spreadsheet.readCell`, and `projects.spreadsheet.editCell` work locally and over Remote/Relay RPC gated by `projects-v9`.
3. Editing numbers, text, Chinese text, and formulas (`=SUM(...)`, cross-sheet formulas) recalculates transitive dependents accurately and preserves untouched sheets, styles, and column widths on disk.
4. Security enforcement passes all negative tests: path traversal, symlink escape, `.tidehand` blocking, `excludedSubdirs` anti-oracle `FILE_NOT_FOUND`, `immutableDirs` `IMMUTABLE_SOURCE_DIR` for non-owners, `view_only` / unauthorized guest `FORBIDDEN`, 25 MiB cap, corrupt/encrypted/`.xls` graceful read-only fallback, stale `sha256` `FILE_CONFLICT`.
5. Pre-write binary `file-history` snapshots are recorded in host-local `dataRoot` and can be listed and restored via `projects.files.history.restore`, reverting the `.xlsx` workbook cleanly.
6. Desktop `ProjectSpreadsheetEditor.tsx` and Mobile `MobileProjectSpreadsheetView.tsx` provide formula-bar / bottom-sheet cell editing with live recalculated cell updates and read-only fallback.
7. System Skills (`resources/system-skills/` + monotonic `_versions/2026-12-23-p0-2-projects-xlsx-editing.md`), Product Catalog (`src/main/capabilities/product-catalog.ts`), and `en` + `zh-CN` i18n are updated in sync.
8. All verification gates pass: `pnpm lint`, `pnpm typecheck`, `pnpm check:theme`, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:test-hygiene`, `pnpm check:code-health`, `pnpm check:agent-context`, `pnpm check:system-skills`, `pnpm test`, `pnpm test:ui`, `pnpm test:mobile`, `pnpm build:desktop`, and `pnpm build:server`.
