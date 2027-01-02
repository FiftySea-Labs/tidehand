import { formatAttentionDeadline } from '@tidehand/i18n/format';
import {
  buildFallbackAttentionPresentation,
  extractAttentionPresentation,
  formatBytesCompact,
  hasApprovalContext,
  isReadonlyDelegatedApproval,
  isTrustedUpgradeEligibleApprovalDetails,
  resolveAttentionExecutor,
  resolveLocalizedText,
  sensitiveBadgeKey,
  type AttentionFullPayloadResponse,
  type AttentionIconName,
  type AttentionPresentation,
  type LocalizedText,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import { invoke } from '../../app/host';
import { openBrowserDock } from '../../features/browser/browser-dock-store';
import { href } from '../../app/navigation';
import type { Bot } from '../../features/bots/live-types';
import type { Flow } from '../../features/flows/live-types';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { ErrorNotice, Status, timestamp } from '../../ui/live';
import { createAttentionSwapGuard } from './attention-swap-guard';
import { AttentionStructuredInput, isStructuredInputAttention } from './AttentionStructuredInput';

function mapAttentionIcon(icon: AttentionIconName): IconName {
  switch (icon) {
    case 'terminal':
      return 'terminal';
    case 'file':
      return 'file';
    case 'plug':
      return 'plug';
    case 'globe':
      return 'globe';
    case 'monitor':
      return 'monitor';
    case 'send':
      return 'send';
    case 'server':
      return 'devices';
    case 'bot':
      return 'sparkles';
    case 'sliders':
      return 'sliders';
    case 'swap':
      return 'swap';
    case 'key':
      return 'key';
    case 'help':
      return 'help';
    default:
      return 'shield';
  }
}

export function resolveDesktopPresentation(item: AttentionItem): AttentionPresentation {
  return (
    extractAttentionPresentation(item.details) ??
    buildFallbackAttentionPresentation({ kind: item.kind, details: item.details })
  );
}

/**
 * Unified 4-layer semantic authorization & input card shared by inline BOT/Flow surfaces
 * and the Desktop Operations Inbox so both surfaces maintain full parity.
 */
export function AttentionCardView(props: {
  item: AttentionItem;
  surface: 'inline' | 'inbox';
  flat?: boolean;
  shortcutsActive?: boolean;
  executorKind?: 'bot' | 'flow';
  bot?: Bot;
  flow?: Flow;
  sessionId?: string;
  delegatedFromLabel?: string;
  pending: boolean;
  actionPending?: boolean;
  error?: unknown;
  onRespond: (
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { rememberForRun?: boolean; rememberForSession?: boolean; rememberRule?: boolean; answer?: string },
  ) => void;
  onUpgradeWorkspaceAuto?: (item: AttentionItem) => void;
  onUpgradeTrusted?: (item: AttentionItem) => void;
}) {
  const { t, language } = usePreferences();
  const translateAny = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
  const trLoc = (text: LocalizedText | undefined) => resolveLocalizedText(text, translateAny);

  let cardRef: HTMLElement | undefined;
  const [answer, setAnswer] = createSignal('');
  const [structuredState, setStructuredState] = createSignal<{ answer: string; canSubmit: boolean }>({
    answer: '',
    canSubmit: false,
  });
  const [armedHighRisk, setArmedHighRisk] = createSignal(false);
  const [confirmTrustedOpen, setConfirmTrustedOpen] = createSignal(false);
  const [rawExpanded, setRawExpanded] = createSignal(false);
  const [copiedJson, setCopiedJson] = createSignal(false);
  const [loadedFullJson, setLoadedFullJson] = createSignal<string | undefined>(undefined);
  const [fullPayloadUnlocked, setFullPayloadUnlocked] = createSignal(false);
  const [loadingFull, setLoadingFull] = createSignal(false);
  const swapGuard = createAttentionSwapGuard(
    () => props.item.id,
    () => props.pending,
    () => cardRef?.parentElement ?? null,
  );

  createKeyedEffect(
    () => props.item.id,
    () => {
      setAnswer('');
      setStructuredState({ answer: '', canSubmit: false });
      setArmedHighRisk(false);
      setRawExpanded(false);
      setCopiedJson(false);
      setLoadedFullJson(undefined);
      setFullPayloadUnlocked(false);
      setLoadingFull(false);
    },
  );

  // Auto-disarm high-risk two-step confirmation on outside click or window blur.
  createEffect(
    () => armedHighRisk(),
    (armed) => {
      if (!armed) return;
      const onPointerDown = (event: PointerEvent) => {
        if (cardRef && event.target instanceof Node && !cardRef.contains(event.target)) {
          setArmedHighRisk(false);
        }
      };
      const onBlur = () => setArmedHighRisk(false);
      window.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('blur', onBlur);
      return () => {
        window.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('blur', onBlur);
      };
    },
  );

  const presentation = createMemo(() => resolveDesktopPresentation(props.item));
  const isApproval = () => props.item.kind === 'approval';
  const isReadonlyWaiting = () => isReadonlyDelegatedApproval(props.item);
  const isBrowserHandoff = () => presentation().category === 'browser_handoff';
  const isHighRisk = () => !isReadonlyWaiting() && presentation().capabilities.requireStrongConfirm;
  const missingContext = () => isApproval() && !isReadonlyWaiting() && !hasApprovalContext(presentation());
  const isTruncatedLocked = () =>
    isApproval() && !isReadonlyWaiting() && presentation().technical.truncated && !fullPayloadUnlocked();

  const browserProfileKey = () =>
    typeof props.item.details.profileKey === 'string' ? props.item.details.profileKey : 'default';

  const itemExecutor = createMemo(() => resolveAttentionExecutor(props.item));
  const matchesProvidedBot = () => {
    if (!props.bot || props.bot.archived) return false;
    const exec = itemExecutor();
    return !exec || (exec.kind === 'bot' && exec.id === props.bot.id);
  };
  const isFlowTrustedTarget = () => {
    const exec = itemExecutor();
    if (!exec || exec.kind !== 'flow') return false;
    if (props.flow && props.flow.id === exec.id) {
      if (props.flow.archived) return false;
      return (props.flow.permissionPolicy ?? 'workspace_auto') !== 'trusted';
    }
    return (exec.permissionPolicy ?? 'workspace_auto') !== 'trusted';
  };
  const flowTargetName = () => {
    const exec = itemExecutor();
    if (props.flow && exec?.kind === 'flow' && props.flow.id === exec.id) return props.flow.name;
    const fromDetails = typeof props.item.details.flowName === 'string' ? props.item.details.flowName.trim() : '';
    return fromDetails || presentation().actorLabel || exec?.id || 'Flow';
  };

  const canUpgradeWorkspaceAuto = () =>
    Boolean(
      props.onUpgradeWorkspaceAuto &&
        isApproval() &&
        !isBrowserHandoff() &&
        !isHighRisk() &&
        presentation().category !== 'model_handoff' &&
        matchesProvidedBot() &&
        (props.bot?.permissionPolicy ?? 'workspace_auto') === 'ask',
    );

  const canUpgradeTrusted = () => {
    const eligibleBotTarget = matchesProvidedBot() && (props.bot?.permissionPolicy ?? 'workspace_auto') !== 'trusted';
    const eligibleTarget = eligibleBotTarget || isFlowTrustedTarget();
    return Boolean(
      props.onUpgradeTrusted &&
        isApproval() &&
        !isBrowserHandoff() &&
        presentation().category !== 'model_handoff' &&
        isTrustedUpgradeEligibleApprovalDetails(props.item.details) &&
        eligibleTarget,
    );
  };

  const canSubmitInput = () => {
    if (isApproval()) return true;
    if (isStructuredInputAttention(props.item)) {
      return structuredState().canSubmit === true;
    }
    return answer().trim().length > 0;
  };

  const resolveInputAnswer = () => {
    if (isApproval()) return undefined;
    if (isStructuredInputAttention(props.item)) {
      return structuredState().answer;
    }
    return answer().trim();
  };

  const rawJsonText = () => loadedFullJson() ?? presentation().technical.rawArguments;

  const expired = () => props.item.expiresAt !== undefined && props.item.expiresAt <= Date.now();
  const [deadlineReached, setDeadlineReached] = createSignal(expired());
  createEffect(
    () => props.item.expiresAt,
    (deadline) => {
      setDeadlineReached(expired());
      if (!deadline || expired()) return;
      const timer = setTimeout(() => setDeadlineReached(expired()), Math.min(deadline - Date.now(), 2_147_483_647));
      return () => clearTimeout(timer);
    },
  );
  const grantBlocked = () =>
    Boolean(
      props.actionPending ||
        swapGuard.isSwapGuardActive() ||
        isTruncatedLocked() ||
        missingContext() ||
        isReadonlyWaiting() ||
        !props.pending ||
        deadlineReached() ||
        expired(),
    );

  const expiryLabel = () => formatAttentionDeadline(props.item.expiresAt, translateAny);

  async function handleLoadFullPayload() {
    if (loadingFull()) return;
    setLoadingFull(true);
    try {
      const res = await invoke<AttentionFullPayloadResponse>('attention.getFullPayload', {
        attentionId: props.item.id,
      });
      setLoadedFullJson(res.rawArguments);
      setFullPayloadUnlocked(res.truncated === false || res.capped === true);
      setRawExpanded(true);
    } catch {
      // Keep locked if full payload fetch failed.
    } finally {
      setLoadingFull(false);
    }
  }

  async function handleCopyJson() {
    const text = rawJsonText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  }

  function submitDecision(
    decision: 'allow' | 'deny',
    options?: { rememberForRun?: boolean; rememberForSession?: boolean; rememberRule?: boolean; answer?: string },
  ) {
    if (swapGuard.isSwapGuardBlocked()) return;
    swapGuard.recordDecisionSubmitted();
    if (options !== undefined) {
      props.onRespond(props.item, decision, options);
    } else {
      props.onRespond(props.item, decision);
    }
  }

  function handlePrimaryAllow() {
    if (grantBlocked() || swapGuard.isSwapGuardBlocked()) return;
    if (!isApproval() && !canSubmitInput()) return;
    if (isApproval() && isHighRisk() && !armedHighRisk()) {
      setArmedHighRisk(true);
      return;
    }
    setArmedHighRisk(false);
    submitDecision('allow', {
      answer: resolveInputAnswer(),
    });
  }

  function handleDeny() {
    if (props.actionPending || swapGuard.isSwapGuardBlocked()) return;
    setArmedHighRisk(false);
    submitDecision('deny');
  }

  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);
  const approveShortcutLabel = isMac ? '⌘↵' : 'Ctrl↵';

  const primaryLabel = () => {
    if (isTruncatedLocked()) return translateAny('attention.ui.loadFullFirst');
    if (isApproval() && isHighRisk()) {
      return armedHighRisk() ? translateAny('attention.ui.highRiskStep2') : translateAny('attention.ui.highRiskStep1');
    }
    if (presentation().capabilities.allowOnceLabel) {
      return trLoc(presentation().capabilities.allowOnceLabel);
    }
    return isApproval() ? translateAny('attention.ui.allowOnce') : translateAny('attention.ui.sendAnswer');
  };

  const denyLabel = () =>
    presentation().capabilities.denyLabel
      ? trLoc(presentation().capabilities.denyLabel)
      : translateAny('attention.ui.deny');

  return (
    <section
      ref={cardRef}
      class={[
        'inline-attention-card',
        'sem-attention-card',
        { 'is-danger': isHighRisk(), 'is-inbox': props.surface === 'inbox', 'is-flat': props.flat === true },
      ]}
      tabindex={props.pending && !props.flat && !isReadonlyWaiting() ? 0 : undefined}
      onKeyDown={(event) => {
        if (
          !props.pending ||
          isReadonlyWaiting() ||
          event.isComposing ||
          props.actionPending ||
          swapGuard.isSwapGuardBlocked()
        )
          return;
        const targetEl = event.target as HTMLElement | null;
        const insideEditable = Boolean(targetEl?.closest('input, textarea, select'));
        const insideInteractive = Boolean(targetEl?.closest('button, a, input, textarea, select'));
        // Safety invariant: Enter never instant-approves high-risk or truncated cards.
        if (
          isApproval() &&
          !isHighRisk() &&
          !isTruncatedLocked() &&
          event.key === 'Enter' &&
          !event.shiftKey &&
          !insideInteractive
        ) {
          event.preventDefault();
          event.stopPropagation();
          handlePrimaryAllow();
        } else if (!props.flat && event.key === 'Escape' && !insideEditable) {
          event.preventDefault();
          event.stopPropagation();
          handleDeny();
        }
      }}
    >
      {/* Layer 1: At-a-Glance Intent, Actor, Risk & Expiry */}
      <div class="inline-attention-head">
        <div class="inline-attention-title">
          <span class="sem-attention-icon" aria-hidden="true">
            <Icon name={mapAttentionIcon(presentation().icon)} size="sm" />
          </span>
          <div class="sem-attention-heading">
            <strong class="sem-attention-title-text">{trLoc(presentation().intentTitle)}</strong>
            <Show
              when={props.delegatedFromLabel}
              fallback={
                <Show when={presentation().actorLabel}>
                  {(actor) => <span class="sem-attention-actor">{actor()}</span>}
                </Show>
              }
            >
              {(chain) => (
                <span class="sem-attention-actor">
                  {translateAny('attention.ui.delegatedFrom', { chain: chain() })}
                </span>
              )}
            </Show>
          </div>
        </div>
        <div class="sem-attention-meta-right">
          <Show when={props.pending && presentation().risk.level === 'high'}>
            <span class="sem-risk-indicator is-high">
              <span class="sem-status-dot" aria-hidden="true" />
              <span>{translateAny('attention.risk.high')}</span>
            </span>
          </Show>
          <Show when={props.pending && presentation().risk.level === 'medium' && isApproval()}>
            <span class="sem-risk-indicator is-medium">
              <span class="sem-status-dot" aria-hidden="true" />
              <span>{translateAny('attention.risk.medium')}</span>
            </span>
          </Show>
          <Show when={props.pending} fallback={<Status value={props.item.status} />}>
            <Show when={expiryLabel()}>
              {(exp) => (
                <span class="muted inline-attention-expiry" title={timestamp(props.item.expiresAt, language())}>
                  {exp()}
                </span>
              )}
            </Show>
            <Show when={!isApproval() && !props.actionPending && !swapGuard.isSwapGuardActive()}>
              <button
                type="button"
                class="inline-attention-close-btn"
                aria-label={t('common.action.close')}
                title={t('common.action.close')}
                onClick={() => handleDeny()}
              >
                <Icon name="close" size="sm" />
              </button>
            </Show>
          </Show>
        </div>
      </div>

      <div class="sem-attention-body">
        {/* Layer 1b: Explicit Blocking / Risk Reasons */}
        <Show when={presentation().risk.reasons.length > 0}>
          <div class={['sem-reason-strip', { 'is-high': isHighRisk() }]}>
            <span class="sem-reason-text">
              {presentation()
                .risk.reasons.map((r) => trLoc(r))
                .join(' · ')}
            </span>
          </div>
        </Show>

        {/* Layer 2: Scenario-Specific Key Preview */}
        <div class="sem-preview">
          {(() => {
            const pv = presentation().preview;
            if (pv.kind === 'shell') {
              return (
                <div class="sem-preview-shell">
                  <pre class="sem-cmd-strip">
                    <span class="sem-cmd-prompt">$ </span>
                    {pv.command}
                  </pre>
                  <div class="sem-meta-line">
                    <Show when={pv.directory}>
                      {(dir) => (
                        <span class="sem-meta-item">
                          <span>{translateAny('attention.ui.directory')}</span>
                          <code class="sem-meta-mono">{dir()}</code>
                        </span>
                      )}
                    </Show>
                    <Show when={typeof pv.sandboxed === 'boolean'}>
                      <span class={['sem-meta-flag', pv.sandboxed ? 'is-ok' : 'is-danger']}>
                        <span class="sem-status-dot" aria-hidden="true" />
                        <span>
                          {pv.sandboxed
                            ? translateAny('attention.ui.sandboxed')
                            : translateAny('attention.ui.unsandboxed')}
                        </span>
                      </span>
                    </Show>
                    <span class={['sem-meta-flag', pv.allowNetwork ? 'is-warn' : '']}>
                      <span class="sem-status-dot" aria-hidden="true" />
                      <span>
                        {pv.allowNetwork
                          ? translateAny('attention.ui.networkAllowed')
                          : translateAny('attention.ui.networkOffline')}
                      </span>
                    </span>
                  </div>
                </div>
              );
            }

            if (pv.kind === 'file') {
              const opKey =
                pv.operation === 'create'
                  ? 'attention.ui.fileCreate'
                  : pv.operation === 'delete'
                    ? 'attention.ui.fileDelete'
                    : pv.operation === 'export'
                      ? 'attention.ui.fileExport'
                      : 'attention.ui.fileEdit';
              return (
                <div class="sem-preview-file">
                  <div class="sem-target-line">
                    <span class="sem-pill is-info">{translateAny(opKey)}</span>
                    <code class="sem-path-mono">{pv.path}</code>
                    <Show when={pv.diffPreview}>
                      {(diff) => (
                        <>
                          <span class="sem-pill is-ok">+{diff().addedLines}</span>
                          <Show when={diff().removedLines > 0}>
                            <span class="sem-pill is-danger">-{diff().removedLines}</span>
                          </Show>
                        </>
                      )}
                    </Show>
                  </div>
                  <Show when={pv.diffPreview?.hunks}>
                    {(hunks) => (
                      <div class="sem-diff-box">
                        <For each={hunks().split('\n')}>
                          {(line) => (
                            <div
                              class={[
                                'sem-diff-line',
                                {
                                  'is-add': line.startsWith('+'),
                                  'is-del': line.startsWith('-'),
                                },
                              ]}
                            >
                              {line}
                            </div>
                          )}
                        </For>
                      </div>
                    )}
                  </Show>
                </div>
              );
            }

            if (pv.kind === 'mcp') {
              return (
                <div class="sem-preview-mcp">
                  <div class="sem-target-line">
                    <span>
                      {translateAny('attention.ui.server')} <strong>{pv.serverName}</strong>
                    </span>
                    <span class="muted">·</span>
                    <span>
                      {translateAny('attention.ui.action')} <code class="sem-meta-mono">{pv.actionName}</code>
                    </span>
                    <span class={['sem-pill', pv.readOnly ? 'is-ok' : 'is-warn']}>
                      {pv.readOnly
                        ? translateAny('attention.ui.readOnly')
                        : translateAny('attention.ui.writesExternal')}
                    </span>
                  </div>
                  <Show when={pv.highlights.length > 0}>
                    <dl class="sem-biz-kv">
                      <For each={pv.highlights}>
                        {(row) => (
                          <>
                            <dt>{row.label}</dt>
                            <dd class={row.mono ? 'sem-meta-mono' : undefined}>{row.value}</dd>
                          </>
                        )}
                      </For>
                    </dl>
                  </Show>
                </div>
              );
            }

            if (pv.kind === 'browser') {
              return (
                <div class="sem-preview-browser">
                  <Show when={pv.note}>{(note) => <p class="inline-attention-copy">{note()}</p>}</Show>
                  <div class="sem-target-line">
                    <Show when={pv.domain}>
                      {(domain) => (
                        <span>
                          {translateAny('attention.ui.targetDomain')} <strong>{domain()}</strong>
                        </span>
                      )}
                    </Show>
                    <Show when={pv.pathHint}>{(p) => <code class="sem-meta-mono">{p()}</code>}</Show>
                    <Show when={pv.sensitiveField}>
                      {(sf) => <span class="sem-pill is-danger">{translateAny(sensitiveBadgeKey(sf()))}</span>}
                    </Show>
                    <Show when={pv.vaultName}>{(vn) => <span class="sem-pill">{vn()}</span>}</Show>
                  </div>
                  <Show when={pv.elementHint}>
                    {(hint) => (
                      <div class="sem-meta-tags">
                        <code class="sem-meta-mono">{hint()}</code>
                      </div>
                    )}
                  </Show>
                </div>
              );
            }

            if (pv.kind === 'outbound_message') {
              return (
                <div class="sem-preview-im">
                  <div class="sem-target-line">
                    <span class="sem-pill is-info">
                      {pv.platform} ·{' '}
                      {pv.chatType === 'group'
                        ? translateAny('attention.ui.groupChat')
                        : translateAny('attention.ui.directMessage')}
                    </span>
                    <strong>{pv.recipient}</strong>
                  </div>
                  <Show when={pv.file}>
                    {(file) => (
                      <div class="sem-target-line">
                        <strong>{file().name}</strong>
                        <code>{file().path}</code>
                        <Show when={file().bytes !== undefined}>{file().bytes} B</Show>
                      </div>
                    )}
                  </Show>
                  <Show when={pv.messagePreview}>
                    {(msg) => <blockquote class="sem-quote-preview">{msg()}</blockquote>}
                  </Show>
                </div>
              );
            }

            if (pv.kind === 'remote_exec') {
              return (
                <div class="sem-preview-shell">
                  <div class="sem-target-line">
                    <span class="sem-pill is-danger">
                      {pv.protocol === 'ssh'
                        ? translateAny('attention.ui.sshHost')
                        : translateAny('attention.ui.androidDevice')}
                    </span>
                    <strong>{pv.hostLabel}</strong>
                    <Show when={pv.targetDetail}>{(d) => <code class="sem-meta-mono">{d()}</code>}</Show>
                  </div>
                  <Show when={pv.commandOrAction}>
                    {(cmd) => (
                      <pre class="sem-cmd-strip">
                        <Show when={pv.protocol === 'ssh'}>
                          <span class="sem-cmd-prompt">$ </span>
                        </Show>
                        {cmd()}
                      </pre>
                    )}
                  </Show>
                  <Show when={pv.extraFields && pv.extraFields.length > 0}>
                    <dl class="sem-biz-kv">
                      <For each={pv.extraFields ?? []}>
                        {(row) => (
                          <>
                            <dt>{row.label}</dt>
                            <dd class="sem-meta-mono">{row.value}</dd>
                          </>
                        )}
                      </For>
                    </dl>
                  </Show>
                </div>
              );
            }

            if (pv.kind === 'model_handoff') {
              return (
                <div class="sem-preview-handoff">
                  <div class="sem-handoff-flow">
                    <Show when={pv.fromLabel}>
                      {(from) => (
                        <>
                          <span>{from()}</span>
                          <span class="muted">→</span>
                        </>
                      )}
                    </Show>
                    <strong class="sem-handoff-target">
                      {pv.toLabel}
                      <Show when={pv.modelId}>{(m) => ` · ${m()}`}</Show>
                    </strong>
                  </div>
                  <Show when={pv.dataCategories.length > 0 || typeof pv.messageCount === 'number'}>
                    <div class="sem-meta-tags">
                      <span class="muted">{translateAny('attention.ui.dataToSend')}:</span>
                      <For each={pv.dataCategories}>{(cat) => <span class="sem-pill">{trLoc(cat)}</span>}</For>
                      <Show when={typeof pv.messageCount === 'number'}>
                        <span class="sem-pill">
                          {translateAny('attention.ui.messagesCount', { count: pv.messageCount! })}
                        </span>
                      </Show>
                    </div>
                  </Show>
                </div>
              );
            }

            // Generic key_value preview (skip duplicate rows for pending secret_handoff/mcp_setup
            // since AttentionStructuredInput renders vaultName/scope and mcpName/url inline).
            const hideStructuredRows =
              props.pending &&
              (presentation().category === 'secret_handoff' || presentation().category === 'mcp_setup');
            return (
              <div class="sem-preview-kv">
                <Show when={pv.note && presentation().category !== 'ask_user'}>
                  {(note) => <p class="inline-attention-copy">{note()}</p>}
                </Show>
                <Show when={pv.messagePreview}>
                  {(msg) => <blockquote class="sem-quote-preview">{msg()}</blockquote>}
                </Show>
                <Show when={!hideStructuredRows && pv.rows.length > 0}>
                  <dl class="sem-biz-kv">
                    <For each={pv.rows}>
                      {(row) => (
                        <>
                          <dt>{trLoc(row.label)}</dt>
                          <dd class={row.mono ? 'sem-meta-mono' : undefined}>{row.value}</dd>
                        </>
                      )}
                    </For>
                  </dl>
                </Show>
              </div>
            );
          })()}
        </div>

        {/* Structured Input Body (ask_user, secret_handoff, mcp_setup, free-text input) */}
        <Show when={props.pending && !isApproval()}>
          <Show
            when={isStructuredInputAttention(props.item)}
            fallback={
              <Field label={t('desktop.execution.yourAnswer')} multiline value={answer()} onInput={setAnswer} />
            }
          >
            <AttentionStructuredInput item={props.item} sessionId={props.sessionId} onChange={setStructuredState} />
          </Show>
        </Show>

        {/* Truncation Guard Banner (locks Allow until full payload is loaded) */}
        <Show when={props.pending && isTruncatedLocked()}>
          <div class="sem-truncate-guard">
            <span>
              {translateAny('attention.ui.truncatedWarning', {
                size: formatBytesCompact(presentation().technical.fullByteLength ?? 0),
              })}
            </span>
            <button
              type="button"
              class="sem-truncate-btn"
              disabled={loadingFull()}
              onClick={() => void handleLoadFullPayload()}
            >
              {loadingFull()
                ? translateAny('attention.ui.loadingFullPayload')
                : translateAny('attention.ui.loadFullPayload')}
            </button>
          </div>
        </Show>

        {/* Layer 3: Collapsed Technical Details (Expand on Demand) */}
        <Show
          when={
            !isReadonlyWaiting() &&
            rawJsonText() &&
            presentation().category !== 'ask_user' &&
            presentation().category !== 'secret_handoff'
          }
        >
          <div class="sem-tech-section">
            <div class="sem-tech-bar">
              <button
                type="button"
                class="sem-tech-toggle"
                aria-expanded={rawExpanded() ? 'true' : 'false'}
                onClick={() => setRawExpanded((prev) => !prev)}
              >
                <Icon name={rawExpanded() ? 'down' : 'next'} />
                <span>
                  {rawExpanded()
                    ? translateAny('attention.ui.hideRawParams')
                    : translateAny('attention.ui.inspectRawParams')}
                </span>
                <code class="sem-tech-tool">{presentation().technical.toolName}</code>
              </button>
              <Show when={rawExpanded()}>
                <button type="button" class="sem-copy-btn" onClick={() => void handleCopyJson()}>
                  <Icon name={copiedJson() ? 'check' : 'copy'} />
                  <span>
                    {copiedJson() ? translateAny('attention.ui.copied') : translateAny('attention.ui.copyJson')}
                  </span>
                </button>
              </Show>
            </div>
            <Show when={rawExpanded()}>
              <pre class="sem-tech-json">{rawJsonText()}</pre>
            </Show>
          </div>
        </Show>

        <Show when={props.surface === 'inbox' && !props.flat}>
          <div class="sem-inbox-meta">
            <span class="muted">
              {t('desktop.operations.requested')} {timestamp(props.item.createdAt, language())}
            </span>
            <a class="text-link" href={href(`runs/${props.item.runId}`)}>
              {t('desktop.base.runDetails')}
            </a>
          </div>
        </Show>

        <ErrorNotice error={props.error} />
      </div>

      {/* Layer 4: Honest Decision Action Footer */}
      <Show when={props.pending && isReadonlyWaiting()}>
        <div class="inline-attention-footer sem-attention-footer">
          <span class="muted">{translateAny('attention.ui.waitingAdminPrompt')}</span>
        </div>
      </Show>
      <Show when={props.pending && !isReadonlyWaiting()}>
        <div class="inline-attention-footer sem-attention-footer">
          <Show
            when={
              isApproval() && (isHighRisk() || (props.item.details.hasEnabledSchedule === true && canUpgradeTrusted()))
            }
          >
            <div class="sem-attention-footer-hints">
              <Show when={isHighRisk()}>
                <span class="sem-highrisk-hint">{translateAny('attention.ui.highRiskFooterHint')}</span>
              </Show>
              <Show when={props.item.details.hasEnabledSchedule === true && canUpgradeTrusted()}>
                <span class="sem-highrisk-hint">{translateAny('attention.ui.scheduledRunHint')}</span>
              </Show>
            </div>
          </Show>
          <Show when={missingContext()}>
            <p role="alert">
              {presentation().technical.toolName} · {t('desktop.base.insufficientApprovalInfo')}
            </p>
          </Show>
          <Show when={!missingContext()}>
            <div class="inline-attention-secondary-links">
              <Show when={presentation().capabilities.permanentRule}>
                {(rule) => {
                  const scopeText = () => trLoc(rule().label);
                  return (
                    <button
                      type="button"
                      class="text-link inline-attention-upgrade"
                      title={trLoc(rule().detail)}
                      disabled={grantBlocked()}
                      onClick={() =>
                        !grantBlocked() && submitDecision('allow', { rememberForSession: true, rememberRule: true })
                      }
                    >
                      {rule().executorKind === 'flow'
                        ? translateAny('attention.ui.rememberRuleForFlow', { scope: scopeText() })
                        : translateAny('attention.ui.rememberRuleForBot', { scope: scopeText() })}
                    </button>
                  );
                }}
              </Show>
              <Show when={canUpgradeWorkspaceAuto()}>
                <button
                  type="button"
                  class="text-link inline-attention-upgrade"
                  disabled={grantBlocked()}
                  onClick={() => {
                    if (grantBlocked() || swapGuard.isSwapGuardBlocked()) return;
                    swapGuard.recordDecisionSubmitted();
                    props.onUpgradeWorkspaceAuto?.(props.item);
                  }}
                >
                  {translateAny('attention.ui.switchWorkspaceAuto')}
                </button>
              </Show>
              <Show when={canUpgradeTrusted()}>
                <button
                  type="button"
                  class="text-link inline-attention-upgrade"
                  disabled={grantBlocked()}
                  onClick={() => setConfirmTrustedOpen(true)}
                >
                  {isFlowTrustedTarget()
                    ? translateAny('attention.ui.switchFlowTrusted')
                    : translateAny('attention.ui.switchTrusted')}
                </button>
              </Show>
            </div>
          </Show>
          <div class="inline-attention-actions">
            <Show when={isBrowserHandoff()}>
              <Action
                disabled={props.actionPending}
                onClick={() => openBrowserDock({ profileKey: browserProfileKey() })}
              >
                {translateAny('attention.ui.openBrowser')}
              </Action>
            </Show>
            <Action disabled={props.actionPending || swapGuard.isSwapGuardActive()} onClick={handleDeny}>
              {denyLabel()}
              <Show when={props.shortcutsActive}>
                <kbd>Esc</kbd>
              </Show>
            </Action>
            <Show when={!missingContext()}>
              <Show
                when={
                  isApproval() &&
                  !isHighRisk() &&
                  props.item.details?.runApprovalEligible === true &&
                  props.item.details?.destructive !== true
                }
              >
                <button
                  type="button"
                  class="action"
                  disabled={grantBlocked()}
                  onClick={() => !grantBlocked() && submitDecision('allow', { rememberForRun: true })}
                >
                  {translateAny('attention.ui.allowForRun')}
                </button>
              </Show>
              <Show when={presentation().capabilities.sessionScope}>
                {(scope) => (
                  <button
                    type="button"
                    class="action"
                    disabled={grantBlocked()}
                    title={trLoc(scope().detail)}
                    onClick={() => !grantBlocked() && submitDecision('allow', { rememberForSession: true })}
                  >
                    {translateAny('attention.ui.allowSessionScoped', { scope: trLoc(scope().label) })}
                  </button>
                )}
              </Show>
              <button
                type="button"
                class={[
                  'action',
                  isApproval() && isHighRisk()
                    ? armedHighRisk()
                      ? 'sem-btn-danger-armed'
                      : 'sem-btn-danger-arm'
                    : 'primary',
                ]}
                disabled={grantBlocked() || (!isApproval() && !canSubmitInput())}
                onClick={handlePrimaryAllow}
              >
                {primaryLabel()}
                <Show when={props.shortcutsActive && isApproval() && !isHighRisk() && !isTruncatedLocked()}>
                  <kbd>{approveShortcutLabel}</kbd>
                </Show>
              </button>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={confirmTrustedOpen() && !grantBlocked()}>
        <Modal
          title={
            isFlowTrustedTarget()
              ? translateAny('attention.ui.switchFlowTrustedConfirmTitle')
              : translateAny('attention.ui.switchTrustedConfirmTitle')
          }
          onClose={() => setConfirmTrustedOpen(false)}
        >
          <div class="live-stack">
            <p>
              {isFlowTrustedTarget()
                ? translateAny('attention.ui.switchFlowTrustedConfirmBody', { name: flowTargetName() })
                : translateAny('attention.ui.switchTrustedConfirmBody')}
            </p>
            <div class="dialog-footer-actions">
              <Action autoFocus onClick={() => setConfirmTrustedOpen(false)}>
                {t('desktop.base.cancel')}
              </Action>
              <Action
                danger
                disabled={props.actionPending}
                onClick={() => {
                  setConfirmTrustedOpen(false);
                  if (!grantBlocked() && !swapGuard.isSwapGuardBlocked()) {
                    swapGuard.recordDecisionSubmitted();
                    props.onUpgradeTrusted?.(props.item);
                  }
                }}
              >
                {isFlowTrustedTarget()
                  ? translateAny('attention.ui.switchFlowTrustedConfirmAction')
                  : translateAny('attention.ui.switchTrustedConfirmAction')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </section>
  );
}
