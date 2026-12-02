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
      <PageHead title={t('desktop.base.inbox')} />
      <ChoiceGroup
        label={t('desktop.base.inbox')}
        items={[
          { value: 'pending', label: t('desktop.base.pending') },
          { value: 'resolved', label: t('desktop.base.resolved') },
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
            <Empty
              icon="inbox"
              label={t(view() === 'pending' ? 'desktop.base.noPending' : 'desktop.base.noResolved')}
            />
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
  const { t, language } = usePreferences();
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
                return t('desktop.operations.botIdentity');
              case 'flow_definition':
                return t('desktop.operations.flowDefinition');
              case 'current_input':
                return t('desktop.operations.currentInput');
              case 'recent_conversation':
                return t('desktop.operations.recentConversation');
              case 'tool_descriptions':
                return t('desktop.operations.toolDescriptions');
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
    if (localTool()) return t('desktop.operations.thisLocalProgramCanRead');
    return ['handoffNote', 'question', 'message', 'summary']
      .map((key) => props.item.details[key])
      .find((value) => typeof value === 'string') as string | undefined;
  };
  const tool = () =>
    formatAttentionToolLabel(props.item.details.toolLabel ?? props.item.details.toolName ?? props.item.details.tool, t);
  return (
    <li class="live-row">
      <div class="live-step-head">
        <h2>
          {browserHandoff()
            ? t('desktop.operations.completeActionInBuiltIn')
            : isSecretHandoff()
              ? t('desktop.operations.saveCredentialToVault')
              : isMcpSetup()
                ? t('desktop.operations.connectMcpServer')
                : isAskUser()
                  ? typeof props.item.details.title === 'string' && props.item.details.title
                    ? props.item.details.title
                    : t('desktop.operations.quickClarification')
                  : isFlowApproval()
                    ? t('desktop.operations.flowApprovalCheckpoint')
                    : handoff()
                      ? t('desktop.operations.approveTransferToAnotherModel')
                      : approval()
                        ? t('desktop.base.request')
                        : t('desktop.operations.inputRequested')}
        </h2>
        <Status value={props.item.status} />
      </div>
      <Show when={description()}>{(copy) => <p>{copy()}</p>}</Show>
      <KeyValues
        items={[
          [t('desktop.operations.requested'), timestamp(props.item.createdAt, language())],
          [t('desktop.operations.expires'), timestamp(props.item.expiresAt, language())],
          ...(typeof tool() === 'string' ? ([[t('desktop.flows.tool'), tool() as string]] as const) : []),
          ...(typeof destination() === 'string'
            ? ([[t('desktop.base.destination'), destination() as string]] as const)
            : []),
          ...(browserHandoff() && typeof props.item.details.url === 'string' && props.item.details.url
            ? ([[t('desktop.operations.page'), props.item.details.url]] as const)
            : []),
          ...(categories() ? ([[t('desktop.operations.dataToBeSent'), categories()]] as const) : []),
          ...(typeof data()?.messages === 'number'
            ? ([[t('desktop.operations.messages'), String(data()?.messages)]] as const)
            : []),
          ...(argumentSummary()
            ? ([[t('desktop.operations.arguments'), <pre class="live-code">{argumentSummary()}</pre>]] as const)
            : []),
        ]}
      />
      <a class="text-link" href={href(`runs/${props.item.runId}`)}>
        {t('desktop.base.runDetails')}
      </a>
      <Show when={isPending(props.item)}>
        <Show when={!approval()}>
          <LiveForm
            label={
              isSecretHandoff()
                ? t('desktop.operations.saveToVault')
                : isMcpSetup()
                  ? t('desktop.operations.connectMcp')
                  : t('desktop.operations.sendAnswer')
            }
            disabled={isStructured() ? !structuredPayload().canSubmit : !answer().trim()}
            onSubmit={() => invoke('attention.respond', actionInput('allow'))}
          >
            <Show
              when={isStructured()}
              fallback={
                <Field label={t('desktop.bots.answer')} required multiline value={answer()} onInput={setAnswer} />
              }
            >
              <AttentionStructuredInput item={props.item} onChange={setStructuredPayload} />
            </Show>
          </LiveForm>
        </Show>
        <div class="live-actions">
          <Show when={browserHandoff()}>
            <CommandButton
              action="browser.openWindow"
              label={t('desktop.operations.openBrowser')}
              input={() => ({ profileKey: browserProfileKey() })}
            />
          </Show>
          <Show when={approval()}>
            <CommandButton
              action="attention.respond"
              label={browserHandoff() ? t('desktop.operations.continue') : t('desktop.base.allow')}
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
                label={t('desktop.operations.allowForSession')}
                input={() => actionInput('allow', true)}
              />
            </Show>
          </Show>
          <CommandButton
            action="attention.respond"
            label={browserHandoff() ? t('common.action.cancel') : t('desktop.base.deny')}
            input={() => actionInput('deny')}
          />
        </div>
      </Show>
    </li>
  );
}
