# Mobile Chat Composer Multiline Layout, Android Fabric Paste-View Isolation & iOS Long-Text Stability

## Background

Real-world Android testing on TideHand Mobile (1080×2400, 3× DPR, React Native `0.79.2` Fabric / Expo SDK 53) and follow-up iOS testing revealed severe multiline and long-text editing defects in the mobile chat composer:

1. **Android 1:1 BOT composer premature wrapping, frozen single-line capsule height, and top/bottom text clipping**:
   - `BotChatFloatingComposerBody.tsx` wraps `<TextInput>` in `<ComposerPasteView>` (`TideHandComposerPasteView`), which extends `expo.modules.kotlin.views.ExpoView` — an `android.widget.LinearLayout` subclass.
   - `TideHandComposerPasteModule.kt` called `super.onLayout(...)` without overriding `onMeasure`/`onLayout` to no-op. Under React Native Fabric, `SurfaceMountingManager.updateLayout()` explicitly requires ViewGroup wrappers to avoid recursively measuring/laying out React children because `ReactTextInputManager.createViewInstance()` leaves `ReactEditText` with `(WRAP_CONTENT, WRAP_CONTENT)` Android `LayoutParams`.
   - Consequently, `LinearLayout.onMeasure()` measured `ReactEditText` to the initial placeholder width (~118dp on a 360dp phone instead of Yoga's ~182dp), and `LinearLayout.onLayout()` overwrote `ReactEditText`'s native frame to `118dp × 34dp`. Typing ~10 CJK characters caused Android `EditText` to wrap into 2 lines (`42dp`) while Yoga believed the text still fit on 1 line (`150dp < 182dp`), locking the outer capsule at `50dp` and clipping both the top half of line 1 and the bottom half of line 2 inside a `21dp` inner viewport.
2. **Android `textAlignVertical: 'center'` conflict and system `fontScale` clipping**:
   - `resolveComposerInputMetrics` unconditionally applied `textAlignVertical: 'center'` on Android even for multiline scrollable drafts, fighting `EditText` vertical scroll/caret tracking once content overflowed `maxHeight`.
   - Metrics ignored OS `fontScale`, causing glyphs to clip vertically and reducing effective visible line count when users enabled larger system font sizes.
3. **iOS & Android shared long-text interaction anomalies**:
   - Fixed `maxHeight: 110` barely showed 4 lines (fewer on `large`/`xlarge` font presets) while keeping `+`, `mic`, and `send` permanently squeezed onto the same horizontal row (`178pt` of horizontal chrome, leaving only `182dp` on 360dp phones / `212pt` on 390pt iPhones).
   - Keeping `scrollEnabled={true}` active during 1→N line growth caused RN 0.79 Fabric (`RCTTextInputComponentView.updateLayoutMetrics:`) to jitter `contentOffset` and bounce lines while typing.
   - Fixed `cornerRadius={28}` with `overflow: 'hidden'` and iOS 26 `LiquidGlassSurface` `interactive={true}` on tall multiline cards clipped corners and interfered with `UITextView` drag scrolling and caret/selection gestures.
   - `useMobileComposerKit.onSelectionChange` unconditionally allocated a new `{ start, end }` object even when selection had not changed, triggering redundant full-screen re-renders on every touch/edit.
   - `BotChatScreen` and `GroupChatScreen` computed `bottomComposerClearance` from hardcoded single-line constants (`86`/`94`) instead of the measured `composerDockHeight`, causing expanded multiline composers to cover the latest chat messages.

## Design & Contracts

### 1. Android Native Paste Wrapper Layout Isolation (`apps/mobile/modules/tidehand-composer-paste/`)

Update `TideHandComposerPasteView` in `TideHandComposerPasteModule.kt`:

- Override `onMeasure(widthMeasureSpec, heightMeasureSpec)` to call `setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), MeasureSpec.getSize(heightMeasureSpec))` without invoking `LinearLayout.onMeasure()`.
- Override `onLayout(changed, left, top, right, bottom)` without calling `super.onLayout(...)` so Android `LinearLayout` never re-measures or clobbers Fabric-laid-out child `<ReactEditText>` dimensions. Keep lazy `attachToDescendantEditText()` binding in `onViewAdded`, `onAttachedToWindow`, and `onLayout` (attach-only, no child layout).
- Override `onViewRemoved(child)` to detach the `OnReceiveContentListener` cleanly if the descendant `EditText` is removed or replaced.

### 2. Font-Scale-Safe Vertical Metrics (`apps/mobile/src/features/composer/composerInputMetrics.ts`)

Preserve all existing public exports and extend `resolveComposerInputMetrics(baseFontSize, platform, options?)`:

- Export `COMPOSER_MAX_VISIBLE_LINES = 6`, `COMPOSER_MAX_FONT_SCALE = 1.35`, and `COMPOSER_TOOLBAR_ROW_GAP = 6`.
- Accept optional `{ fontScale?: number; stacked?: boolean; maxViewportHeight?: number }`:
  - Clamp effective OS scale via `effectiveFontScale = clamp(fontScale ?? 1, 1, COMPOSER_MAX_FONT_SCALE)` and pass `maxFontSizeMultiplier={COMPOSER_MAX_FONT_SCALE}` to `<TextInput>` and its hidden measurement `<Text>`.
  - Compute `scaledLineHeight = Math.ceil(lineHeight * effectiveFontScale)`.
  - Compute `minHeight = Math.max(COMPOSER_CONTROL_HEIGHT, scaledLineHeight + paddingTop + paddingBottom)` so single-line text never clips under OS font scaling while preserving exact `34pt` alignment at `1.0×` scale.
  - Compute `maxHeight` dynamically for up to `COMPOSER_MAX_VISIBLE_LINES` (`6` lines), bounded safely on compact/landscape viewports (`maxViewportHeight` capped at `28%` of viewport height, and expose `resolveEffectiveMaxVisibleLines` so scroll gating matches the actual viewport-clamped line budget rather than hardcoding 6 lines in landscape/split-screen).
  - On **Android**: set `includeFontPadding: false` and **`textAlignVertical: 'top'`** (single-line optical centering is satisfied by `paddingTop`/`paddingBottom` with `paddingTop + lineHeight + paddingBottom === 34` at `1.0×`, while multiline scrolling and caret tracking remain glitch-free).
  - On **iOS**: preserve the `2–3pt` optical bottom lift in single-line mode (`paddingBottom - paddingTop` in `[2, 3]`) and switch to balanced vertical padding (`6pt`/`6pt`) in stacked multiline mode.

### 3. Hysteresis-Protected Single-Line ↔ Stacked 2-Row Morph (`apps/mobile/src/features/composer/composerMultilineLayout.ts`)

Introduce a pure, unit-testable layout state module shared by 1:1 BOT Chat and Multi-BOT Group Chat:

- **Single-mount DOM topology (zero focus/IME loss)**:
  - Both `BotChatFloatingComposerBody.tsx` and `GroupChatFloatingComposer.tsx` keep `<TextInput>` (and `<ComposerPasteView>` in 1:1 BOT) in a single permanent React parent subtree across single-line and stacked states so switching modes never unmounts `<TextInput>`, never drops keyboard focus, and never breaks CJK IME composition.
  - Flanking controls (`+` on the left, `mic` + `send/stop` on the right) sit in a single `pointerEvents="box-none"` bottom-anchored overlay row (`height: 34`, `bottom: 8`, `left: 10`, `right: 10`).
  - In **single-line mode** (`stacked === false`): the input wrapper applies horizontal margins (`marginLeft` clearing `+` when shown, `marginRight` clearing `mic` + `send`), `marginBottom: 0`, capsule `cornerRadius = 28`, and `interactive = !composerFocused`.
  - In **stacked 2-row mode** (`stacked === true`): the input wrapper expands to full card width (`marginLeft: 4, marginRight: 4`) and adds `marginBottom: COMPOSER_CONTROL_HEIGHT + COMPOSER_TOOLBAR_ROW_GAP` (`40pt`) above the bottom control bar, softening `cornerRadius` to `22` and setting `LiquidGlassSurface` `interactive={false}` so long-text scrolling, caret dragging, and text selection never contend with Liquid Glass press deformation or tight corner clipping.
- **Oscillation-free two-frame measurement & scroll gating**:
  - Render a permanently mounted off-screen/invisible measurement `<Text>` constrained to the full stacked input width (with identical `fontSize`, `lineHeight`, `maxFontSizeMultiplier`, Android `includeFontPadding: false` and `textBreakStrategy="simple"`, appending `\u200B` so trailing newlines count as lines, and guarding `onMeasureTextLayout` against empty-draft/late callbacks).
  - Enter `stacked = true` when: `draft` contains `\n`, OR `measuredLines > 1`, OR `maxLineWidth > singleRowTextWidth - 10` (`COMPOSER_STACKED_ENTER_MARGIN = 10`).
  - Exit `stacked = false` immediately when `draft.length === 0`, or when `!hasNewline && measuredLines <= 1 && maxLineWidth <= singleRowTextWidth - 26` (`COMPOSER_STACKED_EXIT_MARGIN = 26`, creating a 16pt hysteresis band that prevents boundary oscillation).
  - **Asynchronous keystroke-frame hold (zero bounce)**: When `measuredText` is present from the previous frame (`measuredText.text !== draft`) during normal incremental typing (no newline count change and `|draft.length - measuredText.text.length| <= 8`), hold `prevStacked` and `measuredText.lines` until native `onTextLayout` arrives ~16ms later instead of falling back to character-width heuristics on every keystroke. Fall back to character-width / wrapped-paragraph estimation only when `measuredText === null` (initial draft hydration), newline count changes, or bulk edits (`> 8` chars such as paste / mass delete) occur.
  - Compute `scrollEnabled` strictly when effective lines exceed the viewport-clamped `maxVisibleLines` (`resolveEffectiveMaxVisibleLines`) OR `onContentSizeChange` reports height exceeding `maxHeight + 2` (suppressing stale `contentHeight` whenever exact native `measuredText` confirms `lines <= maxVisibleLines - 1`, and clearing `contentHeight` on empty/shortened draft transitions). Set `submitBehavior="newline"` and `returnKeyType="default"`.

### 4. Render & Clearance Parity (`useMobileComposerKit.ts`, `BotChatScreen`, `GroupChatScreen`)

- Guard `useMobileComposerKit.onSelectionChange` with value equality (`prev.start === start && prev.end === end ? prev : { start, end }`) to eliminate redundant screen re-renders during typing and scrolling.
- Wire `resolveBottomComposerClearance` into both `apps/mobile/app/bots/[botId]/index.tsx` and `apps/mobile/app/groups/[groupId]/index.tsx` using the persistent multiline composer card's measured height (`composerCardHeight` delta above the `50pt` single-line baseline) rather than the outer `<KeyboardStickyView>` height so multiline expansion keeps tail messages uncovered while transient overlays (`MobileMentionPalette` `@`/`/` popups and expandable `BotDelegationsBanner`) never jump the transcript upward.

### 5. Known Follow-Up (Explicitly Out of Scope for This PR)

- **iOS rich `@`-mention nested `<Text>` children inside `<TextInput>`**: When a draft contains tracked inline `@` mentions, `<TextInput>` currently renders nested `<Text>` segments for inline accent highlighting (preserving existing mention visual parity; Android nested `<Text>` nodes now receive `includeFontPadding: false` to match parent line metrics). Replacing nested `<Text>` children on iOS to avoid `RCTTextInputComponentView` `_setAttributedString:` cursor/IME overhead during rich-mention editing is tracked as a dedicated follow-up so inline mention styling and Maestro/UI expectations can be migrated cleanly.

## Impact & Failure Handling

- **Scope**: Mobile-only (`apps/mobile/`). Zero desktop changes, zero protocol changes, zero database changes, zero System Skills / Product Catalog changes (internal mobile input layout reliability and ergonomic refinement).
- **Backward compatibility**:
  - Older Android binaries without the rebuilt native `TideHandComposerPasteModule.kt` still benefit from the JS fixes (`textAlignVertical: 'top'`, stacked mode, `scrollEnabled`, clearance), and rebuilding the Android APK resolves the native `LinearLayout` width/height hijack completely.
  - If `onTextLayout` does not fire on an exotic platform/test renderer, `resolveComposerStackedLayout` falls back cleanly to newline detection + character-width estimation + `onContentSizeChange` height tracking.

## Acceptance Criteria

1. **Android native paste wrapper**: `TideHandComposerPasteModule.kt` overrides `onMeasure` (calling only `setMeasuredDimension`) and `onLayout` (without `super.onLayout`), and detaches cleanly in `onViewRemoved`.
2. **Font-scale-safe metrics**: `resolveComposerInputMetrics` returns `textAlignVertical: 'top'` and `includeFontPadding: false` on Android, preserves iOS single-line optical lift, scales `minHeight`/`maxHeight` cleanly across `fontScale` `1.0..1.35` and all 4 presets (`13..16`), caps `maxHeight` at 6 lines / `28%` viewport height, and exports `resolveEffectiveMaxVisibleLines`.
3. **Stacked layout & two-frame stability**: Pure unit tests verify single-line ↔ stacked transitions, hysteresis non-oscillation, two-frame interleaved keystroke stability (lowercase English, uppercase English, CJK, 7-line wide paragraphs without `scrollEnabled` flicker), landscape viewport-clamped overflow scrolling, stale `contentHeight` suppression, and transient-overlay-immune `bottomComposerClearance`.
4. **1:1 BOT & Group Chat parity**: Both `BotChatFloatingComposerBody.tsx` and `GroupChatFloatingComposer.tsx` keep a single stable `<TextInput>` mount and permanently mounted hidden measurement `<Text>`, adopt the shared layout/metrics helpers, and wire persistent `composerCardHeight` clearance.
5. **Verification**: `pnpm test:mobile`, `pnpm check`, `pnpm check:system-skills`, and Android + iOS Expo Hermes production bundle exports succeed cleanly (Android native Kotlin fix takes effect on freshly built native APK/AAB binaries).
