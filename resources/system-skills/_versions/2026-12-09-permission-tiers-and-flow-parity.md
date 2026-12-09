# 2026-12-09 · Permission Tiers, System Permissions, Observability & Flow Parity Alignment

- Updated `tidehand-flow-author/SKILL.md` and `references/dag-and-expressions.md` to reflect opt-out default-on Controlled Shell (imported Flows remain `allowShell: false`), manual Flow `browser_handoff` parity (blocked only in scheduled/unattended runs), and pinned child-step `approvedTargetPolicyRank` drift checks & `capChildPolicyToFlow` ceiling.
- Updated `tidehand-browser-automation/SKILL.md` to align `browser_handoff` guidance across interactive BOT sessions and manual Flow runs while keeping scheduled/unattended, group, and non-owner runs blocked.
- Updated `tidehand-bot-orchestrator/SKILL.md` to document cross-BOT live runtime observability (`list_bots` / `get_bot` / `get_bot_task` `pendingAttentions`), controlled file handoff (`attachmentPaths`), and split deep-link sections (`permissions` vs `capabilities` for Controlled Shell).
- Updated `tidehand-computer-use/SKILL.md` to include `OS_PERMISSION_REQUIRED` and the unified `Settings -> Permissions` macOS System Permissions panel (non-bypassable under `trusted` mode).
- Updated `tidehand-skill-manager/SKILL.md` to document untrusted workspace skill approval/trust flow (`section: "capabilities"`) and Seatbelt write protection on `.agents/skills` and `.claude/skills`.
