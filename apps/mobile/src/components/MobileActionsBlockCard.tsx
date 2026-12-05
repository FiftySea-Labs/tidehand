import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileActionCardBlock, MobileHandoffAction } from '@tidehand/remote-protocol';
import { executeMobileHandoffAction } from '../features/actions/mobileActionExecutor';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';

function iconForAction(kind: MobileHandoffAction['kind']): ReiconName {
  switch (kind) {
    case 'open_maps':
      return 'mapPin';
    case 'add_calendar_event':
      return 'clock';
    case 'schedule_local_reminder':
      return 'clock';
    case 'share_text':
      return 'arrowUp';
  }
}

function ctaLabelForAction(action: MobileHandoffAction, language: MobileLanguage): string {
  switch (action.kind) {
    case 'open_maps':
      return tMobile(language, 'mobile.bots.mobileActionNavigate');
    case 'add_calendar_event':
      return tMobile(language, 'mobile.bots.mobileActionAddCalendar');
    case 'schedule_local_reminder':
      return tMobile(language, 'mobile.bots.mobileActionSetReminder');
    case 'share_text':
      return tMobile(language, 'mobile.bots.mobileActionShare');
  }
}

function subtitleForAction(action: MobileHandoffAction): string {
  switch (action.kind) {
    case 'open_maps':
      return action.query;
    case 'add_calendar_event':
      return `${action.title} · ${new Date(action.startAt).toLocaleString()}`;
    case 'schedule_local_reminder':
      return action.delayMinutes
        ? `${action.title} · +${action.delayMinutes}m`
        : `${action.title}${action.triggerAt ? ` · ${new Date(action.triggerAt).toLocaleString()}` : ''}`;
    case 'share_text':
      return action.text.slice(0, 72);
  }
}

/**
 * Native TideHand Stone card for `kind: 'mobile_actions'` UI blocks (P1-1).
 * Every action executes strictly on explicit user tap with immediate feedback.
 */
export const MobileActionsBlockCard = React.memo(function MobileActionsBlockCard(props: {
  block: MobileActionCardBlock;
  language: MobileLanguage;
}) {
  const { theme } = useMobileTheme();
  const { block, language } = props;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [completedIds, setCompletedIds] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  async function onPressAction(action: MobileHandoffAction) {
    if (busyId) return;
    setBusyId(action.id);
    setFeedback(null);
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    try {
      const result = await executeMobileHandoffAction(action);
      if (result.ok) {
        setCompletedIds((prev) => ({ ...prev, [action.id]: true }));
        if (action.kind === 'add_calendar_event') {
          setFeedback({ ok: true, text: tMobile(language, 'mobile.bots.mobileActionCalendarAdded') });
        } else if (action.kind === 'schedule_local_reminder') {
          setFeedback({ ok: true, text: tMobile(language, 'mobile.bots.mobileActionReminderScheduled') });
        }
        return;
      }
      if (result.code === 'CANCELED') {
        return;
      }
      if (result.code === 'INVALID_TIME') {
        setFeedback({ ok: false, text: tMobile(language, 'mobile.bots.mobileActionReminderExpired') });
        return;
      }
      if (result.code === 'PERMISSION_DENIED') {
        setFeedback({
          ok: false,
          text: tMobile(
            language,
            action.kind === 'add_calendar_event'
              ? 'mobile.bots.mobileActionCalendarDenied'
              : 'mobile.bots.mobileActionReminderDenied',
          ),
        });
        return;
      }
      setFeedback({ ok: false, text: tMobile(language, 'mobile.bots.mobileActionFailed') });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surfaceL3,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>{block.title}</Text>
        {block.description ? (
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>{block.description}</Text>
        ) : null}
      </View>

      <View style={styles.list}>
        {block.actions.map((action, idx) => {
          const done = completedIds[action.id] === true;
          const busy = busyId === action.id;
          return (
            <Pressable
              key={action.id}
              disabled={busy}
              onPress={() => void onPressAction(action)}
              style={[
                styles.row,
                {
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                  opacity: busy ? 0.55 : 1,
                },
              ]}
            >
              <View style={[styles.iconBox, { backgroundColor: theme.colors.quiet }]}>
                <Reicon
                  name={done ? 'check' : iconForAction(action.kind)}
                  color={done ? theme.colors.successFg : theme.colors.textSecondary}
                  size={16}
                  boxSize={20}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
                  {action.label}
                </Text>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }} numberOfLines={1}>
                  {subtitleForAction(action)}
                </Text>
              </View>
              <View
                style={[
                  styles.ctaPill,
                  {
                    backgroundColor: done ? theme.colors.successBg : theme.colors.ctaNeutral,
                  },
                ]}
              >
                <Text
                  style={{
                    color: done ? theme.colors.successFg : theme.colors.onCtaNeutral,
                    fontSize: 12,
                    fontWeight: '600',
                  }}
                >
                  {done ? '✓' : ctaLabelForAction(action, language)}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      {feedback ? (
        <View style={[styles.footer, { borderTopColor: theme.colors.border }]}>
          <Text
            style={{
              color: feedback.ok ? theme.colors.successFg : theme.colors.dangerFg,
              fontSize: 12,
              fontWeight: '500',
            }}
          >
            {feedback.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: 'hidden',
    marginTop: 8,
  },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  list: {
    paddingHorizontal: 16,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
  },
  iconBox: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctaPill: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
  },
  footer: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
