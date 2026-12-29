import { resolveLocale, type SupportedLocale } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import {
  decodeBase64Url,
  DEVICE_LOCATION_REQUEST_TYPE,
  extractAttentionPresentation,
  isInQuietHours,
  resolveLocalizedText,
  sealPushNotification,
  type BotNotificationLevel,
  type PushNotificationSender,
  type PushQuickAction,
  type QuietHoursConfig,
  type RemoteCryptoProvider,
  type SealedPushEnvelope,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { HostError, type Data, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../channels/redact';
import {
  formatAttentionNotification,
  formatMcpAuthNotification,
  formatRunNotification,
  formatTccWaitNotification,
  formatTestPushNotification,
} from '../core/notification-format';
import {
  createRemoteAclStore,
  evaluateAttentionAccess,
  getFlowGrantMode,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveRunPrincipalId,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from './acl';
import { REMOTE_DEVICES_TABLE, type PushNotificationLevel, type RemoteDeviceRecord } from './devices';
import { isHighRiskAttentionDetails } from './guardrails';
import type { SecretVault } from './identity';
import { resolvePushSender, resolveRunContextLabels } from './push-sender';

export const REMOTE_PUSH_TABLE = 'remote_push_registrations';
const pushSecretVaultKey = (deviceId: string) => `remote-push-seal-${deviceId}`;

export interface RemotePushRegistration extends Item {
  id: string; // deviceId
  version: number;
  platform: 'ios' | 'android';
  pushToken: string;
  apnsEnvironment?: 'production' | 'development';
  locale?: SupportedLocale;
  categories: string[];
  updatedAt: number;
}

export interface OutboundPushDispatch {
  deviceId: string;
  platform: 'ios' | 'android';
  pushToken: string;
  apnsEnvironment?: 'production' | 'development';
  collapseId: string;
  sealedPayload: SealedPushEnvelope;
}

export interface PushGatewayDeliverResult {
  unregistered?: boolean;
  forwarded?: boolean;
  outcome?: string;
  error?: string;
}

export interface RemotePushServiceOptions {
  store: Store;
  secrets: SecretVault;
  aclStore?: RemoteAclStore;
  getHostIdentity: () => Promise<{ hostId: string; hostName: string }>;
  isDesktopFocusedAndActive?: () => boolean;
  getPushNotificationLevel?: () => PushNotificationLevel;
  attentionSuppressDelayMs?: number;
  deliverToGateway: (payload: OutboundPushDispatch) => Promise<PushGatewayDeliverResult | void>;
  crypto?: RemoteCryptoProvider;
  now?: () => number;
}

/**
 * Mac desktop host E2EE sealed push dispatcher with smart suppression and
 * Host ACL recipient routing (M14 + M18 §4 Layer 3).
 *
 * Guarantees:
 * - Zero plaintext in outbound push gateway packets (`AC-M14-2`);
 * - 8s suppression delay when desktop is focused & active, cancelled if settled first (`AC-M14-1`);
 * - Silent skip for `noUpdate: true` runs (`AC-M14-1`);
 * - High-risk L1 approvals NEVER include lock-screen quick-approve actions (`AC-M14-4`);
 * - Family-triggered approvals route ONLY to owner devices when delegated (`AC-M18-3`).
 */
export function createRemotePushService(options: RemotePushServiceOptions) {
  const crypto = options.crypto ?? nodeCryptoProvider;
  const now = options.now ?? Date.now;
  const aclStore = options.aclStore ?? createRemoteAclStore(options.store, now);
  const suppressDelayMs = options.attentionSuppressDelayMs ?? 8_000;
  const pendingAttentionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const settledGroupRounds = new Set<string>();
  // Standalone push-service callers without a level getter default to 'all' for backwards compatibility;
  // host runtime passes `remoteSettings.pushNotificationLevel ?? 'needs_me'`.
  const currentPushLevel = (): PushNotificationLevel => options.getPushNotificationLevel?.() ?? 'all';

  function resolveHostLocale(): SupportedLocale {
    const storedSettings = options.store.get<Item & { language?: string }>(STORE_TABLES.settings, 'desktop');
    return resolveLocale(storedSettings?.language);
  }

  async function register(deviceId: string, input: Data): Promise<{ registered: true }> {
    const platform = input.platform === 'ios' || input.platform === 'android' ? input.platform : undefined;
    const pushToken = typeof input.pushToken === 'string' ? input.pushToken.trim() : '';
    const secretB64u = typeof input.pushSealSecret === 'string' ? input.pushSealSecret.trim() : '';
    const secretBytes = secretB64u ? decodeBase64Url(secretB64u) : null;
    if (!platform || !pushToken || pushToken.length > 512 || !secretBytes || secretBytes.byteLength !== 32) {
      throw new HostError('INVALID_INPUT');
    }
    secretBytes.fill(0);

    const apnsEnvironment =
      input.apnsEnvironment === 'development' || input.apnsEnvironment === 'production'
        ? input.apnsEnvironment
        : undefined;
    const rawLocale = typeof input.locale === 'string' ? input.locale.trim() : '';
    const locale: SupportedLocale | undefined = rawLocale ? resolveLocale(rawLocale) : undefined;
    const categories = Array.isArray(input.categories)
      ? input.categories.filter((c): c is string => typeof c === 'string').slice(0, 16)
      : ['attention', 'run'];

    await options.secrets.set(pushSecretVaultKey(deviceId), secretB64u);
    const existing = options.store.get<RemotePushRegistration>(REMOTE_PUSH_TABLE, deviceId);
    options.store.put<RemotePushRegistration>(REMOTE_PUSH_TABLE, {
      id: deviceId,
      version: (existing?.version ?? 0) + 1,
      platform,
      pushToken,
      ...(apnsEnvironment ? { apnsEnvironment } : {}),
      ...(locale ? { locale } : existing?.locale ? { locale: existing.locale } : {}),
      categories,
      updatedAt: now(),
    });
    return { registered: true };
  }

  async function unregister(deviceId: string): Promise<{ unregistered: true }> {
    options.store.remove(REMOTE_PUSH_TABLE, deviceId);
    await options.secrets.set(pushSecretVaultKey(deviceId), '').catch(() => {});
    return { unregistered: true };
  }

  interface SealedDispatchPayload {
    kind: 'attention.approval' | 'attention.input' | 'run.completed' | 'run.failed';
    title: string;
    subtitle?: string;
    body: string;
    deepLink: string;
    collapseId: string;
    attentionId?: string;
    runId?: string;
    requiresUnlock?: boolean;
    quickActions?: PushQuickAction[];
    sender?: PushNotificationSender;
  }

  async function sendSealedToEligible(
    predicate: (reg: RemotePushRegistration, policy: PrincipalAclPolicy) => boolean,
    buildParams: SealedDispatchPayload | ((locale: SupportedLocale) => SealedDispatchPayload),
  ): Promise<number> {
    const regs = options.store.list<RemotePushRegistration>(REMOTE_PUSH_TABLE);
    if (!regs.length) return 0;
    const host = await options.getHostIdentity();
    const hostLocale = resolveHostLocale();

    let sent = 0;
    for (const reg of regs) {
      const device = options.store.get<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, reg.id);
      // Never send push to disabled or revoked devices.
      if (device && device.status !== 'active') continue;
      const principalId = device?.principalId || OWNER_PRINCIPAL_ID;
      const policy = aclStore.resolvePolicy(principalId);
      if (!predicate(reg, policy)) continue;

      const secretStr = await options.secrets.get(pushSecretVaultKey(reg.id));
      const secretBytes = secretStr ? decodeBase64Url(secretStr) : null;
      if (secretBytes?.byteLength !== 32) continue;
      try {
        const deviceLocale = reg.locale ?? hostLocale;
        const params = typeof buildParams === 'function' ? buildParams(deviceLocale) : buildParams;
        const safeTitle = redactOutboundText(params.title);
        const safeSubtitle = params.subtitle ? redactOutboundText(params.subtitle) : undefined;
        const safeBody = redactOutboundText(params.body);
        const sealedPayload = sealPushNotification(crypto, secretBytes, {
          hostId: host.hostId,
          hostName: host.hostName,
          kind: params.kind,
          title: safeTitle,
          ...(safeSubtitle ? { subtitle: safeSubtitle } : {}),
          body: safeBody,
          deepLink: params.deepLink,
          collapseId: params.collapseId,
          ...(params.attentionId ? { attentionId: params.attentionId } : {}),
          ...(params.runId ? { runId: params.runId } : {}),
          ...(params.requiresUnlock ? { requiresUnlock: true } : {}),
          ...(params.quickActions ? { quickActions: params.quickActions } : {}),
          ...(params.sender ? { sender: params.sender } : {}),
        });
        const delivery = await options.deliverToGateway({
          deviceId: reg.id,
          platform: reg.platform,
          pushToken: reg.pushToken,
          ...(reg.apnsEnvironment ? { apnsEnvironment: reg.apnsEnvironment } : {}),
          collapseId: params.collapseId,
          sealedPayload,
        });
        if (delivery?.unregistered) {
          await unregister(reg.id);
        } else {
          sent++;
        }
      } finally {
        secretBytes.fill(0);
      }
    }
    return sent;
  }

  function cancelPendingAttention(attentionId: string): void {
    const timer = pendingAttentionTimers.get(attentionId);
    if (timer) {
      clearTimeout(timer);
      pendingAttentionTimers.delete(attentionId);
    }
  }

  async function onAttentionCreated(record: {
    id: string;
    runId: string;
    kind: 'approval' | 'input';
    details: Data;
  }): Promise<void> {
    if (currentPushLevel() === 'off') return;
    const host = await options.getHostIdentity();
    const highRisk = record.kind === 'approval' && isHighRiskAttentionDetails(record.details);
    const run = options.store.get<Run>(STORE_TABLES.runs, record.runId);
    const requesterPrincipalId = run ? resolveRunPrincipalId(run) : OWNER_PRINCIPAL_ID;
    const isFromNonOwner = requesterPrincipalId !== OWNER_PRINCIPAL_ID;
    const requesterPolicy = isFromNonOwner ? aclStore.resolvePolicy(requesterPrincipalId) : undefined;

    const presentation = extractAttentionPresentation(record.details);
    const isTruncated = presentation?.technical.truncated === true;
    const canQuickApprove =
      record.kind === 'approval' &&
      !highRisk &&
      !isTruncated &&
      (presentation ? presentation.notification.canQuickApprove : true);
    const isLocationRequest = record.kind === 'input' && record.details?.type === DEVICE_LOCATION_REQUEST_TYPE;
    const toolLabel =
      typeof record.details?.toolName === 'string'
        ? record.details.toolName
        : typeof record.details?.tool === 'string'
          ? record.details.tool
          : undefined;
    const rawFallbackSummary =
      typeof record.details?.summary === 'string'
        ? record.details.summary
        : typeof record.details?.question === 'string'
          ? record.details.question
          : undefined;
    const sender = resolvePushSender(options.store, { run });
    const actorName = presentation?.actorLabel?.trim() || sender?.name;

    const dispatch = async () => {
      pendingAttentionTimers.delete(record.id);
      await sendSealedToEligible(
        (_reg, policy) => {
          const access = evaluateAttentionAccess(options.store, policy, record, run);
          if (!access.visible || !access.canRespond) {
            return false;
          }
          if (record.kind === 'input') {
            return policy.id === requesterPrincipalId;
          }
          // Tool approval routing (DEC-03):
          if (isOwnerPolicy(policy)) {
            return true;
          }
          // Non-owner approvers (self-approving requesters or `owner_full` delegated admins)
          // receive pushes when approval notifications are enabled on their policy.
          // Self-scoped `isRequester` constraints are already enforced by `evaluateAttentionAccess`.
          return policy.notifications.receiveApprovals;
        },
        (locale) => {
          const t = translateForMain(locale);
          const translateAny = (key: string, params?: Record<string, string | number>) =>
            (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
          const intentText = presentation ? resolveLocalizedText(presentation.intentTitle, translateAny) : toolLabel;
          const summaryText = presentation
            ? resolveLocalizedText(presentation.notification.body, translateAny)
            : rawFallbackSummary;
          const formatted = formatAttentionNotification({
            locale,
            kind: record.kind,
            actorName,
            requesterName: record.kind === 'approval' && isFromNonOwner ? requesterPolicy?.displayName : undefined,
            intentText,
            summaryText,
            isLocationRequest,
          });
          return {
            kind: record.kind === 'approval' ? 'attention.approval' : 'attention.input',
            title: formatted.title,
            ...(formatted.subtitle ? { subtitle: formatted.subtitle } : {}),
            body: formatted.body,
            deepLink: `tidehand://host/${encodeURIComponent(host.hostId)}/attention/${encodeURIComponent(record.id)}`,
            collapseId: `th:${host.hostId}:att:${record.id}`,
            attentionId: record.id,
            runId: record.runId,
            requiresUnlock:
              highRisk || isTruncated || isLocationRequest || (record.kind === 'approval' && !canQuickApprove),
            // AC-M14-4: High-risk or truncated F10 approvals NEVER attach lock-screen quick-approve buttons.
            quickActions: canQuickApprove
              ? [
                  { id: 'allow_once', label: translateAny('attention.ui.allowOnce') },
                  { id: 'deny', label: translateAny('attention.ui.deny') },
                ]
              : [],
            ...(sender ? { sender } : {}),
          };
        },
      );
    };

    if (options.isDesktopFocusedAndActive?.()) {
      const timer = setTimeout(() => void dispatch(), suppressDelayMs);
      timer.unref?.();
      pendingAttentionTimers.set(record.id, timer);
      return;
    }

    await dispatch();
  }

  function onAttentionSettled(attentionId: string): void {
    cancelPendingAttention(attentionId);
  }

  async function onMcpAuthRequired(params: {
    serverId: string;
    serverName: string;
    code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
    runId?: string;
    botId?: string;
    sessionId?: string;
    flowId?: string;
    groupChatId?: string;
    groupSessionId?: string;
    quietHours?: QuietHoursConfig;
  }): Promise<number> {
    if (currentPushLevel() === 'off') return 0;
    if (params.quietHours?.enabled && isInQuietHours(now(), params.quietHours) && !params.quietHours.allowUrgent) {
      return 0;
    }
    if (options.isDesktopFocusedAndActive?.()) return 0;

    const host = await options.getHostIdentity();

    const deepLink = (() => {
      const encodedHost = encodeURIComponent(host.hostId);
      if (params.groupChatId) {
        const encodedGroup = encodeURIComponent(params.groupChatId);
        if (params.groupSessionId) {
          return `tidehand://host/${encodedHost}/groups/${encodedGroup}/${encodeURIComponent(params.groupSessionId)}`;
        }
        return `tidehand://host/${encodedHost}/groups/${encodedGroup}`;
      }
      if (params.botId) {
        const encodedBot = encodeURIComponent(params.botId);
        if (params.sessionId) {
          return `tidehand://host/${encodedHost}/bots/${encodedBot}/sessions/${encodeURIComponent(params.sessionId)}`;
        }
        return `tidehand://host/${encodedHost}/bots/${encodedBot}`;
      }
      if (params.flowId) {
        const encodedFlow = encodeURIComponent(params.flowId);
        if (params.runId) {
          return `tidehand://host/${encodedHost}/flows/${encodedFlow}?runId=${encodeURIComponent(params.runId)}`;
        }
        return `tidehand://host/${encodedHost}/flows/${encodedFlow}`;
      }
      return `tidehand://host/${encodedHost}/settings/mcp`;
    })();

    return sendSealedToEligible(
      (_reg, policy) => isOwnerPolicy(policy),
      (locale) => {
        const formatted = formatMcpAuthNotification(locale, params.serverName);
        return {
          kind: 'attention.input',
          title: formatted.title,
          ...(formatted.subtitle ? { subtitle: formatted.subtitle } : {}),
          body: formatted.body,
          deepLink,
          collapseId: `th:${host.hostId}:mcp-auth:${params.serverId}`,
          ...(params.runId ? { runId: params.runId } : {}),
          requiresUnlock: true,
          quickActions: [],
        };
      },
    );
  }

  async function onRunSettled(params: {
    runId: string;
    scheduleId?: string;
    sessionId?: string;
    botId?: string;
    flowId?: string;
    groupChatId?: string;
    groupSessionId?: string;
    groupRoundId?: string;
    entityKind?: 'bot' | 'flow' | 'group';
    entityName: string;
    senderBotId?: string;
    senderBotName?: string;
    scheduleName?: string;
    proactiveLabel?: string;
    briefingTitle?: string;
    briefingCount?: number;
    status: 'succeeded' | 'failed' | 'partial';
    summary?: string;
    rawError?: string;
    autoPaused?: { consecutiveBlocks: number; reason: string };
    noUpdate?: boolean;
    isProactive?: boolean;
    botNotificationLevel?: BotNotificationLevel;
    urgent?: boolean;
    quietHours?: QuietHoursConfig;
    mcpAuthRequired?: {
      serverId: string;
      serverName: string;
      code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
      detectedAt?: number;
    };
  }): Promise<number> {
    const run = options.store.get<Run>(STORE_TABLES.runs, params.runId);
    const rawMcpAuth =
      params.mcpAuthRequired ??
      (run?.result?.mcpAuthRequired && typeof run.result.mcpAuthRequired === 'object'
        ? (run.result.mcpAuthRequired as {
            serverId?: unknown;
            serverName?: unknown;
            code?: unknown;
          })
        : undefined);
    if (
      rawMcpAuth &&
      typeof rawMcpAuth.serverId === 'string' &&
      rawMcpAuth.serverId &&
      typeof rawMcpAuth.serverName === 'string' &&
      rawMcpAuth.serverName &&
      (rawMcpAuth.code === 'MCP_AUTH_REQUIRED' || rawMcpAuth.code === 'MCP_AUTH_EXPIRED')
    ) {
      return onMcpAuthRequired({
        serverId: rawMcpAuth.serverId,
        serverName: rawMcpAuth.serverName,
        code: rawMcpAuth.code,
        runId: params.runId,
        botId: run?.request.executor.kind === 'bot' ? run.request.executor.id : undefined,
        sessionId: params.sessionId ?? run?.request.target.sessionId,
        flowId: run?.request.executor.kind === 'flow' ? run.request.executor.id : undefined,
        groupChatId: params.groupChatId ?? run?.request.target.groupChatId,
        groupSessionId: params.groupSessionId ?? run?.request.target.groupSessionId,
        quietHours: params.quietHours,
      });
    }
    if (params.noUpdate) return 0; // AC-M14-1: silent skip when noUpdate === true.
    const level = currentPushLevel();
    if (level === 'off') return 0;
    if (params.botNotificationLevel === 'muted' && params.status !== 'failed') return 0;
    const effectiveLevel =
      params.botNotificationLevel === 'all' ? 'all' : params.botNotificationLevel === 'needs_me' ? 'needs_me' : level;
    if (effectiveLevel === 'needs_me' && params.status !== 'failed' && params.isProactive !== true) return 0;
    if (params.quietHours?.enabled && isInQuietHours(now(), params.quietHours)) {
      const canBypass = params.quietHours.allowUrgent && (params.status === 'failed' || params.urgent === true);
      if (!canBypass) return 0;
    }
    // Suppress mobile completion/failure buzz while the user is actively focused on the desktop window.
    if (options.isDesktopFocusedAndActive?.()) return 0;

    const host = await options.getHostIdentity();
    const groupChatId = params.groupChatId ?? run?.request?.target?.groupChatId;
    const groupSessionId = params.groupSessionId ?? run?.request?.target?.groupSessionId;
    const groupRoundId = params.groupRoundId ?? run?.request?.target?.groupRoundId;

    // Coalesce multi-BOT group chat rounds so `@all` responses do not trigger multiple buzzes per round.
    if (groupRoundId) {
      const roundKey = `${groupRoundId}:${params.status === 'failed' ? 'failed' : 'completed'}`;
      if (settledGroupRounds.has(roundKey)) return 0;
      settledGroupRounds.add(roundKey);
      if (settledGroupRounds.size > 200) {
        const oldest = settledGroupRounds.values().next().value;
        if (oldest) settledGroupRounds.delete(oldest);
      }
    }

    const collapseTarget = groupRoundId ?? groupSessionId ?? params.sessionId ?? params.runId;
    const originPrincipal = run ? resolveRunPrincipalId(run) : OWNER_PRINCIPAL_ID;
    const session = params.sessionId
      ? options.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.bot_sessions, params.sessionId)
      : undefined;
    const sessionOwner = session?.ownerPrincipalId || originPrincipal;

    const deepLink = (() => {
      if (groupChatId) {
        const encodedGroup = encodeURIComponent(groupChatId);
        if (groupSessionId) {
          return `tidehand://host/${encodeURIComponent(host.hostId)}/groups/${encodedGroup}/${encodeURIComponent(groupSessionId)}`;
        }
        return `tidehand://host/${encodeURIComponent(host.hostId)}/groups/${encodedGroup}`;
      }
      if (run?.request.executor.kind === 'bot') {
        const botId = encodeURIComponent(run.request.executor.id);
        if (params.sessionId) {
          return `tidehand://host/${encodeURIComponent(host.hostId)}/bots/${botId}/sessions/${encodeURIComponent(params.sessionId)}`;
        }
        return `tidehand://host/${encodeURIComponent(host.hostId)}/bots/${botId}`;
      }
      if (params.botId) {
        const botId = encodeURIComponent(params.botId);
        if (params.sessionId) {
          return `tidehand://host/${encodeURIComponent(host.hostId)}/bots/${botId}/sessions/${encodeURIComponent(params.sessionId)}`;
        }
        return `tidehand://host/${encodeURIComponent(host.hostId)}/bots/${botId}`;
      }
      if (run?.request.executor.kind === 'flow') {
        const flowId = encodeURIComponent(run.request.executor.id);
        return `tidehand://host/${encodeURIComponent(host.hostId)}/flows/${flowId}?runId=${encodeURIComponent(params.runId)}`;
      }
      if (params.flowId) {
        const flowId = encodeURIComponent(params.flowId);
        return `tidehand://host/${encodeURIComponent(host.hostId)}/flows/${flowId}`;
      }
      return `tidehand://host/${encodeURIComponent(host.hostId)}/runs/${encodeURIComponent(params.runId)}`;
    })();

    const personalScheduleOwner = (() => {
      const sid =
        (typeof params.scheduleId === 'string' && params.scheduleId.trim()) ||
        (typeof run?.request.origin?.scheduleId === 'string' ? run.request.origin.scheduleId.trim() : '');
      if (!sid) return undefined;
      const rule = options.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.schedules, sid);
      const owner = typeof rule?.ownerPrincipalId === 'string' ? rule.ownerPrincipalId.trim() : '';
      return owner && owner !== OWNER_PRINCIPAL_ID ? owner : undefined;
    })();

    const entityKind: 'bot' | 'flow' | 'group' =
      params.entityKind ??
      (groupChatId ? 'group' : run?.request.executor.kind === 'flow' || params.flowId ? 'flow' : 'bot');
    const contextLabels = resolveRunContextLabels(options.store, run);
    const sender = resolvePushSender(options.store, {
      run,
      botId: params.senderBotId ?? params.botId,
      flowId: params.flowId,
      groupChatId,
      entityName: params.entityName,
    });

    return sendSealedToEligible(
      (_reg, policy) => {
        if (personalScheduleOwner) {
          return policy.id === personalScheduleOwner && policy.notifications.receiveOwnRunResults;
        }
        if (!run) return isOwnerPolicy(policy);
        if (groupChatId) {
          return isOwnerPolicy(policy) || (policy.id === originPrincipal && policy.notifications.receiveOwnRunResults);
        }
        if (run.request.executor.kind === 'bot') {
          return policy.id === sessionOwner && policy.notifications.receiveOwnRunResults;
        }
        // Flow run: owner receives per notifyPolicy; authorized members receive own runs or opted-in flow results.
        if (isOwnerPolicy(policy)) return true;
        if (getFlowGrantMode(policy, run.request.executor.id) === 'none') return false;
        if (policy.id === originPrincipal) return policy.notifications.receiveOwnRunResults;
        return policy.notifications.receiveAuthorizedFlowResults;
      },
      (locale) => {
        const formatted = formatRunNotification({
          locale,
          entityKind,
          entityName: params.entityName,
          senderBotName: params.senderBotName ?? contextLabels.senderBotName,
          scheduleName: params.scheduleName ?? contextLabels.scheduleName,
          proactiveLabel: params.proactiveLabel ?? contextLabels.proactiveLabel,
          briefingTitle: params.briefingTitle,
          briefingCount: params.briefingCount,
          status: params.status,
          rawSummary: params.summary,
          rawError: params.rawError,
          autoPaused: params.autoPaused,
        });
        return {
          kind: params.status === 'failed' ? 'run.failed' : 'run.completed',
          title: formatted.title,
          ...(formatted.subtitle ? { subtitle: formatted.subtitle } : {}),
          body: formatted.body,
          deepLink,
          collapseId: `th:${host.hostId}:${collapseTarget}`,
          runId: params.runId,
          ...(sender ? { sender } : {}),
        };
      },
    );
  }

  async function onTccWaitAlert(params: {
    runId: string;
    sessionId?: string;
    groupChatId?: string;
    groupSessionId?: string;
    targetLabel: string;
    quietHours?: QuietHoursConfig;
  }): Promise<number> {
    if (currentPushLevel() === 'off') return 0;
    if (options.isDesktopFocusedAndActive?.()) return 0;
    const run = options.store.get<Run>(STORE_TABLES.runs, params.runId);
    const host = await options.getHostIdentity();
    const groupChatId = params.groupChatId ?? run?.request?.target?.groupChatId;
    const groupSessionId = params.groupSessionId ?? run?.request?.target?.groupSessionId;
    const sessionId = params.sessionId ?? run?.request?.target?.sessionId;
    const deepLink = (() => {
      if (groupChatId) {
        const encodedGroup = encodeURIComponent(groupChatId);
        return groupSessionId
          ? `tidehand://host/${encodeURIComponent(host.hostId)}/groups/${encodedGroup}/${encodeURIComponent(groupSessionId)}`
          : `tidehand://host/${encodeURIComponent(host.hostId)}/groups/${encodedGroup}`;
      }
      if (run?.request.executor.kind === 'bot') {
        const botId = encodeURIComponent(run.request.executor.id);
        return sessionId
          ? `tidehand://host/${encodeURIComponent(host.hostId)}/bots/${botId}/sessions/${encodeURIComponent(sessionId)}`
          : `tidehand://host/${encodeURIComponent(host.hostId)}/bots/${botId}`;
      }
      if (run?.request.executor.kind === 'flow') {
        const flowId = encodeURIComponent(run.request.executor.id);
        return `tidehand://host/${encodeURIComponent(host.hostId)}/flows/${flowId}?runId=${encodeURIComponent(params.runId)}`;
      }
      return `tidehand://host/${encodeURIComponent(host.hostId)}/runs/${encodeURIComponent(params.runId)}`;
    })();
    return sendSealedToEligible(
      (_reg, policy) => isOwnerPolicy(policy),
      (locale) => {
        const formatted = formatTccWaitNotification(locale, params.targetLabel);
        return {
          kind: 'attention.approval',
          title: formatted.title,
          ...(formatted.subtitle ? { subtitle: formatted.subtitle } : {}),
          body: formatted.body,
          deepLink,
          collapseId: `th:${host.hostId}:tcc-wait:${params.runId}`,
          runId: params.runId,
        };
      },
    );
  }

  async function sendTestPush(targetDeviceId?: string): Promise<{
    attempted: number;
    sent: number;
    forwarded: number;
    results: Array<{
      deviceId: string;
      platform: 'ios' | 'android';
      ok: boolean;
      forwarded: boolean;
      outcome?: string;
      error?: string;
    }>;
  }> {
    const regs = options.store.list<RemotePushRegistration>(REMOTE_PUSH_TABLE);
    const host = await options.getHostIdentity();
    const hostLocale = resolveHostLocale();
    const results: Array<{
      deviceId: string;
      platform: 'ios' | 'android';
      ok: boolean;
      forwarded: boolean;
      outcome?: string;
      error?: string;
    }> = [];

    for (const reg of regs) {
      if (targetDeviceId && reg.id !== targetDeviceId) continue;
      const device = options.store.get<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, reg.id);
      if (device && device.status !== 'active') continue;
      const principalId = device?.principalId || OWNER_PRINCIPAL_ID;
      const policy = aclStore.resolvePolicy(principalId);
      if (!targetDeviceId && !isOwnerPolicy(policy)) continue;

      const secretStr = await options.secrets.get(pushSecretVaultKey(reg.id));
      const secretBytes = secretStr ? decodeBase64Url(secretStr) : null;
      if (secretBytes?.byteLength !== 32) {
        results.push({
          deviceId: reg.id,
          platform: reg.platform,
          ok: false,
          forwarded: false,
          error: 'MISSING_SEAL_SECRET',
        });
        continue;
      }
      try {
        const formatted = formatTestPushNotification(reg.locale ?? hostLocale, host.hostName);
        const sealedPayload = sealPushNotification(crypto, secretBytes, {
          hostId: host.hostId,
          hostName: host.hostName,
          kind: 'run.completed',
          title: formatted.title,
          ...(formatted.subtitle ? { subtitle: formatted.subtitle } : {}),
          body: formatted.body,
          deepLink: `tidehand://host/${encodeURIComponent(host.hostId)}/settings/notifications`,
          collapseId: `th:${host.hostId}:test:${now()}`,
        });
        const delivery = await options.deliverToGateway({
          deviceId: reg.id,
          platform: reg.platform,
          pushToken: reg.pushToken,
          ...(reg.apnsEnvironment ? { apnsEnvironment: reg.apnsEnvironment } : {}),
          collapseId: `th:${host.hostId}:test`,
          sealedPayload,
        });
        if (delivery?.unregistered) {
          await unregister(reg.id);
          results.push({
            deviceId: reg.id,
            platform: reg.platform,
            ok: false,
            forwarded: false,
            outcome: 'unregistered',
          });
        } else {
          const ok = !delivery?.error;
          const forwarded = delivery?.forwarded ?? ok;
          results.push({
            deviceId: reg.id,
            platform: reg.platform,
            ok,
            forwarded,
            ...(delivery?.outcome ? { outcome: delivery.outcome } : {}),
            ...(delivery?.error ? { error: delivery.error } : {}),
          });
        }
      } catch (error) {
        results.push({
          deviceId: reg.id,
          platform: reg.platform,
          ok: false,
          forwarded: false,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        secretBytes.fill(0);
      }
    }

    return {
      attempted: results.length,
      sent: results.filter((r) => r.ok).length,
      forwarded: results.filter((r) => r.forwarded).length,
      results,
    };
  }

  function close(): void {
    for (const timer of pendingAttentionTimers.values()) clearTimeout(timer);
    pendingAttentionTimers.clear();
  }

  return {
    register,
    unregister,
    onAttentionCreated,
    onAttentionSettled,
    onMcpAuthRequired,
    onTccWaitAlert,
    onRunSettled,
    sendTestPush,
    close,
  };
}

export type RemotePushService = ReturnType<typeof createRemotePushService>;
