# 2026-12-22 — P1-4 Group Chat Controlled Sequential Handoff & `group_handoff` Tool

- Added Mode A deterministic sequential pipeline (`dispatchMode: 'sequential'`, `maxHops` clamped `1..5`) and Mode B bounded `group_handoff` builtin tool (`L0_auto`, `allowHandoff: true`, acyclic `visitedBotIds`, per-hop ACL & quota checks).
- Preserved `systemEvent: 'handoff'` exclusively for Project Auto-Rollover; BOT-to-BOT handoffs record `routingMeta` (`fromBotId`, `hopIndex`, `maxHops`, `handoffNote`) and emit `systemEvent: 'round_capped'` when capped.
- Documented sequential group handoff and `group_handoff({ targetBotId, note })` in `tidehand-bot-orchestrator`, `tidehand-longform-fiction`, `tidehand-study-research`, and `src/main/capabilities/product-catalog.ts`.
