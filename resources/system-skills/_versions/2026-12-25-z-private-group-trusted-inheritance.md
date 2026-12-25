# 2026-12-25 · Private Native Group Chat Permission Inheritance

## Summary

Enabled owner-exclusive private native multi-BOT group chats to inherit each participating member BOT's configured permission policy (`ask`, `workspace_auto`, or `trusted` / Full access) directly without adding a separate group-level permission switch, while strictly preserving Zero-Floor hard blocks, group desktop-control/screen-capture boundaries, live sharing TOCTOU enforcement, and fail-closed non-inheritance for shared groups, external IM groups, and non-owner sessions.

## Changes

- **Authoritative Private Native Group Check (`isPrivateOwnerNativeGroupChat`)**: Added live store-backed eligibility evaluation in `src/main/policy/trusted-policy.ts` requiring an active native multi-BOT group chat initiated by `'owner'`, zero non-owner ACL grants on the group (explicit, `groups.defaultMode`, or shared linked Project conversations), and zero historical non-owner user messages in the target `groupSessionId`. Propagated `groupSessionId` in `PRESERVED_PARENT_ORIGIN_FIELDS` for delegated child runs.
- **Permission Policy & Runtime Alignment**: Updated `isTrustedOwnerBypass`, `canAutoAllowSandboxedWorkspaceShell`, workspace file ops, shell/terminal tools (`terminal_write` live re-checks), HTTP/image/skill/MCP/browser runners, `evaluateRunCapabilities`, `resolveDispatchExecutionProfile` / `resolveExecutionProfile`, and `settleExecutorApprovalsOnTrustedUpgrade` to inherit member BOT permissions in verified private owner native groups while keeping `cua_*` desktop control confirmation-gated and `capture_screen` restricted to 1:1 interactive BOT chats.
- **Mid-Run Sharing TOCTOU Guard**: Added `privateOwnerGroup` to `CapabilityStamps` (`security-stamps.ts`) and `ApprovalSecuritySnapshot` (`approval-service.ts`) so sharing a private group with any non-owner principal mid-run immediately invalidates private-group bypass (`TOOL_POLICY_TIGHTENED`) and reverts to explicit approval.
- **Copy, System Skills & Help Catalog**: Updated Desktop and Mobile i18n Full access and group permission notices (`packages/i18n/`), synchronized `tidehand-bot-orchestrator` and `tidehand-computer-use` System Skills, and updated `src/main/capabilities/product-catalog.ts`.
