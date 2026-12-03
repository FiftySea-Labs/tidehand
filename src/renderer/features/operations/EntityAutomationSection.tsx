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
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { Occurrence, Schedule, ScheduleListResult } from './live-types';
import { ScheduleEditor } from './ScheduleEditor';

interface WebhookItem {
  id: string;
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretHint: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  createdAt: number;
  updatedAt: number;
}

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
  const webhooks = createHostQuery<WebhookItem[]>('webhooks.list', () => (remote.isRemote() ? undefined : {}), true);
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

  const [creatingWebhook, setCreatingWebhook] = createSignal(false);
  const [webhookName, setWebhookName] = createSignal('');
  const [confirmDeleteWebhook, setConfirmDeleteWebhook] = createSignal<WebhookItem>();
  const [createdSecret, setCreatedSecret] = createSignal<{ id: string; name: string; secret: string }>();
  const [copied, setCopied] = createSignal(false);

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
    void action.execute(
      () =>
        invoke('schedules.runNow', {
          id: rule.id,
          expectedVersion: rule.version,
          requestId: requestId(),
        }),
      refreshHostViews,
    );
  }

  function closeWebhookCreateModal() {
    setCreatingWebhook(false);
    setWebhookName('');
  }

  function createWebhook(event: Event) {
    event.preventDefault();
    const trimmed = webhookName().trim();
    if (!trimmed || action.pending()) return;
    void action.execute(
      () =>
        invoke<{ webhook: WebhookItem; signingSecret: string }>('webhooks.create', {
          name: trimmed,
          target: props.owner,
          enabled: true,
        }),
      (res) => {
        setWebhookName('');
        setCreatingWebhook(false);
        setCreatedSecret({ id: res.webhook.id, name: res.webhook.name, secret: res.signingSecret });
        refreshHostViews();
      },
    );
  }

  function toggleWebhook(item: WebhookItem, enabled: boolean) {
    void action.execute(() => invoke('webhooks.setEnabled', { id: item.id, enabled }), refreshHostViews);
  }

  function removeWebhook(item: WebhookItem) {
    void action.execute(
      () => invoke('webhooks.delete', { id: item.id }),
      () => {
        setConfirmDeleteWebhook(undefined);
        refreshHostViews();
      },
    );
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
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
  const proactiveSummaryLabel = () => {
    const cfg = proactiveConfig.data();
    if (!cfg || !cfg.enabled) return t('desktop.operations.proactiveOff');
    const cadenceMap: Record<string, string> = {
      '1h': t('desktop.operations.proactiveCadence1h'),
      '2h': t('desktop.operations.proactiveCadence2h'),
      '4h': t('desktop.operations.proactiveCadence4h'),
      twice_daily: t('desktop.operations.proactiveCadenceTwiceDaily'),
    };
    const activeItems = cfg.checklistItems.filter((i) => i.enabled).length;
    return `${cadenceMap[cfg.cadence] ?? cfg.cadence}${activeItems > 0 ? ` · ${activeItems}` : ''}`;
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
                    <Icon name="calendar" />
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
                    <Icon name="link" />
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
                      <Icon name="folder" />
                      <span>{t('desktop.operations.newWatcher')}</span>
                    </button>
                  </Show>
                  <Show when={isBot() && props.onOpenProactive}>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        addMenuRef?.hidePopover?.();
                        props.onOpenProactive?.();
                      }}
                    >
                      <Icon name="sparkles" />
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

        <div class="inspector-calm-list">
          <Show when={isBot() && props.onOpenProactive}>
            <button type="button" class="inspector-summary-link-row" onClick={() => props.onOpenProactive?.()}>
              <span class="inspector-group-label">
                <Icon name="sparkles" />
                <span>{t('desktop.operations.proactiveCheckin')}</span>
              </span>
              <span class="inspector-summary-trailing">
                <span class={proactiveConfig.data()?.enabled ? 'proactive-summary-active' : 'muted'}>
                  {proactiveSummaryLabel()}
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
            <For each={relatedSchedules()}>
              {(rule) => {
                const isOpen = () => expandedScheduleId() === rule.id;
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
                          <span class="muted">{formatScheduleHuman(rule, language())}</span>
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
                              title={t('desktop.operations.runTrialNow')}
                              disabled={action.pending()}
                              onClick={() => runScheduleNow(rule)}
                            >
                              <Icon name="play" />
                            </button>
                            <button
                              type="button"
                              class="mini-icon-btn"
                              title={t('desktop.base.edit')}
                              onClick={() => setEditingSchedule(rule)}
                            >
                              <Icon name="edit" />
                            </button>
                          </div>
                        </Show>
                        <SwitchControl
                          label={rule.name}
                          checked={rule.enabled}
                          disabled={props.archived || action.pending()}
                          onChange={(checked) => toggleSchedule(rule, checked)}
                        />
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
                                  <Status value={occ.status} />
                                  <span class="muted">{occ.nominalLocal.replace('T', ' ')}</span>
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

            <For each={relatedWebhooks()}>
              {(item) => (
                <div class="inspector-group-row inspector-hover-row">
                  <span class="inspector-group-label">
                    <Icon name="link" />
                    <span class="entry-copy">
                      <strong class="live-wrap">{item.name}</strong>
                      <span class="muted">
                        {item.secretHint} · {t('desktop.operations.triggers', { triggerCount: item.triggerCount })}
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
                          onClick={() => setConfirmDeleteWebhook(item)}
                        >
                          <Icon name="trash" />
                        </button>
                      </div>
                    </Show>
                    <SwitchControl
                      label={item.name}
                      checked={item.enabled}
                      disabled={props.archived || action.pending()}
                      onChange={(checked) => toggleWebhook(item, checked)}
                    />
                  </div>
                </div>
              )}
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
          <Modal title={t('desktop.base.edit')} class="modal-wide" onClose={() => setEditingSchedule(undefined)}>
            <ScheduleEditor
              bots={bots.data() ?? []}
              flows={flows.data() ?? []}
              existing={rule}
              lockOwner
              onSave={() => {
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
        <Modal title={t('desktop.operations.newWebhook')} onClose={closeWebhookCreateModal}>
          <form class="live-form" aria-busy={action.pending() ? 'true' : 'false'} onSubmit={createWebhook}>
            <Field
              label={t('desktop.base.name')}
              value={webhookName()}
              onInput={setWebhookName}
              required
              placeholder="GitHub Push"
            />
            <footer>
              <ErrorNotice error={action.error()} />
              <Action onClick={closeWebhookCreateModal}>{t('desktop.base.cancel')}</Action>
              <button type="submit" class="action primary" disabled={!webhookName().trim() || action.pending()}>
                {action.pending() ? t('errors.ui.working') : t('desktop.base.save')}
              </button>
            </footer>
          </form>
        </Modal>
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

      <Show when={createdSecret()}>
        {(secret) => (
          <Modal title={t('desktop.operations.webhookCreated')} onClose={() => setCreatedSecret(undefined)}>
            <div class="live-form">
              <p class="muted">{t('desktop.operations.copyThisSigningSecretNow')}</p>
              <div class="webhook-endpoint-row">
                <span class="muted">{t('desktop.operations.endpointPath')}</span>
                <code class="webhook-endpoint-code">/webhooks/{secret().id}</code>
              </div>
              <pre class="live-code webhook-secret-code">
                <code>{secret().secret}</code>
              </pre>
              <footer>
                <Action icon={copied() ? 'check' : 'copy'} onClick={() => void copyText(secret().secret)}>
                  {copied() ? t('common.action.copied') : t('desktop.operations.copySecret')}
                </Action>
                <Action primary onClick={() => setCreatedSecret(undefined)}>
                  {t('desktop.base.close')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>
    </>
  );
}
