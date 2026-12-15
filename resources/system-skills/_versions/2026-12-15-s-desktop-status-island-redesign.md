# 2026-12-15 · Desktop Top Status Island Warm Glass Redesign & Smart Quiet Mode

## Summary

Redesigned the desktop Top Status Island (`#overlay/island`) to match the Warm Glass visual language and cross-platform sanitized activity summary model while eliminating wide empty pills, stale step updates, raw JSON leaks, and accidental hover popups.

## Changes

- **Shared Activity Copy Sanitization**: Reused `@tidehand/i18n` (`formatLiveActivityStepAction`, `summarizeShellCommandIntent`, `sanitizeLiveActivityCopy`, `extractLatestThinkingSnippet`) in `src/main/core/overlay-status-format.ts` and `src/main/core/overlay-status.ts`, eliminating raw tool-argument JSON, unredacted paths, secrets, and hardcoded English strings.
- **Real-Time `runs:step` Sync & Phase Transitions**: Added `OVERLAY_RELEVANT_SCOPES` (including `runs:step`) with 200ms leading+trailing throttling in desktop workbench bridges and one-shot phase-entry flushes on first reasoning/response deltas so the Status Island tracks live tool steps, thinking, and responding phases smoothly.
- **Warm Glass Adaptive Pill & Click-to-Expand Panel**: Replaced the fixed 328px bar with a `fit-content` (`156–268px × 34px`) frosted Warm Glass pill showing `@tidehand/avatar-kit` entity avatars, `6px` semantic cutout dots, human-readable action copy, `tabular-nums` elapsed duration or determinate Flow progress (`2/5` + bottom 2px rail), and a 3.5s terminal completion receipt. Clicking opens a zero-nested-box `352px` detail panel with hover-reveal run stop/open actions and strict main-window routing for high-risk approvals.
- **Smart Quiet Mode & Precise Click-Through**: Added `statusIslandQuietOnFocusedRoute` (default `true` in Settings -> General) to stay silent when the focused primary window is already viewing the sole active run, plus `overlay.reportHitRect` so transparent margins around narrow pills stay 100% click-through and 240ms collapse-settle resizing avoids animation clipping.
