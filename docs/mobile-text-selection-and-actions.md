# Mobile Partial Text Selection, Copy, and Extended Actions

## Overview

React Native 0.79 Fabric `<Text selectable>` on iOS renders through `RCTParagraphComponentView` (a CoreText `drawRect:` view rather than `UITextView`), which only displays a whole-block "Copy" tooltip with no range handles or custom actions. On Android, `ReactTextView` supports single-block handles, but exposes no custom `ActionMode.Callback` / `onSelectionChange` API, splits Markdown across isolated `<Text>` nodes, and embeds inline `<View>` chips (favicons, file chips, `@mention` pills) that copy `\uFFFC` placeholder characters.

TideHand Mobile solves this end-to-end with a **two-layer native selection architecture** backed by a dedicated Expo Native Module (`apps/mobile/modules/tidehand-selectable-text`), delivering both:

1. **In-place direct selection in the chat stream** (long-press and drag handles directly on settled messages across iOS and Android, with native OS menu items `Quote` / `Ask about this` / `Share` alongside system Copy / Look Up / Translate); and
2. **A full-message / full-document native "Select text" reading sheet** (`MobileTextSelectionSheet`), accessible from the top of the 1:1 BOT `More ⋯` sheet, Group Chat action bar, and preview/diff/activity headers, enabling seamless cross-paragraph, cross-list, and cross-code-block selection with a bottom Editorial `SelectionActionDock`.

## Scope & Surfaces

| Surface                                                                    | In-Place Direct Selection                                                                                                                        | "Select text" Sheet Entry                                                                                                      | Extended Actions                                                                                                                |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **1:1 BOT Chat (Assistant & User)**                                        | Settled non-folded prose/heading/list blocks (`iOS` `UITextView` inline run + `Android` `ActionMode.Callback2` on prose, code, and user bubbles) | First item in `More ⋯` (`BotMessageActionSheet`), keeping primary `MessageActionBar` calm (`≤ 4` core icons)                   | Copy selection, Quote reply (`isExcerpt`), Side question (with `Explain` / `Summarize` / `Translate` quick chips), System Share |
| **Multi-BOT Group Chat**                                                   | Settled non-folded prose/heading/list blocks (`iOS` `UITextView` + `Android` `ActionMode.Callback2`)                                             | `Select text` action button in `GroupChatMessageRow` action bar                                                                | Copy selection, Quote reply (`isExcerpt`), System Share                                                                         |
| **Project File Preview (`MobileProjectFileViewer`)**                       | Native selectable prose/code                                                                                                                     | First item in the unified `···` More sheet (`projectViewer.more.selectText`, handed off via `createModalTransitionController`) | Copy selection, Ask BOT (`onAskAiSelection` when available), System Share                                                       |
| **Artifact / Media Preview (`SimpleMediaPreviewModal`)**                   | Native selectable Markdown/source                                                                                                                | Header `Select text` button                                                                                                    | Copy selection, System Share                                                                                                    |
| **Unified Diff & Run Activity (`TurnChangesAndDiff`, `RunActivityPanel`)** | Basic `selectable` enabled on diff lines and reasoning/step traces                                                                               | Header `Select text` button on `UnifiedDiffModal`                                                                              | Copy selection, System Share                                                                                                    |

## Architecture

### 1. Native Module: `apps/mobile/modules/tidehand-selectable-text`

Built exclusively on the Expo Modules API (Swift on iOS, Kotlin on Android) with **zero React Native C++ Fabric ShadowNode private header coupling**, keeping upgrades across React Native / Expo versions safe:

- **`TideHandSelectableDocumentView` (iOS `UITextView` / Android `NestedScrollView` + `TideHandSelectableTextView`)**:
  - Read-only (`isEditable = false` on iOS; `setTextIsSelectable(true)` without IME focus on Android), full native drag handles, loupe, and vertical scrolling with automatic edge scroll while dragging handles.
  - Accepts structured `SelectableSegment[]` projected from Markdown / code / plain text (including `heading1`–`heading6`, `list_marker`, `muted_body`, `indent`, `hangingIndent`, and `paragraphSpacingBefore`) and builds styled `NSAttributedString` (iOS) and `SpannableStringBuilder` (Android) preserving headings, bold/italic/strike, inline code, code blocks, quotes, hanging-indented lists (`NSTextTab` on iOS / `LeadingMarginSpan.Standard(first, rest)` + relative `TabStopSpan.Standard(hangingIndentPx)` on Android), mentions, and links — with zero `\uFFFC` placeholders.
  - **iOS Typography Parity (`SelectableAttributedStringBuilder.swift`)**:
    - Uses `UIFont.systemFont(ofSize:weight:)` (matching React Native `<Text>`'s `SF Pro` + `PingFang SC` cascade across headings, tables, streaming text, and settled prose) scaled by a view-`traitCollection`-scoped bounded Dynamic Type multiplier (`UIFontMetrics(forTextStyle: .body).scaledValue(for: 17.0, compatibleWith: traitCollection)`, clamped `0.85×–1.35×`, refreshed on `traitCollectionDidChange`).
    - Computes a single authoritative `NSMutableParagraphStyle` per `\n`-delimited paragraph (taking the maximum segment `lineHeight`, `indent`, `hangingIndent` + left `NSTextTab`, and `paragraphSpacingBefore` applied only to a segment's starting paragraph) and splits extra leading cleanly between `minimumLineHeight` and `lineSpacing` without `.baselineOffset` (avoiding the iOS 16+ TextKit 2 defect where `.baselineOffset` shrinks line fragments and offsets selection highlight rects), so every line steps by exact `effectiveLineHeight` (`25pt` at default) while inline `list_marker` or `muted` runs at index 0 can never shrink a paragraph's line height.
    - Matches `RichMessageContent.tsx` H1–H6 sizes, weights, and colors 1:1 (`H1: base+6`, `H2: base+4`, `H3: base+1`, `H4: base`, `H5: base-1` secondary, `H6: base-2` secondary, where `base` is body prose `fontSize`), uses single `\n` + `paragraphSpacingBefore` (`10pt` normal blocks, `16pt` headings, `6pt` list items `idx > 0`) instead of empty `\n\n` lines (with matching `marginTop: 6` on `<InlineNativeSelectableRun>` when a non-first run starts with a heading after a table/code/link block), keeps checked task prose at body font size/line-height (`muted_body`), and aligns list markers (`18pt` unordered, `24pt` ordered, `34pt` 3-digit ordered, `42pt` 4+-digit ordered, `26pt` task — dynamically floored to `ceil(markerWidth + 6pt)` across all 4 font-size presets & Dynamic Type) via tab stops whose alignment `\t` is normalized back to a single space only on copy/selection extraction without altering tabs in `code`/`plain` inputs.
  - Injects custom native edit menu actions via `UITextViewDelegate.textView(_:editMenuForTextIn:suggestedActions:)` on iOS 16+ (gracefully falling back to system `UIMenuController` + bottom dock on iOS 15.1) and `ActionMode.Callback2` on Android.
  - Emits throttled `onSelectionChange({ start, end, selectedText, hasSelection })` (sliced natively in UTF-16 so CJK/Emoji surrogate pairs never misalign) and `onMenuAction({ actionId, selectedText, start, end })`.
  - Supports imperative `command: { seq, kind: 'clear' | 'select_all' }`.
- **`TideHandInlineSelectableTextView` (iOS in-place stream block)**:
  - Non-scrolling (`isScrollEnabled = false`) read-only `UITextView` sized cleanly to its attributed content height (reported via `onContentHeightChange` and intrinsic measurement) for settled, non-folded, non-oversized (`<= 4,000` chars) Markdown prose/heading/list runs without embedded interactive `<View>` chips. (User bubbles and syntax-highlighted horizontal code blocks keep standard `<Text>` / `HighlightedCodeText` intrinsic Yoga sizing & syntax colors, with full-document `Select text` one tap away.)
  - Implements `UITextViewDelegate.editMenuForTextInRange` (iOS 16+) for direct in-place `Quote` / `Ask about this` / `Share` menu items, link tap handling via `NSAttributedString.Key.link` (`shouldInteractWith URL`), `WeakDisplayLinkProxy`-backed ancestor `UIScrollView` edge auto-scroll, and `shouldReceive touch` + async-deferred outside-tap dismissal so Edit Menu taps never race selection clearing.
  - Compares content signatures and plain-text identity before restoring selection so re-renders never clear active selections while recycled rows never inherit stale selection ranges.
- **`attachSelectionMenu(viewTag, registration, actions)` / `detachSelectionMenu(registration)` (Android in-place stream block)**:
  - Attaches a chained `ActionMode.Callback2` directly onto existing React Native `ReactTextView` instances (by native view tag), injecting custom actions (`Quote`, `Ask about this`, `Share`) in front of system Copy/Share/Select All without replacing `<Text>` or breaking inline chips.
  - Automatically sanitizes extracted selection substrings (`\uFFFC` and `\u2060` stripped) and restores the previous callback on detach/destroy.

### 2. Domain Layer (`apps/mobile/src/features/selection/`)

- **`sanitizeSelectedText.ts`**: Strips `\uFFFC` (Object Replacement Character), `\u2060` (Word Joiner), normalizes CRLF, and trims pure-whitespace selections.
- **`selectableDocumentProjection.ts`**:
  - Converts Markdown (`parseRichBlocksCached` + `parseInlineSpansCached`), syntax-highlighted source code, unified diffs, A2UI card action user bubbles (`resolveUserMessagePlainDisplayText`), and `@[Label](kind:id)` mentions (`renderMentionDisplayText`) into flat `SelectableSegment[]`.
  - Automatically falls back to lightweight formatting above `24,000` characters so large documents open under 50ms.
  - Provides `canUseInlineNativeTextBlock(block)` and `groupInlineSelectableMarkdownBlocks(blocks)` so consecutive eligible `heading` / `paragraph` / plain `list` blocks merge into a single continuous in-place selectable run on iOS (enabling cross-paragraph selection directly in the chat stream!) while blocks containing interactive favicons, file chips, KaTeX trees, task checkboxes, or rich cards safely render through standard `RichMessageContent`.
- **`selectionActionPlan.ts`**: Computes available extended actions (`copy`, `quote`, `side_question`, `ask_ai`, `share`) based on surface (`bot_chat`, `group_chat`, `project_file`, `artifact_preview`, `diff`) and live permissions (`canChat`, `writable`, `allowManageV1`, `hasBotAndSession`).

### 3. UI & Interaction Flows (`apps/mobile/src/components/selection/`)

- **`MobileTextSelectionSheet`**: Built on `AdaptiveSheetModal` (`maxWidth: 720` on iPad, `showIosGrabber` on iOS), showing a minimal header (`✕`, `Select text`, `Select all` / `Clear`), the borderless `NativeSelectableDocumentView`, and a top-hairline `SelectionActionDock` at the bottom.
- **`SelectionActionDock`**:
  - Idle state: quiet hint ("Press and drag to select text") + fallback `Copy all` button.
  - Active selection state: `tabular-nums` selected character count + `Clear` + horizontal action row with theme-aware neutral inverse primary CTA (`Copy`, `--cta-neutral` / `theme.colors.ctaNeutral`) and calm secondary actions (`Quote`, `Ask`, `Share`).
  - Zero animation duration under Reduce Motion; `accessibilityLiveRegion="polite"` for screen readers; `maxFontSizeMultiplier={1.35}`.
- **Quote Excerpt (`BotChatComposerQuote.isExcerpt`)**:
  - Quoting a selected excerpt populates `BotChatComposerQuote` with `isExcerpt: true` (and Group Chat `replyTo` with an optional `quotedExcerpt` override), displaying a clear "Quoting excerpt:" collar and allowing up to 280 characters in the outgoing `> ...` quote prefix instead of truncating aggressively at a single line.
- **Side Question with Selected Excerpt (`BotSideQuestionSheet`)**:
  - When triggered via `Ask` from a text selection, opens `BotSideQuestionSheet` via `queueModalAfterDismiss` with an L1 quiet-rail excerpt preview at the top and three one-tap quick chips (`Explain`, `Summarize`, `Translate`) alongside free-form input.
  - Composes the question payload with the quoted excerpt and calls the existing `conversations.askSideQuestion` RPC — zero backend or relay protocol changes required.

## Failure & Edge-Case Handling

- **Fallback when native binary lacks module (Expo Go / older dev build / Node tests)**: `NativeSelectableDocumentView` degrades cleanly to a scrollable read-only view with copy-all and `<Text selectable>` fallback; `InlineSelectableTextView` degrades to standard RN `<Text selectable>`.
- **iOS 15.1**: `@available(iOS 16.0, *)` guards `editMenuForTextInRange`; system `UIMenuController` Copy still works and `SelectionActionDock` provides 100% of extended actions.
- **Android OEM ROMs**: ActionMode injects at most 2 concise primary custom actions (`Quote`, `Ask`) to avoid overflow folding on MIUI/ColorOS/HarmonyOS, while `SelectionActionDock` always surfaces the full set.
- **Modal Transitions**: Switching from `BotMessageActionSheet` -> `MobileTextSelectionSheet` -> `BotSideQuestionSheet` always uses `queueModalAfterDismiss` + `useRetainedModalValue` to prevent iOS same-frame dual-Modal lockups.
- **Privacy**: Selection projection excludes personal location coordinates, session identifiers, and raw `[A2UI Action]` JSON payloads.

## Acceptance Criteria

1. On iOS and Android, users can long-press and drag handles directly on settled chat prose and code blocks to select partial text and invoke Copy, Quote, Ask (1:1 BOT), or Share from the native menu.
2. On iOS and Android, tapping `More ⋯ -> Select text` (1:1 BOT), `Select text` (Group Chat), or the header `Select text` button (Artifact / Project File / Diff) opens `MobileTextSelectionSheet` where users can drag-select seamlessly across headings, paragraphs, lists, quotes, tables, and expanded code blocks.
3. Copying any selection produces clean human-readable text with zero `\uFFFC`, `\u2060`, raw `@[Label](kind:id)` markup, or raw `[A2UI Action]` JSON.
4. Quoting a selection fills the composer quote collar with the exact excerpt and focuses the input; asking about a selection opens `BotSideQuestionSheet` with the excerpt preview and working `Explain` / `Summarize` / `Translate` quick actions.
5. Android selection never pops up the soft keyboard or allows accidental text editing.
6. All unit tests, TypeScript checks, `pnpm check:system-skills`, and local iOS & Android native builds succeed cleanly.
