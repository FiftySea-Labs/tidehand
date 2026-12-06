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
import type { Bot } from '../../features/bots/live-types';
import type { BrowserSettingsState, ComputerUseSettingsState } from '../../features/settings/capability-types';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';

const ENTITY_ROUTE_RE = /^(?:bots|flows)\/[A-Za-z0-9._-]+$/;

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
 * Minimalist one-line receipt with conflict-checked Undo for control-plane
 * actions (BOTs, Skills, Flows, schedules, memories, product settings),
 * clickable deep-link rows for Settings or executor inspectors, and automatic
 * "Ready · Continue" continuation once a linked host switch becomes ready.
 */
export function AppliedActionList(props: {
  actions: ControlActionRecord[];
  disabled?: boolean;
  bot?: Bot;
  isLatestAssistant?: boolean;
  onReadyContinue?: (promptText: string) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const undoAction = createHostAction();
  const [continuedIds, setContinuedIds] = createSignal<ReadonlySet<string>>(new Set());

  const watchActive = createMemo(() => Boolean(props.isLatestAssistant && !props.disabled && props.onReadyContinue));
  const watchesComputer = createMemo(
    () =>
      watchActive() &&
      !remote.isRemote() &&
      props.actions.some((item) => {
        const cond = extractWatchCondition(item);
        return cond?.kind === 'capability_ready' && cond.capabilityId === 'computer_use';
      }),
  );
  const watchesBrowser = createMemo(
    () =>
      watchActive() &&
      !remote.isRemote() &&
      props.actions.some((item) => {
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
          return (
            cua.permissions?.accessibility === 'granted' && cua.permissions?.screenRecording === 'granted'
          );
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
    if (props.disabled || item.undone || item.kind === 'settings_link' || undoAction.pending()) return;
    void undoAction.execute(
      () => invoke<ControlActionUndoResult>('controlActions.undo', { actionId: item.id }),
      () => refreshHostViews(),
    );
  }

  function handleNavigate(path?: string) {
    if (!path) return;
    if (!isValidSettingsRoutePath(path) && !isValidExecutorInspectorRoutePath(path) && !ENTITY_ROUTE_RE.test(path)) {
      return;
    }
    go(path);
  }

  return (
    <Show when={props.actions.length > 0}>
      <div class="applied-action-list" role="region" aria-label={t('desktop.execution.appliedActions')}>
        <For each={props.actions}>
          {(item) => {
            const isLinkOnly = () => item.kind === 'settings_link';
            const navTarget = () => (!item.undone || isLinkOnly() ? resolveActionNavigation(item) : undefined);
            const readyToContinue = () => isWatchReady(item);
            return (
              <div
                class={[
                  'applied-action-line',
                  { 'is-undone': item.undone, 'is-link': isLinkOnly(), 'is-ready': readyToContinue() },
                ]}
              >
                <span class="applied-action-icon">
                  <Icon name={isLinkOnly() ? 'settings' : item.undone ? 'refresh' : 'check'} />
                </span>
                <span class="applied-action-summary" title={item.summary}>
                  {item.summary}
                </span>
                <div class="applied-action-controls">
                  <Show
                    when={readyToContinue()}
                    fallback={
                      <Show when={navTarget()}>
                        {(target) => (
                          <button
                            type="button"
                            class={isLinkOnly() ? 'applied-action-link-btn is-primary' : 'applied-action-link-btn'}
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
                  <Show when={!isLinkOnly()}>
                    <Show
                      when={!item.undone}
                      fallback={<span class="applied-action-badge">{t('desktop.execution.undone')}</span>}
                    >
                      <Show when={!props.disabled}>
                        <button
                          type="button"
                          class="applied-action-undo-btn"
                          disabled={undoAction.pending()}
                          onClick={() => handleUndo(item)}
                        >
                          {t('desktop.flows.undo')}
                        </button>
                      </Show>
                    </Show>
                  </Show>
                </div>
              </div>
            );
          }}
        </For>
        <ErrorNotice error={undoAction.error()} />
      </div>
    </Show>
  );
}
