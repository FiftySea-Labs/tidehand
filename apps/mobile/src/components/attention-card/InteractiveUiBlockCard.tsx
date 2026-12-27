import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { SandboxedWebView } from '../rich-content/SandboxedWebView';
import { normalizeMobileActionCard, normalizeProactiveFeedbackBlock } from '@tidehand/remote-protocol';
import {
  buildMobileA2uiSubmission,
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  extractMobileA2uiCardSpec,
  isArtifactNavigationAllowed,
  type A2uiSurfaceActionInput,
  type MobileA2uiAction,
} from '../../features/attention/attentionStore';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { getSharedMobilePrefsStorage } from '../../transport/persistentStorage';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MobileMarkdownImage } from '../rich-content/MobileMarkdownImage';
import { SimpleMediaPreviewModal, type MobileArtifactPreviewPayload } from '../rich-content/SimpleMediaPreviewModal';
import { MobileImageGenerationBlock, type MobileImageGenerationBlockData } from '../ImageGenerationBlock';
import { MobileActionsBlockCard } from '../MobileActionsBlockCard';
import { ProactiveFeedbackBlockCard } from '../ProactiveFeedbackBlockCard';
import { Reicon } from '../Reicon';
import { attentionCardStyles as styles } from './styles';

const INLINE_A2UI_DISMISSED_KEY_PREFIX = 'tidehand.a2ui.dismissed.v1:';

function readInlineDismissedMobile(storageKey: string): boolean {
  try {
    return getSharedMobilePrefsStorage().getItemSync(storageKey) === '1';
  } catch {
    return false;
  }
}

function writeInlineDismissedMobile(storageKey: string, dismissed: boolean): void {
  try {
    const store = getSharedMobilePrefsStorage();
    if (dismissed) {
      void Promise.resolve(store.setItem(storageKey, '1')).catch(() => {});
    } else {
      void Promise.resolve(store.removeItem(storageKey)).catch(() => {});
    }
  } catch {
    // Best-effort local preference persistence.
  }
}

/**
 * Interactive A2UI declarative card & zero-egress HTML Artifact fallback renderer (M10).
 */
export const InteractiveUiBlockCard = React.memo(function InteractiveUiBlockCard(props: {
  block: Record<string, unknown>;
  language: MobileLanguage;
  runId?: string;
  messageId?: string;
  botId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
  disabled?: boolean;
  canDownloadAttachments?: boolean;
  onDownloadAttachment?: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    onProgress?: (percent: number) => void,
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: A2uiSurfaceActionInput) => Promise<void>;
  onProactiveFeedbackAction?: (input: {
    blockId: string;
    messageId?: string;
    action: 'act' | 'dismiss' | 'throttle' | 'pause';
    actionId?: string;
    prompt?: string;
  }) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { block, language } = props;
  const fallbackSubmitLabel = translateMobile(language, 'attentionSubmit');
  const a2uiSpec = useMemo(
    () => (String(block.kind ?? '') === 'a2ui' ? extractMobileA2uiCardSpec(block, fallbackSubmitLabel) : null),
    [block, fallbackSubmitLabel],
  );
  const blockIdKey = typeof block.id === 'string' ? block.id : '';
  const persistedSubmittedAction = block.submittedAction as
    | { name?: unknown; actionLabel?: unknown; summary?: unknown }
    | undefined;
  const persistedSubmittedLabel =
    typeof persistedSubmittedAction?.actionLabel === 'string' && persistedSubmittedAction.actionLabel.trim()
      ? persistedSubmittedAction.actionLabel.trim()
      : typeof persistedSubmittedAction?.summary === 'string' && persistedSubmittedAction.summary.trim()
        ? persistedSubmittedAction.summary.trim()
        : typeof persistedSubmittedAction?.name === 'string' && persistedSubmittedAction.name.trim()
          ? persistedSubmittedAction.name.trim()
          : null;

  const persistedDismissed = typeof block.dismissedAt === 'number' && Number.isFinite(block.dismissedAt);
  const isInlineMarkdownBlock = blockIdKey.startsWith('md-a2ui-');
  const inlineStorageKey = `${INLINE_A2UI_DISMISSED_KEY_PREFIX}${props.messageId ?? props.runId ?? ''}:${blockIdKey}`;

  const [fieldValues, setFieldValues] = useState<Record<string, unknown>>(() => ({
    ...(a2uiSpec?.initialValues ?? {}),
  }));
  const [submittedLabel, setSubmittedLabel] = useState<string | null>(persistedSubmittedLabel);
  const [submittedExpanded, setSubmittedExpanded] = useState<boolean>(false);
  const [dismissed, setDismissed] = useState<boolean>(
    !persistedSubmittedLabel &&
      (persistedDismissed || (isInlineMarkdownBlock && readInlineDismissedMobile(inlineStorageKey))),
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [showHtmlSource, setShowHtmlSource] = useState(false);
  const [fullscreenArtifact, setFullscreenArtifact] = useState<MobileArtifactPreviewPayload | null>(null);
  const initialArtifactHeight =
    typeof props.block.height === 'number' && Number.isFinite(props.block.height)
      ? Math.max(140, Math.min(560, Math.round(props.block.height)))
      : 260;
  const [artifactHeight, setArtifactHeight] = useState<number>(initialArtifactHeight);
  const prevBlockIdRef = useRef<string>(blockIdKey);
  const prevPersistedDismissedRef = useRef<boolean>(persistedDismissed);

  useEffect(() => {
    if (prevBlockIdRef.current !== blockIdKey) {
      prevBlockIdRef.current = blockIdKey;
      prevPersistedDismissedRef.current = persistedDismissed;
      setFieldValues({ ...(a2uiSpec?.initialValues ?? {}) });
      setSubmittedLabel(persistedSubmittedLabel);
      setSubmittedExpanded(false);
      setDismissed(
        !persistedSubmittedLabel &&
          (persistedDismissed || (isInlineMarkdownBlock && readInlineDismissedMobile(inlineStorageKey))),
      );
      setSubmitting(false);
      setSubmitError(null);
      return;
    }
    if (persistedSubmittedLabel) {
      setSubmittedLabel((prev) => {
        if (!prev) setSubmittedExpanded(false);
        return persistedSubmittedLabel;
      });
      setDismissed(false);
      prevPersistedDismissedRef.current = false;
    } else if (persistedDismissed !== prevPersistedDismissedRef.current) {
      prevPersistedDismissedRef.current = persistedDismissed;
      setDismissed(persistedDismissed);
    }
  }, [
    a2uiSpec?.initialValues,
    blockIdKey,
    inlineStorageKey,
    isInlineMarkdownBlock,
    persistedDismissed,
    persistedSubmittedLabel,
  ]);

  const kind = String(block.kind ?? '');
  const title =
    typeof block.title === 'string' ? block.title : kind === 'artifact' ? 'HTML Artifact' : 'Interactive card';

  if (kind === 'image_generation' && props.onDownloadAttachment) {
    return (
      <MobileImageGenerationBlock
        block={block as unknown as MobileImageGenerationBlockData}
        language={language}
        canDownload={props.canDownloadAttachments !== false}
        onDownloadAttachment={props.onDownloadAttachment}
      />
    );
  }

  if (kind === 'artifact' || typeof block.html === 'string') {
    const rawHtml = typeof block.html === 'string' ? block.html : '';
    const htmlOmitted = block.htmlOmitted === true && !rawHtml;
    const themeCss = buildMobileArtifactThemeCss(theme);
    const sandboxed = htmlOmitted ? '' : buildSandboxedArtifactHtml(rawHtml, { themeCss, enableResizeBridge: true });
    return (
      <>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.border, borderRadius: 16 },
          ]}
        >
          <View
            style={[styles.banner, { backgroundColor: theme.colors.surfaceL2, borderBottomColor: theme.colors.border }]}
          >
            <Text
              style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600', flex: 1 }}
              numberOfLines={1}
            >
              {title}
            </Text>
            {!htmlOmitted ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <Pressable
                  onPress={() =>
                    setFullscreenArtifact({
                      name: `${title}.html`,
                      mimeType: 'text/html',
                      kind: 'html',
                      text: rawHtml,
                    })
                  }
                  hitSlop={8}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.inbox.expand')}
                  </Text>
                </Pressable>
                <Pressable onPress={() => setShowHtmlSource((v) => !v)} hitSlop={8}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {showHtmlSource
                      ? tMobile(language, 'mobile.inbox.preview')
                      : tMobile(language, 'mobile.inbox.source')}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
          {htmlOmitted ? (
            <View style={styles.body}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }}>
                {tMobile(language, 'common.media.artifactHtmlOmitted')}
              </Text>
            </View>
          ) : showHtmlSource ? (
            <View style={styles.body}>
              <View
                style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
              >
                <Text
                  selectable
                  style={{ color: theme.colors.codeText, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                  numberOfLines={18}
                >
                  {rawHtml}
                </Text>
              </View>
            </View>
          ) : (
            <View style={{ height: artifactHeight, backgroundColor: theme.colors.surface }}>
              <SandboxedWebView
                language={language}
                originWhitelist={['about:blank', 'data:*']}
                source={{ html: sandboxed }}
                javaScriptEnabled
                domStorageEnabled={false}
                mixedContentMode="never"
                allowFileAccess={false}
                onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
                onMessage={(ev) => {
                  try {
                    const parsed = JSON.parse(ev.nativeEvent.data) as { type?: string; height?: number };
                    if (
                      parsed.type === 'artifact/resize' &&
                      typeof parsed.height === 'number' &&
                      Number.isFinite(parsed.height)
                    ) {
                      setArtifactHeight(Math.max(140, Math.min(560, Math.round(parsed.height))));
                    }
                  } catch {
                    // Ignore malformed guest messages.
                  }
                }}
                style={{ flex: 1, backgroundColor: theme.colors.surface }}
              />
            </View>
          )}
        </View>
        <SimpleMediaPreviewModal
          payload={fullscreenArtifact}
          language={language}
          onClose={() => setFullscreenArtifact(null)}
        />
      </>
    );
  }

  if (kind === 'mobile_actions') {
    const parsedCard = normalizeMobileActionCard(block);
    if (!parsedCard) return null;
    return <MobileActionsBlockCard block={parsedCard} language={language} />;
  }

  if (kind === 'proactive_feedback') {
    const parsedProactive = normalizeProactiveFeedbackBlock(block);
    if (!parsedProactive) return null;
    return (
      <ProactiveFeedbackBlockCard
        block={parsedProactive}
        language={language}
        onFeedbackAction={
          props.onProactiveFeedbackAction
            ? (act) => props.onProactiveFeedbackAction!({ ...act, messageId: props.messageId })
            : undefined
        }
      />
    );
  }

  if (kind !== 'a2ui' || !a2uiSpec) return null;

  const blockId = typeof block.id === 'string' ? block.id : `a2ui-${Date.now()}`;
  const locked = props.disabled === true || submitting || Boolean(submittedLabel);

  function setFieldValue(fieldId: string, value: unknown) {
    if (locked) return;
    setSubmitError(null);
    setFieldValues((prev) => ({ ...prev, [fieldId]: value }));
  }

  async function fireAction(act: MobileA2uiAction) {
    if (locked || !a2uiSpec) return;
    if (act.validates) {
      const missing = a2uiSpec.fields
        .filter((f) => {
          if (!f.required) return false;
          const v = fieldValues[f.id];
          if (v === undefined || v === null) return true;
          if (typeof v === 'string') return v.trim().length === 0;
          if (Array.isArray(v)) return v.length === 0;
          return false;
        })
        .map((f) => f.label || f.id);
      if (missing.length > 0) {
        setSubmitError(tMobile(language, 'mobile.inbox.completeRequiredFields', { fields: missing.join(', ') }));
        return;
      }
    }

    const {
      values: resolvedContext,
      summary,
      displayText,
      cardAction,
    } = buildMobileA2uiSubmission(a2uiSpec, act, fieldValues, language);

    const activeBlockKey = blockIdKey;
    setSubmitError(null);
    setSubmitting(true);
    try {
      await props.onSubmitA2ui({
        blockId,
        surfaceId: a2uiSpec.surfaceId,
        sourceComponentId: act.sourceComponentId,
        actionName: act.name,
        actionLabel: cardAction.actionLabel,
        values: resolvedContext,
        summary,
        displayText,
        cardAction,
        runId: props.runId,
        messageId: props.messageId,
        botId: props.botId,
        sessionId: props.sessionId,
        groupChatId: props.groupChatId,
        groupSessionId: props.groupSessionId,
      });
      if (prevBlockIdRef.current === activeBlockKey) {
        setSubmittedExpanded(false);
        setSubmittedLabel(cardAction.actionLabel);
      }
    } catch (err) {
      if (prevBlockIdRef.current === activeBlockKey) {
        setSubmitError(formatRemoteErrorMessage(err, language));
      }
    } finally {
      if (prevBlockIdRef.current === activeBlockKey) {
        setSubmitting(false);
      }
    }
  }

  async function toggleDismiss(nextDismissed: boolean) {
    if (submitting || submittedLabel || !a2uiSpec) return;
    setDismissed(nextDismissed);
    if (isInlineMarkdownBlock) {
      writeInlineDismissedMobile(inlineStorageKey, nextDismissed);
      return;
    }
    try {
      await props.onSubmitA2ui({
        blockId: blockIdKey || a2uiSpec.surfaceId,
        surfaceId: a2uiSpec.surfaceId,
        dismiss: nextDismissed,
        runId: props.runId,
        messageId: props.messageId,
        botId: props.botId,
        sessionId: props.sessionId,
        groupChatId: props.groupChatId,
        groupSessionId: props.groupSessionId,
      });
    } catch {
      // Keep local collapsed state even if host is temporarily offline.
    }
  }

  if (dismissed && !submittedLabel) {
    return (
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border, borderRadius: 14 },
        ]}
      >
        <View style={[styles.banner, { backgroundColor: 'transparent', borderBottomWidth: 0 }]}>
          <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '500', flex: 1 }} numberOfLines={1}>
            {a2uiSpec.title} · {tMobile(language, 'mobile.base.formDismissed')}
          </Text>
          <Pressable onPress={() => void toggleDismiss(false)} hitSlop={8}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
              {tMobile(language, 'mobile.base.formRestore')}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const isSubmitted = Boolean(submittedLabel);
  const hasSubmittedDetails = Boolean(a2uiSpec.description || (a2uiSpec.images && a2uiSpec.images.length > 0));
  const showSubmittedBody = !isSubmitted || (submittedExpanded && hasSubmittedDetails);

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: isSubmitted ? theme.colors.surfaceL2 : theme.colors.surfaceL3,
          borderColor: theme.colors.border,
          borderRadius: isSubmitted ? 14 : 18,
        },
      ]}
    >
      <View
        style={[
          styles.banner,
          {
            backgroundColor: isSubmitted ? 'transparent' : theme.colors.surfaceL2,
            borderBottomColor: theme.colors.border,
            borderBottomWidth: showSubmittedBody ? StyleSheet.hairlineWidth : 0,
          },
        ]}
      >
        <Text
          style={{
            color: isSubmitted ? theme.colors.textSecondary : theme.colors.text,
            fontSize: 13,
            fontWeight: '600',
            flex: 1,
          }}
          numberOfLines={1}
        >
          {a2uiSpec.title}
        </Text>
        {submittedLabel ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, maxWidth: '62%' }}>
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.successFg, fontSize: 11.5, fontWeight: '600', flexShrink: 1 }}
            >
              ✓ {submittedLabel}
            </Text>
            {hasSubmittedDetails ? (
              <Pressable
                onPress={() => setSubmittedExpanded((v) => !v)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityState={{ expanded: submittedExpanded }}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}
              >
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '500' }}>
                  {submittedExpanded
                    ? tMobile(language, 'common.longMsg.collapse')
                    : tMobile(language, 'common.action.viewDetails')}
                </Text>
                <Reicon
                  name={submittedExpanded ? 'chevronUp' : 'chevronDown'}
                  color={theme.colors.muted}
                  size={12}
                  boxSize={14}
                />
              </Pressable>
            ) : null}
          </View>
        ) : !props.disabled && !submitting ? (
          <Pressable
            onPress={() => void toggleDismiss(true)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.close')}
          >
            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={20} />
          </Pressable>
        ) : null}
      </View>
      {showSubmittedBody ? (
        <View style={styles.body}>
          {a2uiSpec.description ? (
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }}>
              {a2uiSpec.description}
            </Text>
          ) : null}

          {a2uiSpec.images && a2uiSpec.images.length > 0 ? (
            <View style={{ gap: 8 }}>
              {a2uiSpec.images.map((img) => (
                <MobileMarkdownImage
                  key={img.id}
                  alt={img.alt ?? ''}
                  url={img.url}
                  language={language}
                  remoteImagesEnabled={false}
                />
              ))}
            </View>
          ) : null}

          {submittedLabel ? null : (
            <>
              {a2uiSpec.fields.map((field) => {
                const rawVal = fieldValues[field.id];
                if (field.kind === 'single_select' || field.kind === 'multi_select') {
                  const selectedList = Array.isArray(rawVal)
                    ? rawVal.map(String)
                    : typeof rawVal === 'string' && rawVal
                      ? [rawVal]
                      : [];
                  return (
                    <View key={field.id} style={{ gap: 6 }}>
                      {field.label ? (
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                          {field.label}
                          {field.required ? ' *' : ''}
                        </Text>
                      ) : null}
                      <View style={styles.optionRow}>
                        {(field.options ?? []).map((opt) => {
                          const active = selectedList.includes(opt.value);
                          return (
                            <Pressable
                              key={opt.value}
                              disabled={locked}
                              onPress={() => {
                                if (field.kind === 'single_select') {
                                  setFieldValue(field.id, a2uiSpec.isStructured ? [opt.value] : opt.value);
                                } else {
                                  const next = active
                                    ? selectedList.filter((item) => item !== opt.value)
                                    : [...selectedList, opt.value];
                                  setFieldValue(field.id, next);
                                }
                              }}
                              style={[
                                styles.optionChip,
                                {
                                  backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                                  borderColor: active ? theme.colors.accent : theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 13 }}>
                                {active ? `✓ ${opt.label}` : opt.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  );
                }
                if (field.kind === 'slider') {
                  const min = field.min ?? 0;
                  const max = field.max ?? min + 100;
                  const step = field.step ?? 1;
                  const currentNum =
                    typeof rawVal === 'number' && Number.isFinite(rawVal)
                      ? rawVal
                      : typeof rawVal === 'string' && rawVal.trim() && Number.isFinite(Number(rawVal))
                        ? Number(rawVal)
                        : min;
                  const clamped = Math.max(min, Math.min(max, currentNum));
                  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0;
                  const adjust = (delta: number) => {
                    const next = Math.max(min, Math.min(max, Number((clamped + delta).toFixed(6))));
                    setFieldValue(field.id, next);
                  };
                  return (
                    <View key={field.id} style={{ gap: 6 }}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                          {field.label}
                          {field.required ? ' *' : ''}
                        </Text>
                        <Text
                          style={{
                            color: theme.colors.text,
                            fontSize: 12.5,
                            fontWeight: '600',
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {clamped}
                        </Text>
                      </View>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <Pressable
                          disabled={locked || clamped <= min}
                          onPress={() => adjust(-step)}
                          style={[
                            styles.optionChip,
                            {
                              minWidth: 34,
                              alignItems: 'center',
                              backgroundColor: theme.colors.quiet,
                              borderColor: theme.colors.border,
                              opacity: locked || clamped <= min ? 0.45 : 1,
                            },
                          ]}
                        >
                          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>−</Text>
                        </Pressable>
                        <View
                          style={{
                            flex: 1,
                            height: 6,
                            borderRadius: 3,
                            backgroundColor: theme.colors.quiet,
                            overflow: 'hidden',
                          }}
                        >
                          <View
                            style={{
                              width: `${pct}%`,
                              height: '100%',
                              backgroundColor: theme.colors.accent,
                              borderRadius: 3,
                            }}
                          />
                        </View>
                        <Pressable
                          disabled={locked || clamped >= max}
                          onPress={() => adjust(step)}
                          style={[
                            styles.optionChip,
                            {
                              minWidth: 34,
                              alignItems: 'center',
                              backgroundColor: theme.colors.quiet,
                              borderColor: theme.colors.border,
                              opacity: locked || clamped >= max ? 0.45 : 1,
                            },
                          ]}
                        >
                          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>+</Text>
                        </Pressable>
                      </View>
                    </View>
                  );
                }
                if (field.kind === 'toggle') {
                  const checked = rawVal === true;
                  return (
                    <Pressable
                      key={field.id}
                      disabled={locked}
                      onPress={() => setFieldValue(field.id, !checked)}
                      style={[
                        styles.optionChip,
                        {
                          alignSelf: 'flex-start',
                          backgroundColor: checked ? theme.colors.selected : theme.colors.quiet,
                          borderColor: checked ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: checked ? theme.colors.accent : theme.colors.text, fontSize: 13 }}>
                        {checked ? `✓ ${field.label}` : field.label}
                      </Text>
                    </Pressable>
                  );
                }
                const strVal = typeof rawVal === 'string' ? rawVal : typeof rawVal === 'number' ? String(rawVal) : '';
                return (
                  <View key={field.id} style={{ gap: 6 }}>
                    {field.label ? (
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                        {field.label}
                        {field.required ? ' *' : ''}
                      </Text>
                    ) : null}
                    <TextInput
                      value={strVal}
                      editable={!locked}
                      multiline={field.kind === 'textarea'}
                      keyboardType={field.kind === 'number' ? 'numeric' : 'default'}
                      onChangeText={(txt) => setFieldValue(field.id, txt)}
                      placeholder={field.placeholder || translateMobile(language, 'attentionInputPlaceholder')}
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.inputBox,
                        {
                          backgroundColor: theme.colors.background,
                          borderColor: theme.colors.fieldBorder,
                          color: theme.colors.text,
                          fontSize: theme.typography.base,
                          ...(field.kind === 'textarea' ? { minHeight: 72, textAlignVertical: 'top' } : {}),
                        },
                      ]}
                    />
                  </View>
                );
              })}

              {submitError ? <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{submitError}</Text> : null}

              <View style={styles.actions}>
                {a2uiSpec.actions.map((act) => (
                  <Pressable
                    key={act.sourceComponentId}
                    disabled={locked}
                    onPress={() => void fireAction(act)}
                    style={[
                      styles.btn,
                      {
                        backgroundColor:
                          act.style === 'danger'
                            ? theme.colors.dangerBg
                            : act.style === 'primary'
                              ? theme.colors.ctaNeutral
                              : theme.colors.quiet,
                        borderRadius: theme.radius.pill,
                        opacity: locked ? 0.6 : 1,
                        flex: 1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color:
                          act.style === 'danger'
                            ? theme.colors.dangerFg
                            : act.style === 'primary'
                              ? theme.colors.onCtaNeutral
                              : theme.colors.text,
                        fontSize: 13.5,
                        fontWeight: '600',
                      }}
                    >
                      {act.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
});
