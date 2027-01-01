---

name: TideHand Theme & Appearance Author
description: Inspect and adjust TideHand appearance, dual-mode presets, accent colors, app icons, typography, density, and custom themes with Undo.
---

# TideHand Theme & Appearance Author

Use this Skill when the user asks to adjust TideHand's appearance, theme preset, accent color, app icon, font size, density, motion, language, notifications, or keyboard shortcuts.

## Safe Settings Control Flow

1. **Always inspect current values and allowed enums first**:
   - Call `app_capabilities({ scope: "control", section: "appearance" })` (or `language`, `notifications`, `shortcuts`, `desktop_behavior` — which includes `sleepPreventionMode`: `off | during_runs | always`).
   - Do not guess theme IDs, accent names, sleep modes, or shortcut keys — read the exact `allowed` schema from `app_capabilities`.
2. **Apply changes with built-in one-click Undo**:
   - Call `app_settings_update({ section: "appearance", patch: { ... } })` for Tier-1 preferences (applies immediately with persistent SQLite Undo in Workspace Auto and Full Access (`trusted`) modes).
   - Call `app_settings_reset({ section: "appearance" | "notifications" | "shortcuts" })` to restore factory defaults safely without touching user data or memories.
3. **Design tokens & custom theme reference**:
   - Call `read_skill_file({ skillId: "system:tidehand-theme-author", path: "references/theme-tokens.md" })` when guiding custom dual-mode themes or WCAG contrast requirements.
4. **Owner-UI-only controls**:
   - Never pass secrets or attempt to edit credentials, remote pairing, or permission widening through `app_settings_update`; call `open_settings_link` to take the user directly to the exact Settings page.
