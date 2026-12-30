import React from 'react';
import { Pressable, Text, View } from 'react-native';
import type { AttentionPresentation, LocalizedText } from '@tidehand/remote-protocol';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { attentionCardStyles as styles } from '../attention-card/styles';
import { AttentionSecondaryApprovalPills } from './AttentionTrustUpgradeButton';
import { resolveAttentionLocalizedText, translateAttentionKey } from './attentionCardHelpers';

export interface AttentionApprovalBodyProps {
  runId: string;
  language: MobileLanguage;
  presentation: AttentionPresentation;
  isSwitchOffer: boolean;
  delegatedToOwner: boolean;
  highRisk: boolean;
  armedHighRisk: boolean;
  missingContext: boolean;
  isTruncatedLocked: boolean;
  submitting: boolean;
  actionError: string | null;
  canRememberForRun: boolean;
  canRememberForSession: boolean;
  sessionScopeLabel?: LocalizedText;
  canUpgradeTrusted: boolean;
  onRespondSwitchOffer?: (params: { runId: string; accept: boolean }) => Promise<void>;
  onApproval: (decision: 'allow' | 'deny', rememberForSession?: boolean, rememberForRun?: boolean) => Promise<void>;
  onUpgradeTrusted?: () => void;
}

/**
 * Decision footer for non-input attention cards:
 * handles `SwitchOffer` accept/keep, delegated readonly waiting bar, and
 * two-tier primary + scoped-remember / trust-upgrade approval controls.
 */
export const AttentionApprovalBody = React.memo(function AttentionApprovalBody(props: AttentionApprovalBodyProps) {
  const {
    runId,
    language,
    presentation,
    isSwitchOffer,
    delegatedToOwner,
    highRisk,
    armedHighRisk,
    isTruncatedLocked,
    missingContext,
    submitting,
    actionError,
    canRememberForRun,
    canRememberForSession,
    sessionScopeLabel,
    canUpgradeTrusted,
    onRespondSwitchOffer,
    onApproval,
    onUpgradeTrusted,
  } = props;
  const { theme } = useMobileTheme();

  const translateAny = (key: string, params?: Record<string, string | number>) =>
    translateAttentionKey(language, key, params);
  const trLoc = (text: LocalizedText | undefined) => resolveAttentionLocalizedText(language, text);

  if (isSwitchOffer && onRespondSwitchOffer) {
    return (
      <View style={styles.actionsPrimaryRow}>
        <Pressable
          disabled={submitting}
          onPress={() => void onRespondSwitchOffer({ runId, accept: false })}
          style={[
            styles.btn,
            styles.btnSecondary,
            { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
            {translateMobile(language, 'attentionSwitchKeep')}
          </Text>
        </Pressable>
        <Pressable
          disabled={submitting}
          onPress={() => void onRespondSwitchOffer({ runId, accept: true })}
          style={[
            styles.btn,
            styles.btnPrimary,
            { backgroundColor: theme.colors.ctaNeutral, borderRadius: theme.radius.pill },
          ]}
        >
          <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14, fontWeight: '600' }}>
            {translateMobile(language, 'attentionSwitchAccept')}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (delegatedToOwner) {
    return (
      <View style={[styles.commandBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }}>
          {translateAny('attention.ui.waitingAdminPrompt')}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ gap: 8 }}>
      {missingContext ? (
        <Text style={{ color: theme.colors.textSecondary }}>{translateAny('attention.ui.insufficientContext')}</Text>
      ) : null}
      <View style={styles.actionsPrimaryRow}>
        <Pressable
          disabled={submitting}
          onPress={() => void onApproval('deny')}
          style={[
            styles.btn,
            styles.btnSecondary,
            { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
            {presentation.capabilities.denyLabel
              ? trLoc(presentation.capabilities.denyLabel)
              : translateAny('attention.ui.deny')}
          </Text>
        </Pressable>

        {!missingContext && (
          <Pressable
            disabled={submitting || isTruncatedLocked}
            onPress={() => void onApproval('allow')}
            style={[
              styles.btn,
              styles.btnPrimary,
              {
                backgroundColor:
                  highRisk && armedHighRisk ? theme.colors.danger : highRisk ? 'transparent' : theme.colors.ctaNeutral,
                borderWidth: highRisk && !armedHighRisk ? 1 : 0,
                borderColor: theme.colors.dangerBorderSoft,
                borderRadius: theme.radius.pill,
                opacity: submitting || isTruncatedLocked ? 0.45 : 1,
              },
            ]}
          >
            <Text
              style={{
                color:
                  highRisk && !armedHighRisk
                    ? theme.colors.dangerFg
                    : highRisk && armedHighRisk
                      ? theme.colors.onDanger
                      : theme.colors.onCtaNeutral,
                fontSize: 14,
                fontWeight: '600',
              }}
              numberOfLines={1}
            >
              {isTruncatedLocked
                ? translateAny('attention.ui.loadFullFirst')
                : highRisk
                  ? armedHighRisk
                    ? translateAny('attention.ui.highRiskMobileStep2')
                    : translateAny('attention.ui.highRiskMobileStep1')
                  : presentation.capabilities.allowOnceLabel
                    ? trLoc(presentation.capabilities.allowOnceLabel)
                    : translateAny('attention.ui.allowOnce')}
            </Text>
          </Pressable>
        )}
      </View>

      {!missingContext &&
      !isTruncatedLocked &&
      (canRememberForRun || canRememberForSession || canUpgradeTrusted || actionError) ? (
        <AttentionSecondaryApprovalPills
          language={language}
          disabled={submitting}
          errorText={actionError}
          runRememberLabel={canRememberForRun ? translateAny('attention.ui.allowForRun') : undefined}
          onRememberForRun={canRememberForRun ? () => void onApproval('allow', false, true) : undefined}
          sessionRememberLabel={
            canRememberForSession
              ? sessionScopeLabel
                ? translateAny('attention.ui.allowSessionScoped', { scope: trLoc(sessionScopeLabel) })
                : tMobile(language, 'mobile.inbox.forSession')
              : undefined
          }
          onRememberForSession={canRememberForSession ? () => void onApproval('allow', true, false) : undefined}
          onUpgradeTrusted={canUpgradeTrusted ? onUpgradeTrusted : undefined}
        />
      ) : null}
    </View>
  );
});
