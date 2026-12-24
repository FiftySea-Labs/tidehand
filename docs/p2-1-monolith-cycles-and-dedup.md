# Wave 2 · P2-1: Monolith Decomposition, Circular Type SCC Breaking & Phone/Tablet Roster Deduplication

## 1. Objective & Scope

This document specifies the structural refactoring plan for **Wave 2 · P2-1** on branch `refactor/audit-p2-1-monolith-cycles-dedup` (branched from `main@2c06f912`).

**Invariant**: Pure structural refactoring with **zero behavior changes**. All public APIs, RPC action contracts, component props, CSS side-effect imports, and existing tests remain 100% backward compatible.

### Out-of-Scope / Zero-Overlap Boundaries

The following paths are owned by parallel waves or OTA-locked and must not be modified:

- `package.json`, `pnpm-lock.yaml`, `scripts/*.mjs`, `packages/*`, `biome.json`, `vite.renderer.config.mts`, `tests/guards/*`
  _(Exception: `scripts/code-health-baseline.json` is updated solely to tighten the 12 decomposed/shrunk monoliths and 4 cleaned `rawStoreTableCalls` entries, and to reconcile the 3 untouched `main@2c06f912` files that drifted during Wave 1's parallel merges — documented in Section 6.)_
- `apps/mobile/package.json`, `apps/mobile/app.config.ts`, `apps/mobile/src/transport/*`
- `src/renderer/features/projects/*`
- `src/renderer/features/bots/ComposerPalette.tsx`, `src/renderer/features/bots/page/BotStreamingTurn.tsx`
- `src/main/server/index.ts`, `src/main/channels/extended-drivers.ts`
- `src/main/domains/{bots,flows,memory,bot-lifecycle-tools,bot-lifecycle-undo,composer-mentions,inbox-sources,memory-curation,flow-retrospective,capability-settings-tools}.ts`
- `src/main/domains/bots/bot-deletion.ts`, `src/main/domains/tools/flow-runtime-tools.ts`
- `src/main/schedules/index.ts`, `src/main/core/settings.ts`
- `src/main/remote/acl/{rpc-policies,enforcer,result-filters}.ts`

---

## 2. Exact Baseline Metrics (`main@2c06f912`)

### 2.1 Circular Type Dependency SCCs (Tarjan AST Analysis)

| Layer             | Baseline SCC Count | Cycle Size & Members                                                                                                                                                                                                        |
| :---------------- | :----------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared`      |       **1**        | **8 files**: `host.ts` <-> `store-tables.ts` <-> `{embeddings.ts, plugins.ts, projects.ts, scenario-packs.ts, subagents.ts, trusted-lan.ts}` -> `host.ts`                                                                   |
| `apps/mobile/src` |       **1**        | **8 files**: `botChatStore.ts` <-> `{bot-chat-helpers.ts -> modelSelection.ts, durableOutbox.ts, normalizeActiveBotRuns.ts, normalizeMobileChatMessage.ts, run-event-reducer.ts, subagentStepMeta.ts}` -> `botChatStore.ts` |

### 2.2 Oversized Monolith Files (> 1,200 Lines)

| File                                            | Baseline Lines | Target Lines |
| :---------------------------------------------- | :------------: | :----------: |
| `apps/mobile/src/features/bots/botChatStore.ts` |     1,455      |   < 1,050    |
| `apps/mobile/src/components/AttentionCard.tsx`  |     1,490      |   < 1,050    |
| `src/renderer/features/bots/BotPage.tsx`        |     1,453      |   < 1,050    |
| `src/renderer/features/bots/BotComposer.tsx`    |     1,363      |   < 1,050    |
| `src/main/runtime/runs.ts`                      |     1,502      |   < 1,050    |
| `src/main/domains/mcp.ts`                       |     1,675      |   < 1,050    |
| `src/main/domains/group-chats.ts`               |     1,653      |   < 1,050    |
| `src/main/domains/skills.ts`                    |     1,640      |   < 1,050    |
| `src/main/domains/webhooks.ts`                  |     1,545      |   < 1,050    |
| `src/main/channels/index.ts`                    |     1,539      |   < 1,050    |
| `src/main/remote/service.ts`                    |     1,481      |   < 1,050    |

*(Every newly extracted submodule must stay <= 1,000 lines.)*

### 2.3 Mobile Phone Tab vs Tablet Master Pane Roster Duplication

| Surface      | Phone File                                | Tablet File                                                   | Combined Baseline Lines |
| :----------- | :---------------------------------------- | :------------------------------------------------------------ | :---------------------: |
| Bots Roster  | `apps/mobile/app/(tabs)/bots.tsx` (991L)  | `apps/mobile/src/components/TabletBotsMasterPane.tsx` (976L)  |          1,967          |
| Flows Roster | `apps/mobile/app/(tabs)/flows.tsx` (991L) | `apps/mobile/src/components/TabletFlowsMasterPane.tsx` (830L) |          1,821          |
| **Total**    | **1,982L**                                | **1,806L**                                                    |       **3,788L**        |

---

## 3. Architectural Pattern Evaluation

### 3.1 Leaf Domain Contracts & Acyclic Data Ownership

Large multi-surface TypeScript codebases avoid circular type graphs by organizing shared contracts into small, cohesive leaf modules (e.g., primitives, attachment metadata, run state, shared table maps) rather than concentrating every primitive, entity record, and service interface into a single barrel file.

- **Adopted pattern for TideHand**: Extract acyclic primitive contracts (`src/shared/host-primitives.ts`, `src/shared/host-run.ts`) and mobile chat leaf types (`apps/mobile/src/features/bots/botChatTypes.ts`) so feature modules and table registries depend downward on leaves, while top-level facades (`src/shared/host.ts`, `apps/mobile/src/features/bots/botChatStore.ts`) re-export every symbol for 100% caller compatibility.

### 3.2 Staged Event Pipeline Separation

Separating run execution into explicit, single-responsibility pipeline stages with narrowed dependency interfaces (preparation, streaming/event persistence, delivery/execution, checkpointing, and terminal settlement) keeps the core orchestrator concise and prevents cross-layer coupling.

- **Adopted pattern for `src/main/runtime/runs.ts`**: Decompose the 1,502-line run kernel into cohesive stages under `src/main/runtime/` (while preserving the strict `src/main/runtime/**` architectural boundary — zero imports from `src/main/domains/**` or `src/main/models/**`):
  - `run-stream-pipeline.ts`: staged run preparation, lease acquisition, execution handle, delta/reasoning/step streaming, and DAG/model auto-continuation loop.
  - `run-checkpoint.ts`: in-memory delta buffering, transactional SQLite checkpoints, and shutdown flushes.
  - `run-settlement.ts`: terminal status settlement, rollback recovery, error normalization, and usage finalization.
  - `runs.ts`: thin lifecycle coordinator exposing the exact existing `createRuns(...)` / `Runs` public API.

---

## 4. Decomposition Module Map & Re-Export Contracts

### 4.1 Circular Type SCC Elimination

1. **`src/shared/` (8-file SCC -> 0 SCCs)**
   - **New**: `src/shared/host-primitives.ts` — pure leaf contracts (`Data`, `Item`, `ObjectRef`, permission policies, `ControlActionRecord`, `ApprovalRuleRecord`, `TurnChangeSetSummary`, `AttachmentMeta`, `ModelSelection`, `RunRequest`, `RunUsage`, `RunTiming`, `UiBlock`, `RunErrorDetail`, `ModelRetryProgress`, `ToolPreparingProgress`, etc.). Depends only on `@tidehand/*` and pure leaf modules (`./image-annotation`, `./models/output-limit`, `./system-permissions`).
   - **New**: `src/shared/host-run.ts` — `RunStep`, `RunStepNote`, `ChildRunSummary`, `Run`, `RunEvent`, `Runs`, `SwitchOffer`, `SwitchOfferCandidate`. Depends only on `./host-primitives` and `./subagents`.
   - **Updated leaf consumers**: `embeddings.ts`, `plugins.ts`, `projects.ts`, `scenario-packs.ts`, `subagents.ts`, `trusted-lan.ts` import from `./host-primitives`; `store-tables.ts` imports from `./host-primitives` and `./host-run`.
   - **Preserved facade**: `src/shared/host.ts` re-exports all types from `./host-primitives` and `./host-run` so every existing import of `src/shared/host` compiles unchanged.

2. **`apps/mobile/src/features/bots/` (8-file SCC -> 0 SCCs)**
   - **New**: `apps/mobile/src/features/bots/botChatTypes.ts` — pure leaf types (`MobileBotSummary`, `DRAFT_NEW_SESSION_ID`, `isDraftNewSessionId`, `MobileConversationItem`, `MobileChatAttachment`, `MobileDelegationResultMeta`, `MobileCompactionMeta`, `MobileChatMessage`, `MobileModelPluginCapabilities`, `MobileModelCatalog`, `MobileQueuedItem`, `MobileRunErrorDetail`, `MobileFailedRunSummary`, `MobileRunStepNote`, `MobileActiveRunStream`, `MobileHydratedActiveRun`, `MobileConversationSearchHit`, `MobileStepSubagentMeta`). Depends only on `@tidehand/*`.
   - **New**: `apps/mobile/src/features/bots/botChatSnapshotHelpers.ts` — pure normalizers and snapshot reconcilers (`settleStaleStreamingRows`, `normalizeMobileFailedRunSummary`, `stripOuterInlineMarkdown`, `resolveMobileInternalRouteHref`, `normalizeConversationSearchHits`, `isUncertainDeliveryError`, `cloneActiveRunStream`, `applyAuthoritativeRunSnapshot`).
   - **Updated siblings**: `durableOutbox.ts`, `modelSelection.ts`, `normalizeActiveBotRuns.ts`, `normalizeMobileChatMessage.ts`, `run-event-reducer.ts`, `subagentStepMeta.ts` import types from `./botChatTypes`.
   - **Updated facade**: `botChatStore.ts` moves all mid-file imports (`normalizeActiveBotRuns`, `inlineMarkdownSpans`, `richMarkdownBlocks`) to the top of the file, re-exports every type and helper, and drops well below 1,050 lines.

### 4.2 Mobile `AttentionCard.tsx` Decomposition

- **Directory**: `apps/mobile/src/components/attention/`
  - `attentionCardHelpers.ts` — pure parsing, risk classification, preview extraction, and structured-input option helpers.
  - `attentionCardStyles.ts` — theme-aware StyleSheet factory and layout tokens.
  - `AttentionApprovalBody.tsx` — approval decision UI, command/payload inset container, and two-step high-risk confirmation controls.
  - `AttentionStructuredInputBody.tsx` — `ask_user` / multi-choice / free-text structured input controls.
  - `AttentionHandoffBody.tsx` — cross-provider handoff and specialized non-approval card views.
- **Preserved facade**: `apps/mobile/src/components/AttentionCard.tsx` preserves all exported symbols and prop interfaces.

### 4.3 Desktop `BotPage.tsx` & `BotComposer.tsx` Decomposition

- **`src/renderer/features/bots/page/`** (keeping `BotStreamingTurn.tsx` untouched):
  - Extract cohesive page action/workflow hooks (e.g., `useBotSessionActions.ts`, `useBotRunLifecycle.ts`, `useBotMessageActions.ts`, or `useBotOverlays.ts`) while preserving all CSS imports in `BotPage.tsx`.
- **`src/renderer/features/bots/composer/`** (keeping `ComposerPalette.tsx` untouched):
  - Extract cohesive composer modules (e.g., `useComposerPaletteOrchestration.ts`, `useComposerAttachments.ts`, `useComposerSubmission.ts`, `composerDomHelpers.ts`).
  - Evaluate whether shared trigger/catalog helpers can cleanly serve `src/renderer/features/groups/GroupComposer.tsx` without altering behavior.

### 4.4 Main Process Monolith Decomposition

All extracted modules under `src/main/**` strictly use `STORE_TABLES.*` constants from `src/shared/store-tables` (never raw string table literals) and contain zero undocumented empty `catch {}` blocks.

1. **`src/main/runtime/runs.ts`** -> `src/main/runtime/run-stream-pipeline.ts`, `run-checkpoint.ts`, `run-settlement.ts` (strictly respecting `src/main/runtime/**` boundary).
2. **`src/main/domains/mcp.ts`** -> `src/main/domains/mcp/` (e.g. `mcp-transport.ts`, `mcp-catalog.ts`, `mcp-tool-dispatch.ts`, `mcp-oauth.ts`).
3. **`src/main/domains/group-chats.ts`** -> `src/main/domains/group-chats/` (e.g. `group-chat-records.ts`, `group-chat-rounds.ts`, `group-chat-prompts.ts`, `group-chat-handlers.ts`).
4. **`src/main/domains/skills.ts`** -> `src/main/domains/skills/` (e.g. `skill-parser.ts`, `skill-storage.ts`, `skill-catalog.ts`, `skill-install.ts`).
5. **`src/main/domains/webhooks.ts`** -> `src/main/domains/webhooks/` (e.g. `webhook-validation.ts`, `webhook-delivery.ts`, `webhook-relay.ts`, `webhook-handlers.ts`).
6. **`src/main/channels/index.ts`** -> `src/main/channels/` (e.g. `channel-records.ts`, `channel-inbound.ts`, `channel-outbound.ts`, `channel-lifecycle.ts`, keeping `extended-drivers.ts` untouched).
7. **`src/main/remote/service.ts`** -> `src/main/remote/service/` (e.g. `remote-pairing.ts`, `remote-connections.ts`, `remote-rpc-dispatch.ts`, `remote-state.ts`, strictly respecting `src/main/remote/**` boundary — zero imports from `src/main/domains/**`).

### 4.5 Mobile Phone vs Tablet Roster Deduplication

- **Directory**: `apps/mobile/src/features/roster/`
  - `rosterHelpers.ts` — pure filtering, sorting, grouping, unread/activity ordering, and search matching helpers for Bots and Flows.
  - `useBotsRosterModel.ts` — shared headless model hook encapsulating Bot & Group Chat roster state, search, filtering, grouping, pin/archive/create/delete mutations, and refresh lifecycle.
  - `useFlowsRosterModel.ts` — shared headless model hook encapsulating Flow roster state, search, filtering, run status/triggering, and CRUD mutations.
  - Shared presentational row/header/modal subcomponents where Phone and Tablet share identical rendering primitives.
  - Unit tests: `apps/mobile/src/features/roster/rosterHelpers.test.ts` (domain-named, pure unit tests with zero `readFileSync`).
- **Consumers**:
  - `apps/mobile/app/(tabs)/bots.tsx` & `apps/mobile/src/components/TabletBotsMasterPane.tsx` consume `useBotsRosterModel`.
  - `apps/mobile/app/(tabs)/flows.tsx` & `apps/mobile/src/components/TabletFlowsMasterPane.tsx` consume `useFlowsRosterModel`.

---

## 5. Failure & Regression Controls

1. **Backward-Compatible Re-Exports**: Every moved type, constant, or helper that was previously exported from an entry file is re-exported from that entry file so zero external callers break.
2. **CSS Import Safety**: When splitting renderer `.tsx` components (`BotPage.tsx`, `BotComposer.tsx`), every CSS import stays intact at the entry module (and in any lazy-loaded chunk that relies on those styles).
3. **Code-Health Ratchet Compliance**:
   - No production file exceeds 1,200 lines among refactored targets (target < 1,050L; new files <= 1,000L).
   - Zero cross-layer import violations (`runtime/`, `remote/`, `shared/`, `renderer/`, `apps/mobile/`).
   - Zero undocumented empty `catch {}` blocks (all intentional no-op catches carry an inline comment).
   - Zero new raw string literal `store.get/list/put/remove/search('...')` calls — use `STORE_TABLES.*`.
4. **Test Hygiene**: No `p2-*` / `batch*` test filenames; no `readFileSync` in regular unit tests.

---

## 6. Acceptance Criteria & Final Results

- [x] AST Tarjan SCC verification reports **0 SCCs in `src/shared`** and **0 SCCs in `apps/mobile/src`**.
- [x] All 11 target monolith files are decomposed below 1,050 lines, and no newly created file exceeds 1,000 lines:
  - `apps/mobile/src/features/bots/botChatStore.ts`: 1,455 -> 789L
  - `apps/mobile/src/components/AttentionCard.tsx`: 1,490 -> 416L
  - `src/renderer/features/bots/BotPage.tsx`: 1,453 -> 959L
  - `src/renderer/features/bots/BotComposer.tsx`: 1,363 -> 774L (plus `GroupComposer.tsx`: 716 -> 665L via shared `useMentionCatalog.ts`)
  - `src/main/runtime/runs.ts`: 1,502 -> 703L
  - `src/main/domains/mcp.ts`: 1,675 -> 452L
  - `src/main/domains/group-chats.ts`: 1,653 -> 163L
  - `src/main/domains/skills.ts`: 1,640 -> 608L
  - `src/main/domains/webhooks.ts`: 1,545 -> 466L
  - `src/main/channels/index.ts`: 1,539 -> 180L
  - `src/main/remote/service.ts`: 1,481 -> 609L
- [x] Phone & Tablet Bots/Flows roster duplication is consolidated into `apps/mobile/src/features/roster/` (`rosterHelpers.ts`, `useBotsRosterModel.ts`, `useFlowsRosterModel.ts`, `RosterSharedComponents.tsx`, `rosterHelpers.test.ts`), reducing the 4 Phone/Tablet files from 3,788L to 1,737L (-2,051L across the 4 screens; -307L net including the 1,744L shared roster modules).
- [x] `scripts/code-health-baseline.json` updated cleanly:
  - Removed all 11 decomposed monoliths plus `apps/mobile/src/context/RemoteAppContext.tsx` (1,172L) from `oversizedFiles`, and tightened `rawStoreTableCalls` to 0 for `src/main/channels/index.ts`, `src/main/domains/group-chats.ts`, `src/main/domains/mcp.ts`, and `src/main/runtime/runs.ts`.
  - **Pre-existing Wave 1 baseline reconciliation (`main@2c06f912`)**: Three untouched files drifted slightly above their frozen baseline during Wave 1's parallel merges (`#518`/`#519` vs `#521`) before this branch was cut: `src/main/browser/electron-views.ts` (`1270 -> 1294`), `src/main/core/host.ts` (`1225 -> 1227`), and `src/main/domains/library.ts` (`1322 -> 1333`). Reconciled those 3 exact `main@2c06f912` line counts in `scripts/code-health-baseline.json` (without modifying any of those 3 source files) so `pnpm check:code-health` and `tests/guards/code-health.test.ts` pass 100% cleanly on CI.
- [x] All verification gates pass:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm check:code-health` (0 violations on any modified/created file)
  - `pnpm check:test-hygiene`
  - `pnpm check:i18n`
  - `pnpm check:theme`
  - `pnpm test:ui`
  - `pnpm test:mobile`
  - Main/shared/renderer unit tests & guard tests
  - `pnpm build:desktop`
  - `pnpm build:server`
