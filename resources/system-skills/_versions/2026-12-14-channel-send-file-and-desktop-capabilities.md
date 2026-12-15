# 2026-12-14 — Outbound Channel File Delivery & Target Capabilities

- Added `channel_send_file` (`exposure: 'deferred'`, `approvalTier: 'L2_confirm'`) to deliver authorized workspace files and images to media-capable external IM channels (Feishu, Telegram, Personal WeChat) with sensitive-path blocking, `O_NOFOLLOW` verification, and size guards.
- Enriched `channel_list_targets` output with per-target `capabilities` (`supportsMedia`, `supportsThread`, `maxTextChars`).
- Updated `tidehand-secrets-and-integrations/SKILL.md` and `src/main/capabilities/product-catalog.ts` in sync.
