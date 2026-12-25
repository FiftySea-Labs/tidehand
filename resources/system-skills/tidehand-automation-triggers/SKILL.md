---

name: TideHand Automation Triggers
description: Choose and manage schedules, event waits, file/web watchers, inbound webhooks, and proactive check-ins cleanly.
---

# TideHand Automation Triggers

Use this Skill when setting up recurring checks, reminders, event-driven triggers, file/URL monitors, or inbound webhooks in TideHand.

## Choosing the Right Trigger

1. **Time-based reminder, daily digest, or recurring check** → `schedule_create` (defaults to `mode="bot"` with `bindToCurrentSession=true`; pass `targetBotId` in owner 1:1 chat to schedule another BOT; pass optional `endAt` epoch ms or `maxRuns` `1..1000` for bounded recurring checks). Use `schedule_list` (`includeArchived=true` to inspect archived rules) / `schedule_get` / `schedule_update` (agents may shorten `endAt` or lower `maxRuns`, but only human UI actions may extend/clear limits or unarchive rules) / `schedule_set_enabled` / `schedule_complete` (marks a finished temporary/goal-oriented schedule complete and archived with a zero-LLM closure notice) / `schedule_delete` / `schedule_run_now` to manage existing schedules in place. Completed one-shot schedules and recurring schedules reaching `endAt` or `maxRuns` drain any active runs or pending approvals and then automatically archive (`archived: true`, preserving reason badges, run history, Duplicate, and Reschedule permanently instead of deleting after 7 days), whereas failed, blocked, or offline-missed one-shot/final schedules stay in the Active list with an issue marker until rerun successfully (which auto-archives) or archived manually. Failure alerts automatically clear once a newer healthy run or manual trial succeeds.
2. **Pause until a future time or external event wakes this BOT** → `await_event` / `list_waits` / `close_wait`.
3. **Monitor local file changes or periodic condition triggers** → `watcher_create` / `watcher_list` / `watcher_set_enabled`.
4. **Receive HTTP POST callbacks from external services** → `webhook_create` / `webhook_list` / `webhook_set_enabled`.
5. **Periodic low-noise proactive checklist** → `proactive_checklist_manage` / `proactive_recent_activity`.

## Quiet & Safe Unattended Discipline

- Always inspect existing schedules/watchers/webhooks first so you update in place instead of creating duplicates.
- During scheduled or proactive background runs, call `schedule_report_no_update` or `proactive_stay_silent` whenever there are no actionable findings so the user is never spammed, or call `schedule_report_failure` when a required upstream dependency is broken so the run is flagged as failed while preserving your explanation. Schedules also support an owner-approved zero-token `preRunGuard` (`mode: "check_script"` pointing to a bare filename under `<workspace>/scripts/`) that skips waking the model when the script emits `{"wakeAgent": false}` and passes bounded context when `{"wakeAgent": true, "context": "..."}`. When reaching out proactively via `proactive_emit_feedback`, keep messages brief and conclusion-first (2–5 short lines) and never expose internal UUIDs, raw tool names, or raw error codes. For BOT schedules, `silentByDefault: true` (editable via `schedule_create`, `schedule_update`, or the Desktop/Mobile schedule editor) guides the run to stay silent when nothing changed while still delivering normal Markdown reports, interactive cards, and attachments when substantive findings exist.
- External IM schedule pushes are strictly opt-in: newly connected IM channels (WeChat, Feishu, Telegram, Slack, Discord, DingTalk, WeCom) default to off, and desktop/mobile schedules stay inside TideHand unless explicit `pushToChannelIds` (or the schedule editor's External IM push picker) is configured. Schedules created inside an IM DM conversation automatically bind and push back to that originating DM; externally pushed summaries from desktop/background schedules also mirror cleanly into the target IM channel session and record delivery outcomes on occurrence history.
- Both Desktop and Mobile surface unattended schedule readiness checks (highlighting ask-mode, non-Full-access child executors, or untrusted workspace skills), Flow input configuration (with host directories kept read-only remotely), one-shot `catchUp`, per-schedule `modelOverride`, per-schedule external IM push targets, trial run history, and global Run History inspection.
- For automation inspection or manual toggles, guide the owner via `open_settings_link({ scope: "executor_inspector", section: "automation" })`.
