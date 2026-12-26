---

name: TideHand Browser Automation
description: Built-in persistent-profile Chromium workflow using snapshot refs, login handoffs, Vault autofill, and unattended Flow rules.
---

# TideHand Browser Automation

Use this Skill for dynamic web apps, SPAs, authenticated websites, or multi-step web interactions using TideHand's built-in Chromium browser.

## Choosing the Right Tool

- Use `web_search` for live factual lookups and `web_fetch` for static public pages.
- Prefer an already-connected authenticated MCP integration (e.g., Notion, GitHub, Linear MCP) over opening that service's web app in the browser.
- Use `browser_open`, `browser_snapshot`, and `browser_act` when a site requires JavaScript rendering, interaction, or saved login cookies from a persistent Browser Profile.
- Discover secondary browser tools on demand via `tool_search` / `tool_call`: `browser_read`, `browser_screenshot`, `browser_tabs`, `browser_dialog`, `browser_console_network`, `browser_evaluate`, `browser_handoff`, `browser_upload`, `browser_fill_secret`, `browser_run_script`, and `browser_export_pdf`.

## Execution Best Practices

1. **Prefer snapshot refs (`r<rev>:e<N>`) over raw CSS selectors**: run `browser_snapshot` after navigation or major DOM changes so actions target exact live elements.
2. **Zero-plaintext authentication**:
   - Never ask the user to paste passwords or 2FA codes into chat.
   - For saved Vault credentials, call `browser_fill_secret`.
   - For login walls, CAPTCHAs, OAuth prompts, or payment pages in an interactive BOT session or manual Flow run, call `browser_handoff` so the user signs in directly in the managed browser split dock (or detached window) and resumes the BOT without switching apps.
3. **Unattended Flow / Schedule runs**:
   - Interactive `browser_handoff` is unavailable during scheduled/unattended, group, or non-owner runs. If a site returns a login wall or CAPTCHA, stop retrying (do not loop `browser_act({ action: "wait" })` more than twice) and clearly report the target domain and browser profile name so the owner can sign in.
4. **Multi-tab efficiency and cleanup**:
   - When closing multiple temporary tabs opened during a run, prefer a single batch call `browser_tabs({ action: "close", tabIds: [...] })` rather than closing tabs one by one.
   - For `browser_evaluate`, pass a single JavaScript expression or an IIFE (`(() => { ... })()`).
5. **Large screenshots**:
   - `browser_screenshot` accepts optional `format` (`"png"` | `"jpeg"`) and `quality` (`40`–`95`) parameters and automatically compresses captures exceeding `4.5 MiB` into JPEG so vision models do not reject oversized attachments.
6. **If Built-in Browser is disabled**:
   - Call `app_capabilities({ scope: "runtime", capabilityId: "browser" })` and guide the user with `open_settings_link({ scope: "settings", page: "browser" })` (or `scope: "executor_inspector", section: "capabilities"` if disabled only on this executor).
