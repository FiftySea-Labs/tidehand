import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import type { MobileBotSummary, MobileConversationItem } from '../features/bots/botChatStore';
import type { MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import {
  buildVisibleDeliverySessions,
  filterActiveBotChatSessions,
  isScheduleDeliverySubmittable,
  mergeBotConversations,
  resolveAutoSelectedSessionId,
  resolveHydratedScheduleTarget,
  resolveSavedScheduleSessionId,
  shouldPreserveExistingBoundSession,
} from '../features/schedules/scheduleDelivery';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

type ScheduleFrequency = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'interval' | 'once' | 'cron';

const FREQUENCIES = [
  { id: 'weekdays' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.weekdays' as const },
  { id: 'daily' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.daily' as const },
  { id: 'weekly' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.weekly' as const },
  { id: 'monthly' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.monthly' as const },
  { id: 'hourly' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.hourly' as const },
  { id: 'interval' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.interval' as const },
  { id: 'once' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.once' as const },
  { id: 'cron' as ScheduleFrequency, labelKey: 'mobile.scheduleFreq.cron' as const },
] as const;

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
  onLoadBotSessions?: (botId: string) => Promise<MobileConversationItem[]>;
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
  const [fetchedSessionsByBot, setFetchedSessionsByBot] = useState<Record<string, MobileConversationItem[]>>({});
  const [loadedSessionBots, setLoadedSessionBots] = useState<Record<string, true>>({});
  const [loadingSessionsBotId, setLoadingSessionsBotId] = useState<string | null>(null);
  const [sessionsErrorByBot, setSessionsErrorByBot] = useState<Record<string, string>>({});
  const [sessionRetryNonce, setSessionRetryNonce] = useState(0);
  const [readyInitKey, setReadyInitKey] = useState<string | null>(null);
  const initializedKeyRef = useRef<string | null>(null);
  const userTouchedModeRef = useRef(false);
  const loadedBotsRef = useRef<Set<string>>(new Set());
  const sessionLoadSeqRef = useRef(0);
  const { onLoadBotSessions } = props;

  const creatableBots = useMemo(() => props.bots.filter((b) => !b.archived), [props.bots]);
  const creatableFlows = useMemo(() => props.flows.filter((f) => !f.archived), [props.flows]);

  const expectedInitKey = props.visible
    ? props.rule
      ? `edit:${props.rule.id}`
      : `new:${props.defaultTarget?.mode ?? ''}:${props.defaultTarget?.targetId ?? ''}:${props.defaultSessionId ?? ''}`
    : null;

  useEffect(() => {
    if (!expectedInitKey) {
      initializedKeyRef.current = null;
      userTouchedModeRef.current = false;
      loadedBotsRef.current.clear();
      sessionLoadSeqRef.current += 1;
      setReadyInitKey(null);
      setTargetId('');
      setSessionId('');
      setFetchedSessionsByBot({});
      setLoadedSessionBots({});
      setLoadingSessionsBotId(null);
      setSessionsErrorByBot({});
      return;
    }
    if (initializedKeyRef.current === expectedInitKey) return;
    initializedKeyRef.current = expectedInitKey;
    userTouchedModeRef.current = false;
    setErrorText(null);
    setConfirmDelete(false);
    setPreviewTimes([]);
    const tz = resolveLocalTimeZone();
    if (props.rule) {
      setName(props.rule.name);
      setMode(props.rule.mode ?? 'flow');
      setTargetId(props.rule.targetId ?? '');
      const existingSess = props.rule.sessionId ?? '';
      setDeliveryMode(existingSess ? 'conversation' : 'background');
      setSessionId(existingSess);
      setInstruction(props.rule.instruction ?? '');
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
      const defMode = props.defaultTarget?.mode ?? (creatableFlows.length > 0 ? 'flow' : 'bot');
      const requestedTarget = props.defaultTarget?.targetId;
      const requestedValid =
        requestedTarget &&
        (defMode === 'flow'
          ? creatableFlows.some((f) => f.id === requestedTarget)
          : creatableBots.some((b) => b.id === requestedTarget));
      const defTarget = requestedValid
        ? requestedTarget
        : defMode === 'flow'
          ? (creatableFlows[0]?.id ?? '')
          : (creatableBots[0]?.id ?? '');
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
    setReadyInitKey(expectedInitKey);
  }, [expectedInitKey, props.rule, props.defaultTarget, props.defaultSessionId, creatableBots, creatableFlows]);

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

  const allTargetSessions = useMemo(
    () => mergeBotConversations(props.sessions, fetchedSessionsByBot[targetId], targetId),
    [fetchedSessionsByBot, props.sessions, targetId],
  );
  const activeChatSessions = useMemo(
    () => filterActiveBotChatSessions(allTargetSessions, targetId),
    [allTargetSessions, targetId],
  );
  const isLoadingTargetSessions = loadingSessionsBotId === targetId;
  const targetSessionsError = targetId ? sessionsErrorByBot[targetId] : undefined;
  const targetSessionsLoaded = Boolean(
    targetId &&
      !isLoadingTargetSessions &&
      !targetSessionsError &&
      (loadedSessionBots[targetId] || (!onLoadBotSessions && Array.isArray(props.sessions))),
  );

  const isFormReady = Boolean(expectedInitKey) && readyInitKey === expectedInitKey;

  useEffect(() => {
    if (!isFormReady || isEdit || targetId.trim()) return;
    const hydrated = resolveHydratedScheduleTarget({
      isEdit,
      mode,
      targetId,
      defaultTarget: props.defaultTarget,
      creatableBots,
      creatableFlows,
      allowModeFallback: !userTouchedModeRef.current,
    });
    if (!hydrated) return;
    if (hydrated.mode !== mode) setMode(hydrated.mode);
    setTargetId(hydrated.targetId);
  }, [creatableBots, creatableFlows, isEdit, isFormReady, mode, props.defaultTarget, targetId]);

  useEffect(() => {
    if (!isFormReady || mode !== 'bot' || !targetId || !onLoadBotSessions) {
      setLoadingSessionsBotId(null);
      return;
    }
    if (loadedBotsRef.current.has(targetId)) {
      setLoadingSessionsBotId((prev) => (prev === targetId ? null : prev));
      return;
    }

    let cancelled = false;
    const seq = ++sessionLoadSeqRef.current;
    const botId = targetId;
    setLoadingSessionsBotId(botId);
    setSessionsErrorByBot((prev) => {
      if (!(botId in prev)) return prev;
      const next = { ...prev };
      delete next[botId];
      return next;
    });

    void onLoadBotSessions(botId)
      .then((list) => {
        if (cancelled) return;
        const normalized = Array.isArray(list) ? list : [];
        loadedBotsRef.current.add(botId);
        setLoadedSessionBots((prev) => (prev[botId] ? prev : { ...prev, [botId]: true }));
        setFetchedSessionsByBot((prev) => ({ ...prev, [botId]: normalized }));
        if (sessionLoadSeqRef.current === seq) {
          setLoadingSessionsBotId(null);
        }
      })
      .catch((err) => {
        if (cancelled || sessionLoadSeqRef.current !== seq) return;
        setLoadingSessionsBotId(null);
        setSessionsErrorByBot((prev) => ({
          ...prev,
          [botId]: formatRemoteErrorMessage(err, props.language),
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [isFormReady, mode, onLoadBotSessions, props.language, sessionRetryNonce, targetId]);

  useEffect(() => {
    if (!isFormReady || mode !== 'bot' || deliveryMode !== 'conversation') return;
    if (sessionId.trim()) return;
    const autoSelected = resolveAutoSelectedSessionId(activeChatSessions, sessionId, props.defaultSessionId);
    if (autoSelected) {
      setSessionId(autoSelected);
    }
  }, [activeChatSessions, deliveryMode, isFormReady, mode, props.defaultSessionId, sessionId]);

  const visibleDeliveryOptions = useMemo(
    () =>
      buildVisibleDeliverySessions({
        activeChatSessions,
        allTargetSessions,
        selectedSessionId: sessionId,
        isLoading: isLoadingTargetSessions,
        hasError: Boolean(targetSessionsError),
      }),
    [activeChatSessions, allTargetSessions, isLoadingTargetSessions, sessionId, targetSessionsError],
  );

  const deliverySubmittable = isScheduleDeliverySubmittable({
    mode,
    deliveryMode,
    sessionId,
    targetId,
    activeChatSessions,
    isEdit,
    existingRule: props.rule,
    sessionsLoaded: targetSessionsLoaded,
    hasSessionsError: Boolean(targetSessionsError),
  });

  const canSubmit =
    name.trim().length > 0 &&
    targetId.trim().length > 0 &&
    (mode === 'flow' || instruction.trim().length > 0 || isEdit) &&
    deliverySubmittable &&
    !busy;

  async function handleSave() {
    if (!canSubmit) return;
    setBusy(true);
    setErrorText(null);
    try {
      const validSessionId = resolveSavedScheduleSessionId({
        mode,
        deliveryMode,
        sessionId,
        targetId,
        activeChatSessions,
        isEdit,
        existingRule: props.rule,
        sessionsLoaded: targetSessionsLoaded,
        hasSessionsError: Boolean(targetSessionsError),
      });
      const payload: Record<string, unknown> = {
        ...(props.rule ? { id: props.rule.id, expectedVersion: props.rule.version } : {}),
        name: name.trim(),
        owner: { kind: mode, id: targetId },
        mode,
        targetId,
        enabled: props.rule ? props.rule.enabled : true,
        ...(mode === 'bot'
          ? {
              instruction: instruction.trim() || props.rule?.instruction?.trim() || name.trim(),
              sessionId: validSessionId,
            }
          : { input: props.rule?.input ?? {} }),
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

  const targets = mode === 'flow' ? creatableFlows : creatableBots;

  function selectModeAndTarget(nextMode: 'bot' | 'flow', nextTargetId: string) {
    userTouchedModeRef.current = true;
    setMode(nextMode);
    setTargetId(nextTargetId);
    if (nextMode !== 'bot') {
      setDeliveryMode('background');
      setSessionId('');
      return;
    }
    const nextAll = mergeBotConversations(props.sessions, fetchedSessionsByBot[nextTargetId], nextTargetId);
    const nextActive = filterActiveBotChatSessions(nextAll, nextTargetId);
    if (deliveryMode === 'conversation') {
      if (!nextActive.some((s) => s.id === sessionId)) {
        setSessionId(resolveAutoSelectedSessionId(nextActive, '', props.defaultSessionId));
      }
    } else if (sessionId && !nextActive.some((s) => s.id === sessionId)) {
      setSessionId('');
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {isEdit
            ? tMobile(props.language, 'mobile.flows.editSchedule')
            : tMobile(props.language, 'mobile.flows.newSchedule')}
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
              ['workdays9', tMobile(props.language, 'mobile.flows.weekdays0900')],
              ['fri16', tMobile(props.language, 'mobile.flows.fri1600')],
              ['every2h', tMobile(props.language, 'mobile.flows.every2h')],
              ['month1', tMobile(props.language, 'mobile.flows.1stOfMonth')],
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
            {tMobile(props.language, 'mobile.flows.scheduleName')}
          </Text>
          <TextInput
            maxLength={160}
            value={name}
            onChangeText={setName}
            placeholder={tMobile(props.language, 'mobile.flows.eGMorningBriefing')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
            ]}
          />
        </View>

        {/* Target mode + target picker (or read-only target identity in edit mode) */}
        {isEdit ? (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.scheduleExecutor')}
            </Text>
            <View
              testID="scheduleEditor.readonlyTarget"
              style={[
                styles.readonlyTargetCard,
                { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
              ]}
            >
              {mode === 'bot'
                ? (() => {
                    const boundBot = props.bots.find((b) => b.id === targetId);
                    return boundBot ? (
                      <MobileBotAvatar bot={boundBot} size={24} state="idle" cutoutColor={theme.colors.quiet} />
                    ) : (
                      <Reicon name="bots" color={theme.colors.muted} size={16} boxSize={24} />
                    );
                  })()
                : (() => {
                    const boundFlow = props.flows.find((f) => f.id === targetId);
                    return boundFlow ? (
                      <MobileFlowAvatar flow={boundFlow} size={24} state="idle" cutoutColor={theme.colors.quiet} />
                    ) : (
                      <Reicon name="flows" color={theme.colors.muted} size={16} boxSize={24} />
                    );
                  })()}
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
                {`${tMobile(
                  props.language,
                  mode === 'bot' ? 'mobile.flows.scheduleFilterBot' : 'mobile.flows.scheduleFilterFlow',
                )} · ${
                  (mode === 'bot'
                    ? props.bots.find((b) => b.id === targetId)?.name
                    : props.flows.find((f) => f.id === targetId)?.name) ?? targetId
                }`}
              </Text>
            </View>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.target')}
            </Text>
            <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
              {(
                [
                  ['flow', tMobile(props.language, 'mobile.flows.flow')],
                  ['bot', tMobile(props.language, 'domain.nav.bot')],
                ] as const
              ).map(([m, label]) => {
                const active = mode === m;
                return (
                  <Pressable
                    key={m}
                    onPress={() => {
                      selectModeAndTarget(
                        m,
                        m === 'flow' ? (creatableFlows[0]?.id ?? '') : (creatableBots[0]?.id ?? ''),
                      );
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
                      styles.targetChip,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    {mode === 'bot' ? (
                      <MobileBotAvatar
                        bot={item as MobileBotSummary}
                        size={18}
                        state="idle"
                        cutoutColor={active ? theme.colors.selected : theme.colors.quiet}
                      />
                    ) : (
                      <MobileFlowAvatar
                        flow={item as MobileFlowSummary}
                        size={18}
                        state="idle"
                        cutoutColor={active ? theme.colors.selected : theme.colors.quiet}
                      />
                    )}
                    <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12.5 }}>
                      {item.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}

        {mode === 'bot' ? (
          <View style={{ gap: 10 }}>
            {targetId ? (
              <View style={{ gap: 8 }} testID="scheduleEditor.resultDeliverySection">
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.resultDelivery')}
                </Text>
                <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
                  {(
                    [
                      ['conversation', tMobile(props.language, 'mobile.flows.conversation')],
                      ['background', tMobile(props.language, 'mobile.flows.background')],
                    ] as const
                  ).map(([dm, label]) => {
                    const active = deliveryMode === dm;
                    return (
                      <Pressable
                        key={dm}
                        testID={`scheduleEditor.delivery.${dm}`}
                        onPress={() => {
                          setDeliveryMode(dm);
                          if (
                            dm === 'conversation' &&
                            !activeChatSessions.some((s) => s.id === sessionId) &&
                            !shouldPreserveExistingBoundSession({
                              isEdit,
                              existingRule: props.rule,
                              targetId,
                              sessionId,
                              sessionsLoaded: targetSessionsLoaded,
                              hasSessionsError: Boolean(targetSessionsError),
                            })
                          ) {
                            setSessionId(resolveAutoSelectedSessionId(activeChatSessions, '', props.defaultSessionId));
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
                  <View style={{ gap: 8 }} testID="scheduleEditor.targetConversationSection">
                    <View style={styles.rowBetween}>
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                        {tMobile(props.language, 'mobile.flows.targetConversation')}
                      </Text>
                      {isLoadingTargetSessions && visibleDeliveryOptions.length > 0 ? (
                        <ActivityIndicator size="small" color={theme.colors.muted} />
                      ) : null}
                    </View>

                    {isLoadingTargetSessions && visibleDeliveryOptions.length === 0 ? (
                      <View style={styles.inlineStatusRow} testID="scheduleEditor.sessionsLoading">
                        <ActivityIndicator size="small" color={theme.colors.accent} />
                        <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                          {tMobile(props.language, 'mobile.flows.loadingConversations')}
                        </Text>
                      </View>
                    ) : visibleDeliveryOptions.length > 0 ? (
                      <View style={styles.chipRow}>
                        {visibleDeliveryOptions.map((opt) => {
                          const active = sessionId === opt.id;
                          const isWarningChip = opt.kind === 'unavailable' || opt.kind === 'archived_or_other';
                          const chipLabel =
                            opt.kind === 'archived_or_other'
                              ? opt.title
                                ? `${opt.title} · ${tMobile(props.language, 'mobile.flows.unavailableConversation')}`
                                : tMobile(props.language, 'mobile.flows.unavailableConversation')
                              : opt.title ||
                                (opt.kind === 'pending'
                                  ? tMobile(props.language, 'mobile.flows.currentBoundConversation')
                                  : tMobile(props.language, 'mobile.flows.unavailableConversation'));
                          const chipBg = isWarningChip
                            ? active
                              ? theme.colors.warningBg
                              : theme.colors.quiet
                            : active
                              ? theme.colors.selected
                              : theme.colors.quiet;
                          const chipBorder = isWarningChip
                            ? active
                              ? theme.colors.warning
                              : theme.colors.border
                            : active
                              ? theme.colors.accent
                              : 'transparent';
                          const chipTextColor = isWarningChip
                            ? active
                              ? theme.colors.warningFg
                              : theme.colors.muted
                            : active
                              ? theme.colors.accent
                              : theme.colors.text;
                          return (
                            <Pressable
                              key={opt.id}
                              onPress={() => setSessionId(opt.id)}
                              style={[
                                styles.chip,
                                {
                                  backgroundColor: chipBg,
                                  borderColor: chipBorder,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  color: chipTextColor,
                                  fontSize: 12,
                                }}
                                numberOfLines={1}
                              >
                                {chipLabel}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : !targetSessionsError ? (
                      <Text
                        style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }}
                        testID="scheduleEditor.sessionsEmptyHint"
                      >
                        {tMobile(props.language, 'mobile.flows.noActiveConversationYet')}
                      </Text>
                    ) : null}

                    {targetSessionsError ? (
                      <View style={styles.inlineStatusRow} testID="scheduleEditor.sessionsErrorRow">
                        <Text style={{ color: theme.colors.dangerFg, fontSize: 12, flex: 1 }}>
                          {targetSessionsError}
                        </Text>
                        {onLoadBotSessions ? (
                          <Pressable
                            onPress={() => {
                              loadedBotsRef.current.delete(targetId);
                              setLoadedSessionBots((prev) => {
                                if (!(targetId in prev)) return prev;
                                const next = { ...prev };
                                delete next[targetId];
                                return next;
                              });
                              setSessionRetryNonce((n) => n + 1);
                            }}
                            hitSlop={8}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                              {tMobile(props.language, 'common.action.retry')}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.promptSentToBot')}
              </Text>
              <TextInput
                multiline
                value={instruction}
                onChangeText={setInstruction}
                placeholder={tMobile(props.language, 'mobile.flows.eGSummarizePendingWork')}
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
            {tMobile(props.language, 'mobile.flows.frequency')}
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
                    {tMobile(props.language, f.labelKey)}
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
                {tMobile(props.language, 'mobile.flows.timeHhMm')}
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
                {tMobile(props.language, 'mobile.flows.weekday0Sun6Sat')}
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
                {tMobile(props.language, 'mobile.flows.dayOfMonth131')}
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
                {tMobile(props.language, 'mobile.flows.minuteOfHour059')}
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
                {tMobile(props.language, 'mobile.flows.intervalMinutes5')}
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
                {tMobile(props.language, 'mobile.flows.dateYyyyMmDd')}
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
                {tMobile(props.language, 'mobile.flows.5FieldCronExpression')}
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
                {tMobile(props.language, 'mobile.flows.preview4')}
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
                ? tMobile(props.language, 'mobile.flows.saveSchedule')
                : tMobile(props.language, 'mobile.flows.createSchedule')}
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
                ? tMobile(props.language, 'mobile.flows.tapAgainToConfirmDelete')
                : tMobile(props.language, 'mobile.flows.deleteSchedule')}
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
    backgroundColor: MOBILE_OVERLAY_COLORS.scrim,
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
  targetChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  readonlyTargetCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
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
  inlineStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 4,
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
