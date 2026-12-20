# Session-Scoped Project & BOT Dual-Workspace Model

> **Status**: Implemented & verified (CR P0/P1 findings resolved)
> **Scope**: Main-process workspace & project policy (`workspace-scope`, `project-scope`, `path-policy`, `workspace/read-ops`, `workspace/write-ops`, `workspace/search-ops`, `shell-tool`, `projects/*`, `bots/*`, `group-chats`, `workspace-files`, `composer-mentions`), Desktop & Mobile session-creation/send `projectId` forwarding, System Skills, and Product Catalog.

---

## 1. Problem Statement

Today, TideHand resolves a BOT's Project association exclusively through `findProjectForExecutor(store, 'bot', botId)` — returning the **first non-archived project** bound to that BOT regardless of where the conversation was started. This creates four user-facing problems:

1. **BOT's own default workspace becomes unreachable after binding to a Project**:
   - In `resolveExecutorWorkspace`, when a BOT uses its default sandbox (`<dataRoot>/bots/<botId>`), binding it to a Project unconditionally replaces `ws.workspacePath` with `project.rootPath` everywhere — including ordinary conversations opened from the BOT list.
   - Because `<dataRoot>/bots/<botId>` sits inside `dataRoot`, `isProtectedExternalPath` and `shellReferencesDataRoot` then hard-block all reads and writes to the BOT's own sandbox directory, even for the local Owner.
2. **Inconsistent behavior for custom-workspace BOTs inside a Project**:
   - Conversely, if a BOT was manually bound to a custom local directory, 1:1 chats inside a Project still keep `ws.workspacePath` pointed at the BOT's custom directory rather than the Project root, while Group Chats switch to the Project root.
3. **Multi-project binding conflicts**:
   - Binding a general-purpose BOT to both Project A and Project B causes 1:1 runs, `project_search`, `project_memory_*`, rollover, and prompt decoration to always resolve against whichever project appears first in `store.list('projects')` rather than the project of the active conversation.
4. **UI vs. runtime mismatch & session leakage**:
   - `conversations.send` without an existing `sessionId` silently attaches `linkedProject.id` even when initiated from the BOT list.
   - The BOT-list right-hand Files inspector (`workspace-files.ts`) displays `bot.workspacePath` while runtime tools actually operate on `project.rootPath`.
   - Casual BOT-list conversations (`session.projectId === undefined`) also appear in every bound Project's Conversations rail and receive full `PROJECT.md` / shared memory prompt injections, causing context bloat and unintended cross-contamination.

---

## 2. Design Goals & Core Decisions

Adopt a **Session-Scoped Primary + Secondary Dual-Workspace Model** ("one primary workspace, optional secondary workspaces"):

| Decision                                          | Confirmed Policy                                                                                                                                                                                                                                                                                                                                                                                                                           |
| :------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Primary workspace resolution**                  | Determined by **session scope (`session.projectId`)**, not UI route alone and never by picking the "first active project" for unscoped 1:1 chats. Entry point sets `projectId` when creating a new session; opening an existing session from any entry point preserves that session's scope.                                                                                                                                               |
| **Custom-workspace BOT inside a Project**         | Unified: any Project-scoped session (`session.projectId = P`) always uses **Project P's `rootPath`** as Primary Workspace, and the BOT's own directory (whether default sandbox or custom folder) as a Secondary Workspace.                                                                                                                                                                                                                |
| **Cross-workspace read/write policy (Owner 1:1)** | **Reads**: directly allowed across both Primary and Secondary workspaces without extra approval prompts.<br>**Writes**: relative paths always target Primary; explicit absolute paths into a Secondary workspace follow the BOT's permission policy (`ask` → approval, `workspace_auto` → interactive approval, `trusted` → automatic write), while **always** enforcing `.tidehand/` metadata protection and per-project `immutableDirs`. |
| **Legacy unscoped 1:1 sessions**                  | Pre-existing BOT 1:1 sessions with `session.projectId === undefined` are treated uniformly as ordinary BOT sessions (Primary = BOT workspace, Secondary = all bound active projects).                                                                                                                                                                                                                                                      |
| **Security & multi-user isolation**               | Fail-closed for non-owners, external IM channels, and `mountWorkspace: false` ephemeral subagents: **zero** cross-workspace secondary mounts are granted to non-owners or external channels.                                                                                                                                                                                                                                               |

---

## 3. Interaction Matrix

### 3.1 Session Scope & Workspace Resolution

| Entry Point / Session Type                                 | `session.projectId`                                          | Primary Workspace (`ws.workspacePath`)                                         | Secondary Workspaces (`ws.secondaryWorkspaces`, Owner 1:1 only)                                  | Prompt Context Injected                                                                                                                                                                        |
| :--------------------------------------------------------- | :----------------------------------------------------------- | :----------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **New chat inside Project P** (BOT 1:1)                    | `P`                                                          | `P.rootPath`                                                                   | `[bot.workspacePath]` (if set & distinct from `P.rootPath`)                                      | Full Project P context (`PROJECT.md`, shared memory, index summary, `immutableDirs`) + concise 1-line note of BOT's secondary workspace path                                                   |
| **New chat inside Project P** (Group Chat)                 | `P`                                                          | `P.rootPath`                                                                   | None (Group Chats stay strictly project-scoped to prevent member-sandbox leakage)                | Full Project P context (read-only shared memory)                                                                                                                                               |
| **New chat from BOT list** (or legacy unscoped 1:1)        | `undefined`                                                  | `bot.workspacePath` (default sandbox or custom folder)                         | All active bound projects `[P1, P2, ...]` (excluding any whose `rootPath === bot.workspacePath`) | BOT's own workspace instructions (`AGENTS.md`) + lightweight `<linked_projects>` directory manifest (names, IDs, roots, `immutableDirs` only — **no** full `PROJECT.md` or shared memory dump) |
| **Re-opening an existing Project P session from BOT list** | `P`                                                          | `P.rootPath`                                                                   | `[bot.workspacePath]`                                                                            | Same as Project P session (scope follows the session)                                                                                                                                          |
| **Project Schedule / Watcher / Flow**                      | `rule.projectId` / `origin.projectId` / Flow's bound project | `P.rootPath`                                                                   | None (automations stay tightly scoped to their bound project)                                    | Full Project P context                                                                                                                                                                         |
| **Ephemeral Subagent** (`mountWorkspace !== false`)        | Inherited from parent `origin.projectId` / session           | Inherited primary                                                              | Inherited secondary only if Owner 1:1                                                            | Scoped to inherited project                                                                                                                                                                    |
| **Non-owner remote user / External IM channel**            | Checked against caller's Project ACL grant                   | Strict fail-closed (existing ACL rules; never leaks unauthorized project root) | **Always empty `[]`**                                                                            | Never leaks unauthorized project names/paths or Owner's BOT sandbox                                                                                                                            |

### 3.2 Tool Behavior Across Primary & Secondary Workspaces

| Tool Category                                                                                               | Primary Workspace                                                                      | Secondary Workspace (Owner 1:1)                                                                                                                                                                                                                                                                                                                                                                                             |
| :---------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Relative paths** (`read_file`, `write_file`, `edit_file`, `list_files`, `search_files`, `run_shell`)      | Always resolve relative to Primary (`ws.workspacePath`).                               | Never targeted implicitly by relative paths; prevents write ambiguity.                                                                                                                                                                                                                                                                                                                                                      |
| **Read tools** (`read_file`, `list_files`, `search_files`, `attach_file`, `docs_*`, engineering read tools) | Direct read (existing policy).                                                         | Direct read via absolute path (or root-prefixed path) with zero approval prompt. `.tidehand/` and `excludedSubdirs` stay blocked.                                                                                                                                                                                                                                                                                           |
| **Write tools** (`write_file`, `edit_file`, etc.)                                                           | Unchanged (`workspace_auto` & `trusted` auto-write; `ask` prompts).                    | Must use explicit absolute path. `ask` / `workspace_auto` → interactive human approval; `trusted` → auto-write. `.tidehand/` and target project's `immutableDirs` are **always** enforced (`SENSITIVE_PATH_BLOCKED` / `IMMUTABLE_SOURCE_DIR`).                                                                                                                                                                              |
| **`run_shell`**                                                                                             | Default `cwd` = Primary.                                                               | Under `workspace_auto` Seatbelt sandbox: secondary roots are mounted **read-only** (`extraReadDirs`), while commands writing outside Primary still require interactive approval. Under `trusted`: Owner may access `ws.ownBotSandboxPath` explicitly while all other `dataRoot` paths (SQLite DB, secrets, sibling BOT sandboxes) remain hard-blocked. `.tidehand/` and secondary projects' `immutableDirs` remain guarded. |
| **`project_search`**                                                                                        | In Project P session: searches P (unchanged).                                          | In BOT-list session with bound project(s): accepts optional `projectId`. If specified, validates binding and searches that project; if omitted and 1 project is bound, searches it; if multiple projects are bound, searches across all bound projects and tags hits with `projectId` & `projectName`.                                                                                                                      |
| **`project_memory_read`**                                                                                   | In Project P session: reads P's `.tidehand/memory/`.                                   | In BOT-list session: accepts optional `projectId` (defaults when only 1 project is bound; returns bound project list hint if ambiguous) for on-demand read-only lookup.                                                                                                                                                                                                                                                     |
| **`project_memory_write` / `project_memory_propose`**                                                       | Unchanged (Single-Writer Lead BOT in Project P session; `propose` for members/groups). | In BOT-list (non-project) sessions: `project_memory_write` is **not** exposed to avoid accidental cross-project memory mutations; `project_memory_propose` may optionally target an explicit `projectId` (or stays project-session-only — default: project-session-only for simplicity and clarity).                                                                                                                        |

### 3.3 UI & Navigation Consistency

1. **Desktop & Mobile Project Chat (`ProjectChatPane`, `EmbeddedBotChatPane`, `EmbeddedGroupChatPane`, Mobile `EmbeddedBotChatView` / `EmbeddedGroupChatView`)**:
   - Always forward `projectId` on both `conversations.create` / `groupChats.sessions.create` **and** `conversations.send` / `groupChats.send` (for first-message implicit session creation).
2. **BOT List Chat (`BotPage`, Mobile BOT chat)**:
   - Never passes `projectId` when creating a new conversation or sending the first message in a new thread → creates a clean unscoped BOT session (`projectId: undefined`).
   - Right-hand Workspace Files inspector (`workspace-files.ts`) shows `bot.workspacePath` for unscoped BOT sessions, matching runtime Primary Workspace 1:1. If the user opens an existing Project-scoped session (`session.projectId = P`) from the BOT list, the inspector and `@` file mention catalog can pass `projectId: session.projectId` so UI file browsing matches that session's Primary Workspace too.
3. **Project Left Rail `Conversations` Tab (`listProjectConversations`)**:
   - Shows conversations belonging to that project (`session.projectId === project.id`) plus any sessions explicitly bound via a project group chat without conflicting `projectId`.
   - Casual unscoped BOT-list chats (`session.projectId === undefined`) no longer clutter every bound Project's Conversations rail.
4. **Project Auto-Rollover & Turn-Context Nudges**:
   - `maybeAutoRolloverBotSession`, `buildProjectTopicShiftTurnContext`, and `buildBotProjectExternalEditsTurnContext` only run when `session.projectId` is present, targeting that exact project (never firing unexpectedly inside BOT-list chats or rolling over against the wrong project).

---

## 4. Technical Contracts & Architecture Changes

### 4.1 Project Scope Helpers (`src/main/policy/project-scope.ts`)

Add two explicit helpers alongside existing `findProjectForExecutor`:

```ts
export function findAllProjectsForExecutor(store: Store, kind: ProjectEntityKind, entityId: string): ProjectRecord[];

export function isExecutorBoundToProject(project: ProjectRecord, kind: ProjectEntityKind, entityId: string): boolean;
```

### 4.2 Run-Scoped Project Resolution (`src/main/policy/workspace-scope.ts`)

Add `SecondaryWorkspaceEntry` and extend `WorkspacePolicyInfo`:

```ts
export interface SecondaryWorkspaceEntry {
  readonly rootPath: string;
  readonly kind: 'bot_workspace' | 'project';
  readonly label: string;
  readonly projectId?: string;
  readonly immutableDirs?: readonly string[];
}

export type WorkspacePolicyInfo = {
  workspacePath?: string;
  readWorkspacePath?: string;
  secondaryWorkspaces?: SecondaryWorkspaceEntry[];
  /** Exact canonical path of this BOT's own `<dataRoot>/bots/<botId>` when mounted as a secondary workspace for Owner 1:1. */
  ownBotSandboxPath?: string;
  projectId?: string;
  projectRootPath?: string;
  immutableDirs?: string[];
  excludedSubdirs?: string[];
  policy: 'ask' | 'workspace_auto' | 'trusted';
  allowWorkspaceWrite: boolean;
  isEphemeralOutput?: boolean;
};
```

Add `resolveActiveProjectForRun(store: Store, run: Run): ProjectRecord | undefined`:

1. Check `run.request.origin?.projectId` (explicit project origin for schedules, watchers, flows, inherited subagents).
2. If `run.request.executor.kind === 'bot'`:
   - If native group chat (`origin.groupChatId` / `target.groupSessionId`): inspect `group_sessions[groupSessionId].projectId`; if present, verify group is bound and project is active. If absent, fall back to `findProjectForExecutor(store, 'group', groupChatId)` only if the group chat is bound to a single active project (preserving existing group-chat UX while respecting explicit `groupSession.projectId` for multi-project groups).
   - Otherwise (1:1 BOT run): inspect `bot_sessions[run.request.target.sessionId].projectId`. If present, load that project and verify `!project.archived && isExecutorBoundToProject(project, 'bot', botId)`. **If absent, return `undefined`** (no fallback to `findProjectForExecutor`!).
3. If `run.request.executor.kind === 'flow'`: use `origin.projectId` if present, else `findProjectForExecutor(store, 'flow', flowId)`.

Inside `resolveExecutorWorkspace(store, run, principalPolicy, dataRoot, runOutputDir)`:

- **When `activeProject` is resolved**:
  - Apply existing non-owner confused-deputy check (`projectGrantMode !== 'none'`).
  - If authorized:
    - `workspacePath = activeProject.rootPath` (unconditionally for both default-sandbox and custom-workspace BOTs).
    - `projectId = activeProject.id`, `projectRootPath = activeProject.rootPath`, `immutableDirs = readProjectImmutableDirsSync(activeProject.rootPath)`.
    - If Owner 1:1 (`!isNonOwner && !isExternalGroup && !isNativeGroupChat && isBot && rawEntityWorkspace`):
      - If canonical `rawEntityWorkspace !== activeProject.rootPath`:
        - Push `{ kind: 'bot_workspace', rootPath: rawEntityWorkspace, label: 'BOT Workspace' }` into `secondaryWorkspaces`.
        - If `entityUsesDefaultDir`, set `ownBotSandboxPath = rawEntityWorkspace`.
- **When `activeProject` is `undefined`** (ordinary BOT 1:1 session):
  - `workspacePath = rawEntityWorkspace`.
  - If Owner 1:1 (`!isNonOwner && !isExternalGroup && !isNativeGroupChat && isBot`):
    - For each `project` in `findAllProjectsForExecutor(store, 'bot', run.request.executor.id)`:
      - If canonical `project.rootPath !== rawEntityWorkspace`:
        - Push `{ kind: 'project', rootPath: project.rootPath, label: project.name, projectId: project.id, immutableDirs: readProjectImmutableDirsSync(project.rootPath) }` into `secondaryWorkspaces`.

### 4.3 Security & Path-Policy Enforcement

1. **`src/main/domains/workspace/path-policy.ts`**:
   - `isProtectedExternalPath(...)`: accept optional `allowedDataRootPaths?: readonly string[]`. When `resolvedRealPath` is inside `dataRoot`, allow it **only** if it lies strictly within `ownWorkspacePath` **or** an entry in `allowedDataRootPaths` (specifically `ws.ownBotSandboxPath` for the current Owner 1:1 BOT). Never relax protection for `dataRoot` root, SQLite DB files, `secrets/`, `attachments/` (handled separately via `allowedReadFilePaths`), or other BOTs' `<dataRoot>/bots/<otherBotId>`.
   - `resolveAuthorizedReadRoots(...)`: push every `entry.rootPath` from `ws.secondaryWorkspaces` with `source: 'workspace'` (bypassing `isProtectedExternalPath` only for the verified `ws.ownBotSandboxPath`, while still rejecting sensitive workspace paths inside project roots).
2. **`src/main/domains/workspace/write-ops.ts`**:
   - Pass `allowedDataRootPaths: ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : undefined` to `isProtectedExternalPath`.
   - Enforce `.tidehand/` metadata block and `immutableDirs` check not only when `isInsideWorkspace`, but also whenever `resolvedCandidate` falls inside **any** project root in `ws.secondaryWorkspaces`!
   - Keep `deferPreApprovalProbe` intact for `!lexicallyInsideWorkspace && !trustedOwnerBypass` so writes to secondary workspaces prompt for human approval under `ask` and `workspace_auto`, and succeed automatically under `trusted`.
3. **`src/main/domains/shell-tool.ts` & `src/main/policy/shell-guard/`**:
   - Pass `extraReadDirs` for `ws.secondaryWorkspaces.map(s => s.rootPath)` into `wrapWithProcessSandbox` under Owner 1:1 `workspace_auto` (read-only Seatbelt mount; writes outside Primary stay blocked by sandbox and trigger approval).
   - Update `shellReferencesDataRoot` to exempt `ws.ownBotSandboxPath` (strict boundary check with trailing path separator) while continuing to block all other `dataRoot` paths.
   - Extend `touchesProjectProtectedPath` to check `immutableDirs` across both Primary and all secondary project entries.
4. **`src/main/domains/projects/decorate.ts` & `src/main/domains/bots/run-lifecycle.ts`**:
   - `decorateProjectRun` resolves the run's project via `resolveActiveProjectForRun(store, run)`:
     - If `activeProject` exists: inject full Project prompt context + concise secondary BOT workspace hint (Owner 1:1).
     - If `activeProject` is `undefined` (ordinary BOT session) and Owner 1:1: call `findAllProjectsForExecutor(store, 'bot', botId)` and inject a single compact `<linked_projects>` manifest block (names, IDs, roots, `immutableDirs`) — zero `PROJECT.md` or shared memory dump.
   - `run-lifecycle.ts`: resolve effective primary workspace (`ws.workspacePath`) before loading `liveWorkspaceDoc` and assembling `assembleBotSystemContext`, so a Project session does not misstate the BOT's sandbox path as its primary workspace.
5. **Session Creation & Send Contracts (`src/main/domains/bots.ts`, `src/main/domains/group-chats.ts`, Desktop & Mobile)**:
   - `conversations.send` & `groupChats.send`: accept optional `projectId` (validated via `validateExplicitProjectSessionCreate`). Attach `projectId` to newly created sessions **only** when `input.projectId` is explicitly supplied — remove the silent `linkedProject` auto-attachment on unscoped `conversations.send`.
   - Forward `projectId` from `EmbeddedBotChatPane` / `EmbeddedGroupChatPane` (Desktop) and `EmbeddedBotChatView` / `EmbeddedGroupChatView` (Mobile) on first-message sends when `sessionId` is not yet created.
6. **Project Tools (`src/main/domains/projects/search-tool.ts`, `memory-tools.ts`)**:
   - Extend `projectSearchToolSchema` and `projectMemoryReadSchema` with optional `projectId?: string`.
   - In a Project session, default to `activeProject.id` (rejecting unrelated `projectId`).
   - In an unscoped Owner 1:1 BOT session with bound projects, allow searching/reading any bound project (`project_search` searches all bound projects when `projectId` is omitted and multiple projects are bound; `project_memory_read` reads the sole bound project or returns a clear disambiguation hint listing bound `projectId`s).
7. **System Skills & Product Help Catalog**:
   - Update `resources/system-skills/` (with a new monotonic `_versions/*.md` record) and `src/main/capabilities/product-catalog.ts` to document the session-scoped primary + secondary dual-workspace behavior, and verify via `pnpm check:system-skills`.

---

## 5. Failure Handling & Edge Cases

| Scenario                                                                                                    | Expected Behavior                                                                                                                                                                                     |
| :---------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **BOT unlinked from Project P while an old session still has `session.projectId = P`**                      | `resolveActiveProjectForRun` verifies `isExecutorBoundToProject`; since BOT is no longer bound, `activeProject` resolves to `undefined` and the session falls back safely to the BOT's own workspace. |
| **Project P is archived or deleted**                                                                        | `activeProject` resolves to `undefined`; session falls back to BOT's own workspace without crashing.                                                                                                  |
| **BOT's custom `workspacePath` is identical to `project.rootPath`**                                         | Deduplicated via canonical path comparison; `secondaryWorkspaces` omits the duplicate entry.                                                                                                          |
| **Symlink inside BOT's own sandbox pointing to `<dataRoot>/host.sqlite` or `<dataRoot>/bots/<otherBotId>`** | `realpath` resolution runs before checking `allowedDataRootPaths`; target resolves outside `ws.ownBotSandboxPath` and is hard-blocked with `SENSITIVE_PATH_BLOCKED`.                                  |
| **Write attempt to a secondary project's `immutableDirs` or `.tidehand/` under `trusted` mode**             | Blocked with `IMMUTABLE_SOURCE_DIR` / `SENSITIVE_PATH_BLOCKED` before any filesystem mutation.                                                                                                        |
| **Non-owner remote user talks to a shared BOT bound to a Project**                                          | `secondaryWorkspaces` is always `[]`. Non-owner cannot read Owner's `<dataRoot>/bots/<botId>` from a project session, and cannot read unauthorized project files from a BOT session.                  |
| **Older Mobile/Desktop client talking to updated Host**                                                     | `projectId` on `conversations.send` / `groupChats.send` is optional; older clients that pre-create project sessions via `conversations.create({ projectId })` continue to work identically.           |

---

## 6. Acceptance Criteria

1. **Project Session (Default-Sandbox BOT)**:
   - Primary workspace is `project.rootPath`; relative reads/writes and `run_shell` default `cwd` operate on the Project.
   - Owner 1:1 can directly read files in `<dataRoot>/bots/<botId>` by absolute path without approval.
   - Writing to `<dataRoot>/bots/<botId>` by absolute path prompts for approval in `workspace_auto`, succeeds automatically in `trusted`, and cannot escape to sibling BOT sandboxes or other `dataRoot` files.
2. **Project Session (Custom-Directory BOT)**:
   - Primary workspace is `project.rootPath` (consistent with default-sandbox BOTs).
   - Owner 1:1 can directly read the BOT's custom directory by absolute path; writes follow permission policy (`workspace_auto` prompts, `trusted` auto-writes).
3. **BOT-List Session (Unscoped `session.projectId === undefined`)**:
   - Primary workspace is `bot.workspacePath` (matching the BOT-list right-hand Files panel 1:1).
   - System prompt does **not** inject full `PROJECT.md` or shared project memory; instead it includes a compact `<linked_projects>` manifest.
   - Owner 1:1 can read any bound project's files directly via absolute path and search them via `project_search` (and read memory via `project_memory_read`).
   - Writing to a bound project's files prompts in `workspace_auto`, succeeds in `trusted`, and enforces `.tidehand/` and `immutableDirs` protection in all modes.
4. **Multi-Project Binding**:
   - Binding one BOT to both Project A and Project B cleanly isolates Project A sessions (primary = A), Project B sessions (primary = B), and BOT-list sessions (primary = BOT workspace, secondary = A & B).
   - Project A's Conversations rail shows only Project A sessions; BOT-list sessions do not clutter Project A or Project B.
   - Re-opening a Project A session from the BOT list preserves Project A as its primary workspace.
5. **Security Regressions**:
   - Non-owner callers, external IM group channels, and `mountWorkspace: false` subagents never receive `secondaryWorkspaces` and cannot read Owner's BOT sandbox or unauthorized projects.
   - Symlinks inside `ownBotSandboxPath` pointing elsewhere in `dataRoot` remain hard-blocked.
6. **Verification**:
   - Unit & integration tests cover all scenarios above (`workspace-scope`, `projects-security-regressions`, `projects.test`, `shell-tool`, `write-ops`, `read-ops`, `search-tool`, `memory-tools`, `decorate`).
   - `pnpm typecheck`, relevant Vitest suites, and `pnpm check:system-skills` all pass.
