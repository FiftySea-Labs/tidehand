# Principal Security Stamp Isolation & `TOOL_GRANT_CHANGED` Diagnostics

## Background

Production forensics on TideHand Desktop `v0.1.11` (`darwin-arm64`) uncovered why a long-running owner 1:1 conversation that had just created a new BOT and installed two local Skills failed on its next step (`schedule_create` for the newly created BOT) and then failed every subsequent tool call in the same turn (`schedule_list`, `list_bots`, `request_mcp_setup`, and even `render_interactive_card`) with `TOOL_GRANT_CHANGED`:

1. **Mid-run security stamp hashed raw principal record `version` instead of authorization-effective fields (`src/main/domains/tools/security-stamps.ts`)**:
   - `coreGrantStamp(run)` computed `digest([policy ? [policy.id, policy.version] : null])` from `resolveRunPolicy(run)` (which resolves `remote_principals['owner']` for owner runs).
   - Editing the owner's display name in **Settings → General → About Me** (`profile.save` → `syncOwnerPrincipalDisplayName()` in `src/main/domains/user-profile.ts`) or renaming the owner principal in **Remote Access** (`remote.savePrincipal` in `src/main/remote/acl/store.ts`) increments `remote_principals['owner'].version`, even though the `owner` preset's authorization grants are immutable and no permission changed.
   - Because `validatePrepared()` checks `prepared.metadata.authorizationStamp !== coreGrantStamp(run)` before every tool call, saving a display name mid-run immediately aborted all remaining tool calls in every in-flight run with `TOOL_GRANT_CHANGED`.
   - Worse, if a BOT updates the owner's display name via `app_settings_update(section="user_profile", patch={ displayName })` (`src/main/domains/settings-tools/mutations.ts`), `syncOwnerPrincipalDisplayName()` bumps `remote_principals['owner'].version` during the turn and immediately self-bricks all subsequent tool calls in the same turn.
   - For non-owner principals (`family`, `viewer`, `custom`), editing purely cosmetic fields (`displayName`) or notification routing preferences (`notifications`) similarly incremented `policy.version` and tripped false-positive `TOOL_GRANT_CHANGED` failures.
   - `register-tools.ts` also folds `authMeta.authorizationStamp` into `contextFingerprint`, causing benign display-name edits to unnecessarily invalidate warm CLI harness handles.

2. **Identical raw `aclVersion` comparison in approval TOCTOU guard (`src/main/tools/approval-service.ts`)**:
   - `captureApprovalSecuritySnapshot()` recorded `aclVersion: resolveRunPolicy(run)?.version`, and `hasPolicyTightenedSince()` treated any `snapshot.aclVersion !== current.aclVersion` as policy tightening.
   - Renaming a principal's `displayName` or toggling notification preferences while an approval prompt was awaiting user confirmation caused a false-positive TOCTOU rejection (`TOOL_POLICY_TIGHTENED`) when the user approved the action.

3. **Opaque `TOOL_GRANT_CHANGED` diagnostics (`src/main/domains/tools/security-stamps.ts`, `src/main/runtime/runs.ts`)**:
   - None of the `TOOL_GRANT_CHANGED` throw sites in `security-stamps.ts` attached a structured `reason` code.
   - `recordStep()` in `src/main/runtime/runs.ts` logged `{ stepId, label, error }` to `runtime:runs` without `errorDetail`, leaving no diagnostic trace in `runtime-*.ndjson` or `RunStep` showing which security stamp drifted.

## Requirements & Contracts

### 1. Authorization-Effective Principal Security Digest (`src/main/remote/acl/grants.ts`)

- Export `principalSecurityDigest(policy: PrincipalAclPolicy | undefined): string | undefined` from `src/main/remote/acl/grants.ts` (re-exported via `src/main/remote/acl.ts`).
- When `policy` is `undefined`, return `undefined`.
- When `policy` is defined, compute a deterministic SHA-256 hex digest strictly over authorization-effective fields:
  - `id`: `policy.id`
  - `preset`: `policy.preset`
  - `bots`: `{ defaultMode, grants (sorted valid entries whose mode differs from bots.defaultMode), canCreateDedicatedBot, maxDedicatedBots: policy.bots.maxDedicatedBots ?? null }`
  - `groups`: `{ defaultMode: policy.groups?.defaultMode ?? (isOwnerPolicy(policy) ? 'chat_shared' : 'none'), grants (sorted valid entries whose mode differs from effective groups.defaultMode) }`
  - `flows`: `{ defaultMode, grants (sorted valid entries whose mode differs from flows.defaultMode), canToggleSchedules }`
  - `capabilities`: explicit 8-field allowlist (`approvalAuthority`, `workspaceBrowseAndDiff`, `workspaceApplyUndo`, `artifactDownload`, `attachmentUpload`, `canSelectBotModel`, `memoryAccess`, `allowHostMcpAndCua`)
  - `quota`: normalized to `null` when absent or all three caps (`dailyTokenLimit`, `monthlyUsdSoftCap`, `monthlyUsdHardCap`) are unset; otherwise `{ dailyTokenLimit: ... ?? null, monthlyUsdSoftCap: ... ?? null, monthlyUsdHardCap: ... ?? null }`
- Explicitly **exclude** non-authorization metadata: `version`, `displayName`, `notifications`, `createdAt`, and `updatedAt`.
- Sort map entries using locale-independent codepoint order (`a < b ? -1 : a > b ? 1 : 0`) so digests are stable across host locales and record persistence order (including when `owner` transitions from an ephemeral default policy to a persisted row with a custom `displayName`).

### 2. Mid-Run Security Stamp Isolation & Structured Drift Reasons (`src/main/domains/tools/security-stamps.ts`)

- Update `coreGrantStamp(run)` to hash `[principalSecurityDigest(resolveRunPolicy(run)) ?? null]` instead of `[policy.id, policy.version]`.
- Attach safe, structured enum `reason` strings to every `HostError('TOOL_GRANT_CHANGED', details)` thrown by `createSecurityStampValidator`:
  - `principal_acl_changed` (core principal ACL digest drift in `validatePrepared`)
  - `non_mcp_grant_changed` (folder/non-MCP grant snapshot drift in `validateNonMcpGrantsPrepared`)
  - `shell_disabled` (`run_shell` revoked mid-run)
  - `browser_disabled` / `browser_profile_changed` (controlled browser capability or profile binding drift)
  - `computer_use_disabled` (computer-use opted out mid-run)
  - `ssh_disabled` / `android_disabled` (engineering capability revoked mid-run)
  - `mcp_server_unregistered` / `mcp_server_grant_changed` (MCP server missing from prepared stamps or server stamp drifted)
- Preserve `formatToolErrorText(new HostError('TOOL_GRANT_CHANGED'))` model-facing guidance unchanged while allowing `formatToolErrorPayload` / `formatToolStepErrorDetail` to surface the safe `reason`.

### 3. Approval TOCTOU Guard Alignment (`src/main/tools/approval-service.ts`)

- Replace `aclVersion: number | undefined` on `ApprovalSecuritySnapshot` with `aclSecurityDigest: string | undefined`, populated via `principalSecurityDigest(resolveRunPolicy(run))`.
- Update `hasPolicyTightenedSince()` to compare `snapshot.aclSecurityDigest !== current.aclSecurityDigest` so cosmetic `displayName` or `notifications` edits never falsely reject a pending user approval, while any actual principal ACL grant, capability, preset, or quota modification still aborts fail-closed.

### 4. Runtime Step Failure Observability (`src/main/runtime/runs.ts`)

- In `recordStep()`, include `...(step.errorDetail ? { errorDetail: step.errorDetail } : {})` in the `runLog.warn('Tool step failed: ...')` structured payload so precheck `TOOL_GRANT_CHANGED` and other structured tool failures record their sanitized drift reason in `runtime-*.ndjson`.

## Failure Handling & Security Impact

- **Fail-closed ACL enforcement preserved**: Any change to a principal's `preset`, `bots` grants/defaultMode/dedicated-bot limits, `groups` grants/defaultMode, `flows` grants/defaultMode/`canToggleSchedules`, any of the 8 `capabilities` fields, or `quota` limits immediately changes `principalSecurityDigest(policy)` and triggers `TOOL_GRANT_CHANGED` on in-flight tool calls and TOCTOU rejection on pending approvals.
- **No weakening of `owner` boundary**: `owner` still cannot be impersonated by non-owner principals (`resolvePolicy` rejects non-owner rows with `preset === 'owner'`), and changing any other capability or executor-level policy (`permissionPolicy`, `allowShell`, `workspacePath`, `planMode`, folder grants, MCP grants) continues to be enforced by `validateNonMcpGrantsPrepared`, `validateGlobalPolicyStamps`, `validateCapabilityTargetPrepared`, and `validateMcpTargetPrepared`.
- **No secret leakage**: Drift `reason` values are static lowercase enum identifiers; `errorDetail` passes through `formatToolStepErrorDetail` sanitization before entering `RunStep` or runtime logs.

## Acceptance Criteria

1. `principalSecurityDigest()` returns identical digests when only `version`, `displayName`, `notifications`, `createdAt`, or `updatedAt` change, and returns different digests when any authorization-effective field (`id`, `preset`, `bots`, `groups`, `flows`, `capabilities`, `quota`) changes.
2. Saving the owner's `displayName` mid-run via `profile.save` or `remote.savePrincipal` does NOT trigger `TOOL_GRANT_CHANGED` on subsequent tool calls (`schedule_create`, `schedule_list`, `list_bots`, etc.) in the same run.
3. Calling `app_settings_update(section="user_profile", patch={ displayName })` mid-run does NOT self-brick subsequent tool calls in the same turn.
4. Renaming a non-owner principal's `displayName` or toggling its `notifications` preferences mid-run does NOT trigger `TOOL_GRANT_CHANGED`, whereas revoking/changing a bot grant, flow grant, capability, or quota immediately triggers `TOOL_GRANT_CHANGED` with `details.reason === 'principal_acl_changed'` and records `errorDetail: 'principal_acl_changed'` on the failed precheck `RunStep`.
5. `hasPolicyTightenedSince()` returns `false` when only `displayName` or `notifications` change while an approval is pending, and returns `true` when any security-effective ACL field changes.
6. Targeted unit/integration tests, `pnpm check`, and `pnpm check:system-skills` pass cleanly.
