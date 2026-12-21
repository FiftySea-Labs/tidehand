# 2026-12-21-b — Mobile Partial Text Selection, Copy, and Extended Actions

- Documented the two-layer native mobile text selection architecture in `docs/mobile-text-selection-and-actions.md` and updated `AGENTS.md`.
- Added local Expo Native Module `apps/mobile/modules/tidehand-selectable-text` (iOS Swift `UITextView` + `editMenuForTextInRange` and Android Kotlin `AppCompatTextView` + `ActionMode.Callback2`), providing:
  - `TideHandSelectableDocumentView` for full-message / full-document cross-paragraph selection with styled `NSAttributedString` / `SpannableStringBuilder` and throttled UTF-16 `onSelectionChange`.
  - `TideHandInlineSelectableTextView` (iOS) and `attachSelectionMenu` / `detachSelectionMenu` (Android) for direct in-place drag-handle selection and custom native menu actions (`Quote`, `Ask about this`, `Share`) on settled chat messages.
- Added domain projection, sanitization (`\uFFFC` / `\u2060` stripping, readable `@mention` & A2UI card action rendering), and action planning under `apps/mobile/src/features/selection/` plus `MobileTextSelectionSheet` and `SelectionActionDock` under `apps/mobile/src/components/selection/`.
- Integrated partial text selection, excerpt quoting (`BotChatComposerQuote.isExcerpt`), side-question excerpt context with `Explain` / `Summarize` / `Translate` quick chips, and system share across 1:1 BOT chat, Group Chat, Project File Viewer, Artifact Preview, Unified Diff, and Run Activity panels.
- Updated `src/main/capabilities/product-catalog.ts` (`mobile-pairing` help entry) to document Mobile partial text selection and extended actions.
