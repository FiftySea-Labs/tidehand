# Mobile Markdown List Spacing & Android Text Measurement Parity

## Background

On TideHand Mobile (Android, React Native `0.79.2` with Fabric / `newArchEnabled: true`, Expo SDK 53 / API 35), multi-line Markdown list items containing CJK + Latin text and inline code spans intermittently rendered with an oversized bottom gap (`29dp` / `87px` at 3× DPR instead of the normal `6dp` / `18px` item gap), while the same message on TideHand Desktop rendered with uniform `8px` spacing across every list item.

Root-cause investigation identified two distinct defects:

1. **Primary (Android Fabric ghost extra line, `+23dp` / `+69px` per affected item)**:
   - In React Native Android's `TextLayoutManager.updateTextPaint()`, `paint.reset(); paint.setAntiAlias(true);` clears `Paint.SUBPIXEL_TEXT_FLAG`. `TextLayoutManager.buildSpannableFromFragments()` only attaches `CustomStyleSpan` (which sets `paint.isSubpixelText = true`) to fragments that explicitly declare `fontFamily`, `fontWeight`, or `fontStyle`.
   - `InlineMarkdownText` in `apps/mobile/src/components/RichMessageContent.tsx` left `fontWeight` and `fontFamily` unset on plain list/body `<Text>` nodes while setting `fontFamily: 'monospace'` on nested inline-code `<Text>` spans. As a result, Yoga measured plain text with integer-rounded glyph advances (`isSubpixelText = false`) while `ReactTextView` (`AppCompatTextView`, also switched to `DynamicLayout` under `selectable={true}`) drew with subpixel advances.
   - Combined with Android's default `textBreakStrategy="highQuality"` (`Layout.BREAK_STRATEGY_HIGH_QUALITY`, Knuth-Plass global optimal line breaking), long unbreakable `monospace` tokens caused aggressive early CJK line breaks and pushed borderline items (whose last rendered line reached ~96% of container width) from 4 lines in `ReactTextView` to 5 lines in `TextLayoutManager.measureText()`, reserving one empty `23dp` ghost line below the text (`23dp + 6dp = 29dp`).
   - List items also used a half-dp fractional font size (`theme.typography.base + 0.5`, e.g. `14.5dp`) and omitted `includeFontPadding: false` on Android.

2. **Secondary (Markdown loose-list block splitting, Android & iOS)**:
   - On Desktop (`src/renderer/shared/execution/markdown-parser.ts`, `src/renderer/ui/base.css`, `src/renderer/shared/execution/styles/markdown-and-links.css`), `marked` parses loose lists (`- item 1\n\n- item 2`) into a single `<ul>`/`<ol>` with `<li><p>...</p></li>`. Because `base.css` resets `p { margin: 0; }` and `.md-prose li + li { margin-top: 8px; }` governs item spacing, tight and loose lists render with identical `8px` item spacing.
   - On Mobile (`apps/mobile/src/features/bots/richMarkdownBlocks.ts`), `parseRichBlocks` terminated the list loop upon encountering any blank line, splitting loose lists into separate single-item `{ kind: 'list' }` blocks separated by `styles.root { gap: 10 }` (`10dp`) instead of `styles.list { gap: 6 }` (`6dp`), and breaking indented list-item continuation lines into unindented top-level paragraphs.

## Design Goals & Contracts

### 1. Android / Cross-Platform Inline Text Layout Helper (`apps/mobile/src/features/bots/inlineTextLayout.ts`)

Introduce a pure, platform-parameterized helper module consumed by `RichMessageContent.tsx`:

- **`resolveInlineMarkdownTextLayout`**:
  - On `android`: sets `textBreakStrategy: 'simple'` (eliminating `BREAK_STRATEGY_HIGH_QUALITY` global-optimizer divergence and premature CJK line breaks) and `includeFontPadding: false` (eliminating Android default ascent/descent inflation across mixed sans-serif + monospace + CJK runs).
  - Across platforms: defaults `fontWeight` to `'400'` whenever not explicitly overridden so React Native Android's `TextLayoutManager` attaches `CustomStyleSpan` (`isSubpixelText = true`) to base prose runs as well as nested `monospace` code spans, aligning Yoga measurement with `ReactTextView` drawing.
  - Computes integer-dp `inlineCodeFontSize = Math.max(12, Math.floor(fontSize - 1.5))` so neither body text nor inline code introduces `.5dp` ceil-rounding drift across display densities.
- **`resolveBodyTextTypography` / `resolveListItemTypography(baseFontSize)`**:
  - Uses integer-dp `fontSize: Math.round(baseFontSize) + 1` and `lineHeight: Math.max(24, fontSize + 10)` across both body paragraphs and list items (`14/24`, `15/25`, `16/26`, `17/27` across `small`, `default`, `large`, `xlarge`), keeping paragraph and list line-height airy and aligned for CJK + Latin prose and mirroring Desktop where list items share `--text-chat` with prose paragraphs.
  - Applies the same `lineHeight` and Android `includeFontPadding: false` to list bullet/index markers, adds a `6pt` top margin (`marginTop: 6`, `MOBILE_HEADING_TOP_MARGIN`) to non-first Markdown headings in `RichMessageContent.tsx` so section headers group cleanly with their following content (`16pt` above vs `10pt` below), enforces `minWidth: 0` on the flex-1 list item text wrapper, integer-aligns Markdown table cell `fontSize` to `13`, and gives inline link chip `<Text>` nodes (separate `ParagraphShadowNode` inside inline `<View>`) `includeFontPadding: false` on Android with `lineHeight: Math.max(16, inlineCodeFontSize + 3)`.

### 2. Loose-List & Continuation-Line Parity (`apps/mobile/src/features/bots/richMarkdownBlocks.ts`)

Update `parseRichBlocks`'s list parser so CommonMark loose lists and indented continuation lines stay coherent:

- **Loose-list merging**: When scanning a list block and hitting one or more blank lines, look ahead to the next non-blank line. If it is a list item that continues the active list (either nested `depth > 0` or a root-level item with the same `ordered` kind as `rootOrdered`), advance to that item and keep accumulating into the same `{ kind: 'list' }` block.
- **Boundary preservation**: Switching root list kind (`- item\n\n1. item`) or encountering any non-list block (paragraph, heading, code fence, table, blockquote, hr, display math, standalone image) after blank lines still terminates the list block cleanly without consuming the following block.
- **Indented continuation lines & shared block-starter helpers**: Immediately following a list item (without an intervening blank line), indented plain text lines (`^[ \t]+\S`) that do not start another standalone block construct append to the active list item with `\n` so soft breaks stay aligned under the bullet marker (matching Desktop `marked({ breaks: true })`). Shared `matchFenceOpen(line)` (supporting indented fences with matching indented closing fences and rejecting backtick info strings containing `` ` ``) and exact `isDisplayMathStart(line)` helpers are reused across main parsing, list continuation, and paragraph scanning so indented code blocks parse cleanly and non-math lines starting with `$$` or `\[` are never dropped.

## Impact & Failure Handling

- **Zero protocol, storage, or capability changes**: Pure client-side Mobile Markdown parser and renderer refinement; Desktop rendering, System Skills, and host contracts are unaffected.
- **Streaming & navigation safety**: Merging loose lists reduces unnecessary extra `list` blocks without altering heading block semantics; `extractRichBlockOutline` continues to map `blockIndex` 1:1 with `RichMessageContent`.
- **Safe fallback**: If an indented line inside a list starts a code fence, table, heading, blockquote, math block, horizontal rule, or standalone image, the list loop terminates cleanly so the block is parsed normally by the main tokenizer.

## Acceptance Criteria

1. `parseRichBlocks` merges blank-line-separated same-type unordered, ordered, task, and nested lists into a single `{ kind: 'list' }` block while keeping root ordered/unordered switches and non-list follow-up blocks separate.
2. `parseRichBlocks` keeps indented plain continuation lines attached to the active list item without swallowing indented code fences, headings, quotes, tables, math blocks, or horizontal rules.
3. `resolveInlineMarkdownTextLayout` returns `textBreakStrategy: 'simple'`, `includeFontPadding: false`, and explicit `fontWeight: '400'` (when unspecified) on Android, keeps `textBreakStrategy` and `includeFontPadding` unset on iOS, and produces integer-dp font sizes for both list items and inline code across all 4 Mobile font-size presets (`small`, `default`, `large`, `xlarge`).
4. `RichMessageContent.tsx` applies the helper across `InlineMarkdownText` and list markers, sets `minWidth: 0` on list item text wrappers, and eliminates fractional `.5dp` heading/list font sizes.
5. Mobile typecheck, mobile unit tests, Maestro lint, and repo lint/checks pass cleanly.
