# 2026-12-13 Batch 3A Core Agent Tools (Terminals, Check Scripts, BYOK Image Gen, PDF/HTML Preview, History & Side Tasks)

- Added deferred host-managed background terminal tools (`terminal_start`, `terminal_read`, `terminal_write`, `terminal_stop`) reusing Controlled Shell approval, Seatbelt sandbox, 2-phase `vaultEnv` redaction, 256 KB ring buffer, per-run concurrency cap (4), and automatic run-end cleanup.
- Extended scheduled `preRunGuard` with owner-approved zero-token sandboxed `check_script` (`<workspace>/scripts/<name>`, JSON `wakeAgent` + bounded `context`) and added `schedule_report_failure` for structured scheduled failure reporting.
- Added deferred model-agnostic BYOK `generate_image` tool reusing configured OpenAI, Google Gemini, or xAI API keys with pixel validation and deliverable attachment staging.
- Added deferred `docs_render_pdf` (HTML/Markdown to paginated PDF) and `html_preview` (sandboxed offscreen screenshot + console error self-check) via serialized offscreen Electron rendering.
- Extended `session_history_search` (optional empty query for recent turns), `session_history_read` (`includeWorkSteps: true` redacted tool step recall), `start_side_task` (`readOnly: true` + `maxOutputChars`), and added `message_side_task` for multi-turn side-task follow-ups.
- Updated `tidehand-office-and-deliverables/SKILL.md`, `tidehand-automation-triggers/SKILL.md`, `tidehand-bot-orchestrator/SKILL.md`, and `product-catalog.ts` in sync.
