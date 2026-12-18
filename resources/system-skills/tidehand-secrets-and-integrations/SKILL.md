---

name: TideHand Secrets & Integrations
description: Zero-touch encrypted Vault secret handoffs, authenticated HTTPS APIs, Vault shell env injection, public MCP setup, and IM channels.
---

# TideHand Secrets & Integrations

Use this Skill whenever a task needs API keys, tokens, passwords, MCP server connections, or outbound external IM messages.

## Zero-Touch Secret Discipline

1. **NEVER ask for durable credentials in chat or `ask_user`**: API keys, bearer tokens, private keys, and reusable passwords must go through `request_secret_handoff` into Vault. For ephemeral one-time codes (e.g. 2FA/OTP) that should not be stored in Vault, use `ask_user` with `isSecret: true` (masked on Desktop/Mobile, never persisted in plaintext, excluded from direct chat-box reply); for optional non-blocking prompts, pass `nonBlocking: true` on `ask_user` and cancel obsolete pending prompts via `withdraw_ask_user`.
2. **Check Vault first**: call `vault_list` (via `tool_call`) to inspect already-saved encrypted Vault entry names (values are never returned to the model).
3. **Collect missing secrets safely**: call `request_secret_handoff` with a descriptive entry name and explicit `allowedHosts` (when used with HTTPS REST APIs). The user saves the secret directly into TideHand's encrypted Vault without it ever passing through the LLM.
4. **Consume secrets without echoing**:
   - For HTTPS REST APIs (works across all runtimes): use `http_request` with `vaultHeaders` (host injects the secret in memory).
   - For local CLI tools/scripts: use `run_shell` with `vaultEnv` (injected in memory, automatically redacted from stdout/stderr).

## MCP Apps & External IM Channels

- **Connect a new public HTTP(S) MCP server**: call `request_mcp_setup` to pre-fill the owner approval card instead of asking the user to manually copy JSON configs.
- **Inspect or toggle existing MCP servers**: use `app_capabilities({ scope: "control", section: "mcp" })` and `app_settings_update({ section: "mcp", patch: ... })`, or guide owner-only edits via `open_settings_link({ scope: "settings", page: "mcp" })`.
- **External IM channels** (Feishu, Telegram, WeChat, Slack, Discord, DingTalk, WeCom): always call `channel_list_targets` before `channel_send_message` or `channel_send_file` to inspect authorized `chatId` targets and per-target `capabilities` (`supportsMedia`, `supportsThread`, `supportsStreamingEdit`, `supportsStopButton`, `supportsReactions`, `maxTextChars`). All seven platforms support zero-public-webhook local operation behind NAT — including Slack Socket Mode (with optional `xapp-` App-Level Token), Discord Gateway v10 (reusing `botToken`), DingTalk Stream (`clientId`/`clientSecret`, preserving legacy webhook mode), and WeCom AI Bot WS (`botId`/`secret`, preserving legacy webhook mode) — with bidirectional photo and file attachments (inbound photos/documents stage into BOT turns; outbound `attach_file` / generated images deliver back to the originating chat; use `channel_send_file` for authorized workspace files/images with L2 confirmation). Long-running turns on Feishu, Telegram, Slack, Discord, and WeCom stream live redacted progress cards with requester/owner-authorized Stop buttons, terminal reaction swaps, and crash-recovery orphan cleanup. Newly bound channels default scheduled/follow-up pushes to off—pass `pushToChannelIds` on `schedule_create` / `schedule_update` (or choose channels per schedule in Desktop/Mobile) when a specific schedule should push to an IM DM. Guide channel onboarding via `open_settings_link({ scope: "settings", page: "channels" })`.
- **Mobile companion pairing & connectivity**: direct users to `open_settings_link({ scope: "settings", page: "remote" })` to pair via QR code or 8-character short pairing code (verified by a 6-digit confirmation code), manage virtual LAN direct access (Tailscale / EasyTier / WireGuard, opt-in public IPv6, custom `wss://` endpoints, or self-hosted relay — including bare `IP:port` self-hosted relays using `--auto-tls` SPKI pinning, optional `--register-secret` host admission control, and seamless zero-re-pair migration for already-paired devices when switching relays), or inspect `app_capabilities({ scope: "help", capabilityId: "mobile-pairing" })`. On mobile, users can run **Check network connectivity** in **Settings → Diagnostics** to diagnose relay, WebSocket, or proxy stalls, attach photos, videos, and files up to 50 MiB via chunked E2EE uploads, and toggle **Send original photos** under **Settings → Device capabilities** (remote image tiles load via on-demand bounded previews while View original, Save, and Share always pull byte-exact originals; remote videos load poster thumbnails, stream progress immediately with cancel/local cache, and automatically transcode `.webm`/`.mkv` or large videos on Host into iOS-playable H.264 MP4 when `video-preview-v1` is negotiated).
