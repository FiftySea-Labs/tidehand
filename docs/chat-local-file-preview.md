# Chat Local File Click-to-Preview (Desktop & Mobile)

## Overview

Clicking any local/workspace file link chip (such as `2026-12-28.md`, `reports/summary.pdf`, `src/app.ts:42-58`, `file:///...`, or `sandbox:/...`) or sent `@file` / `@dir` mention chip inside 1:1 BOT chats, Multi-BOT Group Chats, Side Questions, and Project-embedded conversations opens an in-app multi-format file preview instead of falling back silently to copying the path.

## Architecture & Resolution Pipeline

### 1. Shared Target Parsing (`@tidehand/composer-kit`)

- `parseLocalFileTarget(raw)` in `packages/composer-kit/src/local-file-target.ts` normalizes `file://`, `sandbox:/`, remote relative sentinels (`file:///__tidehand_project__/...` and `file:///__tidehand_workspace__/...`), Windows drive paths (`C:/...`), and full-width tilde (`～/` → `~/`), extracts optional `:line(:col)` / `:start-end` / `#L<line>` anchors, and rejects control characters, remote UNC hosts, encoded path-separator injection (`%2f`/`%5c`), and relative `..` traversal.
- `isDangerousExecutableFileName(nameOrPath)` identifies executables, scripts, installers, and macOS `.app` bundles that must never be launched via `shell.openPath` on click (always downgraded to `shell.showItemInFolder`).

### 2. Seven-Stage Workspace Resolution (`workspace.resolveFile`)

Implemented in `src/main/domains/workspace-file-resolver.ts` and exposed locally and remotely under `workspace-preview-v1`:

1. **Input normalization, redacted-home restoration & dual-layer sensitive path blocklist** (restores host-matching OS home placeholders such as `/Users/<user>/...`, `/home/<user>/...`, and `C:/Users/<user>/...` back to the host `homedir()` before running the exact same sensitive path, containment, and ACL checks; checked before and after `realpathSync` against credentials, `.env*`, `.git/config`, `.tidehand/`, `~/.ssh`, `~/.aws`, `~/.gnupg`, system directories, Keychains, and browser profiles).
2. **Primary workspace exact match** (`workspace_exact`, including stripping redundant leading root-folder names).
3. **Extra approved read-only roots** (`approved_root_exact`, unique match for relative paths, owner-only).
4. **Current session `session_file_history`** (`session_history` & `session_folder`, most recent first).
5. **Bounded async BFS unique suffix match** (`workspace_bfs_unique`: max depth 8, max 4,000 directories, 250ms budget, max 2 concurrent walks, 30s LRU cache; returns `ambiguous: true` with up to 5 sanitized candidates when multiple files match rather than guessing).
6. **Owner recent 50 sessions history** (`owner_history`, disabled for non-owner principals).
7. **Owner `full_access` external read-only fallback** (`owner_external_readonly`): strictly owner-only, explicit absolute or `~/` paths, sensitive-blocked, issues a short-lived 15-minute `fileToken` bound to `botId + principalId + realPath + dev + ino` (supporting both files and directories for Finder reveal) with `writable: false, editable: false`, and downgrades system-open actions to `showItemInFolder`.

Before outbound remote projection strips host paths (`src/main/remote/project-link-rewrite.ts`), in-scope `file://` and absolute Markdown links in Project chats, non-project 1:1 BOT chats, and Multi-BOT Group Chats (per `sender.botId`) are rewritten to safe workspace/project-relative targets (using `file:///__tidehand_workspace__/<encoded>` or `file:///__tidehand_project__/<encoded>` when paths contain spaces or parentheses). Non-owner principals are strictly confined to authorized workspace roots (`includeReadGrants = false`), filtered against `excludedSubdirs`, `.tidehand/`, and project scope, receive zero host absolute paths, and observe uniform `NOT_FOUND` errors.

### 3. Project-Embedded Conversations (`projects.files.resolve`)

- Clicking a local file link or `@file` chip inside a Project conversation resolves against `projects.files.resolve` first (exact path → project `session_file_history` → bounded unique BFS inside the project root, returning multi-match candidates when ambiguous).
- Hits inside the project open directly in the Project File Stage (`ProjectFileStage` on Desktop, `MobileProjectFileViewer` on Mobile) with `:line` jump support and unsaved-draft protection (`runWithUnsavedGuard` / `confirmLeaveIfDirty`), preserving Desktop `full -> split` / `floating` and Mobile Phone/iPad layouts; offline Mobile checks `projectOfflineCache` before failing.
- Project Markdown reading and PDF companion notes also resolve project-internal absolute paths via `resolveProjectFileLinkCandidate`.
- When a target is outside the project (such as a BOT workspace file or owner external file), both Desktop and Mobile seamlessly fall back to a read-only preview modal tagged `Outside project` without switching the active project stage or disturbing unsaved drafts.

### 4. Multi-Format Previews & Remote Protocol (`workspace-preview-v1`)

- **Protocol actions**: `workspace.resolveFile`, `workspace.previewFile`, `workspace.listDir`, `workspace.downloadInit`, and `projects.files.resolve` under capability `workspace-preview-v1` (with graceful legacy fallback for older hosts).
- **Desktop**: `WorkspaceFilePreviewModal` renders Markdown, read-only line-numbered code with `:line` scroll + highlight flash (with explicit Edit switch for writable local files ≤256 KiB), images/SVG, PDF (`tidehand-preview://` up to 30 MiB), video (Range stream up to 50 MiB), audio (`tidehand-preview://` Range stream up to 200 MiB locally / 50 MiB remotely), zero-egress bundled HTML, XLSX/CSV/TSV sheets, DOCX, PPTX, EPUB chapters, macOS Quick Look (`workspace.quickLook`), and "Locate in Files" sidebar navigation. Multi-BOT Group Chats attribute links to each message's `senderBotId`.
- **Mobile**: `useMobileLocalFilePreview` + upgraded `SimpleMediaPreviewModal` / `ArtifactPreviewModal` + `MobileRichDocPreviewBody` render Markdown, line-numbered code, images (`MobileImageLightbox`), PDF (`MobilePdfPreview`), video (with iOS H.264 `playable_mp4` transcoding), audio (`MobileAudioPreviewBody`), zero-egress HTML, XLSX/CSV/DOCX/PPTX/EPUB, and system Share (`Download & share original`). Files > 10 MiB up to 50 MiB show a neutral-CTA download confirmation card with live progress, cancellation, and host-isolated disk caching (`getHostArtifactsDir`); files > 50 MiB prompt viewing on Desktop. The same unified previewer also powers Mobile's BOT Inspector `WorkspaceFilesModal`.

## Acceptance Criteria

1. Clicking local file chips (including bare filenames in subdirectories, `:line-endLine` / `#L` anchors, `file://`, and `sandbox:/`) and sent `@file` / `@dir` chips in 1:1 BOT chats, Multi-BOT Group Chats, Side Questions, and Project conversations opens the appropriate preview instead of silently copying the path.
2. Ambiguous bare filenames present a sanitized candidate picker rather than opening an arbitrary match; missing or protected files show an honest notice with a Copy path action.
3. Non-owner shared members cannot read sensitive paths, excluded subdirectories, or files outside authorized workspace/project roots, and never receive raw host absolute paths.
4. Executables, installers, `.app` bundles, and owner external read-only files never auto-execute on external open (`workspace.revealOrOpen` downgrades to `showItemInFolder`).
5. Project-embedded conversations open in-project files in the Project stage (with line jump and Mobile offline cache support) and fall back to an `Outside project` preview modal without disturbing active edits.
6. Mobile and Desktop Remote clients preview all supported text, structured Office/EPUB, HTML, image, PDF, audio, and video formats over `workspace-preview-v1` and E2EE chunked downloads (`workspace.downloadInit`), while degrading gracefully against older hosts.
