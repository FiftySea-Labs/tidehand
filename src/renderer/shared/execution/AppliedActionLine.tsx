import {
  type ControlActionDomain,
  formatControlActionGroupSummary,
  formatControlActionSummary,
  partitionControlActions,
  resolveControlActionDomain,
  resolveControlActionUndoStates,
} from '@tidehand/i18n';
import type { DesktopStaticKey } from '@tidehand/i18n/desktop';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { ControlActionRecord, ControlActionUndoResult, ExecutorPermissionPolicy } from '../../../shared/host';
import {
  isValidExecutorInspectorRoutePath,
  isValidSettingsRoutePath,
  parseExecutorInspectorRoutePath,
} from '../../../shared/settings-places';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import type { Bot, Memory } from '../../features/bots/live-types';
import { fetchMemoryForInlineEdit } from '../../features/bots/memory/memory-lookup';
import { MemoryEditorModal } from '../../features/bots/memory/MemoryEditorModal';
import type { BrowserSettingsState, ComputerUseSettingsState } from '../../features/settings/capability-types';
import { useI18n } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Icon, type IconName } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { toast } from '../../ui/toast';

const ENTITY_ROUTE_RE = /^(?:(?:bots|flows|projects)\/[A-Za-z0-9._-]+|inbox)$/;
const LONG_LIST_COLLAPSE_THRESHOLD = 6;

const POLICY_RANK: Record<ExecutorPermissionPolicy, number> = {
  ask: 0,
  workspace_auto: 1,
  trusted: 2,
};

type WatchCondition =
  | { kind: 'permission_policy_upgraded'; executorKind: 'bot' | 'flow'; executorId: string; fromPolicy?: string }
  | { kind: 'shell_enabled'; executorKind: 'bot' | 'flow'; executorId: string }
  | { kind: 'workspace_bound'; executorKind: 'bot' | 'flow'; executorId: string }
  | { kind: 'capability_ready'; capabilityId: string; executorKind?: 'bot' | 'flow'; executorId?: string };

function domainIconName(domain: ControlActionDomain): IconName {
  switch (domain) {
    case 'schedule':
      return 'clock';
    case 'memory':
      return 'sparkles';
    case 'flow':
      return 'flow';
    case 'bot':
      return 'bot';
    case 'skill':
      return 'layers';
    case 'session':
      return 'chat';
    case 'settings':
      return 'settings';
  }
}

function extractWatchCondition(item: ControlActionRecord): WatchCondition | undefined {
  if (item.kind !== 'settings_link') return undefined;
  const raw = item.afterSnapshot?.watchCondition;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.kind !== 'string') return undefined;
  return rec as unknown as WatchCondition;
}

function resolveActionNavigation(item: ControlActionRecord): { path: string; labelKey: DesktopStaticKey } | undefined {
  const candidate = item.targetRoute ?? item.settingsPath;
  if (!candidate) return undefined;
  if (isValidSettingsRoutePath(candidate)) {
    return item.kind === 'settings_link'
      ? { path: candidate, labelKey: 'desktop.execution.action.openSettings' }
      : { path: candidate, labelKey: 'desktop.execution.action.view' };
  }
  const parsedInspector = parseExecutorInspectorRoutePath(candidate);
  if (parsedInspector) {
    return {
      path: candidate,
      labelKey:
        parsedInspector.kind === 'flow'
          ? 'desktop.execution.action.openFlowSettings'
          : 'desktop.execution.action.openBotSettings',
    };
  }
  if (ENTITY_ROUTE_RE.test(candidate)) {
    if (candidate === 'inbox') {
      return { path: candidate, labelKey: 'desktop.execution.action.view' };
    }
    if (candidate.startsWith('projects/')) {
      return { path: candidate, labelKey: 'desktop.execution.action.view' };
    }
    if (candidate.startsWith('bots/')) {
      return { path: candidate, labelKey: 'desktop.execution.action.viewBot' };
    }
    if (candidate.startsWith('flows/')) {
      return { path: candidate, labelKey: 'desktop.execution.action.openFlow' };
    }
  }
  return undefined;
}

/**
 * Calm L1 control-plane receipt list with conflict-checked Undo, localized
 * summaries, domain icons, and automatic disclosure folding for multi-action
 * turns while keeping `settings_link` and "Ready · Continue" rows visible.
 */
export function AppliedActionList(props: {
  actions: ControlActionRecord[];
  disabled?: boolean;
  bot?: Bot;
  isLatestAssistant?: boolean;
  onReadyContinue?: (promptText: string) => void;
  onInspectMemory?: (item: ControlActionRecord) => void;
  onOpenMemoryPanel?: () => void;
}) {
  const { t, language, formatError } = useI18n();
  const remote = useRemoteContext();
  const undoAction = createHostAction();
  const [expanded, setExpanded] = createSignal(false);
  const [pendingActionId, setPendingActionId] = createSignal<string | null>(null);
  const [continuedIds, setContinuedIds] = createSignal<ReadonlySet<string>>(new Set());
  const [editingMemory, setEditingMemory] = createSignal<{ botId: string; memory: Memory } | undefined>();
  const [inspectingMemoryId, setInspectingMemoryId] = createSignal<string | null>(null);
  const lifecycleSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('memory-lifecycle-v1'));

  const partitioned = createMemo(() => partitionControlActions(props.actions));
  const changeActions = () => partitioned().changeActions;
  const singleChangeAction = createMemo(() => (changeActions().length === 1 ? changeActions()[0] : undefined));
  const linkActions = () => partitioned().linkActions;
  const undoStates = createMemo(() => resolveControlActionUndoStates(changeActions()));
  const groupSummary = createMemo(() => formatControlActionGroupSummary(changeActions(), language()));

  const watchActive = createMemo(() => Boolean(props.isLatestAssistant && !props.disabled && props.onReadyContinue));
  const watchesComputer = createMemo(
    () =>
      watchActive() &&
      !remote.isRemote() &&
      linkActions().some((item) => {
        const cond = extractWatchCondition(item);
        return cond?.kind === 'capability_ready' && cond.capabilityId === 'computer_use';
      }),
  );
  const watchesBrowser = createMemo(
    () =>
      watchActive() &&
      !remote.isRemote() &&
      linkActions().some((item) => {
        const cond = extractWatchCondition(item);
        return cond?.kind === 'capability_ready' && cond.capabilityId === 'browser';
      }),
  );

  const computerSettings = createHostQuery<ComputerUseSettingsState>(
    'computer.settings',
    () => (watchesComputer() ? {} : undefined),
    true,
  );
  const browserSettings = createHostQuery<BrowserSettingsState>(
    'browser.settings',
    () => (watchesBrowser() ? {} : undefined),
    true,
  );

  function isWatchReady(item: ControlActionRecord): boolean {
    if (!watchActive() || continuedIds().has(item.id)) return false;
    const cond = extractWatchCondition(item);
    if (!cond) return false;
    const bot = props.bot;
    if (cond.kind === 'permission_policy_upgraded') {
      if (!bot || bot.id !== cond.executorId) return false;
      const currentPolicy = bot.permissionPolicy ?? 'workspace_auto';
      const fromPolicy =
        cond.fromPolicy === 'ask' || cond.fromPolicy === 'workspace_auto' || cond.fromPolicy === 'trusted'
          ? cond.fromPolicy
          : 'workspace_auto';
      return POLICY_RANK[currentPolicy] > POLICY_RANK[fromPolicy];
    }
    if (cond.kind === 'shell_enabled') {
      return Boolean(bot && bot.id === cond.executorId && bot.allowShell !== false);
    }
    if (cond.kind === 'workspace_bound') {
      return Boolean(bot && bot.id === cond.executorId && (bot.workspacePath || bot.hasWorkspace));
    }
    if (cond.kind === 'capability_ready') {
      if (cond.capabilityId === 'computer_use') {
        const cua = computerSettings.data();
        if (!cua?.enabled || cua.driver?.status !== 'running') return false;
        if (cua.platform === 'darwin') {
          return cua.permissions?.accessibility === 'granted' && cua.permissions?.screenRecording === 'granted';
        }
        return true;
      }
      if (cond.capabilityId === 'browser') {
        return Boolean(browserSettings.data()?.enabled);
      }
    }
    return false;
  }

  function handleReadyContinue(item: ControlActionRecord) {
    if (props.disabled || !props.onReadyContinue || continuedIds().has(item.id)) return;
    setContinuedIds((prev) => new Set([...prev, item.id]));
    props.onReadyContinue(t('desktop.execution.action.readyContinuePrompt'));
  }

  function handleUndo(item: ControlActionRecord) {
    const state = undoStates().get(item.id);
    if (
      props.disabled ||
      item.undone ||
      item.kind === 'settings_link' ||
      state?.status === 'blocked_by_newer' ||
      undoAction.pending()
    ) {
      return;
    }
    setPendingActionId(item.id);
    void undoAction
      .execute(
        () => invoke<ControlActionUndoResult>('controlActions.undo', { actionId: item.id }),
        () => refreshHostViews(),
      )
      .finally(() => {
        setPendingActionId((cur) => (cur === item.id ? null : cur));
      });
  }

  function handleNavigate(path?: string) {
    if (!path) return;
    if (!isValidSettingsRoutePath(path) && !isValidExecutorInspectorRoutePath(path) && !ENTITY_ROUTE_RE.test(path)) {
      return;
    }
    go(path);
  }

  async function handleInspectMemory(item: ControlActionRecord) {
    if (props.disabled || item.undone || item.kind !== 'save_memory' || !remote.canManage()) return;
    if (props.onInspectMemory) {
      props.onInspectMemory(item);
      return;
    }
    if (inspectingMemoryId()) return;
    setInspectingMemoryId(item.id);
    try {
      const lookup = await fetchMemoryForInlineEdit(item.botId, item.targetId);
      if (lookup.status === 'deleted' || !lookup.memory) {
        toast.info(t('desktop.execution.action.memoryUnavailable'), {
          id: `memory-missing-${item.targetId}`,
        });
        return;
      }
      setEditingMemory({ botId: item.botId, memory: lookup.memory });
    } catch (err) {
      const rawCode = (err as { code?: unknown } | null)?.code;
      const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
      const isNotFound = code === 'NOT_FOUND' || code === 'MEMORY_NOT_FOUND' || code === 'BOT_NOT_FOUND';
      if (isNotFound) {
        toast.info(t('desktop.execution.action.memoryUnavailable'), {
          id: `memory-missing-${item.targetId}`,
        });
      } else {
        const formatted = formatError(err);
        const message = formatted.message || t('desktop.execution.action.memoryLoadFailed');
        toast.error(message, {
          id: `memory-load-error-${item.targetId}`,
          action: {
            label: t('common.action.retry'),
            onClick: () => void handleInspectMemory(item),
          },
        });
      }
    } finally {
      setInspectingMemoryId((cur) => (cur === item.id ? null : cur));
    }
  }

  function renderChangeRow(getItem: () => ControlActionRecord, single: boolean) {
    const navTarget = () => (!getItem().undone ? resolveActionNavigation(getItem()) : undefined);
    const domain = () => resolveControlActionDomain(getItem().kind);
    const iconName = () => (getItem().undone ? 'undo' : domainIconName(domain()));
    const summaryText = () => formatControlActionSummary(getItem(), language());
    const isMemorySave = () => getItem().kind === 'save_memory';
    const isMemoryUpdate = () => isMemorySave() && getItem().summaryMeta?.op === 'updated';
    const memoryPreviousText = () =>
      isMemoryUpdate() && typeof getItem().summaryMeta?.previousText === 'string'
        ? getItem().summaryMeta!.previousText!.trim()
        : '';
    const undoLabel = () =>
      isMemorySave()
        ? isMemoryUpdate()
          ? t('desktop.execution.memoryRevert')
          : t('desktop.execution.memoryDismiss')
        : t('desktop.flows.undo');
    const undoneLabel = () =>
      isMemorySave()
        ? isMemoryUpdate()
          ? t('desktop.execution.memoryReverted')
          : t('desktop.execution.memoryDismissed')
        : t('desktop.execution.undone');
    const undoState = () => undoStates().get(getItem().id);
    const blockedByNewer = () => undoState()?.status === 'blocked_by_newer';
    const isRowPending = () => undoAction.pending() && pendingActionId() === getItem().id;

    return (
      <div
        class={[
          'applied-action-line',
          {
            'is-single': single,
            'is-undone': getItem().undone,
            'is-blocked': blockedByNewer(),
          },
        ]}
      >
        <span class="applied-action-icon" aria-hidden="true">
          <Icon name={iconName()} size="sm" />
        </span>
        <span class={['applied-action-summary', { 'is-clamped': !single }]} title={summaryText()}>
          {summaryText()}
          <Show when={memoryPreviousText() && !getItem().undone}>
            <span class="muted"> · {t('desktop.execution.memoryPreviousPreview', { text: memoryPreviousText() })}</span>
          </Show>
        </span>
        <div class="applied-action-controls">
          <Show when={navTarget()}>
            {(target) => (
              <button type="button" class="applied-action-link-btn" onClick={() => handleNavigate(target().path)}>
                {t(target().labelKey)}
              </button>
            )}
          </Show>
          <Show when={isMemorySave() && !getItem().undone && !props.disabled && remote.canManage()}>
            <button
              type="button"
              class="applied-action-link-btn"
              disabled={inspectingMemoryId() === getItem().id}
              onClick={() => void handleInspectMemory(getItem())}
            >
              {t('desktop.execution.action.viewEdit')}
            </button>
          </Show>
          <Show when={!getItem().undone} fallback={<span class="applied-action-status-text">{undoneLabel()}</span>}>
            <Show when={!props.disabled}>
              <Show
                when={!blockedByNewer()}
                fallback={
                  <button
                    type="button"
                    class="applied-action-undo-btn is-blocked"
                    disabled
                    aria-disabled="true"
                    title={t('controlActions.undoBlockedByNewer')}
                  >
                    {undoLabel()}
                  </button>
                }
              >
                <button
                  type="button"
                  class="applied-action-undo-btn"
                  disabled={undoAction.pending()}
                  aria-busy={isRowPending() ? 'true' : undefined}
                  onClick={() => handleUndo(getItem())}
                >
                  {undoLabel()}
                </button>
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    );
  }

  function renderLinkRow(item: ControlActionRecord) {
    const navTarget = () => resolveActionNavigation(item);
    const readyToContinue = () => isWatchReady(item);
    const summaryText = () => formatControlActionSummary(item, language());

    return (
      <div class={['applied-action-line is-link', { 'is-ready': readyToContinue() }]}>
        <span class="applied-action-icon" aria-hidden="true">
          <Icon name="settings" size="sm" />
        </span>
        <span class="applied-action-summary" title={summaryText()}>
          {summaryText()}
        </span>
        <div class="applied-action-controls">
          <Show
            when={readyToContinue()}
            fallback={
              <Show when={navTarget()}>
                {(target) => (
                  <button
                    type="button"
                    class="applied-action-link-btn is-primary"
                    onClick={() => handleNavigate(target().path)}
                  >
                    {t(target().labelKey)}
                  </button>
                )}
              </Show>
            }
          >
            <button
              type="button"
              class="applied-action-link-btn is-ready-continue"
              disabled={props.disabled}
              onClick={() => handleReadyContinue(item)}
            >
              <span class="applied-action-ready-dot" aria-hidden="true" />
              <span>{t('desktop.execution.action.readyContinue')}</span>
            </button>
          </Show>
        </div>
      </div>
    );
  }

  return (
    <Show when={props.actions.length > 0}>
      <div
        class={['applied-action-list', { 'is-open': expanded() }]}
        role="region"
        aria-label={t('desktop.execution.appliedActions')}
      >
        <Show when={singleChangeAction()}>{(item) => renderChangeRow(item, true)}</Show>

        <Show when={changeActions().length >= 2}>
          <div class={['applied-action-group', { 'is-open': expanded(), 'is-all-undone': groupSummary().allUndone }]}>
            <button
              type="button"
              class="applied-action-toggle"
              aria-expanded={expanded() ? 'true' : 'false'}
              title={groupSummary().title}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span class="applied-action-chevron" aria-hidden="true">
                <Icon name="next" size="xs" />
              </span>
              <span class={['applied-action-dot', { 'is-undone': groupSummary().allUndone }]} aria-hidden="true" />
              <span class="applied-action-toggle-label">{groupSummary().title}</span>
            </button>

            <Collapse open={expanded()}>
              <div class="applied-action-rail">
                <For each={changeActions()}>{(item) => renderChangeRow(() => item, false)}</For>
                <Show when={changeActions().length > LONG_LIST_COLLAPSE_THRESHOLD}>
                  <button type="button" class="applied-action-collapse-btn" onClick={() => setExpanded(false)}>
                    {t('controlActions.collapse')}
                  </button>
                </Show>
              </div>
            </Collapse>
          </div>
        </Show>

        <For each={linkActions()}>{(item) => renderLinkRow(item)}</For>

        <ErrorNotice error={undoAction.error()} />

        <Show when={editingMemory()}>
          {(target) => (
            <MemoryEditorModal
              botId={target().botId}
              memory={target().memory}
              lifecycleSupported={lifecycleSupported()}
              showQuickActions
              isRemote={remote.isRemote()}
              onOpenMemoryPanel={props.onOpenMemoryPanel}
              onClose={() => {
                setEditingMemory(undefined);
                refreshHostViews();
              }}
            />
          )}
        </Show>
      </div>
    </Show>
  );
}
