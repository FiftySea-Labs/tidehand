# 2026-12-14 · BOT avatar tool contract simplification and schema integrity

- Updated `tidehand-bot-orchestrator` to reflect that `create_bot` and `update_bot` no longer require an internal `version: 2` field on `avatar` (`emoji`, `initials`, `image`) or a `tone` on `preset` avatars; the host injects `version: 2` and resolves optional/alias tones automatically while remaining backward-compatible with callers that pass `version: 2`.
