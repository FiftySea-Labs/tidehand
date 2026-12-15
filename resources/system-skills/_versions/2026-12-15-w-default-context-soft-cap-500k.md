# 2026-12-15 · Raise Default Context Soft Cap to 500K

- Raised the default context-window soft cap (`EXTENDED_CONTEXT_SOFT_CAP`) from `200K` to `500K` tokens across 1:1 BOT auto-compaction, Pi native auto-compaction targets, Group Chat auto-compaction, and 1-hour prompt-cache pre-expiry compaction (`CACHE_EXPIRY_MIN_TOKENS_CAP`).
- Models with physical context windows up to `500K` now use their full window by default without soft-capping; models above `500K` (such as 1M-class models) default to a `500K` soft cap (`400K` auto-compact line at `0.8`) unless **Extended context** (`allowExtendedContextWindow`) is enabled on the BOT.
- Updated Desktop (`ContextGauge`, `ModelCatalogPanel`, `ModelDetailModal`), Mobile (`BotInspectorOverviewTab`), i18n catalogs, `resources/system-skills/tidehand-bot-orchestrator/SKILL.md`, and `src/main/capabilities/product-catalog.ts` in sync.
