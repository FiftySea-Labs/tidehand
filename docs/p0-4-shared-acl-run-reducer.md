# P0-4: Cross-Platform ACL Fail-Closed Consolidation & Shared Run Overlay Reducer

## 1. Background & Problem Statement

Desktop (`src/renderer/`) and Mobile (`apps/mobile/src/`) independently evolved client-side ACL evaluation and live run-stream overlay reduction. Over time, subtle security and correctness divergences accumulated between the two clients:

### 1.1 ACL Security Divergences (Desktop vs Mobile)

1. **`acl == null` Fail-Open vs Fail-Closed**:
   - Desktop (`src/renderer/app/remote-privilege-gates.ts`) distinguishes local Desktop usage (`host === undefined`, owner has local privileges) from remote hosts (`host !== undefined`), and **fails closed** (`false`) whenever `host.effectiveAcl` is absent (`null` or `undefined`).
   - Mobile (`apps/mobile/src/features/security/aclPermissions.ts`) previously treated `!acl` as **Owner** (`isOwnerAcl(acl) => !acl || acl.isOwner`), defaulting `getBotAclMode` to `'dedicated'`, `getGroupAclMode` to `'chat_shared'`, `getFlowAclMode` to `'run'`, and nearly every `can*` predicate to `true`. On cold boot, reconnect, or ACL reset before `session.ready` populates `effectiveAcl`, Mobile transiently exposed privileged owner actions and fired owner-only RPCs.
   - Note: Mobile Demo Mode already constructs an explicit `EffectiveAclView` (`isOwner: true`) via `buildDemoFixtures()`, so failing closed on `acl == null` preserves Demo Mode cleanly while eliminating the remote fail-open window.
2. **Missing `session.ownerPrincipalId` Check in Mobile `canSwitchBotModel`**:
   - Server-side `conversations.setModelOverride` enforces `SESSION_OWNER_REQUIRED` on `chat_shared` sessions: non-owners may only switch models on sessions whose `ownerPrincipalId === acl.principalId` (with missing/blank `ownerPrincipalId` defaulting to `'owner'`).
   - Desktop's `canSwitchBotModelForHost` enforced this check, whereas Mobile's `canSwitchBotModel(acl, botId)` ignored `session` altogether, `MobileConversationItem` omitted `ownerPrincipalId`, and `EmbeddedBotChatView.tsx` did not pass `activeConversation`.
3. **Scattered & Divergent Entity Predicates**:
   - `canEditBotConfig` (writable grant mode + `dedicatedPrincipalId` + `!archived`), `canEditProjectConfig` (inline in `projectClient.ts`), `canRegenerateSessionTitle`, `canElevateRemotePrivilege`, and `canManageWorkspaceSkillTrust` / `canEnableWorkspaceSkillTrust` were duplicated across Desktop and Mobile.

### 1.2 Run Overlay Reducer Divergences (Desktop vs Mobile)

1. **`[fromSeq, toSeq]` Coalesced Delta Reconciliation & Gap/Overlap Catch-Up**:
   - Desktop (`createRemoteRunOverlay.ts`) tracks `[textFromSeq, textLastSeq]` and discrete `textSegments`, detects partial overlap (`fromSeq <= baselineSeq < seq`), holds all subsequent live non-settled events while `needsCatchUp` is true (bumping `catchUpTargetSeq` without advancing `lastSeq`), and replays exact un-coalesced `runs.events` via `applyCatchUpEvents`.
   - Mobile (`run-event-reducer.ts`) blindly concatenated `current.text += chunk` without `[fromSeq, toSeq]` tracking or catch-up hold state inside the reducer; non-delta live events could advance `lastSeq` during catch-up and drop missing text.
2. **Retroactive Secret-Redaction Shorter-Text Drop Bug on `settled`**:
   - Mobile's `run-event-reducer.ts` guarded `settled` / `run.settled` text with `payload.text.length > current.text.length`, and `botChatStore.ts` guarded `applyAuthoritativeRunSnapshot` with `raw.text.length >= next.text.length`. When Vault reply-masking retroactively redacts a leaked token (replacing e.g. a 40-char secret with `[REDACTED]`), the redacted final text is **shorter** than the streamed buffer and was silently discarded, leaving unredacted text visible.
   - Desktop's `applySettledOverlay` did not apply `payload.text` on `run.settled`, risking stale unredacted text during the 3-second settled grace window if `run.settled` carried a redacted replacement.
3. **Unbounded Collections (`steps`, `stepNotes`, `uiBlocks`)**:
   - Desktop capped `steps` at 80, `stepNotes` at 80, and `uiBlocks` at 12. Mobile pushed unbounded arrays in `applyRunEventToStream`.
4. **Missing `run.steer` / `steer_injected` Support on Mobile**:
   - Desktop recorded `steeredInputs` from `run.steer` / `steer_injected`; Mobile ignored those events completely.
5. **Subagent Metadata Silent Drop on Missing `batchId`**:
   - Desktop's `parseOverlaySubagentMeta` defaulted missing/empty `batchId` to `subagentId`.
   - Mobile's `extractMobileSubagentMeta` returned `undefined` whenever `batchId` was absent, silently dropping subagent metadata from live step projections.

---

## 2. Shared Pure Architecture (`@tidehand/remote-protocol`)

All shared domain logic lives inside the existing **`@tidehand/remote-protocol`** workspace package (`packages/remote-protocol/src/`, re-exported from `packages/remote-protocol/src/index.ts`). Because `apps/mobile/package.json` already depends on `@tidehand/remote-protocol`, no new workspace dependency is added and the Expo OTA native runtime fingerprint remains 100% unchanged.

### 2.1 Fail-Closed ACL Evaluator (`packages/remote-protocol/src/acl-eval.ts`)

Every shared predicate accepts a platform-agnostic context:

```ts
export interface AclEvalContext {
  /** True strictly for local Desktop workspace operations; all remote clients (including Mobile) pass false. */
  isLocal: boolean;
  /** Effective ACL view for the remote host. When `!isLocal && !acl`, all privileged/scoped predicates fail closed. */
  acl?: EffectiveAclView | null;
  /** Negotiated host capabilities for capability-gated checks. */
  capabilities?: Iterable<string> | ReadonlySet<string> | null;
}
```

Core invariants:

- **Strict Fail-Closed Rule**: When `!ctx.isLocal && !ctx.acl`, every privileged, owner, or entity-scoped predicate returns `false` (and mode resolvers return `'none'`). Never default missing remote ACL to Owner.
- **Local Owner Short-Circuit**: When `ctx.isLocal === true`, local Desktop owner privileges are granted (still honoring entity `archived` guards where applicable).
- **Session Ownership on `canSwitchBotModel` & `canRegenerateSessionTitle`**: Non-owners with writable BOT mode (`chat_isolated | chat_shared | dedicated`) and `canSelectBotModel === true` may only switch models on a persisted `session` when `(session.ownerPrincipalId?.trim() || 'owner') === acl.principalId`.
- **Unified Predicate Surface**:
  - `buildEffectiveAclSignature`, `hasAclCapability`, `isBotWritableGrantMode`, `isGroupWritableGrantMode`
  - `isOwnerEffectiveAcl`, `canManageHostSettings`, `canConfigureHostModels`
  - `resolveBotAclMode`, `canChatWithBotAcl`, `canCreateBotSession`, `canCreateBot`, `canEditBotConfig`, `canEditBotAvatar`, `canDeleteOrArchiveBot`, `canSwitchBotModel`, `canEditBotDefaultModel`, `canUploadBotAttachment`, `canReadBotWorkspace`, `canUndoBotTurnChanges`, `canWriteBotMemory`
  - `resolveGroupAclMode`, `canChatInGroup`, `canCreateGroupSession`
  - `resolveFlowAclMode`, `canRunFlow`, `canEditFlowConfig`, `canSelectFlowRunModel`
  - `canManageHostUpdates`, `canElevateRemotePrivilege`, `canManageWorkspaceSkillTrust`, `canEnableWorkspaceSkillTrust`
  - `canRegenerateSessionTitle`, `resolveProjectAclMode`, `canCollaborateProject` (`collaborate | manage` for file editing/quick capture), `canEditProjectConfig` (owner or `canManageProjects && mode === 'manage'` matching server `projects.update`).
  - **Live Revocation Safety**: Whenever `acl.projectModes` or `acl.groupModes` is defined, evaluators strictly resolve `map[id] ?? 'none'` and never fall back to stale cached DTO `remoteGrantMode`.
  - **Archived Session Guard**: `canSwitchBotModel` denies switches whenever `session?.archived === true` (matching `bot.archived`).
  - Schedule, attachment, capability, and library predicates: `canManageSchedules`, `isOwnPersonalSchedule`, `canToggleScheduleRule`, `canEditScheduleRule`, `canEditSchedules`, `canDownloadAttachments`, `canInspectCapabilities`, `canManageCapabilities`, `canBrowseWorkspaceTree`, `canPreviewOrDownloadLibraryItem`, `canStageLibraryToBot`.

Platform wrappers:

- `src/renderer/app/remote-privilege-gates.ts` translates `RemoteHostPublicEntry | undefined` into `{ isLocal: !host, acl: host?.effectiveAcl, capabilities: host?.capabilities }` and delegates to `@tidehand/remote-protocol`.
- `apps/mobile/src/features/security/aclPermissions.ts` translates `(acl, hostCapabilities)` into `{ isLocal: false, acl, capabilities: hostCapabilities }` and delegates to `@tidehand/remote-protocol` (keeping localization helpers `getAclRoleLabel`, `getAclPresetLabel`, and `formatRemoteErrorMessage` in Mobile).
- `apps/mobile/src/features/bots/botChatStore.ts` adds `ownerPrincipalId?: string` to `MobileConversationItem`, `apps/mobile/src/features/cache/workspaceCacheBridge.ts` + `packages/remote-protocol/src/workspace-cache.ts` + `useOfflineCacheHydration.ts` persist/restore `ownerPrincipalId` across cold offline cache loads, and `EmbeddedBotChatView.tsx` passes `activeConversation` to `canSwitchBotModel(effectiveAcl, botId, activeConversation)`.
- `apps/mobile/app/(tabs)/bots.tsx` gates the shared-member ACL banner on `effectiveAcl && !ownerAccess` so cold-start `effectiveAcl === null` fails closed without flashing a spurious "Shared member" banner before hydration.

### 2.2 Shared Run Overlay Reducer (`packages/remote-protocol/src/run-overlay-reducer.ts`)

Pure, zero-framework primitives exported from `@tidehand/remote-protocol`:

- **Subagent Metadata**: `parseSubagentStepMeta(raw)` validates `subagentId`, `childRunId`, `role`, and defaults missing/empty `batchId` to `subagentId`.
- **Bounded Collections**:
  - `upsertOverlayStep(steps, incoming, maxSteps = 80)`: merges by `id` (shallow-merging `subagent`), clears `error`/`errorDetail` cleanly on `confirmed | succeeded | completed`, caps length at `maxSteps`.
  - `mergeOverlayStepNotes(existing, incoming, maxNotes = 80)` & `didOverlayStepNotesAdvance(existing, incoming)`.
  - `upsertOverlayUiBlocks(blocks, incoming, maxBlocks = 12)`.
  - `mergeOverlaySteeredInputs(base, overlay)` & `parseOverlaySteerInput(payload, seq, nowMs)`.
  - `parseOverlayStep`, `parseOverlayStepNote`, `mapRawRunEventType`.
- **`[fromSeq, toSeq]` Segment Reconciliation & Catch-Up**:
  - `trimStreamSegmentsAfterAuthSeq`, `reconcileTextSegment`, `applyDeltaSegment`.
  - Detects partial overlap (`fromSeq <= baselineSeq < seq`), marks `needsCatchUp: true` and tracks `catchUpTargetSeq`, holds live non-settled events during pending catch-up, and heals via `applyCatchUpEvents` (`runs.events` un-coalesced replay).
- **Retroactive Secret-Redaction Safe Settled Text & Snapshots**:
  - `applySettledOverlayText` replaces accumulated text whenever a non-stale `settled` payload supplies non-empty text (or `replace === true`), **even when shorter** than the prior streamed buffer, recording `textReplacedSeq` (defaulting to `(currentLastSeq ?? 0) + 1` when `incomingSeq` is omitted). `applySettledToOverlayMap` clears stale `textFromSeq`/`textLastSeq`/`textSegments` when replacing, and `pruneSettledRunOverlays` preserves settled overlays intact during the grace window without trimming against lagging non-terminal snapshots.
  - `applyDeltaSegment` bypasses overlap rejection whenever `replace === true` so full replacement frames apply cleanly.
  - `parseOverlayStep` inspects raw non-empty `status` before clearing `error`/`errorDetail` so non-standard failure statuses (`denied`, `cancelled`, `error`) retain error context even when `defaultStatus === 'confirmed'`.
  - Mobile `applyAuthoritativeRunSnapshot` ignores stale lower-seq snapshots (backfilling missing `trigger`/`startedAt` only), protects replaced/settled redacted text on equal `lastSeq`, and never wipes text on empty-text `stepNotes` snapshots.
- **Full Overlay Map Reducers**:
  - `applyStepNoteToOverlayMap`, `applyStatusToOverlayMap`, `applySettledToOverlayMap`, `applyRunEventToOverlayMap`, `applyCatchUpEvents`, `mergeRunWithOverlay`, `pruneSettledRunOverlays`.

Platform delegation:

- `src/renderer/features/bots/page/createRemoteRunOverlay.ts` delegates all pure reducer/reconciliation/pruning functions to `@tidehand/remote-protocol`, keeping only the SolidJS reactive hook wrappers (`createRemoteTopicRunOverlay`, `createRemoteBotRunOverlay`, `createRemoteGroupRunOverlay`, `createRemoteFlowRunOverlay`).
- `apps/mobile/src/features/bots/subagentStepMeta.ts` delegates `extractMobileSubagentMeta` to `parseSubagentStepMeta`.
- `apps/mobile/src/features/bots/run-event-reducer.ts` delegates delta `[fromSeq, toSeq]` reconciliation, overlap catch-up hold, settled redaction text replacement, bounded `steps`/`stepNotes`/`uiBlocks`, and `run.steer`/`steer_injected` handling to `@tidehand/remote-protocol`.
- `apps/mobile/src/features/bots/botChatStore.ts` triggers `catchUpRunInternal` when the reducer sets `needsCatchUp`, passes `isCatchUpReplay: true` during `runs.events` replay, and accepts shorter newer snapshots in `applyAuthoritativeRunSnapshot`.

### 2.3 Static Guard in `biome.json`

Add a Biome override enforcing `"correctness": { "noNodejsModules": "error" }` on client-shared workspace packages:

- `packages/composer-kit/src/**/*.{ts,tsx}`
- `packages/remote-protocol/src/**/*.{ts,tsx}`
- `packages/remote-client/src/**/*.{ts,tsx}`
- `packages/i18n/src/**/*.{ts,tsx}`
- `packages/avatar-kit/src/**/*.{ts,tsx}`
- `packages/telemetry/src/**/*.{ts,tsx}`
- Excluding Node-specific entrypoints (`packages/remote-protocol/src/crypto/node.ts`) and test files (`**/*.test.ts`, `**/*.test.tsx`).

---

## 3. Failure Handling & Edge Cases

- **Unloaded Remote ACL (`effectiveAcl === null`)**: All privileged and scoped predicates evaluate to `false`; UI hides mutation controls until `session.ready` delivers `effectiveAcl`.
- **Coalesced Delta Overlap / Mid-Range Snapshot Straddle**: Neither Desktop nor Mobile performs fuzzy suffix merging; both mark `needsCatchUp: true`, hold non-settled live events without advancing `lastSeq`, and replay exact un-coalesced `runs.events`.
- **Retroactive Secret Redaction on `delta` (`replace: true`), `settled`, or `runs.get`**: Shorter redacted text replaces longer unredacted text on both platforms whenever `seq >= lastSeq` (or `replace === true`).
- **Missing `batchId` in Subagent Step Payloads**: `parseSubagentStepMeta` falls back to `subagentId` so Mobile and Desktop both render subagent steps without silent drops.

---

## 4. Acceptance Criteria

1. `packages/remote-protocol/src/acl-eval.ts` and `packages/remote-protocol/src/run-overlay-reducer.ts` exist, contain zero Node/Electron/React Native/Solid imports, and are exported from `packages/remote-protocol/src/index.ts`.
2. Remote `acl === null` fails closed across all ACL predicates on both Desktop and Mobile; `isLocal: true` remains allowed for Desktop local workspaces; Mobile Demo Mode remains intact via its explicit owner `effectiveAcl`.
3. `canSwitchBotModel` enforces `session.ownerPrincipalId === acl.principalId` for non-owners on `chat_shared` sessions across both Desktop and Mobile (`EmbeddedBotChatView.tsx` passes `activeConversation`).
4. Both Desktop and Mobile handle `[fromSeq, toSeq]` overlaps/catch-up, retroactive secret-redaction shorter `settled` text, bounded `steps` (≤80) / `stepNotes` (≤80) / `uiBlocks` (≤12), `run.steer`/`steer_injected`, and missing subagent `batchId` identically.
5. `biome.json` enforces `correctness.noNodejsModules: "error"` on client-shared packages with zero lint errors.
6. Desktop and Mobile wrapper files shrink cleanly and pass `pnpm check:code-health`.
7. Unit tests in `packages/remote-protocol/src/acl-eval.test.ts` and `packages/remote-protocol/src/run-overlay-reducer.test.ts` plus full workspace suites (`pnpm lint`, `pnpm typecheck`, `pnpm check:code-health`, `pnpm test`, `pnpm test:ui`, `pnpm test:mobile`, `pnpm test:workers`, `pnpm build:desktop`, `pnpm build:server`) pass 100%.
