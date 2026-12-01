import { createEffect, createSignal, For, Show } from 'solid-js';
import type { ModelSelection, ObjectRef } from '../../../shared/host';
import { formatScheduleHuman, type ScheduleFrequency } from '../../../shared/schedule-human';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field } from '../../ui/components';
import { CheckField, ErrorNotice, LiveForm, SelectField, timestamp } from '../../ui/live';
import type { Bot, Conversation } from '../bots/live-types';
import { ModelPicker } from '../settings/ModelPicker';
import { FlowInputFields, encodeInput, gatherInputs } from '../flows/FlowEditor';
import type { Flow } from '../flows/live-types';
import type { Schedule } from './live-types';

const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

function todayLocal() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function refKey(ref: ObjectRef) {
  return `${ref.kind}:${ref.id}`;
}

export function ScheduleEditor(props: {
  bots: Bot[];
  flows: Flow[];
  existing?: Schedule;
  owner?: ObjectRef;
  defaultSessionId?: string;
  lockOwner?: boolean;
  onSave: (rule: Schedule) => void;
}) {
  const { t, tr, language } = usePreferences();
  // Enforce strict owner === target: normalize legacy cross-owned schedules to their actual target.
  const initialOwner: ObjectRef | undefined = props.existing
    ? { kind: props.existing.mode, id: props.existing.targetId }
    : props.owner;
  const initialSessionId = props.existing ? (props.existing.sessionId ?? '') : (props.defaultSessionId ?? '');
  const [name, setName] = createSignal(props.existing?.name ?? '');
  const [ownerKey, setOwnerKey] = createSignal(initialOwner ? refKey(initialOwner) : '');
  const [deliveryMode, setDeliveryMode] = createSignal<'conversation' | 'background'>(
    props.existing
      ? props.existing.sessionId
        ? 'conversation'
        : 'background'
      : initialSessionId
        ? 'conversation'
        : 'background',
  );
  const [sessionId, setSessionId] = createSignal(initialSessionId);
  const [instruction, setInstruction] = createSignal(props.existing?.instruction ?? '');
  const [values, setValues] = createSignal<Record<string, string>>(
    Object.fromEntries(Object.entries(props.existing?.input ?? {}).map(([key, value]) => [key, encodeInput(value)])),
  );
  const [frequency, setFrequency] = createSignal<ScheduleFrequency>(props.existing?.frequency ?? 'weekdays');
  const [date, setDate] = createSignal(props.existing?.date ?? todayLocal());
  const [time, setTime] = createSignal(props.existing?.time ?? '09:00');
  const [weekday, setWeekday] = createSignal(String(props.existing?.weekday ?? 1));
  const [minute, setMinute] = createSignal(String(props.existing?.minute ?? 0));
  const [dayOfMonth, setDayOfMonth] = createSignal(String(props.existing?.dayOfMonth ?? 1));
  const [intervalMinutes, setIntervalMinutes] = createSignal(String(props.existing?.intervalMinutes ?? 120));
  const [cronExpr, setCronExpr] = createSignal(props.existing?.cronExpr ?? '0 9 * * 1-5');
  const [timeZone, setTimeZone] = createSignal(
    props.existing?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [enabled, setEnabled] = createSignal(props.existing?.enabled ?? true);
  const [catchUp, setCatchUp] = createSignal(props.existing?.catchUp ?? false);
  const [modelOverride, setModelOverride] = createSignal<ModelSelection | undefined>(props.existing?.modelOverride);
  const [preview, setPreview] = createSignal<number[]>();
  const previewAction = createHostAction();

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
  const activeChatSessions = () =>
    (sessions.data() ?? []).filter((s) => !s.archived && (!s.purpose || s.purpose === 'chat'));

  createEffect(
    () =>
      mode() === 'bot' && deliveryMode() === 'conversation' && !sessionId() ? activeChatSessions()[0]?.id : undefined,
    (fallback) => {
      if (fallback) setSessionId(fallback);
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

  const humanSummary = () => formatScheduleHuman(timeData(), language());

  const quickPresets = () => [
    {
      label: tr('Weekdays 09:00', '工作日 09:00'),
      apply: () => {
        setFrequency('weekdays');
        setTime('09:00');
        setPreview(undefined);
      },
    },
    {
      label: tr('Fridays 16:00', '周五 16:00'),
      apply: () => {
        setFrequency('weekly');
        setWeekday('5');
        setTime('16:00');
        setPreview(undefined);
      },
    },
    {
      label: tr('Every 2h', '每 2 小时'),
      apply: () => {
        setFrequency('interval');
        setIntervalMinutes('120');
        setPreview(undefined);
      },
    },
    {
      label: tr('Monthly 1st', '每月 1 日'),
      apply: () => {
        setFrequency('monthly');
        setDayOfMonth('1');
        setTime('10:00');
        setPreview(undefined);
      },
    },
  ];

  const frequencyItems = (): Array<{ value: ScheduleFrequency; label: string }> => [
    { value: 'daily', label: t('daily') },
    { value: 'weekdays', label: tr('Weekdays', '工作日') },
    { value: 'weekly', label: t('weekly') },
    { value: 'monthly', label: tr('Monthly', '每月') },
    { value: 'hourly', label: tr('Hourly', '每小时') },
    { value: 'interval', label: tr('Every N minutes', '固定间隔') },
    { value: 'cron', label: tr('Cron (5-field)', 'Cron 表达式') },
    { value: 'once', label: t('once') },
  ];

  const empty = () => ({ value: '', label: '—' });
  const needsClock = () => ['once', 'daily', 'weekdays', 'weekly', 'monthly'].includes(frequency());
  const ready = () =>
    !!name().trim() &&
    !!owner() &&
    !!targetId() &&
    !!timeZone().trim() &&
    (!needsClock() || !!time()) &&
    (frequency() !== 'once' || !!date()) &&
    (frequency() !== 'cron' || cronExpr().trim().split(/\s+/).length === 5) &&
    (mode() !== 'bot' || (!!instruction().trim() && (deliveryMode() !== 'conversation' || !!sessionId())));

  function changeOwner(key: string) {
    setOwnerKey(key);
    setSessionId('');
    setDeliveryMode('background');
    setValues({});
  }

  return (
    <LiveForm
      disabled={!ready()}
      onSubmit={() =>
        invoke<Schedule>('schedules.save', {
          id: props.existing?.id,
          expectedVersion: props.existing?.version,
          name: name().trim(),
          owner: owner(),
          mode: mode(),
          targetId: targetId(),
          sessionId: mode() === 'bot' && deliveryMode() === 'conversation' ? sessionId() || undefined : undefined,
          instruction: mode() === 'bot' ? instruction().trim() : undefined,
          enabled: enabled(),
          ...timeData(),
          input: mode() === 'flow' ? gatherInputs(selectedFlow()?.inputFields ?? [], values()) : undefined,
          catchUp: frequency() === 'once' && catchUp(),
          modelOverride: modelOverride(),
        })
      }
      onSuccess={(result) => props.onSave(result as Schedule)}
    >
      <Field label={t('name')} value={name()} onInput={setName} required />
      <Show when={!props.lockOwner}>
        <SelectField
          label={tr('Executor', '执行对象')}
          required
          value={ownerKey()}
          onChange={changeOwner}
          items={[
            empty(),
            ...props.bots
              .filter((bot) => !bot.archived || bot.id === initialOwner?.id)
              .map((bot) => ({
                value: refKey({ kind: 'bot', id: bot.id }),
                label: `${t('botMode')} · ${bot.name}`,
                disabled: bot.archived,
              })),
            ...props.flows
              .filter((flow) => !flow.archived || flow.id === initialOwner?.id)
              .map((flow) => ({
                value: refKey({ kind: 'flow', id: flow.id }),
                label: `${t('flowMode')} · ${flow.name}`,
                disabled: flow.archived,
              })),
          ]}
        />
      </Show>
      <Show when={mode() === 'bot' && botOwner()}>
        <ChoiceGroup<'conversation' | 'background'>
          label={tr('Result delivery', '结果去向')}
          value={deliveryMode()}
          items={[
            { value: 'conversation', label: tr('Send to conversation', '发到指定对话') },
            { value: 'background', label: tr('Background only', '独立后台运行') },
          ]}
          onChange={(next) => {
            setDeliveryMode(next);
            if (next === 'conversation' && !sessionId()) {
              const fallback = props.defaultSessionId || activeChatSessions()[0]?.id || '';
              setSessionId(fallback);
            }
          }}
        />
        <Show when={deliveryMode() === 'conversation'}>
          <SelectField
            label={tr('Target conversation', '目标对话')}
            required
            value={sessionId()}
            onChange={setSessionId}
            items={[
              ...(activeChatSessions().length === 0 && !sessionId()
                ? [{ value: '', label: tr('No active conversation yet', '暂无可用对话') }]
                : []),
              ...activeChatSessions().map((session) => ({
                value: session.id,
                label: session.title,
              })),
              ...(sessionId() && !activeChatSessions().some((session) => session.id === sessionId())
                ? [
                    {
                      value: sessionId(),
                      label:
                        sessions.data()?.find((session) => session.id === sessionId())?.title ??
                        tr('Unavailable conversation', '对话已不可用'),
                    },
                  ]
                : []),
            ]}
          />
        </Show>
        <ErrorNotice error={sessions.error()} onRetry={sessions.refresh} />
        <Field label={t('instructions')} required multiline value={instruction()} onInput={setInstruction} />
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
        label={t('frequency')}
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
            label={t('date')}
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
            label={t('weekday')}
            value={weekday()}
            items={weekdays.map((item, index) => ({ value: String(index), label: t(item) }))}
            onChange={(value) => {
              setWeekday(value);
              setPreview(undefined);
            }}
          />
        </Show>
        <Show when={frequency() === 'monthly'}>
          <Field
            label={tr('Day of month (1–31)', '每月几日（1–31）')}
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
            label={tr('Minute (0–59)', '分钟（0–59）')}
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
            label={tr('Interval (minutes, ≥5)', '间隔分钟数（≥5）')}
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
            label={t('time')}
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
          label={tr('Cron expression (min hr dom mon dow)', 'Cron 表达式（分 时 日 月 周）')}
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
      </p>
      <Field
        label={t('timezone')}
        required
        value={timeZone()}
        onInput={(value) => {
          setTimeZone(value);
          setPreview(undefined);
        }}
      />
      <Action
        disabled={previewAction.pending() || !timeZone().trim()}
        onClick={() =>
          void previewAction.execute(
            () => invoke<{ nextAt?: number; next: number[] }>('schedules.preview', timeData()),
            (item) => setPreview(item.next ?? (item.nextAt ? [item.nextAt] : [])),
          )
        }
      >
        {tr('Preview upcoming times', '预览触发时间')}
      </Action>
      <ErrorNotice error={previewAction.error()} />
      <Show when={preview()}>
        {(items) => (
          <p class="muted live-wrap">
            {items()
              .map((value) => timestamp(value, language(), timeZone()))
              .join('\n') || t('noRecentRun')}
          </p>
        )}
      </Show>
      <CheckField label={t('enabled')} checked={enabled()} onChange={setEnabled} />
      <Show when={frequency() === 'once'}>
        <CheckField label={tr('Catch up when read-only', '只读时补跑')} checked={catchUp()} onChange={setCatchUp} />
      </Show>
      <ModelPicker
        label={t('modelOverride')}
        emptyLabel={t('noOverride')}
        selection={modelOverride()}
        onChange={setModelOverride}
      />
    </LiveForm>
  );
}
