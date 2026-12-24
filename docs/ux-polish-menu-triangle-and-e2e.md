# UX Polish, Desktop Submenu Safety Triangle & Code-Health Baseline Tightening

## Overview

This document specifies five targeted quality and interaction improvements identified during three-platform (Desktop, iPhone, iPad) end-to-end audits and code-health checks:

1. Wire the canonical desktop multi-level submenu safety triangle controller (`src/renderer/ui/menu-safety-triangle.ts`) into production desktop menu UI (`EntityActionMenu`).
2. Eliminate single-letter word wrapping (e.g., `Complete\nd`) in narrow mobile GFM Markdown tables on 393pt iPhone viewports.
3. Prevent primary label truncation (e.g., `Usage & Q...`, `Appeara...`, `Diagnost...`) in the iPad Settings dual-column master pane.
4. Apply TideHand's calm hairline input styling (`--field-line`, `--raised`, `--focus`) to `.field-input` controls in Desktop Settings Project Extensions (Hardware MCP packs & scenario pack import).
5. Advertise `'projects-v1'` in Mobile Demo Mode with realistic bilingual read-only sample Projects (`roadmap.md`, `notes.md`) so the `Projects` tab showcases Projects instead of displaying an upgrade prompt.
6. Tighten `scripts/code-health-baseline.json` via `node scripts/check-code-health.mjs --update-baseline` to lock in already-landed code-health reductions.

---

## 1. Desktop Multi-Level Submenu Safety Triangle Integration (`AGENTS.md §4`)

### Affected Files

- `src/renderer/ui/menu-safety-triangle.ts`
- `src/renderer/app/submenu-safety-triangle.ts`
- `src/renderer/app/EntityActionMenu.tsx`
- `tests/renderer/submenu-safety-integration.test.tsx` (new Vitest renderer integration test)

### Expected Behavior & Contract

- `EntityActionMenu` (shared across left sidebar right-click context menus, left sidebar hover `···` buttons, and right inspector header `···` buttons for BOTs, Group Chats, and Flows) wires `createSubmenuSafetyController` from `src/renderer/ui/menu-safety-triangle.ts` for its multi-level `Move to group` submenu.
- `createSubmenuSafetyController` exposes an explicit `activateNow(itemId: string | null)` method so click/keyboard open (`ArrowRight`, `Enter`, `Space`) and keyboard/target-change dismissal (`Escape`, `ArrowLeft`, target ID change) keep controller state synchronized with the rendered submenu.
- Leaving a parent trigger before `openDelayMs` elapses (or whenever no submenu rect is active) unconditionally cancels the pending open timer and clears `pendingId`/`pendingDeferred` so fleeting hovers never pop open stale submenus.
- While the `Move to group` submenu is open, moving the pointer diagonally from the trigger across sibling menu items inside the triangle formed by the departure point and the facing edge of the submenu defers sibling switching (keeping the submenu open for `closeDelayMs` until the pointer reaches the submenu).
- Moving outside the safety triangle onto a sibling menu item promotes a deferred sibling switch at most once (tracking `pendingDeferred`) so continuous 60Hz `pointermove` events outside the triangle never repeatedly reset the `openDelayMs` timer; when a non-submenu sibling activates, `EntityActionMenu` resets the controller via `activateNow(null)`.
- Entering the submenu (`onPointerEnterSubmenu`) clears all timers and resets `departure = null` so moving back out of the submenu onto a parent sibling never matches a stale departure triangle.
- `EntityActionMenu` registers `onCleanup(() => submenuController.dispose())` so all timers are cleared on unmount without leaks.
- `src/renderer/app/submenu-safety-triangle.ts` delegates directly to `pointInSafetyTriangle` in `src/renderer/ui/menu-safety-triangle.ts` so there is a single source of truth for triangle geometry while preserving existing imports.

### Acceptance Criteria

- `EntityActionMenu.tsx` imports and uses `createSubmenuSafetyController` with `onCleanup(() => submenuController.dispose())`.
- Vitest integration test `tests/renderer/submenu-safety-integration.test.tsx` mounts `EntityActionMenu`, opens the `Move to group` submenu, simulates diagonal pointer movement over a sibling item inside the safety triangle (asserting the submenu remains open past `openDelayMs`), enters the submenu (asserting it stays open), and moves outside the triangle onto a sibling item (asserting the submenu closes after `openDelayMs`).

---

## 2. Mobile GFM Table Single-Letter Wrap Prevention (iPhone 393pt)

### Affected Files

- `apps/mobile/src/features/bots/tableLayout.ts`
- `apps/mobile/src/features/bots/markdown-math-and-step-notes.test.ts`

### Root Cause & Expected Behavior

- `RichMessageContent` renders Markdown table cells at `fontSize: 13` with `paddingHorizontal: 12` (`24px` total horizontal padding).
- Previously, `tableLayout.ts` estimated Latin glyphs at `7.2px` (lowercase) / `8.2px` (uppercase) with zero subpixel or kerning headroom. For a 9-character proportional word containing wide glyphs like `"Completed"` (`C`, `o`, `m`, `p`, `d`), the estimated text width (`66px`) fell slightly short of CoreText's actual rendered width (~`67–69pt` on iOS SF Pro 13pt), causing `"Completed"` in a 3-column table on a 393pt viewport to wrap its final letter (`"Complete\nd"`).
- `estimateTextVisualWidth` now accounts for 13pt proportional glyph widths, weighting wide Latin letters (`m`, `w`, `M`, `W`), uppercase letters (`A–Z`), and standard Latin characters realistically, and adds a modest `6px` subpixel/kerning headroom constant (`CELL_WIDTH_HEADROOM`) alongside `CELL_HORIZONTAL_PADDING` (`24px`) while preserving compact index columns (`#`, `1`, `2`) and `MAX_COL_WIDTH = 260`.

### Acceptance Criteria

- For `['Module', 'Progress', 'Highlight']` with row `['Mobile Onboarding', 'Completed', '3-step guide + 8-char short code']` on a `393pt` viewport (card inner width ~`361pt`), the `Progress` column width provides comfortable inner text clearance (`>= 76px` inner width, `>= 100px` total column width) so `"Completed"` renders cleanly on one line without inflating tables excessively.
- All existing mobile table layout tests continue to pass, plus a dedicated regression test covering the 3-column `Progress` / `"Completed"` scenario on a 393pt viewport.

---

## 3. iPad Settings Left Column Label Truncation Fix

### Affected Files

- `apps/mobile/src/features/settings/settingsSummaries.ts`
- `apps/mobile/app/(tabs)/settings.tsx`
- `apps/mobile/src/features/settings/components/SettingsPrimitives.tsx`
- `apps/mobile/src/features/settings/settingsSummaries.test.ts` (or existing mobile settings test)

### Root Cause & Expected Behavior

- In iPad split-view Settings (`apps/mobile/app/(tabs)/settings.tsx`), `splitMaster` was fixed at `308pt` regardless of viewport width.
- Inside `SettingsNavRow` (`SettingsPrimitives.tsx`), `rowTitle` used `flex: 1` (`flexBasis: 0`) while `rowTrailing` used `flexBasis: auto` with `maxWidth: '52%'`. Yoga allocated up to 52% of row width to the muted summary value before granting remaining space to the primary row title, truncating labels such as `Usage & Quotas`, `Appearance`, `Device Capabilities`, and `Diagnostics & Advanced` to 6–8 characters.
- Fix:
  1. Introduce `resolveSettingsSplitMasterWidth(containerWidth: number): number` in `settingsSummaries.ts` (`352pt` on large iPad `>= 1024pt`, `328pt` on `>= 900pt`, `308pt` otherwise — where `containerWidth` is the available pane width after deducting the 68pt tablet navigation rail) and apply it dynamically to `splitMaster` in `apps/mobile/app/(tabs)/settings.tsx`.
  2. Update `SettingsNavRow` flex layout so `rowTitle` uses `flexGrow: 1, flexShrink: 1, minWidth: 0` (preserving natural intrinsic `flexBasis` so titles are never crushed first) while `rowTrailing` keeps `maxWidth: '52%'` with `flexShrink: 4`, prioritizing primary label readability on iPad without prematurely clipping trailing summaries on short-label 375pt iPhone rows.

### Acceptance Criteria

- Primary navigation labels in iPad split Settings (`Usage & Quotas`, `Appearance`, `Device Capabilities`, `Diagnostics & Advanced`, `Host Overview & Access`) render without premature 6–7 character truncation.
- Secondary right-aligned muted values truncate gracefully with ellipsis when long.
- Unit tests verify `resolveSettingsSplitMasterWidth` across iPad viewport widths.

---

## 4. Desktop Project Extensions Hardware MCP `<input>` Border Contrast

### Affected Files

- `src/renderer/ui/base.css`
- `src/renderer/features/settings/styles/capabilities-and-voice.css`

### Root Cause & Expected Behavior

- `HostProjectExtensionsSettings.tsx` renders Hardware MCP tool-pack configuration inputs (`3D Printer LAN Bridge`, `Printer URL`, `Firmware API`, `API Key`, `Allowed CAD Folder`, etc.) and the Scenario Pack import `<textarea>` with `class="field-input"` outside a `.field` wrapper.
- Because `src/renderer/ui/base.css` only styled `.field :is(input, textarea, select)` and had no `.field-input` selector, these inputs fell back to unstyled Chromium user-agent borders with harsh dark contrast.
- Fix:
  1. Define `.field-input` alongside `.field :is(input, textarea, select)` in `src/renderer/ui/base.css` using existing theme tokens (`border: 1px solid var(--field-line)`, `background: var(--raised)`, `color: var(--text)`, `border-radius: 10px`, `::placeholder { color: var(--muted) }`, hover/focus border `--field-line-focus`, focus ring `var(--focus)`).
  2. Refine `.host-toolpack-env-grid` in `src/renderer/features/settings/styles/capabilities-and-voice.css` with a responsive auto-fit grid and compact `36px` field height matching Settings row density.

### Acceptance Criteria

- Hardware MCP pack inputs and Scenario Pack import textarea render with calm hairline `--field-line` borders and proper focus rings in both Light and Dark themes.
- `pnpm check:theme` passes with zero raw color violations.

---

## 5. Mobile Demo Mode `projects-v1` Sample Project Showcase

### Affected Files

- `packages/i18n/src/catalogs/en/mobile/demo.ts`
- `packages/i18n/src/catalogs/zh-CN/mobile/demo.ts`
- `apps/mobile/src/features/demo/demoFixtures.ts`
- `apps/mobile/src/features/demo/demoEngine.ts`
- `apps/mobile/src/context/remote-app/useDemoModeController.ts`
- `apps/mobile/src/features/demo/demoEngine.test.ts`
- `apps/mobile/src/mobile-projects-tab-and-inbox-header.test.ts`

### Expected Behavior & Contract

- Demo Mode advertises `'projects-v1'` in both `DEMO_HOST_CAPABILITIES` (`useDemoModeController.ts`) and `DEMO_CAPS` (`demoEngine.ts`), while omitting `'projects-v2'` and `'projects-v3'` so remote creation and live file watchers remain disabled in offline Demo Mode.
- `buildDemoFixtures` provides 2 realistic bilingual read-only sample Projects (`demo-proj-launch` and `demo-proj-notes`), each containing sample Markdown documents (`roadmap.md` and `notes.md`) marked `tier: 'view_only'`, `editable: false`, `aiReadOnly: true`, along with linked conversations and project schedules.
- `useDemoModeController` populates `setProjects?.(fixtures.projects)` on entering Demo Mode and on language switching.
- `demoEngine.ts` handles read-only `projects-v1` RPC actions (`projects.list`, `projects.get`, `projects.files.listDir`, `projects.files.read`, `projects.conversations.list`, `projects.conversations.forFile`, `projects.schedules.list`, `projects.changes.list`, `projects.memory.get`) in memory; mutating project RPCs (`projects.files.write`, `projects.create`, `projects.update`, etc.) continue to fail cleanly with `DEMO_REQUIRES_MAC`.
- Project permission resolution (`resolveMobileProjectPermissions`), project detail screens (`apps/mobile/app/projects/[projectId]/index.tsx`), and incoming share (`apps/mobile/app/incoming-share.tsx`) explicitly enforce `!demoMode` (setting `canEdit = false` and `isOwner = false` for Projects even while `effectiveAcl.isOwner === true` for Demo BOTs and Flows) so Files `+`/`⋯` write actions, Pin/Delete, Settings edits/archive/delete, and incoming-share project drops stay strictly read-only in Demo Mode, with calm error toasts catching any fallback RPC failures.
- Tapping the `Projects` tab in Demo Mode shows the sample Projects list cleanly instead of `"Update TideHand Desktop on your Mac to access Projects remotely."`, and tapping any sample project lets users inspect its `roadmap.md` and `notes.md` Markdown files smoothly.

### Acceptance Criteria

- `demoEngine.test.ts` verifies `'projects-v1'` capability advertisement, `projects.list`, `projects.get`, `projects.files.listDir`, `projects.files.read` (`roadmap.md` & `notes.md`), dynamic bilingual switching, and `DEMO_REQUIRES_MAC` refusal on `projects.files.write`.
- All existing mobile demo and projects tests pass, including `pnpm check:i18n`.

---

## 6. Code-Health Baseline Tightening

### Affected Files

- `scripts/code-health-baseline.json`

### Expected Behavior

- Run `node scripts/check-code-health.mjs --update-baseline` to tighten the ratchet across the ~66 already-improved monolith and raw-store-table entries so code-health debt cannot regress.
- Verify `pnpm check:code-health` reports zero regressions and zero remaining loose entries.

---

## 7. Post-Wave 2 Tri-Platform E2E Polish (Desktop, iPhone & iPad)

- **Desktop Project Settings Left Rail & Input Accessibility (`src/renderer/features/projects/settings/project-settings.css`, `ProjectGeneralSection.tsx`)**:
  - Widen `.ps-modal` left navigation rail from `204px` to `224px` (`636px` remaining content stage > `600px` max column width) so English `"Workflow & templates"` never truncates to `"Workflow & templat..."` at full desktop widths.
  - Set `aria-label={t('desktop.projects.createNameLabel')}` on the Project Name input instead of `"General"`.
- **Mobile English Singular/Plural Grammar (`packages/i18n`, `apps/mobile`)**:
  - Fix singular count phrasing on primary Mobile & iPad screens: `1 step` vs `{count} steps`, `1 schedule` vs `{count} schedules`, `1 file` / `1 word` vs `{count} files` / `{count} words`, and `1 needs attention` / `1 needs attention on Mac` vs `{count} need attention` / `{count} need attention on Mac` (preserving natural `zh-CN` wording).
