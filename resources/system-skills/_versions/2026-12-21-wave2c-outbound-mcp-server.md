# 2026-12-21-wave2c-outbound-mcp-server

- Added local loopback-only Outbound MCP Server (`src/main/mcp-server/`) exposing 8 scope-gated tools (`list_bots`, `ask_bot`, `get_run_status`, `search_bot_memory`, `list_projects`, `search_project`, `list_flows`, `run_flow`) over Streamable HTTP MCP (with Direct JSON vs SSE `progressToken` compatibility) and a zero-dependency Node ESM stdio shim (`resources/cli/tidehand-mcp.mjs`).
- Enforced zero Vault exposure, fail-closed unattended safety floors (`origin.kind === 'outbound_mcp'`), `Host`/`Origin`/Bearer SHA-256 authentication, and Owner-only management UI in Settings → Remote Access (`OutboundMcpSection.tsx`) with `open_settings_link` discovery.
- Updated `resources/system-skills/tidehand-secrets-and-integrations/SKILL.md` and `src/main/capabilities/product-catalog.ts` (`vault-and-mcp`).
