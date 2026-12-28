# Desktop Schedule & Modal ModelPicker Style Fix

> **Scope**: Desktop shared `ModelPicker` (`src/renderer/features/settings/ModelPicker.tsx`, `src/renderer/features/settings/styles/model-picker.css`), Schedule and ModelPicker modal containers (`src/renderer/features/operations/DesktopSchedules.tsx`, `src/renderer/app/AppDialogs.tsx`, `src/renderer/app/EntityActionsContext.tsx`, `src/renderer/features/flows/page/FlowPageModals.tsx`, `src/renderer/features/flows/FlowStartModal.tsx`, `src/renderer/features/flows/flows.css`, `src/renderer/features/settings/ModelConnections.tsx`, `src/renderer/features/settings/BatchModelSwitchModal.tsx`), and regression tests.

## Root Cause

1. **Cold-start unstyled `ModelPicker` prior to PR #568 (`07961475`)**:
   - In Desktop `v0.1.38` (`04bf81d6`), `.model-picker*` and `.picker-*` rules lived exclusively inside the lazy-loaded Settings stylesheet (`routing-and-picker.css`). Opening the Schedule Editor (`ScheduleEditor`) before visiting Settings rendered `ModelPicker` completely unstyled (inline label + trigger text, mashed provider source buttons, and default bulleted `<ul>` list items).
   - PR #568 co-located `src/renderer/features/settings/styles/model-picker.css` with `ModelPicker.tsx`, resolving the missing-stylesheet cold-start bug on `main`.
2. **Remaining modal width, container-responsiveness, cold-start hover-action, and form-alignment defects on `main`**:
   - **Inconsistent `520px` vs `680px` modal widths**: `EntityAutomationSection` (BOT/Flow inspector schedule modals), `ComposerModelControl`, and `ModelSelectionRow` wrap `ModelPicker` in `<Modal class="modal-wide">` (`680px`), whereas `DesktopSchedules` (new, edit, duplicate schedule modals), `AppDialogs` (`newSchedule` / `newFlow`), `FlowStartModal`, `ModelConnections` (default model picker), and `BatchModelSwitchModal` rendered default `520px` modals. Inside a `520px` dialog (`446px` panel inner width), `.model-picker-body` forced `grid-template-columns: minmax(176px, 212px) minmax(0, 1fr); gap: 16px`, leaving only `~218px` for model labels, subtitles, quota badges, checkmarks, and favorite buttons.
   - **Viewport `@media` instead of container query**: `model-picker.css` only collapsed `.model-picker-body` at `@media (max-width: 520px)` (window viewport width), which never triggers inside narrow desktop modals or side panels on wide monitors.
   - **Cold-start `.row-secondary` leak**: `ModelPicker.tsx` marks unstarred `.picker-star-btn` buttons with `.row-secondary`, whose hover-reveal opacity rule only lived in lazy `shell-and-providers.css`. Before visiting Settings, every model row displayed a permanently visible star icon at rest.
   - **Form-field misalignment & below-the-fold expansion**: `.model-picker-control > span` lacked `font-weight: 500` (unlike `.field > span` and `.schedule-external-delivery-label`), `.model-picker-trigger` lacked `SelectMenu` field alignment (`10px` radius, `38px` min-height, label ellipsis, expanded border highlight, and `180deg` chevron rotation), `.flow-start-override` used `justify-items: start` which prevented `.model-picker` from stretching full width, `BatchModelSwitchModal` duplicated the target label alongside `ModelPicker` inside a horizontal flex `.setting-row`, and expanding `ModelPicker` at the bottom of the scrollable `ScheduleEditor` opened the panel below the visible modal fold without scrolling it into view.

## Design & Contract

1. **Self-contained `model-picker.css`**:
   - Ensure `.model-picker` stretches full width (`width: 100%; min-width: 0;`).
   - Align `.model-picker-control > span` (`font-weight: 500; color: var(--text);`) and `.model-picker-trigger` (`width: 100%; min-width: 0; min-height: 38px; padding: 7px 10px 7px 12px; border-radius: 10px; font-size: 13.5px; color: var(--text); cursor: pointer;` with single-line ellipsis on the selected value span, hover/expanded border highlight, and `180deg` chevron rotation on `[aria-expanded="true"]`) with `SelectMenu.is-field` and `.field`.
   - Enable `container-type: inline-size` on `.model-picker-panel` and stack `.model-picker-body` cleanly into a single column via `@container (max-width: 480px)` (retaining `@media (max-width: 520px)` fallback) with a bounded `.model-picker-sources` height (`max-height: 132px`) when stacked.
   - Co-locate `@media (hover: hover)` hover-reveal rules for `.picker-option-row .picker-star-btn.row-secondary` directly inside `model-picker.css` so cold-start modals hide unstarred favorite buttons at rest.
2. **Scroll-into-view on inline expansion (`ModelPicker.tsx`)**:
   - When an inline `ModelPicker` (`!props.autoOpen`) transitions from closed to open, schedule `requestAnimationFrame` to call `panelRef.scrollIntoView({ block: 'nearest', behavior: isReducedMotion() ? 'auto' : 'smooth' })` so the expanded picker panel at the bottom of `ScheduleEditor` is immediately visible.
3. **Consistent `modal-wide` (`680px`) hosting across Schedule & ModelPicker modals**:
   - Apply `class="modal-wide"` to `DesktopSchedules.tsx` (duplicate, new, edit modals), `AppDialogs.tsx` (`newSchedule` / `newFlow`), `EntityActionsContext.tsx` and `FlowPageModals.tsx` (edit Flow basics modals), `FlowStartModal.tsx` (when override picker is shown), `ModelConnections.tsx` (default model modal), and `BatchModelSwitchModal.tsx`.
   - Fix `.flow-start-override` in `flows.css` (`justify-items: stretch` with `.flow-start-override > .text-link { justify-self: start; }`) and remove the redundant horizontal `.setting-row` / `.setting-label` wrapper around `ModelPicker` in `BatchModelSwitchModal.tsx`.

## Acceptance Criteria

- Cold-starting Desktop (without ever visiting Settings) and opening Schedule create/edit/duplicate from both the Schedules page and a BOT/Flow inspector renders `ModelPicker` with full two-column styling inside a `680px` (`modal-wide`) dialog, matching field typography, rotating chevron, hidden-at-rest unstarred favorite icons, and automatic scroll-into-view when expanded.
- Rendering `ModelPicker` inside any container `<= 480px` wide stacks the source rail cleanly above the model list via `@container (max-width: 480px)` with zero horizontal overflow or squished columns.
- Flow Start override (`FlowStartModal`) and Batch Model Switch (`BatchModelSwitchModal`) render `ModelPicker` at full modal width without duplicate labels.
- Automated CSS/renderer tests, repository guardrails, and Desktop production build pass cleanly.
