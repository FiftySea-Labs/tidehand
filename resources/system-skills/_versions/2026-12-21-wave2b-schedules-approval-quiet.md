# 2026-12-21-wave2b-schedules-approval-quiet

- Added temporary recurring schedule `endAt` support, agent `schedule_complete` tool, 7-day auto-cleanup of expired/completed schedules (preserving conversations), and automatic failure-alert clearing after recovery or successful trial runs.
- Added run-scoped approval (`rememberForRun` / `approval-run-scope-v1`) using strictly host-issued scope keys with high-risk and non-owner exclusions, plus `schedule-end-time-v1` capability.
- Added `silentByDefault` quiet-run variant detection, L1 consecutive automated turn grouping, and persistent `session_file_history` (`workspace.resolveSessionFile`).
- Updated `resources/system-skills/tidehand-automation-triggers/SKILL.md` and `src/main/capabilities/product-catalog.ts` (`flows-vs-schedules`).
