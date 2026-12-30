# Dual-Platform Sessions Tab & Unified Conversation List

TideHand provides a dedicated first-class **Sessions** destination across Desktop, iPad/Android Tablet, and iPhone, consolidating 1:1 BOT conversations, Multi-BOT Group Chats, and Project-bound conversations into a single scannable workspace.

## 1. Navigation Alignment

- **Desktop Activity Rail**: Defaults to 6 primary destinations in order (**BOTs**, **Flows**, **Projects**, **Sessions**, **Schedules**, **Inbox**) plus **`···`** (**Runs**, **Library**, **New Window**). Layout persistence migrates seamlessly from `tidehand.railLayout.v1` / `v2` to `tidehand.railLayout.v3` by placing **Sessions** right after **Projects** for default layouts while preserving existing custom ordering. **Sessions** uses the `chat` glyph and **BOTs** uses the `bot` glyph to stay visually distinct and aligned with Mobile.
- **iPad & Android Tablet**: `TabletNavigationRail` places **Sessions** right after **Projects** (**BOT**, **Flows**, **Projects**, **Sessions**, **Schedules**, **Runs**, **Inbox**, **Library**) and mounts a persistent `TabletSessionsMasterPane` outside `<Stack />` (docked Master column in `expanded`, slide-over drawer in `medium`).
- **iPhone**: The floating Liquid Glass bottom tab bar expands cleanly to 5 tabs (**BOT**, **Flows**, **Projects**, **Sessions**, **Settings**), with paired cold launch landing on **BOT**.

## 2. Four-Zone Conversation Hierarchy & Rich Card Details

Both Desktop and Mobile partition sessions via shared `@tidehand/composer-kit` (`partitionUnifiedSessions`):

1. **Needs you**: Active conversations in `awaiting`, `error`, or `unread_done` states (collapsible per host; automatically re-expands when new attention items arrive).
2. **Pinned**: Starred conversations across BOTs, Group Chats, and Projects (collapsible per host).
3. **Recent**: Cross-workspace recent threads ordered by latest activity (`updatedAt`), deduplicated against Needs you and Pinned. Across Desktop, iPad, and iPhone, Recent defaults to **5 rows** with exact total counts, expands up to **20 rows** via **Show N more / Show less**, and collapses cleanly via the section header with per-host persistence (auto-expanding temporarily while searching).
4. **Workspaces**: Default grouping showing unscoped **BOTs** followed by **Project** folders (retaining full ownership visibility even for pinned/awaiting threads), with instant switching to **By BOT & group chat** or **Timeline** views and **Comfortable / Compact** density across both Desktop and Mobile.

Each zero-box-in-box session row follows a calm three-line layout:

- **Line 1**: Unified 6-state indicator (with animated running pulse on both Desktop and Mobile), subtle origin icon for non-chat sources (`schedule`, `channel`, `call`, `group`), title (with naming state), pin star, and synchronized relative timestamp.
- **Line 2**: Role-aware sanitized plain-text snippet (`resolveSessionCardSnippet`) — prefixes user-authored trailing messages (`You:`) and replaces duplicate title echoes with concise state hints (e.g., waiting for reply / sent without reply) while prioritizing formatted error summaries on failure.
- **Line 3**: Layered metadata showing a `14px` entity avatar/color anchor + BOT/Group name (always preserved inside the unscoped BOTs group), optional project folder tag, effective model label (resolving session override → BOT selection → workspace default model and friendly route names), optional high-signal badge (`Needs you`, `Queued N`, or `Plan`), and `tabular-nums` turn count.

Automated schedule/channel/call records apply smart noise suppression: failed, awaiting, running, pinned, or unread automated sessions always surface, while read automation history stays hidden unless toggled in the Filter & display sheet/menu. Mobile (iPhone & iPad) also provides a top-bar **New session** picker and unified Bottom Sheets for filtering/grouping/density and full per-session actions (stop, pin, rename, regenerate title, mark read, open in project, archive, restore, delete).

## 3. Focused Project Conversation Stage (Desktop)

Clicking any conversation inside **Sessions** keeps the Desktop Activity Rail anchored on **Sessions** (`#/sessions/...`). Project-bound conversations open directly in a focused conversation stage with a compact top-left **ProjectName · Open in Project ↗** pill so users can scan multiple threads continuously without triggering automatic sidebar collapse.

## 4. Backend Aggregation & Security Invariants

- **`sessions.overview` (`sessions-hub-v1`)**: Single-shot RPC aggregating visible BOT sessions, Group Chat sessions, and Project workspaces with O(log N) indexed preview resolution, sanitized plain-text snippets (zero raw A2UI JSON or inline secrets), model + reasoning labels, and turn counts.
- **Privacy Isolation & ACL**: Strictly excludes `privacyIsolated` projects and their sessions (`isSessionVisibleForActiveProject`), and filters non-owner results per BOT, Group Chat, and Project read/conversation ACL while recomputing `counts` and `workspaces`.
- **Legacy Remote Host Fallback**: Clients connected to hosts without `sessions-hub-v1` degrade gracefully via `buildLegacySessionsOverviewFallback`.
