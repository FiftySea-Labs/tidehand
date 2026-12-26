import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  formatToolDenialSummary,
  formatToolLoopSummary,
  HOST_ERROR_CODE_PATTERN,
  type HostErrorDetails,
} from '@tidehand/i18n';
import * as Clipboard from 'expo-clipboard';
import type { MobileRunSummary } from '../features/runs/runHistoryStore';
import { formatMobileError, tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

/**
 * Calm L2 failure summary card for Mobile Run Detail screens.
 * Resolves localized actionable error messaging (including structured tool denial
 * and tool loop details) and displays sanitized technical diagnostic lines with
 * one-tap copy parity against Desktop RunFailureDiagnosis.
 */
export const RunDetailErrorCard = React.memo(function RunDetailErrorCard(props: {
  error?: string;
  errorDetail?: MobileRunSummary['errorDetail'];
  language: MobileLanguage;
  onCopied?: (message: string) => void;
}) {
  const { theme } = useMobileTheme();
  const { error, errorDetail, language, onCopied } = props;

  const rawErrorCode = typeof error === 'string' ? error.trim() : '';
  const displayError = useMemo(() => {
    if (rawErrorCode) {
      return HOST_ERROR_CODE_PATTERN.test(rawErrorCode)
        ? formatMobileError(language, rawErrorCode, errorDetail as HostErrorDetails | undefined).message
        : errorDetail?.message || rawErrorCode;
    }
    return errorDetail?.message;
  }, [errorDetail, language, rawErrorCode]);

  const diagnosticLines = useMemo(() => {
    const lines: string[] = [];
    const errRef =
      typeof errorDetail?.errRef === 'string' && errorDetail.errRef.trim() ? errorDetail.errRef.trim() : undefined;
    const codeLine =
      errRef && rawErrorCode && errRef.includes(rawErrorCode)
        ? errRef
        : [rawErrorCode || undefined, errRef ? `ref: ${errRef}` : undefined].filter(Boolean).join(' · ');
    if (codeLine) lines.push(`${tMobile(language, 'errors.turn.codeLabel')}: ${codeLine}`);

    const protocolMsg =
      typeof errorDetail?.protocolMessage === 'string' && errorDetail.protocolMessage.trim()
        ? errorDetail.protocolMessage.trim()
        : undefined;
    const reason =
      typeof errorDetail?.reason === 'string' && errorDetail.reason.trim() ? errorDetail.reason.trim() : undefined;
    const structuredSummary =
      formatToolLoopSummary(errorDetail?.toolLoop) ?? formatToolDenialSummary(errorDetail?.toolDenial);

    if (protocolMsg && protocolMsg !== displayError) {
      lines.push(`${tMobile(language, 'errors.turn.detailLabel')}: ${protocolMsg}`);
    } else if (reason && reason !== rawErrorCode && reason !== displayError) {
      lines.push(
        `${tMobile(language, 'errors.turn.detailLabel')}: ${structuredSummary ? `${reason} (${structuredSummary})` : reason}`,
      );
    } else if (structuredSummary) {
      lines.push(`${tMobile(language, 'errors.turn.detailLabel')}: ${structuredSummary}`);
    }
    return lines;
  }, [displayError, errorDetail, language, rawErrorCode]);

  if (!displayError) return null;

  const copyableText = [displayError, ...diagnosticLines].filter(Boolean).join('\n');

  return (
    <View
      testID="runDetail.errorCard"
      style={[styles.card, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
    >
      <View style={styles.row}>
        <Reicon name="alertCircle" color={theme.colors.dangerFg} size={17} boxSize={20} />
        <View style={styles.body}>
          <Text style={[styles.headline, { color: theme.colors.text }]}>{displayError}</Text>
          {diagnosticLines.length > 0 ? (
            <View style={styles.diagLines}>
              {diagnosticLines.map((line, idx) => (
                <Text
                  key={idx}
                  selectable
                  style={[
                    styles.diagLine,
                    { color: theme.colors.textSecondary, fontFamily: theme.typography.fontMono },
                  ]}
                >
                  {line}
                </Text>
              ))}
            </View>
          ) : null}
          <Pressable
            onPress={() => {
              void Clipboard.setStringAsync(copyableText || displayError).then(() => {
                onCopied?.(tMobile(language, 'mobile.runs.copiedError'));
              });
            }}
            hitSlop={6}
            style={styles.copyBtn}
          >
            <Text style={[styles.copyText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.runs.copyError')}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  body: {
    flex: 1,
    gap: 6,
  },
  headline: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  diagLines: {
    gap: 2,
  },
  diagLine: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  copyBtn: {
    alignSelf: 'flex-start',
  },
  copyText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
