import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { HOST_ERROR_CODE_PATTERN, type HostErrorDetails } from '@tidehand/i18n';
import type { MobileChatMessage } from '../../features/bots/botChatStore';
import { formatMobileError, tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Settled inline Bot-to-Bot delegation summary card rendered inside the BOT transcript.
 * Supports expanding long summaries and tapping `Inspect run` to open `/runs/[childRunId]`.
 */
export const BotDelegationResultCard = React.memo(function BotDelegationResultCard(props: {
  msg: MobileChatMessage;
  language: MobileLanguage;
  onLongPress: (msg: MobileChatMessage) => void;
}) {
  const { msg, language, onLongPress } = props;
  const { theme } = useMobileTheme();
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);

  const d = msg.delegation;
  if (!d) return null;

  const isErr = d.status === 'failed' || d.status === 'interrupted' || Boolean(d.error && !d.resultExcerpt);
  const rawError = d.error?.trim() ?? '';
  const formattedErrorText =
    rawError && !d.resultExcerpt?.trim()
      ? HOST_ERROR_CODE_PATTERN.test(rawError)
        ? formatMobileError(language, rawError, d.errorDetail as HostErrorDetails | undefined).message
        : rawError
      : '';
  const summaryText = d.resultExcerpt?.trim() || formattedErrorText || d.requestSummary;
  const durLabel =
    typeof d.durationMs === 'number'
      ? d.durationMs < 1000
        ? `${d.durationMs}ms`
        : `${Math.round(d.durationMs / 1000)}s`
      : undefined;
  const statusText =
    d.status === 'succeeded'
      ? tMobile(language, 'mobile.bots.done')
      : d.status === 'cancelled'
        ? tMobile(language, 'domain.status.cancelled')
        : d.status === 'interrupted'
          ? tMobile(language, 'domain.status.interrupted')
          : d.status === 'failed'
            ? tMobile(language, 'domain.status.failed')
            : d.status;

  return (
    <Pressable onLongPress={() => onLongPress(msg)} style={{ marginVertical: 4 }}>
      <View
        style={{
          borderLeftWidth: 2,
          borderLeftColor: isErr ? theme.colors.danger : theme.colors.fieldBorder,
          paddingLeft: 12,
          paddingVertical: 3,
          gap: 5,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
            <Reicon name="bots" color={theme.colors.muted} size={14} boxSize={16} />
            <Text
              style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600', flexShrink: 1 }}
              numberOfLines={1}
            >
              {d.targetBotName}
            </Text>
            <Text
              style={{
                color: isErr ? theme.colors.dangerFg : theme.colors.muted,
                fontSize: 11.5,
                fontWeight: '500',
                fontVariant: ['tabular-nums'],
              }}
            >
              · {statusText}
              {durLabel ? ` · ${durLabel}` : ''}
            </Text>
          </View>
          {d.childRunId ? (
            <Pressable
              testID={`delegation.inspect.${d.childRunId}`}
              onPress={() => router.push(`/runs/${encodeURIComponent(d.childRunId)}` as Href)}
              hitSlop={8}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                {tMobile(language, 'mobile.runs.inspectProcess')}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={12} boxSize={14} />
            </Pressable>
          ) : null}
        </View>
        {summaryText ? (
          <>
            <Text
              style={{
                color: isErr ? theme.colors.dangerFg : theme.colors.textSecondary,
                fontSize: 13,
                lineHeight: 19,
              }}
              numberOfLines={expanded ? undefined : 6}
            >
              {summaryText}
            </Text>
            {summaryText.length > 200 || summaryText.split('\n').length > 6 ? (
              <Pressable
                onPress={() => setExpanded((v) => !v)}
                hitSlop={6}
                style={{ alignSelf: 'flex-start', paddingTop: 2 }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                  {expanded
                    ? tMobile(language, 'common.longMsg.collapse')
                    : tMobile(language, 'common.longMsg.expandReply')}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : null}
      </View>
    </Pressable>
  );
});
