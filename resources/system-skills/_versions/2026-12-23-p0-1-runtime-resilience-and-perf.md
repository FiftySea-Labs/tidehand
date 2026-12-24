# 2026-12-23 — P0-1 Runtime Resilience, Live Tool-Preparing Progress & Resident Performance Governance

## Changes

- Added Pi runaway periodic repetition loop breaker (`MODEL_REPETITION_LOOP_DETECTED`) with structured JSON/YAML/Markdown-table non-false-positive protection and one-shot next-turn `<turn-context>` recovery hints.
- Added ephemeral live `tool_preparing` activity progress across Pi and Claude (1,000 ms delay threshold, early filename extraction, Desktop & Mobile activity ticker integration without persisting premature steps).
- Added Claude Code `"Autocompact is thrashing"` classification (`MODEL_CONTEXT_OVERFLOW` / `CLAUDE_COMPACTION_THRASHING`), automatic native CLI session reset on thrashing, and `PostToolUse` + `SessionStart(compact)` post-compaction Skill reload guards.
- Hardened Skill creation (`create_skill` inline and local package import), auto-learned Skill suggestions, and updates against Vault/secret redaction mutations and newly introduced `[REDACTED]` / `<redacted:...>` / `•••` filter markers, and enforced Unicode-safe startup Skill description budgets (truncating before XML-escaping workspace entries) across TideHand catalogs and Pi `before_agent_start`.
- Added reusable download-safe `EphemeralSessionPool` (with idempotent release, open-page auto-retry, and timeout listener cleanup) wired into offscreen HTML/PDF renderers and ephemeral Electron browser profiles, `BrowserLaneManager.clearProfile` + bounded main-process session/turn maps, SQLite row-value cursor seek (`idx_records_runs_executor_created_id`), Mobile streaming `WeakMap` memoization, and 256 KiB event-loop-yielding abortable SHA-256 fallback hashing.
- Synchronized `tidehand-skill-manager` System Skill and `src/main/capabilities/product-catalog.ts`.
