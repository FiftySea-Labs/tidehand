import { useState } from 'react';
import { Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import {
  cadenceToRhythm,
  type BotNotificationLevel,
  type ProactiveAuditLogPublic,
  type ProactiveChecklistItem,
  type ProactiveConfigPublic,
  type ProactiveOpenLoop,
  type ProactiveRhythm,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { botInspectorStyles as styles } from './botInspectorStyles';

function formatCompactTime(ts: number, language: MobileLanguage): string {
  try {
    return new Intl.DateTimeFormat(language, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(5, 16).replace('T', ' ');
  }
}

/**
 * Full-parity Mobile in-inspector drill-down view for BOT Initiative (Proactive Presence):
 * rhythm, warm-bootstrap suggestions, full add/toggle/delete focus items, open loops
 * (promote/dismiss), auto-capture & delivery guardrails, and 7-day transparent activity log.
 */
export function BotInspectorProactiveView(props: {
  language: MobileLanguage;
  busy: boolean;
  canEditBot?: boolean;
  proactiveConfig: ProactiveConfigPublic | null;
  auditLogs: readonly ProactiveAuditLogPublic[];
  botNotifyLevel: BotNotificationLevel | 'inherit';
  onSaveConfig?: (patch: {
    enabled?: boolean;
    rhythm?: ProactiveRhythm;
    autoCaptureLoops?: boolean;
    checklistItems?: ProactiveChecklistItem[];
    dailyNotificationCap?: number;
    dailyTokenBudget?: number;
  }) => void;
  onBootstrap?: () => void;
  onRunCheckNow?: () => void;
  onManageLoop?: (loopId: string, action: 'dismiss' | 'promote') => void;
  onChangeBotNotifyLevel?: (level: BotNotificationLevel | 'inherit') => void;
}) {
  const { theme } = useMobileTheme();
  const [newFocusText, setNewFocusText] = useState('');

  const cfg = props.proactiveConfig;
  const enabled = Boolean(cfg?.enabled);
  const rhythm: ProactiveRhythm = cfg?.rhythm ?? cadenceToRhythm(cfg?.cadence);
  const checklistItems = cfg?.checklistItems ?? [];
  const openLoops: ProactiveOpenLoop[] = (cfg?.openLoops ?? []).filter((loop) => loop.status === 'open');
  const hasAnyFocus = checklistItems.some((item) => item.enabled) || openLoops.length > 0;
  const isBootstrapping = cfg?.readinessState === 'bootstrapping' || cfg?.bootstrapStatus === 'running';
  const showBootstrapFailed = enabled && cfg?.bootstrapStatus === 'failed' && !hasAnyFocus;
  const showWaitingNotice = enabled && !isBootstrapping && !hasAnyFocus;
  const editable = Boolean(cfg && props.canEditBot && props.onSaveConfig);
  const atFocusLimit = checklistItems.length >= 20;

  const rhythmLabel = (r: ProactiveRhythm) =>
    r === 'light'
      ? tMobile(props.language, 'mobile.bots.proactiveRhythmLight')
      : r === 'frequent'
        ? tMobile(props.language, 'mobile.bots.proactiveRhythmFrequent')
        : tMobile(props.language, 'mobile.bots.proactiveRhythmBalanced');

  const readinessInfo = (): { label: string; dotColor: string; isActive: boolean } => {
    const state = cfg?.readinessState;
    if (!enabled || state === 'off') {
      return {
        label: tMobile(props.language, 'mobile.bots.proactiveOff'),
        dotColor: theme.colors.muted,
        isActive: false,
      };
    }
    if (isBootstrapping) {
      return {
        label: tMobile(props.language, 'mobile.bots.proactiveBootstrapping'),
        dotColor: theme.colors.muted,
        isActive: false,
      };
    }
    if (state === 'waiting_for_focus' || !hasAnyFocus) {
      return {
        label: tMobile(props.language, 'mobile.bots.proactiveWaitingForFocus'),
        dotColor: theme.colors.warning,
        isActive: false,
      };
    }
    if (state === 'paused_budget') {
      return {
        label: tMobile(props.language, 'mobile.bots.proactivePausedBudget'),
        dotColor: theme.colors.warning,
        isActive: false,
      };
    }
    if (state === 'paused_cap') {
      return {
        label: tMobile(props.language, 'mobile.bots.proactivePausedCap'),
        dotColor: theme.colors.muted,
        isActive: false,
      };
    }
    if (state === 'quiet_hours') {
      return {
        label: tMobile(props.language, 'mobile.bots.proactiveQuietHours'),
        dotColor: theme.colors.muted,
        isActive: false,
      };
    }
    return {
      label: tMobile(props.language, 'mobile.bots.proactiveOn'),
      dotColor: theme.colors.success,
      isActive: true,
    };
  };

  const outcomeLabel = (outcome: ProactiveAuditLogPublic['outcome']): string => {
    switch (outcome) {
      case 'silent':
        return tMobile(props.language, 'mobile.bots.proactiveAuditSilent');
      case 'emitted':
        return tMobile(props.language, 'mobile.bots.proactiveAuditEmitted');
      case 'queued_briefing':
        return tMobile(props.language, 'mobile.bots.proactiveAuditQueuedBriefing');
      case 'bootstrapped':
        return tMobile(props.language, 'mobile.bots.proactiveAuditBootstrapped');
      case 'deferred_quiet_hours':
        return tMobile(props.language, 'mobile.bots.proactiveAuditDeferred');
      case 'failed':
        return tMobile(props.language, 'mobile.bots.proactiveAuditFailed');
      default:
        return tMobile(props.language, 'mobile.bots.proactiveAuditSkipped');
    }
  };

  const outcomeColor = (outcome: ProactiveAuditLogPublic['outcome']): string => {
    if (outcome === 'failed') return theme.colors.danger;
    if (outcome === 'emitted') return theme.colors.accent;
    if (outcome === 'bootstrapped') return theme.colors.info;
    return theme.colors.text;
  };

  function handleAddFocusItem() {
    const trimmed = newFocusText.trim();
    if (!trimmed || !editable || props.busy || atFocusLimit) return;
    const now = Date.now();
    const nextItems: ProactiveChecklistItem[] = [
      ...checklistItems,
      { id: `chk_${now}`, text: trimmed.slice(0, 400), enabled: true, origin: 'user', createdAt: now, updatedAt: now },
    ];
    setNewFocusText('');
    props.onSaveConfig?.({ checklistItems: nextItems });
  }

  function handleToggleFocusItem(itemId: string, nextEnabled: boolean) {
    if (!editable || props.busy) return;
    props.onSaveConfig?.({
      checklistItems: checklistItems.map((item) => (item.id === itemId ? { ...item, enabled: nextEnabled } : item)),
    });
  }

  function handleRemoveFocusItem(itemId: string) {
    if (!editable || props.busy) return;
    props.onSaveConfig?.({
      checklistItems: checklistItems.filter((item) => item.id !== itemId),
    });
  }

  const status = readinessInfo();

  return (
    <ScrollView
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 32, gap: 20 }}
      keyboardShouldPersistTaps="handled"
    >
      {/* 1. Core toggle, rhythm & live readiness status */}
      <View style={{ gap: 12 }}>
        <View style={styles.rowBetween}>
          <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flex: 1 }}>
            {tMobile(props.language, 'mobile.bots.proactiveEnabled')}
          </Text>
          <Switch
            value={enabled}
            disabled={!editable || props.busy}
            onValueChange={(next) => props.onSaveConfig?.({ enabled: next })}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
          />
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.bots.proactiveRhythm')}
          </Text>
          <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {(['light', 'balanced', 'frequent'] as const).map((r) => {
              const active = rhythm === r;
              return (
                <Pressable
                  key={r}
                  disabled={!editable || props.busy}
                  onPress={() => props.onSaveConfig?.({ rhythm: r })}
                  style={[
                    styles.pillBtn,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {rhythmLabel(r)}
                  </Text>
                </Pressable>
              );
            })}
            {editable && hasAnyFocus && props.onRunCheckNow ? (
              <Pressable
                disabled={props.busy || isBootstrapping}
                onPress={props.onRunCheckNow}
                style={[
                  styles.pillBtn,
                  { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border, marginLeft: 'auto' },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.bots.proactiveRunNow')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {enabled ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: status.dotColor }} />
            <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>{status.label}</Text>
            {cfg?.nextCheckAt && status.isActive ? (
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>
                ·{' '}
                {tMobile(props.language, 'mobile.bots.proactiveNextWake', {
                  time: formatCompactTime(cfg.nextCheckAt, props.language),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {showBootstrapFailed || showWaitingNotice ? (
          <View
            style={{
              padding: 12,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.quiet,
              gap: 10,
              alignItems: 'flex-start',
            }}
          >
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
              {showBootstrapFailed
                ? tMobile(props.language, 'mobile.bots.proactiveBootstrapFailedNote')
                : tMobile(props.language, 'mobile.bots.proactiveWaitingForFocusNote')}
            </Text>
            {editable && props.onBootstrap ? (
              <Pressable
                disabled={props.busy || isBootstrapping}
                onPress={props.onBootstrap}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 7,
                  borderRadius: 999,
                  backgroundColor: theme.colors.ctaNeutral,
                }}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
                  {showBootstrapFailed
                    ? tMobile(props.language, 'mobile.bots.proactiveRetryBootstrap')
                    : tMobile(props.language, 'mobile.bots.proactiveSuggestFocus')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* 2. On its mind: Pinned focus items + Open loops */}
      <View style={{ gap: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 16 }}>
        <View style={styles.rowBetween}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.proactiveFocusItems')}
          </Text>
          {editable && hasAnyFocus && props.onBootstrap ? (
            <Pressable disabled={props.busy || isBootstrapping} onPress={props.onBootstrap}>
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.bots.proactiveSuggestFocus')}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {checklistItems.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }}>
            {tMobile(props.language, 'mobile.bots.proactiveFocusEmpty')}
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            {checklistItems.map((item) => (
              <View
                key={item.id}
                style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 4 }}
              >
                <Pressable
                  disabled={!editable || props.busy}
                  onPress={() => handleToggleFocusItem(item.id, !item.enabled)}
                  hitSlop={8}
                  style={{
                    width: 18,
                    height: 18,
                    marginTop: 2,
                    borderRadius: 5,
                    borderWidth: 1.5,
                    borderColor: item.enabled ? theme.colors.accent : theme.colors.border,
                    backgroundColor: item.enabled ? theme.colors.accent : 'transparent',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {item.enabled ? <Reicon name="check" color={theme.colors.surface} size={12} /> : null}
                </Pressable>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text
                    style={{
                      color: item.enabled ? theme.colors.text : theme.colors.muted,
                      fontSize: 13.5,
                      lineHeight: 19,
                      textDecorationLine: item.enabled ? 'none' : 'line-through',
                    }}
                  >
                    {item.text}
                  </Text>
                  {item.origin === 'bootstrap' || item.origin === 'promoted' ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 11 }}>
                      {item.origin === 'bootstrap'
                        ? tMobile(props.language, 'mobile.bots.proactiveSuggestedTag')
                        : tMobile(props.language, 'mobile.bots.proactivePromotedTag')}
                    </Text>
                  ) : null}
                </View>
                {editable ? (
                  <Pressable disabled={props.busy} onPress={() => handleRemoveFocusItem(item.id)} hitSlop={8}>
                    <Reicon name="x" color={theme.colors.muted} size={15} />
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        )}

        {editable ? (
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: 4 }}>
            <TextInput
              value={newFocusText}
              onChangeText={setNewFocusText}
              editable={!atFocusLimit && !props.busy}
              placeholder={tMobile(props.language, 'mobile.bots.proactiveFocusPlaceholder')}
              placeholderTextColor={theme.colors.muted}
              maxLength={400}
              returnKeyType="done"
              onSubmitEditing={handleAddFocusItem}
              style={{
                flex: 1,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 10,
                paddingHorizontal: 10,
                paddingVertical: 8,
                color: theme.colors.text,
                fontSize: 13,
              }}
            />
            <Pressable
              disabled={!newFocusText.trim() || props.busy || atFocusLimit}
              onPress={handleAddFocusItem}
              style={[
                styles.pillBtn,
                {
                  paddingVertical: 8,
                  paddingHorizontal: 12,
                  borderRadius: 10,
                  backgroundColor: theme.colors.quiet,
                  borderColor: theme.colors.border,
                  opacity: !newFocusText.trim() || props.busy || atFocusLimit ? 0.5 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.proactiveFocusAdd')}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {openLoops.length > 0 ? (
          <View
            style={{ marginTop: 10, paddingTop: 12, borderTopWidth: 1, borderTopColor: theme.colors.border, gap: 8 }}
          >
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.proactiveOpenLoops')}
            </Text>
            {openLoops.map((loop) => (
              <View
                key={loop.id}
                style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingVertical: 4 }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 19 }}>{loop.title}</Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                    {tMobile(props.language, 'mobile.bots.proactiveOpenLoopsRevisit', {
                      time: formatCompactTime(loop.revisitAt, props.language),
                    })}
                  </Text>
                </View>
                {editable && props.onManageLoop ? (
                  <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: 2 }}>
                    <Pressable
                      disabled={props.busy}
                      onPress={() => props.onManageLoop?.(loop.id, 'promote')}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '500' }}>
                        {tMobile(props.language, 'mobile.bots.proactivePromoteLoop')}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={props.busy}
                      onPress={() => props.onManageLoop?.(loop.id, 'dismiss')}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                        {tMobile(props.language, 'mobile.bots.proactiveDismiss')}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
      </View>

      {/* 3. Guardrails & delivery */}
      <View style={{ gap: 12, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 16 }}>
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
          {tMobile(props.language, 'mobile.bots.proactiveGuardrails')}
        </Text>

        <View style={styles.rowBetween}>
          <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }}>
            {tMobile(props.language, 'mobile.bots.proactiveAutoCaptureLoops')}
          </Text>
          <Switch
            value={cfg?.autoCaptureLoops !== false}
            disabled={!editable || props.busy}
            onValueChange={(next) => props.onSaveConfig?.({ autoCaptureLoops: next })}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
          />
        </View>

        {props.canEditBot && props.onChangeBotNotifyLevel ? (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(props.language, 'mobile.bots.proactiveNotifyLevel')}
            </Text>
            <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
              {(
                [
                  ['inherit', tMobile(props.language, 'mobile.bots.default')],
                  ['all', tMobile(props.language, 'mobile.inbox.all')],
                  ['needs_me', tMobile(props.language, 'mobile.settings.needsMe')],
                  ['muted', tMobile(props.language, 'common.state.off')],
                ] as const
              ).map(([lvl, label]) => {
                const active = props.botNotifyLevel === lvl;
                return (
                  <Pressable
                    key={lvl}
                    disabled={props.busy}
                    onPress={() => props.onChangeBotNotifyLevel?.(lvl)}
                    style={[
                      styles.pillBtn,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={{ gap: 6 }}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(props.language, 'mobile.bots.proactiveDailyCap')}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>
              {cfg?.todayNotificationCount ?? 0} / {cfg?.dailyNotificationCap ?? 5}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
            {([3, 5, 10, 20] as const).map((cap) => {
              const active = (cfg?.dailyNotificationCap ?? 5) === cap;
              return (
                <Pressable
                  key={cap}
                  disabled={!editable || props.busy}
                  onPress={() => props.onSaveConfig?.({ dailyNotificationCap: cap })}
                  style={[
                    styles.pillBtn,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {cap}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={{ gap: 6 }}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(props.language, 'mobile.bots.proactiveDailyBudget')}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>
              {Math.round((cfg?.dailyTokensUsed ?? 0) / 1000)}k /{' '}
              {Math.round((cfg?.dailyTokenBudget ?? 200_000) / 1000)}k
            </Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
            {(
              [
                [50_000, '50k'],
                [200_000, '200k'],
                [500_000, '500k'],
                [1_000_000, '1M'],
              ] as const
            ).map(([budget, label]) => {
              const active = (cfg?.dailyTokenBudget ?? 200_000) === budget;
              return (
                <Pressable
                  key={budget}
                  disabled={!editable || props.busy}
                  onPress={() => props.onSaveConfig?.({ dailyTokenBudget: budget })}
                  style={[
                    styles.pillBtn,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      {/* 4. Transparent 7-day Initiative log */}
      <View style={{ gap: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 16 }}>
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
          {tMobile(props.language, 'mobile.bots.proactiveAuditLogs')}
        </Text>
        {props.auditLogs.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
            {tMobile(props.language, 'mobile.bots.proactiveAuditEmpty')}
          </Text>
        ) : (
          <View style={{ gap: 10 }}>
            {props.auditLogs.map((log, idx) => (
              <View
                key={log.id}
                style={{
                  paddingBottom: idx < props.auditLogs.length - 1 ? 10 : 0,
                  borderBottomWidth: idx < props.auditLogs.length - 1 ? 1 : 0,
                  borderBottomColor: theme.colors.border,
                  gap: 4,
                }}
              >
                <View style={styles.rowBetween}>
                  <Text style={{ color: outcomeColor(log.outcome), fontSize: 12.5, fontWeight: '600' }}>
                    {outcomeLabel(log.outcome)}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                    {formatCompactTime(log.createdAt, props.language)}
                  </Text>
                </View>
                {log.innerNote || log.reason ? (
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
                    {log.innerNote || log.reason}
                  </Text>
                ) : null}
                {log.dataSources.length > 0 || log.tokensUsed > 0 ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                    {[
                      log.dataSources.length > 0 ? log.dataSources.join(' · ') : null,
                      log.tokensUsed > 0 ? `${log.tokensUsed.toLocaleString()} tok` : null,
                    ]
                      .filter(Boolean)
                      .join('   ')}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}
