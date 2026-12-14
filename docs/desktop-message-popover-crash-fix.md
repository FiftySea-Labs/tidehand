# Desktop Message Popover Blink Crash Fix & Renderer Crash Recovery

## Background

Production forensics on TideHand Desktop `v0.1.15` (Electron `45.5.0`, macOS arm64) traced a reproducible white-screen crash when a user clicks **Share** on an assistant reply to open the two-choice share popover and then clicks anywhere on the reply body:

1. **Crash signature**: Main process logged `Renderer process gone` (`reason: "crashed"`, `exitCode: 5`, Crashpad minidump). On macOS arm64, `exitCode: 5` (`SIGTRAP` / `EXC_BREAKPOINT`) corresponds to a Chromium/Blink `CHECK()` trap (`brk #0` inside `Electron Framework`), NOT an unhandled JavaScript exception (which would have been caught by `AppErrorBoundary`).
2. **Exact root cause**:
   - Settled transcript rows (`.message-bot:not(.is-streaming)` and `.message-user-row` in `src/renderer/features/bots/styles/transcript.css`) use `content-visibility: auto` for offscreen layout/paint virtualization.
   - Both `MessageSharePopoverButton` (`src/renderer/shared/execution/ConversationShareOverlay.tsx`) and the `More ⋯` overflow menus (`src/renderer/features/bots/MessageItem.tsx`) previously rendered inline `position: absolute` popovers inside the message row. Because `content-visibility: auto` implies `contain: layout style paint` (which clips overflow), `transcript.css` toggled `.message-user-row.is-menu-open, .message-bot.is-menu-open { content-visibility: visible; position: relative; z-index: 30; }`.
   - When the user clicked the reply body (a descendant of the `.message-bot` / `.message-user-row` container) while the popover was open, the document `pointerdown` outside-click handler synchronously closed the menu and removed `.is-menu-open`.
   - Removing `.is-menu-open` synchronously transitioned the ancestor of the active `pointerdown` target from `content-visibility: visible` back to `content-visibility: auto` mid-gesture—right before Blink's subsequent `mousedown` hit-test / text-selection pipeline on that same descendant node—triggering a fatal Blink `CHECK()` crash (`exitCode: 5`).
   - Standalone Electron `45.5.0` matrix reproduction confirmed 100% deterministic reproduction (`CRASHED(crashed:5)`) whenever `content-visibility: visible` is toggled off on the clicked message ancestor during `pointerdown`, and zero crashes when `content-visibility` is never toggled.
   - Clicking `More ⋯` on a user or assistant message and then clicking the message body shared the exact same `.is-menu-open` + `pointerdown` crash path.
3. **Permanent white-screen amplification**:
   - In `src/main/index.ts`, the `window.webContents.on('render-process-gone')` handler only logged the fatal event and sent telemetry; it never attempted to reload the window or prompt recovery, leaving the user stuck on a blank white window until manually restarting TideHand.

## Reference Architecture Assessment

- **Portalized anchored menus (`AnchoredMenuPortal`)**: Eleven other TideHand desktop surfaces—including `MemoryPanel.tsx`, whose `.live-row` items also use `content-visibility: auto`—already render menus via `src/renderer/ui/AnchoredMenuPortal.tsx` (`<Portal>` mounted on `document.body` or the nearest `<dialog>`). Portal mounting naturally escapes `contain: paint` and scroll container clipping without ever mutating `content-visibility` on the trigger's ancestor row.
- **Layered crash resilience**: SolidJS `<AppErrorBoundary>` (`src/renderer/app/AppErrorBoundary.tsx`) and `<SectionErrorBoundary>` already isolate renderer JavaScript exceptions, while Chromium native renderer crashes (`render-process-gone`) can only be recovered from the Electron main process. Adding a bounded, sliding-window auto-reload policy with loop protection in `src/main/desktop/` closes the white-screen gap without risking infinite crash loops.

## Requirements & Contracts

### 1. Upward Placement Support in `AnchoredMenuPortal`

- Extend `computeAnchoredMenuPosition()` (`src/renderer/ui/anchored-menu-position.ts`) and `AnchoredMenuPortal` (`src/renderer/ui/AnchoredMenuPortal.tsx`) with an optional `preferPlacement?: 'up' | 'down'` (default `'down'` to preserve exact behavior for all existing callers), comparing against `desiredHeight = Math.min(menuHeight, maxAllowed)` so scrollable menus with tall content still place accurately.
- When `preferPlacement === 'up'`, open upward when `spaceAbove >= desiredHeight || spaceAbove > spaceBelow`, otherwise flip downward cleanly while clamping to viewport margins.
- Close immediately inside `AnchoredMenuPortal` if `!anchorPoint && !anchorEl?.isConnected` so a detached trigger can never render at the default `(8px, 8px)` fallback coordinates.

### 2. Portalize Message Share & Overflow Menus and Remove `content-visibility` Toggling

- **`MessageSharePopoverButton` (`src/renderer/shared/execution/ConversationShareOverlay.tsx`)**:
  - Render the two-choice share menu (`Share text` / `Share as long image`) via `AnchoredMenuPortal` anchored to the Share `<button>` with `preferPlacement="up"`, `align={props.alignEnd ? 'end' : 'start'}`, `minWidth={210}`, and `class="msg-share-menu"`.
  - Remove the manual `document.addEventListener('pointerdown' | 'keydown')` listener inside `MessageSharePopoverButton` (delegating outside click, `Escape` focus restoration, scroll/resize dismissal, and viewport clamping to `AnchoredMenuPortal`).
- **`MessageItem` overflow menus (`src/renderer/features/bots/MessageItem.tsx`)**:
  - Migrate both the user message `More ⋯` menu (`align="end"`) and assistant message `More ⋯` menu (`align="start"`) to `AnchoredMenuPortal` with `preferPlacement="up"`, `minWidth={184}`, and `class="msg-more-menu"`.
  - Remove the manual `document.addEventListener('pointerdown' | 'keydown')` effect in `MessageItem`.
- **Stylesheets (`src/renderer/features/bots/styles/transcript.css`, `src/renderer/shared/execution/conversation-share.css`)**:
  - Delete `.message-user-row.is-menu-open, .message-bot.is-menu-open { content-visibility: visible; position: relative; z-index: 30; }` from `transcript.css` so `.is-menu-open` only keeps `.message-actions` visible (`opacity: 1; transform: translateY(0); pointer-events: auto;`) and NEVER mutates `content-visibility` on transcript rows.
  - Remove inline `position: absolute`, `top`, `bottom`, `left`, `right`, `z-index` overrides from `.action-popover.msg-share-menu`, `.action-popover.msg-share-menu.msg-share-menu-end`, `.action-popover.msg-more-menu`, and `.action-popover.msg-more-menu-end` so `.anchored-menu-portal`'s fixed viewport coordinates and stacking context (`z-index: 220`) govern cleanly.

### 3. Main-Process Renderer Crash Auto-Recovery (`render-process-gone`)

- Create `src/main/desktop/renderer-crash-recovery.ts` exporting a pure, testable sliding-window tracker `createRendererCrashRecoveryTracker()` and decision helper:
  - Constants: `MAX_AUTO_RELOADS = 2` within `CRASH_WINDOW_MS = 60_000`.
  - Ignore `reason === 'clean-exit'`, app shutdown (`quitting`), or destroyed windows -> action `'ignore'`.
  - For crash #1 and #2 within the sliding window -> action `'auto_reload'`.
  - For crash #3+ within the sliding window -> action `'prompt'` (loop guard triggered).
- Wire into `src/main/index.ts` via `attachRendererCrashRecovery()`:
  - Track the active renderer route on `did-navigate-in-page` (clearing `lastRoute` when returning to `#/`, stripping query strings before sanitizing, and accepting entity/library route characters `.` / `:`), and guard `window.loadURL` / `window.loadFile` with `.catch(...)` so mid-reload window closes never trigger unhandled rejections.
  - Clear any pending reload timer on `did-start-loading`, when entering `'prompt'`, and on window `closed`.
  - On `'prompt'`, show a localized (`en` / `zh-CN`) `dialog.showMessageBox` (attaching to `window` only when `window.isVisible()`) allowing the user to **Reload window** (resetting the tracker) or **Close** without entering an infinite reload loop.

## Failure Handling & Impact

- **Zero clipping regressions**: Portal menus escape both `content-visibility: auto` paint containment and `.transcript` overflow boundaries, and auto-flip near the top/bottom edges of the window.
- **No user-facing capability/permission change**: Share options (`Share text` / `Share as long image`), `More ⋯` actions, icons (`size="sm"`), and keyboard shortcuts remain identical; `pnpm check:system-skills` stays green.
- **Test selector updates**: Update `tests/stability-governance-batch2.test.ts` (Issue #23 uniform `size="sm"` overflow icon contract) and legacy Playwright smoke selectors (`tests/single-bot-batch-c-smoke.mjs`, `tests/single-bot-chat-p1-smoke.mjs`) to match the portalized `.msg-more-menu`.

## Acceptance Criteria

1. `transcript.css` never sets `content-visibility: visible` on `.message-bot.is-menu-open` or `.message-user-row.is-menu-open`.
2. Both `MessageSharePopoverButton` and `MessageItem`'s user/assistant `More ⋯` menus render inside `AnchoredMenuPortal` (`[data-anchored-menu-portal="true"]`) with `preferPlacement="up"` and without `position: absolute` overrides.
3. Unit tests verify `computeAnchoredMenuPosition({ ..., preferPlacement: 'up' })` opens upward when space suffices and flips downward when constrained at the top edge, while preserving default `'down'` placement.
4. Renderer Vitest UI tests verify clicking Share -> clicking the reply body cleanly dismisses the popover with zero errors, clicking `Share text` / `Share as long image` dispatches actions, `Escape` restores trigger focus, and `More ⋯` menus behave identically.
5. Real Electron `45.5.0` verification against the updated stylesheets confirms opening Share or `More ⋯` and clicking the reply body produces zero `render-process-gone` crashes and dismisses the popover cleanly.
6. Unit tests for `createRendererCrashRecoveryTracker()` verify `clean-exit` / `quitting` are ignored, up to 2 unexpected crashes within 60s return `'auto_reload'`, the 3rd within 60s returns `'prompt'`, and crashes after the window expires recover automatically again.
7. `pnpm check` and `pnpm build:desktop` pass with zero errors.
