# Conversation-Scoped Temporary Model Override

## 1. Background & Problem Statement

In TideHand, a BOT's effective model is currently resolved from:

1. Per-run explicit `run.request.modelOverride` (used only internally by schedules, proactive watchers, and single-turn `SwitchOffer` retries),
2. BOT default `bot.selection`,
3. Workspace defaults (`settings['bot-default']` → `settings['default']` → `automaticDefaultSelection`).

Both the Desktop chat composer (`BotComposer.tsx` → `bots.save`) and the Mobile chat composer (`BotChatScreenModals.tsx` → `remote.botSelectModel` → `bots.save`) mutate `bot.selection` directly and increment `bot.version`. Consequently:

- Users cannot temporarily switch models in a single conversation without altering the BOT's default model across all other conversations, new conversations, scheduled tasks, delegations, and group chats.
- Mutating `bot.selection` bumps `bot.version`, which alters `contextFingerprint` and invalidates warm compaction prefixes across _every_ session of that BOT.
- Permitted non-owner members (`canSelectBotModel: true`) using a shared BOT end up mutating the owner's BOT default rather than scoping changes to their own session.

## 2. Architectural Pattern Evaluation

Before finalizing TideHand's design, we evaluated two common multi-harness desktop agent patterns:

- **Agent-level-only runtime configuration**: Stores `(provider, model, reasoningEffort, account)` strictly on the agent entity with no per-session override. Switching models in one thread or retrying a failed turn mutates the entire agent and forces cross-provider handoffs across every active thread and scheduled routine. Mid-turn queueing and live same-provider switching are useful mechanics, while the agent-wide blast radius is unsuitable for TideHand.
- **Materialized per-session configuration**: Scopes chat-composer switches to the individual session without mutating the BOT profile, and isolates scheduled runs with a temporary baseline lease. However, when composer switches also write back into global new-task defaults or materialize concrete fields without a nullable override indicator, default leakage occurs and users lose clear "overriding default" feedback and one-click reset controls.

**Design takeaway for TideHand**: Adopt a nullable, session-scoped override (`session.modelOverride?: ModelSelection`) modeled directly after TideHand's existing `session.planMode` pattern — zero SQL migration, zero default leakage, exact default-vs-override visual state, and strict isolation for automated runs.

## 3. Product & Interaction Specification

### 3.1 Clear Entry-Point Separation (Desktop & Mobile Parity)

- **Chat Composer Model Trigger & `/model` Slash Command** (Desktop main pane, Desktop `SecondarySessionPane`, Mobile composer status strip): edits the **current conversation's temporary model** (`session.modelOverride`). Never mutates `bot.selection` or workspace defaults.
- **Right Inspector Model Row (Desktop) / Assistant Info Model Row (Mobile)**: continues to edit the **BOT default model** (`bot.selection`).

### 3.2 Visual Grammar (Adhering to `AGENTS.md`)

- **Following default (`session.modelOverride == null`)**: Existing calm, neutral trigger (`sparkles` icon + resolved model label + optional effort pill + chevron).
- **Temporary override active (`session.modelOverride != null`)**:
  - Quiet accent pill treatment aligned with `composer-plan-pill` (subtle accent hairline border and tint, accent `sparkles` icon, zero nested boxes).
  - **Desktop**: Includes an inline trailing `×` clear button directly on the pill (with tooltip explaining the active temporary override and the underlying default) for one-click reset without opening the modal.
  - **Mobile**: Renders the compact accent pill on the composer status strip; tapping opens `ModelPickerModal` with a top **"Use default (<default label>)"** reset row.
- **Automatic normalization**: Selecting a model + effort + fast configuration identical to the current effective default (`bot.selection ?? workspaceBotDefault`) clears `session.modelOverride` to `null` so no redundant override badge is shown.
- **Modal / Sheet controls**:
  - Header/scope subtitle clearly states that changes apply only to this conversation (and names the active default).
  - When a temporary override is active, provides:
    - **"Use default"** (clears `session.modelOverride`), and
    - **"Set as assistant default"** (for callers permitted to update the BOT default; promotes the active selection to `bot.selection` and clears `session.modelOverride` in one step).

### 3.3 Empty-Draft Staging & Mid-Run Switching

- **Unsaved new conversation (no `sessionId` yet)**: Choosing a temporary model stages `draftModelOverride` locally in composer state. On first send, `conversations.send` persists `sessionModelOverride` atomically onto the newly created `Session`. Switching away or clicking New Conversation discards the unsaved draft override.
- **Switching while a run is streaming**: Does **not** abort or interrupt the in-flight turn. Persists `session.modelOverride` immediately and displays a unified Toast confirming the new model will apply starting with the next message (including queued messages).

## 4. Scope & Precedence Matrix

### 4.1 Resolution Priority (Single Source of Truth)

Implemented in a dedicated helper `resolveEffectiveBotSessionSelection`:

- **Interactive BOT session turns** (`trigger === 'bot_message'`, including `wait_wake` and same-session `delegationWakeup` summaries):
  1. `run.request.modelOverride` (single-turn explicit override such as `SwitchOffer` `switchOnce: true`)
  2. `session.modelOverride` (conversation temporary override)
  3. `bot.selection` (BOT default)
  4. `settings['bot-default']` → `settings['default']` → `automaticDefaultSelection` (workspace default)
- **Automated & external triggers** (`schedule`, `schedule_trial`, `proactive`, `object_call`, `follow_up`, `memory_review`, `memory_curation`):
  - **Strictly ignore `session.modelOverride`** so a temporary interactive override never unexpectedly consumes high-cost quota on recurring schedules, watchers, or cross-BOT delegations.
  - Precedence remains: `run.request.modelOverride` > `subagentSlot` (for `object_call` without explicit override) > `bot.selection` > workspace default.

### 4.2 Lifecycle Rules

| Lifecycle Action                                  | Behavior                                                                                                                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **New conversation (`/new`, `+`)**                | Starts with `modelOverride: undefined` (inherits BOT/workspace default).                                                                                                                 |
| **Split pane (`SecondarySessionPane`)**           | Each pane's session maintains its own independent `modelOverride`.                                                                                                                       |
| **Retry (`conversations.retry`)**                 | Uses current `session.modelOverride` unless the retry itself passes an explicit `modelOverride` (e.g., `SwitchOffer` `switchOnce: true`, which does not mutate `session.modelOverride`). |
| **Edit & Resend (`conversations.editAndResend`)** | Uses current `session.modelOverride`.                                                                                                                                                    |
| **Fork (`conversations.fork`)**                   | Clears `modelOverride` (consistent with `planMode`).                                                                                                                                     |
| **Group Chat**                                    | Unchanged in Phase 1 (each participant BOT runs on its own default; no group composer picker).                                                                                           |

## 5. Data Model, Storage & Protocol Contracts

### 5.1 Storage (`bot_sessions` JSON Document)

Extend `Session` in `src/main/domains/bots/types.ts`:

```ts
export type Session = Item & {
  // ...existing fields
  modelOverride?: ModelSelection;
  modelOverrideUpdatedAt?: number;
};
```

- Stored inside SQLite's JSON `records` table (`STORE_TABLES.bot_sessions`): **zero SQL schema migration**, fully backward compatible.
- Updating `session.modelOverride` increments `session.version` and `session.updatedAt`, **never** modifies `bots` or increments `bot.version`.
- Warm compaction prefix invalidation is scoped strictly to `session.id` (`autoCompactor.invalidateSessionWarmPrefix(session.id)`), never invalidating sibling sessions of the same BOT.

### 5.2 Host Actions & Remote Protocol

- **New action `conversations.setModelOverride`**:
  - Input: `{ botId: string; sessionId: string; selection: ModelSelection | null }`
  - Validation: `selection === null || selection === undefined` clears `modelOverride`; otherwise validates via `selection()` parser. If the requested selection equals the current effective BOT/workspace default (`selectionsEqual`), normalizes to `undefined` (clear).
  - Output: Updated `Session` (`ConversationSessionDto`).
- **Extended action `conversations.create`**: accepts optional `modelOverride?: ModelSelection`.
- **Extended action `conversations.send`**: accepts optional `sessionModelOverride?: ModelSelection` applied **only** when creating a brand-new session (`!requestedSession`), preserving idempotency fingerprint integrity.
- **DTO & Projection**:
  - `ConversationSessionDto` includes optional `modelOverride?: Record<string, unknown>` and `modelOverrideUpdatedAt?: number`.
  - `projector.ts` preserves `modelOverride` on projected session records (already safe structural identifiers — no secrets).
- **Backward Compatibility**:
  - Older clients ignore unknown `modelOverride` fields on sessions.
  - Newer mobile clients detect host support (`conversations.setModelOverride`) or handle `UNKNOWN_ACTION` / `REMOTE_ACTION_NOT_ALLOWED` cleanly by informing the user to update the host rather than silently mutating the BOT default.

### 5.3 ACL & Multi-Principal Security

- Register `conversations.setModelOverride` in `packages/remote-protocol/src/action-contracts.ts`, `packages/remote-protocol/src/core-host-action-contracts.ts`, `src/main/remote/acl/rpc-policies.ts`, and `src/main/remote/acl/acl-ratchet.test.ts`.
- Policy evaluation requires **both**:
  1. Session write ownership (`createSessionOwnerWriteEvaluator({ allowIdAlias: true })`, identical to `conversations.setPlanMode`), and
  2. `policy.capabilities.canSelectBotModel === true`.
- `runs.steerCapability` enforces `optionalSession: true` so non-owner callers cannot inspect steer capability against another principal's private session.
- `remote.botSelectModel` restricts non-owner callers to dedicated BOTs they own (`bot.dedicatedPrincipalId === policy.id`) in addition to `canSelectBotModel === true`, preventing shared-BOT default model mutations.
- Calling `conversations.setModelOverride` triggers the host's `onSessionChanged` hook, bumping the remote sync revision and emitting `bot:<botId>:sessions` (`sessions.changed`) so Desktop and Mobile devices stay in sync in real time.
- Result: Non-owner members with `canSelectBotModel` can temporarily override models strictly inside their own sessions without touching the owner's BOT default.

## 6. Runtime Context Continuity & Edge-Case Safeguards

### 6.1 Explicit Model Switch History Continuity (Direct ↔ Route Parity)

Previously, `run-lifecycle.ts` and `dispatch.ts` only set `explicitModelSwitch: true` when `selection.kind === 'direct'`. Switching temporarily from a default route (e.g., `D+D`) to a direct model and then clicking **"Use default"** (back to `modelRoute`) caused `explicitModelSwitch` to evaluate to `false`, which under `ask_on_cross_provider` downgraded history handoff to `buildHandoffMessages()` (dropping prior turns).

**Fix**:

- In `run-lifecycle.ts`, treat any interactive owner 1:1 turn with a resolved selection (both `direct` and `modelRoute` / `providerRoute`) — as well as an explicit reset back to the automatic default (`modelOverrideUpdatedAt >= lastAssistantMessageAt` with `modelOverride === undefined`) — as eligible for `explicitModelSwitch: true` when switching destinations explicitly, and refresh the `Session` record after any `await` on pre-turn compaction so concurrent switches take effect immediately.
- In `dispatch.ts`, persist `modelKey` on `OwnedSession.routing` for `providerRoute` selections and allow `allowMetadataExplicitSwitch` for interactive explicit switches across `direct`, `modelRoute`, and `providerRoute` (including switching `modelKey` within the same `providerRoute`), keeping subagent/unattended/non-owner guards intact so `preserveBoundedHistory = true` and `buildBoundedHandoffMessages()` always carry full system context, working-state ledger, and bounded conversation history.

### 6.2 Full Runtime Synchronization Points

Every session-aware consumer uses `resolveEffectiveBotSessionSelection`:

1. `src/main/domains/bots/run-lifecycle.ts`: pre-turn `autoCompactor.runAutoCompactAsync` (`selectionOverride`) and turn `activeSelection` / `explicitSelection`.
2. `src/main/domains/bots.ts` (`conversations.context`): reports context window and usage against the active session override so `ContextGauge` updates immediately when switching between models with different context windows.
3. `src/main/domains/bots/auto-compaction.ts`: tracks `beforeSessionSelectionJson` alongside `beforeBotSelectionJson` so concurrent session model switches never corrupt native handle fingerprint advancement, and exposes `invalidateSessionWarmPrefix(sessionId)`.
4. `src/main/domains/bots/session-context-usage.ts`: observes settled usage against effective session selection.
5. `src/main/runtime/run-steer-handlers.ts` (`runs.steerCapability`): accepts optional `sessionId` and resolves steer capability using the active run's selection → `session.modelOverride` → `bot.selection`.
6. Desktop `BotPage.tsx` (`isStepCommittedConnection`) & Mobile `resolveEffectiveModelSelection` (`source: 'session' | 'bot' | 'workspace' | 'unset'`).

### 6.3 Unavailable Overridden Model & Effort Recovery

- **Fail-closed on unavailable connection/model/route**: Never silently reroute a session's temporary override to another provider/model without user consent.
- **UI visibility**: Both Desktop and Mobile show the unavailable state on the composer model pill.
- **One-click recovery on error cards**: When a BOT turn fails with a model-unavailability code (`MODEL_CONNECTION_MISSING`, `MODEL_CONNECTION_DISABLED`, `MODEL_NOT_FOUND`, `MODEL_DISABLED`, `MODEL_ROUTE_UNAVAILABLE`, `MODEL_AUTH_REQUIRED`, `MODEL_QUOTA_EXHAUSTED`, `MODEL_EFFORT_UNAVAILABLE`, `MODEL_FAST_UNAVAILABLE`) while `session.modelOverride` is set, the inline `ChatTurnErrorCard` surfaces a contextual **"Reset to default & retry"** action that clears `session.modelOverride` and retries the failed turn.
- **Impact reporting**: `models.settings` `impacts()` continues to report configured defaults/entities; stale session overrides remain safely isolated and one-click recoverable.

## 7. Acceptance Criteria

- **AC-SMO-1 (Zero default mutation)**: Changing the model in Desktop or Mobile chat composer writes `session.modelOverride` without modifying `bot.selection`, `bot.version`, workspace defaults, or sibling sessions.
- **AC-SMO-2 (Resolution precedence)**: Interactive turns resolve `run.request.modelOverride > session.modelOverride > bot.selection > workspaceDefault`; schedules, proactive runs, and `object_call` delegations strictly ignore `session.modelOverride`.
- **AC-SMO-3 (New conversation & fork isolation)**: Creating a new conversation or forking an existing conversation starts with `modelOverride: undefined` (inheriting default). Empty-draft override selection persists onto the new session on first send and discards if abandoned.
- **AC-SMO-4 (Normalization & one-click reset / promote)**: Selecting a model matching the effective default clears `session.modelOverride` to `undefined`. Clicking reset clears the override; clicking "Set as assistant default" updates `bot.selection` and clears `session.modelOverride`.
- **AC-SMO-5 (Cross-provider & return-to-default continuity)**: Switching from a default route to a direct model and then resetting back to the default route preserves bounded history via `buildBoundedHandoffMessages()` even under `ask_on_cross_provider`.
- **AC-SMO-6 (Session-scoped context & compaction)**: `conversations.context`, `autoCompactor`, `runs.steerCapability`, and warm-prefix invalidation reflect `session.modelOverride` without invalidating sibling sessions.
- **AC-SMO-7 (ACL & remote parity)**: `conversations.setModelOverride` enforces both session write ownership and `canSelectBotModel`, projects over remote sync to Mobile/Desktop-to-Desktop clients, and passes `acl-ratchet.test.ts`.
- **AC-SMO-8 (Unavailable override recovery)**: When an active `session.modelOverride` fails with a model-unavailable error, both Desktop and Mobile expose one-click reset-to-default and retry without silent cross-provider fallback.
- **AC-SMO-9 (System Skills & Product Catalog)**: Built-in System Skills (`resources/system-skills/` + `_versions/`) and `src/main/capabilities/product-catalog.ts` document conversation-scoped temporary model overrides and pass `pnpm check:system-skills`.
- **AC-SMO-10 (Code health & regression gates)**: Full test suites, UI tests, Mobile tests, lint, typecheck, i18n, terminology, and code-health monolith ratchets pass.

## 8. Phase 2 Roadmap (Future Enhancements)

- Hot in-place `setModel` on live native CLI/ACP/Pi sessions for same-harness switches (preserving native KV cache with context-window shrink guard).
- Parked native session delta-resume for `A → B → A` cross-harness round trips.
