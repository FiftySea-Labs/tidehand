import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Loading, SelectField, Status, SwitchField } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { ChannelItem } from './capability-types';
import { InboundWebhooksSection } from './InboundWebhooksSection';

type PlatformKind = 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom';

function platformBadge(item: ChannelItem, t: DesktopTranslate): string {
  switch (item.platform) {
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
  const channels = createHostQuery<ChannelItem[]>('channels.list', () => (remote.isRemote() ? undefined : {}), true);
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}), true);
  const [editor, setEditor] = createSignal<ChannelItem | PlatformKind>();

  const botName = (botId?: string) => bots.data()?.find((bot) => bot.id === botId)?.name;

  return (
    <>
      <div class="model-settings-header" data-setting-target="channels.list">
        <div class="model-settings-top">
          <h2>{t('desktop.base.channels')}</h2>
          <RemoteLockBox inline class="live-actions model-settings-actions">
            <Action primary icon="plus" onClick={() => setEditor('feishu')}>
              {t('desktop.base.addChannel')}
            </Action>
          </RemoteLockBox>
        </div>
      </div>

      <RemoteLockBox class="apps-connected-panel">
        <Loading active={channels.loading()} />
        <ErrorNotice error={channels.error()} onRetry={channels.refresh} />

        <Show
          when={channels.data()?.length}
          fallback={
            <Show when={!channels.loading()}>
              <ul class="apps-catalog-grid">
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
                      <span class="status-chip">{t('desktop.settingsRemote.hmacSha256Webhook')}</span>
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
                      <span class="status-chip">{t('desktop.settingsRemote.markdownWebhook')}</span>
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
                    {item.groupPolicy === 'mention_only'
                      ? t('desktop.settingsRemote.groupMentionOwnerDmApproval')
                      : t('desktop.settingsRemote.groupsDisabled')}
                  </p>
                  <Show when={item.errorCode}>
                    <ErrorNotice error={item.errorCode} />
                  </Show>
                  <div class="live-actions row-secondary">
                    <Action onClick={() => setEditor(item)}>{t('desktop.base.edit')}</Action>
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
            initialPlatform={typeof current === 'string' ? current : current.platform}
            channel={typeof current === 'string' ? undefined : current}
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

  onCleanup(() => {
    cancelQrSession();
  });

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
  const [webhookUrl, setWebhookUrl] = createSignal('');
  const [webhookSecret, setWebhookSecret] = createSignal('');
  const [defaultBotId, setDefaultBotId] = createSignal(props.channel?.defaultBotId ?? props.bots[0]?.id ?? '');
  const [groupPolicy, setGroupPolicy] = createSignal<'mention_only' | 'disabled'>(
    props.channel?.groupPolicy ?? 'mention_only',
  );
  const [pushSchedules, setPushSchedules] = createSignal(props.channel?.pushSchedules ?? true);
  const [pushScheduleApprovals, setPushScheduleApprovals] = createSignal(props.channel?.pushScheduleApprovals ?? false);
  const [pushFollowUps, setPushFollowUps] = createSignal(props.channel?.pushFollowUps ?? true);
  const [ownerUserId, setOwnerUserId] = createSignal(props.channel?.ownerUserId ?? '');

  const isWebhookPlatform = () => platform() === 'dingtalk' || platform() === 'wecom';
  const hasCredentialsInput = () =>
    platform() === 'feishu'
      ? Boolean(appId().trim() && appSecret().trim())
      : isWebhookPlatform()
        ? Boolean(webhookUrl().trim())
        : Boolean(botToken().trim());
  const canSubmit = () => Boolean(name().trim()) && (Boolean(props.channel) || hasCredentialsInput());

  return (
    <Modal
      title={props.channel ? t('desktop.settingsRemote.editChannel') : t('desktop.settingsRemote.connectChannel')}
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!canSubmit()}
        onSubmit={() => {
          const creds = hasCredentialsInput()
            ? platform() === 'feishu'
              ? { appId: appId().trim(), appSecret: appSecret().trim() }
              : platform() === 'dingtalk'
                ? {
                    webhookUrl: webhookUrl().trim(),
                    ...(webhookSecret().trim() ? { secret: webhookSecret().trim() } : {}),
                  }
                : platform() === 'wecom'
                  ? { webhookUrl: webhookUrl().trim() }
                  : { botToken: botToken().trim() }
            : undefined;
          return invoke('channels.save', {
            id: props.channel?.id,
            expectedVersion: props.channel?.version,
            platform: platform(),
            name: name().trim(),
            defaultBotId: defaultBotId(),
            groupPolicy: groupPolicy(),
            pushSchedules: pushSchedules(),
            pushScheduleApprovals: pushScheduleApprovals(),
            pushFollowUps: pushFollowUps(),
            ...(platform() === 'feishu' ? { feishuDomain: feishuDomain() } : {}),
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
              setPlatform(next);
              setName(defaultChannelName(next, t));
            }}
            items={[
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
          when={platform() === 'feishu'}
          fallback={
            <Show
              when={isWebhookPlatform()}
              fallback={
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
              }
            >
              <Field
                label={t('desktop.settingsRemote.webhookUrlHttps')}
                type="url"
                required={!props.channel}
                value={webhookUrl()}
                onInput={setWebhookUrl}
                placeholder={
                  platform() === 'dingtalk'
                    ? 'https://oapi.dingtalk.com/robot/send?access_token=...'
                    : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'
                }
              />
              <Show when={platform() === 'dingtalk'}>
                <Field
                  label={t('desktop.settingsRemote.signingSecretOptional')}
                  type="password"
                  value={webhookSecret()}
                  onInput={setWebhookSecret}
                  placeholder="SEC..."
                />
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
                          <Action onClick={() => void startFeishuQr()}>{t('desktop.settingsRemote.refreshQr')}</Action>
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

        <SelectField
          label={t('desktop.settingsRemote.defaultBot2')}
          value={defaultBotId()}
          onChange={setDefaultBotId}
          items={[
            { value: '', label: t('desktop.settingsRemote.noneSelected') },
            ...props.bots.map((bot) => ({ value: bot.id, label: bot.name })),
          ]}
        />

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

        <SwitchField
          label={t('desktop.settingsRemote.pushScheduledRunSummaries')}
          description={t('desktop.settingsRemote.sendRedactedResultsToOwner')}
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
          <p class="muted">{t('desktop.settingsRemote.firstDirectMessageAutomaticallyClaims')}</p>
          <Field
            label={t('desktop.settingsRemote.ownerUserIdOptional')}
            value={ownerUserId()}
            onInput={setOwnerUserId}
            placeholder={platform() === 'feishu' ? 'ou_...' : '123456789'}
          />
        </details>
      </LiveForm>
    </Modal>
  );
}
