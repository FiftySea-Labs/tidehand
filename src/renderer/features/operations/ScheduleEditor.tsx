import { createEffect, createSignal, For, Show } from 'solid-js';
import {
  formatScheduleWallTime,
  parseScheduleWallTime,
  AUTO_CREATE_SCHEDULE_SESSION,
  isAutoCreateScheduleSession,
  normalizeScheduleChannelDelivery,
  type ScheduleChannelDelivery,
} from '@tidehand/remote-protocol';
import type { ModelSelection, ObjectRef } from '../../../shared/host';
import { formatScheduleHuman, type ScheduleFrequency } from '../../../shared/schedule-human';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field } from '../../ui/components';
import { CheckField, ErrorNotice, LiveForm, SelectField, timestamp } from '../../ui/live';
import type { Bot, Conversation } from '../bots/live-types';
import type { ChannelItem } from '../settings/capability-types';
import { ModelPicker } from '../settings/ModelPicker';
import { FlowInputFields, encodeInput, gatherInputs } from '../flows/FlowEditor';
import type { Flow } from '../flows/live-types';
import type { Schedule } from './live-types';
import { ScheduleReadinessBanner } from './ScheduleReadinessBanner';
import '../flows/flows.css';

const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

function todayLocal() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function tomorrowLocal() {
  const next = new Date();
  next.setDate(next.getDate() + 1);
  return [next.getFullYear(), next.getMonth() + 1, next.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}

function refKey(ref: ObjectRef) {
  return `${ref.kind}:${ref.id}`;
}

export function ScheduleEditor(props: {
  bots: Bot[];
  flows: Flow[];
  existing?: Schedule;
  duplicateFrom?: Schedule;
  owner?: ObjectRef;
  defaultSessionId?: string;
  defaultDate?: string;
  defaultFrequency?: ScheduleFrequency;
  weeklyReport?: { name: string; instruction: string };
  lockOwner?: boolean;
  onSave: (rule: Schedule) => void;
  onDelete?: (rule: Schedule) => void;
}) {
  const { t, language } = usePreferences();
  const seed = props.existing ?? props.duplicateFrom;
  // Enforce strict owner === target: normalize legacy cross-owned schedules to their actual target.
  const initialOwner: ObjectRef | undefined = seed ? { kind: seed.mode, id: seed.targetId } : props.owner;
  const initialSessionId = seed ? (seed.sessionId ?? '') : (props.defaultSessionId ?? '');
  const [name, setName] = createSignal(
    props.existing?.name ??
      (props.duplicateFrom
        ? `${props.duplicateFrom.name}${t('desktop.operations.scheduleDuplicateSuffix')}`
        : undefined) ??
      props.weeklyReport?.name ??
      '',
  );
  const [ownerKey, setOwnerKey] = createSignal(initialOwner ? refKey(initialOwner) : '');
  const [deliveryMode, setDeliveryMode] = createSignal<'conversation' | 'background'>(
    seed ? (seed.sessionId ? 'conversation' : 'background') : initialSessionId ? 'conversation' : 'background',
  );
  const [sessionId, setSessionId] = createSignal(initialSessionId);
  const [instruction, setInstruction] = createSignal(seed?.instruction ?? props.weeklyReport?.instruction ?? '');
  const [values, setValues] = createSignal<Record<string, string>>(
    Object.fromEntries(Object.entries(seed?.input ?? {}).map(([key, value]) => [key, encodeInput(value)])),
  );
  const [frequency, setFrequency] = createSignal<ScheduleFrequency>(
    seed?.frequency ?? props.defaultFrequency ?? (props.defaultDate ? 'once' : 'weekdays'),
  );
  const [date, setDate] = createSignal(
    props.duplicateFrom ? tomorrowLocal() : (props.existing?.date ?? props.defaultDate ?? todayLocal()),
  );
  const [time, setTime] = createSignal(seed?.time ?? (props.weeklyReport ? '16:00' : '09:00'));
  const [weekday, setWeekday] = createSignal(String(seed?.weekday ?? (props.weeklyReport ? 5 : 1)));
  const [minute, setMinute] = createSignal(String(seed?.minute ?? 0));
  const [dayOfMonth, setDayOfMonth] = createSignal(String(seed?.dayOfMonth ?? 1));
  const [intervalMinutes, setIntervalMinutes] = createSignal(String(seed?.intervalMinutes ?? 120));
  const [cronExpr, setCronExpr] = createSignal(seed?.cronExpr ?? '0 9 * * 1-5');
  const [timeZone, setTimeZone] = createSignal(seed?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [enabled, setEnabled] = createSignal(
    props.existing?.archived || props.existing?.terminalIssue ? true : (props.existing?.enabled ?? true),
  );
  const originalEnd = props.existing?.endAt;
  const originalEndText = originalEnd ? formatScheduleWallTime(originalEnd, timeZone()) : '';
  const [endAtLocal, setEndAtLocal] = createSignal(originalEndText);
  const parsedCutoff = () => {
    if (frequency() === 'once' || !endAtLocal().trim()) return undefined;
    if (originalEndText === endAtLocal() && props.existing?.timeZone === timeZone().trim()) return originalEnd;
    return parseScheduleWallTime(endAtLocal().trim(), timeZone().trim());
  };
  const validCutoff = () => frequency() === 'once' || !endAtLocal().trim() || parsedCutoff() !== undefined;
  const [maxRunsText, setMaxRunsText] = createSignal(seed?.maxRuns !== undefined ? String(seed.maxRuns) : '');
  const [catchUp, setCatchUp] = createSignal(seed?.catchUp ?? false);
  const [silentByDefault, setSilentByDefault] = createSignal(seed?.silentByDefault === true);
  const initialChannelDelivery = normalizeScheduleChannelDelivery(seed?.channelDelivery);
  const [channelDeliveryMode, setChannelDeliveryMode] = createSignal<'none' | 'bound_channel' | 'selected'>(
    initialChannelDelivery?.mode ?? 'none',
  );
  const [selectedChannelIds, setSelectedChannelIds] = createSignal<string[]>(
    initialChannelDelivery?.mode === 'selected' ? initialChannelDelivery.channelIds : [],
  );
  const [channelDeliveryTouched, setChannelDeliveryTouched] = createSignal(false);
  const [modelOverride, setModelOverride] = createSignal<ModelSelection | undefined>(seed?.modelOverride);
  const [preview, setPreview] = createSignal<number[]>();
  const previewAction = createHostAction();
  const channelsQuery = createHostQuery<ChannelItem[] | { channels?: ChannelItem[] }>('channels.list');
  const allChannels = (): ChannelItem[] => {
    const raw = channelsQuery.data();
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object' && Array.isArray(raw.channels)) return raw.channels;
    return [];
  };
  const pushableChannels = () => allChannels().filter((ch) => ch.enabled && Boolean(ch.ownerDmChatId || ch.hasOwnerDm));
  const unavailableSelectedChannels = () => {
    const pushableSet = new Set(pushableChannels().map((ch) => ch.id));
    const allById = new Map(allChannels().map((ch) => [ch.id, ch]));
    return selectedChannelIds()
      .filter((id) => !pushableSet.has(id))
      .map((id) => {
        const known = allById.get(id);
        return {
          id,
          name: known?.name || known?.platform || id,
          platform: known?.platform,
        };
      });
  };

  const botOwner = () => props.bots.find((bot) => refKey({ kind: 'bot', id: bot.id }) === ownerKey());
  const flowOwner = () => props.flows.find((flow) => refKey({ kind: 'flow', id: flow.id }) === ownerKey());
  const owner = (): ObjectRef | undefined =>
    botOwner() ? { kind: 'bot', id: botOwner()!.id } : flowOwner() ? { kind: 'flow', id: flowOwner()!.id } : undefined;
  const mode = (): Schedule['mode'] => owner()?.kind ?? 'bot';
  const selectedFlow = () => flowOwner();
  const targetId = () => owner()?.id;
  const sessions = createHostQuery<Conversation[]>('conversations.list', () =>
    mode() === 'bot' && botOwner() ? { botId: botOwner()!.id } : undefined,
  );
  const existingBoundSessionId = () =>
    props.existing && props.existing.mode === 'bot' && props.existing.targetId === targetId()
      ? (props.existing.sessionId ?? '')
      : '';
  const activeChatSessions = () => {
    const botId = targetId();
    const preservedBoundId = existingBoundSessionId() || props.defaultSessionId || '';
    return (sessions.data() ?? []).filter(
      (s) =>
        (!s.botId || s.botId === botId) &&
        !s.archived &&
        (!s.purpose || s.purpose === 'chat' || (s.purpose === 'channel' && s.id === preservedBoundId)),
    );
  };
  const selectedSessionRecord = () => (sessions.data() ?? []).find((s) => s.id === sessionId());
  const isSelectedSessionChannel = () =>
    mode() === 'bot' && deliveryMode() === 'conversation' && selectedSessionRecord()?.purpose === 'channel';
  const sessionsLoaded = () => Array.isArray(sessions.data()) && !sessions.loading() && !sessions.error();
  const isAutoCreateSelected = () => isAutoCreateScheduleSession(sessionId());
  const boundSessionConfirmedUnavailable = () =>
    Boolean(
      existingBoundSessionId() &&
        sessionsLoaded() &&
        !activeChatSessions().some((session) => session.id === existingBoundSessionId()),
    );

  // Legacy schedules bound to a channel DM session without explicit `channelDelivery`
  // default to `bound_channel` once sessions resolve unless the user already changed it.
  createEffect(
    () => !channelDeliveryTouched() && !props.existing?.channelDelivery && isSelectedSessionChannel(),
    (shouldBind) => {
      if (shouldBind) setChannelDeliveryMode('bound_channel');
    },
  );

  function buildChannelDeliveryPayload(): ScheduleChannelDelivery {
    if (channelDeliveryMode() === 'bound_channel') {
      // Preserve bound_channel while sessions are still loading or when bound to a channel DM.
      if (!sessionsLoaded() || isSelectedSessionChannel()) {
        return { mode: 'bound_channel' };
      }
      return { mode: 'none' };
    }
    if (channelDeliveryMode() === 'selected') {
      // Never strip selected channel IDs client-side (channels may be loading, remote, or temporarily paused);
      // the host validates and removes only physically deleted channels on save.
      const ids = selectedChannelIds();
      if (ids.length > 0) return { mode: 'selected', channelIds: ids };
    }
    return { mode: 'none' };
  }

  function toggleExternalChannel(channelId: string, checked: boolean) {
    setChannelDeliveryTouched(true);
    const next = checked
      ? Array.from(new Set([...selectedChannelIds(), channelId]))
      : selectedChannelIds().filter((id) => id !== channelId);
    setSelectedChannelIds(next);
    setChannelDeliveryMode(next.length > 0 ? 'selected' : 'none');
  }

  const hasSelectedWeixinChannel = () =>
    channelDeliveryMode() === 'selected' &&
    selectedChannelIds().some((id) => allChannels().some((ch) => ch.id === id && ch.platform === 'weixin'));

  createEffect(
    () => {
      if (mode() !== 'bot' || deliveryMode() !== 'conversation') return undefined;
      const active = activeChatSessions();
      const current = sessionId();
      if (!current) {
        if (props.defaultSessionId && active.some((session) => session.id === props.defaultSessionId)) {
          return props.defaultSessionId;
        }
        if (active[0]?.id) return active[0].id;
        return sessionsLoaded() ? AUTO_CREATE_SCHEDULE_SESSION : undefined;
      }
      if (boundSessionConfirmedUnavailable() && current === existingBoundSessionId() && active.length === 0) {
        return AUTO_CREATE_SCHEDULE_SESSION;
      }
      return undefined;
    },
    (nextSessionId) => {
      if (nextSessionId) {
        setSessionId(nextSessionId);
      }
    },
  );

  const timeData = () => {
    const f = frequency();
    return {
      frequency: f,
      date: f === 'once' ? date() : undefined,
      time: time(),
      weekday: f === 'weekly' ? Number(weekday()) : undefined,
      minute: f === 'hourly' ? Number(minute()) : undefined,
      dayOfMonth: f === 'monthly' ? Number(dayOfMonth()) : undefined,
      intervalMinutes: f === 'interval' ? Number(intervalMinutes()) : undefined,
      cronExpr: f === 'cron' ? cronExpr().trim() : undefined,
      timeZone: timeZone().trim(),
    };
  };

  const weeklyPreview = createHostQuery<{ nextAt?: number }>('schedules.preview', () =>
    props.weeklyReport && frequency() === 'weekly' && timeZone().trim() ? timeData() : undefined,
  );
  const humanSummary = () => formatScheduleHuman(timeData(), language());

  const quickPresets = () => [
    {
      label: t('desktop.operations.weekdays0900'),
      apply: () => {
        setFrequency('weekdays');
        setTime('09:00');
        setPreview(undefined);
      },
    },
    {
      label: t('desktop.operations.fridays1600'),
      apply: () => {
        setFrequency('weekly');
        setWeekday('5');
        setTime('16:00');
        setPreview(undefined);
      },
    },
    {
      label: t('desktop.operations.every2h'),
      apply: () => {
        setFrequency('interval');
        setIntervalMinutes('120');
        setPreview(undefined);
      },
    },
    {
      label: t('desktop.operations.monthly1st'),
      apply: () => {
        setFrequency('monthly');
        setDayOfMonth('1');
        setTime('10:00');
        setPreview(undefined);
      },
    },
  ];

  const frequencyItems = (): Array<{ value: ScheduleFrequency; label: string }> => [
    { value: 'daily', label: t('desktop.base.daily') },
    { value: 'weekdays', label: t('desktop.operations.weekdays') },
    { value: 'weekly', label: t('desktop.base.weekly') },
    { value: 'monthly', label: t('desktop.operations.monthly') },
    { value: 'hourly', label: t('desktop.operations.hourly') },
    { value: 'interval', label: t('desktop.operations.everyNMinutes') },
    { value: 'cron', label: t('desktop.operations.cron5Field') },
    { value: 'once', label: t('desktop.base.once') },
  ];

  const empty = () => ({ value: '', label: '—' });
  const needsClock = () => ['once', 'daily', 'weekdays', 'weekly', 'monthly'].includes(frequency());
  const hasValidConversationSelection = () => {
    if (mode() !== 'bot' || deliveryMode() !== 'conversation') return true;
    if (isAutoCreateSelected()) return true;
    const current = sessionId().trim();
    if (!current) return false;
    if (activeChatSessions().some((session) => session.id === current)) return true;
    return current === existingBoundSessionId() && !sessionsLoaded();
  };
  const parsedMaxRunsInput = () => {
    if (frequency() === 'once') return { valid: true as const, value: undefined as number | null | undefined };
    const clean = maxRunsText().trim();
    if (!clean) {
      return { valid: true as const, value: props.existing?.maxRuns !== undefined ? null : undefined };
    }
    if (!/^\d+$/.test(clean)) return { valid: false as const, value: undefined };
    const num = Number.parseInt(clean, 10);
    if (!Number.isInteger(num) || num < 1 || num > 1_000) return { valid: false as const, value: undefined };
    return { valid: true as const, value: num };
  };
  const ready = () =>
    !!name().trim() &&
    !!owner() &&
    !!targetId() &&
    !!timeZone().trim() &&
    (!needsClock() || !!time()) &&
    (frequency() !== 'once' || !!date()) &&
    (frequency() !== 'cron' || cronExpr().trim().split(/\s+/).length === 5) &&
    parsedMaxRunsInput().valid &&
    validCutoff() &&
    (mode() !== 'bot' || (!!instruction().trim() && hasValidConversationSelection()));

  function changeOwner(key: string) {
    setOwnerKey(key);
    setSessionId('');
    if (!key.startsWith('bot:')) {
      setDeliveryMode('background');
    }
    setValues({});
  }

  const [confirmingDelete, setConfirmingDelete] = createSignal(false);
  const deleteAction = createHostAction();

  function confirmDeleteSchedule() {
    const existing = props.existing;
    if (!existing || deleteAction.pending()) return;
    void deleteAction.execute(
      () => invoke('schedules.delete', { id: existing.id, expectedVersion: existing.version }),
      () => {
        setConfirmingDelete(false);
        props.onDelete?.(existing);
      },
    );
  }

  return (
    <LiveForm
      disabled={!ready() || deleteAction.pending()}
      footerStart={
        props.existing && props.onDelete ? (
          <Show
            when={confirmingDelete()}
            fallback={
              <button
                type="button"
                class="action danger-link"
                disabled={deleteAction.pending()}
                onClick={() => {
                  deleteAction.clearError();
                  setConfirmingDelete(true);
                }}
              >
                {t('attention.intent.deleteSchedule')}
              </button>
            }
          >
            <div class="actions">
              <button
                type="button"
                class="action"
                disabled={deleteAction.pending()}
                onClick={() => setConfirmingDelete(false)}
              >
                {t('common.action.cancel')}
              </button>
              <button
                type="button"
                class="action primary"
                disabled={deleteAction.pending()}
                onClick={confirmDeleteSchedule}
              >
                {deleteAction.pending() ? t('errors.ui.working') : t('common.action.confirm')}
              </button>
            </div>
          </Show>
        ) : undefined
      }
      onSubmit={() =>
        invoke<Schedule>('schedules.save', {
          id: props.existing?.id,
          expectedVersion: props.existing?.version,
          name: name().trim(),
          owner: owner(),
          mode: mode(),
          targetId: targetId(),
          sessionId:
            mode() === 'bot' && deliveryMode() === 'conversation' && !isAutoCreateSelected()
              ? sessionId() || undefined
              : undefined,
          autoCreateSession:
            mode() === 'bot' && deliveryMode() === 'conversation' && isAutoCreateSelected() ? true : undefined,
          instruction: mode() === 'bot' ? instruction().trim() : undefined,
          enabled: enabled(),
          ...timeData(),
          ...(frequency() !== 'once'
            ? {
                endAt: endAtLocal().trim() ? parsedCutoff() : props.existing?.endAt !== undefined ? null : undefined,
                maxRuns: parsedMaxRunsInput().value,
              }
            : {}),
          input: mode() === 'flow' ? gatherInputs(selectedFlow()?.inputFields ?? [], values()) : undefined,
          catchUp: frequency() === 'once' && catchUp(),
          ...(mode() === 'bot' ? { silentByDefault: silentByDefault() } : {}),
          channelDelivery: buildChannelDeliveryPayload(),
          modelOverride: modelOverride(),
        })
      }
      onSuccess={(result) => props.onSave(result as Schedule)}
    >
      <Show when={props.existing?.archived}>
        <p class="muted">{t('desktop.operations.scheduleArchivedNotice')}</p>
      </Show>
      <Field label={t('desktop.base.name')} value={name()} onInput={setName} required />
      <Show when={!props.lockOwner}>
        <SelectField
          label={t('desktop.operations.executor')}
          required
          value={ownerKey()}
          onChange={changeOwner}
          items={[
            empty(),
            ...props.bots
              .filter((bot) => !bot.archived || bot.id === initialOwner?.id)
              .map((bot) => ({
                value: refKey({ kind: 'bot', id: bot.id }),
                label: `${t('desktop.base.botMode')} · ${bot.name}`,
                disabled: bot.archived,
              })),
            ...props.flows
              .filter((flow) => !flow.archived || flow.id === initialOwner?.id)
              .map((flow) => ({
                value: refKey({ kind: 'flow', id: flow.id }),
                label: `${t('desktop.base.flowMode')} · ${flow.name}`,
                disabled: flow.archived,
              })),
          ]}
        />
      </Show>
      <Show when={mode() === 'bot' && botOwner()}>
        <ChoiceGroup<'conversation' | 'background'>
          label={t('desktop.operations.resultDelivery')}
          value={deliveryMode()}
          items={[
            { value: 'conversation', label: t('desktop.operations.sendToConversation') },
            { value: 'background', label: t('desktop.operations.backgroundOnly') },
          ]}
          onChange={(next) => {
            setDeliveryMode(next);
            if (next === 'conversation' && !sessionId()) {
              const active = activeChatSessions();
              const defaultMatch =
                props.defaultSessionId && active.some((session) => session.id === props.defaultSessionId)
                  ? props.defaultSessionId
                  : '';
              const fallback = defaultMatch || active[0]?.id || (sessionsLoaded() ? AUTO_CREATE_SCHEDULE_SESSION : '');
              setSessionId(fallback);
            }
          }}
        />
        <Show when={deliveryMode() === 'conversation'}>
          <SelectField
            label={t('desktop.operations.targetConversation')}
            required
            value={sessionId()}
            onChange={setSessionId}
            items={[
              ...(sessions.loading() && !sessionId() && activeChatSessions().length === 0
                ? [{ value: '', label: t('desktop.operations.loadingConversations') }]
                : !sessionId() && activeChatSessions().length === 0 && sessions.error()
                  ? [empty()]
                  : []),
              ...activeChatSessions().map((session) => ({
                value: session.id,
                label: session.title,
              })),
              ...(sessionId() &&
              !isAutoCreateSelected() &&
              !activeChatSessions().some((session) => session.id === sessionId())
                ? [
                    {
                      value: sessionId(),
                      label: (() => {
                        const matched = sessions.data()?.find((session) => session.id === sessionId());
                        if (matched?.title) {
                          return sessionsLoaded()
                            ? `${matched.title} · ${t('desktop.operations.unavailableConversation')}`
                            : matched.title;
                        }
                        return t('desktop.operations.unavailableConversation');
                      })(),
                    },
                  ]
                : []),
              {
                value: AUTO_CREATE_SCHEDULE_SESSION,
                label: t('desktop.operations.autoCreateConversation'),
              },
            ]}
          />
          <Show when={boundSessionConfirmedUnavailable() && isAutoCreateSelected()}>
            <p class="muted">{t('desktop.operations.unavailableConversationAutoCreate')}</p>
          </Show>
          <Show
            when={
              boundSessionConfirmedUnavailable() &&
              !isAutoCreateSelected() &&
              sessionId() === existingBoundSessionId() &&
              activeChatSessions().length > 0
            }
          >
            <p class="muted">{t('desktop.operations.unavailableConversationPickAnother')}</p>
          </Show>
        </Show>
        <ErrorNotice error={sessions.error()} onRetry={sessions.refresh} />
        <Field
          label={t('desktop.base.instructions')}
          required
          multiline
          value={instruction()}
          onInput={setInstruction}
        />
      </Show>
      <Show when={mode() === 'flow'}>
        <FlowInputFields
          flowId={selectedFlow()?.id}
          fields={selectedFlow()?.inputFields ?? []}
          values={values()}
          onChange={(key, value) => setValues((old) => ({ ...old, [key]: value }))}
        />
      </Show>

      <div class="schedule-quick-presets">
        <For each={quickPresets()}>
          {(preset) => (
            <button type="button" class="flow-preset-chip" onClick={preset.apply}>
              {preset.label}
            </button>
          )}
        </For>
      </div>

      <SelectField
        label={t('desktop.base.frequency')}
        value={frequency()}
        items={frequencyItems()}
        onChange={(value) => {
          setFrequency(value as ScheduleFrequency);
          setPreview(undefined);
        }}
      />
      <div class="field-grid">
        <Show when={frequency() === 'once'}>
          <Field
            label={t('desktop.base.date')}
            type="date"
            required
            value={date()}
            onInput={(value) => {
              setDate(value);
              setPreview(undefined);
            }}
          />
        </Show>
        <Show when={frequency() === 'weekly'}>
          <SelectField
            label={t('desktop.base.weekday')}
            value={weekday()}
            items={weekdays.map((item, index) => ({ value: String(index), label: t(`desktop.base.${item}`) }))}
            onChange={(value) => {
              setWeekday(value);
              setPreview(undefined);
            }}
          />
        </Show>
        <Show when={frequency() === 'monthly'}>
          <Field
            label={t('desktop.operations.dayOfMonth131')}
            type="number"
            required
            value={dayOfMonth()}
            onInput={(value) => {
              setDayOfMonth(value);
              setPreview(undefined);
            }}
          />
        </Show>
        <Show when={frequency() === 'hourly'}>
          <Field
            label={t('desktop.operations.minute059')}
            type="number"
            required
            value={minute()}
            onInput={(value) => {
              setMinute(value);
              setPreview(undefined);
            }}
          />
        </Show>
        <Show when={frequency() === 'interval'}>
          <Field
            label={t('desktop.operations.intervalMinutes5')}
            type="number"
            required
            value={intervalMinutes()}
            onInput={(value) => {
              setIntervalMinutes(value);
              setPreview(undefined);
            }}
          />
        </Show>
        <Show when={needsClock()}>
          <Field
            label={t('desktop.base.time')}
            type="time"
            required
            value={time()}
            onInput={(value) => {
              setTime(value);
              setPreview(undefined);
            }}
          />
        </Show>
      </div>
      <Show when={frequency() === 'cron'}>
        <Field
          label={t('desktop.operations.cronExpressionMinHrDom')}
          required
          value={cronExpr()}
          onInput={(value) => {
            setCronExpr(value);
            setPreview(undefined);
          }}
        />
      </Show>
      <p class="muted schedule-human-line">
        {humanSummary()} · {timeZone()}
        <Show when={weeklyPreview.data()?.nextAt && !weeklyPreview.loading() && !weeklyPreview.error()}>
          <br />
          {t('desktop.base.nextRun')} · {timestamp(weeklyPreview.data()!.nextAt!, language(), timeZone())}
        </Show>
      </p>
      <Field
        label={t('desktop.base.timezone')}
        required
        value={timeZone()}
        onInput={(value) => {
          setTimeZone(value);
          setPreview(undefined);
        }}
      />
      <Show when={frequency() !== 'once'}>
        <div class="field-grid">
          <Field
            label={`${t('desktop.operations.scheduleEndAt')} · ${timeZone()}`}
            type="datetime-local"
            value={endAtLocal()}
            onInput={(value) => {
              setEndAtLocal(value);
              setPreview(undefined);
            }}
          />
          <Field
            label={t('desktop.operations.scheduleMaxRuns')}
            placeholder={t('desktop.operations.scheduleMaxRunsPlaceholder')}
            value={maxRunsText()}
            onInput={(value) => {
              setMaxRunsText(value);
              setPreview(undefined);
            }}
          />
        </div>
        <Show when={!validCutoff()}>
          <p role="alert">{t('desktop.operations.invalidScheduleEnd')}</p>
        </Show>
        <Show when={!parsedMaxRunsInput().valid}>
          <p role="alert">{t('desktop.operations.invalidRunLimit')}</p>
        </Show>
      </Show>
      <Action
        disabled={previewAction.pending() || !timeZone().trim() || !validCutoff() || !parsedMaxRunsInput().valid}
        onClick={() =>
          void previewAction.execute(
            () => {
              const parsedEndAt = parsedCutoff();
              const parsedMaxRuns = parsedMaxRunsInput().value;
              return invoke<{ nextAt?: number; next: number[] }>('schedules.preview', {
                ...timeData(),
                ...(typeof parsedEndAt === 'number' && Number.isFinite(parsedEndAt) ? { endAt: parsedEndAt } : {}),
                ...(typeof parsedMaxRuns === 'number' && Number.isInteger(parsedMaxRuns) && parsedMaxRuns > 0
                  ? { maxRuns: parsedMaxRuns }
                  : {}),
              });
            },
            (item) => setPreview(item.next ?? (item.nextAt ? [item.nextAt] : [])),
          )
        }
      >
        {t('desktop.operations.previewUpcomingTimes')}
      </Action>
      <ErrorNotice error={previewAction.error()} />
      <Show when={preview()}>
        {(items) => (
          <p class="muted live-wrap">
            {items()
              .map((value) => timestamp(value, language(), timeZone()))
              .join('\n') || t('desktop.base.noRecentRun')}
          </p>
        )}
      </Show>
      <CheckField label={t('desktop.base.enabled')} checked={enabled()} onChange={setEnabled} />
      <ScheduleReadinessBanner target={owner()} active={enabled()} />
      <Show when={frequency() === 'once'}>
        <CheckField label={t('desktop.operations.catchUpWhenReadOnly')} checked={catchUp()} onChange={setCatchUp} />
      </Show>
      <Show when={mode() === 'bot'}>
        <CheckField
          label={t('desktop.operations.silentWhenNoUpdate')}
          checked={silentByDefault()}
          onChange={setSilentByDefault}
        />
      </Show>
      <Show
        when={
          pushableChannels().length > 0 ||
          unavailableSelectedChannels().length > 0 ||
          isSelectedSessionChannel() ||
          channelDeliveryMode() === 'bound_channel'
        }
      >
        <div class="schedule-external-delivery">
          <span class="schedule-external-delivery-label">{t('desktop.operations.externalChannelPush')}</span>
          <Show when={isSelectedSessionChannel() || channelDeliveryMode() === 'bound_channel'}>
            <CheckField
              label={t('desktop.operations.externalChannelBoundDm')}
              checked={channelDeliveryMode() === 'bound_channel'}
              onChange={(checked) => {
                setChannelDeliveryTouched(true);
                if (checked) {
                  setChannelDeliveryMode('bound_channel');
                  setSelectedChannelIds([]);
                } else {
                  setChannelDeliveryMode(selectedChannelIds().length > 0 ? 'selected' : 'none');
                }
              }}
            />
          </Show>
          <Show when={channelDeliveryMode() !== 'bound_channel'}>
            <For each={pushableChannels()}>
              {(ch) => (
                <CheckField
                  label={ch.name}
                  checked={channelDeliveryMode() === 'selected' && selectedChannelIds().includes(ch.id)}
                  onChange={(checked) => toggleExternalChannel(ch.id, checked)}
                />
              )}
            </For>
            <For each={unavailableSelectedChannels()}>
              {(ch) => (
                <CheckField
                  label={t('common.channelDelivery.unavailableChannel', { name: ch.name })}
                  checked={channelDeliveryMode() === 'selected' && selectedChannelIds().includes(ch.id)}
                  onChange={(checked) => toggleExternalChannel(ch.id, checked)}
                />
              )}
            </For>
            <Show when={selectedChannelIds().length === 0}>
              <p class="muted schedule-external-delivery-note">{t('desktop.operations.externalChannelAppOnly')}</p>
            </Show>
          </Show>
          <Show when={hasSelectedWeixinChannel()}>
            <p class="muted schedule-external-delivery-note">{t('desktop.operations.externalChannelWeixinHint')}</p>
          </Show>
        </div>
      </Show>
      <ModelPicker
        label={t('desktop.base.modelOverride')}
        emptyLabel={t('desktop.base.noOverride')}
        selection={modelOverride()}
        excludeOptInEfforts
        onChange={setModelOverride}
      />
      <ErrorNotice error={deleteAction.error()} />
    </LiveForm>
  );
}
