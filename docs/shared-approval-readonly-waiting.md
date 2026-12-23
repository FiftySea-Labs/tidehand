# Shared Approval Read-Only Waiting & Server-Side Redaction

## 1. Background & Problem Statement

In TideHand's Host ACL system (`docs/family-sharing-acl-evolution.md`), the Host Owner (`principalId: 'owner'`) frequently assigns scoped members restricted approval authorities (`delegate_to_owner`, `none`, or `low_risk_self_only` where high-risk and other principals' runs still require Owner approval).

Previously, non-owner members without approval authority still experienced four issues when a visible run paused on a tool approval:

1. **Misleading Interactive Cards**: Desktop rendered full L3 approval cards with clickable Allow/Deny buttons and global `Cmd/Ctrl+Enter` / `Esc` shortcuts that failed with `APPROVAL_OWNER_REQUIRED`; Mobile rendered full L3 decision cards with preview details before replacing only the footer buttons.
2. **Insufficient Server-Side Redaction**: `decorateAttentionForPolicy` attached `delegatedToOwner: true` without stripping `details`, `presentation.preview` (shell commands, file paths, diffs, URLs, destinations), or `technical.rawArguments`, and `attention.getFullPayload` checked only `readable` access rather than approval authority.
3. **Notification, Live Activity & Badge Pollution**: Delegated approvals remained in the non-owner's Unified Inbox (`group: 'decide'`), inflated `pendingAttentionCount` across host summaries, host pools, sidebar sections, mobile tabs, and session runtime summaries, and triggered Mobile Live Activity / Android Live Updates `attention` alerts via `waiting_approval` run status.
4. **Queue Deadlock on Own Requests**: When a member's own request paused awaiting host admin approval, the member had no inline stop-loss cancellation affordance on the waiting indicator to unblock the conversation queue.

## 2. Goals & Confirmed Design Decisions

1. **Category-Level Server-Side Redaction**: When a viewing principal lacks authority to approve/deny an approval request, the host reconstructs `details` and `presentation` from a strict safe allowlist before leaving the main process—keeping only a coarse redacted action category (e.g., terminal command, workspace file change, external tool call, browser action, restricted local action) while stripping all commands, file paths, diffs, URLs, arguments, and destinations. `attention.getFullPayload` rejects unauthorized callers with `ACL_FORBIDDEN`.
2. **Lightweight L1 Read-Only Waiting Bar & Real-Time Transitions**: Desktop and Mobile replace interactive L3 approval cards with a calm L1 frameless left-rail status bar (`1.5px` guide rail, zero nested card chrome, zero approval shortcuts) stating that host admin approval is required. When the admin approves, declines, or the request settles, the bar transitions smoothly in place (`Approved by admin, resuming…`, `Declined by admin`, `Request cancelled`, or `Approval timed out`) before gently collapsing.
3. **Complete Notification, Live Activity & Badge Routing**:
   - Approval push notifications route strictly to principals authorized to respond (Host Owner and self-approving requesters).
   - Non-approvable approvals never enter Unified Inbox (`items`, `resolved`, or `counts`), host summary `pendingAttentionCount`, host pool counts, sidebar attention chips, or session `awaiting` badges.
   - Mobile Live Activities / Android Live Updates never enter `status: 'attention'` for delegated approvals; for the member's own active run awaiting admin approval, Live Activity stays in a calm, low-distraction `running` state (`Waiting for admin approval`) with zero attention badge or approval deep link; bystander shared sessions never trigger an approval alert.
4. **Requester Stop-Loss Cancellation (Full Run)**: When `delegatedToOwner === true` and the viewing member initiated the run (and holds write access), the L1 waiting bar offers a secondary **Cancel request** action backed by a dedicated `attention.cancelRequest` RPC. The host verifies requester ownership (resolving bubbled child runs to their shared-owner root run), cancels the active run and non-detached children, settles the pending approval as `cancelled`, cancels pending delayed pushes to Owner devices, and immediately pumps queued messages. Approval semantics are strictly impossible through this endpoint.
5. **Backward Compatibility**: Server-side redaction and Inbox filtering apply unconditionally while preserving `delegatedToOwner: true` and valid `presentation` (`schemaVersion: 1`) plus additive optional fields (`approvalViewMode`, `canCancelRequest`, `cancelTargetRunId`, `redactedCategory`). Legacy clients immediately stop leaking sensitive payloads and stop showing stale Inbox badges without crashing.

## 3. Architecture & Module Boundaries

### 3.1 Single Authority Source (`src/main/remote/acl/attention-policy.ts`)

Unify approval authority evaluation across `enforcer.ts`, `rpc-policies.ts`, `inbox-adapters.ts`, `result-filters.ts`, `push.ts`, and session list summaries via `evaluateAttentionAccess(store, policy, record, run)`:

- Returns `{ visible, canRespond, delegatedToOwner, isRequester, canCancelRequest, cancelTargetRunId, countsAsActionable }`.
- Fixes the previous drift between `decorateAttentionForPolicy` and `evalAttentionRespond` by enforcing `isOwnRun` whenever `approvalAuthority` is `low_risk_self_only` or `self_including_high_risk`.
- Preserves existing fail-closed invariants for `isMemoryAttentionRecord` and `details.requesterOnly`.

### 3.2 Allowlist Redactor (`src/main/remote/acl/attention-redaction.ts`)

When `access.delegatedToOwner === true`, `redactAttentionForReadonlyViewer(record, access)` rebuilds the attention record from an explicit allowlist:

- Keeps only safe entity/lineage identifiers (`executor`, `botId`, `botName`, `flowId`, `flowName`, `sessionId`, `groupChatId`, `groupChatName`, `rootRunId`, `rootBotId`, `rootSessionId`, `rootGroupChatId`, `rootGroupSessionId`, `rootFlowId`, `delegationChain`).
- Maps the underlying action to a coarse `AttentionRedactedCategory` (`shell`, `file`, `mcp`, `browser`, `computer_use`, `outbound_message`, `remote_exec`, `model_handoff`, `lifecycle`, `restricted_action`).
- Replaces `details.presentation` with a sanitized `schemaVersion: 1` payload (`targetLabel: undefined`, `preview: { kind: 'key_value', rows: [] }`, `technical: { toolName: 'restricted_action', truncated: false }`, `risk: { level: 'medium', reasons: [] }`, `capabilities: { requireStrongConfirm: false }`).
- Strips all raw command, path, diff, URL, argument, destination, scope, and vault metadata.
- Also guards pending/waiting tool step projections (`run.step` / `runs.listAllSteps`) so restricted tool arguments are not leaked through step inspection while awaiting admin approval.

### 3.3 Requester Cancellation (`attention.cancelRequest`)

- Contract (`packages/remote-protocol/src/action-contracts.ts` & `core-host-action-contracts.ts`):
  - Input: `{ attentionId: string; expectedVersion?: number; requestId?: string }`
  - Output: `{ attentionId: string; runId: string; cancelled: boolean; status: string }`
- ACL (`src/main/remote/acl/rpc-policies.ts`):
  - Allowed strictly for Owner or the initiating principal with `canCancelRequest === true` (`isRequester && access.writable && record.kind === 'approval'`).
  - Rejects bystanders and read-only principals with `ACL_FORBIDDEN`.
- Runtime behavior (`src/main/runtime/attention.ts` & `src/main/runtime/runs.ts`):
  - Validates record is still `pending` (returns `ATTENTION_INACTIVE` if already approved/denied so concurrent admin approvals are never clobbered).
  - Closes the attention record with `status: 'cancelled'`, cancels `cancelTargetRunId` (root run when bubbled from child run owned by the same requester, otherwise `record.runId`), emits `attention.settled`, cancels pending push timers, and records `attention.cancelled_by_requester` in the remote audit log.

## 4. UI & Interaction Specification

### 4.1 Desktop (`src/renderer/shared/execution/ReadonlyApprovalWaitingBar.tsx`)

- `InlineAttentionCard.tsx` routes items where `item.approvalViewMode === 'readonly_waiting' || item.delegatedToOwner === true` to `ReadonlyApprovalWaitingBar` instead of `AttentionCardView`.
- Disables global `Cmd/Ctrl+Enter` and `Esc` approval shortcuts whenever the active item is read-only waiting.
- Preserves a transient settlement indicator (`approved`, `denied`, `cancelled`, `expired`) using compositor-only transitions (`--motion-fast` / `--motion-exit`, `0ms` under Reduce Motion).
- `AttentionCardView.tsx` retains a defensive fallback so any direct caller receiving a read-only item never renders Allow/Deny actions or raw payload inspection.

### 4.2 Mobile (`apps/mobile/src/components/MobileReadonlyApprovalBar.tsx`)

- `BotChatStreamView.tsx`, `GroupLiveStreamFooter.tsx`, and `RunDetailScreenContent.tsx` render the L1 `MobileReadonlyApprovalBar` directly (without the L3 pending-queue collapse bar when all pending items are read-only waiting) and keep settled transition feedback visible briefly before auto-clearing.
- `AttentionCard.tsx` retains defensive read-only gating and hides technical payload inspection and trust-upgrade actions when `delegatedToOwner === true`.

## 5. Failure Handling & Edge Cases

- **Live ACL Changes**: Modifying a principal's `approvalAuthority` bumps `aclVersion` and emits `acl.updated` + `inbox.changed`; clients refresh `attention.list` and `inbox.snapshot` and seamlessly switch between read-only waiting and actionable approval views.
- **Admin Approve vs. Requester Cancel Race**: Both endpoints serialize through store status checks (`record.status === 'pending'`). Whichever commits first wins; the loser receives `ATTENTION_INACTIVE` and syncs to the settled state.
- **Mixed Pending Queue**: If a session has both an actionable `ask_user` input for the member and a delegated approval, the member's `ask_user` card stays interactive and counted, while the delegated approval renders independently as an L1 waiting bar.
- **Bubbled Child Runs**: Cancelling a delegated approval that originated in a child BOT/Flow run resolves `cancelTargetRunId` to the requester's root run so the conversation queue unblocks immediately.

## 6. Acceptance Criteria

1. **Authority & Redaction**: Non-approving principals receive only allowlisted redacted `details` and category-level `presentation` across `attention.list`, `sync.snapshot`, `attention.created`, and `attention.settled`; `attention.getFullPayload` returns `ACL_FORBIDDEN`; `attention.respond` returns `APPROVAL_OWNER_REQUIRED`.
2. **Zero Badge/Notification Leakage**: Non-approving principals receive zero approval pushes, zero Live Activity `attention` alerts, zero Inbox `decide`/`actionable` items, and zero sidebar/tab/host-switcher/session `awaiting` badges for delegated approvals; Owner devices continue receiving full actionable approvals and notifications.
3. **L1 Waiting UX & Live Transitions**: Both Desktop and Mobile render the frameless L1 waiting bar with zero Allow/Deny buttons or approval shortcuts, transitioning live on `attention.settled` (`approved` / `denied` / `cancelled` / `expired`).
4. **Requester Stop-Loss Cancellation**: Initiating members with write access see **Cancel request** and can cleanly abort their stuck run (including bubbled child runs), retracting the Owner's approval card and unblocking queued turns; bystanders cannot see or invoke cancellation.
5. **Backward Compatibility & System Skills Sync**: Legacy clients work safely without crashes or payload leaks, and `pnpm check:system-skills` plus all ACL, inbox, Live Activity, and UI unit/contract tests pass.
