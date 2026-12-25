# Desktop Group Chat Composer Vertical Alignment Fix

> **Scope**: Desktop shared rich composer (`src/renderer/shared/composer/rich-composer.css`), Group Chat capsule composer (`src/renderer/features/groups/groups.css`), design guidelines (`AGENTS.md`), and renderer regression tests.

## Root Cause

The Desktop Group Chat composer (`src/renderer/features/groups/GroupComposer.tsx`, shared by standalone Group Chat and embedded Project Group Chat panes) places three items inside a single horizontal flex row (`.composer-group-input-row`, `align-items: flex-end`):

1. Left `@` and `/` shortcut triggers (`.composer-group-triggers`, two `30×30px` buttons with `margin-bottom: 1px`, vertical centerline at `16px` from row bottom).
2. Center rich editor (`.composer-editor-stack > .rich-composer-editor`).
3. Right circular send button (`.send-button`, `32×32px`, vertical centerline at `16px` from row bottom).

After `GroupComposer` migrated from `<textarea>` + `.composer-editor-backdrop` to `RichComposerInput` (`<div class="rich-composer-editor" contenteditable>`), the group capsule CSS override in `src/renderer/features/groups/groups.css` still targeted `.composer-editor-backdrop` and `textarea`. As a result, `.rich-composer-editor` fell back to its stacked 1:1 composer defaults (`min-height: 24px`, `padding: 2px 2px 0`, and hardcoded placeholder `::before` `top: 2px`). Inside the bottom-aligned `32px` row, the `24px`-tall editor sat pinned to the bottom edge, shifting both the placeholder and single-line text downward by `~4.8px` relative to the flanking `@`/`/` triggers, send button, and capsule midline.

An audit of all other Desktop composers (`BotComposer` stacked two-row dock, `SideQuestionView`, `OverlayMiniDock`, `WorkspaceLaunchpad`, and `BotWorkspace`) confirmed that only the single-row Group Chat capsule was affected.

## Design & Contract

1. **Shared Padding Tokens & Baseline-Independent Inline Chips (`src/renderer/shared/composer/rich-composer.css`)**:
   - Define `--rich-composer-pad-top: 2px`, `--rich-composer-pad-bottom: 0px`, and `--rich-composer-pad-x: 2px` on `.rich-composer-editor`.
   - Drive both `padding` and `.rich-composer-editor.is-empty::before` (`top`, `left`, `right`) from these custom properties so placeholder text, empty caret, and typed content never diverge when a host layout overrides padding. Default values remain unchanged for the two-row 1:1 BOT dock.
   - Update `.composer-inline-chip` from baseline-relative `vertical-align: -0.1em` (`padding: 1px 6px 1px 5px; line-height: 1.38`) to baseline-independent `vertical-align: text-bottom` (`padding: 0 6px 0 5px; line-height: 1.35`). Because `.composer-inline-chip` is an `inline-flex` element, baseline alignment previously varied depending on whether `.composer-inline-chip-icon` held a `<Portal>`-mounted `EntityAvatar` (BOT/Flow initial/emoji/SVG) versus a static SVG icon (file/dir/all), inflating single-line height from `32px` to `34.4–35.1px` and shifting adjacent text upward by `~2.5–3.3px`. Using `vertical-align: text-bottom` with `20px` default chip height keeps single-line height strictly at `32px` and aligns chips, adjacent text, and flanking controls within `<= 0.2px` across all mention kinds and font presets.
2. **Dynamic Font-Scale Centering (`src/renderer/features/groups/groups.css`)**:
   - Replace the stale `.composer-editor-backdrop` / `textarea` selector with `.composer-group-pill .rich-composer-editor`:
     - `--rich-composer-pad-top: max(3px, calc((32px - var(--text-chat) * 1.54) / 2))`
     - `--rich-composer-pad-bottom: var(--rich-composer-pad-top)`
     - `--rich-composer-pad-x: 4px`
     - `min-height: 32px`
   - Across all four font-size presets (`small` 13.5px, `default` 14.5px, `large` 15.5px, `xlarge` 16.5px), single-line height equals `32px` and text/placeholder centerlines sit at `16px`, matching both flanking control groups while allowing smooth upward multiline growth (`max-height: 180px`) anchored to the bottom row.

## Acceptance Criteria

- Empty placeholder, single-line CJK/Latin text, inline `@` mention chips, and multi-line wrapped input stay vertically aligned with the `@`/`/` triggers and `32px` send button across all four font-size presets (`small`, `default`, `large`, `xlarge`).
- 1:1 BOT `.live-composer` retains its exact existing two-row spacing and placeholder positioning.
- Automated regression tests, lint, typecheck, repository guardrails, and Desktop build pass cleanly.
