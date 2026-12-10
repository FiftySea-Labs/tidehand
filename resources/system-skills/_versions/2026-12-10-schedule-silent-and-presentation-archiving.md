# 2026-12-10 · Scheduled Quiet-When-Unchanged Delivery & Presentation Tool Preservation

- Updated `tidehand-automation-triggers/SKILL.md` to clarify BOT schedule `silentByDefault` semantics (`schedule_create`, `schedule_update`, and Desktop/Mobile schedule editors): substantive scheduled reports, interactive cards, and attachments deliver normally while explicit `schedule_report_no_update` / `proactive_stay_silent` calls or empty runs stay quiet.
- Updated `src/main/capabilities/product-catalog.ts` (`flows-vs-schedules`) to note quiet-when-unchanged (`silentByDefault`) schedule configuration across BOT tools, Desktop, and Mobile.
