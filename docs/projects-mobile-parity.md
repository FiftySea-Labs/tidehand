# TideHand Projects — Desktop & Mobile Parity Design (P0–P3)

> **Status**: Approved design specification (batches P0 → P3)
> **Scope**: Close functional, media, AI editing, governance, automation, project creation, and sharing parity gaps between Desktop Projects and Mobile (iPhone & iPad) Projects while preserving TideHand's zero-intrusion local-first architecture, 5-layer security invariants, and zero-new-native-module Mobile policy.

---

## 1. Architecture Principles & Hard Constraints

1. **Zero New Mobile Native Modules**:
   - Reuse existing Mobile packages & components exclusively: `expo-video` (covers both video playback and audio playback with `[mm:ss]` seeking), `MobileImageLightbox`, `SandboxedWebView`, `MobilePdfPreview`, `FlowRunInputSheet`, `ScheduleEditorModal`, `FlowEditorModal`, `expo-sharing`, `expo-document-picker`, `expo-image-picker`, and `@tidehand/composer-kit`.
   - No EAS native fingerprint changes required.
2. **Protocol & Capability Backward Compatibility**:
   - Batches **P0–P2** consume already-shipped `projects-v1` and `projects-v2` RPCs (plus one backward-compatible optional `projectId` parameter on `composer.mentionCatalog`).
   - Batch **P3** introduces a negotiated capability **`projects-v3`** for Owner-only remote host directory browsing (`projects.hostDirs.list`, `projects.hostDirs.create`) and least-privilege project-scoped sharing (`projects.sharing.list`, `projects.sharing.update`). Mobile and Remote Desktop gracefully hide v3 controls when connected to older Hosts.
3. **5-Layer Security & ACL Fence Invariants**:
   - Every new local mobile cache (320px gallery thumbnails, bounded audio/video playback files, office preview assets) MUST live under a host/principal/ACL-version fenced directory (`<cacheRoot>/<hostId>/<principalId>/<aclVersion>/...`) and be purged instantaneously on `acl.updated`, principal change, grant downgrade, unpair, or device revocation.
   - `excludedSubdirs` (max 64) are strictly hidden across file listing, search, mentions (`composer.mentionCatalog`), change diffs, thumbnails, previews, and live watcher events.
   - Owner-only administration (`projects.create`, `projects.update`, `projects.archive`, `projects.delete`, `projects.linkEntity`, `projects.unlinkEntity`, `projects.hostDirs.*`, `projects.sharing.*`, `projects.memory.put/delete`, `projects.memory.proposals.*`, `projects.config.*`, `projects.index.rebuild`) enforces both gateway `owner_only` ACL and `assertOwnerDirectOrigin` (rejecting non-owners and automated `schedule`/`watcher`/`webhook`/`channel` origins).
4. **Surface Grammar & Mobile UX Discipline**:
   - Adhere strictly to L1 (`1.5px` left rail), L2 (`14px` quiet content container), and L3 (`20px` elevated decision sheet/card) surfaces, neutral inverse confirmation CTA (`theme.colors.ctaNeutral`), semantic theme tokens across all themes/accents, and `0ms` animation under Reduce Motion.
   - Keep Phone bottom tab bar fixed at 4 tabs (`BOTs | Flows | Projects | Settings`) and Project Phone segmented control fixed at 4 tabs (`Chat | Files | Flows | Tasks`); expose Phone conversation history via a top-header History icon opening a bottom sheet.
   - Large audio/video files (`> 30 MiB`, exceeding `MAX_PROJECT_BINARY_STREAM_BYTES`) display a clear desktop-only playback hint on Mobile while still permitting host-side audio transcription (`projects.files.transcribeAudio`, up to 200 MiB) and full timestamped transcript reading.

---

## 2. Phased Delivery Plan

### Batch 0 (P0) — Existing Bug Fixes, Missing Wiring & Phone History

**Goals**: Eliminate all 13 verified defects/stubs and align baseline Phone/iPad & mention behavior.

|   #   | Scope                                                              | Expected Behavior & Contract                                                                                                                                                                                                                                                                                                                                                         |
| :---: | :----------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-1  | Quick Actions (`useProjectQuickActions.ts`)                        | Support all 6 `ProjectActionKind` values: `prompt_bot`, `capture_modal`, `run_automation`, `run_flow` (opens `FlowRunInputSheet` when flow has inputs, otherwise starts directly via `startFlow`), `dispatch_group` (switches active entity to target group and sends/prefills prompt under `projectId`), and `a2ui_form` (prefills/triggers structured form request with Lead BOT). |
| P0-2  | Incoming Share (`incoming-share.tsx`)                              | When sharing text/URL with "Ask Lead BOT" enabled, pass `{ projectId: selectedProject.id }` into `createBotConversation` so the resulting session belongs to the project.                                                                                                                                                                                                            |
| P0-3  | Phone Conversation History (`MobileProjectConversationsSheet.tsx`) | Add a quiet History icon button in `MobileProjectDetailHeader` on compact (`!isPadWide`) layouts opening a bottom sheet listing all project conversations (`allConvs`) with entity badges, timestamps, rollover tags, tap-to-switch, and "New chat".                                                                                                                                 |
| P0-4  | Search Conversation Hits                                           | Retain and render `res.conversations` returned by `projects.search` in a dedicated "Conversations" result section alongside "Files"; tapping switches directly to the conversation.                                                                                                                                                                                                  |
| P0-5  | Clickable `[[wiki-link]]` Preview                                  | Convert `[[target]]` / `[[target\|label]]` / `[[target#heading]]` into interceptable `tidehand-wiki://` links in `formatProjectWikiLinksForPreview` (preserving fenced/inline code); tapping resolves target file inside the project and opens it.                                                                                                                                   |
| P0-6  | Destructive Trash Confirmation                                     | Prompt with a native confirmation dialog before invoking `trashProjectEntry` (explaining files are moved to the host OS Trash).                                                                                                                                                                                                                                                      |
| P0-7  | Read-Mode Checkbox Offset                                          | Strip leading YAML frontmatter via `splitProjectFrontmatter` before applying `toggleMarkdownTaskCheckboxAt` to the Markdown body, then re-join frontmatter losslessly via `joinProjectFrontmatter`.                                                                                                                                                                                  |
| P0-8  | Folder Table i18n & v2 Parity                                      | Localize the `"Name"` header column via `tMobile(...)`; use `updateProjectFrontmatter` when `supportsV2` is true (falling back to `patchProjectFrontmatter` on v1 hosts).                                                                                                                                                                                                            |
| P0-9  | Conflict Copy Extension Preservation                               | Preserve the original extension (`.txt`, `.json`, `.py`, etc.) when saving conflict copies instead of coercing non-CSV files to `.md`.                                                                                                                                                                                                                                               |
| P0-10 | AI Diff Truncation Expansion                                       | Replace silent `hunk.lines.slice(0, 60)` truncation with a collapsible "Show remaining N lines" toggle per hunk.                                                                                                                                                                                                                                                                     |
| P0-11 | Flow & Schedule Offline/ACL Gates                                  | Disable Flow `Run` and Schedule `Run now` buttons when `!isOnline                                                                                                                                                                                                                                                                                                                    |     | !canChat`, preventing futile offline/read-only triggers. |
| P0-12 | Companion Notes Viewer Wiring                                      | Wire the previously unused `onOpenCompanionNotes` callback in `MobileProjectFileViewer` to open sibling `*.notes.md` files for images/audio/PDFs.                                                                                                                                                                                                                                    |
| P0-13 | Project-Scoped `@` File Mentions                                   | Accept optional `projectId` in `composer.mentionCatalog` (and `listMentionEntries`/`readMentionTarget`), validating project read ACL & entity binding, scoping file suggestions to `project.rootPath`, and strictly filtering `excludedSubdirs`. Forward `projectId` from both Mobile and Desktop embedded project chats.                                                            |

**Acceptance Criteria (P0)**:

- All 6 Quick Action types execute end-to-end without silent no-ops; `incoming-share` text/URL sessions appear in the project's conversation list.
- Phone users can open any past project conversation from the header History sheet; Project Search displays both file and conversation hits.
- Tapping `[[note]]` or `[[dir/note|Alias]]` in Markdown Read view opens the matching project file; deleting a file requires confirmation; read-mode checkboxes toggle the exact line even with multi-line YAML frontmatter containing `---` or `- [ ]`-like strings.
- `@` mentions in a project chat list files from `project.rootPath` and never expose files under `excludedSubdirs`.
- `pnpm typecheck`, backend & mobile Vitest suites, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:theme`, `pnpm check:system-skills`, and `pnpm check:assets` all pass.

---

### Batch 1 (P1) — Rich Media, Native Previews, Markdown Editor v2 AI & Per-Hunk Diff

**Goals**: Bring Mobile file viewing, media intelligence, Markdown editing, and AI diff inspection to near-parity with Desktop using zero new native dependencies.

1. **Media & Preview RPC Client (`projectMediaClient.ts`)**: Bind `projects.files.{thumb,analyzeImage,transcribeAudio,preview,pdfInfo,aiInlineEdit,aiInlineEditCancel}` and `projects.changes.revertHunk`.
2. **Gallery View (`MobileProjectGalleryView.tsx`)**: Add `Gallery` mode alongside `List | Table`, rendering 3-column (Phone) / 5-column (iPad) 320px thumbnails fetched via `projects.files.thumb` with concurrency cap (4) and ACL-fenced cache.
3. **Image Viewer & Vision OCR (`MobileProjectImageView.tsx`)**: Wrap `MobileImageLightbox` for pinch-to-zoom/share, add `Source | Notes` companion view (side-by-side on wide iPad), and expose "Extract text (OCR)" (`projects.files.analyzeImage`, gated by `isOnline && canEdit`).
4. **Audio Player & Transcription (`MobileProjectAudioView.tsx`)**:
   - Files `≤ 30 MiB`: E2EE chunked download into ACL-fenced cache + `expo-video` audio playback controls (play/pause, seek bar, `1×/1.25×/1.5×/2×` speed).
   - Files `> 30 MiB`: desktop-only playback notice while preserving host transcription (`projects.files.transcribeAudio`, up to 200 MiB).
   - Clicking `[mm:ss]` timestamps in `<audio>.notes.md` seeks and plays the audio player when loaded locally.
5. **Video, Office (XLSX/DOCX/PPTX), HTML, Code & Binary Fallback (`MobileProjectRichPreview.tsx`)**:
   - Video (`≤ 30 MiB`): chunked download + `MobileVideoPlayer` (`> 30 MiB`: desktop-only notice).
   - HTML/XLSX/DOCX/PPTX (`projects-v2`): `projects.files.preview` rendered via zero-egress `SandboxedWebView` (HTML), multi-sheet tabbed table (XLSX), clean prose (DOCX), and slide cards (PPTX).
   - Code files: monospace font, line numbers, lightweight syntax coloring.
   - CSV: column sort, filter bar, Copy CSV.
   - Unknown binaries (`≤ 30 MiB`): download & open via OS share sheet (`shareFileSafely`).
6. **PDF Deep Reading Enhancements**:
   - Wire `projects.files.pdfInfo` into an Outline bottom sheet jumping via `targetPageSeq`.
   - Wire `MobilePdfPreview` `onExpandFullscreen`.
   - Add "Extract table with AI" action sending page context to Lead BOT.
   - Upgrade PDF companion notes editor to `MobileMarkdownEditor` + `mobileDraftStore`.
7. **Markdown Editor v2 Mobile Parity**:
   - **AI Inline Edit (`MobileProjectAiInlineEditSheet.tsx`)**: Selection-triggered Polish / Make concise / Custom instruction calling `projects.files.aiInlineEdit` (+ Cancel via `aiInlineEditCancel`) with L3 LCS line-diff review (Accept / Retry / Discard).
   - **Outline TOC & In-Doc Find (`MobileDocOutlineSheet.tsx`)**: Powered by `@tidehand/composer-kit` `extractDocumentOutline` + word/reading-time stats.
   - **`[[wiki-link]]` Autocomplete**: Live candidate bar above keyboard when typing `[[query`.
   - **Share / Export**: Share Markdown or standalone zero-egress HTML via `shareFileSafely`.
8. **Per-Hunk Diff Revert (`MobileProjectDiffModal.tsx`)**: Add per-hunk "Revert hunk" (`projects.changes.revertHunk`) plus direct "Open file" and "Jump to conversation" actions.

**Acceptance Criteria (P1)**:

- Gallery, Image OCR, Audio (`≤ 30 MiB` play + `> 30 MiB` transcribe-only fallback), Video (`≤ 30 MiB`), XLSX/DOCX/PPTX/HTML previews, PDF Outline/Fullscreen/AI table extract, AI Inline Edit Diff, Outline TOC, Wiki-link completion, and per-hunk revert all work end-to-end and degrade cleanly on `projects-v1` hosts.
- All newly introduced media/thumbnail caches are purged instantaneously on `acl.updated` or host unpair.

---

### Batch 2 (P2) — Full Project Governance, Automations Closure & Search Deepening

**Goals**: Enable complete Owner administration of existing projects, automations, and search on Mobile.

1. **Full Project Settings & Lifecycle (`MobileProjectSettingsSheet.tsx`, `MobileProjectDirectoryPickerSheet.tsx`, `MobileProjectMemoryPanel.tsx`)**:
   - Edit name, 12 icons × 8 tones, `leadBotId`, `autoRolloverEnabled`.
   - Visual project directory picker for `inboxDir`, `immutableDirs`, and file Move target.
   - Link / unlink BOTs, Group Chats, and Flows (`projects.linkEntity`, `projects.unlinkEntity`).
   - Multi-file shared memory (`projects.memory.list`, `delete`, 6 KiB `MEMORY.md` byte meter) + in-project Memory Proposals review (`projects.memory.proposals.{list,apply,reject}`) synced with Unified Inbox.
   - Export / import config bundles (`projects.config.{exportBundle,importBundle}`), rebuild FTS5 index (`projects.index.rebuild`), archive/unarchive (`projects.archive`), and two-step delete (`projects.delete`, never deleting user files).
   - Projects tab archived section + detail header Project Switcher sheet.
2. **Automations Closure (Flows & Schedules)**:
   - Flows: wire `FlowRunInputSheet` for parameterized runs, tap card to open Flow details/runs, and Owner `+ Link Flow` / `+ New Project Flow` (`FlowEditorModal` + auto-link).
   - Schedules: add `All | Failed | Schedule | Watcher` filters, enable/disable toggle (`schedules.setEnabled`), last-run events inspection (`runs.events`), expandable raw JSON + SHA-256 spec on pending consents, and Owner `+ New Schedule` (`ScheduleEditorModal` wired with `projectId`, `sessions`, `onLoadBotSessions`).
3. **File Creation & Search Deepening**:
   - Expose `thesis` and `csv` in Create Entry dialog; upgrade Move dialog to `MobileProjectDirectoryPickerSheet`.
   - Bind `projects.files.propertiesSummary` for `#tag` / `ext:` quick filter chips.
   - Add `project` and `project_file` result kinds and navigation (`/projects/:id?file=<relPath>`) to `GlobalSearchModal`.

---

### Batch 3 (P3) — Remote Project Creation & Project Sharing (`projects-v3`) + iPad Shortcuts

**Goals**: Complete full lifecycle parity by enabling Owner-only remote project creation and scoped per-project member sharing from Mobile (and Remote Desktop), plus iPad keyboard shortcuts.

#### 3.1 Negotiated Capability `projects-v3`

Add `'projects-v3'` to `packages/remote-protocol`, `src/main/remote/gateway-capabilities.ts`, `src/main/remote-client/capabilities.ts`, and `apps/mobile/src/transport/connectHost.ts`.

#### 3.2 Owner-Only Remote Host Directory Browser & Project Creation

- **RPC Contracts (`owner_only` + `assertOwnerDirectOrigin`)**:
  - `projects.hostDirs.list`: `{ path?: string; showHidden?: boolean }`
    - Default `path` returns curated root entrypoints (`homedir()`, `Desktop`, `Documents`, `Downloads`, plus parent directories of existing projects) or lists immediate subdirectories of `path`.
    - **Security Hardening**:
      - Strictly resolves via `realpathSync` and confines browsing inside `homedir()` (or an explicitly existing project parent root); rejects traversal outside allowed roots and rejects system roots (`/`, `/System`, `/etc`, `/var`, `C:\Windows`).
      - Redacts sensitive dotfiles/system directories by default (`.ssh`, `.gnupg`, `.aws`, `.kube`, `.config`, `Library/Keychains`, TideHand `dataRoot`), and NEVER returns file contents — subdirectories only (`name`, `path`, `hasGit`, `isObsidian`, `alreadyBoundProjectId`, `canBind`).
      - Returns `canBind: false` for forbidden roots (`homedir()`, `dataRoot`, already-bound paths) so UI clearly guides the user to select or create a child folder.
  - `projects.hostDirs.create`: `{ parentPath: string; name: string }`
    - Validates `parentPath` is within allowed browsable roots and not inside `dataRoot` or sensitive directories; validates single-segment safe directory name (no `/`, `\`, `..`, NUL); creates the folder (`mkdirSync(..., { recursive: false })`) and returns the new bindable directory entry.
- **Mobile UI (`MobileProjectCreateSheet.tsx`)**:
  - Triggered via `+` button in Projects tab header (visible only when `isOnline && isOwner && supportsProjectsV3`).
  - Step/Form flow: Pick or create host folder (using `projects.hostDirs.list` / `create`) → choose Starter Template (`projects.templates.list`: `blank` / `investing-v1`) → name, 12×8 identity, and Lead BOT → submit `projects.create` → navigate directly into the new Project Studio.

#### 3.3 Least-Privilege Scoped Project Sharing (`projects.sharing.list` / `projects.sharing.update`)

- **Why Scoped RPCs Instead of Exposing `remote.savePrincipal`**:
  - `remote.savePrincipal` mutates host-wide capabilities, quotas, bots, and flows and intentionally remains in `LOCAL_ONLY_ACTIONS`.
  - Project-scoped RPCs enforce principle of least privilege while unlocking sharing on both **Mobile Owner** and **Remote Desktop Owner**:
- **RPC Contracts (`owner_only` + `assertOwnerDirectOrigin`)**:
  - `projects.sharing.list`: `{ projectId: string }`
    - Returns non-owner paired principals projected strictly for `projectId`: `{ members: Array<{ principalId, displayName, preset, version, mode, conversationMode, excludedSubdirs, missingBoundExecutorsCount }> }`.
  - `projects.sharing.update`: `{ projectId: string; principalId: string; expectedVersion: number; mode: 'none' | 'view_only' | 'collaborate'; conversationMode?: 'isolated' | 'shared'; excludedSubdirs?: string[]; syncBaseExecutors?: boolean }`
    - Rejects modifying `'owner'` or granting `'manage'` to non-owners.
    - Validates `excludedSubdirs` (max 64 normalized relative paths, no traversal).
    - Atomically updates ONLY `projects.grants[projectId]`, `projects.scopes[projectId]`, and (when `syncBaseExecutors` is true and `mode !== 'none'`) upgrades missing bound BOT/Group grants from `'none'` to the minimum required mode (`read_only` for `view_only`, `chat_isolated` for `collaborate`) — never downgrading existing broader grants and never touching unrelated capabilities/quotas.
    - Increments principal `version` with optimistic `expectedVersion` conflict detection and emits `acl.updated` so all affected remote devices reconcile and purge fenced caches immediately.
- **Mobile UI (`MobileProjectSharingSheet.tsx`)**:
  - Embedded inside Project Settings (visible when `isOnline && isOwner && supportsProjectsV3`).
  - Mirrors Desktop `ProjectSharingSection.tsx`: per-member role picker (`None | View only | Collaborate`), `Isolated | Shared` conversation toggle, visual `excludedSubdirs` multi-select using `MobileProjectDirectoryPickerSheet`, `syncBaseExecutors` checkbox when missing executors exist, and Save with optimistic conflict retry.

#### 3.4 iPad Hardware Keyboard Shortcuts

- Wire OTA-safe iPad Project Studio hardware key commands (`search`, `newSession`, `escape`) via `useKeyCommand` without hijacking global `toggleSidebar` (`Cmd+\`) or requiring native module fingerprint changes.

---

### Post-P3 Polish — Empty-Conversation Creation Guard & Unified Project Conversation List

**Goals**:

1. **Prevent Duplicate Empty Conversations**: Eliminates silent multi-tap creation of empty conversations when a user taps `+` / `New conversation` / `/new` / `Cmd+N` while the active conversation is already empty (e.g., displaying `No conversations yet` / `当前没有对话` with zero messages and no active run).
2. **Project Conversations List Parity with BOT `SessionSwitcherModal`**: Aligns the Project conversation popup (`MobileProjectConversationsSheet`) and iPad/Desktop project conversation rails with the BOT conversation list grammar — supporting text search, 4-way status filter pills (`All | Running | Needs you | Archived`), collapsible `Automation & source records (N)` folding for non-chat system sessions (`schedule`, `call`, `channel`), inline row actions (Stop, Pin/Unpin, Rename, Compact, Export, Archive/Restore, Delete), and zero nested box-in-box cards.

**Contracts & Expected Behavior**:

- **Backend (`projects.conversations.list`)**:
  - Accepts optional `includeArchived?: boolean` (defaults to `false` for backward compatibility).
  - Enriches each `ProjectConversationSummary` with optional backward-compatible fields: `purpose?: 'chat' | 'schedule' | 'call' | 'channel'`, `archived?: boolean`, `pinned?: boolean`, and principal-scoped `runtimeSummary?: ConversationRuntimeSummary` (matching `conversations.list` and `groupChats.sessions.list` so non-owner read cursors remain isolated).
  - Existing ACL result filters (`filterProjectConversations`) continue enforcing per-session access and `excludedSubdirs` redaction.
- **Empty-Conversation Creation Guard**:
  - When triggering new conversation creation (header `+`, conversation list `+ New conversation`, `/new`, or `newSession` shortcut) while the active session is either absent (`undefined`) or a non-archived normal `chat` session with 0 messages and no active/queued run:
    - Do **not** invoke `conversations.create` / `groupChats.sessions.create`.
    - Switch to the Chat pane/tab if currently viewing Files/Flows/Tasks, and show a deduplicated toast (`common.session.alreadyEmptyHint`: `"Already in an empty conversation — start typing directly"` / `"当前已是空对话，可直接开始输入"`).
  - Active archived sessions or automation/system sessions (`purpose !== 'chat'`) never block creating a fresh user conversation.
  - Guard concurrent double-taps with an in-flight ref so rapid taps when leaving a non-empty conversation create at most one new session.
  - Default active session resolution in a Project ignores archived and non-chat (`purpose !== 'chat'`) sessions so opening a project never auto-lands inside an automation log.
- **Project Conversation List UI & Legacy Host Fallback**:
  - Mobile merges local `useChatStore` / `useRunStreamStore` metadata into project conversation rows so older Hosts without the enriched fields still reflect local `purpose`, `pinned`, `archived`, and live `running` state gracefully.
  - Non-chat (`purpose !== 'chat'`) sessions are folded by default under `Automation & source records ({count})` in the `All` tab (matching `SessionSwitcherModal`), while still discoverable via search or tapping to expand.
  - Multi-member projects additionally expose optional member filter chips alongside the 4 status filter pills; single-member projects keep the exact clean 4-pill layout of BOT `SessionSwitcherModal`.

**Acceptance Criteria**:

- Repeatedly tapping `+` (or `+ New conversation` / `/new` / `Cmd+N`) while on an empty Project, BOT, or Group conversation creates 0 duplicate sessions and displays the deduplicated toast hint.
- Tapping `+` while on a non-empty conversation (or viewing an archived/automation session) creates exactly one fresh session even under rapid double-tap.
- Mobile Project conversation sheet (and iPad/Desktop history rails) render search, `All | Running | Needs you | Archived` filter pills with counts, folded `Automation & source records (N)` toggle, status dots, active checkmark, and inline row actions matching BOT `SessionSwitcherModal`.
- `projects.conversations.list` returns `purpose`, `archived`, `pinned`, and principal-scoped `runtimeSummary` with `includeArchived: true`, while keeping default `includeArchived: false` backward-compatible.

---

## 3. Verification & Governance Sync

Every batch PR MUST pass:

- `pnpm typecheck`
- Relevant backend & mobile `vitest` test suites
- `pnpm check:i18n`
- `pnpm check:terminology`
- `pnpm check:theme`
- `pnpm check:assets`
- `pnpm check:system-skills` (updating `resources/system-skills/`, a monotonic `_versions/*.md` record, and `src/main/capabilities/product-catalog.ts` whenever user-facing capabilities/tools/settings change).
