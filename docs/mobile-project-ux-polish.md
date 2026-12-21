# Mobile Project UX Polish — Design Specification

> **Status**: Approved design specification (P0 + P1)
> **Scope**: Close Mobile (iPhone & iPad) visual polish, usability, and Desktop parity gaps across Project Files, Document Viewer, Document Properties, Project Conversations, and Project Schedules without introducing any new native modules.

---

## 1. Visual & Functional Improvements

### P0-1. Document Viewer Header & Unified More Sheet (`MobileProjectFileViewer.tsx`)

- **Problem**: On compact Phone screens (390pt), placing `Outline`, `Export`, `Related (0)`, and `Edit` text buttons side-by-side on the single top bar squeezes even 9-character filenames (`AGENTS.md` -> `AGENT...`). Export used a bare `Alert.alert` without Copy Markdown.
- **Design**:
  - In read mode on compact Phone screens, keep `< <filename>` spacious (`flex: 1, minWidth: 0`), showing only the primary `Edit` button (when editable) plus a compact `···` More trigger (with a subtle indicator dot when `relatedConversations.length > 0`). On wide iPad (`isWide`), keep `Split` toggle accessible alongside `Edit` + `···`.
  - Tapping `···` opens a calm L3 Bottom Sheet (`SafeModal`) with `1.5px` Reicon rows: `Outline` (Markdown), `Copy Markdown` (copies to OS clipboard + success toast), `Export Markdown` / `Export standalone HTML` (`shareFileSafely`), `Related conversations (N)` (toggles inline L2 card), `Companion notes` (when present), and `Source / Preview` (HTML).

### P0-2. Document Properties Alignment, i18n & Safe Editing (`MobileFrontmatterEditor.tsx`)

- **Problem**: Value `Pressable` misaligned vertically against property key labels; add-property type pills (`text/tags/date/number/boolean`) and placeholders (`key`/`value`) were hardcoded English; submit was a tiny bare `✓` with no Cancel button; `boolean` type showed a free-text input; permanent `⊗` delete buttons risked accidental taps while reading.
- **Design**:
  - Align key and value baselines cleanly (`justifyContent: 'center'`, `minHeight: 28`).
  - Localize all property types and placeholders in both `en` and `zh-CN`.
  - Render an interactive `true / false` pill toggle when adding a `boolean` property.
  - Replace the tiny bare `✓` with explicit `Cancel` + neutral inverse `Save` CTA (`theme.colors.ctaNeutral`, disabled until key is non-empty).
  - Remove always-visible `⊗` delete circles from casual reading rows; expose a clear `Remove` action inside the active inline edit row (and tag chip `×`) with a 5-second Undo Toast restoring the removed property.

### P0-3. Files Tab Decluttering & Pinned Separation (`ProjectMobileViews.tsx`, `MobileProjectSheets.tsx`)

- **Problem**: Opening `Files` stacked 7 vertical chrome bars before the first file row; Pinned files lacked a clear divider when no Table/Gallery mode pills appeared, and pinned rows lacked a `···` action menu.
- **Design**:
  - Move `Camera / Photos / Files` capture tiles into the `+` Create & Import Bottom Sheet (mirroring Chat Composer `+`: 3-column media quick-action tiles on top, `New Markdown / Thesis / CSV / Folder` rows below).
  - Show `#tag` quick-filter chips only while the search input is focused or a search query is active.
  - Collapse `List / Table / Gallery` view switching into a compact icon button beside Sort / `+` on the single filter row.
  - Add a hairline bottom divider (`borderBottomWidth: hairlineWidth`, `paddingBottom: 10`) on the `Pinned` section, render a quiet `"Files"` section header below it when pinned files exist, and add the trailing `···` action button on every pinned file row.

### P0-4. Conversations Sheet Lifecycle & Header Polish (`MobileProjectConversationsSheet.tsx`, `app/projects/[projectId]/index.tsx`)

- Auto-close `historySheetOpen` (and project modals) whenever `!isFocused` so navigating to `/schedules/:id`, `/bots/:id`, or `/groups/:id` never leaves a stale modal overlay.
- Add a minimal sheet grabber and explicit `×` close button beside `+ New conversation`.
- Label the multi-member filter default chip `"All members"` / `"全部成员"` so it never duplicates the status row's `"All"` chip.

### P1-1. Project Conversations Desktop Parity (`MobileProjectConversationsSheet.tsx`, `projectConversationHelpers.ts`, `useProjectConversationActions.ts`)

- **Timestamps & Recency Grouping**: Display compact `tabular-nums` timestamps (`Just now / HH:mm / Yesterday / MM/DD`) on every row and group rows into `Pinned`, `Today`, `Previous 7 days`, and `Earlier` sections.
- **Server-Side Message-Body Search (`matchedSnippet`)**: Debounce-query `projects.conversations.list({ projectId, query, includeArchived: true, limit: 120 })` while falling back immediately to local filtering during debounce, rendering sanitized `matchedSnippet` in the subtitle.
- **`Current file` Filter Chip**: When a project file is currently open, expose a compact `Current file` toggle chip to filter conversations referencing that file.
- **Structured In-Sheet Action Panel** (zero stacked `<Modal>`): Replace the crowded 2-row pill tray with a clean in-sheet L2/L3 action menu using `1.5px` Reicon glyphs covering: Stop, Pin/Unpin, Rename, Mark read, Compact context, Export Markdown, **Save to project note** (sanitizing `..`, retrying `FILE_ALREADY_EXISTS` with `-HHmmss`, falling back to root if `inboxDir` is excluded, offering "Open" inline/toast action), **Open in BOT / Group Chat**, **Open referenced file**, Archive/Restore (**with 5-second Undo inline/toast notice**), Delete (confirmed), plus confirmed **Clean up empty chats (N)** when `>= 2` redundant idle unpinned empty chats exist.

### P1-2. Project Schedules Cards (`ProjectMobileViews.tsx`, `MobileProjectStudioStages.tsx`)

- Add a quiet `chevronRight` cue on clickable schedule rows.
- Gate `/schedules/:id` route navigation on `props.isOwner`; non-owner collaborators open a calm read-only inspection modal instead of hitting an unauthorized global page.
- Format schedule cadence with human-readable formatting (`formatScheduleHuman`) rather than raw cron strings.

---

## 2. Acceptance Criteria

1. On iPhone (390pt), opening `AGENTS.md` shows the full filename without truncating to `AGENT...`, with `Edit` + `···` opening a clean More sheet (Outline, Copy Markdown, Export Markdown/HTML, Related conversations).
2. `MobileFrontmatterEditor` aligns keys and values cleanly, translates all type chips & placeholders, supports boolean toggle + Cancel/Save CTA, and moves deletion into edit mode with Undo Toast.
3. `Files` tab cuts top chrome from 7 bars to 3 rows (moving Camera/Photos/Files into `+` sheet, collapsing `#tag` chips until search focus, compacting view switcher), clearly separates `Pinned` files with a hairline divider + section label, and exposes `···` on pinned rows.
4. `MobileProjectConversationsSheet` closes automatically on route navigation, shows timestamps, recency groups, message-body search snippets, `Current file` filter, clean Reicon action panel with Save to project note / Open in BOT / Open referenced file / Archive Undo Toast / Clean up empty chats.
5. Project Schedules cards show `chevronRight` affordance, human-readable cadence, and Owner-only `/schedules/:id` gating with read-only collaborator fallback.
6. `npm --prefix apps/mobile run typecheck`, `npm --prefix apps/mobile test`, `pnpm lint`, `pnpm typecheck`, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:theme`, `pnpm check:code-health`, `pnpm check:system-skills`, and live simulator before/after screenshot verification all pass.
