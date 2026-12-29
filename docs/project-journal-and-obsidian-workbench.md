# Project Daily Journal Closure & Obsidian Knowledge Workbench (`projects-v10`)

## Overview

`projects-v10` upgrades TideHand Projects with an opt-in per-project **Daily Journal** workflow and first-class **Obsidian-compatible knowledge workbench** capabilities across Host, Desktop, and Mobile — while keeping ordinary projects uncluttered by default.

## Key Capabilities

### 1. Opt-In Per-Project Daily Journal

- **Per-project switch (`manifest.dailyNote.enabled`)**: Controlled in **Project Settings → Workflow** (default `false` for blank/ordinary projects; automatically enabled for `personal-ops-v1` `journal` focus-mode projects or existing projects that already configure `dailyNote.pathTemplate`).
- **One-click entry points**:
  - Desktop: bare-at-rest Today's Journal button in the Project left rail/header, `Cmd+Shift+D` / `Ctrl+Shift+D`, and `Cmd+K` command actions (gated on `dailyNote.enabled`).
  - Mobile: Today's Journal header action, `focusModes` selector in `MobileProjectCreateSheet`, full `templateId` / `append_daily` / structured-fields capture modal support in Project Quick Actions, and dynamic `dailyNote.pathTemplate` resolution in Quick Capture and Incoming Share.
- **Template-unified Calendar & Daily Navigation (`projects.journal.openOrCreate`, `projects.journal.neighbors`, `projects.journal.rolloverTasks`)**:
  - Clicking empty dates in Calendar View uses the project's daily document template (or `.obsidian/daily-notes.json` template, falling back to YAML frontmatter + ISO date heading).
  - Daily notes render a calm `← Prev · YYYY-MM-DD · Next →` navigation bar plus an optional 1-click L1 banner (controlled by `manifest.dailyNote.rolloverUnfinishedTasks`) to carry over unchecked `- [ ]` tasks from the previous daily note.

### 2. Zero-Friction Editing & Obsidian Syntax Alignment

- **Live Preview by default**: Editable `.md` files open directly in Live Preview (with persisted user preference to switch back to Read / Split / Source at any time).
- **Red-link creation & hover preview**: Clicking an unresolved `[[New Note]]` creates and opens it; hovering over existing `[[links]]` previews the target note in an L2 floating card.
- **Slash & tag completions**: CodeMirror 6 adds `/template`, `/time`, `/link`, empty-line `/ai` inline generation, and inline `#tag` autocomplete.
- **Obsidian syntax**:
  - Read-only `.obsidian/` config detection (`daily-notes.json`, `templates.json`, `app.json`) — never writes to `.obsidian/`.
  - Inline `#tags` (including nested `#a/b` and Unicode/CJK tags) and frontmatter `aliases` indexed alongside YAML frontmatter tags.
  - Foldable Callouts (`> [!NOTE]`, `[!TIP]`, `[!WARNING]`, etc.) and `![[image|width]]` / `![[note#heading]]` transclusion rendering (host-and-project scoped preview cache with TTL).

### 3. Knowledge Workbench & Cross-File Tasks

- **Multi-tab, history & dual-document split**: Desktop Projects support multiple open file tabs, `Cmd+[` / `Cmd+]` navigation history, and a secondary side-by-side document split pane.
- **Unified Context Rail (`projects.files.context`, `projects.files.linkMention`)**: Consolidates Outline, Backlinks (alias-aware), Outgoing Links, Unlinked Mentions (with 1-click link conversion), and Related Notes on Desktop (with Mobile RPC clients shipped in `projectV10Client.ts` ready for follow-up Mobile drawer UI).
- **Nested Tag Tree & Cross-File Tasks (`projects.tasks.list`, `projects.tasks.toggle`)**: Browse hierarchical `#tags` and aggregate all Markdown `- [ ]` / `- [x]` tasks across the project (grouped by Overdue / Today / Upcoming / Undated) with atomic write-back toggles and File History snapshots.
- **Command & Quick-Create UX**: `Cmd+P` offers "Create note" on Enter when no exact match exists; global `Cmd+K` exposes Project and Daily Journal commands.

## Security & Compatibility

- All `projects-v10` read endpoints enforce `excludedSubdirs` filtering (zero existence oracle, including `.obsidian` template references).
- All `projects-v10` write endpoints require `collaborate` ACL, honor `immutableDirs` and `excludedSubdirs`, block writes into `.obsidian/`, capture Local File History snapshots, and write atomically.
- `.obsidian/` is strictly read-only.
- Older hosts without `projects-v10` degrade gracefully on Desktop and Mobile.
