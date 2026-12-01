import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, requestId } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup, Empty, Field, KeyValues, PageHead } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Loading, Status, timestamp } from '../../ui/live';
import {
  AttentionStructuredInput,
  formatAttentionToolLabel,
  isStructuredInputAttention,
} from '../../shared/execution/AttentionStructuredInput';
import type { AttentionItem } from './live-types';

export function isPending(item: AttentionItem) {
  return ['pending', 'waiting'].includes(item.status);
}

export function DesktopAttention() {
  const { t } = usePreferences();
  const [view, setView] = createSignal<'pending' | 'resolved'>('pending');
  const items = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const visible = () => (items.data() ?? []).filter((item) => isPending(item) === (view() === 'pending'));
  return (
    <section class="page">
      <PageHead title={t('inbox')} />
      <ChoiceGroup
        label={t('inbox')}
        items={[
          { value: 'pending', label: t('pending') },
          { value: 'resolved', label: t('resolved') },
        ]}
        value={view()}
        onChange={setView}
      />
      <Loading active={items.loading()} />
      <ErrorNotice error={items.error()} onRetry={items.refresh} />
      <Show
        when={visible().length}
        fallback={
          <Show when={!items.loading()}>
            <Empty icon="inbox" label={t(view() === 'pending' ? 'noPending' : 'noResolved')} />
          </Show>
        }
      >
        <ul class="live-rows">
          <For each={visible()}>{(item) => <AttentionRow item={item} />}</For>
        </ul>
      </Show>
    </section>
  );
}

function objectDetails(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function AttentionRow(props: { item: AttentionItem }) {
  const { t, tr, language } = usePreferences();
  const [answer, setAnswer] = createSignal('');
  const [structuredPayload, setStructuredPayload] = createSignal<{ answer: string; canSubmit: boolean }>({
    answer: '',
    canSubmit: false,
  });
  const approval = () => props.item.kind === 'approval';
  const handoff = () => props.item.details.type === 'model_handoff';
  const browserHandoff = () => props.item.details.type === 'browser_handoff';
  const isAskUser = () => props.item.details.type === 'ask_user';
  const isSecretHandoff = () => props.item.details.type === 'secret_handoff';
  const isMcpSetup = () => props.item.details.type === 'mcp_setup';
  const isFlowApproval = () => props.item.details.type === 'flow_approval';
  const isStructured = () => isStructuredInputAttention(props.item);
  const browserProfileKey = () =>
    typeof props.item.details.profileKey === 'string' ? props.item.details.profileKey : 'default';
  const localTool = () => props.item.details.type === 'local_mcp_tool';
  const destination = () => {
    const value = props.item.details.destination;
    const target = objectDetails(value);
    if (!target)
      return typeof value === 'string' ? value : (props.item.details.resourcePath ?? props.item.details.path);
    return [target.name ?? target.connectionId, target.modelId]
      .filter((entry): entry is string => typeof entry === 'string')
      .join(' · ');
  };
  const data = () => objectDetails(props.item.details.data);
  const categories = () => {
    const raw = data()?.categories;
    return Array.isArray(raw)
      ? raw
          .map((category) => {
            switch (category) {
              case 'bot_identity':
                return tr('BOT identity', 'BOT 身份');
              case 'flow_definition':
                return tr('Flow definition', '流程定义');
              case 'current_input':
                return tr('Current input', '本轮输入');
              case 'recent_conversation':
                return tr('Recent conversation', '近期对话');
              case 'tool_descriptions':
                return tr('Tool descriptions', '工具描述');
              default:
                return typeof category === 'string' ? category : '';
            }
          })
          .filter(Boolean)
          .join(' · ')
      : '';
  };
  const argumentSummary = () =>
    typeof props.item.details.argumentSummary === 'string' ? props.item.details.argumentSummary : undefined;
  const canRememberForSession = () => approval() && props.item.details.sessionApprovalEligible === true;
  const actionInput = (decision: 'allow' | 'deny', rememberForSession = false) => ({
    attentionId: props.item.id,
    expectedVersion: props.item.version,
    requestId: requestId(),
    decision,
    ...(rememberForSession && approval() && decision === 'allow' ? { rememberForSession: true } : {}),
    answer:
      decision === 'allow' && !approval() ? (isStructured() ? structuredPayload().answer : answer().trim()) : undefined,
  });
  const description = () => {
    if (isAskUser()) return undefined;
    if (localTool())
      return tr(
        'This local program can read or change data allowed by its permissions.',
        '此本机程序可读取或更改其权限范围内的数据。',
      );
    return ['handoffNote', 'question', 'message', 'summary']
      .map((key) => props.item.details[key])
      .find((value) => typeof value === 'string') as string | undefined;
  };
  const tool = () =>
    formatAttentionToolLabel(
      props.item.details.toolLabel ?? props.item.details.toolName ?? props.item.details.tool,
      tr,
    );
  return (
    <li class="live-row">
      <div class="live-step-head">
        <h2>
          {browserHandoff()
            ? tr('Complete action in Built-in Browser', '请在内置浏览器中完成操作')
            : isSecretHandoff()
              ? tr('Save credential to Vault', '安全保存凭据到保险库')
              : isMcpSetup()
                ? tr('Connect MCP server', '确认连接 MCP 服务')
                : isAskUser()
                  ? typeof props.item.details.title === 'string' && props.item.details.title
                    ? props.item.details.title
                    : tr('Quick clarification', '补充确认以下信息')
                  : isFlowApproval()
                    ? tr('Flow approval checkpoint', '流程人工审批节点')
                    : handoff()
                      ? tr('Approve transfer to another model', '授权传给另一模型')
                      : approval()
                        ? t('request')
                        : tr('Input requested', '需要输入')}
        </h2>
        <Status value={props.item.status} />
      </div>
      <Show when={description()}>{(copy) => <p>{copy()}</p>}</Show>
      <KeyValues
        items={[
          [tr('Requested', '请求时间'), timestamp(props.item.createdAt, language())],
          [tr('Expires', '到期时间'), timestamp(props.item.expiresAt, language())],
          ...(typeof tool() === 'string' ? ([[tr('Tool', '工具'), tool() as string]] as const) : []),
          ...(typeof destination() === 'string' ? ([[t('destination'), destination() as string]] as const) : []),
          ...(browserHandoff() && typeof props.item.details.url === 'string' && props.item.details.url
            ? ([[tr('Page', '页面'), props.item.details.url]] as const)
            : []),
          ...(categories() ? ([[tr('Data to be sent', '将发送的数据'), categories()]] as const) : []),
          ...(typeof data()?.messages === 'number'
            ? ([[tr('Messages', '消息数'), String(data()?.messages)]] as const)
            : []),
          ...(argumentSummary()
            ? ([[tr('Arguments', '参数摘要'), <pre class="live-code">{argumentSummary()}</pre>]] as const)
            : []),
        ]}
      />
      <a class="text-link" href={href(`runs/${props.item.runId}`)}>
        {t('runDetails')}
      </a>
      <Show when={isPending(props.item)}>
        <Show when={!approval()}>
          <LiveForm
            label={
              isSecretHandoff()
                ? tr('Save to Vault', '保存到保险库')
                : isMcpSetup()
                  ? tr('Connect MCP', '确认并连接')
                  : tr('Send answer', '发送回答')
            }
            disabled={isStructured() ? !structuredPayload().canSubmit : !answer().trim()}
            onSubmit={() => invoke('attention.respond', actionInput('allow'))}
          >
            <Show
              when={isStructured()}
              fallback={<Field label={tr('Answer', '回答')} required multiline value={answer()} onInput={setAnswer} />}
            >
              <AttentionStructuredInput item={props.item} onChange={setStructuredPayload} />
            </Show>
          </LiveForm>
        </Show>
        <div class="live-actions">
          <Show when={browserHandoff()}>
            <CommandButton
              action="browser.openWindow"
              label={tr('Open browser', '打开浏览器')}
              input={() => ({ profileKey: browserProfileKey() })}
            />
          </Show>
          <Show when={approval()}>
            <CommandButton
              action="attention.respond"
              label={browserHandoff() ? tr('Continue', '已完成，继续') : t('allow')}
              input={() => actionInput('allow')}
              disabled={
                (handoff() && (!destination() || !categories())) ||
                (localTool() && (!destination() || !props.item.details.toolLabel))
              }
              primary
            />
            <Show when={canRememberForSession() && !browserHandoff()}>
              <CommandButton
                action="attention.respond"
                label={tr('Allow for session', '本会话均允许')}
                input={() => actionInput('allow', true)}
              />
            </Show>
          </Show>
          <CommandButton
            action="attention.respond"
            label={browserHandoff() ? tr('Cancel', '取消') : t('deny')}
            input={() => actionInput('deny')}
          />
        </div>
      </Show>
    </li>
  );
}
