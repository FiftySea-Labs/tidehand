# 2026-12-13 Lightweight Screen Capture, Ask User Enhancements & Canvas Flow Builder

- Added deferred `capture_screen` tool for interactive owner BOT runs so assistants can take a one-time confirmed screenshot (or list displays/windows) using Screen Recording permission only, without enabling global Computer Use (`cua-driver`) or Accessibility.
- Enhanced `ask_user` with per-question `isSecret` (masked input on Desktop and Mobile, zero plaintext persistence in SQLite, excluded from direct chat-box reply) and optional `nonBlocking` mode paired with `withdraw_ask_user` for non-blocking interactive questions.
- Added the default-collapsed AI Flow Builder drawer inside the Desktop Visual Flow Canvas (`flows.builder.getState`, `flows.builder.send`, `flows.builder.clear`) with selected-step context injection, clickable step-level diffs, and one-click `flows.rollbackVersion` undo.
- Updated `tidehand-computer-use/SKILL.md`, `tidehand-flow-author/SKILL.md`, and `product-catalog.ts` in sync.
