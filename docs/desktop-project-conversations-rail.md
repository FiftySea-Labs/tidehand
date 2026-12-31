# Desktop Project Conversations Rail Optimization

> **Status**: Design specification & implementation record
> **Scope**: Upgrade the Desktop Project Left Rail (`Conversations` tab) and Desktop Project conversation lifecycle (`ProjectPage`, `ProjectLeftRail`, `ProjectChatPane`) to full parity with the BOT `SessionPopover` / Group `GroupSessionPopover` experience, plus essential Project-space operations and empty-conversation creation guards.

---

## Project reading and conversation status

- Desktop opens and restores project files with chat minimized. The bottom-right button resumes floating chat. Your choice of split, floating or minimized chat applies while switching files. Closing the last document returns to chat. Drag the window from empty header space.
- In progress includes active runs and conversations awaiting input. Successful and partially successful history does not indicate current activity. Update the serving desktop to correct stale indicators on paired devices.
- The project rail keeps Files, Chats and Checklist readable at every supported width. Checklist collects Markdown checkboxes and tags. Selecting a task opens its source. Save or resolve outstanding edits before toggling the original checkbox. Older hosts without a source version allow navigation only. Schedules on mobile shows project automations.
- Select folders to save a Search scope beside file search. Clear it to search the whole project. The scope changes search only.
- A focused composer may offer a new conversation after eight messages if a previously unseen folder replaces a clear focus (at least two files in one directory and a strict majority of known references). Stay keeps the current file attached and silences that suggestion for this conversation and folder during the visit. Removing the reading reference suppresses the suggestion. Opening a file never sends a message.

## 1. Problem Statement

On Desktop, the Project Left Rail's `Conversations` tab currently lags behind the BOT `SessionPopover`:

- No status filter tabs (`All | Running | Needs you | Archived`) or counts; archived conversations are completely unreachable.
- No recency grouping (`Today`, `Previous 7 days`, `Earlier`), no `Pinned` section, and no collapsible `Automation & source records` fold (so delegation/schedule records like `Delegation · … (Auto)` clutter normal conversations).
- No live 6-state runtime indicators (`awaiting`, `error`, `running`, `unread_done`, `draft`, `idle`) or queue/fork/rollover cues.
- Search only matches titles, entity names, and referenced file paths — not message contents.
- No hover `···` button and no right-click context menu on conversation rows, leaving users unable to pin, rename, compact, export, archive, restore, or delete conversations from inside a Project.
- No Project-space conversation workflows (saving a conversation directly as a Markdown note in the project, filtering by the currently opened file, jumping to a referenced file, opening in the full BOT/Group view, or cleaning up accumulated empty conversations).
- Clicking `+` in `ProjectChatPane` spawns duplicate empty `"New conversation"` rows even when already in an empty conversation, while `+` in `ProjectLeftRail` only clears `activeSessionId` and falls back to the first conversation instead of starting fresh.

---

## 2. Requirements & Interaction Design

### 2.1 Search, Filtering & Grouping

1. **Unified Search Bar + Guarded `+` Action**:
   - Search bar with leading `search` icon, clear `×` button, and keyboard navigation (`ArrowDown`, `ArrowUp`, `Enter`, `Escape`).
   - Searches across conversation title, member name, referenced project file paths, and sanitized message content (displaying a 1-line matched snippet when matched inside message bodies).
   - Guarded `+` New Conversation button:
     - When the active conversation for the target member is already an empty live `chat` session (`messageCount === 0`, `!archived`, `purpose === 'chat'`, not running), do not spawn a duplicate session — focus the chat pane and show the deduplicated toast (`common.session.alreadyEmptyHint`).
     - When leaving a non-empty, archived, or system session, create at most one fresh session (with an in-flight guard against double-clicks).
     - If the user has filtered the rail to a specific bound BOT/Group, `+` targets that member; otherwise it targets `activeEntity`.
2. **4-Way Status Filter Pills**:
   - `All` / `Running` / `Needs you` / `Archived` using `@tidehand/composer-kit` `matchesSessionFilter` with `tabular-nums` counts (omitted when `0`).
   - Kept visible alongside search so users can seamlessly search both active and archived conversations.
3. **Contextual Project-Space Filters**:
   - **Member Filter Chips**: Shown only when the project has more than one bound member (BOTs + Group Chats); omitted on single-member projects to eliminate redundant chrome.
   - **Current File Filter Pill**: Shown only when a file is currently open in `ProjectFileStage`; toggles filtering the conversation list to sessions referencing that file.
4. **Scannable Grouping & Row Grammar**:
   - `Pinned` group at the top (non-archived views), followed by recency buckets (`Today`, `Previous 7 days`, `Earlier`) via `groupSessionsByRecency`.
   - Non-chat automation/source records (`purpose: 'schedule' | 'call' | 'channel'`) folded into a collapsible `Automation & source records (N)` section in the `All` tab (auto-expanded while searching so matches are never hidden).
   - Each row displays at most one leading 6-state indicator dot (or active current dot / schedule clock), title + compact semantic pills (`Needs you`, `+N`, source badge, `Fork`, rollover cue), secondary metadata (`entityName` + primary referenced file or matched message snippet), and a right-aligned `tabular-nums` timestamp that swaps in place (`0px` layout shift) on `:hover` / `:focus-within` / `.is-menu-open` to reveal contextual `Stop` (when running) and `···`.
   - Double-clicking an active non-system row opens Rename directly.

### 2.2 Unified Context Menu (`···` Button & Right-Click)

Rendered via `AnchoredMenuPortal` (same menu for hover `···` click and row `onContextMenu`), permission-aware (`canWrite`, `archived`, `kind`, `isSystem`):

- **Stop** (when `runtimeState === 'running'` — cancels active run via `runs.cancel`)
- **Pin / Unpin** (`conversations.setPinned` / `groupChats.sessions.setPinned`, non-system & non-archived)
- **Rename** (`conversations.rename` / `groupChats.sessions.rename`, non-system & non-archived)
- **Mark as unread / Mark as read** (`conversations.markUnread` / `markRead` / `groupChats.sessions.*`)
- **Compact context** (BOT non-system & non-archived with messages, via `conversations.compact`)
- **Export Markdown** (BOT conversations via `exportBotSessionMarkdown`)
- **Save to project note** (BOT conversations when `canWrite`: exports Markdown and saves as a sanitized `.md` note in `project.inboxDir` or project root via `projects.files.createEntry`, refreshes the file tree, and offers an immediate "Open" toast action)
- **Save as Flow** (BOT non-system & non-archived when BOT is active: selects conversation, opens chat, prefills Flow distillation prompt)
- **Open in BOT / Open in Group Chat** (navigates to `bots/<botId>/<sessionId>` or `groups/<groupId>/<sessionId>`)
- **Open referenced file** (when `referencedRelPaths.length > 0`, opens the primary referenced file in `ProjectFileStage`)
- **View previous conversation** (when `rolloverFromSessionId` is present)
- Divider
- **Archive / Restore** (non-system or archived; archiving shows a 5-second Undo toast restoring the session and smoothly switches away if active)
- **Delete…** (BOT: `DeleteSessionModal` with `conversations.deletePreview` impact counts; Group: confirmation modal calling `groupChats.sessions.delete` with `confirmed: true, confirmedHighRisk: true`)

### 2.3 Redundant Empty Conversations Cleanup

- When `>= 2` idle, unpinned, non-archived, `0`-message `chat` conversations exist (excluding the single active empty chat if currently selected), expose a quiet `Clean up empty chats (N)` option in a compact `···` menu beside `+` (hidden otherwise) with a confirmation modal that safely deletes only redundant empty conversations.

### 2.4 Strict Project Isolation, Cross-View Project Badges, Composer Alignment & Portal Menus

- **Strict Project-Only Scoping**: `projects.conversations.list` strictly requires `projectId === project.id` for **both** 1:1 BOT sessions (`bot_sessions`) and Group Chat sessions (`group_sessions`), ensuring unscoped BOT/Group-list conversations and sessions belonging to other projects never appear inside a project's conversation list.
- **Owning Project Badge Outside Projects**: In BOT and Group Chat conversation lists outside a Project (Desktop `SessionPopover` / `GroupSessionPopover` and Mobile `SessionSwitcherModal` / `GroupInspectorModal`), any conversation with a `projectId` matching an authorized project displays a compact `folder` + project-name badge directly to the right of the conversation title (truncated safely with tooltip on Desktop; omitted when `projectId` is absent or unauthorized).
- **Embedded Project Chat Spacing & Alignment**: Define `--workspace-inset: 28px` at `:root` (`tokens.css`) alongside `--workspace-measure: 700px` (with `--workspace-inset: 12px` in `.embedded-chat-pane.is-compact`) so embedded `BotComposer` / `GroupComposer` docks inside `ProjectChatPane` inherit the standard `18px` bottom breathing room (`14px` in compact Split/Floating modes) and align cleanly with `.transcript`.
- **Top-Level Portal Menus**: Render `ProjectLeftRail` file/folder row `···` (and right-click) menus, `+` create-entry menu, and `ProjectChatPane` entity switcher via `AnchoredMenuPortal` (`project-portal-menu`) so menus are never clipped by `<Collapse>`, scroll containers, or floating panes.

---

## 3. Backend Contract & Backward Compatibility

`ProjectConversationSummary` (`src/shared/projects.ts`) and `listProjectConversations` (`src/main/domains/projects/lifecycle.ts`) are extended strictly with optional fields:

- `version?: number` — session optimistic concurrency version (eliminates extra lookup before `conversations.rename/archive/restore`; Desktop still falls back to `conversations.list` when connected to older remote hosts that omit `version`).
- `forkedFromSessionId?: string` — enables the `Fork` badge on forked BOT sessions.
- `matchedSnippet?: string` — populated only when `query` is provided and matches a non-compaction message inside the session (using `resolveUserMessagePlainDisplayText` to suppress legacy `[A2UI Action]` JSON and `redactSecretTokens` to prevent secret leakage).

Existing ACL enforcement (`filterProjectConversations` in `src/main/remote/acl/project-result-filters.ts`) remains intact and enforces per-session read authorization and `excludedSubdirs` redaction on every returned row.

---

## 4. Failure Handling & Edge Cases

- **Older Remote Hosts**: If `conv.version` is `undefined`, Desktop resolves the session's current `version` from `conversations.list({ botId, includeArchived: true })` before invoking `conversations.rename`, `conversations.archive`, or `conversations.restore`.
- **Active Run on Delete**: `conversations.delete` / `groupChats.sessions.delete` reject with `CONVERSATION_BUSY` if a run is active; the modal surfaces the error cleanly without closing or losing state.
- **Read-Only Remote Collaborators**: `Save to project note` is hidden when `!canWrite`; failed write RPCs surface localized error toasts.
- **Active Session Archived or Deleted**: Automatically switches `activeSessionId` to the next active chat session of the same entity (or `undefined`), never leaving the user stranded on a deleted/archived thread.
- **Default Session Selection**: `ProjectChatPane` skips archived and non-chat (`purpose !== 'chat'`) records when picking the default active conversation.

---

## 5. Acceptance Criteria

1. Project Left Rail `Conversations` tab displays search, `All | Running | Needs you | Archived` filter pills with counts, conditional multi-member filter chips, optional `Current file` filter when a file is open, `Pinned` and recency-grouped sections, and collapsible `Automation & source records (N)`.
2. Searching matches conversation titles, member names, referenced project files, and message contents (showing sanitized snippets with zero raw A2UI JSON or secrets).
3. Hovering/focusing a row swaps the timestamp cleanly (`0px` shift) to reveal `···` (and `Stop` when running); clicking `···` or right-clicking the row opens the identical portal menu with Pin, Rename, Read/Unread, Compact, Export Markdown, Save to project note, Save as Flow, Open in BOT/Group, Open referenced file, Archive/Restore (with Undo toast), and Delete (with impact preview/confirmation).
4. Clicking `+` while already in an empty chat shows the deduplicated hint toast and creates `0` duplicate sessions; redundant empty chats can be cleaned up in one confirmed action.
5. `pnpm typecheck`, backend & renderer Vitest suites, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:theme`, `pnpm check:system-skills`, and `pnpm check:assets` all pass.

### Reading, drafts and access changes

Wait for workspace restore before acknowledging unread messages. Zen mode leaves chat hidden, including when using the layout shortcut. Switching between project tabs, BOTs and groups preserves each conversation's unsent work during the visit. Long pastes, attachments and references belong to their originating conversation. File actions append to existing text or send a single independent request for the selected file. Changing access invalidates old search results and in-flight reads. Save pending companion notes before checking their tasks.

New conversation actions from the composer and the header honor the same navigation checks. A list refresh keeps the selected conversation. Creating a first conversation through a PDF action retains the unsent draft. A failed submission restores the originating draft only when it has not been edited since submission. Queued messages cannot continue under a different host identity or grant.

On phone and tablet, demo projects load sample conversations and files locally even when the paired desktop is offline. The demo does not use the paired host's offline project files.

While the first message is pending, returning from another project tab keeps follow-up messages in the same conversation. If you open the new conversation before its first reply is acknowledged, an untouched composer resumes your original draft. When you have already started another draft there, use **Switch draft** above the composer to move between the two. Switching never sends a message.

If you switch drafts while a send is pending, a failed send makes its unsent content available through **Switch draft** again. A successful send leaves no empty draft to switch to.
