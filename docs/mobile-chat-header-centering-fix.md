# Mobile Chat Floating Header Centering Fix

## Background

On Mobile 1:1 BOT chat (`BotChatFloatingHeader`) and standalone Multi-BOT Group Chat (`GroupChatFloatingHeader`), the floating Liquid Glass header places a single `40×40` circular back/sidebar button on the leading edge and a fused `76×40` dual-action capsule `[squarePen | ⋯]` (`38pt + hairlineWidth + 38pt`) on the trailing edge whenever the user can create a new conversation (`showQuickNew`).

When the trailing dual-action capsule was introduced in `#496`, `titlePillCenterLayer` was switched from an absolute full-width centered overlay to a normal `flex: 1` container between the leading and trailing controls so long titles on narrow `375pt` viewports retain `~211pt` of width before ellipsis truncation. Because the leading (`40pt`) and trailing (`~76.33pt`) controls have asymmetric widths, centering the title pill inside the `flex: 1` slot shifted the pill `~18.2pt` to the left of the true screen center (`36pt+` visual gap asymmetry on iPhone). Commit `#501` added a `showQuickNew && showRail ? { paddingLeft: 36 } : null` offset that only applied when the iPad sidebar rail was visible, leaving all iPhones and compact iPad Slide Over / Split View layouts visibly off-center while reducing available long-title width on narrow iPad panes.

## Scope Audit

All mobile navigation headers were audited:

- **Affected (centered floating pill with asymmetric edge controls)**:
  - `apps/mobile/src/components/bot-chat/BotChatFloatingHeader.tsx` (1:1 BOT chat)
  - `apps/mobile/src/components/group-chat/GroupChatFloatingHeader.tsx` (standalone Group Chat)
- **Unaffected (verified)**:
  - `apps/mobile/src/features/projects/MobileProjectDetailHeader.tsx`: embedded Project chat omits the floating header (`embedded={true}`) and uses a left-aligned header bar (`[back] [project icon] [title ⌄ (flex: 1)] [actions...]`).
  - `apps/mobile/src/components/flow-detail/FlowDetailHeader.tsx`, `MobileInboxHeader.tsx`, `MobileRootTabHeader.tsx`: intentionally left-aligned headers.
  - `apps/mobile/app/quick-capture.tsx` and `apps/mobile/app/incoming-share.tsx`: symmetric leading/trailing placeholders around centered titles.

## Requirements & Design

### 1. Clamped Geometric Centering Geometry (`apps/mobile/src/features/chat/floatingHeaderCentering.ts`)

Introduce a pure, framework-free layout helper so centering math is deterministic and unit-tested directly under Node:

- `FLOATING_HEADER_LAYOUT_EPSILON = 0.5`: suppresses sub-pixel floating-point measurement noise.
- `FLOATING_HEADER_SHIFT_DEADZONE = 0.25`: avoids applying negligible sub-pixel transforms when the header is already symmetric.
- `hasMeaningfulHeaderMetricDelta(prev, next)`: returns `true` only when `Math.abs(next - prev) >= FLOATING_HEADER_LAYOUT_EPSILON`.
- `computeFloatingHeaderCenterShift({ headerWidth, slotX, slotWidth, pillWidth })`:
  - Returns `0` when any input is non-finite or `headerWidth <= 0`, `slotWidth <= 0`, or `pillWidth <= 0`.
  - Computes the true horizontal midpoint of the symmetric header bar (`left: 16, right: 16`): `targetCenter = headerWidth / 2`.
  - Computes the flex-centered midpoint of `titlePillCenterLayer`: `slotCenter = slotX + slotWidth / 2`.
  - Computes the desired shift to reach true screen/pane center: `desiredShift = targetCenter - slotCenter`.
  - Computes the maximum horizontal slack available inside `titlePillCenterLayer` without crossing either edge boundary: `halfRoom = Math.max(0, (slotWidth - pillWidth) / 2)`.
  - Clamps the shift strictly within safe bounds: `shiftX = Math.max(-halfRoom, Math.min(halfRoom, desiredShift))`.
  - Returns `0` if `Math.abs(shiftX) < FLOATING_HEADER_SHIFT_DEADZONE`.

### 2. Behavioral Guarantees Across Viewports & Title Lengths

1. **Short & Medium Titles (`pillWidth <= slotWidth - 2 * |desiredShift|`)**:
   - `shiftX === desiredShift` (`~+18.17pt` on 3x iPhone with `showQuickNew`).
   - The title pill sits at the exact horizontal center of the screen (iPhone) or detail pane (iPad Split View / Full Screen) with `0pt` offset error.
2. **Sliding Zone (`slotWidth - 2 * |desiredShift| < pillWidth < slotWidth`)**:
   - `shiftX === halfRoom`, holding exact `8pt` clearance from the trailing dual capsule while expanding smoothly into the wider leading margin with zero premature ellipsis truncation.
3. **Overflow / Very Long Titles (`pillWidth >= slotWidth`)**:
   - `halfRoom === 0` and `shiftX === 0`.
   - The pill spans the full safe flex slot (`~210.5pt` on `375pt` iPhone SE/mini) with `8pt` clearance from both leading and trailing controls and truncates cleanly with `<Text numberOfLines={1}>` ellipsis.
4. **Symmetric Fallback (`showQuickNew === false`)**:
   - Leading (`40pt`) and trailing (`40pt`) controls match, so `slotCenter === targetCenter` and `shiftX === 0`.
5. **RTL, Dynamic Content & Viewport Resizes**:
   - Measuring `headerWidth`, `slotX`, `slotWidth`, and `pillWidth` directly from Yoga `onLayout` handles RTL direction (automatic sign flip), `StyleSheet.hairlineWidth`, live `· N running` badge expansion, L0→L1→L2 session title updates, orientation changes, and iPad Split View resizing automatically.

### 3. Shared React Hook & Header Integration

- Add `apps/mobile/src/components/useFloatingHeaderCentering.ts` storing `{ headerWidth, slotX, slotWidth, pillWidth }` in a single state object with epsilon deduplication so batched commit layouts trigger minimal re-renders.
- Apply `transform: [{ translateX: shiftX }]` on the inner `titlePillWrap` `<Pressable>` in both `BotChatFloatingHeader.tsx` and `GroupChatFloatingHeader.tsx`, and remove the iPad-only `showQuickNew && showRail ? { paddingLeft: 36 } : null` workaround.
- Because `shiftX` is strictly clamped to `[-halfRoom, +halfRoom]`, the translated pill always remains inside `titlePillCenterLayer`'s layout bounds (`[0, slotWidth]`): touch hit-testing, accessibility focus frames, and native iOS `TideHandGlassView` (`UIGlassEffect`) bounds remain intact, and `onLayout` never feeds back or oscillates.

## Failure Handling & Acceptance Criteria

- Invalid, zero, or `NaN` layout metrics safely resolve to `shiftX = 0` (graceful fallback to the bounded `flex: 1` slot).
- Short/medium BOT and Group titles are geometrically centered on iPhone SE (`375pt`), iPhone Pro/Pro Max (`393–440pt`), and iPad Split View / Full Screen (`showRail` true and false).
- Long titles never overlap either the leading back/sidebar button or the trailing `[squarePen | ⋯]` dual capsule and preserve `~211pt` max width on `375pt` viewports before ellipsis truncation.
- Unit tests in `apps/mobile/src/features/chat/floatingHeaderCentering.test.ts` cover all viewport sizes, title length zones, symmetric mode, RTL, dynamic metric updates, and invalid inputs.
- `pnpm test:mobile`, `pnpm lint`, `pnpm typecheck`, `pnpm check:test-hygiene`, `pnpm check:code-health`, and live iOS Simulator visual verification pass cleanly.
