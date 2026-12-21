# Wave 2C: Outbound MCP Server & Stdio Shim (`P0-5`)

## Overview

Wave 2C exposes TideHand's BOTs, BOT memories, Projects, and Flows to external local AI agents (Claude Code, Cursor, Codex, Antigravity) over standard Streamable HTTP MCP (`POST http://127.0.0.1:<port>/mcp`) plus a zero-dependency Node ESM stdio shim (`resources/cli/tidehand-mcp.mjs`).

## Security & Architecture Invariants

1. **Disabled by default & loopback-only**: Listens strictly on `127.0.0.1`, writes `0o600` atomic `<profileRoot>/mcp-server/discovery.json`, rejects non-loopback `Host` (`403 HOST_NOT_ALLOWED`) and any browser `Origin` header (`403 ORIGIN_NOT_ALLOWED`), caps bodies at `512 KiB` with `10s` read timeout, and verifies `Authorization: Bearer th_mcp_<secret>` via SHA-256 + `timingSafeEqual`.
2. **Direct JSON vs SSE compatibility**: Returns `application/json` for `initialize`, `tools/list`, and normal `tools/call`; streams `text/event-stream` (`notifications/progress` keepalive every 15s) strictly when `tools/call` provides `params._meta.progressToken` AND `Accept` includes `text/event-stream`.
3. **8 scoped tools with zero Vault exposure**: Dynamically projects only authorized tools from `{ list_bots, ask_bot, get_run_status, search_bot_memory, list_projects, search_project, list_flows, run_flow }`, isolates `ask_bot` conversations under `mcp:<grantId>:<sessionKey>`, masks outputs through `ReplyMaskProvider`, never exposes Vault tools or absolute project `rootPath`, enforces `excludedSubdirs`, and marks all outbound MCP runs unattended fail-closed (`origin.kind === 'outbound_mcp'`).
4. **Owner-only management**: All enable/disable and grant create/revoke/delete RPCs enforce `OWNER_PRINCIPAL_ID` (`FORBIDDEN` for non-owners).
