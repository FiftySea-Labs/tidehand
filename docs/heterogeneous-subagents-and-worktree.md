# Heterogeneous Multi-Subagent Orchestration, In-Conversation Drill-Down, and On-Demand Git Worktree Loop

> **Status**: Phase 1–3 Full Implementation (Approved v2.0 Design Baseline)  
> **Scope**: Desktop (Electron/SolidJS) · Mobile (iOS/iPadOS/Android) · Local Host Runtime · E2EE Remote Protocol  
> **Approved Product Decisions (2026-12-24)**:
> 1. **Single-write isolation (`isolation: "auto"`)**: Share the primary workspace for a single write subagent; automatically provision isolated `.worktree/sub-<id>` worktrees when `>= 2` concurrent write subagents operate on a Git repository (explicit `isolation: "worktree"` always isolates on Git repositories).
> 2. **Zero-token delivery verification**: Enable up to **1** L0 silent rework attempt for high-confidence defects (missing expected deliverables, empty write when claiming edits, or truncated output).
> 3. **Default worktree merge strategy**: Squash merge by default (preserving `--no-ff` as an explicit option), always preceded by a Git shadow savepoint.
> 4. **Delivery scope**: Phase 1, Phase 2, and Phase 3 completed progressively on `feat/heterogeneous-subagents-phase1` (PR `#530`).

---

## 1. Design Principles & Boundaries

Guided by Attention-First Harness Engineering ($A = T + O$, minimizing human orchestration overhead $O$ while safeguarding target & taste $T$):

1. **Deterministic code guards trust boundaries; LLMs handle fuzzy reasoning**: Verbatim user prompt preservation, one-hop nesting enforcement, zero-token delivery verification, Reserve Floor protection, batch wakeup coalescing, Git worktree isolation, conflict preflight, dirty-workspace guards, and permission gates are enforced deterministically in host code.
2. **Clear $K=1$ vs $K \ge 2$ boundary**: Single tightly coupled tasks execute directly in the primary conversation without delegation overhead; parallel ($K \ge 2$), heterogeneous multi-model/harness tasks, or unattended background tasks invoke `run_subagent`.
3. **Full-scenario parity**: Both Git code repositories and non-Git folder-backed Projects (research, finance, writing, notes) benefit equally from heterogeneous routing and in-conversation drill-down while honoring `immutableDirs` and `excludedSubdirs`, with zero Git overhead on non-Git folders.
4. **Strict `AGENTS.md` UI discipline**: No nested card boxes, no separate orchestration canvas, L1/L2/L3 surface hierarchy, `--cta-neutral` primary confirmations, `Esc` instant return from in-conversation drill-down.

---

## 2. Architecture Overview

### Phase 1: Attention-First Heterogeneous Routing, Delivery Verification, Coalesced Wakeups & In-Conversation Drill-Down

1. **Heterogeneous Target Routing (`src/main/domains/subagents/model-resolver.ts`)**:
   - Extends `singleSubagentSpecSchema` with optional `harness`, `model`, `routeId`, `isolation`, `baseRef`, and `expectedDeliverables`.
   - Injects a compact, secret-free `Available subagent targets` summary into Owner 1:1 system context when `>= 2` ready targets are configured.
   - Enforces strict Reserve Floor eligibility and explicit-target fidelity (`SUBAGENT_TARGET_QUOTA_RESERVED`, `SUBAGENT_TARGET_UNAVAILABLE`).
2. **Deterministic Verbatim Grounding (`src/main/domains/subagents/dispatch-envelope.ts`)**:
   - Reads the triggering user message verbatim from `STORE_TABLES.messages` (redacted & bounded) plus active project hard constraints (`immutableDirs`, `excludedSubdirs`, read-only boundaries) into `assembleSubagentSystemContext`.
3. **Zero-Token Delivery Verification & 1× L0 Silent Rework (`src/main/domains/subagents/delivery-check.ts`)**:
   - Deterministically checks non-empty output, truncation markers, `expectedDeliverables`, write-preset `emptyWriteWarning`, and suspicious placeholders. Triggers at most **1** silent rework attempt (`L0_silent`) on hard defects.
4. **Waiting Slot Release & Terminal Status Protection (`src/main/domains/subagents/store.ts`)**:
   - `countActiveEphemeralChildren` excludes `waiting_approval` and `waiting_input` from the 4-slot running cap while enforcing `MAX_TOTAL_EPHEMERAL_CHILDREN = 10`.
   - Terminal status guard blocks stale resurrection; parent cancellation cascades immediately.
5. **Async 2-Second Batch Wakeup Coalescer & Typing Deferral (`src/main/domains/subagents/wakeup-coalescer.ts`)**:
   - Coalesces same-batch sibling async completions within 2,000 ms (6,000 ms cap), honors 4-second `sessions.typingSignal` deferral, and suppresses outbound IM pushes for `L0_silent` and `L1_ambient`.
6. **In-Conversation Drill-Down (Desktop & Mobile)**:
   - Desktop shell-root `SubagentDrilldownDrawer.tsx` (`<SolidLoading>` guarded `<InlineAttentionCard>`, `no-drag`, `Esc` close, route/host auto-close) and Mobile `SubagentStepsSheet.tsx` (`KeyboardAwareBottomSheet` centered at `560pt` on tablets, `surfaceL3` bubbling approvals, in-sheet drill-down).

### Phase 2: On-Demand Git Worktree Isolation, Dependency Hydration & Scoped Execution

1. **Isolation Decision (`src/main/domains/subagents/worktree-lifecycle.ts`)**:
   - `decideSubagentWorktreeIsolation`:
     - Read-only subagents, non-Git workspaces (when `isolation: "auto"`), and `isolation: "inherit"` share the primary workspace with zero Git worktree overhead.
     - `isolation: "auto"` on a Git repo automatically isolates when `concurrentWriteCount >= 2` (counting both current batch write tasks and any already-active write subagents on the same session).
     - `isolation: "worktree"` explicitly isolates write subagents on Git repositories (failing closed with `NOT_A_GIT_REPO` on non-Git folders).
2. **Serialized Provisioning & Safe Hydration**:
   - All worktree mutations execute inside `withRepoWorktreeQueue(workspacePath, ...)` using `buildStaticSafeGitArgs()` (never running repository Git hooks or malicious `.git/config` commands).
   - Creates `<repoRoot>/.worktree/sub-<slug>` on branch `tidehand/sub-<slug>` from `baseRef` (default `HEAD`), ensuring `.worktree/` is listed in `.git/info/exclude` (zero `.gitignore` pollution).
   - **`.worktreeinclude` + Dependency Hydration**: Safely copies whitelisted relative files from optional `<repoRoot>/.worktreeinclude` (strictly rejecting `..`, absolute paths, symlinks escaping `repoRoot`, `.git`, `.ssh`, `.gnupg`, `.aws`, and key files), and hydrates `node_modules` via macOS APFS Copy-on-Write (`cp -cR`, 5s timeout) with symlink fallback (`dependencyMode: 'cow' | 'symlink' | 'none'`).
3. **Scoped Workspace Enforcement (`src/main/policy/workspace-scope.ts`)**:
   - Ephemeral subagents carrying a verified `origin.subagentWorktreePath` (canonical path strictly within `<primaryRepoRoot>/.worktree/sub-`) resolve `workspacePath` to their isolated worktree while preserving primary `immutableDirs` and `excludedSubdirs` and withholding `secondaryWorkspaces`.
4. **Settlement Snapshot, Zero-Token Conflict Preflight & Empty Auto-Cleanup**:
   - On child settlement (sync & async): if zero commits ahead and working tree is clean, automatically removes the temporary worktree and branch (`state: 'cleaned_empty'`).
   - If changes exist, stages and commits a safe snapshot commit (`--no-verify`), computes per-file `--numstat` / `--name-status` metrics, and runs `preflightBranchSync(repoRoot, 'HEAD', branch)` to mark `state: 'ready_to_merge'` or `state: 'conflict'` with exact `conflictFiles`.
   - Zero-token delivery verification evaluates `expectedDeliverables` against the worktree (or recognizes worktree `filesChanged > 0` as concrete write activity).

### Phase 3: Unified L2 Diff & Merge Card + Remote Protocol `subagent-worktree-v1`

1. **Owner-Only Host RPCs (`src/main/domains/subagents/handlers.ts`)**:
   - `subagents.diff({ childRunId })`: Returns `SubagentWorktreeMeta`, per-file stats, conflict files, and a redacted bounded unified diff (`<= 48,000 chars`).
   - `subagents.mergeWorktree({ childRunId, strategy?: 'squash' | 'merge' })`:
     - Serialized via `withRepoWorktreeQueue`.
     - Guards against `detectBlockedGitState` and primary working-tree path collisions (`PRIMARY_WORKTREE_DIRTY` with `collidingFiles`).
     - Re-runs `preflightBranchSync` (`WORKTREE_MERGE_CONFLICT` with `conflictFiles` on conflict).
     - Captures a hidden Git shadow savepoint (`refs/tidehand/savepoints/...`) via `createGitShadowSavepoint` before modifying `HEAD`.
     - Performs default Squash merge (`git merge --squash` + commit) or optional `--no-ff` merge, removes the temporary worktree & branch, updates `SubagentExecutionRecord` (`state: 'merged'`, `savepointRef`, `mergeStrategy`) and parent run step metadata, and **re-preflights sibling `ready_to_merge` worktrees in the same batch** so newly conflicting siblings immediately transition to `state: 'conflict'`.
   - `subagents.cleanupWorktree({ childRunId, mode: 'retain_branch' | 'discard', force?: boolean })`:
     - Refuses destructive discard of unmerged changes unless `force === true` (`WORKTREE_UNMERGED_PROTECTED`).
     - `retain_branch` removes the working directory while preserving branch `tidehand/sub-<slug>` (`state: 'retained'`); `discard` (`force: true`) removes both directory and branch (`state: 'discarded'`).
2. **Remote Protocol (`subagent-worktree-v1`)**:
   - Advertised in `src/main/remote/gateway-capabilities.ts`, `src/main/remote-client/capabilities.ts`, and `apps/mobile/src/transport/connectHost.ts`, contracted in `packages/remote-protocol/src/action-contracts.ts`, enforced Owner-only in `src/main/remote/acl/rpc-policies.ts`, and projected via `OverlaySubagentMeta` + `projectSubagentMeta`.
3. **Desktop & Mobile UI**:
   - **Desktop `SubagentWorktreeSummaryCard.tsx`**: Calm L2 container (`14px` radius, `--surface-l2`, `1px` hairline border) rendered beneath assistant turns with non-empty worktrees. Displays per-subagent branch, `+add -del` (`tabular-nums`), expandable file list & unified diff, neutral inverse `--cta-neutral` **`Merge to current branch`** (Squash / `--no-ff` selector), **`Keep branch`**, **`Discard`**, and conflict **`Ask BOT to resolve merge`** action. `SubagentDrilldownDrawer.tsx` also embeds worktree diff & merge actions inline.
   - **Mobile `SubagentStepsSheet.tsx`**: Shows branch & `+add -del` metadata in list rows and full remote diff preview + `Merge to current branch` / `Keep branch` / `Discard` actions inside the in-sheet drill-down view (centered `560pt` modal on iPad, bottom sheet on iPhone).

---

## 3. Security Invariants

1. **Owner 1:1 Exclusive**: Non-owner shared principals, external group channels, native group chats, read-only runs, and Plan Mode remain fail-closed against write subagents and worktrees.
2. **Unified Permission Gate**: Heterogeneous harnesses always execute under TideHand's `ExecutionProfile` and `AcpPermissionGate` — never injecting `--dangerously-skip-permissions` or `--yolo`.
3. **Worktree Boundary & Secret Hygiene**: Worktree paths are verified canonical under `<repoRoot>/.worktree/sub-`; `.worktreeinclude` rejects traversal, escaping symlinks, and system credential paths; diffs and prompts pass outbound redaction; all new RPCs are strictly `OWNER_ONLY`.
4. **Lossless Merge & Cleanup**: Primary dirty-file collisions block merge (`PRIMARY_WORKTREE_DIRTY`); every merge captures a Git shadow savepoint first; unmerged worktrees reject cleanup without explicit `force: true` or `retain_branch`.

---

## 4. Phase 1–3 Acceptance Criteria

1. Single write subagent in a Git repo (`isolation: "auto"`) shares the primary workspace; `>= 2` concurrent write subagents automatically provision isolated `.worktree/sub-<id>` worktrees serialized via `withRepoWorktreeQueue`, with `.worktree/` excluded via `.git/info/exclude` (zero `.gitignore` changes).
2. `.worktreeinclude` safely copies whitelisted local env/config files while rejecting traversal and secret paths; `node_modules` hydrates via APFS CoW or symlink cleanly.
3. Isolated subagents stay scoped inside their worktree while continuing to enforce `immutableDirs` and `excludedSubdirs`.
4. Empty worktrees auto-clean (`cleaned_empty`); non-empty worktrees auto-snapshot, compute file/line stats, and run zero-token `preflightBranchSync`.
5. Clean merge creates a Git shadow savepoint, applies default Squash (or optional `--no-ff`), cleans up the temporary worktree/branch, and immediately re-preflights sibling worktrees so conflicting siblings flip to `conflict`.
6. Dirty primary workspace path collisions fail safely with `PRIMARY_WORKTREE_DIRTY`; unmerged worktree discard fails without `force: true` (`WORKTREE_UNMERGED_PROTECTED`).
7. Desktop `SubagentWorktreeSummaryCard` + `SubagentDrilldownDrawer` and Mobile `SubagentStepsSheet` (iPhone & iPad) render worktree diffs, conflict lists, and merge/retain/discard actions cleanly across Light & Dark modes; `pnpm check:system-skills`, all quality gates, and Desktop/Mobile/Backend tests pass.
