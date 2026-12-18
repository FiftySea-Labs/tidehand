# Remote Shared BOT Model Setup Banner & Desktop ACL Gate Alignment

## Background & Root Cause

When a Desktop client connects over Relay/LAN to a remote host as a non-owner (Scoped Member) and opens a shared BOT, the chat transcript permanently displays the cold-start model setup banner ("Connect an AI model provider to start chatting with your BOTs. Configure model >"), even while the remote host has active models and the BOT replies normally.

Root causes identified:

1. **ACL-scrubbed `models.list` misclassified as unconfigured host**:
   - On the remote host, `src/main/remote/acl/result-filters.ts` intentionally scrubs `connections` and `routes` to `[]` for non-owners so owner provider names, credentials, and subscription quotas are never exposed.
   - `BotPage.tsx` computed `needsModelSetup` solely via `dir.connections.length === 0`, which is unconditionally `true` for every non-owner remote session.
2. **Offline fallback false positives**:
   - `src/main/desktop/host-router.ts` returns `{ connections: [], models: [], routes: [] }` with `offlineFallback: true` while a remote host is offline/reconnecting, which can also flash the empty-provider banner for a remote owner.
3. **Dead-end `settings/models` links in remote mode**:
   - Provider configuration RPCs (`models.saveConnection`, `models.testConnection`, etc.) are host-local only (`RemoteLockBox` blocks all mutations remotely). Linking remote users to `settings/models` from the cold-start banner—or linking non-owners from turn error cards—leads to an empty or locked dead end.
4. **Desktop Composer & Inspector missing Scoped Member ACL gates**:
   - `ComposerModelControl` did not check `effectiveAcl.capabilities.canSelectBotModel` (unlike Mobile's `canSwitchBotModel`).
   - Even when a Scoped Member _is_ granted `canSelectBotModel: true`, Desktop's `ModelPicker`, `modelLabel`, `isSelectionUnavailable`, and `isStepCommittedSelection` assumed non-empty `directory.connections`, rendering an empty picker and misclassifying active selections as unavailable.
   - `PermissionPolicyPill` and Inspector `PermissionPolicySection` / `ModelSelectionRow` allowed non-owners on shared BOTs to open mutable menus; downgrading from `trusted` bypassed the privilege-elevation guard and failed with raw `ACL_FORBIDDEN`.

## Design & Contracts

### 1. Non-Owner `models.list` Scrub Indicator (Zero-Leakage)

- In `src/main/remote/acl/result-filters.ts` (`'models.list'`):
  - Continue returning `connections: []` and `routes: []` for non-owners (no provider names, counts, credentials, or quotas exposed).
  - Add `connectionsScrubbed: true` to the filtered non-owner payload.
- In `src/main/remote/projector.ts` (`'models.list'`):
  - Preserve `connectionsScrubbed: true` when present on the incoming object.
- In `src/renderer/features/settings/model-types.ts`:
  - Add optional `connectionsScrubbed?: boolean` to `ModelDirectory`.
  - Add optional `modelId?: string` and `streamingMode?: 'token' | 'step-committed'` to `ModelChoice` (already projected by M18 ACL filter for step-committed runtimes).

### 2. Offline Fallback Awareness on `createHostQuery`

- In `src/renderer/app/host.ts`:
  - Track `offlineFallback?: boolean` on `HostQueryState`, propagated through `reconcileHostQueryResponse` and SWR cache hydration (`cached.fromOfflineDisk`).
  - Expose `offlineFallback: () => boolean` on the query handle returned by `createHostQuery`.

### 3. Model Setup Banner Resolution (`resolveBotModelSetupBannerMode`)

Introduce a pure helper `resolveBotModelSetupBannerMode({ directory, isRemote, activeHost, canManage, offlineFallback })` returning `'none' | 'local' | 'remote_owner'`:

| Context                                    | Condition                                                                          | Result                                                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Loading / no directory                     | `!directory`                                                                       | `'none'`                                                                                                       |
| Remote non-owner (Scoped Member)           | `isRemote && !canManage`                                                           | `'none'` (never show host provider setup banner)                                                               |
| Remote ACL-scrubbed payload                | `directory.connectionsScrubbed === true`                                           | `'none'`                                                                                                       |
| Remote degraded / offline                  | `isRemote && (offlineFallback \|\| activeHost?.connectionState.kind !== 'online')` | `'none'`                                                                                                       |
| Remote owner, online, 0 active connections | `isRemote && canManage && activeConnections.length === 0`                          | `'remote_owner'` (calm read-only notice instructing setup on host desktop; no dead-end `settings/models` link) |
| Local desktop, 0 active connections        | `!isRemote && activeConnections.length === 0`                                      | `'local'` (existing setup notice with `settings/models` link)                                                  |
| Active connections present                 | `activeConnections.length > 0`                                                     | `'none'`                                                                                                       |

Active connection definition: `!c.removed && !c.disconnected && c.enabled !== false`.

### 4. Desktop Remote Privilege Gates (`remote-privilege-gates.ts`)

Add pure, unit-tested helpers mirroring `apps/mobile/src/features/security/aclPermissions.ts` and server-side `rpc-policies.ts`:

- **`canSwitchBotModelForHost(host, bot, session)`**:
  - Local (`!host`): `true`.
  - Remote: `false` if `!host.effectiveAcl` (strict fail-closed); `true` if `isOwner`; otherwise requires writable bot grant (`chat_isolated` | `chat_shared` | `dedicated`), `capabilities.canSelectBotModel === true`, AND when viewing a persisted `session`, `(session.ownerPrincipalId || 'owner') === acl.principalId` (matching server-side `SESSION_OWNER_REQUIRED`).
- **`canEditBotConfigForHost(host, bot)`**:
  - Local (`!host`): `true`.
  - Remote: `false` if `!host.effectiveAcl` (strict fail-closed); `true` if `isOwner`; otherwise requires writable bot grant AND `Boolean(bot?.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId)`.
- **`canEditBotDefaultModelForHost(host, bot)`**:
  - Local (`!host`): `true`.
  - Remote: `canEditBotConfigForHost(host, bot) && canSwitchBotModelForHost(host, bot)`.
- **`canEditFlowConfigForHost(host)`**:
  - Local (`!host`): `true`.
  - Remote: `host.effectiveAcl?.isOwner === true`.
- **`canSelectFlowRunModelForHost(host, flowId)`**:
  - Local (`!host`): `true`.
  - Remote: `false` if `!host.effectiveAcl`; `true` if `isOwner`; otherwise requires `flowModes[flowId] === 'run'` and `capabilities.canSelectBotModel === true`.
- **`canConfigureHostModelsForHost(host)`**:
  - Local (`!host`): `true`.
  - Remote: `host.effectiveAcl?.isOwner === true`.

### 5. Composer, ModelPicker, Inspector, Flow Launch, and Error Recovery Alignment

- **`ComposerModelControl`**:
  - Gate model switching with `canSwitchBotModelForHost(remote.activeHost(), props.bot, props.session)` and promotion-to-default with `canEditBotDefaultModelForHost(remote.activeHost(), props.bot)`.
  - When promoting a session model to BOT default over remote, omit projected `name`/`role` fields so host instructions with redacted paths are never overwritten.
  - When read-only (`!canSwitchModel`), render a calm non-interactive pill (no chevron, no click/modal, no reset `×` button) and never flag a read-only override unavailable against an ACL-scrubbed catalog.
  - Hide `openSmartRoutingSettings` link when `!canConfigureHostModelsForHost(remote.activeHost())`.
  - Update `isSelectionUnavailable` to support ACL-scrubbed catalogs (`connections.length === 0 && (connectionsScrubbed || models.length > 0)`) by validating against `models` rather than falsely failing on missing `connections`.
- **`ModelPicker` & `modelLabel`**:
  - `modelLabel`: match `model.id === selection.modelId || model.modelId === selection.modelId`; when `connection` is scrubbed, display `model?.name || selection.modelId` cleanly instead of dropping the model display name.
  - When `directory.connections.length === 0 && directory.models.length > 0` (ACL-scrubbed remote member with `canSelectBotModel: true`), synthesize a single selectable source group from active compatible `directory.models` so the member can pick a session override model without seeing an empty picker, and hide source-specific toggles (`Specify source` / `Hidden models`) in scrubbed mode.
  - Fix `unavailable()` to validate scrubbed direct selections against `directory.models`.
  - Suppress local-only favorite star toggles and `models.recordRecent` RPCs in remote mode.
- **`isStepCommittedSelection` (`bot-page-actions.ts`)**:
  - Fall back to `model.streamingMode === 'step-committed'` when `dir.connections` does not contain the connection (ACL-scrubbed non-owner responses already forward `streamingMode`).
- **`PermissionPolicyPill`, Inspector Controls, and `FlowStartModal`**:
  - Gate `PermissionPolicyPill` interactivity (and confirmation modal visibility / commit) with `canEditBotConfigForHost(remote.activeHost(), props.bot)` so shared BOT members see the active policy as a calm read-only pill without a broken dropdown.
  - Pass `readOnly` to `ModelSelectionRow` and `PermissionPolicySection` in `BotInspector` (via `canEditBotDefaultModelForHost` / `canEditBotConfigForHost`) and `FlowInspector` (via `canEditFlowConfigForHost`).
  - Gate `FlowStartModal` per-run model override section and payload submission with `canSelectFlowRunModelForHost(remote.activeHost(), props.flow.id)`.
- **`models.list` Non-Owner Session Override Display (`result-filters.ts`)**:
  - When `canSelectBotModel === false`, include readable sessions' `modelOverride.modelId` alongside authorized BOTs' `selection.modelId` in `usedModelIds` so read-only session overrides display human-readable model names.
- **Offline Fallback Error Preservation (`host.ts`)**:
  - Preserve `offlineFallback: true` in `reconcileHostQueryError` whenever transient refetch failures retain degraded offline data.
- **Error Recovery Links (`ChatTurnErrorCard` & `ErrorNotice`)**:
  - Hide `settings/models` navigation links when `!canConfigureHostModelsForHost(remote.activeHost())`.

## Failure Handling & Safety

- Zero relaxation of server-side ACL: `models.list` never exposes owner connection names, credentials, routes, or quotas to non-owners.
- Fail-closed defaults: if `host` is remote and `effectiveAcl` is absent, all privilege helpers return `false`, and the cold-start banner stays hidden (`'none'`).
- Backward compatibility: older remote hosts that do not emit `connectionsScrubbed: true` are still handled cleanly because `isRemote && !canManage` already suppresses the banner and `ModelPicker` detects `connections.length === 0 && models.length > 0`.

## Acceptance Criteria

1. In Relay/LAN remote mode as a Scoped Member viewing a shared BOT, `.cold-start-banner` is never rendered, even when `models.list` returns `connections: []` (and even when `models: []`).
2. In remote mode as an Owner while offline/reconnecting (`offlineFallback: true` or `connectionState.kind !== 'online'`), `.cold-start-banner` is never falsely rendered; when online with 0 active host connections, a calm read-only remote notice renders without a dead-end `settings/models` link.
3. In local mode, `.cold-start-banner` continues to render with the `settings/models` link when 0 active enabled connections exist, and hides as soon as ≥1 active connection exists.
4. For a Scoped Member with `canSelectBotModel: false`, the bottom composer model pill and Inspector model row are read-only (no chevron/picker); with `canSelectBotModel: true`, `ModelPicker` lists the ACL-filtered models even when `connections: []` and does not mark active selections unavailable.
5. For a Scoped Member on a shared BOT, `PermissionPolicyPill` and Inspector `PermissionPolicySection` are read-only and never trigger `ACL_FORBIDDEN`.
6. Unit tests cover backend `models.list` ACL/projection, `resolveBotModelSetupBannerMode`, `remote-privilege-gates`, `ModelPicker` / `modelLabel` / `isSelectionUnavailable` / `isStepCommittedSelection`, and `reconcileHostQueryResponse` `offlineFallback` tracking.
