---

name: TideHand Computer Use
description: macOS desktop GUI automation best practices, accessibility-first control, safety gates, and permission troubleshooting.
---

# TideHand Computer Use

Use this Skill when operating native macOS desktop applications through TideHand's `cua_*` tools or diagnosing why Computer Use is unavailable. If you only need a single read-only screenshot of a screen or window without GUI input automation, prefer the deferred `capture_screen` tool (owner confirmation + Screen Recording permission only, no `cua-driver` or Accessibility required).

## Before Acting: Check Live Readiness

1. If `cua_*` tools are missing or fail with `COMPUTER_DISABLED` / `CUA_OS_PERMISSION_MISSING` / `OS_PERMISSION_REQUIRED` / `DESKTOP_INPUT_SHELL_BLOCKED`:
   - Call `app_capabilities({ scope: "runtime", capabilityId: "computer_use" })` to inspect the exact blocker (`disabled_globally`, `driver_not_installed`, `driver_not_running`, `missing_os_permission`, or `opted_out_for_executor`).
   - If globally disabled or missing the `cua-driver` runtime, call:
     `open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse", reason: "Enable Computer Use and install driver" })`
   - If missing macOS OS permissions (Accessibility, Screen Recording, Automation, Calendar, Reminders, Contacts, Protected Folders, or Full Disk Access — none of which are bypassed by `trusted` mode), call:
     `open_settings_link({ scope: "settings", page: "permissions", reason: "Grant macOS System Permissions" })`
   - If opted out for the current BOT/Flow only, call:
     `open_settings_link({ scope: "executor_inspector", section: "capabilities", reason: "Re-enable Computer Use for this executor" })`
2. **Never bypass disabled Computer Use via shell**: do not use `osascript` (`System Events` keystroke/click), `cliclick`, `CGEvent`, or Python GUI automation in `run_shell` when Computer Use is off — TideHand blocks those attempts.

## Operating Discipline (When Ready)

- **Accessibility tree first**: inspect UI elements via accessibility/window read tools before issuing coordinate clicks.
- **Verify state after mutations**: re-read the focused window or take a fresh capture after clicking or typing instead of firing blind click chains.
- **Handle sensitive apps carefully**: Keychain Access, password managers (1Password, Bitwarden, Passwords), and System Settings require explicit confirmation under `ask` and `workspace_auto` modes; under owner Full access (`trusted`) in 1:1 BOT and Flow runs, desktop control and `capture_screen` proceed without routine popups, so avoid unintended clicks or text entry in credential or system windows unless explicitly requested. Inside native multi-BOT group chats, desktop control (`cua_*`) still requires confirmation and `capture_screen` remains 1:1-only. Non-owner, group, unattended, Plan Mode, `ask`, and `workspace_auto` runs continue hard-blocking macOS Keychain filesystem paths and CLI Keychain dump commands.
- **Yield cleanly**: if the user moves the mouse or interrupts automation (`CUA_USER_YIELDED`), pause immediately and confirm before resuming.
