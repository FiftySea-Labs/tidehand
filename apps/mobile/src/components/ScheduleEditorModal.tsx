import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import type { MobileBotSummary, MobileConversationItem } from '../features/bots/botChatStore';
import type { MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

type ScheduleFrequency = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'interval' | 'once' | 'cron';

const FREQUENCIES: Array<{ id: ScheduleFrequency; zh: string; en: string }> = [
  { id: 'weekdays', zh: '工作日', en: 'Weekdays' },
  { id: 'daily', zh: '每天', en: 'Daily' },
  { id: 'weekly', zh: '每周', en: 'Weekly' },
  { id: 'monthly', zh: '每月', en: 'Monthly' },
  { id: 'hourly', zh: '每小时', en: 'Hourly' },
  { id: 'interval', zh: '固定间隔', en: 'Interval' },
  { id: 'once', zh: '仅一次', en: 'Once' },
  { id: 'cron', zh: 'Cron', en: 'Cron' },
];

function resolveLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

/**
 * Full-lifecycle Mobile Schedule editor (`schedules.preview`, `remote.scheduleSave`,
 * `remote.scheduleDelete`) aligned with Desktop `ScheduleEditor.tsx`.
 */
export function ScheduleEditorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  rule?: MobileScheduleSummary | null;
  bots: readonly MobileBotSummary[];
  flows: readonly MobileFlowSummary[];
  sessions?: readonly MobileConversationItem[];
  defaultSessionId?: string;
  defaultTarget?: { mode: 'bot' | 'flow'; targetId: string };
  onPreview: (timing: Record<string, unknown>) => Promise<{ nextAt?: number; next: number[] }>;
  onSave: (input: Record<string, unknown>) => Promise<MobileScheduleSummary | undefined>;
  onDelete?: (id: string, expectedVersion: number) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const isEdit = Boolean(props.rule);
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'bot' | 'flow'>('flow');
  const [targetId, setTargetId] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<'conversation' | 'background'>('background');
  const [sessionId, setSessionId] = useState('');
  const [instruction, setInstruction] = useState('');
  const [frequency, setFrequency] = useState<ScheduleFrequency>('weekdays');
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState('1');
  const [dayOfMonth, setDayOfMonth] = useState('1');
  const [minute, setMinute] = useState('0');
  const [intervalMinutes, setIntervalMinutes] = useState('120');
  const [date, setDate] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5');
  const [timeZone, setTimeZone] = useState(resolveLocalTimeZone);
  const [previewTimes, setPreviewTimes] = useState<number[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setErrorText(null);
    setConfirmDelete(false);
    setPreviewTimes([]);
    const tz = resolveLocalTimeZone();
    if (props.rule) {
      setName(props.rule.name);
      setMode(props.rule.mode ?? 'flow');
      setTargetId(props.rule.targetId ?? '');
      const existingSess = (props.rule as { sessionId?: string }).sessionId ?? '';
      setDeliveryMode(existingSess ? 'conversation' : 'background');
      setSessionId(existingSess);
      setInstruction('');
      setFrequency((props.rule.frequency as ScheduleFrequency) || 'daily');
      setTime(props.rule.time ?? '09:00');
      setWeekday(String(props.rule.weekday ?? 1));
      setDayOfMonth(String(props.rule.dayOfMonth ?? 1));
      setMinute(String(props.rule.minute ?? 0));
      setIntervalMinutes(String(props.rule.intervalMinutes ?? 120));
      setDate(props.rule.date ?? '');
      setCronExpr(props.rule.cronExpr ?? '0 9 * * 1-5');
      setTimeZone(props.rule.timeZone ?? tz);
    } else {
      const defMode = props.defaultTarget?.mode ?? (props.flows.length > 0 ? 'flow' : 'bot');
      const defTarget =
        props.defaultTarget?.targetId ?? (defMode === 'flow' ? (props.flows[0]?.id ?? '') : (props.bots[0]?.id ?? ''));
      const defSess = defMode === 'bot' ? (props.defaultSessionId ?? '') : '';
      setName('');
      setMode(defMode);
      setTargetId(defTarget);
      setDeliveryMode(defSess ? 'conversation' : 'background');
      setSessionId(defSess);
      setInstruction('');
      setFrequency('weekdays');
      setTime('09:00');
      setWeekday('1');
      setDayOfMonth('1');
      setMinute('0');
      setIntervalMinutes('120');
      setDate(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
      setCronExpr('0 9 * * 1-5');
      setTimeZone(tz);
    }
  }, [props.visible, props.rule, props.defaultTarget, props.bots, props.flows]);

  const timingPayload = useMemo(() => {
    const out: Record<string, unknown> = { frequency, timeZone };
    if (
      frequency === 'daily' ||
      frequency === 'weekdays' ||
      frequency === 'weekly' ||
      frequency === 'monthly' ||
      frequency === 'once'
    ) {
      out.time = time.trim() || '09:00';
    }
    if (frequency === 'weekly') out.weekday = Number(weekday) || 1;
    if (frequency === 'monthly') out.dayOfMonth = Number(dayOfMonth) || 1;
    if (frequency === 'hourly') out.minute = Number(minute) || 0;
    if (frequency === 'interval') out.intervalMinutes = Math.max(5, Number(intervalMinutes) || 60);
    if (frequency === 'once') out.date = date.trim();
    if (frequency === 'cron') out.cronExpr = cronExpr.trim();
    return out;
  }, [cronExpr, date, dayOfMonth, frequency, intervalMinutes, minute, time, timeZone, weekday]);

  const humanSummary = useMemo(
    () =>
      formatRemoteScheduleHuman(
        {
          id: props.rule?.id ?? '',
          version: props.rule?.version ?? 1,
          name: name || '',
          enabled: true,
          frequency,
          ...timingPayload,
        } as unknown as MobileScheduleSummary,
        props.language,
      ),
    [props.rule?.id, props.rule?.version, name, frequency, timingPayload, props.language],
  );

  function applyQuickPreset(preset: 'workdays9' | 'fri16' | 'every2h' | 'month1') {
    if (preset === 'workdays9') {
      setFrequency('weekdays');
      setTime('09:00');
    } else if (preset === 'fri16') {
      setFrequency('weekly');
      setWeekday('5');
      setTime('16:00');
    } else if (preset === 'every2h') {
      setFrequency('interval');
      setIntervalMinutes('120');
    } else {
      setFrequency('monthly');
      setDayOfMonth('1');
      setTime('09:00');
    }
    setPreviewTimes([]);
  }

  async function handlePreview() {
    setErrorText(null);
    try {
      const res = await props.onPreview(timingPayload);
      setPreviewTimes(res.next);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    }
  }

  const canSubmit =
    name.trim().length > 0 &&
    targetId.trim().length > 0 &&
    (mode === 'flow' || instruction.trim().length > 0 || isEdit) &&
    !busy;

  async function handleSave() {
    if (!canSubmit) return;
    setBusy(true);
    setErrorText(null);
    try {
      const existingRuleSessionId = (props.rule as { sessionId?: string } | null | undefined)?.sessionId;
      const keepExistingSession =
        isEdit &&
        Boolean(existingRuleSessionId) &&
        sessionId === existingRuleSessionId &&
        targetId === props.rule?.targetId &&
        targetChatSessions.length === 0;
      const validSessionId =
        mode === 'bot' &&
        deliveryMode === 'conversation' &&
        (targetChatSessions.some((s) => s.id === sessionId) || keepExistingSession)
          ? sessionId
          : undefined;
      const payload: Record<string, unknown> = {
        ...(props.rule ? { id: props.rule.id, expectedVersion: props.rule.version } : {}),
        name: name.trim(),
        owner: { kind: mode, id: targetId },
        mode,
        targetId,
        enabled: props.rule ? props.rule.enabled : true,
        ...(mode === 'bot'
          ? {
              instruction: instruction.trim() || name.trim(),
              sessionId: validSessionId,
            }
          : { input: {} }),
        ...timingPayload,
      };
      await props.onSave(payload);
      props.onClose();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!props.rule || !props.onDelete || busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await props.onDelete(props.rule.id, props.rule.version);
      props.onClose();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  const targets = mode === 'flow' ? props.flows : props.bots;
  const targetChatSessions = useMemo(
    () =>
      (props.sessions ?? []).filter((s) => s.botId === targetId && !s.archived && (!s.purpose || s.purpose === 'chat')),
    [props.sessions, targetId],
  );

  function selectModeAndTarget(nextMode: 'bot' | 'flow', nextTargetId: string) {
    setMode(nextMode);
    setTargetId(nextTargetId);
    if (nextMode !== 'bot') {
      setDeliveryMode('background');
      setSessionId('');
      return;
    }
    const matching = (props.sessions ?? []).filter(
      (s) => s.botId === nextTargetId && !s.archived && (!s.purpose || s.purpose === 'chat'),
    );
    if (matching.length === 0) {
      setDeliveryMode('background');
      setSessionId('');
    } else if (!matching.some((s) => s.id === sessionId)) {
      const nextDefault =
        props.defaultSessionId && matching.some((s) => s.id === props.defaultSessionId)
          ? props.defaultSessionId
          : matching[0]!.id;
      setSessionId(deliveryMode === 'conversation' ? nextDefault : '');
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {isEdit
            ? props.language === 'zh-CN'
              ? '编辑定时'
              : 'Edit schedule'
            : props.language === 'zh-CN'
              ? '新建定时'
              : 'New schedule'}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={{ padding: 16, gap: 15 }} style={{ maxHeight: 560 }}>
        {/* Quick presets */}
        <View style={styles.chipRow}>
          {(
            [
              ['workdays9', props.language === 'zh-CN' ? '工作日 09:00' : 'Weekdays 09:00'],
              ['fri16', props.language === 'zh-CN' ? '周五 16:00' : 'Fri 16:00'],
              ['every2h', props.language === 'zh-CN' ? '每 2 小时' : 'Every 2h'],
              ['month1', props.language === 'zh-CN' ? '每月 1 日' : '1st of month'],
            ] as const
          ).map(([id, label]) => (
            <Pressable
              key={id}
              onPress={() => applyQuickPreset(id)}
              style={[styles.chip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12 }}>{label}</Text>
            </Pressable>
          ))}
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {props.language === 'zh-CN' ? '定时名称 *' : 'Schedule name *'}
          </Text>
          <TextInput
            maxLength={160}
            value={name}
            onChangeText={setName}
            placeholder={props.language === 'zh-CN' ? '例如：晨间简报推送' : 'e.g. Morning briefing'}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
            ]}
          />
        </View>

        {/* Target mode + target picker */}
        {!isEdit ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {props.language === 'zh-CN' ? '执行对象' : 'Target'}
            </Text>
            <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
              {(
                [
                  ['flow', props.language === 'zh-CN' ? '流程' : 'Flow'],
                  ['bot', props.language === 'zh-CN' ? '助手' : 'BOT'],
                ] as const
              ).map(([m, label]) => {
                const active = mode === m;
                return (
                  <Pressable
                    key={m}
                    onPress={() => {
                      selectModeAndTarget(m, m === 'flow' ? (props.flows[0]?.id ?? '') : (props.bots[0]?.id ?? ''));
                    }}
                    style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.text : theme.colors.muted,
                        fontSize: 13,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.chipRow}>
              {targets.map((item) => {
                const active = targetId === item.id;
                return (
                  <Pressable
                    key={item.id}
                    onPress={() => selectModeAndTarget(mode, item.id)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12.5 }}>
                      {item.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {mode === 'bot' ? (
          <View style={{ gap: 10 }}>
            {targetChatSessions.length > 0 ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {props.language === 'zh-CN' ? '结果去向' : 'Result delivery'}
                </Text>
                <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
                  {(
                    [
                      ['conversation', props.language === 'zh-CN' ? '发到指定对话' : 'Conversation'],
                      ['background', props.language === 'zh-CN' ? '独立后台运行' : 'Background'],
                    ] as const
                  ).map(([dm, label]) => {
                    const active = deliveryMode === dm;
                    return (
                      <Pressable
                        key={dm}
                        onPress={() => {
                          setDeliveryMode(dm);
                          if (dm === 'conversation' && !targetChatSessions.some((s) => s.id === sessionId)) {
                            const nextDefault =
                              props.defaultSessionId && targetChatSessions.some((s) => s.id === props.defaultSessionId)
                                ? props.defaultSessionId
                                : (targetChatSessions[0]?.id ?? '');
                            setSessionId(nextDefault);
                          }
                        }}
                        style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.text : theme.colors.muted,
                            fontSize: 13,
                            fontWeight: active ? '600' : '500',
                          }}
                        >
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                {deliveryMode === 'conversation' ? (
                  <View style={styles.chipRow}>
                    {targetChatSessions.slice(0, 8).map((sess) => {
                      const active = sessionId === sess.id;
                      return (
                        <Pressable
                          key={sess.id}
                          onPress={() => setSessionId(sess.id)}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                              borderColor: active ? theme.colors.accent : 'transparent',
                            },
                          ]}
                        >
                          <Text
                            style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12 }}
                            numberOfLines={1}
                          >
                            {sess.title}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '触发时发送给助手的指令 *' : 'Prompt sent to BOT *'}
              </Text>
              <TextInput
                multiline
                value={instruction}
                onChangeText={setInstruction}
                placeholder={
                  props.language === 'zh-CN' ? '例如：汇总昨日待办并给出今日优先级' : 'e.g. Summarize pending work'
                }
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    minHeight: 72,
                    textAlignVertical: 'top',
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          </View>
        ) : null}

        {/* Frequency */}
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {props.language === 'zh-CN' ? '触发频率' : 'Frequency'}
          </Text>
          <View style={styles.chipRow}>
            {FREQUENCIES.map((f) => {
              const active = frequency === f.id;
              return (
                <Pressable
                  key={f.id}
                  onPress={() => {
                    setFrequency(f.id);
                    setPreviewTimes([]);
                  }}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : 'transparent',
                    },
                  ]}
                >
                  <Text style={{ color: active ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}>
                    {props.language === 'zh-CN' ? f.zh : f.en}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Timing fields per frequency */}
        <View style={{ gap: 10 }}>
          {frequency === 'daily' ||
          frequency === 'weekdays' ||
          frequency === 'weekly' ||
          frequency === 'monthly' ||
          frequency === 'once' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '时间 (HH:MM)' : 'Time (HH:MM)'}
              </Text>
              <TextInput
                value={time}
                onChangeText={setTime}
                placeholder="09:00"
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {frequency === 'weekly' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '星期（0=周日, 1=周一 … 6=周六）' : 'Weekday (0=Sun … 6=Sat)'}
              </Text>
              <TextInput
                value={weekday}
                onChangeText={setWeekday}
                keyboardType="numeric"
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {frequency === 'monthly' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '每月第几天 (1-31)' : 'Day of month (1-31)'}
              </Text>
              <TextInput
                value={dayOfMonth}
                onChangeText={setDayOfMonth}
                keyboardType="numeric"
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {frequency === 'hourly' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '每小时第几分钟 (0-59)' : 'Minute of hour (0-59)'}
              </Text>
              <TextInput
                value={minute}
                onChangeText={setMinute}
                keyboardType="numeric"
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {frequency === 'interval' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '间隔分钟数（≥5）' : 'Interval minutes (≥5)'}
              </Text>
              <TextInput
                value={intervalMinutes}
                onChangeText={setIntervalMinutes}
                keyboardType="numeric"
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {frequency === 'once' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '日期 (YYYY-MM-DD)' : 'Date (YYYY-MM-DD)'}
              </Text>
              <TextInput
                value={date}
                onChangeText={setDate}
                placeholder="2026-12-01"
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}

          {frequency === 'cron' ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {props.language === 'zh-CN' ? '5 段 Cron 表达式' : '5-field Cron expression'}
              </Text>
              <TextInput
                value={cronExpr}
                onChangeText={setCronExpr}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="0 9 * * 1-5"
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    fontFamily: theme.typography.fontMono,
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>
          ) : null}
        </View>

        {/* Human summary + Preview next 4 runs */}
        <View style={[styles.previewBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500', flex: 1 }}>
              {humanSummary} ({timeZone})
            </Text>
            <Pressable onPress={() => void handlePreview()} hitSlop={8}>
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '预览 4 次' : 'Preview 4×'}
              </Text>
            </Pressable>
          </View>
          {previewTimes.length > 0 ? (
            <View style={{ gap: 3, marginTop: 6 }}>
              {previewTimes.map((ts, idx) => (
                <Text key={ts} style={{ color: theme.colors.muted, fontSize: 12 }}>
                  {idx + 1}. {new Date(ts).toLocaleString()}
                </Text>
              ))}
            </View>
          ) : null}
        </View>

        <Pressable
          disabled={!canSubmit}
          onPress={() => void handleSave()}
          style={[styles.primaryBtn, { backgroundColor: theme.colors.action, opacity: canSubmit ? 1 : 0.45 }]}
          testID="scheduleEditor.submitButton"
        >
          <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
            {busy
              ? '…'
              : isEdit
                ? props.language === 'zh-CN'
                  ? '保存定时'
                  : 'Save schedule'
                : props.language === 'zh-CN'
                  ? '创建定时'
                  : 'Create schedule'}
          </Text>
        </Pressable>

        {isEdit && props.onDelete ? (
          <Pressable
            disabled={busy}
            onPress={() => void handleDelete()}
            style={[styles.dangerBtn, { backgroundColor: theme.colors.dangerBg }]}
          >
            <Text style={{ color: theme.colors.dangerFg, fontSize: 14, fontWeight: '600' }}>
              {confirmDelete
                ? props.language === 'zh-CN'
                  ? '再次点击确认删除此定时'
                  : 'Tap again to confirm delete'
                : props.language === 'zh-CN'
                  ? '删除此定时'
                  : 'Delete schedule'}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  errorBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  segTrack: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 999,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  primaryBtn: {
    borderRadius: 999,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dangerBtn: {
    borderRadius: 999,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
