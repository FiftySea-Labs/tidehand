import type { ExecutorPermissionPolicy, Run } from '../../shared/host';
import type { BrowserInspection } from '../browser/types';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';

const BROWSER_TRUSTED_REDLINE_REASONS: ReadonlySet<string> = new Set([
  'PASSWORD_FIELD',
  'PAYMENT_FIELD',
  'PAYMENT_ACTION',
  'VAULT_SECRET_FILL',
]);

/**
 * Returns true when a run originated from an external IM group channel (e.g. Feishu,
 * Telegram, Slack, Discord group), which must never inherit `trusted` auto-approval.
 */
export function isExternalGroupChannel(run: Run): boolean {
  return run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
}

/**
 * Returns true when a run originated from a non-owner external IM direct message.
 */
export function isNonOwnerChannelDm(run: Run): boolean {
  return (
    run.request.origin?.kind === 'channel' &&
    run.request.origin?.chatType !== 'group' &&
    run.request.origin?.isOwner !== true
  );
}

/**
 * Unified SEC-03 non-owner determination covering both remote ACL principals
 * and non-owner external IM channel direct messages.
 */
export function isNonOwnerRun(run: Run, principalPolicy?: PrincipalAclPolicy): boolean {
  return Boolean((principalPolicy && !isOwnerPolicy(principalPolicy)) || isNonOwnerChannelDm(run));
}

/**
 * Single source of truth for whether a run qualifies for `trusted` default-allow
 * auto-approval. External group chats and non-owner runs are strictly excluded.
 */
export function isTrustedOwnerBypass(
  policy: ExecutorPermissionPolicy,
  context: { isGroupChannel: boolean; nonOwnerRun: boolean },
): boolean {
  return policy === 'trusted' && !context.nonOwnerRun && !context.isGroupChannel;
}

/**
 * Narrow browser safety floor preserved even under `trusted` owner runs:
 * password inputs, payment fields/actions, and Vault secret fills always require
 * explicit approval.
 */
export function isBrowserTrustedRedLine(toolName: string, inspection: Pick<BrowserInspection, 'reason'>): boolean {
  if (toolName === 'browser_fill_secret') return true;
  return Boolean(inspection.reason && BROWSER_TRUSTED_REDLINE_REASONS.has(inspection.reason));
}
