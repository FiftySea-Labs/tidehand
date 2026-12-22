# Family Sharing & Scoped Principal ACL Evolution

## 1. Background & Problem Statement

TideHand's Host ACL system (M18) establishes a strong **Default-Deny**, host-enforced security boundary between the **Host Owner** (`principalId: 'owner'`) and **Non-Owner Scoped Principals** (`family`, `viewer`, `custom`). However, a full codebase audit across `src/main/remote/acl/`, `src/main/domains/`, `src/renderer/features/settings/PrincipalAclDrawer.tsx`, and `apps/mobile/src/features/security/aclPermissions.ts` revealed three major product gaps for real-world household and close-collaborator usage:

1. **Backend-to-UI Capability Drift**: Four authorization controls already implemented in the main process and mobile client (`bots.canCreateDedicatedBot` / `maxDedicatedBots`, `capabilities.workspaceApplyUndo`, `capabilities.memoryAccess`, and `quota.monthlyUsdSoftCap`) are missing from Desktop's `PrincipalAclDrawer`, leaving Owners unable to configure them via UI.
2. **All-or-Nothing Friction in Everyday Family Use**:
   - All Skills (`skill_runtime`) are hidden from non-owners—even pure instruction-only Skills explicitly bound to a shared BOT.
   - Shared BOTs hold a single memory pool, forcing an impossible tradeoff between exposing Owner private memories (`memoryAccess: 'full'`) or making shared BOTs "amnesic" for family members (`dedicated_only`).
   - Family members cannot create personal reminders/schedules on their own dedicated BOTs or private sessions.
   - `family` and `custom` presets initialize identically, and onboarding multiple family members requires re-selecting every BOT/Flow/Project manually.
3. **Rigid Hard Locks for High-Trust Family Members (e.g., Partner / Co-Admin)**:
   - Several runtime capabilities—Sandboxed Shell, self-approving one's own L1 high-risk actions, virtual LAN / Tailscale direct endpoints (`overlayHints`), delegated Flow/Schedule/Project/Group management, remote host updates, and opt-in Unsandboxed Shell / `trusted` auto-approval—are hardcoded to Owner-only with no opt-in path, even when the Host Owner explicitly wants to grant specific capabilities to a trusted family member after a clear risk warning.

## 2. Reference Architecture & Open-Source Patterns

Before finalizing TideHand's design, we evaluated mature multi-principal access-control and sandboxing patterns:

- **IAM Permission Boundaries (AWS IAM / Tailscale Grants)**: Preserve an immutable **Non-Negotiable Safety Floor** (Tier D host-local boundary, Owner credentials/Vault, Owner personal profile, Default-Deny for newly created entities) while allowing explicit, auditable per-principal opt-ins above that floor.
- **Two-Tier Danger Zone Confirmation (GitHub / 1Password / Linear)**: Distinguish _bounded_ high-risk grants (Tier 1: single risk confirmation modal) from _isolation-breaking_ grants (Tier 2: crimson disclaimer + explicit acknowledgment checkbox) and strip all high-risk flags automatically whenever cloning a member's policy.
- **Multi-Tenant Agent Memory Partitioning (Mem0 / Zep)**: Scope memories by `(botId, ownerPrincipalId)` with an optional Owner-curated `visibility: 'shared'` flag so household facts can be shared without exposing private Owner memories.
- **OS-Enforced Process Containment (macOS Seatbelt via `process-sandbox.ts`)**: Leverage TideHand's existing `/usr/bin/sandbox-exec` engine (`macos-seatbelt`) to offer **Sandboxed Shell** safely before ever exposing **Unsandboxed Shell**.

## 3. Core Design Principles & Non-Negotiable Safety Floor

All new capabilities remain **Host-authoritative**, **Default-Deny**, and **Fail-Closed**. Even if a Host Owner enables every high-risk toggle for a non-owner principal, the following invariants **never** relax:

| Invariant                                                                                                                                                                                 | Enforcement Layer                                                           | Rationale                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier D Host-Local-Only Actions** (`remote.*` pairing/device/ACL management, `models.saveConnection` API keys, Vault secret CRUD, MCP server registration/OAuth, `channels.save/delete`) | `REMOTE_DENIED_DESKTOP_ACTIONS` (`action-contracts.ts`)                     | Unavailable remotely even to Owner devices; prevents stolen mobile device from taking over Host identity or ACLs.                                             |
| **Owner Personal Identity & Secrets** (`profile.get/save`, `userProfile` prompt injection, `vault_list`, `request_secret_handoff`, `vaultEnv` shell injection)                            | `rpc-policies.ts`, `run-lifecycle.ts`, `register-tools.ts`, `shell-tool.ts` | Family members never need Host API keys or Owner Vault secrets; injecting Owner's profile misidentifies the speaker to the model.                             |
| **Default-Deny on New Entities** (`bots/groups/flows/projects.defaultMode === 'none'`)                                                                                                    | `acl/store.ts`                                                              | Newly created Owner BOTs, Flows, Groups, or Projects never auto-leak to non-owners (except entities created by that member, which auto-grant to the creator). |
| **Cross-Principal Session/Run/Message Isolation**                                                                                                                                         | `rpc-policies.ts`, `rpc-policy-evaluators.ts`                               | Non-owners may never cancel, edit, delete, or approve another principal's Runs, private sessions, or messages.                                                |
| **L0 Remote Guardrails** (`workspacePath` binding, `grantPermanent`/`rememberRule`, macOS Keychain, runtime OAuth tokens, TideHand SQLite `dataRoot`)                                     | `guardrails.ts`, `shell-tool.ts`                                            | Prevents remote arbitrary host directory mounting, permanent rule smuggling, or internal DB tampering.                                                        |

## 4. Schema & Protocol Contracts

### 4.1 Role Presets & Type Extensions (`packages/remote-protocol/src/types.ts`)

```ts
export type PrincipalRolePreset = 'owner' | 'family' | 'collaborator' | 'viewer' | 'custom';

export type ApprovalAuthority =
  | 'owner_full'
  | 'self_including_high_risk'
  | 'low_risk_self_only'
  | 'delegate_to_owner'
  | 'none';

export type MemoryAccessMode = 'none' | 'dedicated_only' | 'member_isolated' | 'full';
export type SkillAccessMode = 'none' | 'bound_safe' | 'bound_all';
export type ShellAccessMode = 'none' | 'sandboxed' | 'unsandboxed';

export interface DelegatedEntityManagementGrants {
  flows?: boolean;
  schedules?: boolean;
  projects?: boolean;
  groups?: boolean;
}
```

### 4.2 `PrincipalAclPolicy` Additions (`src/main/remote/acl/types.ts`)

Add optional fields with **strict fail-closed defaults** so legacy persisted rows migrate seamlessly without widening any existing member's privileges:

```ts
flows: {
  defaultMode: FlowGrantMode;
  grants: Record<string, FlowGrantMode>;
  canToggleSchedules: boolean;
  canManagePersonalSchedules?: boolean; // default false
  maxPersonalSchedules?: number;        // default 10 (range 1..50)
};
capabilities: {
  approvalAuthority: ApprovalAuthority;
  workspaceBrowseAndDiff: boolean;
  workspaceApplyUndo: boolean;
  artifactDownload: boolean;
  attachmentUpload: boolean;
  canSelectBotModel: boolean;
  memoryAccess: MemoryAccessMode;
  allowHostMcpAndCua: boolean;
  // New fields (all fail closed when omitted on legacy rows):
  skillAccess?: SkillAccessMode;                        // legacy default: 'none'
  shellAccess?: ShellAccessMode;                        // default: 'none'
  allowTrustedMode?: boolean;                           // default: false
  allowOverlayDirect?: boolean;                         // default: false
  allowHostUpdates?: boolean;                           // default: false
  entityManagement?: DelegatedEntityManagementGrants;   // default: {}
};
```

### 4.3 Preset Baseline Matrix

| Field                                                                                                                                                                         | `viewer`          | `family` (Daily)                                 | `collaborator` (Close Partner) | `owner`                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------ | ------------------------------ | ----------------------------------- |
| Entity `defaultMode`                                                                                                                                                          | `none`            | `none`                                           | `none`                         | Full (`chat_shared`/`run`/`manage`) |
| `canCreateDedicatedBot`                                                                                                                                                       | `false`           | `false`                                          | `true` (max `3`)               | `true` (unlimited)                  |
| `canToggleSchedules`                                                                                                                                                          | `false`           | `false`                                          | `true`                         | `true`                              |
| `canManagePersonalSchedules`                                                                                                                                                  | `false`           | `false`                                          | `true` (max `10`)              | `true`                              |
| `approvalAuthority`                                                                                                                                                           | `none`            | `delegate_to_owner`                              | `low_risk_self_only`           | `owner_full`                        |
| `attachmentUpload` / `artifactDownload`                                                                                                                                       | `false` / `true`  | `true` / `true`                                  | `true` / `true`                | `true` / `true`                     |
| `canSelectBotModel`                                                                                                                                                           | `false`           | `false`                                          | `true`                         | `true`                              |
| `workspaceBrowseAndDiff` / `workspaceApplyUndo`                                                                                                                               | `false` / `false` | `false` / `false`                                | `true` / `true`                | `true` / `true`                     |
| `memoryAccess`                                                                                                                                                                | `none`            | `dedicated_only` (UI supports `member_isolated`) | `member_isolated`              | `full`                              |
| `skillAccess`                                                                                                                                                                 | `none`            | `bound_safe`                                     | `bound_safe`                   | `bound_all`                         |
| **All High-Risk Toggles** (`allowHostMcpAndCua`, `shellAccess`, `allowTrustedMode`, `allowOverlayDirect`, `allowHostUpdates`, `entityManagement`, `self_including_high_risk`) | **OFF**           | **OFF**                                          | **OFF**                        | Implicit Owner                      |

> **Backward Compatibility**: Existing `family` rows stored prior to this change retain their persisted `memoryAccess: 'dedicated_only'` and `skillAccess: undefined` (evaluated as `'none'`) until the Owner edits or upgrades them. Only newly created `family` / `collaborator` principals receive the new defaults.

### 4.4 `EffectiveAclView` Projection (`packages/remote-protocol/src/types.ts` & `src/main/remote/acl/grants.ts`)

Extend `EffectiveAclView.capabilities` so Desktop remote clients and Mobile clients gate UI accurately:

- `canApproveTools: 'full' | 'self_high_risk' | 'low_risk_only' | 'delegate_to_owner' | 'none'`
- `memoryAccess: MemoryAccessMode`
- `skillAccess: SkillAccessMode`
- `shellAccess: ShellAccessMode`
- `allowTrustedMode: boolean`
- `allowOverlayDirect: boolean`
- `allowHostUpdates: boolean`
- `canManagePersonalSchedules: boolean`
- `remainingPersonalScheduleSlots?: number`
- `canManageFlows: boolean` (`owner || policy.capabilities.entityManagement?.flows === true`)
- `canManageSchedules: boolean` (`owner || policy.capabilities.entityManagement?.schedules === true`)
- `canManageProjects: boolean` (`owner || policy.capabilities.entityManagement?.projects === true`)
- `canManageGroups: boolean` (`owner || policy.capabilities.entityManagement?.groups === true`)

### 4.5 `principalSecurityDigest` Update (`src/main/remote/acl/grants.ts`)

Include all new authorization-effective fields (`canManagePersonalSchedules`, `maxPersonalSchedules`, `skillAccess`, `shellAccess`, `allowTrustedMode`, `allowOverlayDirect`, `allowHostUpdates`, `entityManagement`) in `principalSecurityDigest(policy)`. Any revocation or modification immediately invalidates in-flight tool stamps (`TOOL_GRANT_CHANGED`) and pending approvals (`TOOL_POLICY_TIGHTENED`), while cosmetic renames (`displayName`) remain non-disruptive.

---

## 5. Detailed Functional Design (All 10 Capabilities)

### 5.1 P0 — UI Gap Alignment & Soft Quota Auto-Warning

1. **Dedicated BOT Creation (`bots.canCreateDedicatedBot` / `maxDedicatedBots`)**:
   - Add a switch in `PrincipalAclDrawer` under **BOT Access**: _"Allow creating personal dedicated BOTs"_.
   - When enabled, reveal an inline numeric slot selector (`default: 3`, `min: 1`, `max: 20`).
   - Update `PrincipalSavePayload` in `PrincipalAclDrawer.tsx` to send `{ grants, canCreateDedicatedBot, maxDedicatedBots }`.
   - Preserve existing backend guardrails in `entity-mutations.ts`: member-created BOTs are tagged `dedicatedPrincipalId = policy.id`, auto-granted `'dedicated'`, initialized with safe default sandbox (`bots.ensureDefaultWorkspace`), `permissionPolicy: 'ask'`, and `allowShell: false` (unless Owner later grants shell access).

2. **3-State Workspace Access (`workspaceBrowseAndDiff` + `workspaceApplyUndo`)**:
   - Replace the single _"Allow workspace browse & diff"_ switch with a 3-option control:
     - **Off**: `workspaceBrowseAndDiff: false, workspaceApplyUndo: false`
     - **Browse & Diff**: `workspaceBrowseAndDiff: true, workspaceApplyUndo: false`
     - **Browse & Undo own changes**: `workspaceBrowseAndDiff: true, workspaceApplyUndo: true`
   - When `workspaceApplyUndo: true`, the member can execute `turnChanges.applyAction` and `conversations.rewindCommit` strictly on change sets / sessions they own, still subject to `excludedSubdirs` and `immutableDirs` checks in `rpc-policy-evaluators.ts`.

3. **Explicit Memory Access Selector (`capabilities.memoryAccess`)**:
   - Add a 4-option selector in `PrincipalAclDrawer`:
     - **Off (`none`)**
     - **Dedicated BOTs only (`dedicated_only`)**
     - **Member-isolated + shared family facts (`member_isolated`)** _(Recommended default)_
     - **Full access on authorized BOTs (`full`)** — triggers Tier 1 warning confirmation modal because it exposes Owner's private memories on those authorized BOTs.

4. **Auto-Derived 80% Soft Quota Warning**:
   - Keep only `dailyTokenLimit` and `monthlyUsdHardCap` inputs in `PrincipalAclDrawer` (zero extra input clutter).
   - In `acl/store.ts` (`savePrincipal`): when `monthlyUsdHardCap > 0` and caller did not explicitly supply `monthlyUsdSoftCap`, compute `monthlyUsdSoftCap = Math.round(monthlyUsdHardCap * 0.8 * 100) / 100` automatically. Mobile and Desktop usage views display a calm warning progress state once 80% is reached before hitting `QUOTA_EXCEEDED`.

---

### 5.2 Safe Skills Tiered Allowlist (`capabilities.skillAccess`)

- **Runtime Capability (`src/main/capabilities/registry.ts` & `evaluate-run.ts`)**:
  - Replace `if (ctx.nonOwner || ctx.isGroupChannel) return blocked(...)` on `skill_runtime` with:
    - External IM group chats remain blocked.
    - Non-owner principals with `skillAccess === 'none'` remain blocked.
    - Non-owner principals with `skillAccess === 'bound_safe'` or `'bound_all'` mark `skill_runtime` ready with `skillAccess` propagated on `CapabilityEvaluationContext`.
- **Static Skill Safety Classifier (`src/main/domains/skills.ts`)**:
  - Introduce `classifySkillSafetyForNonOwner(skillRoot: string, skillId: string, isWorkspaceTrusted: boolean)`:
    - Inspect companion files via `listSkillCompanionFiles(skillRoot)`.
    - A skill is **`safe`** iff:
      1. It is NOT an untrusted workspace skill (`!isWorkspaceSkillId(skillId)`).
      2. It contains **zero** executable companion files: no `scripts/` subdirectory, no executable extensions (`.sh`, `.bash`, `.zsh`, `.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.rb`, `.pl`, `.php`, `.ps1`, `.bat`, `.cmd`, `.command`, `.scpt`, `.applescript`, `.exe`, `.bin`), and no POSIX executable bit (`mode & 0o111`).
    - Under `skillAccess === 'bound_safe'`: expose **only** skills explicitly bound to the target authorized executor (`bindings` table) that pass `safe`, plus capability-eligible System Skills. Never expose host-global unbound skills.
    - Under `skillAccess === 'bound_all'` (Tier 1 high-risk opt-in): expose all skills explicitly bound to the target authorized executor (including script-bearing managed skills and explicitly trusted workspace skills). Script execution still remains governed by `shellAccess` and tool approval policies.
- **Tool Registration (`src/main/domains/tools/register-tools.ts`)**:
  - For non-owners with `skillAccess !== 'none'`, register **only** read-only consumption tools (`read_skill`, `read_skill_file`), never `create_skill`, `update_skill`, `install_skill`, `propose_skill_learning`, `search_skill_registry`, or `bind_skill`.
- **UI & RPC Visibility**:
  - `skills.listForExecutor`: allow non-owners with `skillAccess !== 'none'` to read the filtered list of active skills bound to an authorized BOT (name + description only, stripping local host `path`/`root`). All other `SKILL_OWNER_RPC_ACTIONS` stay Owner-only.

---

### 5.3 Member-Isolated Memory & Shared Family Memory

- **Data Model (`src/main/domains/memory-model.ts`)**:
  - Extend `Memory`:

    ```ts
    ownerPrincipalId?: string;          // undefined or 'owner' => Host Owner; 'member:<id>' => scoped member
    visibility?: 'private' | 'shared';  // default 'private'; only Owner may set 'shared' on Owner rows
    ```
  - Helper `resolveMemoryOwner(mem)` returns `mem.ownerPrincipalId?.trim() || OWNER_PRINCIPAL_ID`.
- **Visibility & Mutation Rules (`src/main/remote/acl/grants.ts` & `src/main/domains/memory.ts`)**:

  | `memoryAccess`    | Readable Memories on Authorized BOT                                                           | Writable Memories                                         | Project Memory (`projects.memory.*`)                          |
  | ----------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
  | `none`            | None                                                                                          | None                                                      | None                                                          |
  | `dedicated_only`  | Dedicated BOTs only (member's rows + Owner rows on that dedicated BOT)                        | Dedicated BOTs only                                       | None                                                          |
  | `member_isolated` | Member's own rows (`ownerPrincipalId === policy.id`) + Owner's `visibility === 'shared'` rows | Member's own rows only (`ownerPrincipalId === policy.id`) | None (or read-only if Owner later adds shared flag)           |
  | `full`            | All rows on authorized BOT (including Owner private rows)                                     | Own rows + Owner rows on authorized BOT                   | Read-only (`projects.memory.list/get`, `project_memory_read`) |

- **Prompt & Snapshot Isolation (`src/main/domains/bots/run-lifecycle.ts`)**:
  - Filter `remembered.essentialItems` and `memory_search` / `memory_list` strictly by the effective policy's readable slice.
  - Budget isolation: enforce `ESSENTIAL_MEMORY_BUDGET_BYTES` (8 KiB) per `(botId, ownerPrincipalId)` so a family member's memories can never evict Owner essential memories.
  - Non-owner runs remain `sessionMode: 'new_ephemeral'` so they never pollute Owner's `memory_session_snapshots`.
  - `propose_memory` / `forget_memory` tools during a `member_isolated` run automatically stamp `ownerPrincipalId: policy.id, visibility: 'private'` and can only target/forget memories owned by `policy.id`.
  - `memory-step-redaction.ts`: in shared sessions (`chat_shared`), redact memory steps whose target memory row is not readable by the viewing principal.
- **Owner Desktop/Mobile UX for Shared Household Facts**:
  - In BOT Inspector → Memory list (Owner view only), add a lightweight subtle toggle/action **"Share with authorized members"** on individual Owner memories (`memory.setVisibility`, Owner-only RPC), showing a quiet `Shared` badge on shared items.

---

### 5.4 Personal Scoped Schedules (`flows.canManagePersonalSchedules`)

- **Data Model (`src/main/schedules/index.ts`)**:
  - Add `ownerPrincipalId?: string` (defaults to `'owner'`) to persisted `Schedule` records.
- **Creation & Mutation Constraints (`rpc-policies.ts` & `src/main/schedules/index.ts`)**:
  - Allowed when `policy.flows.canManagePersonalSchedules === true` (or `entityManagement.schedules === true` for broader authorized schedules).
  - For personal schedules (`!entityManagement?.schedules`):
    1. `mode === 'bot'`: target BOT must be writable (`dedicated` | `chat_isolated` | `chat_shared`); if `sessionId` is provided, it MUST be owned by `policy.id`; if omitted, auto-created schedule session is stamped `ownerPrincipalId: policy.id, visibility: 'private'`.
    2. `mode === 'flow'`: target Flow must have `'run'` grant; L0 directory input mutation check (`guardrails.ts`) still enforced.
    3. `channelDelivery`: strictly forbidden for non-owners (stripped/rejected with `ACL_FORBIDDEN`).
    4. `preRunGuard.mode === 'check_script'`: rejected unless member holds `shellAccess !== 'none'` and explicit confirmation.
    5. Quota cap: active personal schedules where `ownerPrincipalId === policy.id` cannot exceed `policy.flows.maxPersonalSchedules ?? 10` (`QUOTA_EXCEEDED`).
    6. Mutation/Deletion: member may only update/delete/toggle schedules where `schedule.ownerPrincipalId === policy.id` (unless `canToggleSchedules` permits toggling Owner's shared schedule).
- **Interactive BOT Tool Support (`src/main/capabilities/registry.ts` & `register-tools.ts`)**:
  - When `policy.flows.canManagePersonalSchedules === true` in a 1:1 interactive BOT run, enable `schedule_list`, `schedule_create`, `schedule_update`, `schedule_delete` scoped strictly to that principal's personal schedules.
- **Execution & Push Provenance**:
  - Scheduler attaches `origin.principalId = schedule.ownerPrincipalId` on every scheduled trigger so execution enforces that member's live ACL, quota, sandbox, and approval authority.
  - Push notifications (`src/main/remote/push.ts`) route personal schedule results strictly to `schedule.ownerPrincipalId` (Owner is not spammed with family members' personal reminders).
  - Owner retains full visibility and override control in Desktop Schedules list (labeled with the member's name) to pause or delete any member's personal schedule.

---

### 5.5 Presets Refinement & Copy-From-Member UX

- **Preset ChoiceGroup (`PrincipalAclDrawer.tsx`)**:
  - Update presets to: **Family** · **Collaborator** · **Read-Only** · **Custom**.
  - Switching preset updates non-high-risk defaults cleanly and **never silently enables any high-risk toggle** (switching down to `viewer` automatically resets all high-risk toggles to OFF).
- **Copy Permissions From Existing Member**:
  - Shown when creating a new member (`selectedPrincipalId === '__new__'`) and ≥1 non-owner principal exists.
  - Copies: `bots.grants`, `groups.grants`, `flows.grants`, `projects.grants`, `projects.scopes`, `bots.canCreateDedicatedBot`/`maxDedicatedBots`, `flows.canToggleSchedules`/`canManagePersonalSchedules`, non-high-risk `capabilities`, `notifications.receiveAuthorizedFlowResults`, and `quota`.
  - **Security Sanitization on Copy**: Always resets all high-risk capabilities (`allowHostMcpAndCua`, `shellAccess`, `allowTrustedMode`, `allowOverlayDirect`, `allowHostUpdates`, `entityManagement`) to OFF, caps `approvalAuthority` at `low_risk_self_only` (downgrading `self_including_high_risk` to `low_risk_self_only`), and caps `skillAccess` at `bound_safe` and `memoryAccess` at `member_isolated`. Display a brief toast noting high-risk permissions were not copied.

---

### 5.6 High-Risk Tier 1 & Tier 2 Opt-In Capabilities (Default-Off + Warning Confirmation)

#### Unified Confirmation & Audit Contract

| Tier                            | Triggered Capabilities                                                                                                                                                                                                | Confirmation UX (Desktop L3 Modal, `18px` radius, `2px` crimson left rule)                                                                                                                                                                                                                            | Audit Event                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Tier 1 (Bounded High-Risk)**  | `shellAccess: 'sandboxed'`, `approvalAuthority: 'self_including_high_risk'`, `allowOverlayDirect`, `allowHostUpdates`, `entityManagement.*`, `allowHostMcpAndCua`, `skillAccess: 'bound_all'`, `memoryAccess: 'full'` | Explicit risk bullet list explaining exact scope & boundaries + neutral inverse CTA (`Enable` / `Cancel`). Toggling OFF needs no modal.                                                                                                                                                               | `acl.high_risk_granted` (`tier: 1`, `capability`, `principalId`, `principalName`) |
| **Tier 2 (Isolation-Breaking)** | `shellAccess: 'unsandboxed'`, `allowTrustedMode: true`                                                                                                                                                                | Prominent crimson risk banner explaining that OS-level isolation / directory exclusions / hidden BOT separation can be bypassed, plus recommendation to assign **Owner** instead if fully trusted, **mandatory unchecked acknowledgment checkbox**, and semantic danger CTA (`I understand, enable`). | `acl.high_risk_granted` (`tier: 2`, `capability`, `principalId`, `principalName`) |

#### Per-Capability Enforcement Details

1. **Sandboxed Shell (`shellAccess: 'sandboxed'`)** _(Tier 1)_:
   - `evaluate-run.ts`: `allowShell = !isReadOnlyRun && !isGroupChannel && isShellAllowed(kind, entity) && (!nonOwner || principalPolicy?.capabilities.shellAccess === 'sandboxed' || principalPolicy?.capabilities.shellAccess === 'unsandboxed')`.
   - `shell-tool.ts`: when `nonOwner && principalPolicy.capabilities.shellAccess === 'sandboxed'`:
     - Require `plan.sandboxed === true && plan.engine === 'macos-seatbelt'` (fail closed with `SHELL_SANDBOX_REQUIRED` if Seatbelt is unavailable on host OS).
     - Pass `workspacePath`, `immutableDirs`, `excludedSubdirs`, `dataRoot` into `wrapWithProcessSandbox(...)`.
     - Keep `vaultEnv` strictly blocked (`VAULT_ACCESS_DENIED`).
     - Keep `allowNetwork: true` and dangerous commands gated by approval (never auto-bypassed unless `allowTrustedMode` is also enabled).

2. **Unsandboxed Shell (`shellAccess: 'unsandboxed'`)** _(Tier 2)_:
   - `shell-tool.ts`: when `nonOwner && principalPolicy.capabilities.shellAccess === 'unsandboxed'`, skips Seatbelt wrapping (when `allowTrustedMode` or approved unsandboxed execution applies) while **still enforcing** TideHand's zero-floor checks: macOS Keychain block, `RUNTIME_TOKEN_SHELL_RE` block, `shellReferencesDataRoot` block, and `vaultEnv` block.
   - `guardrails.ts` & `entity-mutations.ts`: if `shellAccess !== 'none'` AND `entityManagement` allows BOT/Flow mutation, non-owners still cannot smuggle `workspacePath` (L0).

3. **Self-Approve Own High-Risk Operations (`approvalAuthority: 'self_including_high_risk'`)** _(Tier 1)_:
   - `grants.ts` (`canApproveAttention`): returns `true` for `approvalAuthority === 'self_including_high_risk'` EXCEPT when `record.details?.hostOwnedConfirmation === true`.
   - `rpc-policies.ts` (`evalAttentionRespond`):
     - Enforces `isOwnRun` (`resolveRunPrincipalId(run) === policy.id`) — never approves Owner's or another member's run.
     - Continues blocking `updatedInput`, `permissionUpdates`, `rememberRule`, `rememberForSession`.
   - `guardrails.ts`: continues requiring `confirmedHighRisk: true` on L1 high-risk approvals (mobile/remote desktop renders the high-risk confirmation prompt; lock-screen quick approve remains disabled).
   - `push.ts`: routes own high-risk approval notifications to the initiating member's devices as well as Owner's inbox audit visibility.

4. **Virtual LAN / Overlay Direct Connection (`capabilities.allowOverlayDirect`)** _(Tier 1)_:
   - `gateway.ts`: replace `isOwnerPolicy(policy)` check on `liveOverlayHints` with `isOwnerPolicy(policy) || policy.capabilities.allowOverlayDirect === true`.
   - When revoked via `savePrincipal`, `notifyAclChanged` pushes updated `effectiveAcl` + empty `overlayHints` so clients drop overlay routes and fall back to LAN/Relay.

5. **Delegated Entity Management (`capabilities.entityManagement`) & Host Updates (`capabilities.allowHostUpdates`)** _(Tier 1)_:
   - `entityManagement.flows`: unlocks `remote.flowSave`, `remote.flowArchive`, `remote.flowRestore`, `remote.flowDelete`, `flows.setPaused`, `flows.saveLayout`, `flows.applyOps`, `flows.rollbackVersion`, `flows.builder.*`, `flows.retrospective.*`, `flows.templates`, `flows.exportFile`, `flows.importFile`, `flowGroups.*` **strictly scoped to authorized Flows** (newly created Flows auto-grant `'run'` to `policy.id`). L0 directory binding checks remain active.
   - `entityManagement.schedules`: unlocks `remote.scheduleSave`, `remote.scheduleDelete`, `schedules.readiness` **strictly scoped to schedules targeting authorized BOTs/Flows**, still blocking `channelDelivery` and directory input smuggling.
   - `entityManagement.projects`: removes the non-owner `'manage'` filter in `store.ts` and `grants.ts` so Owner can assign `manage` mode on specific projects; unlocks `projects.update`, `projects.archive`, `projects.linkEntity`/`unlinkEntity` (only with entities the member can access), `projects.automations.approve`, `projects.memory.put/delete/proposals.*`, `projects.files.togglePin`, `projects.index.rebuild` on those `manage`-granted projects. **Still permanently Owner-only**: `projects.create` (arbitrary host folder), `projects.delete`, `projects.hostDirs.list/create`, `projects.sharing.list/update`.
   - `entityManagement.groups`: unlocks `groupChats.save`, `groupChats.updateMembers`, `groupChats.archive`, `groupChats.restore`, `groupChats.deletePreview`, `groupChats.delete`, `groupChats.createFromBot` strictly scoped to authorized Group Chats and member BOTs the principal is authorized to read/write (Confused-Deputy defense preserved).
   - `allowHostUpdates`: unlocks `hostUpdates.getState`, `hostUpdates.check`, `hostUpdates.download`, `hostUpdates.install`, `hostUpdates.cancelPendingRestart`, and read-only `settings.getOverview` (redacting local disk paths & provider secrets).

6. **Trusted Auto-Approval Mode (`capabilities.allowTrustedMode`)** _(Tier 2)_:
   - Update `isTrustedOwnerBypass` in `src/main/policy/trusted-policy.ts` (keep backward-compatible wrapper or add optional `allowNonOwnerTrusted?: boolean`):

     ```ts
     export function isTrustedAutoApprovalAllowed(
       policy: ExecutorPermissionPolicy,
       context: {
         isGroupChannel: boolean;
         nonOwnerRun: boolean;
         isNativeGroupChat?: boolean;
         allowNonOwnerTrusted?: boolean;
       },
     ): boolean {
       if (policy !== 'trusted') return false;
       if (context.isGroupChannel || context.isNativeGroupChat === true) return false;
       if (context.nonOwnerRun && context.allowNonOwnerTrusted !== true) return false;
       return true;
     }
     ```
   - `workspace-scope.ts`: when `isNonOwner && principalPolicy?.capabilities.allowTrustedMode === true` on an authorized BOT/Flow whose `permissionPolicy === 'trusted'`, allow `policy` to remain `'trusted'` (still enforcing `excludedSubdirs`, `immutableDirs`, and no unauthorized `secondaryWorkspaces`).
   - Coupling safety: `allowTrustedMode: true` does **NOT** implicitly grant `shellAccess` or bypass `macos-seatbelt`. Shell behavior continues to follow `capabilities.shellAccess` independently.
   - Safety floor (`TRUSTED_SAFETY_FLOOR_CATEGORIES = ['privilege_escalation']`) stays non-bypassable.

---

## 6. Desktop & Mobile UI / Interaction Design

Follows `AGENTS.md` (zero nested boxes, 1px hairlines, L3 elevated modal strictly for decisions, neutral inverse CTA for Tier 1 confirm, semantic danger CTA strictly for Tier 2 confirm):

### 6.1 Desktop `PrincipalAclDrawer` Layout

1. **Identity & Preset**: Assigned member selector, display name, Role Preset (`Family` / `Collaborator` / `Read-Only` / `Custom`), and conditional _"Copy permissions from…"_ action (new members only).
2. **Authorized Entities** (unchanged clean lists with hairline rows): BOTs (+ _"Allow creating personal dedicated BOTs"_ & max slots), Group Chats, Flows, Projects (+ conversation isolation & excluded subdirs).
3. **Standard Capabilities**:
   - Tool Approval (`Owner approves` / `Low-risk self` / `Own high-risk self` [Tier 1 confirm] / `Disabled`) with a concise 1-line boundary description.
   - Workspace Access (`Off` / `Browse & Diff` / `Browse & Undo own changes`).
   - Memory Access (`Off` / `Dedicated BOTs` / `Member-isolated` / `Full` [Tier 1 confirm]).
   - Skills Access (`Off` / `Bound safe skills` / `All bound skills` [Tier 1 confirm]).
   - Standard switches: Attachment Upload, Artifact Download, Switch Models, Toggle Shared Schedules, Create Personal Schedules (+ max slots), Notify on Flow Results.
4. **Usage Quota**: Daily Token Limit + Monthly USD Hard Cap (with quiet hint _"Auto-warns at 80%"_).
5. **Advanced & High-Risk Permissions** (collapsed by default via `grid-template-rows: 0fr <-> 1fr` when all items are OFF; auto-expanded with a subtle count dot if any is ON):
   - Shell Execution (`Off` / `Sandboxed Shell` [Tier 1] / `Unsandboxed Shell` [Tier 2])
   - Trusted Auto-Approval Mode (`allowTrustedMode`, Tier 2)
   - Host Global MCP, Browser & Computer Use (`allowHostMcpAndCua`, Tier 1)
   - Virtual LAN / Overlay Direct (`allowOverlayDirect`, Tier 1)
   - Delegated Entity Management (`Flows`, `Schedules`, `Projects`, `Groups`, Tier 1)
   - Remote Host Updates & Restart (`allowHostUpdates`, Tier 1)

### 6.2 Client Gate Alignment (Mobile & Remote Desktop)

- Update `apps/mobile/src/features/security/aclPermissions.ts`, `apps/mobile/src/features/projects/projectLayoutAndAcl.ts`, `apps/mobile/src/features/settings/sections/HostSectionContent.tsx`, and `src/renderer/app/remote-privilege-gates.ts` to read the new `EffectiveAclView.capabilities` fields (`canApproveTools === 'self_high_risk'`, `canManagePersonalSchedules`, `canManageFlows/Schedules/Projects/Groups`, `allowHostUpdates`, `skillAccess`, `shellAccess`, `allowTrustedMode`).
- Update `HostSectionContent.tsx` permission summary pills so members clearly see their active capabilities (e.g., `Personal memory`, `Safe skills`, `Sandboxed shell`, `Own high-risk approvals`, `Host updates`).
- Improve error copy in `formatRemoteErrorMessage` for `SHELL_SANDBOX_REQUIRED`, `PERSONAL_SCHEDULE_LIMIT_EXCEEDED`, and `ACL_FORBIDDEN` capability hints.

---

## 7. Failure Handling, Edge Cases & Security Verification

| Edge Case / Failure Mode                                                                      | Expected Behavior                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Legacy `remote_principals` row missing new fields                                             | Fail closed: `skillAccess='none'`, `shellAccess='none'`, `allowTrustedMode=false`, `allowOverlayDirect=false`, `allowHostUpdates=false`, `entityManagement={}`, `canManagePersonalSchedules=false`.                   |
| Host runs on non-macOS or `/usr/bin/sandbox-exec` unavailable while `shellAccess='sandboxed'` | `prepareShellExecution` refuses execution with `SHELL_SANDBOX_REQUIRED`; never silently downgrades to unsandboxed execution.                                                                                          |
| Owner revokes a high-risk toggle mid-run                                                      | `savePrincipal` bumps `version` & `principalSecurityDigest`, pushes `acl.changed`, immediately trips `TOOL_GRANT_CHANGED (principal_acl_changed)` on next tool call and `TOOL_POLICY_TIGHTENED` on pending approvals. |
| Owner revokes `allowOverlayDirect` while connected over Tailscale                             | `notifyAclChanged` clears `overlayHints` and triggers route re-evaluation / reconnect over LAN or Relay.                                                                                                              |
| Member creates a BOT / Flow / Personal Schedule, then Owner revokes creation capability       | Existing member-owned items remain readable/managed according to their explicit grants (or Owner can archive/delete them), while creating new ones fails with `ACL_FORBIDDEN`.                                        |
| Copying permissions from a member who has `unsandboxed` Shell or `allowTrustedMode`           | Copy helper strips all Tier 1 & Tier 2 high-risk capabilities and shows a toast; Owner must confirm each high-risk capability explicitly per member.                                                                  |
| Older Mobile/Desktop client connects to upgraded Host                                         | `EffectiveAclView` additions are purely additive optional properties; older clients ignore unknown fields safely while Host enforces the authoritative ACL.                                                           |
| Upgraded Mobile/Desktop client connects to older Host                                         | Missing fields on `EffectiveAclView` fail closed to `false` / `'none'`.                                                                                                                                               |

---

## 8. Phased Rollout Plan

To keep changes modular, reviewable, and safely verifiable, implementation is divided into 4 sequential phases:

1. **Phase 1 — P0 UI Parity, Presets & Copy-Member**:
   - Protocol & ACL store updates (`collaborator` preset, auto 80% `monthlyUsdSoftCap`, `EffectiveAclView` additive fields).
   - Desktop `PrincipalAclDrawer` updates (Dedicated BOT creation/slots, 3-state Workspace Access, `memoryAccess` selector, `collaborator` preset, Copy-from-member with high-risk stripping).
   - Mobile/Remote Desktop gate alignment & unit tests.
2. **Phase 2 — P1 Safe Skills, Member-Isolated Memory & Personal Schedules**:
   - `skillAccess` static safety classifier & runtime/RPC wiring.
   - `Memory.ownerPrincipalId` + `visibility: 'shared'` + per-principal budget/snapshot isolation + Owner share toggle UI.
   - `Schedule.ownerPrincipalId` + `canManagePersonalSchedules` + scheduler provenance/quota/push routing.
3. **Phase 3 — High-Risk Tier 1 Opt-In Capabilities + Unified Confirmation Modal**:
   - L3 High-Risk Confirmation Modal + `acl.high_risk_granted` audit events + collapsible Advanced section in `PrincipalAclDrawer`.
   - `shellAccess: 'sandboxed'` (Seatbelt verified), `approvalAuthority: 'self_including_high_risk'`, `allowOverlayDirect`, `allowHostUpdates`, and scoped `entityManagement` (`flows`/`schedules`/`projects`/`groups`).
4. **Phase 4 — High-Risk Tier 2 Opt-In Capabilities + System Skills & Catalog Sync**:
   - `shellAccess: 'unsandboxed'` & `allowTrustedMode` (Tier 2 crimson disclaimer + acknowledgment checkbox).
   - Update built-in System Skills (`resources/system-skills/` + monotonic `_versions/*.md`) and `src/main/capabilities/product-catalog.ts`, and verify `pnpm check:system-skills`.

---

## 9. Acceptance Criteria

1. **P0 UI Parity**: From Desktop `Settings -> Remote -> Permissions`, Owner can configure Dedicated BOT creation & max slots, 3-state Workspace Access (`Off` / `Browse & Diff` / `Browse & Undo own changes`), `memoryAccess`, `collaborator` preset, and copy permissions from an existing member (with high-risk flags stripped). Setting `monthlyUsdHardCap` auto-derives an 80% `monthlyUsdSoftCap` unless explicitly overridden.
2. **Safe Skills**: Under `skillAccess: 'bound_safe'`, non-owners can consume instruction-only skills explicitly bound to an authorized BOT, while script-bearing skills, untrusted workspace skills, unbound host skills, and skill mutation tools remain blocked. Under `bound_all` (after Tier 1 confirm), script-bearing bound skills become readable while still obeying `shellAccess` and approvals.
3. **Member-Isolated Memory**: Under `memoryAccess: 'member_isolated'`, two members chatting with the same shared BOT maintain completely isolated personal memories, cannot read Owner private memories, and can read Owner memories explicitly marked `visibility: 'shared'`. Member writes never evict Owner essential memories.
4. **Personal Schedules**: Under `canManagePersonalSchedules: true`, a member can create/edit/delete/run personal schedules on their dedicated BOT or private session up to `maxPersonalSchedules`, executed with `origin.principalId === policy.id` and pushing results only to that member; `channelDelivery` and `check_script` remain blocked.
5. **High-Risk Tier 1 & Tier 2 Confirmations & Audits**: Every high-risk capability defaults to OFF across all non-owner presets, requires L3 modal confirmation (plus explicit acknowledgment checkbox for Tier 2 `unsandboxed` Shell and `allowTrustedMode`), logs an `acl.high_risk_granted` audit entry, and immediately updates `principalSecurityDigest`.
6. **Sandboxed vs Unsandboxed Shell & Trusted Mode**: `shellAccess: 'sandboxed'` runs strictly inside verified `macos-seatbelt` honoring `excludedSubdirs`/`immutableDirs`/`dataRoot` isolation and fails closed if Seatbelt is unavailable; `allowTrustedMode: true` enables `trusted` auto-approval without implicitly disabling the Shell sandbox; Keychain, OAuth tokens, SQLite `dataRoot`, and Vault env injection stay blocked in all modes.
7. **Overlay Direct, Entity Management & Host Updates**: `allowOverlayDirect` controls `overlayHints` emission; `entityManagement` scopes mutations strictly to authorized entities without breaking L0 `workspacePath` or Confused-Deputy invariants; `allowHostUpdates` unlocks `hostUpdates.*` for that member.
8. **Permanent Floor & Completeness**: `acl-completeness.test.ts`, `acl-ratchet.test.ts`, `remote-acl-hardening.test.ts`, `pnpm check`, and `pnpm check:system-skills` all pass with 100% RPC ACL policy coverage and zero Tier D regressions.
