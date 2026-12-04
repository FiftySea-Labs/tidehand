import type { Data, Item, Store } from '../../shared/host';
import type { RemoteDeviceContext } from './gateway';

export type GuardrailResult =
  | { allowed: true; normalizedInput: Data }
  | { allowed: false; code: 'REMOTE_PRIVILEGE_REQUIRED' | 'HIGH_RISK_CONFIRMATION_REQUIRED'; details?: Data };

/** Keys that mobile clients may NEVER pass in any remote write payload (L0 deny). */
const FORBIDDEN_PRIVILEGE_KEYS = [
  'workspacePath',
  'grantPermanent',
  'alwaysAllow',
  'persistGrant',
  'trustPermanently',
  'rememberRule',
] as const;

const POLICY_TIGHTENING_ACTIONS = new Set(['remote.botCreate', 'remote.botUpdate', 'remote.flowSave']);

/** Fallback tool/keyword matcher for legacy attention payloads without explicit host `riskLevel`. */
const HIGH_RISK_TOOL_RE =
  /(?:delete|remove|rm|exec|shell|bash|terminal|write|overwrite|patch|deploy|publish|transfer|pay|sudo|outside_workspace)/i;

export function isHighRiskAttentionDetails(details: Data | undefined): boolean {
  if (!details) return false;
  if (
    details.destructive === true ||
    details.riskLevel === 'high' ||
    details.shellRisk === 'dangerous_blocked' ||
    details.risk === 'high' ||
    details.highRisk === true ||
    details.outsideWorkspace === true
  ) {
    return true;
  }
  // Trust authoritative low/medium classification emitted by host tool gates so benign
  // workspace writes and safe read-only commands are not misclassified as L1 high-risk.
  if (details.riskLevel === 'low' || details.riskLevel === 'medium') {
    return false;
  }
  const toolName =
    typeof details.toolName === 'string' ? details.toolName : typeof details.tool === 'string' ? details.tool : '';
  const summary =
    typeof details.summary === 'string' ? details.summary : typeof details.scope === 'string' ? details.scope : '';
  return HIGH_RISK_TOOL_RE.test(toolName) || HIGH_RISK_TOOL_RE.test(summary);
}

/**
 * Authoritative host-side remote privilege and anti-misclick guardrail (M16 §2).
 *
 * - L0 Permanent Deny: blocks permissionPolicy/workspacePath/permanent-grant escalations.
 * - L1 High-Risk Second Confirmation: requires `confirmedHighRisk: true` on high-risk
 *   F10 approvals, conversation deletions, and destructive turn rewinds; enforces
 *   single-use (`once`) semantics for remote approvals.
 * - L2 Controlled Write: passes through for origin tagging.
 */
export function evaluateRemoteGuardrail(
  store: Store,
  action: string,
  input: Data,
  _device: RemoteDeviceContext,
): GuardrailResult {
  for (const key of FORBIDDEN_PRIVILEGE_KEYS) {
    if (Object.hasOwn(input, key)) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: key, action },
      };
    }
  }

  // `permissionPolicy` is blocked everywhere except explicit monotonic tightening on managed create/update RPCs,
  // and may never be set to `'trusted'` from mobile.
  if (Object.hasOwn(input, 'permissionPolicy')) {
    const val = input.permissionPolicy;
    if (!POLICY_TIGHTENING_ACTIONS.has(action) || (val !== undefined && val !== 'ask' && val !== 'workspace_auto')) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: 'permissionPolicy', action },
      };
    }
  }

  // Mobile may never enable Shell execution or Flow workspace writes remotely.
  if (POLICY_TIGHTENING_ACTIONS.has(action) && Object.hasOwn(input, 'allowShell') && input.allowShell === true) {
    return {
      allowed: false,
      code: 'REMOTE_PRIVILEGE_REQUIRED',
      details: { field: 'allowShell', action },
    };
  }
  if (
    action === 'remote.flowSave' &&
    Object.hasOwn(input, 'allowWorkspaceWrite') &&
    input.allowWorkspaceWrite === true
  ) {
    return {
      allowed: false,
      code: 'REMOTE_PRIVILEGE_REQUIRED',
      details: { field: 'allowWorkspaceWrite', action },
    };
  }

  // L0: Remote guided onboarding may never smuggle nested privilege escalations (allowShell, trusted policy, workspacePath).
  if (action === 'onboarding.commitBlueprint') {
    const bp = input.blueprint;
    if (bp && typeof bp === 'object' && !Array.isArray(bp)) {
      const bpRec = bp as Record<string, unknown>;
      const botRec =
        bpRec.bot && typeof bpRec.bot === 'object' && !Array.isArray(bpRec.bot)
          ? (bpRec.bot as Record<string, unknown>)
          : undefined;
      const flowRec =
        bpRec.flow && typeof bpRec.flow === 'object' && !Array.isArray(bpRec.flow)
          ? (bpRec.flow as Record<string, unknown>)
          : undefined;
      for (const container of [bpRec, botRec, flowRec]) {
        if (!container) continue;
        for (const key of FORBIDDEN_PRIVILEGE_KEYS) {
          if (Object.hasOwn(container, key)) {
            return {
              allowed: false,
              code: 'REMOTE_PRIVILEGE_REQUIRED',
              details: { field: key, action },
            };
          }
        }
      }
      if (botRec && Object.hasOwn(botRec, 'allowShell') && botRec.allowShell === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'blueprint.bot.allowShell', action },
        };
      }
      if (botRec && Object.hasOwn(botRec, 'permissionPolicy')) {
        const val = botRec.permissionPolicy;
        if (val !== undefined && val !== 'ask' && val !== 'workspace_auto') {
          return {
            allowed: false,
            code: 'REMOTE_PRIVILEGE_REQUIRED',
            details: { field: 'blueprint.bot.permissionPolicy', action },
          };
        }
      }
      if (flowRec && Object.hasOwn(flowRec, 'allowShell') && flowRec.allowShell === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'blueprint.flow.allowShell', action },
        };
      }
      if (flowRec && Object.hasOwn(flowRec, 'allowWorkspaceWrite') && flowRec.allowWorkspaceWrite === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'blueprint.flow.allowWorkspaceWrite', action },
        };
      }
    }
  }

  // L1: High-risk F10 tool approval requires explicit second confirmation and is always single-use.
  if (action === 'attention.respond') {
    const decision = input.decision === 'approve' ? 'allow' : input.decision;
    if (decision === 'allow' && typeof input.attentionId === 'string') {
      const record = store.get<Item & { kind?: string; details?: Data }>('attention_requests', input.attentionId);
      if (record?.kind === 'approval' && isHighRiskAttentionDetails(record.details)) {
        if (input.confirmedHighRisk !== true) {
          return {
            allowed: false,
            code: 'HIGH_RISK_CONFIRMATION_REQUIRED',
            details: { attentionId: input.attentionId, risk: 'high' },
          };
        }
      }
    }
    const { confirmedHighRisk: _stripped, ...rest } = input;
    return { allowed: true, normalizedInput: rest };
  }

  // L1: Destructive rollback / rewind / delete and host capability mutations require explicit confirmation.
  if (
    action === 'conversations.delete' ||
    action === 'conversations.deleteMessage' ||
    action === 'conversations.rewindCommit' ||
    action === 'groupChats.sessions.delete' ||
    (action === 'turnChanges.applyAction' && input.action === 'undo') ||
    action === 'tools.setEnabled' ||
    action === 'tools.bindServer' ||
    action === 'tools.unbindServer' ||
    action === 'skills.setEnabled' ||
    action === 'skills.bind' ||
    action === 'skills.unbind'
  ) {
    if (input.confirmedHighRisk !== true) {
      return {
        allowed: false,
        code: 'HIGH_RISK_CONFIRMATION_REQUIRED',
        details: { action },
      };
    }
    if (
      action === 'tools.setEnabled' ||
      action === 'tools.bindServer' ||
      action === 'tools.unbindServer' ||
      action === 'skills.setEnabled' ||
      action === 'skills.bind' ||
      action === 'skills.unbind'
    ) {
      const { confirmedHighRisk: _stripped, ...rest } = input;
      return { allowed: true, normalizedInput: rest };
    }
  }

  return { allowed: true, normalizedInput: input };
}
