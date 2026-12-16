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
  - Compute `maxHeight` dynamically for up to `COMPOSER_MAX_VISIBLE_LINES` (`6` lines), bounded safely on compact/landscape viewports (`maxViewportHeight`), replacing the cramped hardcoded `110pt` ceiling.
  - On **Android**: set `includeFontPadding: false` and **`textAlignVertical: 'top'`** (single-line optical centering is satisfied by `paddingTop`/`paddingBottom` with `paddingTop + lineHeight + paddingBottom === 34` at `1.0×`, while multiline scrolling and caret tracking remain glitch-free).
  - On **iOS**: preserve the `2–3pt` optical bottom lift in single-line mode (`paddingBottom - paddingTop` in `[2, 3]`) and switch to balanced vertical padding (`6pt`/`6pt`) in stacked multiline mode.

### 3. Hysteresis-Protected Single-Line ↔ Stacked 2-Row Morph (`apps/mobile/src/features/composer/composerMultilineLayout.ts`)

Introduce a pure, unit-testable layout state module shared by 1:1 BOT Chat and Multi-BOT Group Chat:

- **Single-mount DOM topology (zero focus/IME loss)**:
  - Both `BotChatFloatingComposerBody.tsx` and `GroupChatFloatingComposer.tsx` keep `<TextInput>` (and `<ComposerPasteView>` in 1:1 BOT) in a single permanent React parent subtree across single-line and stacked states so switching modes never unmounts `<TextInput>`, never drops keyboard focus, and never breaks CJK IME composition.
  - Flanking controls (`+` on the left, `mic` + `send/stop` on the right) sit in a single `pointerEvents="box-none"` bottom-anchored overlay row (`height: 34`, `bottom: 8`, `left: 10`, `right: 10`).
  - In **single-line mode** (`stacked === false`): the input wrapper applies horizontal margins (`marginLeft` clearing `+` when shown, `marginRight` clearing `mic` + `send`), `marginBottom: 0`, capsule `cornerRadius = 28`, and `interactive = !composerFocused`.
  - In **stacked 2-row mode** (`stacked === true`): the input wrapper expands to full card width (`marginLeft: 4, marginRight: 4`) and adds `marginBottom: COMPOSER_CONTROL_HEIGHT + COMPOSER_TOOLBAR_ROW_GAP` (`40pt`) above the bottom control bar, softening `cornerRadius` to `22` and setting `LiquidGlassSurface` `interactive={false}` so long-text scrolling, caret dragging, and text selection never contend with Liquid Glass press deformation or tight corner clipping.
- **Oscillation-free measurement & scroll gating**:
  - Render an off-screen/invisible measurement `<Text>` constrained to the full stacked input width (with identical `fontSize`, `lineHeight`, `maxFontSizeMultiplier`, Android `includeFontPadding: false` and `textBreakStrategy="simple"`, appending `\u200B` so trailing newlines count as lines).
  - Enter `stacked = true` when: `draft` contains `\n`, OR `measuredLines > 1`, OR `maxLineWidth > singleRowTextWidth - 8`, OR `voiceListening` is active with overflow, OR estimated long draft exceeds single-row capacity before `onTextLayout` fires.
  - Exit `stacked = false` immediately when `draft.length === 0`, or when `!hasNewline && measuredLines <= 1 && maxLineWidth <= singleRowTextWidth - 24` (16pt hysteresis band prevents boundary oscillation).
  - Compute `scrollEnabled = isOverflowing` strictly when measured full-width lines exceed `COMPOSER_MAX_VISIBLE_LINES` OR `onContentSizeChange` reports height exceeding `maxHeight + 2`. Set `submitBehavior="newline"` and `returnKeyType="default"`.

### 4. Render & Clearance Parity (`useMobileComposerKit.ts`, `BotChatScreen`, `GroupChatScreen`)

- Guard `useMobileComposerKit.onSelectionChange` with value equality (`prev.start === start && prev.end === end ? prev : { start, end }`) to eliminate redundant screen re-renders during typing and scrolling.
- Wire `resolveBottomComposerClearance` into both `apps/mobile/app/bots/[botId]/index.tsx` and `apps/mobile/app/groups/[groupId]/index.tsx` so list `bottomPadding` tracks `Math.max(staticMinimum, composerDockHeight + clearanceMargin)` when the composer expands to multiple lines, preventing the floating composer from covering the latest transcript items.

## Impact & Failure Handling

- **Scope**: Mobile-only (`apps/mobile/`). Zero desktop changes, zero protocol changes, zero database changes, zero System Skills / Product Catalog changes (internal mobile input layout reliability and ergonomic refinement).
- **Backward compatibility**:
  - Older Android binaries without the rebuilt native `TideHandComposerPasteModule.kt` still benefit from the JS fixes (`textAlignVertical: 'top'`, stacked mode, `scrollEnabled`, clearance), and rebuilding the Android APK resolves the native `LinearLayout` width/height hijack completely.
  - If `onTextLayout` does not fire on an exotic platform/test renderer, `resolveComposerMultilineState` falls back cleanly to newline detection + character-width estimation + `onContentSizeChange` height tracking.

## Acceptance Criteria

1. **Android native paste wrapper**: `TideHandComposerPasteModule.kt` overrides `onMeasure` (calling only `setMeasuredDimension`) and `onLayout` (without `super.onLayout`), and detaches cleanly in `onViewRemoved`.
2. **Font-scale-safe metrics**: `resolveComposerInputMetrics` returns `textAlignVertical: 'top'` and `includeFontPadding: false` on Android, preserves iOS single-line optical lift, scales `minHeight`/`maxHeight` cleanly across `fontScale` `1.0..1.35` and all 4 presets (`13..16`), and provides a 6-line max height.
3. **Stacked layout & hysteresis**: Pure unit tests verify single-line ↔ stacked transitions, hysteresis non-oscillation, immediate collapse on empty draft, newline triggers, `scrollEnabled` threshold toggling, and dynamic `bottomComposerClearance`.
4. **1:1 BOT & Group Chat parity**: Both `BotChatFloatingComposerBody.tsx` and `GroupChatFloatingComposer.tsx` keep a single stable `<TextInput>` mount across single-line and stacked states, adopt the shared layout/metrics helpers, and wire dynamic `composerDockHeight` clearance.
5. **Verification**: `pnpm test:mobile`, `pnpm check`, `pnpm check:system-skills`, and local Android APK + iOS builds succeed cleanly.
