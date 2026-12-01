import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';
import { executeLockScreenQuickApproval } from './pushHandler';

export interface EphemeralQuickApprovalSession {
  rpc: RemoteRpcClient;
  close(code?: number, reason?: string): void;
}

export interface BackgroundQuickApprovalInput {
  hostId: string;
  attentionId: string;
  decision: 'allow' | 'deny';
  requiresUnlock: boolean;
  requestId: string;
  language: MobileLanguage;
  budgetMs?: number;
  getExistingRpc: (hostId: string) => RemoteRpcClient | null;
  connectEphemeralHost: (hostId: string, timeoutMs: number) => Promise<EphemeralQuickApprovalSession | null>;
  notifyOutcome?: (title: string, body: string) => Promise<void> | void;
  now?: () => number;
}

export interface BackgroundQuickApprovalResult {
  ok: boolean;
  code: string;
  usedEphemeralConnection: boolean;
}

export function formatQuickApprovalFeedback(
  result: { ok: boolean; code: string },
  decision: 'allow' | 'deny',
  language: MobileLanguage,
): { title: string; body: string } {
  const title = language === 'zh-CN' ? '搭把手' : 'TideHand';
  if (result.ok) {
    return {
      title,
      body:
        decision === 'allow'
          ? language === 'zh-CN'
            ? '已在锁屏完成本次批准'
            : 'Approved once from notification'
          : language === 'zh-CN'
            ? '已在锁屏拒绝该请求'
            : 'Declined from notification',
    };
  }
  switch (result.code) {
    case 'ATTENTION_INACTIVE':
      return {
        title,
        body: language === 'zh-CN' ? '该审批已在其他设备处理或已过期' : 'Already handled on another device or expired',
      };
    case 'HIGH_RISK_LOCKSCREEN_FORBIDDEN':
      return {
        title,
        body:
          language === 'zh-CN' ? '高危操作需解锁并打开搭把手确认' : 'Unlock TideHand to confirm this high-risk action',
      };
    case 'HOST_UNREACHABLE':
    case 'BACKGROUND_DEADLINE_EXCEEDED':
      return {
        title,
        body:
          language === 'zh-CN'
            ? '后台未能连上 Mac，请打开搭把手完成审批'
            : 'Could not reach Mac in background — open TideHand to respond',
      };
    default:
      return {
        title,
        body:
          language === 'zh-CN'
            ? '锁屏审批未完成，请打开搭把手确认'
            : 'Could not submit approval — open TideHand to confirm',
      };
  }
}

/**
 * Executes a lock-screen L2 approval reliably even when the app was suspended
 * and its live WebSocket was closed: dials an ephemeral E2EE session within the
 * OS background time budget, submits the idempotent response, closes the
 * temporary session, and posts a terse non-sensitive local receipt notification.
 */
export async function runBackgroundQuickApproval(
  input: BackgroundQuickApprovalInput,
): Promise<BackgroundQuickApprovalResult> {
  const now = input.now ?? Date.now;
  const budgetMs = input.budgetMs ?? 12_000;
  const deadlineMs = now() + budgetMs;

  if (input.requiresUnlock && input.decision === 'allow') {
    const outcome = { ok: false, code: 'HIGH_RISK_LOCKSCREEN_FORBIDDEN' };
    const msg = formatQuickApprovalFeedback(outcome, input.decision, input.language);
    await Promise.resolve(input.notifyOutcome?.(msg.title, msg.body)).catch(() => {});
    return { ...outcome, usedEphemeralConnection: false };
  }

  let rpc = input.getExistingRpc(input.hostId);
  let ephemeral: EphemeralQuickApprovalSession | null = null;

  try {
    if (!rpc) {
      const remaining = Math.max(1_000, deadlineMs - now());
      ephemeral = await input.connectEphemeralHost(input.hostId, Math.min(remaining, 8_000)).catch(() => null);
      rpc = ephemeral?.rpc ?? null;
    }

    if (!rpc) {
      const outcome = { ok: false, code: 'HOST_UNREACHABLE' };
      const msg = formatQuickApprovalFeedback(outcome, input.decision, input.language);
      await Promise.resolve(input.notifyOutcome?.(msg.title, msg.body)).catch(() => {});
      return { ...outcome, usedEphemeralConnection: false };
    }

    const res = await executeLockScreenQuickApproval({
      client: rpc,
      attentionId: input.attentionId,
      decision: input.decision,
      requiresUnlock: input.requiresUnlock,
      deadlineMs,
      requestId: input.requestId,
      now,
    });
    const outcome = res.ok ? { ok: true, code: 'OK' } : { ok: false, code: res.code };
    const msg = formatQuickApprovalFeedback(outcome, input.decision, input.language);
    await Promise.resolve(input.notifyOutcome?.(msg.title, msg.body)).catch(() => {});
    return { ...outcome, usedEphemeralConnection: Boolean(ephemeral) };
  } finally {
    if (ephemeral) {
      try {
        ephemeral.close(1000, 'quick_approval_done');
      } catch {
        // Ignore cleanup errors during background teardown.
      }
    }
  }
}
