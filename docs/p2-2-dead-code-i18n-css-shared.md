# Wave 2 · P2-2: Dead Code Removal, Orphan i18n Cleanup, `projects.css` Modularization, Cross-Platform Utility Consolidation & `STORE_TABLES` Migration

## 1. Objective & Scope Boundaries

This workstream removes verified dead code and dead CSS, prunes symmetrically verified orphan i18n keys, decomposes the 4,939-line `projects.css` stylesheet into cohesive domain modules (< 1,000 lines each), consolidates duplicated pure cross-platform utilities into `@tidehand/composer-kit` and `@tidehand/remote-protocol`, and migrates raw string SQLite table literals in `src/main/` to typed `STORE_TABLES.*` constants.

### Strict Zero-Overlap & Protected Files

To coordinate cleanly with parallel Wave 2 workstreams (P2-1 monolith/cycle decomposition and P2-3 anti-regression gates) and mobile OTA constraints, the following files are strictly untouched:

- Build/gate config: `package.json`, `pnpm-lock.yaml`, `scripts/check-*.mjs`, `biome.json`, `tests/guards/*`, `apps/mobile/package.json`, `apps/mobile/app.config.ts`. (`scripts/code-health-baseline.json` is reconciled only as documented in §6.1 to clear pre-existing `main@2c06f912` Wave 1 baseline drift and lock in this PR's ratchets for CI.)
- Live PR #521 utility: `src/renderer/ui/menu-safety-triangle.ts`.
- P2-1 owned files: `src/shared/host.ts`, `apps/mobile/src/features/bots/botChatStore.ts`, `apps/mobile/src/components/AttentionCard.tsx`, `apps/mobile/app/(tabs)/bots.tsx`, `apps/mobile/app/(tabs)/flows.tsx`, `apps/mobile/src/components/TabletBotsMasterPane.tsx`, `apps/mobile/src/components/TabletFlowsMasterPane.tsx`, `src/renderer/features/bots/BotPage.tsx`, `src/renderer/features/bots/BotComposer.tsx`, `src/main/runtime/runs.ts`, `src/main/domains/mcp.ts`, `src/main/domains/group-chats.ts`, `src/main/domains/skills.ts`, `src/main/domains/webhooks.ts`, `src/main/channels/index.ts`, `src/main/remote/service.ts`.

---

## 2. Dead Production Files, Dead Config & Truly Dead Exports

### 2.1 Verified Dead Production Files (0 Production Callers on `main@2c06f912`)

| File                                                   | Verification & Action                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/renderer/features/bots/ComposerPalette.tsx`       | 0 references anywhere in repo. Delete file.                                                                                                                                                                                                                                                                |
| `src/renderer/features/bots/page/BotStreamingTurn.tsx` | 0 production references (replaced by in-transcript seamless streaming in `MessageItem`). Remove obsolete `BotStreamingTurn` test case from `tests/renderer/message-trigger-attribution.test.tsx` (preserving all 3 `MessageItem` tests) and delete file.                                                   |
| `src/main/server/index.ts`                             | 0 references anywhere in repo (`scripts/build-server.mjs` and `package.json` bundle `src/main/server/cli.ts`). Delete file.                                                                                                                                                                                |
| `src/main/channels/extended-drivers.ts`                | 0 production references (deprecated compatibility barrel after IM duplex driver split). Update `src/main/channels/channel-thread-delivery-and-chunking.test.ts` and `src/main/desktop/desktop-batch6-7.test.ts` to import directly from `./discord`, `./slack`, `./dingtalk`, `./wecom`, then delete file. |
| `apps/mobile/src/transport/lanLink.ts`                 | 0 references anywhere (4-line obsolete re-export of `@tidehand/remote-client`). Delete file.                                                                                                                                                                                                               |
| `apps/mobile/src/transport/relayLink.ts`               | 0 production references (9-line obsolete re-export of `@tidehand/remote-client`). Update test imports in `src/main/remote/remote-m17.test.ts` and `src/main/remote/remote-p0a.test.ts` to `@tidehand/remote-client`, then delete file.                                                                     |
| `apps/mobile/src/transport/mobileSession.ts`           | 0 production references (mobile runtime uses `ConnectionRecoveryController` + `WorkspaceFrameCache` directly). Update step 6 of `src/main/remote/remote-p0a.test.ts` to exercise `ConnectionRecoveryController` + `WorkspaceFrameCache` directly (matching production), then delete file.                  |

### 2.2 Dead `solid-recharts` Artifacts

- `vite.renderer.config.mts` and `scripts/build-desktop.mjs` already had `optimizeDeps: { exclude: ['solid-recharts'] }` removed in P0-2.
- Remaining dead TypeScript stub: `src/renderer/types/solid-recharts.d.ts` and its `"solid-recharts"` path alias in `tsconfig.json` have 0 references across the codebase. Remove both.

### 2.3 Truly Dead Exported Functions & Constants (AST-Verified)

Run a TypeScript AST scan across non-P2-1, non-barrel, non-`src/shared/` production files in `src/` and `apps/mobile/src/` identifying exported `function` declarations and `const` bindings that have:

1. **0 external references** across all of `src/`, `apps/`, `packages/`, `tests/`, `scripts/`, and `services/`.
2. **≤ 1 identifier occurrence** inside the defining file (i.e., only the declaration itself, never called internally).
3. Exclude public package barrels (`*/index.ts(x)`), shared IPC contracts (`src/shared/*`), type-only exports, and P2-1 files.

Verified dead exports are pruned cleanly along with any newly unused imports left behind in those files.

---

## 3. Orphan i18n Key Cleanup (Symmetric `en` + `zh-CN`)

### Filtering Methodology (Zero-False-Positive Protection)

1. Parse every catalog module under `packages/i18n/src/catalogs/en/**` via the TypeScript AST to extract all 9,475 leaf keys.
2. Scan all non-catalog files across `src/`, `apps/`, `packages/`, `tests/`, `scripts/`, `services/`, and `resources/` via TypeScript AST to collect:
   - Every exact dotted string literal (`'a.b.c'`, `"a.b.c"`).
   - Every dynamic template literal prefix (`` `a.b.${x}` ``) and string concatenation prefix (`'a.b.' + x`).
   - Every dynamic template/concatenation suffix (`'.title'`, etc.).
3. Audit every non-literal call site to `t()`, `tMobile()`, `tMain()`, `translate()`, `translateForShared()`, and `tDesktop()` across the repository to prove no hidden prefix wrappers exist beyond the 12 AST-discovered live prefixes:
   - `common.avatar.group.`, `common.avatar.preset.`, `common.avatar.style.`
   - `desktop.base.`, `desktop.library.category.`
   - `domain.status.`, `errors.host.`
   - `inbox.flowOpt.category.`, `inbox.group.`, `inbox.kind.`
   - `mobile.base.`, `onboarding.`
4. Any key matching an exact literal, any of the 12 live dynamic prefixes, or any live dynamic suffix is marked **LIVE**.
5. Remaining keys (433 keys with 0 literal matches and 0 matching dynamic prefixes/suffixes after dead-code removal) are pruned symmetrically from both `packages/i18n/src/catalogs/en/**` and `packages/i18n/src/catalogs/zh-CN/**`.
6. Compile-time TypeScript key checking (`DesktopMessageKey`, `MobileMessageKey`, `MainMessageKey`) and `pnpm check:i18n` provide an airtight secondary proof that zero referenced keys were removed and `en`/`zh-CN` remain in 100% parity.

---

## 4. `projects.css` Modularization & Dead Legacy CSS Purge

### 4.1 Dead Legacy CSS Purge

Verified via repository-wide grep across `.tsx`, `.ts`, `.html`, `.mjs` (protecting dynamically synthesized classes such as `.cm-lp-h1`..`h6`, `.cm-editor`, `.markedContent`, and modifier classes):

- Remove dead legacy custom project-chat & composer rules superseded by the embedded main-chat engine: `.project-chat-stream`, `.project-chat-measure`, `.project-msg-user`, `.project-msg-assistant`, `.project-msg-row`, `.project-msg-actions`, `.project-msg-action-btn`, `.project-streaming-wait`, `.project-stream-dot`, `.project-mention-popover`, `.project-composer-wrap`, `.project-composer-inner`, `.project-composer-collar`, `.project-composer-dock`, `.project-composer-bar`, `.project-send-btn` (in both `projects.css` and `projects-studio.css`).
- Remove verified dead single-use legacy project selectors: `.project-title-pill`, `.project-rail-tab`, `.project-frontmatter-rail`, `.project-frontmatter-item`, `.project-anchored-popover`, `.project-settings-toggle-*`, `.project-switch-*`, `.sidebar-project-badge`, `.project-proposal-badge`, `.project-proposals-heading`, `.project-pdf-zoom-select`, `.project-rail-search-btn`, `.project-change-item-btn`.
- Replace legacy `var(--status-danger, var(--danger))` fallback in `.is-danger-text` / `.is-danger-cta` with canonical `var(--status-danger)`.
- Consolidate duplicate `.project-gallery-thumb` rule while preserving exact cascade semantics.

### 4.2 Cohesive Domain Split Map (`src/renderer/features/projects/styles/`)

`src/renderer/features/projects/projects.css` imports 7 cohesive domain modules in strict cascade order and retains the PDF Stage + PDF.js 6.x TextLayer core inline (~843 lines) so `tests/guards/pdf-reader-layout-and-selection.test.ts` remains 100% satisfied without modifying `tests/guards/*`:

| Import Order | Module Path                          | Responsibility                                                                                                                             | Size      |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| 1            | `styles/layout-shell.css`            | Frameless header, project tabs, workspace split, left rail, file tree, conversation list                                                   | 622 lines |
| 2            | `styles/file-stage-preview.css`      | File+Chat split stage, L2 file previews, smart folder views                                                                                | 304 lines |
| 3            | `styles/chat-and-embedded.css`       | Chat pane framing (Full/Split/Floating/Minimized), embedded main-chat engine container, flows/schedules subviews, L3 consent card          | 487 lines |
| 4            | `styles/sharing-and-settings.css`    | Sidebar project row, project sharing & access, FS conflict banner, AI timeline, memory proposals                                           | 474 lines |
| 5            | `styles/search-and-media-views.css`  | Project search panel, bidirectional frontmatter table, gallery thumbnails/OCR, audio player & transcript                                   | 416 lines |
| 6            | `styles/editor-markdown.css`         | CodeMirror 6 Live Preview, inline AI rewrite diff, split editor/preview & status bar, YAML frontmatter properties, outline TOC & backlinks | 943 lines |
| 7            | `styles/dialogs-and-spreadsheet.css` | Search modal, diff box, CSV/folder controls, video/PDF previews, collar chip, `.xlsx` spreadsheet editor                                   | 444 lines |
| Inline       | `projects.css`                       | `@import` manifest + PDF Stage & PDF.js 6.x Deep Reading Engine (`[p.N]` citations)                                                        | 847 lines |

Every stylesheet stays strictly **< 1,000 lines**.

---

## 5. Cross-Platform Pure Utility Consolidation (`packages/*`)

All consolidated modules live in platform-agnostic workspace packages (zero Node.js imports, complying with Biome `noNodejsModules`):

1. **`packages/composer-kit/src/markdown-table-layout.ts`** (exported via `packages/composer-kit/src/index.ts`):
   - Consolidates shared inline Markdown stripping (`stripInlineMarkdownForMetrics`), visual pixel width estimation (`estimateVisualPx` with configurable character-width profile), max indivisible token width estimation (`estimateMaxTokenPx`), Desktop layout computation (`computeDesktopTableLayout`), Mobile proportional layout computation (`computeMobileMarkdownTableLayout` / `computeMarkdownTableLayout`), and CSV serialization (`serializeTableToCsv`).
   - **PR #521 invariant**: Strictly preserves Mobile's tuned 13pt proportional widths (`M`/`W` = 11.5, `m`/`w` = 10.5, uppercase = 9.0, default = 7.8, CJK = 13.5, `CELL_HORIZONTAL_PADDING = 24`, `CELL_WIDTH_HEADROOM = 6`, `MIN_NARROW_COL_WIDTH = 44`, `MIN_TEXT_COL_WIDTH = 76`, `MAX_COL_WIDTH = 260`) so 393pt iPhone `"Completed"` single-line rendering and all existing mobile & desktop table layout tests pass unchanged.
   - Desktop (`src/renderer/shared/execution/markdown-table-layout.ts`) and Mobile (`apps/mobile/src/features/bots/tableLayout.ts`) become thin re-exports.
2. **`packages/remote-protocol/src/failed-turn-recovery.ts`** (exported via `packages/remote-protocol/src/index.ts`):
   - Consolidates the shared reverse-scan editable user-message resolver (`resolveFailedTurnEditableUserMessage`), schedule failed-turn check (`isScheduleTriggerKind`, `resolveScheduleIdFromTrigger`), and live trigger retryability derivation (`deriveLiveFailedRunTriggerFields`, `isInteractiveAssistantMessageRetryable`).
   - Desktop (`src/renderer/shared/execution/failedTurnRecovery.ts`) and Mobile (`apps/mobile/src/features/bots/failedTurnRecovery.ts`) become typed thin wrappers preserving their exact exported function signatures.
3. **`packages/remote-protocol/src/schedule-readiness.ts`** (exported via `packages/remote-protocol/src/index.ts`):
   - Consolidates the canonical 14-code `ScheduleReadinessBlockerCode` union, `ScheduleReadinessBlocker`, `ScheduleReadinessReport`, `ScheduleReadinessExecutorRef`, `ScheduleReadinessPermissionPolicy`, and pure deduplication helpers (`dedupeScheduleReadinessBlockers`, `dedupeScheduleUpgradeTargets`, `dedupeUntrustedSkillExecutors`).
   - Adopted by `src/main/policy/schedule-readiness.ts`, `src/renderer/features/operations/ScheduleReadinessBanner.tsx`, `apps/mobile/src/features/flows/flowStore.ts`, `apps/mobile/src/features/schedules/scheduleReadiness.ts`, and `apps/mobile/src/components/schedules/MobileScheduleReadinessBanner.tsx` (without touching `src/shared/host.ts`).
4. **Unit Tests**: Add dedicated pure unit tests in `packages/composer-kit/src/markdown-table-layout.test.ts`, `packages/remote-protocol/src/failed-turn-recovery.test.ts`, and `packages/remote-protocol/src/schedule-readiness.test.ts`.

---

## 6. `rawStoreTableCalls` Migration to `STORE_TABLES.*`

- Baseline on `main@2c06f912`: **561** raw string literal store table calls across 90 files (34 in P2-1 files, 527 in 83 non-P2-1 files).
- Migrate non-P2-1 files in `src/main/` from raw string literals (`store.get('flows', ...)`, `store.list('bots')`, `store.put('memories', ...)`, `store.remove('schedules', ...)`, `read(store, 'app_settings', ...)`, etc.) to `STORE_TABLES.<name>` imported from `src/shared/store-tables.ts`.
- Target: eliminate **≥ 350** (and up to all **527**) non-P2-1 raw table string calls while strictly respecting monolith line-count ratchets on existing oversized files in `scripts/code-health-baseline.json`.
- Result: migrated **526** raw string literal calls to `STORE_TABLES.*`, reducing total `rawStoreTableCalls` from **561** (87 files) to **35** (5 files: 34 across P2-1 files plus 1 in `src/main/domains/settings-tools/discovery.ts`).

### 6.1 `scripts/code-health-baseline.json` CI Reconciliation

On `main@2c06f912`, three Wave 1 oversized files already exceeded their frozen entries in `scripts/code-health-baseline.json`, causing `pnpm check:code-health` and `tests/guards/code-health.test.ts` to fail on CI prior to any P2-2 edits. To keep PR #524 green on CI while locking in this PR's debt reductions:

- **Pre-existing Wave 1 baseline reconciliations (`main@2c06f912`, 0 net lines added by PR #524)**:
  - `src/main/browser/electron-views.ts`: `1270` → `1294` (untouched by PR #524).
  - `src/main/domains/library.ts`: `1322` → `1333` (only a 1-line in-place `STORE_TABLES` replacement in PR #524; already 1,333 lines on `main@2c06f912`).
  - `src/renderer/features/bots/BotComposer.tsx`: `1361` → `1363` (untouched by PR #524).
- **Ratchet tightening**:
  - Dropped `apps/mobile/src/context/RemoteAppContext.tsx` (previously `1443`, now `1197` lines ≤ `1200` monolith threshold).
  - Tightened `src/main/core/host.ts`: `1225` → `1220`.
  - Tightened `rawStoreTableCalls`: `561` calls across 87 files → `35` calls across 5 files (locking in the 526 calls migrated by PR #524).

---

## 7. Failure Handling & Acceptance Criteria

- **Rollback / Safety**: Every transformation is verifiable via AST/TypeScript compilation and existing unit/UI/mobile/guard test suites. Any oversized file that would grow past its baseline line ceiling is kept within baseline.
- **Acceptance Criteria**:
  1. `pnpm lint` passes with 0 errors.
  2. `pnpm typecheck` passes with 0 errors.
  3. `pnpm check:code-health` passes with 0 violations and `rawStoreTableCalls` reduced by ≥ 350.
  4. `pnpm check:test-hygiene` passes with 0 violations.
  5. `pnpm check:i18n` passes with 100% `en` / `zh-CN` parity.
  6. `pnpm check:theme` passes with 0 violations.
  7. `pnpm test:ui`, `pnpm test:mobile`, and `pnpm test` pass cleanly.
  8. `pnpm build:desktop` and `pnpm build:server` succeed cleanly.
  9. Zero modifications to P2-1, P2-3, or OTA-locked files.
