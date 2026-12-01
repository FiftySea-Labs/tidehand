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
  const { t, i18nT } = usePreferences();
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
  const { t, language, i18nT } = usePreferences();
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
                return i18nT('desktop.operations.botIdentity');
              case 'flow_definition':
                return i18nT('desktop.operations.flowDefinition');
              case 'current_input':
                return i18nT('desktop.operations.currentInput');
              case 'recent_conversation':
                return i18nT('desktop.operations.recentConversation');
              case 'tool_descriptions':
                return i18nT('desktop.operations.toolDescriptions');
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
      return i18nT('desktop.operations.thisLocalProgramCanRead');
    return ['handoffNote', 'question', 'message', 'summary']
      .map((key) => props.item.details[key])
      .find((value) => typeof value === 'string') as string | undefined;
  };
  const tool = () =>
    formatAttentionToolLabel(
      props.item.details.toolLabel ?? props.item.details.toolName ?? props.item.details.tool,
      i18nT,
    );
  return (
    <li class="live-row">
      <div class="live-step-head">
        <h2>
          {browserHandoff()
            ? i18nT('desktop.operations.completeActionInBuiltIn')
            : isSecretHandoff()
              ? i18nT('desktop.operations.saveCredentialToVault')
              : isMcpSetup()
                ? i18nT('desktop.operations.connectMcpServer')
                : isAskUser()
                  ? typeof props.item.details.title === 'string' && props.item.details.title
                    ? props.item.details.title
                    : i18nT('desktop.operations.quickClarification')
                  : isFlowApproval()
                    ? i18nT('desktop.operations.flowApprovalCheckpoint')
                    : handoff()
                      ? i18nT('desktop.operations.approveTransferToAnotherModel')
                      : approval()
                        ? t('request')
                        : i18nT('desktop.operations.inputRequested')}
        </h2>
        <Status value={props.item.status} />
      </div>
      <Show when={description()}>{(copy) => <p>{copy()}</p>}</Show>
      <KeyValues
        items={[
          [i18nT('desktop.operations.requested'), timestamp(props.item.createdAt, language())],
          [i18nT('desktop.operations.expires'), timestamp(props.item.expiresAt, language())],
          ...(typeof tool() === 'string' ? ([[i18nT('desktop.flows.tool'), tool() as string]] as const) : []),
          ...(typeof destination() === 'string' ? ([[t('destination'), destination() as string]] as const) : []),
          ...(browserHandoff() && typeof props.item.details.url === 'string' && props.item.details.url
            ? ([[i18nT('desktop.operations.page'), props.item.details.url]] as const)
            : []),
          ...(categories() ? ([[i18nT('desktop.operations.dataToBeSent'), categories()]] as const) : []),
          ...(typeof data()?.messages === 'number'
            ? ([[i18nT('desktop.operations.messages'), String(data()?.messages)]] as const)
            : []),
          ...(argumentSummary()
            ? ([[i18nT('desktop.operations.arguments'), <pre class="live-code">{argumentSummary()}</pre>]] as const)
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
                ? i18nT('desktop.operations.saveToVault')
                : isMcpSetup()
                  ? i18nT('desktop.operations.connectMcp')
                  : i18nT('desktop.operations.sendAnswer')
            }
            disabled={isStructured() ? !structuredPayload().canSubmit : !answer().trim()}
            onSubmit={() => invoke('attention.respond', actionInput('allow'))}
          >
            <Show
              when={isStructured()}
              fallback={<Field label={i18nT('desktop.bots.answer')} required multiline value={answer()} onInput={setAnswer} />}
            >
              <AttentionStructuredInput item={props.item} onChange={setStructuredPayload} />
            </Show>
          </LiveForm>
        </Show>
        <div class="live-actions">
          <Show when={browserHandoff()}>
            <CommandButton
              action="browser.openWindow"
              label={i18nT('desktop.operations.openBrowser')}
              input={() => ({ profileKey: browserProfileKey() })}
            />
          </Show>
          <Show when={approval()}>
            <CommandButton
              action="attention.respond"
              label={browserHandoff() ? i18nT('desktop.operations.continue') : t('allow')}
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
                label={i18nT('desktop.operations.allowForSession')}
                input={() => actionInput('allow', true)}
              />
            </Show>
          </Show>
          <CommandButton
            action="attention.respond"
            label={browserHandoff() ? i18nT('common.action.cancel') : t('deny')}
            input={() => actionInput('deny')}
          />
        </div>
      </Show>
    </li>
  );
}
