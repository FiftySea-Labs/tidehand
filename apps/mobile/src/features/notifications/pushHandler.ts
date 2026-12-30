import { tMobile } from '../../i18n';
import {
  canQuickApproveDetails,
  isReadonlyDelegatedApproval,
  openPushNotification,
  RemoteProtocolError,
  type RemoteCryptoProvider,
  type RemoteRpcClient,
  type SealedPushContent,
  type SealedPushEnvelope,
} from '@tidehand/remote-protocol';
import { mobileCryptoProvider } from '../../transport/mobileCrypto';
import type { MobileAttentionItem } from '../attention/attentionStore';

export interface DecryptedMobileNotification {
  decrypted: boolean;
  title: string;
  subtitle?: string;
  body: string;
  deepLink: string;
  collapseId?: string;
  attentionId?: string;
  requiresUnlock: boolean;
  quickActions: Array<{ id: 'allow_once' | 'deny'; label: string }>;
  raw?: SealedPushContent;
}

/**
 * Decrypts a sealed push payload inside iOS NotificationServiceExtension /
 * Android FirebaseMessagingService (M14 §3). Falls back safely on key mismatch.
 */
export function decryptIncomingPushNotification(
  pushSealSecret: Uint8Array,
  envelope: SealedPushEnvelope,
  lang: 'en' | 'zh-CN' = 'en',
  crypto: RemoteCryptoProvider = mobileCryptoProvider,
): DecryptedMobileNotification {
  try {
    const content = openPushNotification(crypto, pushSealSecret, envelope);
    return {
      decrypted: true,
      title: content.title,
      ...(content.subtitle ? { subtitle: content.subtitle } : {}),
      body: content.body,
      deepLink: content.deepLink,
      collapseId: content.collapseId,
      attentionId: content.attentionId,
      requiresUnlock: Boolean(content.requiresUnlock),
      quickActions: content.requiresUnlock ? [] : (content.quickActions ?? []),
      raw: content,
    };
  } catch {
    return {
      decrypted: false,
      title: tMobile(lang, 'common.appName'),
      body: tMobile(lang, 'mobile.base.pushFallbackBody'),
      deepLink: 'tidehand://inbox',
      requiresUnlock: true,
      quickActions: [],
    };
  }
}

/**
 * Lock-screen quick-approval executor for push notification actions.
 *
 * Security invariants:
 * - High-risk L1 approvals are strictly forbidden from lock-screen quick approval (`AC-M14-4`);
 * - Respects OS background time budget (`deadlineMs`);
 * - Re-verifies the target `attentionId` is still `pending` and its summary matches
 *   before submitting an idempotent one-shot `attention.respond`.
 */
export async function executeLockScreenQuickApproval(params: {
  client: RemoteRpcClient;
  attentionId: string;
  expectedSummaryFragment?: string;
  decision: 'allow' | 'deny';
  requiresUnlock: boolean;
  deadlineMs: number;
  requestId: string;
  now?: () => number;
}): Promise<{ ok: true } | { ok: false; code: string }> {
  const now = params.now ?? Date.now;
  if (params.requiresUnlock && params.decision === 'allow') {
    return { ok: false, code: 'HIGH_RISK_LOCKSCREEN_FORBIDDEN' };
  }
  if (now() >= params.deadlineMs) {
    return { ok: false, code: 'BACKGROUND_DEADLINE_EXCEEDED' };
  }

  try {
    const list = await params.client.invoke<MobileAttentionItem[]>(
      'attention.list',
      {},
      Math.max(1000, params.deadlineMs - now()),
    );
    if (now() >= params.deadlineMs) {
      return { ok: false, code: 'BACKGROUND_DEADLINE_EXCEEDED' };
    }
    const target = list.find((item) => item.id === params.attentionId);
    if (
      target?.status !== 'pending' ||
      target.kind !== 'approval' ||
      isReadonlyDelegatedApproval(target) ||
      (target.expiresAt !== undefined && target.expiresAt <= now())
    ) {
      return { ok: false, code: 'ATTENTION_INACTIVE' };
    }
    if (params.decision === 'allow' && !canQuickApproveDetails(target.details)) {
      return { ok: false, code: 'HIGH_RISK_LOCKSCREEN_FORBIDDEN' };
    }
    if (params.expectedSummaryFragment) {
      const summary = String(target.details?.summary ?? '');
      if (!summary.includes(params.expectedSummaryFragment)) {
        return { ok: false, code: 'ATTENTION_SUMMARY_MISMATCH' };
      }
    }

    await params.client.invoke('attention.respond', {
      attentionId: target.id,
      expectedVersion: target.version,
      requestId: params.requestId,
      decision: params.decision,
    });
    return { ok: true };
  } catch (err) {
    if (err instanceof RemoteProtocolError) return { ok: false, code: err.code };
    return { ok: false, code: 'LOCKSCREEN_APPROVAL_FAILED' };
  }
}
