# Schedule Auto-Archiving & Automatic Memory Opt-Out Lifecycle

## Background

Two recurring friction points affected unattended automations and long-term BOT memory ergonomics:

1. **Completed one-off and expired schedules stayed in active lists or vanished after 7 days**:
   - After a one-off (`frequency: "once"`) schedule fired, `claim()` cleared `point` and `nextAt` while leaving `enabled: true` and `endedAt: undefined`. Completed one-off schedules appeared permanently active in Desktop and Mobile lists, bypassed expired-schedule cleanup, and pinned bound chat sessions against idle session auto-archiving.
   - Recurring schedules that reached `endAt` or were ended by `schedule_complete` set `enabled: false` without an explicit `archived` state or UI reason badge (making them indistinguishable from manually paused schedules), and the 7-day cleanup silently soft-deleted (`deleted: true`) ended rules along with their occurrence history—preventing inspection or reuse.
   - Schedules did not support a bounded run limit (`maxRuns`), lacked startup misfire grace for `once` schedules, and did not drain in-flight runs or pending approvals when `endAt` arrived.
2. **Automatic BOT memory extraction remained partially opt-in and lacked per-item opt-out controls**:
   - Background memory reviews (`memory_review`) routed `medium`-confidence proposals and `ask`-mode BOT proposals into `memory_candidates` pending manual confirmation, and interactive `propose_memory` calls under `ask` mode silently queued candidates without an inline chat receipt.
   - Auto-settled background memories did not surface an inline reversible receipt in the originating conversation, memory lists did not highlight recently auto-updated entries with a one-click revert to previous text, and re-add suppression (`memory_readd_guards`) was not checked on `saveDirect` or recorded when undoing a `save_memory` receipt or reverting an auto-updated memory.

## Approved Design Decisions

1. **Archived schedule retention**: Keep archived schedules and run history permanently by default (no 7-day soft deletion of archived rules; retain existing 14-day pruning of `skipped`/`missed` noise while preserving at least the latest 50 occurrences per schedule).
2. **One-off exception recovery**: Failed, blocked, or missed one-off schedules remain in the active list with an explicit issue state; once a manual rerun (`schedules.runNow`) succeeds, clear the issue and automatically archive the schedule as `completed_once`.
3. **Protected manual/pinned memories**: Keep `userEdited: true` and `pinned: true` memories protected from silent automatic overwrites; conflicting updates continue to route as reviewable suggestions rather than silently replacing user-authored rules.
4. **Rejection suppression window**: Rejecting/dismissing an auto-generated memory records a `user_reject` suppression guard that permanently blocks re-extraction from the same source messages (`sourceMessageIds`) and suppresses semantically similar cross-session extraction for 90 days (automatically cleared if the user restores the memory, manually saves a matching memory, or explicitly asks to remember it).

## Requirements & Contracts

### 1. One-Off & Expiring Schedule Auto-Archive (`schedule-archive-v1`)

- **Shared lifecycle model (`src/shared/schedule-lifecycle.ts`)**:
  - Extend `ScheduleEndedReason` to `'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent'`.
  - Add `ScheduleArchivedReason = ScheduleEndedReason | 'manual'`.
  - Add `ScheduleTerminalIssue = { kind: 'failed' | 'missed' | 'blocked'; occurredAt: number; occurrenceId?: string; runId?: string; reason?: string }`.
  - Add optional additive fields to `ScheduleRule`: `archived?: boolean`, `archivedAt?: number`, `archivedReason?: ScheduleArchivedReason`, `maxRuns?: number` (`1..1000`, recurring schedules only), `completedRuns?: number`, `endingPendingDrain?: boolean`, and `terminalIssue?: ScheduleTerminalIssue`.
  - Enforce invariants: `archived === true` implies `enabled === false`, `point === undefined`, `nextAt === undefined`, `endingPendingDrain === undefined`, and `terminalIssue === undefined`.
- **State transitions & race guards (`src/main/schedules/index.ts`, `end-time-and-cleanup.ts`, `schedule-complete-tool.ts`)**:
  - **One-off startup grace**: Include `frequency === 'once'` in the 5-minute cold-start grace window (`STARTUP_MISFIRE_GRACE_MS`) so brief restarts near a scheduled time execute instead of misfiring.
  - **Drain-before-archive gate (`canAutoArchiveScheduleRule`)**: Never auto-archive while an active run, in-flight `check_script`, or pending `attention_request` exists for the rule; clear `point`/`nextAt` and set `endingPendingDrain: true` until the final run settles.
  - **One-off settlement**:
    - Normal completion (`succeeded` or `partial`, including `noUpdate`) -> auto-archive (`archived: true, archivedReason: 'completed_once', endedReason: 'completed_once', enabled: false`).
    - Failure, cancellation, unattended block, or offline miss without catch-up -> keep `archived: false, enabled: false` and record `terminalIssue` so it stays pinned at the top of the active list with `Run now`, `Reschedule`, and `Archive` actions.
    - Manual `schedule_trial` rerun succeeding on a `terminalIssue` one-off rule -> clear `terminalIssue` and auto-archive as `completed_once`.
  - **Recurring `endAt` and `maxRuns`**:
    - Count `completedRuns` strictly on `trigger === 'schedule'` settled with `succeeded` or `partial` (excluding `schedule_trial`, `PRE_GUARD_NO_CHANGE`, and failed/cancelled/missed runs).
    - When `endAt` is reached or `completedRuns >= maxRuns`, drain active runs/approvals first; if the final run succeeds, auto-archive with `end_time_reached` / `max_runs_reached` and post the idempotent zero-LLM closure notice; if the final run fails, record `terminalIssue` in active view instead of silently archiving.
    - Extend the agent ratchet so agents may set or tighten `maxRuns` but may never increase/remove `maxRuns`, extend/remove `endAt`, or unarchive archived schedules (`SCHEDULE_ENDED_READONLY`).
  - **Related lifecycle fixes**:
    - Stop 7-day soft-deletion of archived schedules in `cleanupExpiredSchedules()` (sweep only orphan occurrences/digests for user-deleted schedules older than 7 days).
    - Reject `schedules.setEnabled(true)` for past `once` schedules (`SCHEDULE_DATE_PASSED`) or exhausted `maxRuns` schedules (`SCHEDULE_MAX_RUNS_REACHED`).
    - Pause enabled Flow schedules when archiving a Flow (`flows.archive`) with `autoPausedReason: 'FLOW_ARCHIVED'`.
    - Fix `bot-lifecycle-undo.ts` schedule reactivation to use `rule.frequency` and `rule.timeZone`.
    - Run an idempotent startup migration (`migrateLegacySchedulesToArchive`) to classify previously completed `once` rules and already-ended rules into `archived` or `terminalIssue`.
- **RPC, Agent Tools & Remote Protocol**:
  - Advertise `schedule-archive-v1` in `BASE_REMOTE_GATEWAY_CAPABILITIES` and Desktop remote client capabilities.
  - Add `schedules.archive` and `schedules.unarchive` host & remote capability RPCs (`schedule-archive-v1`) with ACL enforcement.
  - Support `maxRuns` in `schedules.save`, `schedules.preview`, `schedule_create`, `schedule_update`, and `schedule_list` (`includeArchived?: boolean`, default `false`).
  - Editing and saving an archived or `terminalIssue` schedule with a valid future time/cleared limit automatically unarchives and re-enables it.
- **Desktop & Mobile UI**:
  - Add `Active | Archived` segmented tabs on Desktop `DesktopSchedules.tsx` (hiding the `List | Calendar` switcher while on `Archived`) and Mobile Schedules (`app/schedules/index.tsx`, `TabletSchedulesMasterPane.tsx`, showing the dedicated empty-archived copy on both Phone and iPad), collapsible `Archived (N)` section in Desktop `EntityAutomationSection.tsx` and `ProjectSchedulesView.tsx`, and matching archived/issue separation in Mobile `BotInspectorActivityTab.tsx` and `MobileProjectTasksView`.
  - Pin `terminalIssue` schedules to the top of Active lists with `6px` semantic status dots (prioritizing semantic danger/warning dots and issue labels over generic "Paused" copy, and hiding enable toggles on both archived and `terminalIssue` schedules across list rows, detail views, and entity/project inspectors) and direct `Run now` / `Reschedule` / `Archive` controls.
  - Display localized `archivedReason` labels, `endAt` stop times, history counts, `Duplicate` (preserving `modelOverride` and defaulting copied `once` schedules to local tomorrow so saving does not fail on a past clock time), `Reschedule` (re-enabling `archived`/`terminalIssue` rules on save across both Desktop and Mobile with contextual modal titles and reactivation notices), `Run now`, and `Delete` actions on Archived schedules across Desktop and Mobile.
  - Add `maxRuns` to Desktop `ScheduleEditor.tsx` and add both `endAt` (parsing local `YYYY-MM-DD`, `YYYY-MM-DD HH:mm`, and slash-separated dates without UTC drift) and `maxRuns` to Mobile `ScheduleEditorModal.tsx`, while keeping Mobile `ScheduleDetailView.tsx` executor cards strictly free of misplaced timing rows.

### 2. Automatic BOT Memory Opt-Out Lifecycle (`memory-opt-out-v1`)

- **Data model (`src/main/domains/memory-model.ts`, `src/shared/store-tables.ts`)**:
  - Register `memory_change_log`, `memory_curation_batches`, `memory_readd_guards`, and `memory_curation_state` in `STORE_TABLES`.
  - Add `sourceKind?: 'manual' | 'auto_chat' | 'auto_review'` and `lastAutoUpdate?: { at, previousText, previousVersion, source, batchId?, controlActionId?, acknowledged? }` to `Memory`.
  - Add `'rejected_by_user'` to `MemoryRetireReason` and `'user_reject'` + `sourceMessageIds?: string[]` to `MemoryReaddGuard` (90-day TTL for cross-session similarity, permanent match on overlapping `sourceMessageIds` with `>= 0.55` containment).
- **Default opt-out recording (`src/main/domains/tools/memory-tools.ts`, `memory-reviews.ts`, `memory.ts`, `memory-candidate-helpers.ts`)**:
  - In owner 1:1 chats (`propose_memory`), directly persist non-protected memories under `ask`, `workspace_auto`, and `trusted` policies (`sourceKind: 'auto_chat'`), checking `readdGuard` before write (unless `explicitUserRequest: true` clears matching guards) and emitting a reversible `save_memory` `ControlActionRecord`.
  - In background `memory_review` with default `writeMode: 'auto_searchable'`, auto-settle both `high` and `medium` confidence non-protected proposals (including for `ask`-mode BOTs) into `searchable` tier (`sourceKind: 'auto_review'`), recording `lastAutoUpdate` on overwrites and attaching a quiet `save_memory` `ControlActionRecord` onto the latest settled source-session assistant run (without bumping unread state or sending push notifications; deferred if the session currently has an active streaming run).
  - Keep `userEdited: true` and `pinned: true` memories protected from silent overwrite, keep secret redaction and `privacyIsolated` 8-point fences strict, and preserve existing explicit `writeMode: 'suggest_only'` / `'off'` user preferences.
- **One-click dismiss, revert & suppression closure (`memory.ts`, `control-actions.ts`, `memory-curation.ts`)**:
  - Add RPCs: `memory.dismiss` (retires with `rejected_by_user` + records `user_reject` guard + marks linked control action undone), `memory.revertAutoUpdate` (restores `previousVersion` revision + records `user_reject` guard on the rejected new text + clears `lastAutoUpdate`), and `memory.ackAutoUpdate`.
  - Upgrade `undoDirectSave` (backing `controlActions.undo` for `save_memory`) so undoing a newly saved memory retires it as `rejected_by_user` with a `user_reject` guard, and undoing an update restores the previous revision while recording a `user_reject` guard on the rejected new text.
  - Upgrade `undoCurationBatch` so undoing an updated memory from a `review_auto_settle` batch also records a `user_reject` guard for the rejected new text.
  - Emit privacy-safe `memory.changed` (`{ botId, epoch, ts }`) over the remote event bus so Mobile refreshes automatically.
- **Desktop & Mobile UI**:
  - Upgrade inline L1 `AppliedActionList` receipts (and Mobile's multi-action `AppliedActionsSheet`) for `save_memory` (`Dismiss` for created auto-memories, `Revert` + previous-text preview for auto-updates, preserving multi-item collapse and quiet terminal states such as `Dismissed` / `Reverted`).
  - Render calm L1 `Auto-updated` attribution with previous-text preview and one-click `Revert` / `Dismiss notice` on Desktop `MemoryListItem.tsx` and Mobile `MobileMemoryTab.tsx`, expose per-item `Dismiss` (with 5-second Undo toast) on auto-generated memories, and label `rejected_by_user` clearly in `Retired` with one-click `Restore` (clearing matching suppression guards).

## Acceptance Criteria

1. A `once` schedule automatically archives as `completed_once` (`archived: true, enabled: false`) once its run settles cleanly, releasing session auto-archive protection; if it fails, is blocked, or is missed offline, it stays in the active list with `terminalIssue` and auto-archives once a manual rerun succeeds.
2. Recurring schedules with `endAt` or `maxRuns` drain active runs and pending approvals before auto-archiving (`end_time_reached` / `max_runs_reached`), never delete archived history after 7 days, and support Duplicate / Reschedule / Run now across Desktop and Mobile.
3. Both interactive `propose_memory` (including `ask`-mode owner 1:1) and background `memory_review` (`high` and `medium`) write non-protected memories directly by default, surface quiet L1 inline receipts with one-click Dismiss / Revert, highlight auto-updated rows with one-click rollback, and suppress re-extraction via `user_reject` guards (permanent for same source messages, 90 days cross-session, cleared on manual restore/save).
4. `userEdited`/`pinned` memories, secret credential blocking, `privacyIsolated` fences, non-owner ACL isolation, and explicit `suggest_only`/`off` preferences remain intact.
5. System Skills (`resources/system-skills/` + monotonic `_versions/*.md`), `src/main/capabilities/product-catalog.ts`, targeted unit/contract tests, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, `pnpm check:terminology`, and `pnpm check:system-skills` all pass.
