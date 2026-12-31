import { createCardActionDisplayOptions } from '@tidehand/i18n';
import { formatCardActionSingleLineSummary, resolveUserMessageCardActionView } from '@tidehand/remote-protocol';
import {
  parseSlashInvocation,
  parseSlashSkillInvocation,
  removeTriggerRange,
  renderMentionDisplayText,
  type SlashCommandSpec,
  type StructuredContextRef,
  type TrayContextRef,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js';
import type { ModelSelection } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { createKeyedEffect } from '../../ui/reactivity';
import { useToastBottomAnchor } from '../../ui/toast';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { useProjectChatDraft } from '../../shared/composer/project-chat-draft';
import { RichComposerInput, type RichComposerHandle } from '../../shared/composer/RichComposerInput';
import { clearDraftCropRegion } from '../../shared/execution/annotation-crop-store';
import { ContextGauge } from './ContextGauge';
import { BackgroundCommandsCollar } from './composer/BackgroundCommandsCollar';
import { PermissionPolicyPill } from './PermissionPolicyPill';
import { UnifiedMentionPalette } from './UnifiedMentionPalette';
import { SpeechTtsBar } from './SpeechTtsBar';
import { DictationStatusBar } from './DictationStatusBar';
import { isSpeechTtsActive, registerInlineSpeechHost, useSpeechTtsState } from './useSpeechTts';
import { ComposerAttachmentsStrip } from './composer/ComposerAttachmentsStrip';
import { CollapsedPasteModal, ComposerHelpModal, type CollapsedPaste } from './composer/ComposerHelpAndPasteModals';
import { ComposerModelControl } from './composer/ComposerModelControl';
import { ComposerQueueCollar, QueuedEditModal } from './composer/ComposerQueueCollar';
import { stripMarkdownForQuotePreview } from './composer/quote-preview';
import { ComposerPlusMenu, ComposerShortcutTriggers } from './composer/ComposerShortcutTriggers';
import { useBotComposerDictation } from './composer/useBotComposerDictation';
import { useBotComposerKeyboard } from './composer/useBotComposerKeyboard';
import { useBotComposerPalette } from './composer/useBotComposerPalette';
import { useBotComposerQueueEdit } from './composer/useBotComposerQueueEdit';
import { fileToBase64 } from './file-helpers';
import type { AttachmentMeta, Bot, SteerMode } from './live-types';
import type { BotComposerProps, ComposerSubmitResult } from './composer/types';
import type { BotComposerSendControl } from './page/createBotOptimisticSend';
import { resolveBotComposerPrimaryMode } from './page/session-attention-state';

const LONG_PASTE_CHARS = 4_000;
const LONG_PASTE_LINES = 24;

/**
 * Floating minimalist pill composer for single-BOT conversations.
 * Supports staged attachments, screenshot paste, collapsed long-paste chips,
 * queued messages while a run is active, inline model/effort selection, and context gauge.
 */
export function BotComposer(props: BotComposerProps) {
  const { t, language } = usePreferences();
  const projectDraft = useProjectChatDraft();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const [pastes, setPastes] = projectDraft?.pastes ?? createSignal<CollapsedPaste[]>([]);
  const [editingPaste, setEditingPaste] = createSignal<CollapsedPaste>();
  const [attachError, setAttachError] = createSignal<unknown>();
  const [uploading, setUploading] = createSignal(false);
  const [modelPopoverOpen, setModelPopoverOpen] = createSignal(false);
  const [draftModelOverride, setDraftModelOverride] = createSignal<ModelSelection | undefined>(undefined);
  const [modelError, setModelError] = createSignal<unknown>();
  const [helpOpen, setHelpOpen] = createSignal(false);
  const [plusMenuOpen, setPlusMenuOpen] = createSignal(false);
  const [voiceDictated, setVoiceDictated] = createSignal(false);
  let composerAnchorRef: HTMLDivElement | undefined;
  let plusWrapRef: HTMLDivElement | undefined;
  let editorHandle: RichComposerHandle | undefined;

  const queueEdit = useBotComposerQueueEdit();
  const steerCapability = createHostQuery<{ mode: SteerMode; supported?: boolean }>('runs.steerCapability', () => ({
    botId: props.bot.id,
    ...(props.session?.id ? { sessionId: props.session.id } : {}),
  }));
  const allBotsQuery = createHostQuery<Bot[]>('bots.list', () =>
    props.botsById === undefined ? { includeArchived: false } : undefined,
  );
  const botsById = createMemo(() => props.botsById ?? new Map((allBotsQuery.data() ?? []).map((b) => [b.id, b])));
  const nativeSteer = () =>
    steerCapability.data()?.supported === true ||
    steerCapability.data()?.mode === 'native' ||
    steerCapability.data()?.mode === 'reported';

  const disabled = () => props.bot.archived || props.session?.archived === true;
  const inProgress = () => !!props.activeRun;

  const palette = useBotComposerPalette({
    botId: () => props.bot.id,
    sessionId: () => (projectDraft ? projectDraft.sessionId : props.session?.id),
    projectId: () => props.projectId ?? props.session?.projectId,
    disabled,
    draft: () => props.draft,
    setDraft: (value) => props.setDraft(value),
    stagedAttachments: () => props.stagedAttachments,
    pastes,
    plusMenuOpen,
    setPlusMenuOpen,
    setVoiceDictated,
    getEditorHandle: () => editorHandle,
    getComposerAnchorEl: () => composerAnchorRef,
    getPlusWrapEl: () => plusWrapRef,
    composerHandleRef: props.composerHandleRef,
  });

  const hasPayload = () =>
    props.draft.trim().length > 0 ||
    pastes().length > 0 ||
    props.stagedAttachments.length > 0 ||
    palette.trayContextRefs().length > 0;

  const { voiceInputEnabled, dictation } = useBotComposerDictation({
    scopeKey: () => `${props.bot.id}:${props.session?.id ?? ''}`,
    disabled,
    onVoiceTranscript: (transcript) => {
      if (transcript.trim()) setVoiceDictated(true);
      palette.insertTextAtCursor(transcript);
    },
    onScopeReset: () => setVoiceDictated(false),
    onNotice: (text) => props.onNotice?.(text),
  });

  async function stageFile(file: File) {
    const botIdAtStart = props.bot.id;
    setAttachError(undefined);
    setUploading(true);
    try {
      const base64 = await fileToBase64(file);
      if (disposed || props.bot.id !== botIdAtStart) return;
      const name = file.name || `pasted-${Date.now()}.${file.type.split('/')[1] || 'bin'}`;
      const meta = await invoke<AttachmentMeta>('attachments.stageFromData', {
        botId: botIdAtStart,
        name,
        mimeType: file.type || undefined,
        base64,
      });
      if (disposed || props.bot.id !== botIdAtStart) return;
      props.setStagedAttachments((current) => [...current, meta]);
    } catch (err) {
      if (!disposed && props.bot.id === botIdAtStart) setAttachError(err);
    } finally {
      setUploading(false);
    }
  }

  async function pickFilesFromSystem() {
    const botIdAtStart = props.bot.id;
    setPlusMenuOpen(false);
    setAttachError(undefined);
    try {
      const paths = await invoke<string[]>('files.selectMultiple');
      if (disposed || !paths.length || props.bot.id !== botIdAtStart) return;
      setUploading(true);
      for (const path of paths) {
        if (disposed || props.bot.id !== botIdAtStart) return;
        const meta = await invoke<AttachmentMeta>('attachments.stageFromPath', { botId: botIdAtStart, path });
        if (disposed || props.bot.id !== botIdAtStart) return;
        props.setStagedAttachments((current) => [...current, meta]);
      }
    } catch (err) {
      if (!disposed && props.bot.id === botIdAtStart) setAttachError(err);
    } finally {
      setUploading(false);
    }
  }

  function handlePaste(event: ClipboardEvent) {
    if (disabled()) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = [...clipboard.files];
    if (files.length > 0) {
      event.preventDefault();
      for (const file of files) void stageFile(file);
      return;
    }
    const text = clipboard.getData('text/plain');
    if (text) {
      const lines = text.split(/\r?\n/).length;
      if (text.length >= LONG_PASTE_CHARS || lines >= LONG_PASTE_LINES) {
        event.preventDefault();
        setPastes((current) => [
          ...current,
          { id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text, lines },
        ]);
      }
    }
  }

  function executeSlashCommand(cmdId: SlashCommandSpec['id'], arg = '', options?: { preserveDraft?: boolean }) {
    const keepDraft = Boolean(options?.preserveDraft) && cmdId !== 'new';
    palette.setSyntheticSlashOpen(false);
    palette.setPaletteDismissedFor(undefined);
    if (!keepDraft) {
      palette.markDraftSeen('');
      palette.setTrackedMentions([]);
      props.setDraft('');
      palette.setCaretPos(0);
      palette.setSelEndPos(0);
    }
    if (cmdId === 'new') props.onNewConversation();
    else if (cmdId === 'compact') props.onCompact?.(arg || undefined);
    else if (cmdId === 'model') setModelPopoverOpen(true);
    else if (cmdId === 'plan') props.onTogglePlanMode?.();
    else if (cmdId === 'export') props.onExport?.();
    else if (cmdId === 'side') props.onSideQuestion?.(arg || undefined);
    else if (cmdId === 'to-flow') {
      const base = t('desktop.bots.pleaseDistillTheWorkflowWe');
      const pendingOverride = props.session ? undefined : draftModelOverride();
      if (arg) {
        void props.onSend(`${base}\n\n${t('desktop.bots.focus')} ${arg}`, [], undefined, pendingOverride);
      } else if (
        keepDraft &&
        (props.draft.trim() ||
          pastes().length > 0 ||
          palette.trayContextRefs().length > 0 ||
          props.stagedAttachments.length > 0)
      ) {
        const payload = palette.buildPayload();
        const textToSend = payload.combined ? `${base}\n\n${t('desktop.bots.focus')} ${payload.combined}` : base;
        palette.markDraftSeen('');
        props.setDraft('');
        palette.setCaretPos(0);
        palette.setSelEndPos(0);
        dispatchSend(
          textToSend,
          payload.attachmentIds,
          payload.contextRefs.length > 0 ? payload.contextRefs : undefined,
          pendingOverride,
        );
      } else {
        palette.markDraftSeen(base);
        props.setDraft(base);
        palette.setCaretPos(base.length);
        palette.setSelEndPos(base.length);
        queueMicrotask(() => editorHandle?.focus());
      }
    } else if (cmdId === 'help') setHelpOpen(true);
  }

  function dispatchSend(
    text: string,
    attachmentIds: string[],
    contextRefs?: StructuredContextRef[],
    sessionModelOverride?: ModelSelection,
  ) {
    const sessionKeyAtSubmit = `${props.bot.id}:${props.session?.id ?? ''}`;
    const snapshotPastes = pastes();
    const snapshotTracked = palette.trackedMentions();
    const snapshotTray = palette.trayContextRefs();
    const snapshotVoiceDictated = voiceDictated();
    let clearedByHandler = false;

    const clearExtras = () => {
      if (disposed) return;
      clearedByHandler = true;
      setPastes([]);
      palette.setTrackedMentions([]);
      palette.setTrayContextRefs([]);
      setVoiceDictated(false);
      palette.setSyntheticSlashOpen(false);
      palette.setPaletteDismissedFor(undefined);
      keyboard.resetHistory();
    };

    const composerControl: BotComposerSendControl = {
      isExtrasClean: () =>
        pastes().length === 0 && palette.trackedMentions().length === 0 && palette.trayContextRefs().length === 0,
      clearExtras,
      restoreExtras: () => {
        if (disposed) return;
        if (`${props.bot.id}:${props.session?.id ?? ''}` !== sessionKeyAtSubmit) return;
        if (snapshotPastes.length > 0) setPastes(snapshotPastes);
        if (snapshotTracked.length > 0) palette.setTrackedMentions(snapshotTracked);
        if (snapshotTray.length > 0) palette.setTrayContextRefs(snapshotTray);
        if (snapshotVoiceDictated) setVoiceDictated(true);
      },
      ...(snapshotVoiceDictated ? { voiceDictation: true as const } : {}),
    };

    const result = props.onSend(text, attachmentIds, contextRefs, sessionModelOverride, composerControl);
    // Preserve compatibility with direct test stubs or handlers that don't invoke `composerControl.clearExtras()`.
    if (!clearedByHandler && result !== false) {
      if (result && typeof result === 'object' && typeof result.then === 'function') {
        void result
          .then((ok) => {
            if (ok !== false && !clearedByHandler) clearExtras();
          })
          .catch(() => {
            // Send rejection is surfaced by the caller; keep composer extras untouched.
          });
      } else {
        clearExtras();
      }
    }
  }

  function finalizeSteerSubmit(result: ComposerSubmitResult) {
    if (result === false) return;
    const clear = () => {
      setPastes([]);
      palette.setTrackedMentions([]);
      palette.setTrayContextRefs([]);
      setVoiceDictated(false);
      palette.setSyntheticSlashOpen(false);
      palette.setPaletteDismissedFor(undefined);
      keyboard.resetHistory();
    };
    if (result && typeof result === 'object' && typeof result.then === 'function') {
      void result
        .then((ok) => {
          if (ok !== false) clear();
        })
        .catch(() => {
          // Steer rejection is surfaced by the caller; keep composer extras untouched.
        });
    } else {
      clear();
    }
  }

  const [sendLaunched, setSendLaunched] = createSignal(false);
  let sendLaunchTimer: ReturnType<typeof setTimeout> | undefined;

  function pulseSendLaunch() {
    if (sendLaunchTimer !== undefined) clearTimeout(sendLaunchTimer);
    setSendLaunched(false);
    queueMicrotask(() => setSendLaunched(true));
    sendLaunchTimer = setTimeout(() => {
      sendLaunchTimer = undefined;
      setSendLaunched(false);
    }, 320);
  }

  onCleanup(() => {
    if (sendLaunchTimer !== undefined) clearTimeout(sendLaunchTimer);
  });

  function submit(event?: Event) {
    event?.preventDefault();
    if (disabled() || props.pending || uploading() || !hasPayload()) return;
    if (primaryMode() === 'send') pulseSendLaunch();
    const trimmed = props.draft.trim();
    // Execute explicit slash commands even when typed with arguments (e.g. `/compact keep metrics`).
    if (
      trimmed.startsWith('/') &&
      pastes().length === 0 &&
      props.stagedAttachments.length === 0 &&
      palette.trayContextRefs().length === 0
    ) {
      const parsedSlash = parseSlashInvocation(trimmed, { isGroupChat: false });
      if (parsedSlash) {
        executeSlashCommand(parsedSlash.id, parsedSlash.arg);
        return;
      }
    }
    // Support direct `/skill-slug [prompt]` submission without opening the palette.
    if (trimmed.startsWith('/')) {
      const parsedSkill = parseSlashSkillInvocation(props.draft, palette.availableSlashSkills(), {
        isGroupChat: false,
      });
      if (parsedSkill) {
        const nextTray: TrayContextRef[] = palette
          .trayContextRefs()
          .some((entry) => entry.kind === 'skill' && entry.id === parsedSkill.skill.id)
          ? palette.trayContextRefs()
          : [
              ...palette.trayContextRefs(),
              {
                kind: 'skill',
                id: parsedSkill.skill.id,
                label: `/${parsedSkill.skill.slug || parsedSkill.skill.name}`,
                subtitle: parsedSkill.skill.name !== parsedSkill.skill.slug ? parsedSkill.skill.name : undefined,
              },
            ];
        const stripped = removeTriggerRange(props.draft, palette.trackedMentions(), {
          start: 0,
          end: parsedSkill.prefixEnd,
        });
        const { combined, attachmentIds, contextRefs } = palette.buildPayload(
          stripped.text,
          stripped.tracked,
          nextTray,
        );
        const fallback = `Use the "${parsedSkill.skill.name}" skill for this request.`;
        dispatchSend(
          combined || fallback,
          attachmentIds,
          contextRefs,
          props.session ? undefined : draftModelOverride(),
        );
        return;
      }
    }
    const { combined, attachmentIds, contextRefs } = palette.buildPayload();
    const fallback = contextRefs.length ? 'Please inspect the referenced context.' : '';
    dispatchSend(combined || fallback, attachmentIds, contextRefs, props.session ? undefined : draftModelOverride());
  }

  function submitSteer() {
    if (disabled() || props.pending || uploading() || !hasPayload() || !inProgress()) return;
    const { combined, attachmentIds, contextRefs } = palette.buildPayload();
    if (!combined && contextRefs.length === 0) return;
    // Mid-turn steer does not carry structured contextRefs; queue via onSend when contextRefs are present.
    const fallback = combined || 'Please inspect the referenced context.';
    if (props.onSteer && contextRefs.length === 0) {
      finalizeSteerSubmit(
        props.onSteer(combined, attachmentIds, voiceDictated() ? { voiceDictation: true } : undefined),
      );
    } else {
      dispatchSend(fallback, attachmentIds, contextRefs);
    }
  }

  const keyboard = useBotComposerKeyboard({
    draft: () => props.draft,
    userHistory: () => props.userHistory,
    stagedAttachments: () => props.stagedAttachments,
    inProgress,
    hasPayload,
    replyToPresent: () => Boolean(props.replyTo),
    modelPopoverOpen,
    setModelPopoverOpen,
    onClearReply: () => props.onClearReply(),
    setVoiceDictated,
    getEditorHandle: () => editorHandle,
    trigger: palette.trigger,
    paletteCount: palette.paletteCount,
    paletteIndex: palette.paletteIndex,
    setPaletteIndex: palette.setPaletteIndex,
    syntheticSlashOpen: palette.syntheticSlashOpen,
    setSyntheticSlashOpen: palette.setSyntheticSlashOpen,
    setPaletteDismissedFor: palette.setPaletteDismissedFor,
    drillDir: palette.drillDir,
    setDrillDir: palette.setDrillDir,
    stepBackDir: palette.stepBackDir,
    caretPos: palette.caretPos,
    selEndPos: palette.selEndPos,
    trackedMentions: palette.trackedMentions,
    slashItems: palette.slashItems,
    slashSkillItems: palette.slashSkillItems,
    mentionItems: palette.mentionItems,
    applyDraftWithCaret: palette.applyDraftWithCaret,
    executeSlashCommand,
    selectSlashSkill: palette.selectSlashSkill,
    selectMentionCandidate: palette.selectMentionCandidate,
    onSubmit: () => submit(),
    onSubmitSteer: submitSteer,
  });

  // Reset transient per-BOT composer state cleanly when `BotPage` is reused across BOT switches.
  createKeyedEffect(
    () => (projectDraft ? projectDraft.sessionId : props.bot.id),
    () => {
      setPastes([]);
      setEditingPaste(undefined);
      setAttachError(undefined);
      setModelPopoverOpen(false);
      setDraftModelOverride(undefined);
      setModelError(undefined);
      setHelpOpen(false);
      setPlusMenuOpen(false);
      setVoiceDictated(false);
      queueEdit.closeEditQueued();
      queueEdit.setQueueError(undefined);
      palette.setTrackedMentions([]);
      palette.setTrayContextRefs([]);
      palette.setSyntheticSlashOpen(false);
      palette.setPaletteDismissedFor(undefined);
      palette.setDrillDir(undefined);
      keyboard.resetHistory();
    },
  );

  const directAskUserReplyReady = () =>
    Boolean(props.pendingAskUser && hasPayload() && !props.replyTo) &&
    props.stagedAttachments.length + palette.trayContextRefs().length === 0;
  const primaryMode = () => resolveBotComposerPrimaryMode(inProgress(), hasPayload(), directAskUserReplyReady());
  const primaryDisabled = () =>
    primaryMode() === 'stop'
      ? props.activeRun?.status === 'cancelling'
      : !hasPayload() || props.pending || uploading() || disabled();
  const speechState = useSpeechTtsState();
  const speechCollarEnabled = () => props.showSpeechCollar !== false;
  const speechActive = () => speechCollarEnabled() && isSpeechTtsActive(speechState());
  const [bgCmdCount, setBgCmdCount] = createSignal(0);
  createEffect(speechCollarEnabled, (enabled) => {
    if (!enabled) return;
    return registerInlineSpeechHost();
  });
  const hasDockedCollar = () =>
    speechActive() ||
    bgCmdCount() > 0 ||
    props.queuedRuns.length > 0 ||
    Boolean(props.replyTo) ||
    Boolean(props.composerCollarSlot);

  const toastAnchorRef = useToastBottomAnchor(
    untrack(() => props.toastAnchorId || 'bot-composer'),
    () => props.toastAnchorId !== '',
  );

  return (
    <div ref={toastAnchorRef} class={['composer-wrap', { 'is-compact': Boolean(props.compactMode) }]}>
      <Show when={props.quickActionsSlot}>
        <div class="composer-quick-actions-slot">{props.quickActionsSlot}</div>
      </Show>
      <div ref={composerAnchorRef} class={['composer-anchor', { 'has-collar': hasDockedCollar() }]}>
        <div class={['composer-collar-collapse', { 'is-open': hasDockedCollar() }]}>
          <div
            class="composer-collar-collapse-inner"
            inert={!hasDockedCollar()}
            aria-hidden={hasDockedCollar() ? undefined : 'true'}
          >
            <div class="composer-collar-stack">
              <Show when={props.composerCollarSlot}>{props.composerCollarSlot}</Show>
              <Show when={speechCollarEnabled()}>
                <SpeechTtsBar variant="collar" />
              </Show>
              <BackgroundCommandsCollar
                botId={props.bot.id}
                sessionId={props.session?.id}
                onActiveCountChange={setBgCmdCount}
              />
              <ComposerQueueCollar
                botId={props.bot.id}
                sessionId={props.session?.id}
                queuedRuns={props.queuedRuns}
                inProgress={inProgress()}
                nativeSteer={nativeSteer()}
                editingRunId={queueEdit.editingQueued()?.runId}
                onStartEdit={queueEdit.startEditQueued}
                onSplitToNewSession={props.onSplitQueuedToNewSession}
                onNotice={props.onNotice}
                onError={queueEdit.setQueueError}
              />

              <Show when={props.replyTo}>
                {(reply) => (
                  <div class="reply-quote-bar">
                    <Icon name="reply" size="sm" />
                    <span class="reply-quote-text">
                      <strong>{reply().role === 'user' ? t('desktop.base.user') : props.bot.name}:</strong> {(() => {
                        const cardOpts = {
                          ...createCardActionDisplayOptions(language()),
                          surfaceBlocks: props.surfaceBlocks,
                        };
                        const cardMeta =
                          reply().role === 'user' ? resolveUserMessageCardActionView(reply(), cardOpts) : null;
                        const text = cardMeta
                          ? formatCardActionSingleLineSummary(cardMeta, { ...cardOpts, includeCardTitle: true })
                          : stripMarkdownForQuotePreview(renderMentionDisplayText(reply().text)) ||
                            reply().location?.label ||
                            '';
                        return text.slice(0, 140);
                      })()}
                    </span>
                    <button
                      type="button"
                      class="mini-icon-btn"
                      aria-label={t('desktop.base.close')}
                      onClick={props.onClearReply}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </div>
        <Show when={palette.trigger()}>
          {(active) => (
            <UnifiedMentionPalette
              mode={active().mode}
              isGroupChat={false}
              hasWorkspace={
                (palette.catalogData()?.hasWorkspace ?? Boolean(props.bot.hasWorkspace || props.bot.workspacePath)) ||
                props.stagedAttachments.length > 0
              }
              category={palette.mentionCategory()}
              onCategoryChange={palette.setMentionCategory}
              drillDir={palette.drillDir()}
              onStepBackDir={palette.stepBackDir}
              onDrillDir={(rel) => palette.setDrillDir(rel)}
              mentionItems={palette.mentionItems()}
              slashItems={palette.slashItems()}
              slashSkills={palette.slashSkillItems()}
              botsById={botsById()}
              planMode={props.planMode}
              compacting={props.compacting}
              activeIndex={palette.paletteIndex()}
              loading={active().mode === 'mention' && palette.catalogLoading()}
              onHover={palette.setPaletteIndex}
              onSelectMention={palette.selectMentionCandidate}
              onSelectSlash={(cmd) => executeSlashCommand(cmd.id, '', { preserveDraft: palette.syntheticSlashOpen() })}
              onSelectSlashSkill={palette.selectSlashSkill}
              onSwitchMode={palette.triggerActions.switchPaletteMode}
            />
          )}
        </Show>
        <form class="composer live-composer" onSubmit={submit}>
          <ComposerAttachmentsStrip
            trayContextRefs={palette.trayContextRefs()}
            stagedAttachments={props.stagedAttachments}
            stagedAnnotations={props.stagedAnnotations}
            pastes={pastes()}
            disabled={disabled()}
            onRemoveTrayRef={(kind, id) =>
              palette.setTrayContextRefs((list) => list.filter((entry) => !(entry.kind === kind && entry.id === id)))
            }
            onPreviewAttachment={props.onPreviewAttachment}
            onInsertAttachmentRef={palette.insertAttachmentReference}
            onAnnotateAttachment={props.onAnnotateAttachment}
            onRemoveAttachment={(attId) => {
              if (props.onRemoveAttachment) {
                props.onRemoveAttachment(attId);
              } else {
                clearDraftCropRegion(attId);
                props.setStagedAttachments((list) => list.filter((item) => item.id !== attId));
              }
            }}
            onEditPaste={setEditingPaste}
            onRemovePaste={(pasteId) => setPastes((list) => list.filter((item) => item.id !== pasteId))}
          />

          <div class={['composer-editor-stack', { 'has-inline-chips': palette.trackedMentions().length > 0 }]}>
            <RichComposerInput
              value={props.draft}
              trackedMentions={palette.trackedMentions()}
              attachmentMetaById={palette.attachmentMetaById()}
              ariaLabel={t('desktop.base.message')}
              placeholder={
                inProgress() ? t('desktop.bots.queueAFollowUpMessage') : t('common.composer.placeholder.desktop')
              }
              disabled={disabled()}
              editorRef={(h) => {
                editorHandle = h;
              }}
              elementRef={(el) => {
                props.inputRef(el);
              }}
              onChange={(nextText, nextTracked, sel) => {
                palette.markDraftSeen(nextText);
                if (palette.syntheticSlashOpen()) palette.setSyntheticSlashOpen(false);
                keyboard.resetHistory();
                palette.setTrackedMentions(nextTracked);
                props.setDraft(nextText);
                palette.setCaretPos(sel.start);
                palette.setSelEndPos(sel.end);
              }}
              onSelectionChange={(sel) => {
                palette.setCaretPos(sel.start);
                palette.setSelEndPos(sel.end);
              }}
              onKeyDown={keyboard.handleKeyDown}
              onPaste={handlePaste}
            />
          </div>

          <ErrorNotice
            error={props.error ?? attachError() ?? queueEdit.queueError() ?? queueEdit.editQueueError() ?? modelError()}
          />

          <Show when={props.compacting}>
            <div class="composer-status-bar" role="status" aria-live="polite">
              <StreamingIndicator compact label={t('desktop.bots.compactingConversation')} />
            </div>
          </Show>

          <DictationStatusBar dictation={dictation} />

          <div class="composer-tools">
            <div class="composer-start">
              <ComposerPlusMenu
                open={plusMenuOpen()}
                disabled={disabled() || uploading()}
                wrapRef={(el) => {
                  plusWrapRef = el;
                }}
                onToggle={() => setPlusMenuOpen((v) => !v)}
                onPickFiles={() => void pickFilesFromSystem()}
                onToggleMention={palette.triggerActions.openMentionTrigger}
                onToggleSlash={palette.triggerActions.openSlashTrigger}
                onNewConversation={() => {
                  setPlusMenuOpen(false);
                  props.onNewConversation();
                }}
              />
              <ComposerShortcutTriggers
                activeMode={palette.trigger()?.mode}
                disabled={disabled()}
                showDivider
                mentionTestId="composer-mention-trigger"
                slashTestId="composer-slash-trigger"
                onToggleMention={palette.triggerActions.toggleMentionTrigger}
                onToggleSlash={palette.triggerActions.toggleSlashTrigger}
              />

              <ComposerModelControl
                bot={props.bot}
                session={props.session}
                models={props.models}
                draftOverride={draftModelOverride()}
                onDraftOverrideChange={setDraftModelOverride}
                inProgress={inProgress()}
                disabled={disabled()}
                open={modelPopoverOpen()}
                onOpenChange={setModelPopoverOpen}
                onNotice={props.onNotice}
                onError={setModelError}
              />
              <PermissionPolicyPill bot={props.bot} session={props.session} disabled={disabled()} />
              <Show when={props.planMode}>
                <button
                  type="button"
                  class="composer-plan-pill"
                  disabled={disabled() || !props.onTogglePlanMode}
                  aria-pressed="true"
                  title={t('desktop.bots.planModeActiveHint')}
                  aria-label={t('desktop.bots.planModeActiveHint')}
                  onClick={() => props.onTogglePlanMode?.()}
                >
                  <Icon name="compass" size="sm" />
                  <span>{t('desktop.bots.planModeBadge')}</span>
                  <Icon name="close" size="xs" />
                </button>
              </Show>
            </div>

            <div class="composer-end live-composer-end">
              <Show when={disabled()}>
                <span class="muted">{t('desktop.base.archived')}</span>
              </Show>
              <ContextGauge
                botId={props.bot.id}
                sessionId={props.session?.id}
                disabled={disabled()}
                busy={inProgress()}
                onNewConversation={props.onNewConversation}
              />
              <Show when={voiceInputEnabled()}>
                <button
                  type="button"
                  class={['icon-button composer-tool-btn dictation-mic-btn', { 'is-recording': dictation.recording() }]}
                  aria-pressed={dictation.recording() ? 'true' : 'false'}
                  aria-label={
                    dictation.recording() ? t('desktop.bots.stopDictation') : t('desktop.bots.voiceDictationSpace')
                  }
                  title={
                    dictation.recording() ? t('desktop.bots.stopDictationSpace') : t('desktop.bots.voiceDictationSpace')
                  }
                  disabled={disabled() || dictation.transcribing()}
                  onClick={dictation.toggle}
                >
                  <Icon name="mic" />
                </button>
              </Show>
              <Show when={inProgress() && hasPayload() && !disabled() && !directAskUserReplyReady()}>
                <button
                  type="button"
                  class="steer-button"
                  disabled={props.pending || uploading()}
                  title={
                    nativeSteer()
                      ? t('desktop.bots.steerCurrentRunImmediatelyTab')
                      : t('desktop.bots.prioritizeToFrontOfQueue')
                  }
                  onClick={submitSteer}
                >
                  <span>{nativeSteer() ? t('desktop.bots.steer') : t('desktop.bots.next')}</span>
                  <kbd>Tab</kbd>
                </button>
              </Show>
              <button
                type={primaryMode() === 'stop' ? 'button' : 'submit'}
                class={[
                  'icon-button send-button composer-primary-btn',
                  { 'stop-button': primaryMode() === 'stop', 'is-launched': sendLaunched() },
                ]}
                data-mode={primaryMode()}
                title={
                  primaryMode() === 'stop'
                    ? t('common.action.stop')
                    : primaryMode() === 'queue'
                      ? t('desktop.bots.queueMessage')
                      : t('desktop.base.send')
                }
                aria-label={
                  primaryMode() === 'stop'
                    ? t('common.action.stop')
                    : primaryMode() === 'queue'
                      ? t('desktop.bots.queueMessage')
                      : t('desktop.base.send')
                }
                disabled={primaryDisabled()}
                onClick={(event) => {
                  if (primaryMode() === 'stop') {
                    event.preventDefault();
                    props.onStop();
                  }
                }}
              >
                <span class="primary-icon-slot" data-slot="send" aria-hidden="true">
                  <Icon name="send" />
                </span>
                <span class="primary-icon-slot" data-slot="queue" aria-hidden="true">
                  <Icon name="clock" />
                </span>
                <span class="primary-icon-slot" data-slot="stop" aria-hidden="true">
                  <span class="stop-glyph" />
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>

      <ComposerHelpModal open={helpOpen()} voiceInputEnabled={voiceInputEnabled()} onClose={() => setHelpOpen(false)} />

      <CollapsedPasteModal
        paste={editingPaste()}
        onClose={() => setEditingPaste(undefined)}
        onSave={(id, next) => {
          setPastes((list) =>
            next
              ? list.map((item) => (item.id === id ? { ...item, text: next, lines: next.split(/\r?\n/).length } : item))
              : list.filter((item) => item.id !== id),
          );
          setEditingPaste(undefined);
        }}
      />

      <QueuedEditModal
        queued={queueEdit.editingQueued()}
        pending={queueEdit.editQueuePending()}
        onChangeText={(text) => queueEdit.setEditingQueued((cur) => (cur ? { ...cur, text } : cur))}
        onSave={queueEdit.saveQueuedEdit}
        onClose={queueEdit.closeEditQueued}
      />
    </div>
  );
}
