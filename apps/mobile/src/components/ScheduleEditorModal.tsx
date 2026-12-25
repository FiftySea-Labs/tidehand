import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileBotSummary, MobileConversationItem, MobileModelCatalog } from '../features/bots/botChatStore';
import { resolveEffectiveModelSelection } from '../features/bots/modelSelection';
import {
  buildInitialFlowInputValues,
  type MobileFlowInputField,
  type MobileFlowSummary,
  type MobileScheduleSummary,
} from '../features/flows/flowStore';
import { pickAndUploadFlowInputFile } from '../features/media/pickAndUploadFlowInput';
import {
  prepareScheduleFlowInputPayload,
  sanitizeFallbackScheduleInput,
} from '../features/schedules/scheduleReadiness';
import {
  buildVisibleDeliverySessions,
  filterActiveBotChatSessions,
  isAutoCreateScheduleSession,
  isScheduleDeliverySubmittable,
  mergeBotConversations,
  resolveAutoSelectedSessionId,
  resolveHydratedScheduleTarget,
  resolveSavedScheduleDelivery,
  shouldPreserveExistingBoundSession,
} from '../features/schedules/scheduleDelivery';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { createModalTransitionController } from '../features/ui/modalTransition';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { InlineModelPickerContent } from './BotModals';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';
import { FlowInputFieldsEditor } from './FlowInputFieldsEditor';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { MobileScheduleReadinessBanner } from './schedules/MobileScheduleReadinessBanner';
import { ScheduleDeliverySection } from './schedules/ScheduleDeliverySection';
import {
  resolveLocalTimeZone,
  ScheduleExternalDeliverySection,
  useScheduleExternalDelivery,
} from './schedules/ScheduleExternalDeliverySection';
import { ScheduleTimingFields, type ScheduleFrequency } from './schedules/ScheduleTimingFields';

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

/**
 * Full-lifecycle Mobile Schedule editor (`schedules.preview`, `remote.scheduleSave`,
 * `remote.scheduleDelete`) aligned with Desktop `ScheduleEditor.tsx`.
 */
export function ScheduleEditorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  rule?: MobileScheduleSummary | null;
  duplicateFrom?: MobileScheduleSummary | null;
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
  const { listModels, listChannels, uploadAttachment } = useRemoteActions();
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
  const [endAtText, setEndAtText] = useState('');
  const [maxRunsText, setMaxRunsText] = useState('');
  const [catchUp, setCatchUp] = useState(false);
  const [silentByDefault, setSilentByDefault] = useState(false);
  const [modelOverride, setModelOverride] = useState<Record<string, unknown> | undefined>(undefined);
  const [modelCatalog, setModelCatalog] = useState<MobileModelCatalog | null>(null);
  const [subView, setSubView] = useState<'form' | 'model'>('form');
  const [flowInputs, setFlowInputs] = useState<Record<string, unknown>>({});
  const [flowInputErrors, setFlowInputErrors] = useState<Record<string, string>>({});
  const [uploadingFieldName, setUploadingFieldName] = useState<string | null>(null);
  const [uploadedNamesByField, setUploadedNamesByField] = useState<Record<string, { id: string; name: string }[]>>({});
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
  const navTransitionRef = useRef(createModalTransitionController());
  const { onLoadBotSessions } = props;

  useEffect(() => {
    const controller = navTransitionRef.current;
    return () => controller.cancel();
  }, []);

  const creatableBots = useMemo(() => props.bots.filter((b) => !b.archived), [props.bots]);
  const creatableFlows = useMemo(() => props.flows.filter((f) => !f.archived), [props.flows]);

  const expectedInitKey = props.visible
    ? props.rule
      ? `edit:${props.rule.id}`
      : props.duplicateFrom
        ? `dup:${props.duplicateFrom.id}`
        : `new:${props.defaultTarget?.mode ?? ''}:${props.defaultTarget?.targetId ?? ''}:${props.defaultSessionId ?? ''}`
    : null;

  useEffect(() => {
    if (!expectedInitKey) {
      initializedKeyRef.current = null;
      userTouchedModeRef.current = false;
      loadedBotsRef.current.clear();
      sessionLoadSeqRef.current += 1;
      setReadyInitKey(null);
      setSubView('form');
      setTargetId('');
      setSessionId('');
      setUploadedNamesByField({});
      setUploadingFieldName(null);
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
    setSubView('form');
    setUploadedNamesByField({});
    setUploadingFieldName(null);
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
      if (typeof props.rule.endAt === 'number' && Number.isFinite(props.rule.endAt)) {
        const d = new Date(props.rule.endAt);
        const pad = (n: number) => String(n).padStart(2, '0');
        setEndAtText(
          `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
        );
      } else {
        setEndAtText('');
      }
      setMaxRunsText(typeof props.rule.maxRuns === 'number' ? String(props.rule.maxRuns) : '');
      setCatchUp(props.rule.catchUp === true);
      setSilentByDefault(props.rule.silentByDefault === true);
      setModelOverride(props.rule.modelOverride);
      const boundFlow = props.flows.find((f) => f.id === props.rule?.targetId);
      setFlowInputs({
        ...buildInitialFlowInputValues(boundFlow?.inputFields ?? []),
        ...(props.rule.input ?? {}),
      });
      setFlowInputErrors({});
    } else {
      const dup = props.duplicateFrom;
      const defMode = dup
        ? (dup.mode ?? (dup.owner?.kind === 'bot' ? 'bot' : 'flow'))
        : (props.defaultTarget?.mode ?? (creatableFlows.length > 0 ? 'flow' : 'bot'));
      const requestedTarget = dup ? (dup.targetId ?? dup.owner?.id) : props.defaultTarget?.targetId;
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
      const defSess = defMode === 'bot' ? (dup?.sessionId ?? props.defaultSessionId ?? '') : '';
      setName(dup ? `${dup.name}${tMobile(props.language, 'mobile.flows.scheduleDuplicateSuffix')}` : '');
      setMode(defMode);
      setTargetId(defTarget);
      setDeliveryMode(defSess ? 'conversation' : 'background');
      setSessionId(defSess);
      setInstruction(dup?.instruction ?? '');
      setFrequency((dup?.frequency as ScheduleFrequency) || 'weekdays');
      setTime(dup?.time ?? '09:00');
      setWeekday(String(dup?.weekday ?? 1));
      setDayOfMonth(String(dup?.dayOfMonth ?? 1));
      setMinute(String(dup?.minute ?? 0));
      setIntervalMinutes(String(dup?.intervalMinutes ?? 120));
      setDate(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
      setCronExpr(dup?.cronExpr ?? '0 9 * * 1-5');
      setTimeZone(dup?.timeZone ?? tz);
      setEndAtText('');
      setMaxRunsText(typeof dup?.maxRuns === 'number' ? String(dup.maxRuns) : '');
      setCatchUp(dup?.catchUp === true);
      setSilentByDefault(dup?.silentByDefault === true);
      setModelOverride(dup?.modelOverride);
      const defFlow = defMode === 'flow' ? creatableFlows.find((f) => f.id === defTarget) : undefined;
      setFlowInputs({
        ...buildInitialFlowInputValues(defFlow?.inputFields ?? []),
        ...(dup?.input ?? {}),
      });
      setFlowInputErrors({});
    }
    setReadyInitKey(expectedInitKey);
  }, [
    expectedInitKey,
    props.rule,
    props.duplicateFrom,
    props.defaultTarget,
    props.defaultSessionId,
    props.language,
    creatableBots,
    creatableFlows,
  ]);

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
    if (frequency !== 'once') {
      const cleanEnd = endAtText.trim();
      if (cleanEnd) {
        const parsed = Date.parse(cleanEnd.replace(' ', 'T'));
        if (Number.isFinite(parsed) && parsed > 0) out.endAt = parsed;
      } else if (props.rule?.endAt !== undefined) {
        out.endAt = null;
      }
      const cleanMax = maxRunsText.trim();
      if (cleanMax) {
        const parsedMax = Number.parseInt(cleanMax, 10);
        if (Number.isInteger(parsedMax) && parsedMax > 0) out.maxRuns = parsedMax;
      } else if (props.rule?.maxRuns !== undefined) {
        out.maxRuns = null;
      }
    }
    return out;
  }, [
    cronExpr,
    date,
    dayOfMonth,
    endAtText,
    frequency,
    intervalMinutes,
    maxRunsText,
    minute,
    props.rule?.endAt,
    props.rule?.maxRuns,
    time,
    timeZone,
    weekday,
  ]);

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
  const externalDelivery = useScheduleExternalDelivery(props.visible, listChannels, {
    ruleId: props.rule?.id,
    ruleChannelDelivery: props.rule?.channelDelivery,
    mode,
    deliveryMode,
    sessionId,
    sessions: allTargetSessions,
  });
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
    const autoSelected = resolveAutoSelectedSessionId(activeChatSessions, sessionId, props.defaultSessionId, {
      sessionsLoaded: targetSessionsLoaded,
      hasSessionsError: Boolean(targetSessionsError),
      replaceUnavailableWhenEmpty: true,
    });
    if (autoSelected && autoSelected !== sessionId) {
      setSessionId(autoSelected);
    }
  }, [
    activeChatSessions,
    deliveryMode,
    isFormReady,
    mode,
    props.defaultSessionId,
    sessionId,
    targetSessionsError,
    targetSessionsLoaded,
  ]);

  const visibleDeliveryOptions = useMemo(
    () =>
      buildVisibleDeliverySessions({
        activeChatSessions,
        allTargetSessions,
        selectedSessionId: sessionId,
        isLoading: isLoadingTargetSessions,
        hasError: Boolean(targetSessionsError),
        includeAutoCreate: true,
      }),
    [activeChatSessions, allTargetSessions, isLoadingTargetSessions, sessionId, targetSessionsError],
  );

  const boundSessionConfirmedUnavailable = Boolean(
    isEdit &&
      props.rule?.sessionId?.trim() &&
      props.rule.targetId === targetId &&
      targetSessionsLoaded &&
      !targetSessionsError &&
      !activeChatSessions.some((s) => s.id === props.rule?.sessionId?.trim()),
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

  const selectedFlow = useMemo(
    () => (mode === 'flow' ? props.flows.find((f) => f.id === targetId) : undefined),
    [mode, props.flows, targetId],
  );
  const resolvedModelLabel = useMemo(() => {
    if (!modelOverride) return tMobile(props.language, 'mobile.flows.followTargetDefault');
    return resolveEffectiveModelSelection({
      botSelection: modelOverride,
      catalog: modelCatalog,
      language: props.language,
    }).label;
  }, [modelCatalog, modelOverride, props.language]);

  async function handlePickFlowInputFile(field: MobileFlowInputField) {
    if (!selectedFlow || uploadingFieldName) return;
    setErrorText(null);
    try {
      const uploaded = await pickAndUploadFlowInputFile({
        field,
        flowId: selectedFlow.id,
        onUploadStart: () => setUploadingFieldName(field.name),
        uploadAttachment,
      });
      if (!uploaded) return;
      if (field.multiple) {
        const nextList = [...(uploadedNamesByField[field.name] ?? []), uploaded];
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
        setFlowInputs((prev) => ({ ...prev, [field.name]: nextList.map((item) => item.id) }));
      } else {
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: [uploaded] }));
        setFlowInputs((prev) => ({ ...prev, [field.name]: uploaded.id }));
      }
      setFlowInputErrors((prev) => {
        if (!(field.name in prev)) return prev;
        const next = { ...prev };
        delete next[field.name];
        return next;
      });
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setUploadingFieldName(null);
    }
  }

  function handleRemoveFlowInputFile(field: MobileFlowInputField, attachmentId: string) {
    const nextList = (uploadedNamesByField[field.name] ?? []).filter((item) => item.id !== attachmentId);
    setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
    setFlowInputs((prev) => ({
      ...prev,
      [field.name]: field.multiple ? nextList.map((item) => item.id) : (nextList[0]?.id ?? ''),
    }));
  }

  async function handleSave() {
    if (!canSubmit) return;
    let preparedFlowInput: Record<string, unknown> = sanitizeFallbackScheduleInput(props.rule?.input);
    if (mode === 'flow' && selectedFlow?.inputFields?.length) {
      const prepared = prepareScheduleFlowInputPayload(selectedFlow.inputFields, flowInputs);
      setFlowInputErrors(prepared.errors);
      if (Object.keys(prepared.errors).length > 0) return;
      preparedFlowInput = prepared.payload;
    }
    setBusy(true);
    setErrorText(null);
    try {
      const resolvedDelivery = resolveSavedScheduleDelivery({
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
      const channelDeliveryPayload = externalDelivery.toPayload(mode, deliveryMode);
      const payload: Record<string, unknown> = {
        ...(props.rule ? { id: props.rule.id, expectedVersion: props.rule.version } : {}),
        name: name.trim(),
        owner: { kind: mode, id: targetId },
        mode,
        targetId,
        enabled: props.rule ? props.rule.enabled : true,
        ...(frequency === 'once' ? { catchUp } : {}),
        ...(modelOverride ? { modelOverride } : {}),
        channelDelivery: channelDeliveryPayload,
        ...(mode === 'bot'
          ? {
              instruction: instruction.trim() || props.rule?.instruction?.trim() || name.trim(),
              sessionId: resolvedDelivery.sessionId,
              ...(resolvedDelivery.autoCreateSession ? { autoCreateSession: true } : {}),
              silentByDefault,
            }
          : { input: preparedFlowInput }),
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
      setLoadingSessionsBotId(null);
      const nextFlow = props.flows.find((f) => f.id === nextTargetId);
      setFlowInputs(buildInitialFlowInputValues(nextFlow?.inputFields ?? []));
      setFlowInputErrors({});
      setUploadedNamesByField({});
      return;
    }
    if (nextTargetId && onLoadBotSessions && !loadedBotsRef.current.has(nextTargetId)) {
      setLoadingSessionsBotId(nextTargetId);
    }
    const nextAll = mergeBotConversations(props.sessions, fetchedSessionsByBot[nextTargetId], nextTargetId);
    const nextActive = filterActiveBotChatSessions(nextAll, nextTargetId);
    const nextLoaded = Boolean(
      nextTargetId &&
        !sessionsErrorByBot[nextTargetId] &&
        (loadedSessionBots[nextTargetId] || (!onLoadBotSessions && Array.isArray(props.sessions))),
    );
    if (deliveryMode === 'conversation') {
      if (!nextActive.some((s) => s.id === sessionId)) {
        setSessionId(
          resolveAutoSelectedSessionId(nextActive, '', props.defaultSessionId, {
            sessionsLoaded: nextLoaded,
            hasSessionsError: Boolean(sessionsErrorByBot[nextTargetId]),
          }),
        );
      }
    } else if (sessionId && !nextActive.some((s) => s.id === sessionId)) {
      setSessionId('');
    }
  }

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={() => navTransitionRef.current.notifyDismissed()}
      maxHeightRatio={0.9}
    >
      {subView === 'model' ? (
        <>
          <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
            <Pressable onPress={() => setSubView('form')} hitSlop={8} style={styles.backBtn}>
              <Reicon name="back" color={theme.colors.text} size={17} />
            </Pressable>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
              {tMobile(props.language, 'mobile.flows.scheduleModelOverride')}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={17} />
            </Pressable>
          </View>
          <InlineModelPickerContent
            language={props.language}
            catalog={modelCatalog}
            botSelection={modelOverride}
            allowClear
            clearLabel={tMobile(props.language, 'mobile.flows.followTargetDefault')}
            onClear={() => {
              setModelOverride(undefined);
              setSubView('form');
            }}
            onSelect={(selection) => {
              setModelOverride(selection);
              setSubView('form');
            }}
          />
        </>
      ) : (
        <>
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
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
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
                  <Text
                    style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }}
                    numberOfLines={1}
                  >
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

            {targetId ? (
              <MobileScheduleReadinessBanner
                target={{ kind: mode, id: targetId }}
                language={props.language}
                active={props.visible}
                onBeforeNavigate={(navigate) => {
                  navTransitionRef.current.scheduleAfterDismiss(navigate);
                  props.onClose();
                }}
              />
            ) : null}

            {mode === 'flow' && selectedFlow?.inputFields?.length ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.scheduleInputsTitle')}
                </Text>
                <FlowInputFieldsEditor
                  language={props.language}
                  fields={selectedFlow.inputFields}
                  presets={selectedFlow.inputPresets}
                  values={flowInputs}
                  fieldErrors={flowInputErrors}
                  uploadingFieldName={uploadingFieldName}
                  uploadedNamesByField={uploadedNamesByField}
                  readOnlyDirectories
                  onChangeValue={(fieldName, val) => setFlowInputs((prev) => ({ ...prev, [fieldName]: val }))}
                  onPickFile={(field) => void handlePickFlowInputFile(field)}
                  onRemoveFile={handleRemoveFlowInputFile}
                  onApplyPreset={(presetVals) => {
                    setFlowInputs((prev) => ({ ...prev, ...presetVals }));
                    setFlowInputErrors({});
                  }}
                />
              </View>
            ) : null}

            {mode === 'bot' ? (
              <View style={{ gap: 10 }}>
                {targetId ? (
                  <ScheduleDeliverySection
                    language={props.language}
                    deliveryMode={deliveryMode}
                    sessionId={sessionId}
                    visibleOptions={visibleDeliveryOptions}
                    activeChatSessionCount={activeChatSessions.length}
                    isLoadingSessions={isLoadingTargetSessions}
                    sessionsLoaded={targetSessionsLoaded}
                    sessionsError={targetSessionsError}
                    boundSessionConfirmedUnavailable={boundSessionConfirmedUnavailable}
                    canRetryLoad={Boolean(onLoadBotSessions)}
                    silentByDefault={silentByDefault}
                    onChangeSilentByDefault={setSilentByDefault}
                    onChangeDeliveryMode={(dm) => {
                      setDeliveryMode(dm);
                      if (
                        dm === 'conversation' &&
                        !activeChatSessions.some((s) => s.id === sessionId) &&
                        !isAutoCreateScheduleSession(sessionId) &&
                        !shouldPreserveExistingBoundSession({
                          isEdit,
                          existingRule: props.rule,
                          targetId,
                          sessionId,
                          sessionsLoaded: targetSessionsLoaded,
                          hasSessionsError: Boolean(targetSessionsError),
                        })
                      ) {
                        setSessionId(
                          resolveAutoSelectedSessionId(activeChatSessions, '', props.defaultSessionId, {
                            sessionsLoaded: targetSessionsLoaded,
                            hasSessionsError: Boolean(targetSessionsError),
                          }),
                        );
                      }
                    }}
                    onSelectSessionId={setSessionId}
                    onRetryLoad={() => {
                      loadedBotsRef.current.delete(targetId);
                      setLoadedSessionBots((prev) => {
                        if (!(targetId in prev)) return prev;
                        const next = { ...prev };
                        delete next[targetId];
                        return next;
                      });
                      setSessionRetryNonce((n) => n + 1);
                    }}
                  />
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
                      <Text
                        style={{ color: active ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}
                      >
                        {tMobile(props.language, f.labelKey)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Timing fields per frequency */}
            <ScheduleTimingFields
              language={props.language}
              frequency={frequency}
              time={time}
              weekday={weekday}
              dayOfMonth={dayOfMonth}
              minute={minute}
              intervalMinutes={intervalMinutes}
              date={date}
              cronExpr={cronExpr}
              catchUp={catchUp}
              onChangeTime={setTime}
              onChangeWeekday={setWeekday}
              onChangeDayOfMonth={setDayOfMonth}
              onChangeMinute={setMinute}
              onChangeIntervalMinutes={setIntervalMinutes}
              onChangeDate={setDate}
              onChangeCronExpr={setCronExpr}
              onChangeCatchUp={setCatchUp}
            />

            {frequency !== 'once' ? (
              <View style={{ gap: 10 }}>
                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.flows.scheduleEndAt')}
                  </Text>
                  <TextInput
                    value={endAtText}
                    onChangeText={setEndAtText}
                    placeholder={tMobile(props.language, 'mobile.flows.scheduleEndAtPlaceholder')}
                    placeholderTextColor={theme.colors.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                        color: theme.colors.text,
                      },
                    ]}
                  />
                </View>
                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.flows.scheduleMaxRuns')}
                  </Text>
                  <TextInput
                    value={maxRunsText}
                    onChangeText={setMaxRunsText}
                    keyboardType="number-pad"
                    placeholder={tMobile(props.language, 'mobile.flows.scheduleMaxRunsPlaceholder')}
                    placeholderTextColor={theme.colors.muted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                        color: theme.colors.text,
                      },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {/* Optional external IM push targets (progressive disclosure) */}
            <ScheduleExternalDeliverySection
              language={props.language}
              availableChannels={externalDelivery.availableChannels}
              allChannels={externalDelivery.allChannels}
              isSelectedSessionChannel={externalDelivery.isSelectedSessionChannel}
              mode={externalDelivery.mode}
              selectedChannelIds={externalDelivery.selectedChannelIds}
              onChange={externalDelivery.onChange}
            />

            {/* Optional per-schedule model override */}
            <Pressable
              onPress={() => {
                if (!modelCatalog)
                  void listModels()
                    .then(setModelCatalog)
                    .catch(() => {});
                setSubView('model');
              }}
              style={[
                styles.readonlyTargetCard,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.scheduleModelOverride')}
                </Text>
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }} numberOfLines={1}>
                  {resolvedModelLabel}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>

            {/* Human summary + Preview next 4 runs */}
            <View
              style={[styles.previewBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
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
        </>
      )}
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
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    paddingRight: 2,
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
