import type {
  BotEventWaitPublic,
  ProactiveConfigPublic,
  WorkspaceWatcherKind,
  WorkspaceWatcherPublic,
} from '@tidehand/remote-protocol';
import type { JSX } from '@solidjs/web';
import { createSignal, createUniqueId, For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { formatScheduleHuman } from '../../../shared/schedule-human';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, Status, SwitchControl, timestamp } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { Occurrence, Schedule, ScheduleListResult } from './live-types';
import { isRunNowOutcomeUnknownError } from './schedule-run-now';
import { ScheduleEditor } from './ScheduleEditor';
import { ScheduleDeliveryReceipts } from './ScheduleDeliveryReceipts';
import { ScheduleReadinessBanner } from './ScheduleReadinessBanner';
import {
  WebhookCreateModal,
  WebhookCredentialsModal,
  webhookPresetLabel,
  type CreatedWebhookResult,
  type InboundWebhookView,
} from './WebhookCreateModal';
import { WebhookDeliveryHistoryModal } from './WebhookDeliveryHistoryModal';

/**
 * Unified calm Automation section for BOT and Flow inspectors.
 * Combines Schedules and non-empty Webhooks under one heading, hides empty Webhook
 * placeholders, and reveals secondary row actions (trial run, edit, delete) on hover/focus.
 */
export function EntityAutomationSection(props: {
  owner: ObjectRef;
  defaultSessionId?: string;
  archived: boolean;
  footerRow?: JSX.Element;
  onOpenProactive?: () => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const addMenuId = createUniqueId();
  let addMenuRef: HTMLDivElement | undefined;

  const isBot = () => props.owner.kind === 'bot';
  const canQueryProactive = () => {
    if (!isBot()) return false;
    if (!remote.isRemote()) return true;
    if (!remote.canManage()) return false;
    const host = remote.activeHost() as { capabilities?: readonly string[] } | undefined;
    return !Array.isArray(host?.capabilities) || host.capabilities.includes('proactive-v1');
  };
  const schedules = createHostQuery<ScheduleListResult>('schedules.list', () => ({}), true);
  const webhooks = createHostQuery<InboundWebhookView[]>(
    'webhooks.list',
    () => (remote.isRemote() ? undefined : {}),
    true,
  );
  const proactiveConfig = createHostQuery<ProactiveConfigPublic>(
    'proactive.getConfig',
    () => (canQueryProactive() ? { botId: props.owner.id } : undefined),
    true,
  );
  const watchers = createHostQuery<WorkspaceWatcherPublic[]>(
    'watchers.list',
    () => (canQueryProactive() ? { botId: props.owner.id } : undefined),
    true,
  );
  const waits = createHostQuery<BotEventWaitPublic[]>(
    'waits.list',
    () => (canQueryProactive() ? { botId: props.owner.id, includeClosed: false } : undefined),
    true,
  );
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}));
  const flows = createHostQuery<Flow[]>('flows.list', () => ({}));
  const action = createHostAction();

  const [creatingSchedule, setCreatingSchedule] = createSignal(false);
  const [editingSchedule, setEditingSchedule] = createSignal<Schedule>();
  const [expandedScheduleId, setExpandedScheduleId] = createSignal<string>();
  const [showArchivedSchedules, setShowArchivedSchedules] = createSignal(false);

  const [creatingWebhook, setCreatingWebhook] = createSignal(false);
  const [confirmDeleteWebhook, setConfirmDeleteWebhook] = createSignal<InboundWebhookView>();
  const [confirmRotateWebhook, setConfirmRotateWebhook] = createSignal<InboundWebhookView>();
  const [historyWebhook, setHistoryWebhook] = createSignal<InboundWebhookView>();
  const [revealedWebhook, setRevealedWebhook] = createSignal<{
    title: string;
    webhook: InboundWebhookView;
    signingSecret?: string;
  }>();
  const [copiedWebhookId, setCopiedWebhookId] = createSignal<string>();
  const [testedWebhookId, setTestedWebhookId] = createSignal<string>();

  const [creatingWatcher, setCreatingWatcher] = createSignal(false);
  const [watcherName, setWatcherName] = createSignal('');
  const [watcherKind, setWatcherKind] = createSignal<WorkspaceWatcherKind>('file_changed');
  const [watcherPath, setWatcherPath] = createSignal('.');
  const [watcherGlob, setWatcherGlob] = createSignal('');
  const [watcherInstruction, setWatcherInstruction] = createSignal('');

  const relatedSchedules = () => {
    const rules = schedules.data()?.rules;
    if (!Array.isArray(rules)) return [];
    return rules.filter((rule) => {
      const { kind, id } = props.owner;
      return (rule.owner.kind === kind && rule.owner.id === id) || (rule.mode === kind && rule.targetId === id);
    });
  };
  const activeRelatedSchedules = () => relatedSchedules().filter((rule) => rule.archived !== true);
  const archivedRelatedSchedules = () => relatedSchedules().filter((rule) => rule.archived === true);

  const relatedWebhooks = () => {
    if (remote.isRemote()) return [];
    return (webhooks.data() ?? []).filter(
      (wh) => wh.target.kind === props.owner.kind && wh.target.id === props.owner.id,
    );
  };

  const occurrences = createHostQuery<Occurrence[]>(
    'schedules.occurrences',
    () => (expandedScheduleId() ? { scheduleId: expandedScheduleId(), limit: 5 } : undefined),
    true,
  );

  function toggleSchedule(rule: Schedule, checked: boolean) {
    void action.execute(
      () =>
        invoke('schedules.setEnabled', {
          id: rule.id,
          expectedVersion: rule.version,
          enabled: checked,
        }),
      refreshHostViews,
    );
  }

  function runScheduleNow(rule: Schedule) {
    void action.execute(async () => {
      try {
        return await invoke('schedules.runNow', {
          id: rule.id,
          expectedVersion: rule.version,
          requestId: requestId(),
        });
      } catch (err) {
        if (isRunNowOutcomeUnknownError(err)) {
          refreshHostViews();
          toast.info(t('desktop.operations.scheduleRunNowOutcomeUnknown'), {
            id: `schedule-run-now-unknown-${rule.id}`,
          });
          return undefined;
        }
        throw err;
      }
    }, refreshHostViews);
  }

  function handleWebhookCreated(res: CreatedWebhookResult) {
    setCreatingWebhook(false);
    setRevealedWebhook({
      title: t('desktop.operations.webhookCreated'),
      webhook: res.webhook,
      signingSecret: res.signingSecret,
    });
    refreshHostViews();
  }

  function toggleWebhook(item: InboundWebhookView, enabled: boolean) {
    void action.execute(() => invoke('webhooks.setEnabled', { id: item.id, enabled }), refreshHostViews);
  }

  function removeWebhook(item: InboundWebhookView) {
    void action.execute(
      () => invoke('webhooks.delete', { id: item.id }),
      () => {
        setConfirmDeleteWebhook(undefined);
        refreshHostViews();
      },
    );
  }

  function rotateWebhookUrl(item: InboundWebhookView) {
    void action.execute(
      () => invoke<{ webhook: InboundWebhookView }>('webhooks.rotateUrl', { id: item.id }),
      (res) => {
        setConfirmRotateWebhook(undefined);
        setRevealedWebhook({
          title: t('desktop.operations.webhookRotateUrl'),
          webhook: res.webhook,
        });
        refreshHostViews();
      },
    );
  }

  function testWebhookDelivery(item: InboundWebhookView) {
    void action.execute(
      () => invoke('webhooks.testDelivery', { id: item.id }),
      () => {
        setTestedWebhookId(item.id);
        setTimeout(() => {
          if (testedWebhookId() === item.id) setTestedWebhookId(undefined);
        }, 1800);
        refreshHostViews();
      },
    );
  }

  async function copyWebhookUrl(item: InboundWebhookView) {
    const targetUrl = item.publicUrl ?? item.localUrl ?? `/webhooks/${item.id}`;
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopiedWebhookId(item.id);
      setTimeout(() => {
        if (copiedWebhookId() === item.id) setCopiedWebhookId(undefined);
      }, 1500);
    } catch {
      // Clipboard may be unavailable.
    }
  }

  function closeWatcherCreateModal() {
    setCreatingWatcher(false);
    setWatcherName('');
    setWatcherKind('file_changed');
    setWatcherPath('.');
    setWatcherGlob('');
    setWatcherInstruction('');
  }

  function createWatcher(event: Event) {
    event.preventDefault();
    if (!isBot() || !watcherName().trim() || !watcherInstruction().trim() || action.pending()) return;
    void action.execute(
      () =>
        invoke('watchers.save', {
          botId: props.owner.id,
          name: watcherName().trim(),
          kind: watcherKind(),
          relativePath: watcherPath().trim() || '.',
          ...(watcherGlob().trim() ? { glob: watcherGlob().trim() } : {}),
          instruction: watcherInstruction().trim(),
          sessionId: props.defaultSessionId,
          enabled: true,
          silentByDefault: true,
        }),
      () => {
        closeWatcherCreateModal();
        watchers.refresh();
        refreshHostViews();
      },
    );
  }

  function toggleWatcher(item: WorkspaceWatcherPublic, enabled: boolean) {
    void action.execute(
      () => invoke('watchers.setEnabled', { id: item.id, expectedVersion: item.version, enabled }),
      () => {
        watchers.refresh();
        refreshHostViews();
      },
    );
  }

  function removeWatcher(item: WorkspaceWatcherPublic) {
    void action.execute(
      () => invoke('watchers.delete', { id: item.id }),
      () => {
        watchers.refresh();
        refreshHostViews();
      },
    );
  }

  function cancelWait(item: BotEventWaitPublic) {
    void action.execute(
      () => invoke('waits.close', { waitId: item.id, expectedVersion: item.version }),
      () => {
        waits.refresh();
        refreshHostViews();
      },
    );
  }

  const relatedWatchers = () => (isBot() ? (watchers.data() ?? []) : []);
  const relatedWaits = () => (isBot() ? (waits.data() ?? []) : []);
  const proactiveSummary = () => {
    const cfg = proactiveConfig.data();
    if (!cfg?.enabled) {
      return { label: t('desktop.operations.proactiveOff'), tone: 'muted' as const };
    }
    const state = cfg.readinessState;
    if (state === 'bootstrapping' || cfg.bootstrapStatus === 'running') {
      return { label: t('desktop.operations.proactiveSuggesting'), tone: 'muted' as const };
    }
    if (state === 'waiting_for_focus') {
      return { label: t('desktop.operations.proactiveWaitingForFocus'), tone: 'warning' as const };
    }
    if (state === 'paused_budget') {
      return { label: t('desktop.operations.proactivePausedBudget'), tone: 'muted' as const };
    }
    if (state === 'paused_cap') {
      return { label: t('desktop.operations.proactivePausedCap'), tone: 'muted' as const };
    }
    if (state === 'quiet_hours') {
      return { label: t('desktop.operations.proactiveQuietHoursState'), tone: 'muted' as const };
    }
    const rhythm =
      cfg.rhythm ??
      (cfg.cadence === '1h' || cfg.cadence === '2h'
        ? 'frequent'
        : cfg.cadence === 'twice_daily'
          ? 'light'
          : 'balanced');
    const rhythmMap: Record<string, string> = {
      light: t('desktop.operations.proactiveRhythmLight'),
      balanced: t('desktop.operations.proactiveRhythmBalanced'),
      frequent: t('desktop.operations.proactiveRhythmFrequent'),
    };
    const activeCount =
      (cfg.activeFocusCount ?? cfg.checklistItems.filter((i) => i.enabled).length) +
      (cfg.openLoopCount ?? (cfg.openLoops ?? []).filter((l) => l.status === 'open').length);
    if (activeCount === 0) {
      return { label: t('desktop.operations.proactiveWaitingForFocus'), tone: 'warning' as const };
    }
    return {
      label: `${rhythmMap[rhythm] ?? rhythm} · ${t('desktop.operations.proactiveFocusCount', { count: activeCount })}`,
      tone: 'active' as const,
    };
  };

  const hasAny = () =>
    relatedSchedules().length > 0 ||
    relatedWebhooks().length > 0 ||
    relatedWatchers().length > 0 ||
    relatedWaits().length > 0 ||
    Boolean(isBot() && props.onOpenProactive);
  const loaded = () => Boolean(schedules.data()) && (remote.isRemote() || Boolean(webhooks.data()));

  return (
    <>
      <section class="detail-section inspector-calm-section">
        <div class="detail-section-head">
          <h3>{t('desktop.operations.automation')}</h3>
          <Show when={!props.archived}>
            <Show
              when={!remote.isRemote()}
              fallback={
                <button
                  type="button"
                  class="icon-button"
                  aria-label={t('desktop.base.newSchedule')}
                  title={t('desktop.base.newSchedule')}
                  onClick={() => setCreatingSchedule(true)}
                >
                  <Icon name="plus" />
                </button>
              }
            >
              <div class="inspector-more-wrap">
                <button
                  type="button"
                  class="icon-button"
                  popovertarget={addMenuId}
                  aria-label={t('desktop.operations.addAutomation')}
                  title={t('desktop.operations.addAutomation')}
                >
                  <Icon name="plus" />
                </button>
                <div ref={addMenuRef} id={addMenuId} popover="auto" class="action-popover inspector-more-menu">
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      addMenuRef?.hidePopover?.();
                      setCreatingSchedule(true);
                    }}
                  >
                    <Icon name="calendar" size="sm" />
                    <span>{t('desktop.base.newSchedule')}</span>
                  </button>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      addMenuRef?.hidePopover?.();
                      setCreatingWebhook(true);
                    }}
                  >
                    <Icon name="link" size="sm" />
                    <span>{t('desktop.operations.newWebhook')}</span>
                  </button>
                  <Show when={isBot()}>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        addMenuRef?.hidePopover?.();
                        setCreatingWatcher(true);
                      }}
                    >
                      <Icon name="folder" size="sm" />
                      <span>{t('desktop.operations.newWatcher')}</span>
                    </button>
                  </Show>
                  <Show when={isBot() && props.onOpenProactive && canQueryProactive()}>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        addMenuRef?.hidePopover?.();
                        props.onOpenProactive?.();
                      }}
                    >
                      <Icon name="sparkles" size="sm" />
                      <span>{t('desktop.operations.proactiveCheckin')}</span>
                    </button>
                  </Show>
                </div>
              </div>
            </Show>
          </Show>
        </div>

        <Loading active={schedules.loading() || (!remote.isRemote() && webhooks.loading())} />
        <ErrorNotice error={schedules.error() ?? webhooks.error() ?? action.error()} onRetry={schedules.refresh} />
        <ScheduleReadinessBanner
          target={props.owner}
          active={!props.archived && relatedSchedules().some((rule) => rule.enabled)}
        />

        <div class="inspector-calm-list">
          <Show when={isBot() && props.onOpenProactive && canQueryProactive()}>
            <button type="button" class="inspector-summary-link-row" onClick={() => props.onOpenProactive?.()}>
              <span class="inspector-group-label">
                <Icon name="sparkles" />
                <span>{t('desktop.operations.proactiveCheckin')}</span>
              </span>
              <span class="inspector-summary-trailing">
                <span
                  class={
                    proactiveSummary().tone === 'active'
                      ? 'proactive-summary-active'
                      : proactiveSummary().tone === 'warning'
                        ? 'proactive-summary-warning'
                        : 'muted'
                  }
                >
                  {proactiveSummary().label}
                </span>
                <Icon name="next" />
              </span>
            </button>
          </Show>
          <Show
            when={hasAny()}
            fallback={
              <Show when={loaded()}>
                <p class="inspector-group-empty">{t('desktop.operations.noAutomationsYet')}</p>
              </Show>
            }
          >
            <For each={activeRelatedSchedules()}>
              {(rule) => {
                const isOpen = () => expandedScheduleId() === rule.id;
                const issueLabelKey = () =>
                  rule.terminalIssue?.kind === 'failed'
                    ? ('desktop.operations.scheduleIssueFailed' as const)
                    : rule.terminalIssue?.kind === 'missed'
                      ? ('desktop.operations.scheduleIssueMissed' as const)
                      : rule.terminalIssue?.kind === 'blocked'
                        ? ('desktop.operations.scheduleIssueBlocked' as const)
                        : undefined;
                return (
                  <div class="entity-schedule-card">
                    <div class="inspector-group-row inspector-hover-row">
                      <button
                        type="button"
                        class="entity-schedule-main"
                        onClick={() => setExpandedScheduleId(isOpen() ? undefined : rule.id)}
                      >
                        <Icon name="calendar" />
                        <span class="entry-copy">
                          <strong class="live-wrap">{rule.name}</strong>
                          <span class="muted">
                            {formatScheduleHuman(rule, language())}
                            <Show when={issueLabelKey()}>{(key) => ` · ${t(key())}`}</Show>
                          </span>
                          <Show when={rule.enabled && rule.nextAt}>
                            <span class="muted entity-schedule-next">
                              {t('desktop.operations.next2')} {timestamp(rule.nextAt, language(), rule.timeZone)}
                            </span>
                          </Show>
                        </span>
                      </button>
                      <div class="inspector-inline-actions">
                        <Show when={!props.archived}>
                          <div class="inspector-hover-actions">
                            <button
                              type="button"
                              class="mini-icon-btn"
                              title={t(
                                rule.terminalIssue
                                  ? 'desktop.operations.scheduleRerunNow'
                                  : 'desktop.operations.runTrialNow',
                              )}
                              disabled={action.pending()}
                              onClick={() => runScheduleNow(rule)}
                            >
                              <Icon name="play" />
                            </button>
                            <button
                              type="button"
                              class="mini-icon-btn"
                              title={t(
                                rule.terminalIssue ? 'desktop.operations.scheduleReschedule' : 'desktop.base.edit',
                              )}
                              onClick={() => setEditingSchedule(rule)}
                            >
                              <Icon name="edit" />
                            </button>
                          </div>
                        </Show>
                        <Show when={!rule.terminalIssue}>
                          <SwitchControl
                            size="sm"
                            label={rule.name}
                            checked={rule.enabled}
                            disabled={props.archived || action.pending()}
                            onChange={(checked) => toggleSchedule(rule, checked)}
                          />
                        </Show>
                      </div>
                    </div>
                    <Show when={isOpen()}>
                      <div class="entity-schedule-history">
                        <div class="entity-schedule-history-head">
                          <span class="muted">{t('desktop.operations.recentTriggers')}</span>
                          <a class="text-link" href={href(`schedules/${rule.id}`)}>
                            {t('desktop.operations.fullLog')}
                          </a>
                        </div>
                        <Loading active={occurrences.loading()} />
                        <Show
                          when={(occurrences.data()?.length ?? 0) > 0}
                          fallback={
                            <Show when={!occurrences.loading()}>
                              <span class="muted">{t('desktop.operations.noTriggersYet')}</span>
                            </Show>
                          }
                        >
                          <ul class="entity-occ-list">
                            <For each={occurrences.data()}>
                              {(occ) => (
                                <li class="entity-occ-row">
                                  <Status value={occ.runStatus ?? occ.status} />
                                  <span class="muted">
                                    {occ.nominalLocal.replace('T', ' ')}
                                    {occ.trigger === 'schedule_trial' ? ` · ${t('common.trigger.scheduleTrial')}` : ''}
                                  </span>
                                  <ScheduleDeliveryReceipts deliveries={occ.channelDeliveries} />
                                  <Show when={occ.runId}>
                                    <a class="text-link" href={href(`runs/${occ.runId}`)}>
                                      {t('desktop.operations.run')}
                                    </a>
                                  </Show>
                                  <Show when={!occ.runId && occ.reason}>
                                    <span class="muted">{occ.reason}</span>
                                  </Show>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>

            <Show when={archivedRelatedSchedules().length > 0}>
              <div class="entity-archived-schedules">
                <button
                  type="button"
                  class="inspector-summary-link-row"
                  aria-expanded={showArchivedSchedules() ? 'true' : 'false'}
                  onClick={() => setShowArchivedSchedules((open) => !open)}
                >
                  <span class="inspector-group-label muted">
                    <Icon name="archive" size="sm" />
                    <span>
                      {t('desktop.operations.scheduleArchivedCollapsed', {
                        count: archivedRelatedSchedules().length,
                      })}
                    </span>
                  </span>
                  <Icon name={showArchivedSchedules() ? 'down' : 'next'} size="xs" />
                </button>
                <Show when={showArchivedSchedules()}>
                  <For each={archivedRelatedSchedules()}>
                    {(rule) => (
                      <div class="inspector-group-row inspector-hover-row">
                        <a class="inspector-group-label" href={href(`schedules/${rule.id}`)}>
                          <Icon name="calendar" />
                          <span class="entry-copy">
                            <strong class="live-wrap muted">{rule.name}</strong>
                            <span class="muted">
                              {formatScheduleHuman(rule, language())}
                              {rule.archivedAt ? ` · ${timestamp(rule.archivedAt, language(), rule.timeZone)}` : ''}
                            </span>
                          </span>
                        </a>
                        <div class="inspector-inline-actions">
                          <Show when={!props.archived}>
                            <div class="inspector-hover-actions">
                              <button
                                type="button"
                                class="mini-icon-btn"
                                title={t('desktop.operations.scheduleReschedule')}
                                aria-label={t('desktop.operations.scheduleReschedule')}
                                onClick={() => setEditingSchedule(rule)}
                              >
                                <Icon name="edit" size="sm" />
                              </button>
                            </div>
                          </Show>
                        </div>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </Show>

            <For each={relatedWebhooks()}>
              {(item) => {
                const modeLabel = () =>
                  item.accessMode === 'public_relay'
                    ? item.publicUrl
                      ? t('desktop.operations.webhookBadgePublic')
                      : t('desktop.operations.webhookRelayOffline')
                    : t('desktop.operations.webhookBadgeLocal');
                return (
                  <div class="inspector-group-row inspector-hover-row">
                    <span class="inspector-group-label">
                      <Icon name="link" />
                      <span class="entry-copy">
                        <strong class="live-wrap">{item.name}</strong>
                        <span class="muted">
                          {modeLabel()} · {webhookPresetLabel(item.providerPreset, t)} ·{' '}
                          {t('desktop.operations.triggers', { triggerCount: item.triggerCount })}
                        </span>
                      </span>
                    </span>
                    <div class="inspector-inline-actions">
                      <Show when={!props.archived}>
                        <div class="inspector-hover-actions">
                          <button
                            type="button"
                            class="mini-icon-btn"
                            title={
                              copiedWebhookId() === item.id
                                ? t('common.action.copied')
                                : t('desktop.operations.webhookCopyUrl')
                            }
                            onClick={() => void copyWebhookUrl(item)}
                          >
                            <Icon name={copiedWebhookId() === item.id ? 'check' : 'copy'} />
                          </button>
                          <button
                            type="button"
                            class="mini-icon-btn"
                            title={t('desktop.operations.webhookDeliveryHistory')}
                            onClick={() => setHistoryWebhook(item)}
                          >
                            <Icon name="history" />
                          </button>
                          <button
                            type="button"
                            class="mini-icon-btn"
                            title={
                              testedWebhookId() === item.id
                                ? t('desktop.operations.webhookTestSent')
                                : t('desktop.operations.webhookTestDelivery')
                            }
                            disabled={!item.enabled || action.pending()}
                            onClick={() => testWebhookDelivery(item)}
                          >
                            <Icon name={testedWebhookId() === item.id ? 'check' : 'play'} />
                          </button>
                          <Show when={item.accessMode === 'public_relay'}>
                            <button
                              type="button"
                              class="mini-icon-btn"
                              title={t('desktop.operations.webhookRotateUrl')}
                              disabled={action.pending()}
                              onClick={() => setConfirmRotateWebhook(item)}
                            >
                              <Icon name="refresh" />
                            </button>
                          </Show>
                          <button
                            type="button"
                            class="mini-icon-btn danger"
                            title={t('common.action.delete')}
                            disabled={action.pending()}
                            onClick={() => setConfirmDeleteWebhook(item)}
                          >
                            <Icon name="trash" />
                          </button>
                        </div>
                      </Show>
                      <SwitchControl
                        size="sm"
                        label={item.name}
                        checked={item.enabled}
                        disabled={props.archived || action.pending()}
                        onChange={(checked) => toggleWebhook(item, checked)}
                      />
                    </div>
                  </div>
                );
              }}
            </For>

            <For each={relatedWatchers()}>
              {(item) => (
                <div class="inspector-group-row inspector-hover-row">
                  <span class="inspector-group-label">
                    <Icon name="folder" />
                    <span class="entry-copy">
                      <strong class="live-wrap">{item.name}</strong>
                      <span class="muted">
                        {item.relativePath}
                        {item.glob ? ` · ${item.glob}` : ''}
                      </span>
                    </span>
                  </span>
                  <div class="inspector-inline-actions">
                    <Show when={!props.archived}>
                      <div class="inspector-hover-actions">
                        <button
                          type="button"
                          class="mini-icon-btn danger"
                          title={t('common.action.delete')}
                          disabled={action.pending()}
                          onClick={() => removeWatcher(item)}
                        >
                          <Icon name="trash" />
                        </button>
                      </div>
                    </Show>
                    <SwitchControl
                      size="sm"
                      label={item.name}
                      checked={item.enabled}
                      disabled={props.archived || action.pending()}
                      onChange={(checked) => toggleWatcher(item, checked)}
                    />
                  </div>
                </div>
              )}
            </For>

            <For each={relatedWaits()}>
              {(item) => (
                <div class="inspector-group-row inspector-hover-row">
                  <span class="inspector-group-label">
                    <Icon name="clock" />
                    <span class="entry-copy">
                      <strong class="live-wrap">{item.label}</strong>
                      <span class="muted">{t('desktop.operations.waits')}</span>
                    </span>
                  </span>
                  <Show when={!props.archived}>
                    <div class="inspector-inline-actions">
                      <button
                        type="button"
                        class="mini-icon-btn"
                        title={t('desktop.operations.closeWait')}
                        disabled={action.pending()}
                        onClick={() => cancelWait(item)}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </Show>
          {props.footerRow}
        </div>
      </section>

      <Show when={creatingSchedule()}>
        <Modal title={t('desktop.base.newSchedule')} class="modal-wide" onClose={() => setCreatingSchedule(false)}>
          <ScheduleEditor
            bots={bots.data() ?? []}
            flows={flows.data() ?? []}
            owner={props.owner}
            defaultSessionId={props.defaultSessionId}
            lockOwner
            onSave={() => {
              setCreatingSchedule(false);
              refreshHostViews();
            }}
          />
        </Modal>
      </Show>

      <Show when={editingSchedule()} keyed>
        {(rule) => (
          <Modal
            title={t(
              rule.archived || rule.terminalIssue ? 'desktop.operations.scheduleReschedule' : 'desktop.base.edit',
            )}
            class="modal-wide"
            onClose={() => setEditingSchedule(undefined)}
          >
            <ScheduleEditor
              bots={bots.data() ?? []}
              flows={flows.data() ?? []}
              existing={rule}
              lockOwner
              onSave={() => {
                setEditingSchedule(undefined);
                refreshHostViews();
              }}
              onDelete={() => {
                setEditingSchedule(undefined);
                refreshHostViews();
              }}
            />
          </Modal>
        )}
      </Show>

      <Show when={creatingWatcher()}>
        <Modal title={t('desktop.operations.newWatcher')} onClose={closeWatcherCreateModal}>
          <form class="live-form" aria-busy={action.pending() ? 'true' : 'false'} onSubmit={createWatcher}>
            <Field
              label={t('desktop.base.name')}
              value={watcherName()}
              onInput={setWatcherName}
              required
              placeholder="Inbox PDF watcher"
            />
            <div class="field">
              <span>{t('desktop.operations.watcherKind')}</span>
              <SelectMenu
                variant="field"
                value={watcherKind()}
                ariaLabel={t('desktop.operations.watcherKind')}
                options={[
                  { value: 'file_changed', label: t('desktop.operations.watcherKindChanged') },
                  { value: 'file_added', label: t('desktop.operations.watcherKindAdded') },
                  { value: 'git_change', label: t('desktop.operations.watcherKindGit') },
                ]}
                onChange={(value) => setWatcherKind(value as WorkspaceWatcherKind)}
              />
            </div>
            <Field
              label={t('desktop.operations.watcherPath')}
              value={watcherPath()}
              onInput={setWatcherPath}
              placeholder="."
            />
            <Show when={watcherKind() !== 'git_change'}>
              <Field
                label={t('desktop.operations.watcherGlob')}
                value={watcherGlob()}
                onInput={setWatcherGlob}
                placeholder="**/*.md"
              />
            </Show>
            <label class="field">
              <span>{t('desktop.operations.watcherInstruction')}</span>
              <textarea
                rows={3}
                value={watcherInstruction()}
                required
                onInput={(e) => setWatcherInstruction(e.currentTarget.value)}
              />
            </label>
            <footer>
              <ErrorNotice error={action.error()} />
              <Action onClick={closeWatcherCreateModal}>{t('desktop.base.cancel')}</Action>
              <button
                type="submit"
                class="action primary"
                disabled={!watcherName().trim() || !watcherInstruction().trim() || action.pending()}
              >
                {action.pending() ? t('errors.ui.working') : t('desktop.base.save')}
              </button>
            </footer>
          </form>
        </Modal>
      </Show>

      <Show when={creatingWebhook()}>
        <WebhookCreateModal
          owner={props.owner}
          defaultSessionId={props.defaultSessionId}
          onCreated={handleWebhookCreated}
          onClose={() => setCreatingWebhook(false)}
        />
      </Show>

      <Show when={confirmRotateWebhook()} keyed>
        {(item) => (
          <Modal title={t('desktop.operations.webhookRotateUrl')} onClose={() => setConfirmRotateWebhook(undefined)}>
            <div class="live-form">
              <p class="muted">{t('desktop.operations.webhookRotateUrlConfirm', { name: item.name })}</p>
              <footer>
                <ErrorNotice error={action.error()} />
                <Action onClick={() => setConfirmRotateWebhook(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={action.pending()} onClick={() => rotateWebhookUrl(item)}>
                  {t('desktop.operations.webhookRotateUrl')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={confirmDeleteWebhook()} keyed>
        {(item) => (
          <Modal title={t('desktop.operations.deleteWebhook')} onClose={() => setConfirmDeleteWebhook(undefined)}>
            <div class="live-form">
              <p class="muted">{t('desktop.operations.deleteItsSigningSecretWill', { name: item.name })}</p>
              <footer>
                <ErrorNotice error={action.error()} />
                <Action onClick={() => setConfirmDeleteWebhook(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={action.pending()} onClick={() => removeWebhook(item)}>
                  {t('desktop.operations.delete')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={revealedWebhook()} keyed>
        {(item) => (
          <WebhookCredentialsModal
            title={item.title}
            webhook={item.webhook}
            signingSecret={item.signingSecret}
            onClose={() => setRevealedWebhook(undefined)}
          />
        )}
      </Show>

      <Show when={historyWebhook()} keyed>
        {(item) => <WebhookDeliveryHistoryModal webhook={item} onClose={() => setHistoryWebhook(undefined)} />}
      </Show>
    </>
  );
}
