# 2026-12-20b · Mobile Projects Bottom Tab & Top-Bar Inbox Relocation

- Promoted Projects (`app/(tabs)/projects.tsx`) into the Phone floating glass bottom tab bar (`BOTs | Flows | Projects | Settings`) with native `/projects` resolution via `(tabs)/projects` (removing the shadowed `app/projects/index.tsx`) and removed the duplicate `Projects` entry from `MobileWorkspaceToolsMenu`.
- Relocated Mobile Unified Inbox from `app/(tabs)/inbox.tsx` to standalone `app/inbox/index.tsx` triggered by a shared top-bar `MobileInboxHeaderButton` (carrying the two-tier coral actionable count / unread dot badge) inside `MobileRootTabHeader` across `BOTs`, `Flows`, and `Projects` tabs alongside a unified bare-at-rest Host scope eyebrow.
- Updated mobile deep links (`tidehand://inbox`, `tidehand://attention/<id>`, `tidehand://projects`, `tidehand://projects/<id>`), iPad Navigation Rail / `tabletShell.ts` tab-root classification, and iOS/Android hardware keyboard shortcuts (`Cmd+1..4` for `BOTs`/`Flows`/`Projects`/`Settings` and `Cmd+Shift+I` for `Inbox`).
- Synchronized `AGENTS.md`, `apps/mobile/AGENTS.md`, and `src/main/capabilities/product-catalog.ts` (`projects` and `unified-inbox`).
