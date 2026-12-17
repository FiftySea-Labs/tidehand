# Desktop Usage Page: Manage Modal Fix, Scope Separation & Option A Quota Layout

## Background

User review of the redesigned Desktop **Usage & Analytics** settings view (`src/renderer/features/usage/`) identified three UX and layout defects:

1. **Manage Modal Right-Edge Clipping**:
   - Base `.dialog` (`src/renderer/ui/base.css`) sets `width: 520px; max-width: min(520px, calc(100vw - 32px)); overflow: hidden;`.
   - `.usage-manage-modal .dialog-body` (`src/renderer/features/usage/usage.css`) set `width: min(560px, calc(100vw - 32px))` on the inner body container, causing the outer `520px` dialog to clip the `×` close button and right-aligned row controls (`CNY ¥`, `Sync models.dev`, `Forever`, `Save`, `Clear ledger`).
2. **Filter Scope Ambiguity**:
   - The date/scope filter strip (`Today / 7d / 30d / All`, date picker, `All / BOT / Flow`, engine filter) appeared above **Account quotas**, visually implying that historical filters affect live subscription quotas and account balances.
3. **Uneven 2-Column Account Quota Grid**:
   - Mixing multi-window subscription accounts (e.g., Google · Antigravity with 4 rows, OpenAI · Codex with 2 rows) and single-metric balance accounts (e.g., DeepSeek) inside a 2-column equal-height card grid produced truncated provider names (`OpenAI · Cod...`), misaligned progress bars whenever a row lacked a reset timer (e.g., `100%`) or had shorter window labels (`5h` vs `Claude/GPT 5h`), large vertical whitespace inside balance-only cards, and orphan half-row cards.

## Requirements & Design

### 1. Manage Modal Sizing & Responsive Alignment (`usage.css`)

- Move modal width control onto the outer dialog element:
  - `.dialog.usage-manage-modal { width: min(620px, calc(100vw - 32px)); max-width: calc(100vw - 32px); }`
- Keep `.usage-manage-modal .dialog-body` at `width: 100%; min-width: 0;` so the header (`h2` + centered `×` close button) and scrollable body fit completely inside the dialog border with zero clipping.
- Allow `.usage-manage-modal .setting-row` to wrap cleanly on narrow desktop viewports (`flex-wrap: wrap; gap: 10px 16px;`) while keeping all five rows single-line and aligned at standard desktop widths (`620px`). Below `460px`, converge all `.usage-manage-modal .setting-row` controls to consistent start alignment (`justify-items: start`, `justify-content: flex-start`) so controls never alternate between left, full-width stretch, and right alignment.
- Disable the header `Manage` button while the initial dashboard payload is still loading or failed so clicking it never queues an unexpected modal open upon recovery.

### 2. Two-Zone Scope Hierarchy (`UsageSettings.tsx`, `UsageHeader.tsx`, `usage.css`)

- **Top Page Header**: Page title (`Usage & analytics`) paired only with page-global actions (`Manage` modal trigger and `Refresh`).
- **Upper Zone — Real-Time Account Quotas & Balances**: Rendered immediately below the page header, with zero historical filter controls above it.
- **Lower Zone — Historical Usage & Analytics**: Separated from the quota zone by a subtle `1px` top hairline (when quotas are present) and introduced by a dedicated `Usage history` (`历史用量`) section header housing the historical metric controls (`Tokens | Est. cost` and contextual `USD $ | CNY ¥`), followed immediately by the filter strip (`Today | 7d | 30d | All`, date picker / active day chip, `All | BOT | Flow`, engine select) and active drill-down chips. Every analytics block below (Hero KPI, Stacked Bar Chart, Activity Heatmap, Breakdown Table, Recent Runs) is clearly governed by this filter strip.

### 3. Option A Account Quota Presentation (`charts/QuotaStrip.tsx`, `usage.css`)

Classify quota connections by data semantics while preserving full compatibility with mixed, empty, loading, stale, blocked, and error states:

- **Subscription / Rolling-Window Accounts** (accounts with rolling time windows, mixed window+balance accounts, or unprobed/error quota connections):
  - Rendered inside a **single calm L2 container** (`.usage-quota-list`, `--surface-l2`, `14px` radius, `1px solid var(--line)`) as full-width single-column groups separated by `1px` hairlines.
  - Full-width headers display `connectionName` in full at standard desktop widths while allowing graceful ellipsis on extreme custom names (`flex: 0 1 auto; min-width: 0` with higher shrink priority on `accountLabel`) so status badges (`Limit reached` / stale age) are never pushed out of bounds.
  - All rolling window rows across every subscription account share identical fixed column tracks via CSS variables (`--quota-col-label: 116px`, flexible progress bar `minmax(100px, 1fr)`, `--quota-col-pct: 42px`, `--quota-col-reset: 128px`). Rows without an active reset countdown (such as `100%`) still preserve the reset column track so progress bars and percentages align vertically across all rows and accounts. When zero windows in the entire list carry a future `resetsAt > now` timestamp, the 4th column collapses cleanly (`.no-reset`). Because the Settings page preserves its 3-column chrome at `901px–1020px` desktop widths, `.usage-quota-list` uses a CSS Container Query (`container-type: inline-size; @container (max-width: 480px)`) rather than a viewport media query to switch cleanly into a 2-line full-width bar layout (hiding empty `.usage-quota-reset:empty` cells so `100%` aligns flush with the right edge of the bar).
- **Pay-as-You-Go Balance Accounts** (accounts with structured `balances` and no rolling time windows, including OpenRouter's synthetic routing window):
  - Rendered in a **compact horizontal L2 balance strip** (`.usage-balance-strip`, `--surface-l2`, `14px` radius, `1px solid var(--line)`) below the subscription list (or standalone when only balance accounts exist).
  - Each account displays provider name (plus optional account label), a single `6px` semantic status dot aligned with the balance health tier (`danger` when depleted or `≤10%`, `warning` when stale or `≤25%`, `success` otherwise) + status label (`Balance available` / `Balance exhausted` / stale age), `tabular-nums` formatted monetary amount(s) (danger-tinted strictly when depleted, never conflicting with available balances), and an optional `4px` full-width credit proportion rail when `total` is known (OpenRouter) — with zero fake `100%` bars and zero empty vertical voids.
  - Uses flexible horizontal tiling (`flex: 1 1 300px; min-height: 46px`) with internal clipped `1px` hairlines so 1 account spans full width calmly, 2+ accounts tile side by side evenly, and narrow viewports stack cleanly.

## Failure Handling & Compatibility

- **Error / Loading / Empty states**: Accounts with no readings yet (`windows: []`, no `balances`) or refresh errors render cleanly inside the full-width list with explicit status or error copy (`Sign-in expired`, `Quota refresh timed out`, `Refreshing…`, `Click refresh to read live quota`). Accounts that retain cached windows or balances while a refresh fails display an inline error beneath their preserved readout.
- **Depleted balances**: Balance accounts with `blocked: true` or `amount <= 0` render a single `6px` danger dot + `Balance exhausted` status and danger-tinted amount without duplicate status badges.
- **No quota connections**: When `quotas` is empty, Zone 1 omits itself and Zone 2 sits directly beneath the page header without an extra divider.
- **System Skills & Product Catalog**: This change refines desktop layout and modal sizing without altering tools, permissions, settings schemas, or workflows (`pnpm check:system-skills` remains green).

## Acceptance Criteria

1. Opening **Pricing, budgets & data** (`UsageManageModal`) shows the full `×` close button and all five setting rows unclipped at both desktop (`1280px`) and narrow (`420px`) widths in Light and Dark themes.
2. **Account quotas** renders above the **Usage history** header and filter strip (`Today / 7d / 30d / All`, `All / BOT / Flow`, `Tokens / Est. cost`).
3. Subscription accounts render in a single-column L2 grouped list with full untruncated provider names and vertically aligned progress bar start/end coordinates and percentages across accounts (including `100%` rows without reset labels).
4. Pay-as-you-go balance accounts (DeepSeek, OpenRouter) render in a compact horizontal L2 balance strip with zero vertical whitespace bloat and zero fake `100%` progress bars.
5. UI unit tests, static gates (`check:i18n`, `check:theme`, `check:terminology`, `check:test-hygiene`, `check:system-skills`, `lint`, `typecheck`), desktop build, and real Light/Dark Chromium visual verification all pass with zero overflow.
