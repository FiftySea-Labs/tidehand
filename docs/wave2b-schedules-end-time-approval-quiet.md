# Wave 2B: Schedule End Time & 7-Day Cleanup, Recovery Alert Auto-Clear, Run-Scoped Approvals, Quiet-Run Grouping, and Persistent Session File History

## Overview

Wave 2B (`P0-4`) closes key scheduling, approval ergonomics, and low-noise conversation gaps:

1. **Temporary Schedule `endAt` & `schedule_complete` (`src/main/schedules/end-time-and-cleanup.ts`, `schedules/index.ts`, `schedule-tool-specs.ts`, `schedule-tools.ts`)**:
   - Adds `endAt`, `endedAt`, `endedReason` (`'end_time_reached' | 'completed_by_agent'`), and `endNoticePostedAt` to schedule rules and advertises `schedule-end-time-v1`.
   - Enforces all 6 lifecycle invariants: `plan()` wakes at `min(nextAt, endAt)`, atomic deactivation + idempotent zero-LLM session closure notice, triple race check (`claim()`, post-`check_script`, pre-delivery), offline missed-slot guard (never records/runs slots `>= endAt`), human-only extension ratchet (agents may create with `endAt`, shorten `endAt`, or call `schedule_complete`, but only human UI RPCs may extend/clear `endAt` or re-enable ended rules), and portability preservation.
2. **7-Day Expired Schedule Auto-Cleanup with Mutation Barrier**:
   - Cleans up ended or completed `once` schedules after 7 days (batches `<= 50`) while preserving bound conversations and messages, skipping active runs / in-flight check scripts / unrecovered alerts, sweeping orphan `schedule_occurrences`, and serializing concurrent mutations behind a scheduler mutation barrier.
3. **Auto-Clear Schedule Failure Alerts After Recovery (`collectUnrecoveredBadScheduleOccurrences`, `inbox-sources.ts`, `schedules/index.ts`)**:
   - Suppresses 24h `missed`/`blocked` inbox alerts once a strictly newer healthy occurrence or successful `schedule_trial` completes (`latestHealthyTs > latestBadTs`), and resets `consecutiveUnattendedBlocks` on trial recovery.
4. **Run-Scoped Approval (`allow_for_run` / `rememberForRun`) (`approval-service.ts`, `attention.ts`)**:
   - Adds in-memory `runApprovals` (LRU 200, cleared immediately on run settlement) using strictly host-issued scope keys (`sessionScopeKey` or `mcp:<server>:<tool>` / `builtin:<tool>`), strictly excluded for safety-floor, destructive, high-risk, non-owner, group-channel, and unattended runs, with `approval-run-scope-v1` capability.
5. **Quiet-Run Variant Detection & L1 Consecutive Automated Turn Collapse (`packages/remote-protocol/src/quiet-run.ts`, `message-trigger.ts`, `run-lifecycle.ts`)**:
   - Recognizes bracketed/comment/hyphenated quiet tokens (`[NO_UPDATE]`, `(silent)`, `<!-- no_update -->`) strictly on `silentByDefault` automated runs without false-matching normal prose, and groups `>= 2` consecutive settled automated replies into a quiet L1 collapsible rail above the latest reply.
6. **Persistent `session_file_history` (`src/main/domains/session-file-history.ts`, `sqlite.ts`, `workspace-files.ts`)**:
   - Additive SQLite table (`200` files / `50` folders per session, `50` sessions per owner) backing `workspace.resolveSessionFile` with strict workspace/symlink/`excludedSubdirs` containment.
