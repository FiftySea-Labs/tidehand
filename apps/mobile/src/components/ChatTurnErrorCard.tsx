import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { hasVisibleRunActivity } from '@tidehand/composer-kit';
import { isRetryRestricted } from '@tidehand/remote-protocol';
import { formatToolDenialSummary, formatToolLoopSummary, type HostErrorDetails } from '@tidehand/i18n';
import type { MobileFailedRunSummary } from '../features/bots/botChatStore';
import { isScheduleFailedTurn } from '../features/bots/failedTurnRecovery';
import { formatMobileError, tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { RunActivityPanel } from './RunActivityPanel';

export function DismissedReplyRow({
  failedRun,
  language,
  retrying,
  onRetry,
}: {
  failedRun: MobileFailedRunSummary;
  language: MobileLanguage;
  retrying: boolean;
  onRetry?: (failedRun: MobileFailedRunSummary) => void;
}) {
  const { theme } = useMobileTheme();
  const label = tMobile(
    language,
    failedRun.status === 'interrupted' ? 'errors.turn.replyInterrupted' : 'errors.turn.replyFailed',
  );
  return (
    <View style={styles.dismissedReply}>
      <Reicon name="alertCircle" color={theme.colors.dangerFg} size={14} boxSize={16} />
      <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>{label}</Text>
      {onRetry && !isRetryRestricted(failedRun.error) ? (
        <>
          <Text accessible={false} style={{ color: theme.colors.muted }}>
            ·
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: retrying, busy: retrying }}
            disabled={retrying}
            onPress={() => onRetry(failedRun)}
            style={({ pressed }) => [styles.dismissedRetry, { opacity: pressed || retrying ? 0.55 : 1 }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
              {tMobile(language, 'common.action.retry')}
            </Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

function isModelConfigErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    (code.startsWith('MODEL_RUNTIME_') && code !== 'MODEL_RUNTIME_CANCELLED') ||
    code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
    code === 'MODEL_SELECTION_REQUIRED' ||
    code === 'MODEL_CONNECTION_MISSING' ||
    code === 'MODEL_NOT_FOUND' ||
    code === 'MODEL_ROUTE_UNAVAILABLE' ||
    code === 'MODEL_EFFORT_UNAVAILABLE' ||
    code === 'MODEL_FAST_UNAVAILABLE' ||
    code === 'MODEL_TOOLS_UNVERIFIED' ||
    code === 'MODEL_AUTH_REQUIRED' ||
    code === 'MODEL_AUTH_FAILED' ||
    code === 'MODEL_CONNECTION_DISABLED' ||
    code === 'MODEL_DISABLED' ||
    code === 'MODEL_QUOTA_EXHAUSTED' ||
    code === 'MODEL_QUOTA_BELOW_RESERVE' ||
    code === 'MODEL_PAYMENT_REQUIRED' ||
    code === 'MODEL_CREDITS_DISABLED' ||
    code === 'MODEL_ACCOUNT_PAUSED'
  );
}

function formatDurationCompact(ms: number | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function resolveOsPermissionTargetLabel(language: MobileLanguage, rec: Record<string, unknown>): string {
  if (typeof rec.targetApp === 'string' && rec.targetApp.trim()) {
    return rec.targetApp.trim();
  }
  switch (rec.permissionId) {
    case 'notifications':
      return tMobile(language, 'mobile.settings.permTarget.notifications');
    case 'localNetwork':
      return tMobile(language, 'mobile.settings.permTarget.localNetwork');
    case 'loginItems':
      return tMobile(language, 'mobile.settings.permTarget.loginItems');
    case 'calendar':
      return tMobile(language, 'mobile.settings.permTarget.calendar');
    case 'reminders':
      return tMobile(language, 'mobile.settings.permTarget.reminders');
    case 'contacts':
      return tMobile(language, 'mobile.settings.permTarget.contacts');
    case 'automationNotes':
      return tMobile(language, 'mobile.settings.permTarget.automationNotes');
    case 'automationMail':
      return tMobile(language, 'mobile.settings.permTarget.automationMail');
    case 'automationMessages':
      return tMobile(language, 'mobile.settings.permTarget.automationMessages');
    case 'automationSafari':
      return tMobile(language, 'mobile.settings.permTarget.automationSafari');
    case 'fullDiskAccess':
      return tMobile(language, 'mobile.settings.permTarget.fullDiskAccess');
    case 'folderDesktop':
      return tMobile(language, 'mobile.settings.permTarget.folderDesktop');
    case 'folderDocuments':
      return tMobile(language, 'mobile.settings.permTarget.folderDocuments');
    case 'folderDownloads':
      return tMobile(language, 'mobile.settings.permTarget.folderDownloads');
    case 'screenRecording':
      return tMobile(language, 'mobile.settings.permTarget.screenRecording');
    case 'accessibility':
      return tMobile(language, 'mobile.settings.permTarget.accessibility');
    case 'microphone':
      return tMobile(language, 'mobile.settings.permTarget.microphone');
    case 'automation':
      return tMobile(language, 'mobile.settings.permTarget.automation');
    default:
      return 'macOS';
  }
}

/**
 * Calm inline error card rendered in the mobile conversation stream when a BOT
 * run fails or is interrupted. Mirrors the desktop neutral card grammar:
 * neutral surface, status red reserved for the leading alert icon, unified
 * recovery actions, optional pre-failure activity trail, and collapsible
 * technical diagnostics.
 */
export const ChatTurnErrorCard = React.memo(function ChatTurnErrorCard(props: {
  failedRun: MobileFailedRunSummary;
  language: MobileLanguage;
  retrying?: boolean;
  actorName?: string;
  actorAvatar?: React.ReactNode;
  hasSessionModelOverride?: boolean;
  onResetModelAndRetry?: () => void;
  onRetry?: () => void;
  onEditAndResend?: () => void;
  onOpenSchedule?: (scheduleId: string) => void;
  onInspectRun?: (runId: string) => void;
  onDismiss?: (runId: string) => void;
  onNotice?: (text: string) => void;
}) {
  const { theme } = useMobileTheme();
  const { failedRun, language } = props;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setDetailsOpen(false);
    setCopied(false);
  }, [failedRun.runId]);

  const scheduleTurn =
    failedRun.triggerKind === 'schedule' ||
    failedRun.triggerKind === 'schedule_trial' ||
    isScheduleFailedTurn(failedRun);
  const formatted = useMemo(
    () =>
      formatMobileError(language, failedRun.error, failedRun.errorDetail as HostErrorDetails | undefined, {
        actionMode: scheduleTurn ? 'schedule' : 'retry',
      }),
    [failedRun.error, failedRun.errorDetail, language, scheduleTurn],
  );
  const osPermissionHint = useMemo(() => {
    const raw = failedRun.errorDetail?.osPermission;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const target = resolveOsPermissionTargetLabel(language, raw as Record<string, unknown>);
      return tMobile(language, 'errors.turn.macPermissionHint', { target });
    }
    return undefined;
  }, [failedRun.errorDetail, language]);

  const title =
    failedRun.status === 'interrupted'
      ? tMobile(language, 'errors.turn.interruptedTitle')
      : tMobile(language, 'errors.turn.title');

  const diagnosticLines = useMemo(() => {
    const lines: string[] = [];
    const dur = formatDurationCompact(failedRun.durationMs);
    const modelLine = [failedRun.modelLabel, dur].filter(Boolean).join(' · ');
    if (modelLine) lines.push(`${tMobile(language, 'errors.turn.modelLabel')}: ${modelLine}`);
    const errRef = typeof failedRun.errorDetail?.errRef === 'string' ? failedRun.errorDetail.errRef : undefined;
    const codeDisplay =
      errRef && failedRun.error && errRef.includes(failedRun.error)
        ? errRef
        : [failedRun.error, errRef ? `ref: ${errRef}` : undefined].filter(Boolean).join(' · ');
    if (codeDisplay) lines.push(`${tMobile(language, 'errors.turn.codeLabel')}: ${codeDisplay}`);
    const protocolMsg =
      typeof failedRun.errorDetail?.protocolMessage === 'string' ? failedRun.errorDetail.protocolMessage : undefined;
    const reason = typeof failedRun.errorDetail?.reason === 'string' ? failedRun.errorDetail.reason : undefined;
    const toolLoopSummary = formatToolLoopSummary(
      failedRun.errorDetail?.toolLoop as HostErrorDetails['toolLoop'] | undefined,
    );
    const toolDenialSummary = formatToolDenialSummary(
      failedRun.errorDetail?.toolDenial as HostErrorDetails['toolDenial'] | undefined,
    );
    const structuredSummary = toolLoopSummary ?? toolDenialSummary;
    if (protocolMsg && protocolMsg !== formatted.message) {
      lines.push(`${tMobile(language, 'errors.turn.detailLabel')}: ${protocolMsg}`);
    } else if (reason && reason !== failedRun.error && reason !== formatted.message) {
      const detailText = structuredSummary ? `${reason} (${structuredSummary})` : reason;
      lines.push(`${tMobile(language, 'errors.turn.detailLabel')}: ${detailText}`);
    } else if (structuredSummary) {
      lines.push(`${tMobile(language, 'errors.turn.detailLabel')}: ${structuredSummary}`);
    }
    return lines;
  }, [failedRun, formatted.message, language]);

  const hasPriorActivity = hasVisibleRunActivity({
    reasoning: failedRun.reasoningText,
    steps: failedRun.steps,
    stepNotes: failedRun.stepNotes,
  });
  const canOfferRetry = Boolean(props.onRetry && !isRetryRestricted(failedRun.error) && failedRun.retryable !== false);
  const canOfferEditAndResend = Boolean(props.onEditAndResend && failedRun.retryable !== false);
  const canOfferOpenSchedule = Boolean(props.onOpenSchedule && isScheduleFailedTurn(failedRun));

  const handleCopySummary = async () => {
    const text = diagnosticLines.join('\n') || failedRun.error;
    try {
      await Clipboard.setStringAsync(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
      props.onNotice?.(tMobile(language, 'common.action.copied'));
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <View style={[styles.wrap, props.actorName ? styles.wrapWithActor : null]}>
      {props.actorName ? (
        <View style={styles.actorRow}>
          {props.actorAvatar ?? null}
          <Text style={[styles.actorName, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {props.actorName}
          </Text>
        </View>
      ) : null}
      {hasPriorActivity ? (
        <RunActivityPanel
          language={language}
          reasoningText={failedRun.reasoningText ?? ''}
          steps={failedRun.steps ?? []}
          stepNotes={failedRun.stepNotes}
          runId={failedRun.runId}
        />
      ) : null}

      <View
        accessibilityRole="alert"
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.surfaceL2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.head}>
          <View style={styles.iconWrap}>
            <Reicon name="alertCircle" color={theme.colors.dangerFg} size={18} boxSize={20} />
          </View>
          <View style={styles.copy}>
            <Text style={[styles.title, { color: theme.colors.text }]}>{title}</Text>
            <Text style={[styles.desc, { color: theme.colors.textSecondary }]}>
              {osPermissionHint ?? formatted.message}
            </Text>
          </View>
          {props.onDismiss ? (
            <Pressable
              onPress={() => props.onDismiss?.(failedRun.runId)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'errors.turn.dismiss')}
              style={styles.dismissBtn}
            >
              <Reicon name="x" color={theme.colors.muted} size={14} boxSize={20} />
            </Pressable>
          ) : null}
        </View>

        <View style={styles.actions}>
          {props.hasSessionModelOverride &&
          props.onResetModelAndRetry &&
          isModelConfigErrorCode(failedRun.error) &&
          canOfferRetry ? (
            <Pressable
              onPress={props.onResetModelAndRetry}
              disabled={props.retrying}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  opacity: props.retrying ? 0.55 : 1,
                },
              ]}
            >
              <Reicon name="refresh" color={theme.colors.onCtaNeutral} size={13} boxSize={14} />
              <Text style={[styles.primaryBtnText, { color: theme.colors.onCtaNeutral }]}>
                {tMobile(language, 'mobile.bots.resetModelAndRetry')}
              </Text>
            </Pressable>
          ) : null}

          {canOfferRetry ? (
            <Pressable
              onPress={props.onRetry}
              disabled={props.retrying}
              style={[
                props.hasSessionModelOverride && props.onResetModelAndRetry && isModelConfigErrorCode(failedRun.error)
                  ? [
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                        opacity: props.retrying ? 0.55 : 1,
                      },
                    ]
                  : [
                      styles.primaryBtn,
                      {
                        backgroundColor: theme.colors.ctaNeutral,
                        opacity: props.retrying ? 0.55 : 1,
                      },
                    ],
              ]}
            >
              <Reicon
                name="refresh"
                color={
                  props.hasSessionModelOverride && props.onResetModelAndRetry && isModelConfigErrorCode(failedRun.error)
                    ? theme.colors.text
                    : theme.colors.onCtaNeutral
                }
                size={13}
                boxSize={14}
              />
              <Text
                style={[
                  props.hasSessionModelOverride && props.onResetModelAndRetry && isModelConfigErrorCode(failedRun.error)
                    ? styles.secondaryBtnText
                    : styles.primaryBtnText,
                  {
                    color:
                      props.hasSessionModelOverride &&
                      props.onResetModelAndRetry &&
                      isModelConfigErrorCode(failedRun.error)
                        ? theme.colors.text
                        : theme.colors.onCtaNeutral,
                  },
                ]}
              >
                {tMobile(language, 'common.action.retry')}
              </Text>
            </Pressable>
          ) : null}

          {canOfferEditAndResend ? (
            <Pressable
              onPress={props.onEditAndResend}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'errors.turn.editAndResend')}
              </Text>
            </Pressable>
          ) : null}

          {canOfferOpenSchedule && failedRun.scheduleId ? (
            <Pressable
              onPress={() => props.onOpenSchedule?.(failedRun.scheduleId!)}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name="clock" color={theme.colors.text} size={13} boxSize={14} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'errors.turn.viewSchedule')}
              </Text>
            </Pressable>
          ) : null}

          <Pressable onPress={() => setDetailsOpen((v) => !v)} hitSlop={6} style={styles.disclosureBtn}>
            <Text style={[styles.disclosureText, { color: theme.colors.muted }]}>
              {tMobile(language, 'errors.turn.technicalDetails')}
            </Text>
            <Reicon
              name={detailsOpen ? 'chevronDown' : 'chevronRight'}
              color={theme.colors.muted}
              size={12}
              boxSize={14}
            />
          </Pressable>
        </View>

        {detailsOpen ? (
          <View
            style={[
              styles.techBox,
              {
                borderTopColor: theme.colors.border,
              },
            ]}
          >
            <View style={{ gap: 4 }}>
              {diagnosticLines.map((line, idx) => (
                <Text
                  key={idx}
                  selectable
                  style={[
                    styles.techLine,
                    { color: theme.colors.textSecondary, fontFamily: theme.typography.fontMono },
                  ]}
                >
                  {line}
                </Text>
              ))}
            </View>
            <View style={[styles.techFoot, { borderTopColor: theme.colors.border }]}>
              <Pressable onPress={() => void handleCopySummary()} hitSlop={6} style={styles.techFootBtn}>
                <Reicon name={copied ? 'check' : 'copy'} color={theme.colors.muted} size={12} boxSize={14} />
                <Text style={[styles.techFootCopy, { color: theme.colors.muted }]}>
                  {copied ? tMobile(language, 'common.action.copied') : tMobile(language, 'errors.turn.copySummary')}
                </Text>
              </Pressable>
              {props.onInspectRun ? (
                <Pressable onPress={() => props.onInspectRun?.(failedRun.runId)} hitSlop={6} style={styles.techFootBtn}>
                  <Text style={[styles.techFootLink, { color: theme.colors.accent }]}>
                    {tMobile(language, 'errors.turn.runDetails')}
                  </Text>
                  <Reicon name="arrowUpRight" color={theme.colors.accent} size={12} boxSize={14} />
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  dismissedReply: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    gap: 6,
  },
  dismissedRetry: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
  },
  wrap: {
    gap: 8,
  },
  wrapWithActor: {
    marginTop: 12,
    marginBottom: 4,
  },
  actorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actorName: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  iconWrap: {
    marginTop: 1,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  title: {
    fontSize: 13.5,
    fontWeight: '600',
    lineHeight: 19,
  },
  desc: {
    fontSize: 13,
    lineHeight: 19,
  },
  dismissBtn: {
    marginTop: -2,
    marginRight: -4,
    padding: 2,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    paddingVertical: 6,
    borderRadius: 999,
  },
  primaryBtnText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  secondaryBtnText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  disclosureBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginLeft: 'auto',
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  disclosureText: {
    fontSize: 12,
    fontWeight: '500',
  },
  techBox: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    gap: 8,
  },
  techLine: {
    fontSize: 11.5,
    lineHeight: 17,
    fontVariant: ['tabular-nums'],
  },
  techFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  techFootBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  techFootCopy: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  techFootLink: {
    fontSize: 12,
    fontWeight: '600',
  },
});
