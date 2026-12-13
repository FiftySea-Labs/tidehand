# Unified Inbox Card Inline Expansion, Explicit Source Links & Full-Copy Preservation

## Background

User feedback and production inspection on iOS (`Inbox → Pending → Suggestions & follow-ups`, proactive reminder / `Initiative` cards) surfaced three compounding defects in how long Unified Inbox triage cards are truncated and opened across Host, Mobile, and Desktop:

1. **Mobile triage cards hard-truncate at 3 lines with no inline expansion (`apps/mobile/src/components/MobileInboxTriageCard.tsx`)**:
   - Both the card title (`numberOfLines={3}`) and summary (`numberOfLines={3}`) clip long text with `...`, while the card body itself is not pressable and provides no expand/collapse affordance.
   - The only tappable affordance in the card header is a bare `>` chevron (`onOpenSource(item)`). On iOS, a bare disclosure chevron on a truncated card signals "open full detail of this item"; tapping it instead navigates away to the owning BOT/Group/Flow screen.
2. **Navigating to the conversation often cannot display the reminder's full text (`src/main/domains/inbox-sources.ts`, `src/main/domains/proactive/settlement.ts`)**:
   - Deferred briefings (`proactive_feedback` with `subkind: 'briefing'` from `pending_briefings`) are queued with `suppressChatMessage: true` during Quiet Hours or under the Unread Cap = 1 social gate. They have not been posted as chat messages yet, so jumping to the conversation reveals nothing matching the card.
   - Delivered `feedback_block` reminders derive their inbox summary from `block.reason || msg.text`, whereas in-chat `ProactiveFeedbackBlockCard` / `ProactiveFeedbackCard` do not render `block.reason`, and `onOpenSource` opens the session bottom rather than scrolling to the originating `messageId`.
3. **Host-level 260-character clipping and missing mobile parity (`src/main/domains/inbox-types.ts`, `src/main/domains/inbox-sources.ts`, `src/renderer/features/operations/inbox/InboxItemBody.tsx`)**:
   - `clipInboxText(..., 260)` flattens newlines into spaces and truncates `item.summary` at 260 characters.
   - Full unclipped copy already exists inside `item.payload` for deferred briefings (`payload.briefing.summary`, up to 1,500 chars with line breaks), memory candidates (`payload.text` & `payload.previousText`), follow-ups (`payload.followUp`), and failed runs (`payload.error` & `payload.errorDetail`), yet Mobile ignores these full fields (and Desktop also reads the clipped `item.summary` for `briefing` items).
   - For `feedback_block` items whose summary falls back to `msg.text`, the host does not include the unclipped message text in `payload`.
   - All 11 `MobileInboxTriageCard` item kinds share the same 3-line clamp without expansion, `AttentionCard` clamps outbound/generic `messagePreview` blocks to 4 lines without expand, and `Handled` list rows clamp to 1 line without inspect.

## Reference Architecture Assessment

- **Inline expandable request inboxes with explicit truncation tracking**: Keeps inactive inbox rows compact and expands the focused item in place without leaving the triage stream, while explicitly tracking truncation so previews never silently drop critical detail.
- **Compact mobile list ergonomics**: Separates compact scannable rows from full inspection and secondary actions instead of overloading a bare disclosure chevron with cross-screen navigation.
- **TideHand Desktop & Mobile Conventions**:
  - Desktop `InboxTriageCard` labels its top-right navigation link explicitly (`Open in chat ›` / `View run ›`) and renders full card copy + expandable `Diagnostic details` inline on the flat single-surface card (zero nested boxes).
  - Mobile already uses `FlowSuggestionReviewSheet` for multi-field Flow optimization diffs (`flow_optimization`), while all other triage cards are flat single-surface cards.
  - **Chosen UX Direction**: Decouple **reading full item content** (tap card body to expand/collapse in place with `Show full text` / `Show less` cue, preserving paragraphs and `selectable` text) from **navigating to the owning conversation/run** (replace the bare `>` chevron with an explicit quiet text link `Open in chat ›` / `View run ›`, matching Desktop). Preserve full unclipped copy in the host payload and resolve it through a single shared protocol helper across Desktop and Mobile.

## Requirements & Contracts

### 1. Host Full-Copy Preservation (`src/main/domains/inbox-sources.ts`, `src/main/domains/inbox-types.ts`)

- Keep `item.title` and `item.summary` backward-compatible for older clients.
- Define `MAX_INBOX_DETAIL_TEXT_LENGTH = 2000` and `MAX_INBOX_FEEDBACK_DETAIL_TOTAL_BYTES = 180 * 1024` in `src/main/domains/inbox-types.ts` (via a newline-preserving helper `boundInboxDetailText(value, max)`).
- For `proactive_feedback` (`subkind: 'feedback_block'`): add optional `messageText?: string` to `item.payload` (bounded to 2,000 characters, preserving original line breaks) whenever `msg.text` is non-empty, is not already covered by `block.reason`, and fits within the cumulative 180 KiB snapshot detail budget (guaranteeing `inbox.snapshot` never breaches the 700 KiB Relay frame ceiling).
- Continue carrying complete structured fields already present in `payload` for `briefing` (`payload.briefing`), `memory_candidate` (`payload.text`, `payload.previousText`), `follow_up` (`payload.followUp`), `failed_bot_turn` / `failed_flow_run` (`payload.error`, `payload.errorDetail`), `switch_offer`, `schedule_or_watcher_paused`, `remote_privilege_elevated`, and `skill_learning_suggestion` (`payload.summary`, `payload.rationale`, `payload.diffPreview`).

### 2. Shared Full-Copy Presentation Resolver (`packages/remote-protocol/src/inbox-card-copy.ts`)

Export pure helpers from `@tidehand/remote-protocol` (re-exported via `packages/remote-protocol/src/index.ts`):

- `resolveInboxItemFullCopy(item, options?: { localizedTitle?: string; localizedSummary?: string }): InboxItemFullCopy`
  - Returns:
    - `title: string` — full unclipped primary heading (preserving localized intent/error overrides when supplied).
    - `summary: string` — full unclipped body text (preserving line breaks when present; empty string if identical to `title`).
    - `previousText?: string` — prior memory text for `memory_candidate` updates.
    - `isDeferredBriefing: boolean` — `true` when `item.kind === 'proactive_feedback' && item.payload?.subkind === 'briefing'`.
    - `sourceLinkKind: 'chat' | 'run' | 'none'` — `'chat'` for `bot` / `group`, `'run'` for `flow`, `'none'` for `system`.
  - Kind-specific resolution rules:
    - `proactive_feedback` (`subkind === 'briefing'`): read full `payload.briefing.title` and `payload.briefing.summary` (falling back to `item.title` / `item.summary`).
    - `proactive_feedback` (`subkind === 'feedback_block'`): read `payload.block.sourceLabel` (or `item.title`) for title; combine unclipped `payload.block.reason` and `payload.messageText` cleanly (if both exist and differ and neither contains the other, join with a blank line; otherwise use the richer string; fall back to `item.summary`).
    - `memory_candidate`: use full `payload.text` as primary `title` (avoiding duplicate `summary`), and expose `payload.previousText` when non-empty.
    - `follow_up`: read full `payload.followUp.title` and `payload.followUp.reason` (when distinct from title).
    - `failed_bot_turn` / `failed_flow_run`: preserve `localizedTitle` (from `formatInboxRunFailureMessage`) when provided; omit redundant summary when it duplicates the title.
    - `switch_offer`: preserve `localizedSummary` (from `formatInboxRunFailureMessage`) when provided, falling back to `item.summary`.
    - `skill_learning_suggestion`: read full `payload.summary` (prefixed with `targetSkillName ·` when non-redundant) and `payload.rationale`.
    - `schedule_or_watcher_paused` / `remote_privilege_elevated`: read unclipped `payload.pausedReason` / `payload.reason` / `payload.summary` when fuller than `item.summary`.
    - All other kinds: preserve full `localizedTitle ?? item.title` and distinct `item.summary`.
- `estimateTextLineOverflow(text: string, maxLines: number, weightedCharsPerLine: number): boolean` & `estimateInboxCopyOverflow(title: string, summary: string, options?): boolean`
  - CJK-aware visual-width estimator (counting full-width CJK / East Asian codepoints as width 2 and narrow characters as width 1, summing per-paragraph wrapped line estimates) paired with native layout measurement so expand controls trigger reliably on Chinese/English text without false positives (defaults: 3 lines at `titleWeightedCharsPerLine = 42`, `summaryWeightedCharsPerLine = 46` for Mobile cards; 4 lines at `44` for `AttentionCard` quote previews; 4 lines at `84` for Desktop triage cards).
- `formatInboxDiagnosticDetails(payload: Record<string, unknown>, toolLoopSummary?: string): string`
  - Shared formatter assembling whitespace-deduplicated diagnostic lines (`error`, `errorDetail.reason`, `toolLoopSummary`, `errorDetail.protocolMessage`, `ref: <errRef>`) used consistently by both Desktop and Mobile failure cards.

### 3. Localization (`packages/i18n/src/catalogs/en/inbox.ts`, `packages/i18n/src/catalogs/zh-CN/inbox.ts`)

Add bilingual keys while reusing existing `inbox.action.openChat` and `inbox.action.openRun`:

- `inbox.action.showMore`: `Show full text` / `展开全文`
- `inbox.action.showLess`: `Show less` / `收起`
- `inbox.action.diagnosticDetails`: `Diagnostic details` / `诊断详情`
- `inbox.status.deferredBriefing`: `Pending briefing · not yet posted in chat` / `待投递简报 · 尚未发入对话`

### 4. Mobile Inbox Card Interaction (`apps/mobile/src/components/MobileInboxTriageCard.tsx`, `AttentionCard.tsx`, `app/(tabs)/inbox.tsx`)

- **Header source link**: Replace the bare `>` icon button on `MobileInboxTriageCard` with a quiet labeled action (`Open in chat ›` / `View run ›` via `inbox.action.openChat` / `inbox.action.openRun`). Tapping `View run ›` for a Flow item with `entity.runId` navigates directly to `/flows/[flowId]/runs/[runId]` (falling back to `/flows/[flowId]`). Tapping anywhere else on the card never navigates away.
- **Deferred briefing transparency**: When `isDeferredBriefing` is true, display a subtle muted indicator (`Pending briefing · not yet posted in chat` / `待投递简报 · 尚未发入对话`) when expanded (or when truncated) so users know the full content is right on the card and not missing from chat.
- **Inline expand / collapse for all 11 triage card kinds**:
  - In normal mode (`!selectMode`), wrap the copy region in a `<Pressable>` that toggles `expanded` whenever the card has overflow text, hidden `previousText`, or `diagnosticText` (or is already expanded). In `selectMode` for batch-eligible cards, tapping the body toggles selection cleanly.
  - Collapsed state: `title` and `summary` use `numberOfLines={3}`; show a quiet inline `Show full text` control (`chevronDown` xs icon + muted label) whenever `onTextLayout` reports overflow (`lines.length > 3`) or `estimateInboxCopyOverflow(...)` is true or extra details (`previousText` / `diagnosticText`) are available.
  - Expanded state: remove `numberOfLines`, set `selectable` on title and body text for long-press copy, preserve newlines, display `previousText` (for `memory_candidate`) and collapsible `Diagnostic details` monospace block (for `failed_bot_turn` / `failed_flow_run`), and show a quiet `Show less` (`chevronUp`) toggle.
  - Respect Reduce Motion preferences (`useReducedMotion()` / centralized motion utilities — no abrupt jump or unwanted animation when Reduce Motion is enabled).
- **AttentionCard & Handled row completeness**:
  - `AttentionCard`: allow tapping the 4-line clamped `messagePreview` quote block (`outbound_message` and generic fallback preview) to expand/collapse in place with `selectable` text.
  - `Handled` tab rows in `apps/mobile/app/(tabs)/inbox.tsx`: allow tapping a handled row to toggle between 1-line compact summary and full title + summary text.

### 5. Desktop Inbox Alignment (`src/renderer/features/operations/inbox/InboxItemBody.tsx`, `inbox.css`)

- Update `InboxItemBody` to resolve copy through `resolveInboxItemFullCopy(item)` and `formatInboxDiagnosticDetails(payload, formatToolLoopSummary(...))`, so Desktop displays the full unclipped `briefing.summary` (preserving paragraphs via `white-space: pre-wrap`), full `feedback_block` `messageText`, full `follow_up` reason, and full `memory_candidate` text.
- When a Desktop card's `summary` is long (contains multiple paragraphs or exceeds 280 characters), clamp to 4 lines by default with a quiet inline `Show full text` / `Show less` toggle (zero nested boxes) so 1,500-character briefings stay scannable in the triage lane while remaining one click away from full reading.

## Failure Handling & Backward Compatibility

- **Older hosts**: When connected to an older host that does not send `payload.messageText` on `feedback_block`, `resolveInboxItemFullCopy` gracefully falls back to `block.reason || item.summary` with zero runtime errors.
- **Empty / identical fields**: When `summary` duplicates `title` (after whitespace normalization), `summary` is omitted to avoid repeating the same text twice.
- **No accidental navigation**: Tapping the card copy area or expand toggle never invokes `onOpenSource`; only tapping the explicitly labeled header link navigates to the owning chat/run.
- **Multi-select isolation**: In Mobile multi-select mode, card taps toggle selection rather than fighting expand/collapse state.

## Acceptance Criteria

1. Tapping a truncated `MobileInboxTriageCard` (including `proactive_feedback` / `Initiative` deferred briefings, `feedback_block`, failed turns/flows, switch offers, memory candidates, follow-ups, skill suggestions, and health alerts) expands the full unclipped text in place with line breaks preserved and `selectable` enabled (disabling the outer copy `Pressable` while expanded so long-press text selection never triggers accidental collapse), and tapping `Show less` collapses it back to 3 lines — without navigating to chat. In multi-select mode, non-batchable cards never expand and `selectable` is disabled so batch toggling stays conflict-free.
2. Top-right navigation on `MobileInboxTriageCard` displays an explicit localized label (`在聊天中查看 ›` / `查看运行 ›` in zh-CN, `Open in chat ›` / `View run ›` in EN) and is the sole source-navigation trigger on the card.
3. Deferred `pending_briefings` cards display their full `briefing.summary` (beyond the 260-character `item.summary` clip) on both Mobile and Desktop, and indicate their pending-briefing status so users are never confused if they open the chat.
4. `feedback_block` cards preserve up to 2,000 characters of original message text in `payload.messageText` and display full copy on both Mobile and Desktop.
5. `failed_bot_turn` / `failed_flow_run` cards on Mobile expose expandable `Diagnostic details` matching Desktop, `memory_candidate` cards show full text and previous-memory comparison, `AttentionCard` message previews expand on tap, and `Handled` rows expand on tap.
6. All unit tests (host, shared protocol, desktop renderer, mobile), typechecks, lint, i18n, theme token, terminology, code health, and build checks pass cleanly.
