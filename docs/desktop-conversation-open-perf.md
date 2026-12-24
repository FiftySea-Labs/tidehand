# Desktop Conversation Open & Switch Performance Remediation (Phase 1 + Phase 2)

## Background

Following the Desktop Kinetic Stone motion rollout (#527, #529, #531) and conversation area polish (#532), opening and switching 1:1 BOT conversations on macOS Electron exhibited noticeable input freeze, double-flash jank, and elevated GPU/CPU consumption. Profiling against a real 160 MiB `workspace.sqlite` database (708 `runs` totaling 58.82 MiB, single runs up to 943 KiB) and the live renderer hot path identified five root causes spanning both recent regressions and pre-existing structural bottlenecks:

1. **Over-broad `document.startViewTransition` with double full-window Retina captures (#529 regression)**:
   - `isCrossRouteTransition()` treated every BOT switch (`bots/A -> bots/B`), session switch (`bots/A/s1 -> bots/A/s2`), new conversation (`-> bots/A/new`), and first-send session resolution (`bots/A -> bots/A/<sid>`) as a full main-stage View Transition.
   - `phase3-motion.css` permanently pinned `view-transition-name: tidehand-main-stage` on `.workspace-content` without disabling Chromium's default `:root { view-transition-name: root; }`, capturing four full-resolution 2× Retina textures (`old/new root` + `old/new tidehand-main-stage`) per switch while freezing presentation across synchronous `flush()` DOM teardown/remount and colliding with asynchronous IPC hydration + `chat-scroll.ts` bottom settlement.
2. **Layout-reflowing `flex-grow` transition on centered empty stage (#532 regression)**:
   - `.entity-empty-tail` animated `flex-grow: 1.15 <-> 0` over 320ms, forcing per-frame Flexbox layout recalculations of `.entity-scroll-stage` and `.entity-scroll` and firing three attached `ResizeObserver`s (`chat-scroll`, `createConversationNavGuide`, `createChatVirtualizer`) on every animation frame.
3. **Sticky code headers colliding with `content-visibility: auto` & 240ms blank loading gap (#527 / #532)**:
   - Non-virtualized historical messages combined `content-visibility: auto` with `position: sticky; top: 0` on `.md-code-head`, forcing Chromium to reconcile intrinsic heights and sticky offsets mid-scroll/settle.
   - Uncached session transitions remained blank for `--delay-loading-show: 240ms` before showing feedback.
4. **Main-process full-table scan on global `runs.list` & multi-megabyte local `runs.list` payloads (pre-existing)**:
   - `App.tsx` queries `runs.list({ limit: 60 })` without an executor filter; without a partial `(scope = 'runs', createdAt DESC)` index, SQLite scanned all 60 MiB of `runs` (`USE TEMP B-TREE FOR ORDER BY`, ~141 ms synchronously on the main thread) and transferred ~4 MiB over IPC.
   - `BotPage.tsx` queried `runs.list({ botId, limit: 30 })` returning raw `step.inputPreview` (~64 KiB/run), `step.outputPreview` (~344 KiB/run), and full `reasoning` (~200–500 KiB/run) — 3.3–6.1 MiB per BOT switch — even though `MessageSteps` never renders `inputPreview`/`outputPreview` and renders collapsed settled thinking traces on demand.
5. **Full `<BotPage>` teardown/remount on every BOT switch + unvirtualized 50-message initial page (pre-existing)**:
   - `DesktopContent.tsx` used `<Match when={bot()?.id} keyed>`, destroying and reconstructing `BotPage`, `BotComposer`, `WorkspaceLayout`, `BotTranscriptBody`, and ~15 queries on every BOT switch.
   - `VIRTUALIZATION_ENABLE_THRESHOLD = 100` exceeded the 50-message initial page size, mounting all 50 messages synchronously on open.

---

## Requirements & Design

### Phase 1: Immediate Regression Fixes & Main-Process Hot-Path Relief

#### 1.1 Scope Main-Stage View Transitions Strictly to Cross-Section Switches

- **Contract (`src/renderer/ui/motion/view-transition.ts`)**:
  - `isCrossRouteTransition(currentHash, nextPath)` extracts top-level route sections (`prevSection`, `nextSection`), normalizing `home` and `bots` into the same conversation workspace section (`bots`) and `attention` into `inbox`.
  - Returns `false` for all intra-section transitions (`bots/* <-> bots/*`, `home <-> bots/*`, `groups/* <-> groups/*`, `projects/* <-> projects/*`, `flows/* <-> flows/*`, `settings/* <-> settings/*`, `runs/* <-> runs/*`, `library/* <-> library/*`, `schedules/* <-> schedules/*`).
  - Returns `true` only when navigating between distinct top-level sections (e.g., `bots -> settings`, `inbox -> bots`, `bots -> flows`).
  - `runMainStageTransition()` sets `document.documentElement.dataset.mainStageTransition = 'true'` immediately before invoking `document.startViewTransition(...)` and deletes the attribute deterministically when `transition.finished` settles, is skipped, or throws.
- **Styles (`src/renderer/ui/motion/phase3-motion.css`)**:
  - Remove permanent `view-transition-name: tidehand-main-stage` from `.workspace-content`.
  - Apply `:root[data-main-stage-transition="true"] { view-transition-name: none; }` and `:root[data-main-stage-transition="true"] .workspace-content { view-transition-name: tidehand-main-stage; }` so Chromium snapshots only `.workspace-content` (never `:root`) and keeps zero view-transition layer promotion at rest.

#### 1.2 Replace `flex-grow` Empty-Stage Animation with Compositor-Only FLIP

- **Styles (`src/renderer/ui/motion/conversation-polish.css`)**:
  - Remove `flex-grow` from `.entity-empty-tail` transitions; keep only compositor-safe `opacity` transition.
  - Preserve exact visual layout of `.entity-main.has-empty-stage-shell` and `.entity-main.is-centered-empty-stage`.
- **Workspace Layout (`src/renderer/app/workspace/WorkspaceLayout.tsx`)**:
  - Track `.entity-footer` top coordinate while `props.centeredEmptyStage` is `true` (and before state toggles to `false`).
  - When `props.centeredEmptyStage` transitions `true -> false` (e.g. first message send), let layout snap in a single frame and animate `.entity-footer` smoothly via WAAPI `transform: translate3d(0, deltaY, 0) -> translate3d(0, 0, 0)` over `320ms` (`cubic-bezier(0.19, 1, 0.22, 1)`), skipped under Reduced Motion or jsdom.
  - Zero per-frame Flexbox reflows and zero 320ms `ResizeObserver` storms; `<BotComposer>` never remounts or loses focus.

#### 1.3 SQLite Migration 25 + Lightweight `runs.list` Projections

- **Additive SQLite Migration 25 (`src/main/storage/sqlite.ts`)**:
  - `CREATE INDEX IF NOT EXISTS idx_records_runs_created ON records(scope, json_extract(body, '$.createdAt') DESC) WHERE scope = 'runs' AND json_extract(body, '$.createdAt') IS NOT NULL;`
  - Strictly additive DDL → skips pre-migration `VACUUM INTO` backup automatically.
  - Eliminates full-table scan and `TEMP B-TREE` sort for `runs.list({ limit: N })`.
- **List Projections (`src/main/runtime/run-helpers.ts`, `src/main/runtime/runs.ts`, `src/shared/host-run.ts`)**:
  - Add optional `projection?: 'summary' | 'chat'` input on `runs.list` (omitted keeps 100% backward-compatible full payload for existing callers/tests).
  - Add optional `reasoningTruncated?: boolean` on `Run` (`src/shared/host-run.ts`).
  - **`projection: 'summary'`** (used by `App.tsx` `liveRuns`):
    - Retains run status, timestamps, queue/pause flags, errors, `request` metadata, `totalStepCount`, `toolPreparing`, compact `result`, surrogate-safe truncated active `text`, and for active runs only lightweight step metadata (omitting `inputPreview`, `outputPreview`, `reasoning`, `stepNotes`, `uiBlocks`, and settled `steps`).
  - **`projection: 'chat'`** (used by `BotPage.tsx` `runs` and `EmbeddedBotChatPane.tsx` / `GroupChatPage.tsx`):
    - Strips `inputPreview` and `outputPreview` from every `RunStep` (never rendered in `MessageSteps`; full previews remain in `runs.get` / `runs.listAllSteps`).
    - For active runs, keeps full `text`, `reasoning`, `stepNotes`, `uiBlocks`, `toolPreparing`.
    - For terminal/settled runs, retains `text` (preserving seamless `streamHold` handoff before `conversations.page` arrives), `steps` (without `inputPreview`/`outputPreview`), `stepNotes`, `uiBlocks`, `switchOffer`, `error`, `usage`, `timing`, and caps `reasoning` at `2,000` chars (UTF-16 surrogate-safe) with `reasoningTruncated: true` when longer.
  - **On-Demand Full Thinking Hydration (`src/renderer/shared/execution/MessageSteps.tsx`)**:
    - When the user expands a settled `MessageSteps` rail whose `run.reasoningTruncated === true`, fetch full `reasoning` once via `invoke('runs.get', { runId })` and display it seamlessly without losing collapsed summary parity.

#### 1.4 Code-Block `sticky` vs `content-visibility: auto` & Transcript Loading Latency

- Exclude `.message-bot:has(.md-code-block)` from `content-visibility: auto` in `src/renderer/features/bots/styles/transcript.css` so Chromium never fights intrinsic sizing against sticky `.md-code-head` headers on non-virtualized transcripts.
- Reduce transcript-scoped `.transcript > .live-loading-shell` reveal delay to `100ms` (while preserving global `--delay-loading-show: 240ms` for fast sub-100ms operations) so cold uncached session loads give prompt feedback without flashing on local cache hits.

---

### Phase 2: `<BotPage>` Instance Reuse & Earlier True Virtualization

#### 2.1 Reuse `<BotPage>` Across BOT Switches (`DesktopContent.tsx`, `BotPage.tsx`, `BotComposer.tsx`, `BotTranscriptBody.tsx`)

- Replace `<Match when={bot()?.id} keyed>` in `src/renderer/app/DesktopContent.tsx` with `<Match when={bot()}>{(activeBot) => <BotPage bot={activeBot()} ... />}</Match>` so switching between 1:1 BOTs updates `props.bot` reactively without destroying and recreating the workspace shell, composer, virtualizer, scroll controller, or `ResizeObserver`s.
- Add deterministic per-BOT state reset effects (skipping initial mount) on `props.bot.id` change:
  - **`BotPage.tsx`**: resets modal/confirm/popover/split/find/side-question/failed-dismiss/starter-sending/drag/error/nav-keep state while preserving per-`(host, botId, sessionId)` unsent drafts via `quickNew.syncActiveSession`.
  - **`BotComposer.tsx`**: resets `pastes`, `editingPaste`, `attachError`, `modelPopoverOpen`, `draftModelOverride`, `modelError`, `helpOpen`, `plusMenuOpen`, `voiceDictated`, `queueEdit`, and transient palette/mention tracking.
  - **`BotTranscriptBody.tsx`**: resets `expandedAutomatedGroups`, `pinnedJumpId`, and reconciles virtualizer size cache on `(botId, sessionId)` switch.

#### 2.2 Lower Virtualization Threshold for Immediate First-Page Windowing

- In `src/renderer/shared/execution/createChatVirtualizer.ts`:
  - Lower `VIRTUALIZATION_ENABLE_THRESHOLD` from `100` to `36` and `VIRTUALIZATION_DISABLE_THRESHOLD` from `90` to `28` (preserving 8-row hysteresis).
  - Tune `DEFAULT_OVERSCAN` from `8` to `5`.
  - Conversations with 37–50 messages on initial page open now virtualize immediately, mounting only the visible tail viewport + overscan instead of all 50 messages synchronously.

---

## Failure Handling & Safety Contracts

- **Remote host compatibility**: `runs.list` `projection` is an optional string; remote hosts already project `runs.list` through `projectRemoteResult` and safely ignore unknown input fields. If `runs.get` fails when expanding a truncated settled thinking trace, `MessageSteps` gracefully continues displaying the 2,000-char prefix.
- **Reduced Motion**: Both `runMainStageTransition` and the WAAPI composer FLIP glide collapse to 0ms instant updates under `data-motion="reduce"` or `prefers-reduced-motion: reduce`.
- **SQLite Migration safety**: Migration 25 uses `CREATE INDEX IF NOT EXISTS` only, is idempotent on replay, and preserves multi-connection / `VACUUM INTO` safety.
- **No cross-BOT state leakage**: Switching BOTs while a modal, split pane, find bar, pasted-snippet chip, or side question is open resets all transient state before rendering the target BOT.

---

## Acceptance Criteria

1. `isCrossRouteTransition` returns `false` for all BOT-to-BOT, session-to-session, new-conversation, and first-send session-resolution routes; returns `true` for genuine cross-section routes (`bots -> flows`, `bots -> settings`, `inbox -> bots`).
2. `data-main-stage-transition="true"` is present on `<html>` only during an active cross-section View Transition, with `:root { view-transition-name: none; }` preventing double full-window snapshots.
3. `.entity-empty-tail` no longer animates `flex-grow`; sending the first message from centered empty stage animates `.entity-footer` via compositor `transform` without remounting `<BotComposer>`.
4. SQLite Migration 25 creates `idx_records_runs_created`; `EXPLAIN QUERY PLAN` for `runs.list({ limit: 60 })` uses `idx_records_runs_created` with zero `TEMP B-TREE` sort.
5. `runs.list` with `projection: 'summary'` and `projection: 'chat'` reduces real-DB payload size by >85–95% while preserving all UI fields (`streamHold` `text`, step metadata, subagent fields) and lazy-loading full truncated reasoning on expand in `MessageSteps` without retry loops on failure.
6. Switching between two BOTs in `DesktopContent` reuses the mounted `<BotPage>` and `<BotComposer>` DOM nodes while cleanly resetting per-BOT transient UI state.
7. `createChatVirtualizer` enforces the `36 / 28` hysteresis threshold and passes all virtualization, jump, selection, and reclaim tests.
8. All repo static gates, unit/UI tests, desktop build, and bundle-budget checks pass.
