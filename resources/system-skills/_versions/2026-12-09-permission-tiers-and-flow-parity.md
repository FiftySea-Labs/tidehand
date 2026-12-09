# 2026-12-09 · Permission Tiers, Controlled Shell Opt-Out & Flow Parity Alignment

- Updated `tidehand-flow-author/SKILL.md` to reflect opt-out default-on Controlled Shell (imported Flows remain `allowShell: false`), manual Flow `browser_handoff` parity (blocked only in scheduled/unattended runs), and pinned child-step privilege drift checks.
- Updated `tidehand-browser-automation/SKILL.md` to align `browser_handoff` guidance across interactive BOT sessions and manual Flow runs while keeping scheduled/unattended, group, and non-owner runs blocked.
- Updated `tidehand-bot-orchestrator/SKILL.md` to point Controlled Shell opt-out guidance to `section: "capabilities"` while keeping policy tier switches on `section: "permissions"`.
