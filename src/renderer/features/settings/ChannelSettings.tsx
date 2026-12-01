import { createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Loading, SelectField, Status, SwitchField } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { ChannelItem } from './capability-types';

type PlatformKind = 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom';

function platformBadge(item: ChannelItem, tr: (en: string, zh: string) => string): string {
  switch (item.platform) {
    case 'feishu':
      return item.feishuDomain === 'lark' ? 'Lark WS' : tr('Feishu WS', '飞书长连接');
    case 'telegram':
      return 'Telegram';
    case 'slack':
      return 'Slack';
    case 'discord':
      return 'Discord';
    case 'dingtalk':
      return tr('DingTalk', '钉钉');
    case 'wecom':
      return tr('WeCom', '企业微信');
  }
}

function defaultChannelName(platform: PlatformKind, tr: (en: string, zh: string) => string): string {
  switch (platform) {
    case 'feishu':
      return tr('Feishu Bot', '飞书助手');
    case 'telegram':
      return 'Telegram Bot';
    case 'slack':
      return 'Slack Bot';
    case 'discord':
      return 'Discord Bot';
    case 'dingtalk':
      return tr('DingTalk Robot', '钉钉机器人');
    case 'wecom':
      return tr('WeCom Robot', '企业微信机器人');
  }
}

function channelDotClass(item: ChannelItem): string {
  if (!item.enabled || item.status === 'offline') return 'status-dot paused';
  if (item.status === 'connected') return 'status-dot active';
  if (item.status === 'connecting') return 'status-dot';
  return 'status-dot warn';
}

export function ChannelSettings() {
  const { t, tr } = usePreferences();
  const remote = useRemoteContext();
  const channels = createHostQuery<ChannelItem[]>('channels.list', () => (remote.isRemote() ? undefined : {}), true);
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}), true);
  const [editor, setEditor] = createSignal<ChannelItem | PlatformKind>();

  const botName = (botId?: string) => bots.data()?.find((bot) => bot.id === botId)?.name;

  return (
    <>
      <div class="model-settings-header">
        <div class="model-settings-top">
          <h2>{t('channels')}</h2>
          <RemoteLockBox inline class="live-actions model-settings-actions">
            <Action primary icon="plus" onClick={() => setEditor('feishu')}>
              {t('addChannel')}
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
                      <strong>{tr('Feishu / Lark', '飞书 / Lark')}</strong>
                      <span class="status-chip">{tr('WebSocket · Local', '长连接 · 本机直连')}</span>
                    </div>
                    <p class="muted">
                      {tr(
                        'Connect a self-built Feishu app with App ID & Secret. No public server required.',
                        '使用自建应用 App ID 与 App Secret 长连接接入，无需公网服务器。',
                      )}
                    </p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('feishu')}>{tr('Connect', '接入')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>Telegram</strong>
                      <span class="status-chip">{tr('Long Polling · Local', '长轮询 · 本机直连')}</span>
                    </div>
                    <p class="muted">
                      {tr(
                        'Connect a Telegram bot using a @BotFather token. Supports DM, groups, and approval buttons.',
                        '填入 @BotFather 令牌即可本机直连，支持私聊、群聊与审批按钮。',
                      )}
                    </p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('telegram')}>{tr('Connect', '接入')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>Slack</strong>
                      <span class="status-chip">{tr('Bot API · Block Kit', 'Bot API · 交互审批')}</span>
                    </div>
                    <p class="muted">
                      {tr(
                        'Connect a Slack app using a Bot User OAuth Token (xoxb-…) with Block Kit approval actions.',
                        '填入 Slack Bot Token（xoxb-…）接入，支持频道消息与 Block Kit 审批卡片。',
                      )}
                    </p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('slack')}>{tr('Connect', '接入')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>Discord</strong>
                      <span class="status-chip">{tr('Bot REST · Components', 'Bot 接口 · 按钮卡片')}</span>
                    </div>
                    <p class="muted">
                      {tr(
                        'Connect a Discord bot token for DM/channel delivery and interactive approval buttons.',
                        '填入 Discord Bot Token 接入，支持频道消息与交互按钮审批。',
                      )}
                    </p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('discord')}>{tr('Connect', '接入')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>{tr('DingTalk', '钉钉机器人')}</strong>
                      <span class="status-chip">{tr('HMAC-SHA256 Webhook', '加签 Webhook')}</span>
                    </div>
                    <p class="muted">
                      {tr(
                        'Connect a DingTalk custom robot webhook with optional HMAC-SHA256 signing secret.',
                        '接入钉钉自定义群机器人 Webhook，支持官方加签密钥安全校验。',
                      )}
                    </p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('dingtalk')}>{tr('Connect', '接入')}</Action>
                  </div>
                </li>
                <li class="apps-catalog-row">
                  <div class="apps-catalog-main">
                    <div class="apps-catalog-title">
                      <strong>{tr('WeCom', '企业微信机器人')}</strong>
                      <span class="status-chip">{tr('Markdown Webhook', 'Webhook 推送')}</span>
                    </div>
                    <p class="muted">
                      {tr(
                        'Connect an Enterprise WeChat group robot webhook for redacted flow & approval updates.',
                        '接入企业微信群机器人 Webhook，安全推送脱敏流程摘要与审批提醒。',
                      )}
                    </p>
                  </div>
                  <div class="apps-catalog-actions">
                    <Action onClick={() => setEditor('wecom')}>{tr('Connect', '接入')}</Action>
                  </div>
                </li>
              </ul>
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={channels.data()}>
              {(item) => (
                <li class="live-row app-server-row">
                  <div class="live-step-head">
                    <div class="apps-catalog-title">
                      <span class={channelDotClass(item)} />
                      <strong>{item.name}</strong>
                      <span class="status-chip">{platformBadge(item, tr)}</span>
                      <Show
                        when={item.ownerUserId}
                        fallback={<span class="status-chip">{tr('Waiting first DM', '等待首次私聊认主')}</span>}
                      >
                        <span class="status-chip passed">{tr('Owner bound', '已认主')}</span>
                      </Show>
                    </div>
                    <Status value={item.enabled ? item.status : 'offline'} />
                  </div>
                  <p class="muted app-server-target">
                    {botName(item.defaultBotId)
                      ? tr(`Default BOT: ${botName(item.defaultBotId)}`, `默认 BOT：${botName(item.defaultBotId)}`)
                      : tr('No default BOT selected', '未绑定默认 BOT')}
                    {' · '}
                    {item.groupPolicy === 'mention_only'
                      ? tr('Group @mention (Owner DM approval)', '群聊 @触发（非只读审批仅发主人私聊）')
                      : tr('Groups disabled', '群聊已关闭')}
                  </p>
                  <Show when={item.errorCode}>
                    <ErrorNotice error={item.errorCode} />
                  </Show>
                  <div class="live-actions row-secondary">
                    <Action onClick={() => setEditor(item)}>{t('edit')}</Action>
                    <CommandButton
                      action="channels.reconnect"
                      label={tr('Reconnect', '重连')}
                      disabled={!item.enabled}
                      input={() => ({ id: item.id, expectedVersion: item.version })}
                    />
                    <Show when={item.status === 'connected' && item.ownerDmChatId}>
                      <CommandButton
                        action="channels.testSend"
                        label={tr('Test message', '发送测试')}
                        input={() => ({ id: item.id, expectedVersion: item.version })}
                      />
                    </Show>
                    <CommandButton
                      action="channels.setEnabled"
                      label={item.enabled ? tr('Pause', '停用') : tr('Enable', '启用')}
                      input={() => ({ id: item.id, expectedVersion: item.version, enabled: !item.enabled })}
                    />
                    <CommandButton
                      action="channels.delete"
                      label={tr('Remove', '移除')}
                      confirm={tr('Remove this channel connection?', '移除此消息渠道？')}
                      input={() => ({ id: item.id, expectedVersion: item.version })}
                    />
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>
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
  const { t, tr } = usePreferences();
  const [platform, setPlatform] = createSignal<PlatformKind>(props.channel?.platform ?? props.initialPlatform);
  const [name, setName] = createSignal(props.channel?.name ?? defaultChannelName(props.initialPlatform, tr));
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
        name: name().trim() || defaultChannelName('feishu', tr),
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
      title={props.channel ? tr('Edit channel', '编辑消息渠道') : tr('Connect channel', '接入消息渠道')}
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
            label={tr('Platform', '平台')}
            value={platform()}
            onChange={(value) => {
              const next = value as PlatformKind;
              setPlatform(next);
              setName(defaultChannelName(next, tr));
            }}
            items={[
              { value: 'feishu', label: tr('Feishu / Lark', '飞书 / Lark') },
              { value: 'telegram', label: 'Telegram' },
              { value: 'slack', label: 'Slack' },
              { value: 'discord', label: 'Discord' },
              { value: 'dingtalk', label: tr('DingTalk', '钉钉机器人') },
              { value: 'wecom', label: tr('WeCom', '企业微信机器人') },
            ]}
          />
        </Show>

        <Field label={t('name')} required value={name()} onInput={setName} />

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
                        : tr('Bot Token (@BotFather)', 'Bot Token（来自 @BotFather）')
                  }
                  type="password"
                  required={!props.channel}
                  value={botToken()}
                  onInput={setBotToken}
                  placeholder={props.channel ? tr('Leave empty to keep saved token', '留空保持已存令牌') : ''}
                />
              }
            >
              <Field
                label={tr('Webhook URL (HTTPS)', '机器人 Webhook URL（HTTPS）')}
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
                  label={tr('Signing secret (optional)', '加签密钥 SEC…（可选）')}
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
            <span>{tr('Region', '服务区域')}</span>
            <ChoiceGroup
              label={tr('Region', '服务区域')}
              value={feishuDomain()}
              onChange={setFeishuDomain}
              items={[
                { value: 'feishu', label: tr('Feishu (China)', '飞书（国内）') },
                { value: 'lark', label: 'Lark (Global)' },
              ]}
            />
          </div>
          <div class="field">
            <span>{tr('Connection method', '接入方式')}</span>
            <ChoiceGroup
              label={tr('Connection method', '接入方式')}
              value={feishuAuthMode()}
              onChange={(mode) => {
                setFeishuAuthMode(mode);
                if (mode === 'manual') cancelQrSession();
              }}
              items={[
                { value: 'qr', label: tr('Scan QR (Recommended)', '扫码一键绑定（推荐）') },
                { value: 'manual', label: tr('Manual App ID & Secret', '手动填写 App ID / Secret') },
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
                      <p class="muted">
                        {tr(
                          'Scan with Feishu or Lark mobile app to create and bind a personal bot automatically. Credentials stay locally on this Mac.',
                          '使用飞书或 Lark 手机端扫码即可自动创建并绑定个人助手，密钥全程仅保存在本机。',
                        )}
                      </p>
                      <Action primary disabled={qrLoading()} onClick={() => void startFeishuQr()}>
                        {qrLoading()
                          ? tr('Generating QR…', '正在生成二维码…')
                          : tr('Generate QR code', '生成扫码二维码')}
                      </Action>
                    </div>
                  }
                >
                  {(qrUrl) => (
                    <div class="feishu-qr-active">
                      <img class="feishu-qr-img" src={qrUrl()} alt={tr('Feishu QR code', '飞书授权二维码')} />
                      <div class="feishu-qr-info">
                        <strong>
                          {qrState()?.status === 'connecting'
                            ? tr('Authorized, connecting…', '已授权，正在建立连接…')
                            : qrState()?.status === 'expired'
                              ? tr('QR code expired', '二维码已过期')
                              : qrState()?.status === 'denied'
                                ? tr('Authorization declined', '已拒绝授权')
                                : qrState()?.status === 'error'
                                  ? tr('Binding failed', '绑定失败')
                                  : tr('Scan with Feishu / Lark', '请使用飞书 / Lark 扫码确认')}
                        </strong>
                        <Show when={qrState()?.userCode}>
                          <span class="muted">
                            {tr('Code:', '确认码：')} <code>{qrState()!.userCode}</code>
                          </span>
                        </Show>
                        <div class="live-actions">
                          <Action onClick={() => void startFeishuQr()}>{tr('Refresh QR', '刷新二维码')}</Action>
                          <Action onClick={cancelQrSession}>{tr('Cancel', '取消')}</Action>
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
              placeholder={props.channel ? tr('Leave empty to keep saved credentials', '留空保持已存凭证') : 'cli_...'}
            />
            <Field
              label="App Secret"
              type="password"
              required={!props.channel}
              value={appSecret()}
              onInput={setAppSecret}
              placeholder={props.channel ? tr('Leave empty to keep saved secret', '留空保持已存密钥') : ''}
            />
          </Show>
        </Show>

        <SelectField
          label={tr('Default BOT', '默认响应 BOT')}
          value={defaultBotId()}
          onChange={setDefaultBotId}
          items={[
            { value: '', label: tr('None selected', '暂不绑定') },
            ...props.bots.map((bot) => ({ value: bot.id, label: bot.name })),
          ]}
        />

        <div class="field">
          <span>{tr('Group chats', '群聊策略')}</span>
          <ChoiceGroup
            label={tr('Group chats', '群聊策略')}
            value={groupPolicy()}
            onChange={setGroupPolicy}
            items={[
              { value: 'mention_only', label: tr('@mention only', '仅响应 @机器人') },
              { value: 'disabled', label: tr('Disabled', '关闭群聊') },
            ]}
          />
        </div>

        <SwitchField
          label={tr('Push scheduled run summaries', '推送定时结果')}
          description={tr(
            'Send redacted results to owner DM when bound BOT schedules finish.',
            '绑定的 BOT 定时执行完成时向主人私聊发送脱敏摘要。',
          )}
          checked={pushSchedules()}
          onChange={setPushSchedules}
        />
        <SwitchField
          label={tr('Forward scheduled approvals to owner DM', '转发定时审批到主人私聊')}
          description={tr(
            'Send interactive approval cards when a background scheduled run requires owner confirmation.',
            '后台定时运行触发高危操作审批时，转发至主人私聊确认。',
          )}
          checked={pushScheduleApprovals()}
          onChange={setPushScheduleApprovals}
        />
        <SwitchField
          label={tr('Push BOT follow-ups', '推送 BOT 主动跟进')}
          checked={pushFollowUps()}
          onChange={setPushFollowUps}
        />

        <details class="live-disclosure">
          <summary>{tr('Owner & access security', '认主与访问安全')}</summary>
          <p class="muted">
            {tr(
              'First direct message automatically claims owner (TOFU). Group non-read-only approvals are always routed only to owner DM and desktop.',
              '首次私聊自动认主；群聊中所有非只读工具调用均强制审批，且审批仅发往主人私聊与桌面端。',
            )}
          </p>
          <Field
            label={tr('Owner User ID (optional)', '主人用户 ID（可选）')}
            value={ownerUserId()}
            onInput={setOwnerUserId}
            placeholder={platform() === 'feishu' ? 'ou_...' : '123456789'}
          />
        </details>
      </LiveForm>
    </Modal>
  );
}
