import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, KeyValues } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, timestamp } from '../../ui/live';
import type { Bot } from '../../features/bots/live-types';
import { isPending } from '../../features/operations/DesktopAttention';
import type { AttentionItem } from '../../features/operations/live-types';
import {
  AttentionStructuredInput,
  formatAttentionToolLabel,
  isStructuredInputAttention,
} from './AttentionStructuredInput';

function objectDetails(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Inline F10 approval and input prompt card shared by BOT conversations and Flow workspaces
 * so users never have to leave the active surface to approve a tool call or answer a question.
 * Supports global Cmd/Ctrl+Enter allow and Esc deny shortcuts, explicit session/rule scope
 * labels, and one-click upgrade from `ask` to `workspace_auto` on benign workspace actions.
 */
export function InlineAttentionCard(props: {
  runs?: Run[];
  sessionRuns?: Run[];
  executorKind?: 'bot' | 'flow';
  bot?: Bot;
}) {
  const { t, tr, language } = usePreferences();
  const items = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const action = createHostAction();
  const [answer, setAnswer] = createSignal('');
  const [structuredState, setStructuredState] = createSignal<Record<string, { answer: string; canSubmit: boolean }>>(
    {},
  );

  const scopedRuns = () => props.runs ?? props.sessionRuns ?? [];
  const scopedRunIds = () => new Set(scopedRuns().map((run) => run.id));
  const pendingItems = () => (items.data() ?? []).filter((item) => isPending(item) && scopedRunIds().has(item.runId));

  function canSubmitInput(item: AttentionItem): boolean {
    if (item.kind === 'approval') return true;
    if (isStructuredInputAttention(item)) {
      return structuredState()[item.id]?.canSubmit === true;
    }
    return answer().trim().length > 0;
  }

  function resolveAnswer(item: AttentionItem): string | undefined {
    if (item.kind === 'approval') return undefined;
    if (isStructuredInputAttention(item)) {
      return structuredState()[item.id]?.answer ?? '';
    }
    return answer().trim();
  }

  function respond(
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { rememberForSession?: boolean; rememberRule?: boolean },
  ) {
    const isApproval = item.kind === 'approval';
    if (!isApproval && decision === 'allow' && !canSubmitInput(item)) return;
    const rememberForSession = options?.rememberForSession === true;
    const rememberRule = options?.rememberRule === true;
    void action.execute(
      () =>
        invoke('attention.respond', {
          attentionId: item.id,
          expectedVersion: item.version,
          requestId: requestId(),
          decision,
          ...(rememberForSession && isApproval && decision === 'allow' ? { rememberForSession: true } : {}),
          ...(rememberRule && isApproval && decision === 'allow' ? { rememberRule: true } : {}),
          answer: decision === 'allow' && !isApproval ? resolveAnswer(item) : undefined,
        }),
      () => {
        setAnswer('');
        setStructuredState((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        refreshHostViews();
      },
    );
  }

  function upgradeToWorkspaceAutoAndAllow(item: AttentionItem) {
    const bot = props.bot;
    if (!bot || bot.archived || action.pending()) return;
    void action.execute(
      async () => {
        await invoke('bots.save', {
          id: bot.id,
          expectedVersion: bot.version,
          name: bot.name,
          role: bot.role,
          permissionPolicy: 'workspace_auto',
        });
        await invoke('attention.respond', {
          attentionId: item.id,
          expectedVersion: item.version,
          requestId: requestId(),
          decision: 'allow',
          rememberForSession: true,
        });
      },
      () => refreshHostViews(),
    );
  }

  // Global keyboard shortcuts for the topmost pending approval card:
  // Cmd/Ctrl+Enter approves from anywhere in the workspace; Esc denies when not editing text.
  createEffect(
    () => pendingItems()[0],
    (first) => {
      if (!first) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing || action.pending()) return;
        if (first.kind === 'approval' && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          respond(first, 'allow');
          return;
        }
        if (event.key === 'Escape') {
          const tag = (event.target as HTMLElement | null)?.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA') return;
          event.preventDefault();
          respond(first, 'deny');
        }
      };
      window.addEventListener('keydown', onKeyDown);
      onCleanup(() => window.removeEventListener('keydown', onKeyDown));
    },
  );

  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);
  const approveShortcutLabel = isMac ? '⌘↵' : 'Ctrl↵';

  return (
    <Show when={pendingItems().length > 0}>
      <div class="inline-attention-stack" role="region" aria-label={t('request')}>
        <For each={pendingItems()}>
          {(item) => {
            const isApproval = () => item.kind === 'approval';
            const isHandoff = () => item.details.type === 'model_handoff';
            const isBrowserHandoff = () => item.details.type === 'browser_handoff';
            const browserProfileKey = () =>
              typeof item.details.profileKey === 'string' ? item.details.profileKey : 'default';
            const isHighRisk = () => item.details.destructive === true || item.details.riskLevel === 'high';
            const destination = () => {
              const raw = item.details.destination;
              const target = objectDetails(raw);
              if (!target)
                return typeof raw === 'string' ? raw : String(item.details.resourcePath ?? item.details.path ?? '');
              return [target.name ?? target.connectionId, target.modelId]
                .filter((v): v is string => typeof v === 'string')
                .join(' · ');
            };
            const dataObj = () => objectDetails(item.details.data);
            const handoffCategories = () => {
              const cats = dataObj()?.categories;
              if (!Array.isArray(cats)) return '';
              return cats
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
                .join(' · ');
            };
            const toolLabel = () =>
              formatAttentionToolLabel(item.details.toolLabel ?? item.details.toolName ?? item.details.tool, tr);
            const isAskUser = () => item.details.type === 'ask_user';
            const isSecretHandoff = () => item.details.type === 'secret_handoff';
            const isMcpSetup = () => item.details.type === 'mcp_setup';
            const isFlowApproval = () => item.details.type === 'flow_approval';
            const scopeLabel = () =>
              typeof item.details.sessionScopeLabel === 'string' ? item.details.sessionScopeLabel : undefined;
            const canRememberForSession = () =>
              isApproval() && !isBrowserHandoff() && item.details.sessionApprovalEligible === true;
            const canRememberRule = () =>
              isApproval() && !isBrowserHandoff() && item.details.ruleApprovalEligible === true && !isHandoff();
            const canUpgradeWorkspaceAuto = () =>
              Boolean(
                isApproval() &&
                  !isBrowserHandoff() &&
                  !isHighRisk() &&
                  !isHandoff() &&
                  props.bot &&
                  !props.bot.archived &&
                  (props.bot.permissionPolicy ?? 'workspace_auto') === 'ask',
              );
            const summary = () =>
              typeof item.details.argumentSummary === 'string' ? item.details.argumentSummary : undefined;
            const question = () => {
              if (isAskUser()) return undefined;
              return ['handoffNote', 'question', 'message', 'summary']
                .map((key) => item.details[key])
                .find((val): val is string => typeof val === 'string');
            };

            return (
              <section
                class={['inline-attention-card', { 'is-danger': isHighRisk() }]}
                tabindex={0}
                onKeyDown={(event) => {
                  if (event.isComposing) return;
                  const targetEl = event.target as HTMLElement | null;
                  const insideEditable = Boolean(targetEl?.closest('input, textarea, select'));
                  const insideInteractive = Boolean(targetEl?.closest('button, a, input, textarea, select'));
                  if (isApproval() && event.key === 'Enter' && !event.shiftKey && !insideInteractive) {
                    event.preventDefault();
                    respond(item, 'allow');
                  } else if (event.key === 'Escape' && !insideEditable) {
                    event.preventDefault();
                    respond(item, 'deny');
                  }
                }}
              >
                <div class="inline-attention-head">
                  <span class="inline-attention-title">
                    <Icon name={isBrowserHandoff() ? 'globe' : isApproval() ? 'shield' : 'chat'} />
                    <strong>
                      {isBrowserHandoff()
                        ? tr('Complete action in Built-in Browser', '请在内置浏览器中完成操作')
                        : isSecretHandoff()
                          ? tr('Save credential to Vault', '安全保存凭据到保险库')
                          : isMcpSetup()
                            ? tr('Connect MCP server', '确认连接 MCP 服务')
                            : isAskUser()
                              ? typeof item.details.title === 'string' && item.details.title
                                ? item.details.title
                                : tr('Quick clarification', '补充确认以下信息')
                              : isFlowApproval()
                                ? tr('Flow approval checkpoint', '流程人工审批节点')
                                : isHandoff()
                                  ? tr('Approve transfer to another model', '授权传给另一模型')
                                  : isHighRisk()
                                    ? tr('High-risk approval required', '高风险操作 · 需要确认')
                                    : isApproval()
                                      ? tr('Approval required', '需要你的授权确认')
                                      : props.executorKind === 'flow'
                                        ? tr('Flow needs your input', '流程需要你补充信息')
                                        : tr('BOT needs your input', 'BOT 需要你补充信息')}
                    </strong>
                  </span>
                  <span class="muted inline-attention-expiry">
                    {tr('Expires', '截止')} {timestamp(item.expiresAt, language())}
                  </span>
                </div>
                <Show when={question()}>{(copy) => <p class="inline-attention-copy">{copy()}</p>}</Show>
                <KeyValues
                  items={[
                    ...(!isBrowserHandoff() && toolLabel() ? [[tr('Tool', '工具'), toolLabel()!] as const] : []),
                    ...(destination() ? [[t('destination'), destination()] as const] : []),
                    ...(isBrowserHandoff() && typeof item.details.url === 'string' && item.details.url
                      ? [[tr('Page', '页面'), item.details.url] as const]
                      : []),
                    ...(handoffCategories() ? [[tr('Data to send', '发送范围'), handoffCategories()] as const] : []),
                    ...(typeof dataObj()?.messages === 'number'
                      ? [[tr('Messages', '消息数'), String(dataObj()?.messages)] as const]
                      : []),
                    ...(summary()
                      ? [[tr('Arguments', '参数摘要'), <pre class="inline-attention-code">{summary()}</pre>] as const]
                      : []),
                  ]}
                />
                <Show when={!isApproval()}>
                  <Show
                    when={isStructuredInputAttention(item)}
                    fallback={
                      <Field label={tr('Your answer', '你的回答')} multiline value={answer()} onInput={setAnswer} />
                    }
                  >
                    <AttentionStructuredInput
                      item={item}
                      onChange={(payload) => setStructuredState((prev) => ({ ...prev, [item.id]: payload }))}
                    />
                  </Show>
                </Show>
                <ErrorNotice error={action.error()} />
                <div class="inline-attention-footer">
                  <div class="inline-attention-secondary-links">
                    <Show when={canRememberRule()}>
                      <button
                        type="button"
                        class="text-link inline-attention-upgrade"
                        disabled={action.pending()}
                        onClick={() => respond(item, 'allow', { rememberForSession: true, rememberRule: true })}
                      >
                        {tr('Always allow for this BOT', '为此 BOT 长期记住')}
                      </button>
                    </Show>
                    <Show when={canUpgradeWorkspaceAuto()}>
                      <button
                        type="button"
                        class="text-link inline-attention-upgrade"
                        disabled={action.pending()}
                        onClick={() => upgradeToWorkspaceAutoAndAllow(item)}
                      >
                        {tr('Switch to Workspace auto', '改为工作区自动')}
                      </button>
                    </Show>
                  </div>
                  <div class="inline-attention-actions">
                    <Show when={isBrowserHandoff()}>
                      <Action
                        disabled={action.pending()}
                        onClick={() =>
                          void invoke('browser.openWindow', { profileKey: browserProfileKey() }).catch(() => {})
                        }
                      >
                        {tr('Open browser', '打开浏览器')}
                      </Action>
                    </Show>
                    <Action disabled={action.pending()} onClick={() => respond(item, 'deny')}>
                      {isBrowserHandoff() ? tr('Cancel', '取消') : t('deny')} <kbd>Esc</kbd>
                    </Action>
                    <Show when={canRememberForSession()}>
                      <Action
                        disabled={action.pending()}
                        onClick={() => respond(item, 'allow', { rememberForSession: true })}
                      >
                        {scopeLabel()
                          ? tr(`Allow ${scopeLabel()} for session`, `本会话允许「${scopeLabel()}」`)
                          : tr('Allow for session', '本会话均允许')}
                      </Action>
                    </Show>
                    <Action
                      primary
                      disabled={action.pending() || (!isApproval() && !canSubmitInput(item))}
                      onClick={() => respond(item, 'allow')}
                    >
                      {isBrowserHandoff()
                        ? tr('Continue', '已完成，继续')
                        : isSecretHandoff()
                          ? tr('Save to Vault', '保存到保险库')
                          : isMcpSetup()
                            ? tr('Connect MCP', '确认并连接')
                            : isApproval()
                              ? t('allow')
                              : tr('Send answer', '发送回答')}
                      <Show when={isApproval()}>
                        <kbd>{approveShortcutLabel}</kbd>
                      </Show>
                    </Action>
                  </div>
                </div>
              </section>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
