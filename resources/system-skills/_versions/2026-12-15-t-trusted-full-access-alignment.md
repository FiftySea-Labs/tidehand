# 2026-12-15 · Full Access (`trusted`) Permission Alignment & Zero-Floor Protection

## Summary

Aligned the highest permission tier (`trusted`, displayed as **Full access** / **完全访问** across Desktop and Mobile while preserving the wire `trusted` enum for full backward compatibility) to allow non-Keychain host development paths, interactive background terminals, unclassified native CLI tools, authorized run-attachment archiving, and owner screen capture without routine prompts, while consolidating strict zero-floor hard blocks across every tool and runtime.

## Changes

- **Zero-Floor Hard-Protection Single Source of Truth**: Added `isZeroFloorProtectedPath`, `KEYCHAIN_SHELL_RE`, and shared `RUNTIME_TOKEN_SHELL_RE` in `src/main/policy/sensitive-paths.ts`. Across all tiers (including owner `trusted`), macOS `Library/Keychains` (paths and `security` CLI dump/query commands), TideHand internal `dataRoot` (`tidehand.db*`, `state.sqlite*`, `vault`, sibling BOT directories), runtime OAuth/ACP token files, and symlink escapes to those targets remain hard-denied.
- **Non-Keychain Host Path Access & Attachment Archiving**: In verified owner single-user `trusted` contexts (excluding external IM groups, native multi-BOT group chats, and non-owner sessions), workspace read/write/search tools, native CLI evaluation (`execution-profile.ts`), and ACP permission gates allow non-Keychain host development paths while passing `profile.allowedReadFiles` into `shellReferencesDataRoot` so authorized run attachments can be archived cleanly without false positives.
- **Background Terminal, Native CLI & Screen Capture Parity**: Aligned `terminal_start` (including interactive REPLs) and `terminal_write` with `trustedOwnerBypass` while re-evaluating policy on every `terminal_write` to block post-downgrade TOCTOU writes; auto-allowed unclassified native CLI tools outside Plan Mode under owner `trusted` (removing `UNKNOWN_NATIVE_TOOL_REVIEW` from non-upgradeable reasons); and aligned owner `trusted` `capture_screen` with Computer Use.
- **Cross-Platform Full Access Copy & Confirm Dialog Safety**: Updated Desktop and Mobile i18n catalogs to display `trusted` as **Full access / 完全访问** with explicit zero-floor and scope notices, defaulting Desktop confirmation modal focus to Cancel with semantic danger confirmation styling.
