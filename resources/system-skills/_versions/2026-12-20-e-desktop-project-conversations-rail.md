# 2026-12-20-e — Desktop Project Conversations Rail Optimization

- Documented Desktop Project Left Rail `Conversations` tab parity and Project-space workflows in `docs/desktop-project-conversations-rail.md`.
- Enriched `ProjectConversationSummary` (`src/shared/projects.ts`) and `listProjectConversations` (`src/main/domains/projects/lifecycle.ts`) with optional backward-compatible `version`, `forkedFromSessionId`, and sanitized message-body search (`matchedSnippet` with A2UI plain-text resolution and secret redaction).
- Added `ProjectConversationsPanel.tsx` and pure helpers/tests (`project-conversations.ts`, `project-conversations.test.ts`) wired into `ProjectLeftRail.tsx` and `ProjectPage.tsx`:
  - Full search across conversation titles, members, referenced files, and message contents with keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`/`Escape`).
  - 4-way status filter tabs (`All | Running | Needs you | Archived`) with `tabular-nums` counts, conditional multi-member filter chips, and an optional `Current file` filter when a file is open.
  - `Pinned` section, recency buckets (`Today`, `Previous 7 days`, `Earlier`), and collapsible `Automation & source records (N)` (auto-expanded when searching).
  - 6-state indicator dots, `0px` layout-shift hover/focus `Stop` & `···` reveal, double-click rename, and identical right-click context menu via `AnchoredMenuPortal` supporting Stop, Pin/Unpin, Rename, Mark read/unread, Compact context, Export Markdown, Save to project note, Save as Flow, Open in BOT/Group, Open referenced file, View previous rollover conversation, Archive/Restore (with 5-second Undo toast), and Delete (with BOT impact preview / Group confirmation).
  - Guarded `+` new-conversation creation (preventing duplicate empty sessions) and confirmed cleanup of redundant empty conversations.
- Updated `src/main/capabilities/product-catalog.ts` (`projects` capability) and bilingual Desktop i18n catalogs (`packages/i18n/src/catalogs/{en,zh-CN}/desktop/projects.ts`).
