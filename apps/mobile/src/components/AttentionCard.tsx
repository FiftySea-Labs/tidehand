import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  buildFallbackAttentionPresentation,
  DEVICE_LOCATION_REQUEST_TYPE,
  extractAttentionPresentation,
  formatBytesCompact,
  hasApprovalContext,
  parseAskUserQuestions,
  type LocalizedText,
} from '@tidehand/remote-protocol';
import { isHighRiskAttention, type MobileAttentionItem } from '../features/attention/attentionStore';
import {
  formatMobileAttentionExpiry,
  resolveMobileAttentionActorSubtitle,
  resolveMobileAttentionHeaderTitle,
  resolveMobileAttentionSourceIds,
} from '../features/attention/lineageHelpers';
import { canUpgradeAttentionToTrusted } from '../features/attention/trustUpgradeEligibility';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { AttentionApprovalBody } from './attention/AttentionApprovalBody';
import { AttentionLocationBody } from './attention/AttentionLocationBody';
import { AttentionScenarioPreview } from './attention/AttentionScenarioPreview';
import { AttentionStructuredInputBody } from './attention/AttentionStructuredInputBody';
import { useAttentionActionGuard } from './attention/AttentionTrustUpgradeButton';
import { useAttentionSwapGuard } from './attention/attentionSwapGuard';
import { resolveAttentionLocalizedText, translateAttentionKey } from './attention/attentionCardHelpers';
import { AttentionCardHeader } from './attention-card/AttentionCardHeader';
import { mapMobileAttentionIcon } from './attention-card/helpers';
import { attentionCardStyles as styles } from './attention-card/styles';

export { InteractiveUiBlockCard } from './attention-card/InteractiveUiBlockCard';

/**
 * Unified mobile semantic card for F10 tool approvals, structured inputs
 * (`ask_user`, `secret_handoff`, `mcp_setup`), `model_handoff`, `browser_handoff`,
 * and `SwitchOffer` model routing proposals.
 */
export const AttentionCard = React.memo(function AttentionCard(props: {
  item: MobileAttentionItem;
  language: MobileLanguage;
  compact?: boolean;
  omitThroughRunIds?: ReadonlySet<string> | readonly string[];
  hideDelegationBanner?: boolean;
  onRespond: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: {
      answer?: string;
      confirmedHighRisk?: boolean;
      rememberForRun?: boolean;
      rememberForSession?: boolean;
    },
  ) => Promise<void>;
  onRespondSwitchOffer?: (params: { runId: string; accept: boolean }) => Promise<void>;
  onLoadFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onOpenSource?: (botId?: string, flowId?: string, sessionId?: string) => void;
  onUpgradeTrusted?: () => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { item, language, onRespond, onLoadFullPayload, onUpgradeTrusted } = props;
  const [armedHighRisk, setArmedHighRisk] = useState(false);
  const [showFullParams, setShowFullParams] = useState(false);
  const [loadedFullJson, setLoadedFullJson] = useState<string | null>(null);
  const [fullPayloadUnlocked, setFullPayloadUnlocked] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const { submitting, actionError, clearActionError, runGuarded } = useAttentionActionGuard(language);
  const { isSwapGuardActive, isSwapGuardBlocked, recordDecisionSubmitted } = useAttentionSwapGuard(
    item.id,
    item.status === 'pending',
  );
  const effectiveSubmitting = submitting || isSwapGuardActive;

  useEffect(() => {
    setArmedHighRisk(false);
    setShowFullParams(false);
    setLoadedFullJson(null);
    setFullPayloadUnlocked(false);
    setLoadingFull(false);
    clearActionError();
  }, [clearActionError, item.id]);

  const translateAny = useCallback(
    (key: string, params?: Record<string, string | number>) => translateAttentionKey(language, key, params),
    [language],
  );
  const trLoc = useCallback(
    (text: LocalizedText | undefined) => resolveAttentionLocalizedText(language, text),
    [language],
  );

  const details = item.details ?? {};
  const isSwitchOffer = details.kind === 'switch_offer' || Boolean(details.switchOffer);
  const isInput = item.kind === 'input';
  const isLocationRequest = isInput && details.type === DEVICE_LOCATION_REQUEST_TYPE;
  const delegatedToOwner =
    !isInput && !isSwitchOffer && (item.approvalViewMode === 'readonly_waiting' || item.delegatedToOwner === true);
  const requestedByName =
    !props.hideDelegationBanner && typeof item.requestedByDisplayName === 'string' && item.requestedByDisplayName.trim()
      ? item.requestedByDisplayName.trim()
      : undefined;

  const presentation = useMemo(
    () => extractAttentionPresentation(details) ?? buildFallbackAttentionPresentation({ kind: item.kind, details }),
    [details, item.kind],
  );

  const highRisk =
    !isInput &&
    !isSwitchOffer &&
    !delegatedToOwner &&
    (presentation.capabilities.requireStrongConfirm || isHighRiskAttention(item));
  const missingContext = !isInput && !isSwitchOffer && !delegatedToOwner && !hasApprovalContext(presentation);
  const isTruncatedLocked =
    !isInput && !isSwitchOffer && !delegatedToOwner && presentation.technical.truncated && !fullPayloadUnlocked;

  const sessionScope =
    !isInput && !isSwitchOffer && !delegatedToOwner && !highRisk ? presentation.capabilities.sessionScope : undefined;
  const canRememberForRun =
    !isInput &&
    !isSwitchOffer &&
    !delegatedToOwner &&
    !highRisk &&
    details.runApprovalEligible === true &&
    details.destructive !== true;
  const canRememberForSession =
    Boolean(sessionScope) ||
    (!isInput && !isSwitchOffer && !delegatedToOwner && !highRisk && details.sessionApprovalEligible === true);

  const isSecretHandoff =
    isInput && (details.type === 'secret_handoff' || (details.secretHandoff === true && details.type !== 'mcp_setup'));
  const isMcpSetup = isInput && details.type === 'mcp_setup';
  const askQuestions = useMemo(
    () => (isInput && details.type === 'ask_user' ? parseAskUserQuestions(details.questions) : []),
    [details.questions, details.type, isInput],
  );
  const isAskUser = askQuestions.length > 0;
  const rawArgsText = delegatedToOwner ? undefined : (loadedFullJson ?? presentation.technical.rawArguments);

  const { sourceBotId, sourceFlowId, sourceSessionId } = resolveMobileAttentionSourceIds(details);
  const expiryText = useMemo(
    () => formatMobileAttentionExpiry(item.expiresAt, translateAny),
    [item.expiresAt, translateAny],
  );

  const handleLoadFull = useCallback(async () => {
    if (!onLoadFullPayload || loadingFull) return;
    setLoadingFull(true);
    try {
      const res = await onLoadFullPayload(item.id);
      if (res) {
        setLoadedFullJson(res.rawArguments);
        setFullPayloadUnlocked(res.truncated === false || res.capped === true);
        setShowFullParams(true);
      }
    } finally {
      setLoadingFull(false);
    }
  }, [item.id, loadingFull, onLoadFullPayload]);

  const canUpgradeTrusted = canUpgradeAttentionToTrusted({
    hasUpgradeHandler: Boolean(onUpgradeTrusted),
    kind: item.kind,
    isSwitchOffer,
    isLocationRequest,
    delegatedToOwner,
    category: presentation.category,
    details,
  });

  const handleApproval = useCallback(
    async (decision: 'allow' | 'deny', rememberForSession = false, rememberForRun = false) => {
      if (
        submitting ||
        isSwapGuardBlocked() ||
        delegatedToOwner ||
        (decision === 'allow' && (isTruncatedLocked || missingContext))
      )
        return;
      if (decision === 'allow' && highRisk && !armedHighRisk) {
        if (Platform.OS === 'ios') {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {
            // Best-effort haptics
          });
        }
        setArmedHighRisk(true);
        return;
      }
      await runGuarded(async () => {
        if (isSwapGuardBlocked()) return;
        recordDecisionSubmitted();
        if (Platform.OS === 'ios') {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
            // Best-effort haptics
          });
        }
        setArmedHighRisk(false);
        await onRespond(item.id, decision, {
          confirmedHighRisk: decision === 'allow' && highRisk,
          ...(rememberForRun && decision === 'allow' && canRememberForRun ? { rememberForRun: true } : {}),
          ...(rememberForSession && decision === 'allow' && canRememberForSession ? { rememberForSession: true } : {}),
        });
      });
    },
    [
      armedHighRisk,
      canRememberForRun,
      canRememberForSession,
      highRisk,
      isSwapGuardBlocked,
      isTruncatedLocked,
      missingContext,
      delegatedToOwner,
      item.id,
      onRespond,
      recordDecisionSubmitted,
      runGuarded,
      submitting,
    ],
  );

  const handleRespondAllowAnswer = useCallback(
    async (answer: string) => {
      if (isSwapGuardBlocked()) return;
      recordDecisionSubmitted();
      await onRespond(item.id, 'allow', { answer });
    },
    [isSwapGuardBlocked, item.id, onRespond, recordDecisionSubmitted],
  );

  const handleDeny = useCallback(() => handleApproval('deny'), [handleApproval]);

  const headerTitle = resolveMobileAttentionHeaderTitle({
    isSwitchOffer,
    isLocationRequest,
    intentTitle: trLoc(presentation.intentTitle),
    switchOfferLabel: tMobile(language, 'mobile.inbox.modelSwitchOffer'),
    locationLabel: tMobile(language, 'mobile.inbox.locationRequested'),
  });

  const isHighContrast = theme.highContrastBoost || theme.presetId === 'high-contrast';
  const actorSubtitle = resolveMobileAttentionActorSubtitle(item, presentation.actorLabel, translateAny, {
    omitRoot: props.compact === true,
    omitThroughRunIds: props.omitThroughRunIds,
  });

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surfaceL3,
          borderColor: theme.colors.border,
          borderWidth: isHighContrast ? 1 : StyleSheet.hairlineWidth,
          borderRadius: props.compact ? 18 : 20,
        },
      ]}
    >
      {/* Layer 1: Intent Header */}
      <AttentionCardHeader
        iconName={isLocationRequest ? 'mapPin' : mapMobileAttentionIcon(presentation.icon, highRisk)}
        iconColor={
          highRisk ? theme.colors.danger : isLocationRequest ? theme.colors.accent : theme.colors.textSecondary
        }
        headerTitle={headerTitle}
        actorSubtitle={actorSubtitle || undefined}
        highRisk={highRisk}
        showMediumRisk={!isInput && !isSwitchOffer && presentation.risk.level === 'medium'}
        highRiskLabel={translateAny('attention.risk.high')}
        mediumRiskLabel={translateAny('attention.risk.medium')}
        expiryText={expiryText || undefined}
        canClose={item.status === 'pending' && isInput && !effectiveSubmitting}
        language={language}
        onClose={() => void handleDeny()}
      />

      <View style={styles.body}>
        {requestedByName ? (
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
            {translateAny('attention.ui.requestedBy', { name: requestedByName })}
          </Text>
        ) : null}

        {/* Layer 1b: Risk / Blocking Reasons */}
        {presentation.risk.reasons.length > 0 ? (
          <View style={[styles.reasonRail, { borderLeftColor: highRisk ? theme.colors.danger : theme.colors.warning }]}>
            <Text
              style={{
                color: highRisk ? theme.colors.dangerFg : theme.colors.warningFg,
                fontSize: 12.5,
                lineHeight: 18,
                fontWeight: '500',
              }}
            >
              {presentation.risk.reasons.map((r) => trLoc(r)).join(' · ')}
            </Text>
          </View>
        ) : null}

        {/* Layer 2: Scenario-Specific Preview */}
        <AttentionScenarioPreview
          itemId={item.id}
          isSwitchOffer={isSwitchOffer}
          isAskUser={isAskUser}
          details={details}
          preview={presentation.preview}
          language={language}
        />

        {/* Truncation Guard */}
        {isTruncatedLocked ? (
          <View style={[styles.reasonBox, { backgroundColor: theme.colors.warningBg, gap: 8 }]}>
            <Text style={{ color: theme.colors.warningFg, fontSize: 12, lineHeight: 17, fontWeight: '500' }}>
              {translateAny('attention.ui.truncatedWarning', {
                size: formatBytesCompact(presentation.technical.fullByteLength ?? 0),
              })}
            </Text>
            {onLoadFullPayload ? (
              <Pressable
                disabled={loadingFull}
                onPress={() => void handleLoadFull()}
                style={[styles.loadFullBtn, { borderColor: theme.colors.warningFg }]}
              >
                <Text style={{ color: theme.colors.warningFg, fontSize: 12, fontWeight: '600' }}>
                  {loadingFull
                    ? translateAny('attention.ui.loadingFullPayload')
                    : translateAny('attention.ui.loadFullPayload')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Layer 3: Collapsed Raw Technical Details */}
        {rawArgsText && !isAskUser && !isSecretHandoff && !isSwitchOffer ? (
          <View style={{ gap: 6 }}>
            <Pressable onPress={() => setShowFullParams((v) => !v)} hitSlop={6} style={styles.techToggleRow}>
              <Reicon
                name={showFullParams ? 'chevronDown' : 'chevronRight'}
                color={theme.colors.muted}
                size={14}
                boxSize={16}
              />
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                {showFullParams
                  ? translateAny('attention.ui.hideRawParams')
                  : translateAny('attention.ui.inspectRawParams')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 11, fontFamily: theme.typography.fontMono }}>
                {presentation.technical.toolName}
              </Text>
            </Pressable>
            {showFullParams ? (
              <View
                style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
              >
                <Text
                  selectable
                  style={{ color: theme.colors.codeText, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                >
                  {rawArgsText}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Layer 4: Location / Structured Inputs / Decision Actions */}
        {isLocationRequest ? (
          <AttentionLocationBody
            itemId={item.id}
            language={language}
            sourceBotId={sourceBotId}
            sourceSessionId={sourceSessionId}
            submitting={effectiveSubmitting}
            actionError={actionError}
            runGuarded={runGuarded}
            onRespondAllow={handleRespondAllowAnswer}
            onDeny={handleDeny}
          />
        ) : isInput ? (
          <AttentionStructuredInputBody
            itemId={item.id}
            language={language}
            details={details}
            isSecretHandoff={isSecretHandoff}
            isMcpSetup={isMcpSetup}
            isAskUser={isAskUser}
            askQuestions={askQuestions}
            submitting={effectiveSubmitting}
            actionError={actionError}
            runGuarded={runGuarded}
            onRespondAllow={handleRespondAllowAnswer}
            onDeny={handleDeny}
          />
        ) : (
          <AttentionApprovalBody
            runId={item.runId}
            language={language}
            presentation={presentation}
            isSwitchOffer={isSwitchOffer}
            delegatedToOwner={delegatedToOwner}
            highRisk={highRisk}
            armedHighRisk={armedHighRisk}
            missingContext={missingContext}
            isTruncatedLocked={isTruncatedLocked}
            submitting={effectiveSubmitting}
            actionError={actionError}
            canRememberForRun={canRememberForRun}
            canRememberForSession={canRememberForSession}
            sessionScopeLabel={sessionScope?.label}
            canUpgradeTrusted={
              !missingContext &&
              canUpgradeTrusted &&
              item.status === 'pending' &&
              (item.expiresAt === undefined || item.expiresAt > Date.now())
            }
            onRespondSwitchOffer={
              props.onRespondSwitchOffer
                ? (params) => {
                    if (isSwapGuardBlocked()) return Promise.resolve();
                    return runGuarded(async () => {
                      if (isSwapGuardBlocked()) return;
                      recordDecisionSubmitted();
                      await props.onRespondSwitchOffer!(params);
                    });
                  }
                : undefined
            }
            onApproval={handleApproval}
            onUpgradeTrusted={
              onUpgradeTrusted
                ? () => {
                    if (isSwapGuardBlocked()) return;
                    if (item.expiresAt !== undefined && item.expiresAt <= Date.now()) return;
                    void runGuarded(async () => {
                      if (isSwapGuardBlocked()) return;
                      recordDecisionSubmitted();
                      await onUpgradeTrusted();
                    });
                  }
                : undefined
            }
          />
        )}

        {props.onOpenSource && (sourceBotId || sourceFlowId) ? (
          <Pressable
            onPress={() => props.onOpenSource!(sourceBotId, sourceFlowId, sourceSessionId)}
            style={styles.sourceLink}
            hitSlop={6}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
              {translateMobile(language, 'attentionOpenSource')} →
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});
