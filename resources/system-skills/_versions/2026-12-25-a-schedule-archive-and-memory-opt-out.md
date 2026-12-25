# 2026-12-25-a: Schedule Auto-Archiving & Automatic Memory Opt-Out Lifecycle

- **Updated Skills**:
  - `tidehand-automation-triggers/SKILL.md`: documented one-shot (`completed_once`), `endAt` (`end_time_reached`), `maxRuns` (`max_runs_reached`), and `schedule_complete` (`completed_by_agent`) drain-before-archive lifecycle (`schedule-archive-v1`), permanent archived history retention, active-list retention for failed/missed one-shot schedules with auto-archive on successful rerun, `schedule_list.includeArchived`, and `maxRuns` ratchet rules.
  - `tidehand-bot-orchestrator/SKILL.md`: documented default opt-out automatic BOT memory persistence (`memory-opt-out-v1`) across interactive `propose_memory` (including `ask`-mode owner 1:1) and background `memory_review` (`high` and `medium`), quiet inline L1 receipts (`Dismiss` / `Revert`), highlighted `Auto-updated` rows with one-click `Restore previous`, `userEdited`/`pinned` overwrite protection, and `user_reject` suppression guards (permanent for overlapping source messages, 90 days cross-session, cleared on manual restore or `explicitUserRequest: true`).
- **Updated Product Catalog**:
  - `src/main/capabilities/product-catalog.ts`: updated `flows-vs-schedules` and `skills-management` capability/help entries to match `schedule-archive-v1` and `memory-opt-out-v1`.
