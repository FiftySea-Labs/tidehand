import { createSignal, For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { formatScheduleHuman } from '../../../shared/schedule-human';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, Status, SwitchControl, timestamp } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { Occurrence, Schedule, ScheduleListResult } from './live-types';
import { ScheduleEditor } from './ScheduleEditor';

/**
 * In-place schedule management section for BOT and Flow inspectors.
 * Supports creating/editing rules in a modal, toggling enabled state, triggering manual trial runs,
 * and inspecting recent trigger history without leaving the current entity.
 */
export function EntitySchedules(props: { owner: ObjectRef; defaultSessionId?: string; archived: boolean }) {
  const { t, language } = usePreferences();
  const schedules = createHostQuery<ScheduleListResult>('schedules.list', () => ({}), true);
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}));
  const flows = createHostQuery<Flow[]>('flows.list', () => ({}));
  const action = createHostAction();
  const [creating, setCreating] = createSignal(false);
  const [editing, setEditing] = createSignal<Schedule>();
  const [expandedId, setExpandedId] = createSignal<string>();

  const related = () => {
    const rules = schedules.data()?.rules;
    if (!Array.isArray(rules)) return [];
    return rules.filter((rule) => {
      const { kind, id } = props.owner;
      return (rule.owner.kind === kind && rule.owner.id === id) || (rule.mode === kind && rule.targetId === id);
    });
  };

  const occurrences = createHostQuery<Occurrence[]>(
    'schedules.occurrences',
    () => (expandedId() ? { scheduleId: expandedId(), limit: 5 } : undefined),
    true,
  );

  function toggleEnabled(rule: Schedule, checked: boolean) {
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

  function runNow(rule: Schedule) {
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

  return (
    <>
      <section class="detail-section">
        <div class="detail-section-head">
          <h3>{t('desktop.base.schedules')}</h3>
          <Show when={!props.archived}>
            <IconButton icon="plus" label={t('desktop.base.newSchedule')} onClick={() => setCreating(true)} />
          </Show>
        </div>
        <Loading active={schedules.loading()} />
        <ErrorNotice error={schedules.error() ?? action.error()} onRetry={schedules.refresh} />
        <div class="inspector-group">
          <Show
            when={related().length}
            fallback={
              <Show when={schedules.data()}>
                <p class="inspector-group-empty">{t('desktop.base.noSchedules')}</p>
              </Show>
            }
          >
            <For each={related()}>
              {(rule) => {
                const isOpen = () => expandedId() === rule.id;
                return (
                  <div class="entity-schedule-card">
                    <div class="inspector-group-row">
                      <button
                        type="button"
                        class="entity-schedule-main"
                        onClick={() => setExpandedId(isOpen() ? undefined : rule.id)}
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
                          <button
                            type="button"
                            class="mini-icon-btn"
                            title={t('desktop.operations.runTrialNow')}
                            disabled={action.pending()}
                            onClick={() => runNow(rule)}
                          >
                            <Icon name="play" />
                          </button>
                          <button
                            type="button"
                            class="mini-icon-btn"
                            title={t('desktop.base.edit')}
                            onClick={() => setEditing(rule)}
                          >
                            <Icon name="edit" />
                          </button>
                        </Show>
                        <SwitchControl
                          label={rule.name}
                          checked={rule.enabled}
                          disabled={props.archived || action.pending()}
                          onChange={(checked) => toggleEnabled(rule, checked)}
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
          </Show>
        </div>
      </section>

      <Show when={creating()}>
        <Modal title={t('desktop.base.newSchedule')} class="modal-wide" onClose={() => setCreating(false)}>
          <ScheduleEditor
            bots={bots.data() ?? []}
            flows={flows.data() ?? []}
            owner={props.owner}
            defaultSessionId={props.defaultSessionId}
            lockOwner
            onSave={() => {
              setCreating(false);
              refreshHostViews();
            }}
          />
        </Modal>
      </Show>

      <Show when={editing()} keyed>
        {(rule) => (
          <Modal title={t('desktop.base.edit')} class="modal-wide" onClose={() => setEditing(undefined)}>
            <ScheduleEditor
              bots={bots.data() ?? []}
              flows={flows.data() ?? []}
              existing={rule}
              lockOwner
              onSave={() => {
                setEditing(undefined);
                refreshHostViews();
              }}
            />
          </Modal>
        )}
      </Show>
    </>
  );
}
