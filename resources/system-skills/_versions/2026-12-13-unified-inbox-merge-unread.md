# 2026-12-13 · Unified Inbox merges Unread replies into Pending across Desktop and Mobile

- Simplified Unified Inbox top-level navigation across Desktop and Mobile from three tabs (`Pending | Unread | Handled`) to two tabs (`Pending | Handled`), ordering `Unread replies` as a lightweight fourth section below `Your call`, `Needs a fix`, and `Suggestions & follow-ups` with a section-level `Mark all read` action.
- Added lightweight unread clearing across platforms: Desktop 900ms grace settle + hover freeze + mixed non-high-risk/unread batch selection + keyboard triage (`E`/`O`/`X`), Mobile swipe-left mark read (`ReanimatedSwipeable`) + multi-select batch mark read, foreground/focus auto-mark-read gates, and a two-tier outer navigation badge (numeric count for actionable items, quiet dot when only unread replies exist).
- Updated `AGENTS.md` and `product-catalog.ts` (`unified-inbox` help entry) in sync.
