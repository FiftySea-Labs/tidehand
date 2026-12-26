import {
  formatInboxRunFailureMessage,
  formatToolDenialSummary,
  formatToolLoopSummary,
  type HostErrorDetails,
} from '@tidehand/i18n';
import {
  estimateTextLineOverflow,
  formatInboxDiagnosticDetails,
  formatLocalizedInboxTitle,
  resolveInboxItemFullCopy,
  type UnifiedInboxItem,
} from '@tidehand/remote-protocol';
import { createEffect, createSignal, Match, Show, Switch } from 'solid-js';
import { go, normalizeDesktopNavigationTarget } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { AttentionCardView } from '../../../shared/execution/AttentionCardView';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import type { AttentionItem } from '../live-types';
import {
  FlowOptimizationBody,
  parseFlowOptimizationView,
  type FlowOptimizationBotOption,
  type FlowOptimizationPayloadView,
} from './FlowOptimizationBody';

export interface InboxItemHandlers {
  onRespondAttention: (
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { answer?: string; rememberForRun?: boolean; rememberForSession?: boolean; rememberRule?: boolean },
  ) => void;
  onDismiss: (item: UnifiedInboxItem) => void;
  onRetryRun: (item: UnifiedInboxItem) => void;
  onSwitchOfferRespond: (runId: string, accept: boolean) => void;
  onDecidePairing: (requestId: string, approve: boolean) => void;
  onReleaseBrowserLock: (profileKey: string) => void;
  onOpenBrowserProfile: (profileKey: string) => void;
  onOpenMacPrivacy: (area: string) => void;
  onApplyMemory: (item: UnifiedInboxItem, editedText?: string, tier?: 'essential' | 'searchable') => void;
  onRejectMemory: (item: UnifiedInboxItem) => void;
  onApplyFlowOptimization: (view: FlowOptimizationPayloadView) => void;
  onDismissFlowOptimization: (view: FlowOptimizationPayloadView) => void;
  onHandoffFlowOptimization: (view: FlowOptimizationPayloadView, botId?: string) => void;
  onApplySkillSuggestion: (item: UnifiedInboxItem) => void;
  onDismissSkillSuggestion: (item: UnifiedInboxItem) => void;
  onFocusSuggestion: (suggestionId: string) => void;
  activeBots?: () => readonly FlowOptimizationBotOption[];
  onFollowUpReply: (item: UnifiedInboxItem, text: string) => void;
  onFollowUpClose: (item: UnifiedInboxItem, mode: 'close' | 'ignore') => void;
  onProactiveAction: (item: UnifiedInboxItem, action: 'dismiss' | 'throttle' | 'pause') => void;
  onResumeAutomation: (item: UnifiedInboxItem) => void;
}

/**
 * Renders the type-specific body and inline actions inside a flat single-surface triage card.
 * Uses `<Switch>`/`<Match>` with reactive accessors so in-place payload updates always stay live.
 */
export function InboxItemBody(props: {
  item: UnifiedInboxItem;
  busy: boolean;
  remoteActive?: boolean;
  error?: unknown;
  handlers: InboxItemHandlers;
}) {
  const { t, language } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const [techOpen, setTechOpen] = createSignal(false);
  const [skillDiffOpen, setSkillDiffOpen] = createSignal(false);
  const [copyExpanded, setCopyExpanded] = createSignal(false);
  const [editingMemory, setEditingMemory] = createSignal(false);
  const [memoryDraft, setMemoryDraft] = createSignal('');
  const [replyingFollowUp, setReplyingFollowUp] = createSignal(false);
  const [replyDraft, setReplyDraft] = createSignal('');

  const item = () => props.item;
  const payload = () => item().payload ?? {};
  createEffect(
    () => item().id,
    () => {
      setCopyExpanded(false);
      setTechOpen(false);
      setSkillDiffOpen(false);
    },
  );
  const isReadOnlyRemote = () => Boolean(props.remoteActive && item().availability === 'read_only_remote');
  const embeddedAttention = () => payload().attention as AttentionItem | undefined;

  const isFlowFailure = () => item().kind === 'failed_flow_run';
  const linkedOptId = () =>
    typeof payload().optimizationSuggestionId === 'string' ? (payload().optimizationSuggestionId as string) : undefined;
  const browserAuth = () => payload().browserAuthRequired as { profileKey?: string; profileName?: string } | undefined;
  const localizedRunError = () => formatInboxRunFailureMessage(item(), language());
  const fullCopy = () =>
    resolveInboxItemFullCopy(item(), {
      localizedTitle: formatLocalizedInboxTitle(item(), translate),
      localizedSummary: item().kind === 'switch_offer' ? localizedRunError() : undefined,
    });
  const summaryNeedsExpand = () => estimateTextLineOverflow(fullCopy().summary, 4, 84);
  const techText = () => {
    const errorDetail = payload().errorDetail as
      | { toolLoop?: HostErrorDetails['toolLoop']; toolDenial?: HostErrorDetails['toolDenial'] }
      | undefined;
    return formatInboxDiagnosticDetails(
      payload(),
      formatToolLoopSummary(errorDetail?.toolLoop) ?? formatToolDenialSummary(errorDetail?.toolDenial),
    );
  };

  const pairingInfo = () =>
    payload().pairing as
      | {
          requestId?: string;
          platform?: string;
          source?: string;
          verifyCode?: string;
        }
      | undefined;

  const missingAreas = () => (payload().missingAreas as string[] | undefined) ?? [];
  const targetSettingsRoute = () => {
    const rawRoute = payload().settingsRoute;
    const explicitRoute = typeof rawRoute === 'string' ? rawRoute.trim() : '';
    if (explicitRoute) return normalizeDesktopNavigationTarget(explicitRoute) ?? explicitRoute;
    if (item().kind === 'model_auth_issue') return 'settings/models';
    if (item().kind === 'channel_error') return 'settings/channels';
    if (item().kind === 'remote_privilege_elevated') return 'settings/remote';
    return 'settings/mcp';
  };

  const memoryFullText = () => fullCopy().title;
  const memoryPreviousText = () => fullCopy().previousText;
  const isFeedbackBlock = () => payload().subkind === 'feedback_block';

  return (
    <Switch
      fallback={
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{fullCopy().title}</p>
            <Show when={fullCopy().summary}>
              <p class={`uinbox-inline-sub${summaryNeedsExpand() && !copyExpanded() ? ' is-clamped' : ''}`}>
                {fullCopy().summary}
              </p>
            </Show>
            <Show when={fullCopy().isDeferredBriefing}>
              <p class="uinbox-deferred-note">{translate('inbox.status.deferredBriefing')}</p>
            </Show>
            <Show when={summaryNeedsExpand()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={copyExpanded() ? 'true' : 'false'}
                onClick={() => setCopyExpanded((v) => !v)}
              >
                <Icon name={copyExpanded() ? 'down' : 'next'} size="xs" />
                <span>{translate(copyExpanded() ? 'inbox.action.showLess' : 'inbox.action.showMore')}</span>
              </button>
            </Show>
          </div>
          <div class="uinbox-inline-actions">
            <Show when={isFeedbackBlock()}>
              <Action disabled={props.busy} onClick={() => props.handlers.onProactiveAction(item(), 'throttle')}>
                {translate('inbox.action.throttle')}
              </Action>
              <Action disabled={props.busy} onClick={() => props.handlers.onProactiveAction(item(), 'pause')}>
                {translate('inbox.action.pause')}
              </Action>
            </Show>
            <Action
              primary
              disabled={props.busy}
              onClick={() =>
                isFeedbackBlock()
                  ? props.handlers.onProactiveAction(item(), 'dismiss')
                  : props.handlers.onDismiss(item())
              }
            >
              {translate('inbox.action.dismiss')}
            </Action>
          </div>
        </div>
      }
    >
      {/* 1. Attention-backed items (tool approvals, structured inputs, interactive browser handoffs) */}
      <Match
        when={
          (item().kind === 'attention_approval' ||
            item().kind === 'attention_input' ||
            item().kind === 'browser_handoff') &&
          embeddedAttention()
        }
      >
        {(att) => (
          <AttentionCardView
            item={att()}
            surface="inbox"
            flat
            pending
            actionPending={props.busy}
            error={props.error}
            onRespond={props.handlers.onRespondAttention}
          />
        )}
      </Match>

      {/* 2. Standalone manual browser human-takeover lock */}
      <Match when={item().kind === 'browser_handoff' && payload().manualTakeover === true}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{item().title}</p>
            <p class="uinbox-inline-sub">{item().summary}</p>
          </div>
          <div class="uinbox-inline-actions">
            <Action
              disabled={props.busy}
              onClick={() => props.handlers.onOpenBrowserProfile(String(payload().profileKey ?? 'default'))}
            >
              {translate('inbox.action.openBrowser')}
            </Action>
            <Action
              primary
              disabled={props.busy}
              onClick={() => props.handlers.onReleaseBrowserLock(String(payload().profileKey ?? 'default'))}
            >
              {translate('inbox.action.releaseBrowserLock')}
            </Action>
          </div>
        </div>
      </Match>

      {/* 3. Model switch offer */}
      <Match when={item().kind === 'switch_offer'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{fullCopy().title}</p>
            <Show when={fullCopy().summary}>
              <p class={`uinbox-inline-sub${summaryNeedsExpand() && !copyExpanded() ? ' is-clamped' : ''}`}>
                {fullCopy().summary}
              </p>
            </Show>
            <Show when={summaryNeedsExpand()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={copyExpanded() ? 'true' : 'false'}
                onClick={() => setCopyExpanded((v) => !v)}
              >
                <Icon name={copyExpanded() ? 'down' : 'next'} size="xs" />
                <span>{translate(copyExpanded() ? 'inbox.action.showLess' : 'inbox.action.showMore')}</span>
              </button>
            </Show>
          </div>
          <div class="uinbox-inline-actions">
            <Action
              disabled={props.busy}
              onClick={() => props.handlers.onSwitchOfferRespond(String(payload().runId ?? item().ref), false)}
            >
              {translate('inbox.action.dismiss')}
            </Action>
            <Action
              primary
              disabled={props.busy}
              onClick={() => props.handlers.onSwitchOfferRespond(String(payload().runId ?? item().ref), true)}
            >
              {translate('inbox.action.switchAndRetry')}
            </Action>
          </div>
        </div>
      </Match>

      {/* 4. Host-local remote device pairing request */}
      <Match when={item().kind === 'remote_pairing'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{item().title}</p>
            <p class="uinbox-inline-sub">
              {translate('inbox.status.pairingMeta', {
                platform: pairingInfo()?.platform ?? 'device',
                source: pairingInfo()?.source ?? 'relay',
              })}{' '}
              <span class="uinbox-code-badge">{pairingInfo()?.verifyCode ?? ''}</span>
            </p>
          </div>
          <div class="uinbox-inline-actions">
            <Action
              disabled={props.busy}
              onClick={() => props.handlers.onDecidePairing(pairingInfo()?.requestId ?? item().ref, false)}
            >
              {translate('inbox.action.rejectPairing')}
            </Action>
            <Action
              primary
              disabled={props.busy}
              onClick={() => props.handlers.onDecidePairing(pairingInfo()?.requestId ?? item().ref, true)}
            >
              {translate('inbox.action.approvePairing')}
            </Action>
          </div>
        </div>
      </Match>

      {/* 4b. MCP OAuth re-authorization required */}
      <Match when={item().kind === 'mcp_auth_required'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{item().title}</p>
            <p class="uinbox-inline-sub">{item().summary}</p>
          </div>
          <div class="uinbox-inline-actions">
            <Show
              when={!isReadOnlyRemote()}
              fallback={
                <span class="uinbox-readonly-note">
                  <Icon name="monitor" size="xs" />
                  <span>{translate('inbox.status.readOnlyRemote')}</span>
                </span>
              }
            >
              <Action
                primary
                onClick={() =>
                  go(
                    normalizeDesktopNavigationTarget(String(payload().settingsRoute ?? 'settings/mcp')) ??
                      'settings/mcp',
                  )
                }
              >
                {payload().authMode && payload().authMode !== 'oauth'
                  ? translate('inbox.action.updateCredentials')
                  : translate('inbox.action.reauthorize')}
              </Action>
            </Show>
          </div>
        </div>
      </Match>

      {/* 5. Failed BOT turn or Flow run */}
      <Match when={item().kind === 'failed_bot_turn' || item().kind === 'failed_flow_run'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{localizedRunError() ?? formatLocalizedInboxTitle(item(), translate)}</p>
            <Show when={techText()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={techOpen() ? 'true' : 'false'}
                onClick={() => setTechOpen((v) => !v)}
              >
                <Icon name={techOpen() ? 'down' : 'next'} size="xs" />
                <span>{translate('inbox.action.diagnosticDetails')}</span>
              </button>
            </Show>
            <Show when={isFlowFailure() && linkedOptId()}>
              {(sugId) => (
                <button
                  type="button"
                  class="uinbox-opt-crosslink"
                  onClick={() => props.handlers.onFocusSuggestion(sugId())}
                >
                  <span class="uinbox-opt-crosslink-dot" aria-hidden="true" />
                  <span>{translate('inbox.flowOpt.suggestionReady')}</span>
                  <span class="uinbox-opt-crosslink-cta">{translate('inbox.flowOpt.viewSuggestion')}</span>
                </button>
              )}
            </Show>
          </div>
          <div class="uinbox-inline-actions">
            <Action disabled={props.busy} onClick={() => props.handlers.onDismiss(item())}>
              {translate('inbox.action.dismiss')}
            </Action>
            <Show when={Boolean(browserAuth()?.profileKey) && !props.remoteActive}>
              <Action
                primary={!item().batchActions.includes('retry_run')}
                disabled={props.busy}
                onClick={() => props.handlers.onOpenBrowserProfile(browserAuth()!.profileKey!)}
              >
                {translate('inbox.action.openBrowser')}
              </Action>
            </Show>
            <Show when={item().batchActions.includes('retry_run')}>
              <Action primary disabled={props.busy} onClick={() => props.handlers.onRetryRun(item())}>
                {translate(isFlowFailure() ? 'inbox.action.rerun' : 'inbox.action.retry')}
              </Action>
            </Show>
          </div>
        </div>
        <Show when={techOpen() && techText()}>
          <pre class="uinbox-tech-pre">{techText()}</pre>
        </Show>
      </Match>

      {/* 6. Persistent health & host security alerts */}
      <Match
        when={
          item().kind === 'model_auth_issue' ||
          item().kind === 'channel_error' ||
          item().kind === 'cua_permission_missing' ||
          item().kind === 'remote_privilege_elevated'
        }
      >
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{fullCopy().title}</p>
            <Show when={fullCopy().summary}>
              <p class={`uinbox-inline-sub${summaryNeedsExpand() && !copyExpanded() ? ' is-clamped' : ''}`}>
                {fullCopy().summary}
              </p>
            </Show>
            <Show when={summaryNeedsExpand()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={copyExpanded() ? 'true' : 'false'}
                onClick={() => setCopyExpanded((v) => !v)}
              >
                <Icon name={copyExpanded() ? 'down' : 'next'} size="xs" />
                <span>{translate(copyExpanded() ? 'inbox.action.showLess' : 'inbox.action.showMore')}</span>
              </button>
            </Show>
          </div>
          <div class="uinbox-inline-actions">
            <Action disabled={props.busy} onClick={() => props.handlers.onDismiss(item())}>
              {translate('inbox.action.dismiss')}
            </Action>
            <Show
              when={!isReadOnlyRemote()}
              fallback={
                <span class="uinbox-readonly-note">
                  <Icon name="monitor" size="xs" />
                  <span>{translate('inbox.status.readOnlyRemote')}</span>
                </span>
              }
            >
              <Show
                when={item().kind === 'cua_permission_missing'}
                fallback={
                  <Action primary onClick={() => go(targetSettingsRoute())}>
                    {translate('inbox.action.openSettings')}
                  </Action>
                }
              >
                <Action
                  primary
                  disabled={props.busy}
                  onClick={() => props.handlers.onOpenMacPrivacy(missingAreas()[0] ?? 'screen')}
                >
                  {translate('inbox.action.openPrivacy')}
                </Action>
              </Show>
            </Show>
          </div>
        </div>
      </Match>

      {/* 7. Schedule / watcher / proactive budget pause */}
      <Match when={item().kind === 'schedule_or_watcher_paused'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{fullCopy().title}</p>
            <Show when={fullCopy().summary}>
              <p class={`uinbox-inline-sub${summaryNeedsExpand() && !copyExpanded() ? ' is-clamped' : ''}`}>
                {fullCopy().summary}
              </p>
            </Show>
            <Show when={summaryNeedsExpand()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={copyExpanded() ? 'true' : 'false'}
                onClick={() => setCopyExpanded((v) => !v)}
              >
                <Icon name={copyExpanded() ? 'down' : 'next'} size="xs" />
                <span>{translate(copyExpanded() ? 'inbox.action.showLess' : 'inbox.action.showMore')}</span>
              </button>
            </Show>
          </div>
          <div class="uinbox-inline-actions">
            <Action disabled={props.busy} onClick={() => props.handlers.onDismiss(item())}>
              {translate('inbox.action.dismiss')}
            </Action>
            <Show when={payload().kind === 'watcher'}>
              <Action primary disabled={props.busy} onClick={() => props.handlers.onResumeAutomation(item())}>
                {translate('inbox.action.resumeAutomation')}
              </Action>
            </Show>
          </div>
        </div>
      </Match>

      {/* 8. Pending memory candidate or project memory proposal */}
      <Match when={item().kind === 'memory_candidate' || item().kind === 'project_memory_proposal'}>
        <Show
          when={editingMemory()}
          fallback={
            <div class="uinbox-inline-row">
              <div class="uinbox-inline-copy">
                <Show when={item().kind === 'memory_candidate' && memoryPreviousText()}>
                  {(prev) => <span class="uinbox-diff-prev">{prev()}</span>}
                </Show>
                <p class="uinbox-inline-title">
                  {item().kind === 'project_memory_proposal' ? item().title : memoryFullText()}
                </p>
                <Show
                  when={item().kind === 'project_memory_proposal'}
                  fallback={
                    <p class="uinbox-inline-sub">
                      {translate(memoryPreviousText() ? 'inbox.status.memoryUpdate' : 'inbox.status.memoryNew')}
                    </p>
                  }
                >
                  <p class="uinbox-inline-sub">{String(payload().rationale ?? item().summary ?? '')}</p>
                  <Show when={typeof payload().proposedContent === 'string' && payload().proposedContent}>
                    <pre class="project-proposal-diff">{String(payload().proposedContent)}</pre>
                  </Show>
                </Show>
              </div>
              <div class="uinbox-inline-actions">
                <Action
                  disabled={props.busy}
                  onClick={() => {
                    setMemoryDraft(
                      item().kind === 'project_memory_proposal'
                        ? String(payload().proposedContent ?? '')
                        : memoryFullText(),
                    );
                    setEditingMemory(true);
                  }}
                >
                  {translate('inbox.action.edit')}
                </Action>
                <Action disabled={props.busy} onClick={() => props.handlers.onRejectMemory(item())}>
                  {translate('inbox.action.reject')}
                </Action>
                <Action neutral disabled={props.busy} onClick={() => props.handlers.onApplyMemory(item())}>
                  {translate('inbox.action.apply')}
                </Action>
              </div>
            </div>
          }
        >
          <textarea
            class="uinbox-quick-textarea"
            value={memoryDraft()}
            placeholder={translate('inbox.editMemoryPlaceholder')}
            onInput={(e) => setMemoryDraft(e.currentTarget.value)}
          />
          <div class="uinbox-inline-actions">
            <Action disabled={props.busy} onClick={() => setEditingMemory(false)}>
              {translate('inbox.action.cancel')}
            </Action>
            <Action
              neutral
              disabled={props.busy || !memoryDraft().trim()}
              onClick={() => {
                props.handlers.onApplyMemory(item(), memoryDraft().trim());
                setEditingMemory(false);
              }}
            >
              {translate('inbox.action.saveApply')}
            </Action>
          </div>
        </Show>
      </Match>

      {/* 8b. Cumulative Flow optimization suggestion */}
      <Match when={item().kind === 'flow_optimization'}>
        <FlowOptimizationBody
          view={parseFlowOptimizationView(payload(), {
            ref: item().ref,
            flowId: item().entity.id,
            flowName: item().entity.name,
            title: item().title,
            summary: item().summary,
          })}
          busy={props.busy}
          remoteActive={props.remoteActive}
          bots={props.handlers.activeBots?.()}
          onApply={props.handlers.onApplyFlowOptimization}
          onDismiss={props.handlers.onDismissFlowOptimization}
          onHandoffToBot={props.handlers.onHandoffFlowOptimization}
          onOpenBrowserProfile={props.handlers.onOpenBrowserProfile}
        />
      </Match>

      {/* 8c. Post-session Skill learning suggestion */}
      <Match when={item().kind === 'skill_learning_suggestion'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{fullCopy().title}</p>
            <Show when={fullCopy().summary}>
              <p class={`uinbox-inline-sub${summaryNeedsExpand() && !copyExpanded() ? ' is-clamped' : ''}`}>
                {fullCopy().summary}
              </p>
            </Show>
            <Show when={summaryNeedsExpand()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={copyExpanded() ? 'true' : 'false'}
                onClick={() => setCopyExpanded((v) => !v)}
              >
                <Icon name={copyExpanded() ? 'down' : 'next'} size="xs" />
                <span>{translate(copyExpanded() ? 'inbox.action.showLess' : 'inbox.action.showMore')}</span>
              </button>
            </Show>
            <Show when={typeof payload().diffPreview === 'string' && String(payload().diffPreview).trim().length > 0}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={skillDiffOpen() ? 'true' : 'false'}
                onClick={() => setSkillDiffOpen((v) => !v)}
              >
                <Icon name={skillDiffOpen() ? 'down' : 'next'} size="xs" />
                <span>{translate(skillDiffOpen() ? 'inbox.action.hideDiff' : 'inbox.action.showDiff')}</span>
              </button>
            </Show>
          </div>
          <div class="uinbox-inline-actions">
            <Action disabled={props.busy} onClick={() => props.handlers.onDismissSkillSuggestion(item())}>
              {translate('inbox.action.dismiss')}
            </Action>
            <Action neutral disabled={props.busy} onClick={() => props.handlers.onApplySkillSuggestion(item())}>
              {translate('inbox.action.applyToSkill')}
            </Action>
          </div>
        </div>
        <Show
          when={
            skillDiffOpen() &&
            typeof payload().diffPreview === 'string' &&
            String(payload().diffPreview).trim().length > 0
          }
        >
          <pre class="uinbox-tech-pre">{String(payload().diffPreview)}</pre>
        </Show>
      </Match>

      {/* 9. Follow-up item */}
      <Match when={item().kind === 'follow_up'}>
        <div class="uinbox-inline-row">
          <div class="uinbox-inline-copy">
            <p class="uinbox-inline-title">{fullCopy().title}</p>
            <Show when={fullCopy().summary}>
              <p class={`uinbox-inline-sub${summaryNeedsExpand() && !copyExpanded() ? ' is-clamped' : ''}`}>
                {fullCopy().summary}
              </p>
            </Show>
            <Show when={summaryNeedsExpand()}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={copyExpanded() ? 'true' : 'false'}
                onClick={() => setCopyExpanded((v) => !v)}
              >
                <Icon name={copyExpanded() ? 'down' : 'next'} size="xs" />
                <span>{translate(copyExpanded() ? 'inbox.action.showLess' : 'inbox.action.showMore')}</span>
              </button>
            </Show>
          </div>
          <Show when={!replyingFollowUp()}>
            <div class="uinbox-inline-actions">
              <Action disabled={props.busy} onClick={() => props.handlers.onFollowUpClose(item(), 'close')}>
                {translate('inbox.action.close')}
              </Action>
              <Action
                primary
                disabled={props.busy}
                onClick={() => {
                  setReplyDraft('');
                  setReplyingFollowUp(true);
                }}
              >
                {translate('inbox.action.reply')}
              </Action>
            </div>
          </Show>
        </div>
        <Show when={replyingFollowUp()}>
          <div class="uinbox-quick-form">
            <input
              type="text"
              class="uinbox-quick-input"
              value={replyDraft()}
              placeholder={translate('inbox.replyPlaceholder')}
              onInput={(e) => setReplyDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && replyDraft().trim()) {
                  e.preventDefault();
                  props.handlers.onFollowUpReply(item(), replyDraft().trim());
                  setReplyingFollowUp(false);
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  setReplyingFollowUp(false);
                }
              }}
            />
            <Action disabled={props.busy} onClick={() => setReplyingFollowUp(false)}>
              {translate('inbox.action.cancel')}
            </Action>
            <Action
              primary
              disabled={props.busy || !replyDraft().trim()}
              onClick={() => {
                props.handlers.onFollowUpReply(item(), replyDraft().trim());
                setReplyingFollowUp(false);
              }}
            >
              {translate('inbox.action.send')}
            </Action>
          </div>
        </Show>
      </Match>
    </Switch>
  );
}
