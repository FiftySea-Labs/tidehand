import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Loading, SelectField, Status, SwitchField } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { ChannelItem } from './capability-types';
import { InboundWebhooksSection } from './InboundWebhooksSection';

type PlatformKind = 'weixin' | 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom';

type EditorTarget = PlatformKind | { channel: ChannelItem; autoQr?: boolean };

function platformBadge(item: ChannelItem, t: DesktopTranslate): string {
  switch (item.platform) {
    case 'weixin':
      return t('desktop.settingsRemote.weixin');
    case 'feishu':
      return item.feishuDomain === 'lark' ? 'Lark WS' : t('desktop.settingsRemote.feishuWs');
    case 'telegram':
      return 'Telegram';
    case 'slack':
      return 'Slack';
    case 'discord':
      return 'Discord';
    case 'dingtalk':
      return t('desktop.settingsRemote.dingtalk');
    case 'wecom':
      return t('desktop.settingsRemote.wecom');
  }
}

function defaultChannelName(platform: PlatformKind, t: DesktopTranslate): string {
  switch (platform) {
    case 'weixin':
      return t('desktop.settingsRemote.weixinPersonal');
    case 'feishu':
      return t('desktop.settingsRemote.feishuBot');
    case 'telegram':
      return 'Telegram Bot';
    case 'slack':
      return 'Slack Bot';
    case 'discord':
      return 'Discord Bot';
    case 'dingtalk':
      return t('desktop.settingsRemote.dingtalkRobot');
    case 'wecom':
      return t('desktop.settingsRemote.wecomRobot');
  }
}

function channelDotClass(item: ChannelItem): string {
  if (!item.enabled || item.status === 'offline') return 'status-dot paused';
  if (item.status === 'connected') return 'status-dot active';
  if (item.status === 'connecting') return 'status-dot';
  return 'status-dot warn';
}

export function ChannelSettings() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const channels = createHostQuery<ChannelItem[]>('channels.list', () => ({}), true);
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}), true);
  const [editor, setEditor] = createSignal<EditorTarget>();

  const botName = (botId?: string) => bots.data()?.find((bot) => bot.id === botId)?.name;

  return (
    <>
      <div class="model-settings-header" data-setting-target="channels.list">
        <div class="model-settings-top">
          <h2>{t('desktop.base.channels')}</h2>
          <RemoteLockBox inline class="live-actions model-settings-actions">
            <Action primary icon="plus" onClick={() => setEditor('weixin')}>
              {t('desktop.base.addChannel')}
            </Action>
          </RemoteLockBox>
        </div>
      </div>

      <Loading active={channels.loading()} />
      <ErrorNotice error={channels.error()} onRetry={channels.refresh} />

      <RemoteLockBox class="apps-connected-panel">
        <Show
          when={channels.data()?.length}
          fallback={
            <Show when={!channels.loading()}>
              <ul class="apps-catalog-grid">
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>{t('desktop.settingsRemote.weixinPersonal')}</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.weixinQrBadge')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.weixinCatalogDesc')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('weixin')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>{t('desktop.settingsRemote.feishuLark')}</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.websocketLocal')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.connectASelfBuiltFeishu')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('feishu')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>Telegram</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.longPollingLocal')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.connectATelegramBotUsing')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('telegram')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>Slack</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.botApiBlockKit')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.connectASlackAppUsing')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('slack')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>Discord</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.botRestComponents')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.connectADiscordBotToken')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('discord')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>{t('desktop.settingsRemote.dingtalk2')}</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.dingtalkStreamBadge')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.connectADingtalkCustomRobot')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('dingtalk')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>{t('desktop.settingsRemote.wecom2')}</strong>
                      <span class="status-chip">{t('desktop.settingsRemote.wecomWsBadge')}</span>
                    </div>
                    <p class="muted">{t('desktop.settingsRemote.connectAnEnterpriseWechatGroup')}</p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('wecom')}>{t('common.action.connect')}</Action>
                  </div>
                </li>
              </ul>
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={channels.data()}>
              {(item) => (
                <li class="live-row app-server-row" data-setting-target={`channels.item.${item.id}`}>
                  <div class="live-step-head">
                    <div class="apps-catalog-title">
                      <span class={channelDotClass(item)} />
                      <strong>{item.name}</strong>
                      <span class="status-chip">{platformBadge(item, t)}</span>
                      <Show
                        when={item.ownerUserId}
                        fallback={<span class="status-chip">{t('desktop.settingsRemote.waitingFirstDm')}</span>}
                      >
                        <span class="status-chip passed">{t('desktop.settingsRemote.ownerBound')}</span>
                      </Show>
                    </div>
                    <Status value={item.enabled ? item.status : 'offline'} />
                  </div>
                  <p class="muted app-server-target">
                    {botName(item.defaultBotId)
                      ? t('desktop.settingsRemote.defaultBot', { defaultBotId: botName(item.defaultBotId) ?? '' })
                      : t('desktop.settingsRemote.noDefaultBotSelected')}
                    {' · '}
                    {item.platform === 'weixin'
                      ? t('desktop.settingsRemote.weixinDmOnlySummary')
                      : item.groupPolicy === 'mention_only'
                        ? t('desktop.settingsRemote.groupMentionOwnerDmApproval')
                        : t('desktop.settingsRemote.groupsDisabled')}
                  </p>
                  <Show when={item.errorCode ?? item.lastDeliveryError}>
                    {(code) => (
                      <div class="weixin-error-recovery">
                        <ErrorNotice error={code()} />
                        <Show when={item.platform === 'weixin' && item.errorCode === 'WEIXIN_SESSION_EXPIRED'}>
                          <div class="live-actions">
                            <Action primary onClick={() => setEditor({ channel: item, autoQr: true })}>
                              {t('desktop.settingsRemote.weixinRescanQr')}
                            </Action>
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                  <div class="live-actions row-secondary">
                    <Action onClick={() => setEditor({ channel: item })}>{t('desktop.base.edit')}</Action>
                    <CommandButton
                      action="channels.reconnect"
                      label={t('desktop.settingsRemote.reconnect')}
                      disabled={!item.enabled}
                      input={() => ({ id: item.id, expectedVersion: item.version })}
                    />
                    <Show when={item.status === 'connected' && item.ownerDmChatId}>
                      <CommandButton
                        action="channels.testSend"
                        label={t('desktop.settingsRemote.testMessage')}
                        input={() => ({ id: item.id, expectedVersion: item.version })}
                      />
                    </Show>
                    <CommandButton
                      action="channels.setEnabled"
                      label={item.enabled ? t('desktop.bots.pause') : t('common.action.enable')}
                      input={() => ({ id: item.id, expectedVersion: item.version, enabled: !item.enabled })}
                    />
                    <CommandButton
                      action="channels.delete"
                      label={t('common.action.remove')}
                      confirm={t('desktop.settingsRemote.removeThisChannelConnection')}
                      input={() => ({ id: item.id, expectedVersion: item.version })}
                    />
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <InboundWebhooksSection />
      </RemoteLockBox>

      <Show when={editor()} keyed>
        {(current) => (
          <ChannelEditorModal
            initialPlatform={typeof current === 'string' ? current : current.channel.platform}
            channel={typeof current === 'string' ? undefined : current.channel}
            autoQr={typeof current !== 'string' && current.autoQr === true}
            bots={bots.data() ?? []}
            onClose={() => {
              setEditor(undefined);
              refreshHostViews();
              channels.refresh();
            }}
          />
        )}
      </Show>
    </>
  );
}

function ChannelEditorModal(props: {
  initialPlatform: PlatformKind;
  channel?: ChannelItem;
  autoQr?: boolean;
  bots: Bot[];
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [platform, setPlatform] = createSignal<PlatformKind>(props.channel?.platform ?? props.initialPlatform);
  const [name, setName] = createSignal(props.channel?.name ?? defaultChannelName(props.initialPlatform, t));
  const [feishuDomain, setFeishuDomain] = createSignal<'feishu' | 'lark'>(props.channel?.feishuDomain ?? 'feishu');
  const [feishuAuthMode, setFeishuAuthMode] = createSignal<'qr' | 'manual'>(props.channel ? 'manual' : 'qr');
  const [qrState, setQrState] = createSignal<{
    runId: number;
    status: 'pending' | 'connecting' | 'connected' | 'denied' | 'expired' | 'cancelled' | 'error';
    verificationUrl?: string;
    qrDataUrl?: string;
    userCode?: string;
    domain: 'feishu' | 'lark';
    expiresAt?: number;
    errorCode?: string;
  }>();
  const [qrLoading, setQrLoading] = createSignal(false);
  const [qrError, setQrError] = createSignal<string>();
  let qrPollTimer: ReturnType<typeof setInterval> | undefined;

  const [wxQrState, setWxQrState] = createSignal<{
    runId: number;
    status: 'pending' | 'scanned' | 'verify_required' | 'connecting' | 'connected' | 'expired' | 'cancelled' | 'error';
    qrDataUrl?: string;
    expiresAt?: number;
    channelId?: string;
    errorCode?: string;
    verifyRetry?: boolean;
  }>();
  const [wxQrLoading, setWxQrLoading] = createSignal(false);
  const [wxQrError, setWxQrError] = createSignal<string>();
  const [wxVerifyCode, setWxVerifyCode] = createSignal('');
  const [wxVerifySubmitting, setWxVerifySubmitting] = createSignal(false);
  let wxQrPollTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let wxAttemptSeq = 0;

  function stopQrPolling() {
    if (qrPollTimer) {
      clearInterval(qrPollTimer);
      qrPollTimer = undefined;
    }
  }

  function cancelQrSession() {
    stopQrPolling();
    const current = qrState();
    if (current && (current.status === 'pending' || current.status === 'connecting')) {
      void invoke('channels.feishu.qrCancel', { runId: current.runId }).catch(() => {});
    }
    setQrState(undefined);
  }

  function stopWxQrPolling() {
    if (wxQrPollTimer) {
      clearInterval(wxQrPollTimer);
      wxQrPollTimer = undefined;
    }
  }

  function cancelWxQrSession() {
    wxAttemptSeq += 1;
    stopWxQrPolling();
    const current = wxQrState();
    const inFlight = wxQrLoading();
    if (
      inFlight ||
      (current &&
        (current.status === 'pending' ||
          current.status === 'scanned' ||
          current.status === 'verify_required' ||
          current.status === 'connecting'))
    ) {
      void invoke('channels.weixin.qrCancel', current ? { runId: current.runId } : {}).catch(() => {});
    }
    setWxQrState(undefined);
    setWxVerifyCode('');
  }

  onCleanup(() => {
    disposed = true;
    cancelQrSession();
    cancelWxQrSession();
  });

  async function startWeixinQr() {
    cancelWxQrSession();
    const attempt = ++wxAttemptSeq;
    setWxQrLoading(true);
    setWxQrError(undefined);
    try {
      const started = await invoke<NonNullable<ReturnType<typeof wxQrState>>>('channels.weixin.qrBegin', {
        channelId: props.channel?.id,
        name: name().trim() || defaultChannelName('weixin', t),
        defaultBotId: defaultBotId() || undefined,
        pushSchedules: pushSchedules(),
        pushScheduleApprovals: pushScheduleApprovals(),
        pushFollowUps: pushFollowUps(),
        weixinQuoteCacheEnabled: weixinQuoteCacheEnabled(),
      });
      if (disposed || attempt !== wxAttemptSeq) {
        if (started.status !== 'cancelled') {
          void invoke('channels.weixin.qrCancel', { runId: started.runId }).catch(() => {});
        }
        return;
      }
      if (started.status === 'cancelled') return;
      setWxQrState(started);
      wxQrPollTimer = setInterval(() => {
        if (disposed || attempt !== wxAttemptSeq) {
          stopWxQrPolling();
          return;
        }
        void invoke<ReturnType<typeof wxQrState> | null>('channels.weixin.qrStatus', { runId: started.runId })
          .then((next) => {
            if (disposed || attempt !== wxAttemptSeq || !next) return;
            setWxQrState(next);
            if (next.status === 'connected') {
              stopWxQrPolling();
              props.onClose();
            } else if (next.status === 'expired' || next.status === 'cancelled' || next.status === 'error') {
              stopWxQrPolling();
            }
          })
          .catch(() => {});
      }, 1500);
    } catch (err) {
      if (disposed || attempt !== wxAttemptSeq) return;
      setWxQrError(err instanceof Error ? err.message : 'WEIXIN_NETWORK_OFFLINE');
    } finally {
      if (!disposed && attempt === wxAttemptSeq) {
        setWxQrLoading(false);
      }
    }
  }

  async function submitWeixinVerifyCode() {
    const current = wxQrState();
    const code = wxVerifyCode().trim();
    if (!current || !code) return;
    setWxVerifySubmitting(true);
    setWxQrError(undefined);
    try {
      const next = await invoke<NonNullable<ReturnType<typeof wxQrState>>>('channels.weixin.qrSubmitCode', {
        runId: current.runId,
        code,
      });
      setWxQrState(next);
      setWxVerifyCode('');
    } catch (err) {
      setWxQrError(err instanceof Error ? err.message : 'WEIXIN_PROTOCOL_ERROR');
    } finally {
      setWxVerifySubmitting(false);
    }
  }

  async function startFeishuQr() {
    cancelQrSession();
    setQrLoading(true);
    setQrError(undefined);
    try {
      const started = await invoke<NonNullable<ReturnType<typeof qrState>>>('channels.feishu.qrBegin', {
        channelId: props.channel?.id,
        name: name().trim() || defaultChannelName('feishu', t),
        defaultBotId: defaultBotId() || undefined,
        groupPolicy: groupPolicy(),
        pushSchedules: pushSchedules(),
        pushScheduleApprovals: pushScheduleApprovals(),
        pushFollowUps: pushFollowUps(),
        feishuDomain: feishuDomain(),
      });
      setQrState(started);
      qrPollTimer = setInterval(() => {
        void invoke<ReturnType<typeof qrState> | null>('channels.feishu.qrStatus', { runId: started.runId })
          .then((next) => {
            if (!next) return;
            setQrState(next);
            if (next.status === 'connected') {
              stopQrPolling();
              props.onClose();
            } else if (
              next.status === 'denied' ||
              next.status === 'expired' ||
              next.status === 'cancelled' ||
              next.status === 'error'
            ) {
              stopQrPolling();
            }
          })
          .catch(() => {});
      }, 2000);
    } catch (err) {
      setQrError(err instanceof Error ? err.message : 'FEISHU_QR_REGISTER_FAILED');
    } finally {
      setQrLoading(false);
    }
  }
  const [appId, setAppId] = createSignal('');
  const [appSecret, setAppSecret] = createSignal('');
  const [botToken, setBotToken] = createSignal('');
  const [slackAppToken, setSlackAppToken] = createSignal('');
  const [dingtalkMode, setDingtalkMode] = createSignal<'stream' | 'webhook'>(
    props.channel?.platform === 'dingtalk' && props.channel.secretNames?.includes('webhookUrl') ? 'webhook' : 'stream',
  );
  const [dingtalkClientId, setDingtalkClientId] = createSignal('');
  const [dingtalkClientSecret, setDingtalkClientSecret] = createSignal('');
  const [wecomMode, setWecomMode] = createSignal<'ws' | 'webhook'>(
    props.channel?.platform === 'wecom' && props.channel.secretNames?.includes('webhookUrl') ? 'webhook' : 'ws',
  );
  const [wecomBotId, setWecomBotId] = createSignal('');
  const [wecomSecret, setWecomSecret] = createSignal('');
  const [webhookUrl, setWebhookUrl] = createSignal('');
  const [webhookSecret, setWebhookSecret] = createSignal('');
  const [defaultBotId, setDefaultBotId] = createSignal(props.channel?.defaultBotId ?? props.bots[0]?.id ?? '');
  const [groupPolicy, setGroupPolicy] = createSignal<'mention_only' | 'disabled'>(
    props.channel?.groupPolicy ?? 'mention_only',
  );
  const [pushSchedules, setPushSchedules] = createSignal(props.channel?.pushSchedules ?? false);
  const [pushScheduleApprovals, setPushScheduleApprovals] = createSignal(props.channel?.pushScheduleApprovals ?? false);
  const [pushFollowUps, setPushFollowUps] = createSignal(props.channel?.pushFollowUps ?? false);
  const [weixinQuoteCacheEnabled, setWeixinQuoteCacheEnabled] = createSignal(
    props.channel?.weixinQuoteCacheEnabled ?? true,
  );
  const [ownerUserId, setOwnerUserId] = createSignal(props.channel?.ownerUserId ?? '');

  let autoQrTriggered = false;
  createEffect(
    () => Boolean(props.autoQr && platform() === 'weixin'),
    (shouldStart) => {
      if (shouldStart && !autoQrTriggered) {
        autoQrTriggered = true;
        void startWeixinQr();
      }
    },
  );

  // Keep an active QR registration's commit metadata synchronized with form edits.
  createEffect(
    () => {
      const current = wxQrState();
      if (
        !current ||
        (current.status !== 'pending' && current.status !== 'scanned' && current.status !== 'verify_required')
      ) {
        return undefined;
      }
      return {
        runId: current.runId,
        name: name().trim() || defaultChannelName('weixin', t),
        defaultBotId: defaultBotId(),
        pushSchedules: pushSchedules(),
        pushScheduleApprovals: pushScheduleApprovals(),
        pushFollowUps: pushFollowUps(),
        weixinQuoteCacheEnabled: weixinQuoteCacheEnabled(),
      };
    },
    (patch) => {
      if (!patch || disposed) return;
      void invoke('channels.weixin.qrUpdateOptions', patch).catch(() => {});
    },
  );

  const isDualModePlatform = () => platform() === 'dingtalk' || platform() === 'wecom';
  const hasCredentialsInput = () =>
    platform() === 'weixin'
      ? false
      : platform() === 'feishu'
        ? Boolean(appId().trim() && appSecret().trim())
        : platform() === 'dingtalk'
          ? dingtalkMode() === 'stream'
            ? Boolean(dingtalkClientId().trim() && dingtalkClientSecret().trim())
            : Boolean(webhookUrl().trim())
          : platform() === 'wecom'
            ? wecomMode() === 'ws'
              ? Boolean(wecomBotId().trim() && wecomSecret().trim())
              : Boolean(webhookUrl().trim())
            : platform() === 'slack'
              ? Boolean(botToken().trim() || (props.channel && slackAppToken().trim()))
              : Boolean(botToken().trim());
  const canSubmit = () =>
    Boolean(name().trim()) &&
    (Boolean(props.channel) || (platform() === 'slack' ? Boolean(botToken().trim()) : hasCredentialsInput()));

  return (
    <Modal
      title={props.channel ? t('desktop.settingsRemote.editChannel') : t('desktop.settingsRemote.connectChannel')}
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!canSubmit()}
        hideSubmit={!props.channel && platform() === 'weixin'}
        onSubmit={() => {
          const creds = hasCredentialsInput()
            ? platform() === 'feishu'
              ? { appId: appId().trim(), appSecret: appSecret().trim() }
              : platform() === 'dingtalk'
                ? dingtalkMode() === 'stream'
                  ? { clientId: dingtalkClientId().trim(), clientSecret: dingtalkClientSecret().trim() }
                  : {
                      webhookUrl: webhookUrl().trim(),
                      ...(webhookSecret().trim() ? { secret: webhookSecret().trim() } : {}),
                    }
                : platform() === 'wecom'
                  ? wecomMode() === 'ws'
                    ? { botId: wecomBotId().trim(), secret: wecomSecret().trim() }
                    : { webhookUrl: webhookUrl().trim() }
                  : platform() === 'slack'
                    ? {
                        ...(botToken().trim() ? { botToken: botToken().trim() } : {}),
                        ...(slackAppToken().trim() ? { appToken: slackAppToken().trim() } : {}),
                      }
                    : { botToken: botToken().trim() }
            : undefined;
          return invoke('channels.save', {
            id: props.channel?.id,
            expectedVersion: props.channel?.version,
            platform: platform(),
            name: name().trim(),
            defaultBotId: defaultBotId(),
            groupPolicy: platform() === 'weixin' ? 'disabled' : groupPolicy(),
            pushSchedules: pushSchedules(),
            pushScheduleApprovals: pushScheduleApprovals(),
            pushFollowUps: pushFollowUps(),
            ...(platform() === 'feishu' ? { feishuDomain: feishuDomain() } : {}),
            ...(platform() === 'weixin' ? { weixinQuoteCacheEnabled: weixinQuoteCacheEnabled() } : {}),
            ...(creds ? { credentials: creds } : {}),
            ...(ownerUserId().trim() !== (props.channel?.ownerUserId ?? '')
              ? { ownerUserId: ownerUserId().trim() }
              : {}),
          });
        }}
        onSuccess={props.onClose}
      >
        <Show when={!props.channel}>
          <SelectField
            label={t('desktop.settingsRemote.platform')}
            value={platform()}
            onChange={(value) => {
              const next = value as PlatformKind;
              cancelQrSession();
              cancelWxQrSession();
              setPlatform(next);
              setName(defaultChannelName(next, t));
            }}
            items={[
              { value: 'weixin', label: t('desktop.settingsRemote.weixinPersonal') },
              { value: 'feishu', label: t('desktop.settingsRemote.feishuLark') },
              { value: 'telegram', label: 'Telegram' },
              { value: 'slack', label: 'Slack' },
              { value: 'discord', label: 'Discord' },
              { value: 'dingtalk', label: t('desktop.settingsRemote.dingtalk2') },
              { value: 'wecom', label: t('desktop.settingsRemote.wecom2') },
            ]}
          />
        </Show>

        <Field label={t('desktop.base.name')} required value={name()} onInput={setName} />

        <Show
          when={platform() === 'weixin'}
          fallback={
            <Show
              when={platform() === 'feishu'}
              fallback={
                <Show
                  when={isDualModePlatform()}
                  fallback={
                    <>
                      <Field
                        label={
                          platform() === 'slack'
                            ? 'Bot User OAuth Token (xoxb-…)'
                            : platform() === 'discord'
                              ? 'Discord Bot Token'
                              : t('desktop.settingsRemote.botTokenBotfather')
                        }
                        type="password"
                        required={!props.channel}
                        value={botToken()}
                        onInput={setBotToken}
                        placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved') : ''}
                      />
                      <Show when={platform() === 'slack'}>
                        <Field
                          label={t('desktop.settingsRemote.slackAppTokenOptional')}
                          type="password"
                          value={slackAppToken()}
                          onInput={setSlackAppToken}
                          placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved') : 'xapp-...'}
                        />
                        <p class="muted">{t('desktop.settingsRemote.slackAppTokenHint')}</p>
                      </Show>
                    </>
                  }
                >
                  <Show when={platform() === 'dingtalk'}>
                    <div class="field">
                      <span>{t('desktop.settingsRemote.connectionMethod')}</span>
                      <ChoiceGroup
                        label={t('desktop.settingsRemote.connectionMethod')}
                        value={dingtalkMode()}
                        onChange={setDingtalkMode}
                        items={[
                          { value: 'stream', label: t('desktop.settingsRemote.dingtalkStreamMode') },
                          { value: 'webhook', label: t('desktop.settingsRemote.legacyWebhookMode') },
                        ]}
                      />
                    </div>
                    <Show
                      when={dingtalkMode() === 'stream'}
                      fallback={
                        <>
                          <Field
                            label={t('desktop.settingsRemote.webhookUrlHttps')}
                            type="url"
                            required={!props.channel}
                            value={webhookUrl()}
                            onInput={setWebhookUrl}
                            placeholder={
                              props.channel
                                ? t('desktop.settingsRemote.leaveEmptyToKeepSaved2')
                                : 'https://oapi.dingtalk.com/robot/send?access_token=...'
                            }
                          />
                          <Field
                            label={t('desktop.settingsRemote.signingSecretOptional')}
                            type="password"
                            value={webhookSecret()}
                            onInput={setWebhookSecret}
                            placeholder="SEC..."
                          />
                        </>
                      }
                    >
                      <Field
                        label={t('desktop.settingsRemote.dingtalkClientId')}
                        required={!props.channel}
                        value={dingtalkClientId()}
                        onInput={setDingtalkClientId}
                        placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved2') : 'ding...'}
                      />
                      <Field
                        label={t('desktop.settingsRemote.dingtalkClientSecret')}
                        type="password"
                        required={!props.channel}
                        value={dingtalkClientSecret()}
                        onInput={setDingtalkClientSecret}
                        placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved3') : ''}
                      />
                    </Show>
                  </Show>
                  <Show when={platform() === 'wecom'}>
                    <div class="field">
                      <span>{t('desktop.settingsRemote.connectionMethod')}</span>
                      <ChoiceGroup
                        label={t('desktop.settingsRemote.connectionMethod')}
                        value={wecomMode()}
                        onChange={setWecomMode}
                        items={[
                          { value: 'ws', label: t('desktop.settingsRemote.wecomWsMode') },
                          { value: 'webhook', label: t('desktop.settingsRemote.legacyWebhookMode') },
                        ]}
                      />
                    </div>
                    <Show
                      when={wecomMode() === 'ws'}
                      fallback={
                        <Field
                          label={t('desktop.settingsRemote.webhookUrlHttps')}
                          type="url"
                          required={!props.channel}
                          value={webhookUrl()}
                          onInput={setWebhookUrl}
                          placeholder={
                            props.channel
                              ? t('desktop.settingsRemote.leaveEmptyToKeepSaved2')
                              : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'
                          }
                        />
                      }
                    >
                      <Field
                        label={t('desktop.settingsRemote.wecomBotId')}
                        required={!props.channel}
                        value={wecomBotId()}
                        onInput={setWecomBotId}
                        placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved2') : ''}
                      />
                      <Field
                        label={t('desktop.settingsRemote.wecomSecret')}
                        type="password"
                        required={!props.channel}
                        value={wecomSecret()}
                        onInput={setWecomSecret}
                        placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved3') : ''}
                      />
                    </Show>
                  </Show>
                </Show>
              }
            >
              <div class="field">
                <span>{t('desktop.settingsRemote.region')}</span>
                <ChoiceGroup
                  label={t('desktop.settingsRemote.region')}
                  value={feishuDomain()}
                  onChange={setFeishuDomain}
                  items={[
                    { value: 'feishu', label: t('desktop.settingsRemote.feishuChina') },
                    { value: 'lark', label: 'Lark (Global)' },
                  ]}
                />
              </div>
              <div class="field">
                <span>{t('desktop.settingsRemote.connectionMethod')}</span>
                <ChoiceGroup
                  label={t('desktop.settingsRemote.connectionMethod')}
                  value={feishuAuthMode()}
                  onChange={(mode) => {
                    setFeishuAuthMode(mode);
                    if (mode === 'manual') cancelQrSession();
                  }}
                  items={[
                    { value: 'qr', label: t('desktop.settingsRemote.scanQrRecommended') },
                    { value: 'manual', label: t('desktop.settingsRemote.manualAppIdSecret') },
                  ]}
                />
              </div>
              <Show
                when={feishuAuthMode() === 'manual'}
                fallback={
                  <div class="feishu-qr-box">
                    <Show
                      when={qrState()?.qrDataUrl}
                      fallback={
                        <div class="feishu-qr-empty">
                          <p class="muted">{t('desktop.settingsRemote.scanWithFeishuOrLark')}</p>
                          <Action primary disabled={qrLoading()} onClick={() => void startFeishuQr()}>
                            {qrLoading()
                              ? t('desktop.settingsRemote.generatingQr')
                              : t('desktop.settingsRemote.generateQrCode')}
                          </Action>
                        </div>
                      }
                    >
                      {(qrUrl) => (
                        <div class="feishu-qr-active">
                          <img class="feishu-qr-img" src={qrUrl()} alt={t('desktop.settingsRemote.feishuQrCode')} />
                          <div class="feishu-qr-info">
                            <strong>
                              {qrState()?.status === 'connecting'
                                ? t('desktop.settingsRemote.authorizedConnecting')
                                : qrState()?.status === 'expired'
                                  ? t('desktop.settingsRemote.qrCodeExpired')
                                  : qrState()?.status === 'denied'
                                    ? t('desktop.settingsRemote.authorizationDeclined')
                                    : qrState()?.status === 'error'
                                      ? t('desktop.settingsRemote.bindingFailed')
                                      : t('desktop.settingsRemote.scanWithFeishuLark')}
                            </strong>
                            <Show when={qrState()?.userCode}>
                              <span class="muted">
                                {t('desktop.settingsRemote.code')} <code>{qrState()!.userCode}</code>
                              </span>
                            </Show>
                            <div class="live-actions">
                              <Action onClick={() => void startFeishuQr()}>
                                {t('desktop.settingsRemote.refreshQr')}
                              </Action>
                              <Action onClick={cancelQrSession}>{t('common.action.cancel')}</Action>
                            </div>
                          </div>
                        </div>
                      )}
                    </Show>
                    <Show when={qrError() ?? qrState()?.errorCode}>{(err) => <ErrorNotice error={err()} />}</Show>
                  </div>
                }
              >
                <Field
                  label="App ID"
                  required={!props.channel}
                  value={appId()}
                  onInput={setAppId}
                  placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved2') : 'cli_...'}
                />
                <Field
                  label="App Secret"
                  type="password"
                  required={!props.channel}
                  value={appSecret()}
                  onInput={setAppSecret}
                  placeholder={props.channel ? t('desktop.settingsRemote.leaveEmptyToKeepSaved3') : ''}
                />
              </Show>
            </Show>
          }
        >
          <div class="feishu-qr-box">
            <Show
              when={wxQrState()?.qrDataUrl}
              fallback={
                <div class="feishu-qr-empty">
                  <p class="muted">{t('desktop.settingsRemote.weixinScanHint')}</p>
                  <Action primary disabled={wxQrLoading()} onClick={() => void startWeixinQr()}>
                    {wxQrLoading()
                      ? t('desktop.settingsRemote.generatingQr')
                      : props.channel
                        ? t('desktop.settingsRemote.weixinRescanQr')
                        : t('desktop.settingsRemote.generateQrCode')}
                  </Action>
                </div>
              }
            >
              {(qrUrl) => (
                <div class="feishu-qr-active">
                  <img class="feishu-qr-img" src={qrUrl()} alt={t('desktop.settingsRemote.weixinQrCode')} />
                  <div class="feishu-qr-info">
                    <strong>
                      {wxQrState()?.status === 'connecting'
                        ? t('desktop.settingsRemote.authorizedConnecting')
                        : wxQrState()?.status === 'scanned'
                          ? t('desktop.settingsRemote.weixinScannedConfirm')
                          : wxQrState()?.status === 'verify_required'
                            ? wxQrState()?.verifyRetry
                              ? t('desktop.settingsRemote.weixinVerifyRetry')
                              : t('desktop.settingsRemote.weixinVerifyRequired')
                            : wxQrState()?.status === 'expired'
                              ? t('desktop.settingsRemote.qrCodeExpired')
                              : wxQrState()?.status === 'error'
                                ? t('desktop.settingsRemote.bindingFailed')
                                : t('desktop.settingsRemote.weixinScanHint')}
                    </strong>
                    <Show when={wxQrState()?.status === 'verify_required'}>
                      <div class="weixin-verify-row">
                        <input
                          class="weixin-verify-input"
                          type="text"
                          inputmode="numeric"
                          value={wxVerifyCode()}
                          onInput={(e) => setWxVerifyCode(e.currentTarget.value)}
                          placeholder={t('desktop.settingsRemote.weixinVerifyPlaceholder')}
                        />
                        <Action
                          primary
                          disabled={wxVerifySubmitting() || !wxVerifyCode().trim()}
                          onClick={() => void submitWeixinVerifyCode()}
                        >
                          {t('desktop.settingsRemote.weixinVerifySubmit')}
                        </Action>
                      </div>
                    </Show>
                    <div class="live-actions">
                      <Action onClick={() => void startWeixinQr()}>{t('desktop.settingsRemote.refreshQr')}</Action>
                      <Action onClick={cancelWxQrSession}>{t('common.action.cancel')}</Action>
                    </div>
                  </div>
                </div>
              )}
            </Show>
            <Show when={wxQrError() ?? wxQrState()?.errorCode}>{(err) => <ErrorNotice error={err()} />}</Show>
          </div>
        </Show>

        <SelectField
          label={t('desktop.settingsRemote.defaultBot2')}
          value={defaultBotId()}
          onChange={setDefaultBotId}
          items={[
            { value: '', label: t('desktop.settingsRemote.noneSelected') },
            ...props.bots.map((bot) => ({ value: bot.id, label: bot.name })),
          ]}
        />

        <Show
          when={platform() === 'weixin'}
          fallback={
            <div class="field">
              <span>{t('desktop.settingsRemote.groupChats')}</span>
              <ChoiceGroup
                label={t('desktop.settingsRemote.groupChats')}
                value={groupPolicy()}
                onChange={setGroupPolicy}
                items={[
                  { value: 'mention_only', label: t('desktop.settingsRemote.mentionOnly') },
                  { value: 'disabled', label: t('desktop.settingsRemote.disabled') },
                ]}
              />
            </div>
          }
        >
          <p class="muted weixin-channel-note">{t('desktop.settingsRemote.weixinDmOnlyNote')}</p>
        </Show>

        <SwitchField
          label={t('desktop.settingsRemote.pushScheduledRunSummaries')}
          description={
            platform() === 'weixin'
              ? t('desktop.settingsRemote.weixinScheduleWindowHint')
              : t('desktop.settingsRemote.sendRedactedResultsToOwner')
          }
          checked={pushSchedules()}
          onChange={setPushSchedules}
        />
        <SwitchField
          label={t('desktop.settingsRemote.forwardScheduledApprovalsToOwner')}
          description={t('desktop.settingsRemote.sendInteractiveApprovalCardsWhen')}
          checked={pushScheduleApprovals()}
          onChange={setPushScheduleApprovals}
        />
        <SwitchField
          label={t('desktop.settingsRemote.pushBotFollowUps')}
          checked={pushFollowUps()}
          onChange={setPushFollowUps}
        />

        <details class="live-disclosure">
          <summary>{t('desktop.settingsRemote.ownerAccessSecurity')}</summary>
          <Show
            when={platform() === 'weixin'}
            fallback={
              <>
                <p class="muted">{t('desktop.settingsRemote.firstDirectMessageAutomaticallyClaims')}</p>
                <Field
                  label={t('desktop.settingsRemote.ownerUserIdOptional')}
                  value={ownerUserId()}
                  onInput={setOwnerUserId}
                  placeholder={platform() === 'feishu' ? 'ou_...' : '123456789'}
                />
              </>
            }
          >
            <p class="muted">{t('desktop.settingsRemote.weixinOwnerAutoNote')}</p>
            <SwitchField
              label={t('desktop.settingsRemote.weixinQuoteCacheLabel')}
              description={t('desktop.settingsRemote.weixinQuoteCacheDesc')}
              checked={weixinQuoteCacheEnabled()}
              onChange={setWeixinQuoteCacheEnabled}
            />
          </Show>
        </details>
      </LiveForm>
    </Modal>
  );
}
