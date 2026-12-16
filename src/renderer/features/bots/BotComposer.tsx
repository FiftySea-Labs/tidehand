import { createCardActionDisplayOptions } from '@tidehand/i18n';
import { applyExternalMentionToDraft } from './files/file-format';
import {
  formatCardActionSingleLineSummary,
  resolveUserMessageCardActionView,
  type A2uiSurfaceLookupBlock,
} from '@tidehand/remote-protocol';
import {
  detectComposerTrigger,
  filterSlashCommands,
  filterSlashSkills,
  handleAtomicMentionBackspace,
  hydrateWireToDraft,
  insertTrackedMention,
  normalizeSlashSkillToken,
  parseSlashInvocation,
  parseSlashSkillInvocation,
  pruneTrackedAttachmentMentions,
  rankMentionCandidates,
  reconcileTrackedDraftEdit,
  removeTriggerRange,
  renderMentionDisplayText,
  serializeDraftToWire,
  type ComposerTrigger,
  type MentionCandidate,
  type MentionFilterCategory,
  type SlashCommandSpec,
  type SlashSkillItem,
  type StructuredContextRef,
  type TrackedDraftMention,
  type TrayContextRef,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js';
import type { DictationStateSnapshot } from '../../../shared/dictation';
import type { ModelSelection, Run } from '../../../shared/host';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { useToastBottomAnchor } from '../../ui/toast';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import type { ExecutorSkillsPayload } from '../settings/capability-types';
import type { ModelDirectory } from '../settings/model-types';
import { RichComposerInput, type RichComposerHandle } from '../../shared/composer/RichComposerInput';
import { ContextGauge } from './ContextGauge';
import { BackgroundCommandsCollar } from './composer/BackgroundCommandsCollar';
import {
  getCachedMentionCatalog,
  type MentionCatalogResponse,
  setCachedMentionCatalog,
  useMentionCatalogEpoch,
} from './mention-catalog-cache';
import { loadMentionRecency, recordMentionUsage } from './mention-recency';
import { PermissionPolicyPill } from './PermissionPolicyPill';
import { UnifiedMentionPalette } from './UnifiedMentionPalette';
import { SpeechTtsBar } from './SpeechTtsBar';
import { DictationStatusBar } from './DictationStatusBar';
import { createDictationController } from './useDictation';
import { registerInlineSpeechHost, useSpeechTtsState } from './useSpeechTts';
import { ComposerAttachmentsStrip } from './composer/ComposerAttachmentsStrip';
import { CollapsedPasteModal, ComposerHelpModal, type CollapsedPaste } from './composer/ComposerHelpAndPasteModals';
import { ComposerModelControl } from './composer/ComposerModelControl';
import { ComposerQueueCollar, QueuedEditModal, type EditingQueuedRun } from './composer/ComposerQueueCollar';
import {
  ComposerPlusMenu,
  ComposerShortcutTriggers,
  createComposerTriggerController,
} from './composer/ComposerShortcutTriggers';
import { fileToBase64 } from './file-helpers';
import type { AttachmentMeta, Bot, Conversation, ConversationMessage, SteerMode } from './live-types';
import type { BotComposerSendControl } from './page/createBotOptimisticSend';
import { resolveBotComposerPrimaryMode } from './page/session-attention-state';

const LONG_PASTE_CHARS = 4_000;
const LONG_PASTE_LINES = 24;
type ComposerSubmitResult = void | boolean | Promise<boolean | void>;

/**
 * Floating minimalist pill composer for single-BOT conversations.
 * Supports staged attachments, screenshot paste, collapsed long-paste chips,
 * queued messages while a run is active, inline model/effort selection, and context gauge.
 */
export function BotComposer(props: {
  bot: Bot;
  session?: Conversation;
  models?: ModelDirectory;
  activeRun?: Run;
  pendingAskUser?: boolean;
  queuedRuns: Run[];
  userHistory: string[];
  draft: string;
  setDraft: (value: string) => void;
  stagedAttachments: AttachmentMeta[];
  setStagedAttachments: (updater: (items: AttachmentMeta[]) => AttachmentMeta[]) => void;
  stagedAnnotations?: Record<string, ImageAnnotationItem[]>;
  onAnnotateAttachment?: (attachment: AttachmentMeta) => void;
  onRemoveAttachment?: (attachmentId: string) => void;
  replyTo?: ConversationMessage;
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[];
  onClearReply: () => void;
  onSend: (
    text: string,
    attachmentIds: string[],
    contextRefs?: StructuredContextRef[],
    sessionModelOverride?: ModelSelection,
    composerControl?: BotComposerSendControl,
  ) => ComposerSubmitResult;
  onSteer?: (text: string, attachmentIds: string[]) => ComposerSubmitResult;
  onStop: () => void;
  onNewConversation: () => void;
  onCompact?: (focus?: string) => void;
  onTogglePlanMode?: () => void;
  compacting?: boolean;
  planMode?: boolean;
  onExport?: () => void;
  onSideQuestion?: (question?: string) => void;
  onPreviewAttachment: (attachment: AttachmentMeta) => void;
  onNotice?: (text: string) => void;
  inputRef: (el: HTMLElement) => void;
  composerHandleRef?: (handle: {
    insertMention: (ref: { kind: 'file' | 'dir'; id: string; label: string }) => void;
  }) => void;
  showSpeechCollar?: boolean;
  pending: boolean;
  error?: unknown;
}) {
  const { t, language } = usePreferences();
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  const [savedDraftBeforeHistory, setSavedDraftBeforeHistory] = createSignal('');
  const [savedTrackedBeforeHistory, setSavedTrackedBeforeHistory] = createSignal<TrackedDraftMention[]>([]);
  const [pastes, setPastes] = createSignal<CollapsedPaste[]>([]);
  const [editingPaste, setEditingPaste] = createSignal<CollapsedPaste>();
  const [editingQueued, setEditingQueued] = createSignal<EditingQueuedRun>();
  const [queueError, setQueueError] = createSignal<unknown>();
  const [attachError, setAttachError] = createSignal<unknown>();
  const [uploading, setUploading] = createSignal(false);
  const [modelPopoverOpen, setModelPopoverOpen] = createSignal(false);
  const [draftModelOverride, setDraftModelOverride] = createSignal<ModelSelection | undefined>(undefined);
  const [modelError, setModelError] = createSignal<unknown>();
  const [helpOpen, setHelpOpen] = createSignal(false);
  const [plusMenuOpen, setPlusMenuOpen] = createSignal(false);
  const [paletteIndex, setPaletteIndex] = createSignal(0);
  const [paletteDismissedFor, setPaletteDismissedFor] = createSignal<string>();
  const [syntheticSlashOpen, setSyntheticSlashOpen] = createSignal(false);
  const [caretPos, setCaretPos] = createSignal(0);
  const [selEndPos, setSelEndPos] = createSignal(0);
  const [trackedMentions, setTrackedMentions] = createSignal<TrackedDraftMention[]>([]);
  const [trayContextRefs, setTrayContextRefs] = createSignal<TrayContextRef[]>([]);
  const [mentionCategory, setMentionCategory] = createSignal<MentionFilterCategory>('all');
  const [drillDir, setDrillDir] = createSignal<string | undefined>(undefined);
  const [recencyMap, setRecencyMap] = createSignal<Record<string, number>>(loadMentionRecency());
  const [catalogData, setCatalogData] = createSignal<MentionCatalogResponse | undefined>(undefined);
  const [catalogTruncated, setCatalogTruncated] = createSignal(false);
  const [catalogLoading, setCatalogLoading] = createSignal(false);
  let composerAnchorRef: HTMLDivElement | undefined;
  let plusWrapRef: HTMLDivElement | undefined;
  let editorHandle: RichComposerHandle | undefined;
  let lastDraftSeen = untrack(() => props.draft);
  const editQueueAction = createHostAction();
  const steerCapability = createHostQuery<{ mode: SteerMode }>('runs.steerCapability', () => ({
    botId: props.bot.id,
    ...(props.session?.id ? { sessionId: props.session.id } : {}),
  }));
  const allBotsQuery = createHostQuery<Bot[]>('bots.list', () => ({ includeArchived: false }));
  const botsById = createMemo(() => new Map((allBotsQuery.data() ?? []).map((b) => [b.id, b])));
  const nativeSteer = () => steerCapability.data()?.mode === 'native';

  // Reset inline tracked mentions when draft text is cleared, while preserving Context Tray refs
  // (e.g. picking `@README` from an empty composer clears `@README` to `""` while keeping the chip).
  createEffect(
    () => props.draft,
    (val) => {
      if (!val) {
        if (trackedMentions().length > 0) {
          setTrackedMentions([]);
          setCaretPos(0);
          setSelEndPos(0);
        }
        setSyntheticSlashOpen(false);
      }
      if (val !== lastDraftSeen) {
        if (val && trackedMentions().length > 0) {
          setTrackedMentions((prev) => reconcileTrackedDraftEdit(lastDraftSeen, val, prev));
        }
        lastDraftSeen = val;
      }
    },
  );

  // Clear Context Tray refs and inline mention tracking only when switching BOT or conversation session.
  let lastScopeKey = `${props.bot.id}:${props.session?.id ?? ''}`;
  createEffect(
    () => `${props.bot.id}:${props.session?.id ?? ''}`,
    (scopeKey) => {
      if (scopeKey === lastScopeKey) return;
      lastScopeKey = scopeKey;
      setTrackedMentions([]);
      setTrayContextRefs([]);
      setDrillDir(undefined);
      setMentionCategory('all');
      triggerActions.reset();
      setCaretPos(0);
      setSelEndPos(0);
    },
  );

  // Caret-aware trigger detection supporting mid-sentence `@`, full-width `＠`, and doc-start `/` or `、`.
  const typedTrigger = createMemo(() => {
    const val = props.draft;
    if (!val || paletteDismissedFor() === val) return undefined;
    const candidateNames = (catalogData()?.items ?? [])
      .filter((i) => i.kind === 'bot' || i.kind === 'flow')
      .map((i) => i.label);
    return detectComposerTrigger(val, caretPos(), selEndPos(), {
      allowSlash: true,
      allowDunhaoSlash: true,
      trackedSpans: trackedMentions(),
      candidateNames,
    });
  });

  // Merge synthetic slash mode (used when clicking `/` while draft has text) ahead of keyboard-typed triggers
  // so switching from an active `@query` to `/` takes over immediately without ghost palettes.
  const trigger = createMemo<ComposerTrigger | undefined>(() => {
    if (syntheticSlashOpen()) return { mode: 'slash', query: '', start: 0, end: 0 };
    return typedTrigger();
  });

  // Reset category & directory drill-down whenever the trigger closes.
  createEffect(
    () => trigger()?.mode,
    (mode) => {
      if (mode !== 'mention') {
        setDrillDir(undefined);
        setMentionCategory('all');
      }
    },
  );

  // Fetch unified 7-entity mention catalog with 60s client TTL cache + debounced fallback when truncated.
  // Use a primitive key so typing characters while the initial fetch is in flight does not cancel and
  // restart the unfiltered request unless the unfiltered catalog is known to have truncated files.
  createEffect(
    () => {
      const active = trigger();
      if (active?.mode !== 'mention') return '';
      const truncatedQuery = catalogTruncated() ? active.query.trim() : '';
      return `${props.bot.id}\u0000${useMentionCatalogEpoch()}\u0000${truncatedQuery}`;
    },
    (fetchKey) => {
      if (!fetchKey) return;
      const [botId, , query] = fetchKey.split('\u0000');
      if (!botId) return;
      const cacheKey = `bot:${botId}`;
      const cached = getCachedMentionCatalog(cacheKey);
      if (cached) {
        setCatalogTruncated(Boolean(cached.truncatedFiles));
        setCatalogData(cached);
        if (!cached.truncatedFiles || !query) return;
      } else {
        setCatalogTruncated(false);
        setCatalogData(undefined);
      }
      let cancelled = false;
      const delay = query ? 180 : 0;
      const timer = setTimeout(() => {
        setCatalogLoading(true);
        void invoke<MentionCatalogResponse>('composer.mentionCatalog', {
          botId,
          ...(query ? { query } : {}),
          fileLimit: 600,
        })
          .then((res) => {
            if (cancelled) return;
            if (!query) {
              setCachedMentionCatalog(cacheKey, res);
              setCatalogTruncated(Boolean(res.truncatedFiles));
            }
            setCatalogData(res);
          })
          .catch(() => {})
          .finally(() => {
            if (!cancelled) setCatalogLoading(false);
          });
      }, delay);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    },
  );

  const executorSkills = createHostQuery<ExecutorSkillsPayload>(
    'skills.listForExecutor',
    () => (props.bot?.id ? { executor: { kind: 'bot', id: props.bot.id } } : undefined),
    true,
  );

  const availableSlashSkills = createMemo<SlashSkillItem[]>(() => {
    const data = executorSkills.data();
    if (!data) return [];
    const out: SlashSkillItem[] = [];
    for (const s of data.workspaceSkills ?? []) {
      if (s.active === false) continue;
      out.push({
        id: s.id,
        slug: s.slug || normalizeSlashSkillToken(s.name),
        name: s.name,
        description: s.description,
        origin: 'workspace',
      });
    }
    for (const s of data.globalSkills ?? []) {
      if (s.active === false || !s.enabled) continue;
      out.push({
        id: s.id,
        slug: s.slug || normalizeSlashSkillToken(s.name),
        name: s.name,
        description: s.description,
        origin: s.origin === 'managed' || s.origin === 'shared_home' ? s.origin : 'linked',
      });
    }
    return out;
  });

  const slashItems = createMemo<SlashCommandSpec[]>(() => {
    const active = trigger();
    if (active?.mode !== 'slash') return [];
    return filterSlashCommands(active.query, { platform: 'desktop', isGroupChat: false });
  });

  const slashSkillItems = createMemo<SlashSkillItem[]>(() => {
    const active = trigger();
    if (active?.mode !== 'slash') return [];
    return filterSlashSkills(availableSlashSkills(), active.query, 8);
  });

  const attachmentMetaById = createMemo(
    () => new Map(props.stagedAttachments.map((att) => [att.id, { name: att.name, mimeType: att.mimeType }])),
  );

  const stagedAttachmentCandidates = createMemo<MentionCandidate[]>(() =>
    props.stagedAttachments.map((att) => ({
      kind: 'attachment',
      id: att.id,
      label: att.name,
      size: att.bytes,
      mimeType: att.mimeType,
      attachmentKind: att.kind === 'image' ? 'image' : 'file',
    })),
  );

  // Prune orphaned inline `@attachment` chips when a staged attachment is removed from the top strip.
  createEffect(
    () => props.stagedAttachments.map((att) => att.id).join('\u0000'),
    () => {
      const tracked = trackedMentions();
      if (!tracked.some((item) => item.kind === 'attachment')) return;
      const validIds = new Set(props.stagedAttachments.map((att) => att.id));
      const pruned = pruneTrackedAttachmentMentions(props.draft, tracked, validIds);
      if (pruned.changed) {
        lastDraftSeen = pruned.text;
        setTrackedMentions(pruned.tracked);
        props.setDraft(pruned.text);
        setCaretPos((pos) => Math.min(pos, pruned.text.length));
        setSelEndPos((pos) => Math.min(pos, pruned.text.length));
      }
    },
  );

  const mentionItems = createMemo(() => {
    const active = trigger();
    if (active?.mode !== 'mention') return [];
    const items = [...stagedAttachmentCandidates(), ...(catalogData()?.items ?? [])];
    return rankMentionCandidates(items, active.query, {
      category: mentionCategory(),
      isGroupChat: false,
      recencyMap: recencyMap(),
      directoryPrefix: drillDir(),
      limit: 12,
    });
  });

  const paletteCount = () =>
    trigger()?.mode === 'slash' ? slashItems().length + slashSkillItems().length : mentionItems().length;

  createEffect(
    () => ({ mode: trigger()?.mode, count: paletteCount(), cat: mentionCategory(), dir: drillDir() }),
    () => {
      setPaletteIndex(0);
    },
  );

  const onPointerDown = (event: PointerEvent) => {
    const target = event.target as Node;
    if (plusMenuOpen() && plusWrapRef && !plusWrapRef.contains(target)) {
      setPlusMenuOpen(false);
    }
    if (syntheticSlashOpen() && composerAnchorRef && !composerAnchorRef.contains(target)) {
      setSyntheticSlashOpen(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;
    if (plusMenuOpen() && event.key === 'Escape') {
      event.preventDefault();
      setPlusMenuOpen(false);
    } else if (syntheticSlashOpen() && event.key === 'Escape') {
      event.preventDefault();
      setSyntheticSlashOpen(false);
    }
  };
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('keydown', onKeyDown);
  onCleanup(() => {
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('keydown', onKeyDown);
  });

  const disabled = () => props.bot.archived || props.session?.archived === true;
  const inProgress = () => !!props.activeRun;
  const hasPayload = () =>
    props.draft.trim().length > 0 ||
    pastes().length > 0 ||
    props.stagedAttachments.length > 0 ||
    trayContextRefs().length > 0;

  function insertTextAtCursor(snippet: string) {
    const clean = snippet.trim();
    if (!clean) return;
    const current = props.draft;
    const sel = editorHandle?.getSelection() ?? { start: current.length, end: current.length };
    const start = Math.max(0, Math.min(sel.start, current.length));
    const end = Math.max(start, Math.min(sel.end, current.length));
    const before = current.slice(0, start);
    const after = current.slice(end);
    const needLeadSpace = before.length > 0 && !/[\s\n]$/.test(before) && /^[a-zA-Z0-9]/.test(clean);
    const insert = `${needLeadSpace ? ' ' : ''}${clean}`;
    const next = `${before}${insert}${after}`;
    const nextTracked = reconcileTrackedDraftEdit(current, next, trackedMentions(), { start, end });
    const nextCursor = before.length + insert.length;
    applyDraftWithCaret(next, nextTracked, nextCursor);
  }

  const dictationState = createHostQuery<DictationStateSnapshot>('dictation.getState', () => ({}), true);
  const voiceInputEnabled = () => dictationState.data()?.config.enabled !== false;

  const dictation = createDictationController({
    disabled: () => disabled() || !voiceInputEnabled(),
    onTranscript: insertTextAtCursor,
    onNotice: props.onNotice,
  });

  createEffect(
    () => voiceInputEnabled(),
    (enabled) => {
      if (!enabled && dictation.recording()) {
        dictation.cancel();
      }
    },
  );

  // Cancel active dictation and discard stale retry buffers when switching BOT or session.
  createEffect(
    () => `${props.bot.id}:${props.session?.id ?? ''}`,
    (_next, prev) => {
      if (prev === undefined) return;
      dictation.cancel();
      dictation.dismissRetry();
    },
  );

  // Option+Space quick dictation toggle when composer window is focused.
  const onOptionSpace = (event: KeyboardEvent) => {
    if (
      event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      event.code === 'Space' &&
      !disabled() &&
      voiceInputEnabled()
    ) {
      event.preventDefault();
      dictation.toggle();
    }
  };
  document.addEventListener('keydown', onOptionSpace);
  onCleanup(() => document.removeEventListener('keydown', onOptionSpace));

  async function stageFile(file: File) {
    setAttachError(undefined);
    setUploading(true);
    try {
      const base64 = await fileToBase64(file);
      const name = file.name || `pasted-${Date.now()}.${file.type.split('/')[1] || 'bin'}`;
      const meta = await invoke<AttachmentMeta>('attachments.stageFromData', {
        botId: props.bot.id,
        name,
        mimeType: file.type || undefined,
        base64,
      });
      props.setStagedAttachments((current) => [...current, meta]);
    } catch (err) {
      setAttachError(err);
    } finally {
      setUploading(false);
    }
  }

  async function pickFilesFromSystem() {
    setPlusMenuOpen(false);
    setAttachError(undefined);
    try {
      const paths = await invoke<string[]>('files.selectMultiple');
      if (!paths.length) return;
      setUploading(true);
      for (const path of paths) {
        const meta = await invoke<AttachmentMeta>('attachments.stageFromPath', { botId: props.bot.id, path });
        props.setStagedAttachments((current) => [...current, meta]);
      }
    } catch (err) {
      setAttachError(err);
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

  function applyDraftWithCaret(nextText: string, nextTracked: TrackedDraftMention[], nextCaret: number) {
    lastDraftSeen = nextText;
    setTrackedMentions(nextTracked);
    props.setDraft(nextText);
    setCaretPos(nextCaret);
    setSelEndPos(nextCaret);
    queueMicrotask(() => {
      if (editorHandle) {
        editorHandle.focus();
        editorHandle.setSelection(nextCaret, nextCaret);
      }
    });
  }

  function insertAttachmentReference(att: AttachmentMeta) {
    const current = props.draft;
    const sel = editorHandle?.getSelection() ?? { start: caretPos(), end: selEndPos() };
    const start = Math.max(0, Math.min(sel.start, current.length));
    const end = Math.max(start, Math.min(sel.end, current.length));
    const before = current.slice(0, start);
    const needLeadSpace = before.length > 0 && !/[\s\n([{"'（【「]$/.test(before);
    const prefixDraft = needLeadSpace ? `${before} ${current.slice(end)}` : `${before}${current.slice(end)}`;
    const insertOffset = needLeadSpace ? start + 1 : start;
    const baseTracked = reconcileTrackedDraftEdit(current, prefixDraft, trackedMentions(), { start, end });
    const inserted = insertTrackedMention(
      prefixDraft,
      baseTracked,
      { start: insertOffset, end: insertOffset },
      { kind: 'attachment', id: att.id, label: att.name },
    );
    applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
  }

  const triggerActions = createComposerTriggerController({
    disabled,
    draft: () => props.draft,
    trackedMentions,
    typedTrigger,
    syntheticSlashOpen,
    setSyntheticSlashOpen,
    getSelection: () => editorHandle?.getSelection() ?? { start: caretPos(), end: selEndPos() },
    applyDraftWithCaret,
    focusEditor: () => editorHandle?.focus(),
    dismissCurrentTrigger: () => setPaletteDismissedFor(props.draft),
    clearDismissed: () => setPaletteDismissedFor(undefined),
    onBeforeTrigger: () => setPlusMenuOpen(false),
  });

  function executeSlashCommand(cmdId: SlashCommandSpec['id'], arg = '', options?: { preserveDraft?: boolean }) {
    const keepDraft = Boolean(options?.preserveDraft) && cmdId !== 'new';
    setSyntheticSlashOpen(false);
    setPaletteDismissedFor(undefined);
    if (!keepDraft) {
      lastDraftSeen = '';
      setTrackedMentions([]);
      props.setDraft('');
      setCaretPos(0);
      setSelEndPos(0);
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
          trayContextRefs().length > 0 ||
          props.stagedAttachments.length > 0)
      ) {
        const payload = buildPayload();
        const textToSend = payload.combined ? `${base}\n\n${t('desktop.bots.focus')} ${payload.combined}` : base;
        lastDraftSeen = '';
        props.setDraft('');
        setCaretPos(0);
        setSelEndPos(0);
        dispatchSend(
          textToSend,
          payload.attachmentIds,
          payload.contextRefs.length > 0 ? payload.contextRefs : undefined,
          pendingOverride,
        );
      } else {
        lastDraftSeen = base;
        props.setDraft(base);
        setCaretPos(base.length);
        setSelEndPos(base.length);
        queueMicrotask(() => editorHandle?.focus());
      }
    } else if (cmdId === 'help') setHelpOpen(true);
  }

  function selectSlashSkill(skill: SlashSkillItem) {
    const wasSynthetic = syntheticSlashOpen();
    const active = typedTrigger();
    setSyntheticSlashOpen(false);
    setPaletteDismissedFor(undefined);
    setTrayContextRefs((prev) => {
      if (prev.some((entry) => entry.kind === 'skill' && entry.id === skill.id)) return prev;
      return [
        ...prev,
        {
          kind: 'skill',
          id: skill.id,
          label: `/${skill.slug || skill.name}`,
          subtitle: skill.name !== skill.slug ? skill.name : undefined,
        },
      ];
    });
    if (!wasSynthetic && active?.mode === 'slash') {
      const removed = removeTriggerRange(props.draft, trackedMentions(), { start: active.start, end: active.end });
      applyDraftWithCaret(removed.text, removed.tracked, removed.caret);
    } else {
      queueMicrotask(() => editorHandle?.focus());
    }
  }

  function selectMentionCandidate(item: MentionCandidate) {
    const active = typedTrigger();
    if (active?.mode !== 'mention') return;
    setSyntheticSlashOpen(false);
    triggerActions.markMentionPicked();
    setRecencyMap(recordMentionUsage(item.kind, item.id));
    setPaletteDismissedFor(undefined);
    setDrillDir(undefined);

    // Pure inline model: insert every picked mention (`file`, `dir`, `attachment`, `bot`,
    // `all`, `skill`, `flow`, `session`) as an atomic inline chip at the caret so reference
    // relationships stay explicit inside the message sentence.
    const inserted = insertTrackedMention(
      props.draft,
      trackedMentions(),
      { start: active.start, end: active.end },
      { kind: item.kind, id: item.id, label: item.label },
    );
    applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
  }

  props.composerHandleRef?.({
    insertMention: (ref) => {
      if (props.bot.archived || props.session?.archived) return;
      const sel = editorHandle?.getSelection() ?? { start: caretPos(), end: selEndPos() };
      const ins = applyExternalMentionToDraft(props.draft, trackedMentions(), sel.start, sel.end, ref);
      setRecencyMap(recordMentionUsage(ref.kind, ref.id));
      applyDraftWithCaret(ins.text, ins.tracked, ins.caret);
    },
  });

  function stepBackDir() {
    const cur = drillDir();
    if (!cur) return;
    const slash = cur.lastIndexOf('/');
    setDrillDir(slash > 0 ? cur.slice(0, slash) : undefined);
  }

  function buildPayload(draftText = props.draft, tracked = trackedMentions(), tray = trayContextRefs()) {
    const { wireText, contextRefs } = serializeDraftToWire(draftText, tracked, tray);
    return {
      combined: [wireText, ...pastes().map((item) => item.text)].filter(Boolean).join('\n\n'),
      attachmentIds: props.stagedAttachments.map((item) => item.id),
      contextRefs,
    };
  }

  function dispatchSend(
    text: string,
    attachmentIds: string[],
    contextRefs?: StructuredContextRef[],
    sessionModelOverride?: ModelSelection,
  ) {
    const sessionKeyAtSubmit = `${props.bot.id}:${props.session?.id ?? ''}`;
    const snapshotPastes = pastes();
    const snapshotTracked = trackedMentions();
    const snapshotTray = trayContextRefs();
    let clearedByHandler = false;

    const clearExtras = () => {
      clearedByHandler = true;
      setPastes([]);
      setTrackedMentions([]);
      setTrayContextRefs([]);
      setSyntheticSlashOpen(false);
      setPaletteDismissedFor(undefined);
      setHistoryIndex(-1);
    };

    const composerControl: BotComposerSendControl = {
      isExtrasClean: () => pastes().length === 0 && trackedMentions().length === 0 && trayContextRefs().length === 0,
      clearExtras,
      restoreExtras: () => {
        if (`${props.bot.id}:${props.session?.id ?? ''}` !== sessionKeyAtSubmit) return;
        if (snapshotPastes.length > 0) setPastes(snapshotPastes);
        if (snapshotTracked.length > 0) setTrackedMentions(snapshotTracked);
        if (snapshotTray.length > 0) setTrayContextRefs(snapshotTray);
      },
    };

    const result = props.onSend(text, attachmentIds, contextRefs, sessionModelOverride, composerControl);
    // Preserve compatibility with direct test stubs or handlers that don't invoke `composerControl.clearExtras()`.
    if (!clearedByHandler && result !== false) {
      if (result && typeof result === 'object' && typeof result.then === 'function') {
        void result
          .then((ok) => {
            if (ok !== false && !clearedByHandler) clearExtras();
          })
          .catch(() => {});
      } else {
        clearExtras();
      }
    }
  }

  function finalizeSteerSubmit(result: ComposerSubmitResult) {
    if (result === false) return;
    const clear = () => {
      setPastes([]);
      setTrackedMentions([]);
      setTrayContextRefs([]);
      setSyntheticSlashOpen(false);
      setPaletteDismissedFor(undefined);
      setHistoryIndex(-1);
    };
    if (result && typeof result === 'object' && typeof result.then === 'function') {
      void result
        .then((ok) => {
          if (ok !== false) clear();
        })
        .catch(() => {});
    } else {
      clear();
    }
  }

  function submit(event?: Event) {
    event?.preventDefault();
    if (disabled() || props.pending || uploading() || !hasPayload()) return;
    const trimmed = props.draft.trim();
    // Execute explicit slash commands even when typed with arguments (e.g. `/compact keep metrics`).
    if (
      trimmed.startsWith('/') &&
      pastes().length === 0 &&
      props.stagedAttachments.length === 0 &&
      trayContextRefs().length === 0
    ) {
      const parsedSlash = parseSlashInvocation(trimmed, { isGroupChat: false });
      if (parsedSlash) {
        executeSlashCommand(parsedSlash.id, parsedSlash.arg);
        return;
      }
    }
    // Support direct `/skill-slug [prompt]` submission without opening the palette.
    if (trimmed.startsWith('/')) {
      const parsedSkill = parseSlashSkillInvocation(props.draft, availableSlashSkills(), { isGroupChat: false });
      if (parsedSkill) {
        const nextTray: TrayContextRef[] = trayContextRefs().some(
          (entry) => entry.kind === 'skill' && entry.id === parsedSkill.skill.id,
        )
          ? trayContextRefs()
          : [
              ...trayContextRefs(),
              {
                kind: 'skill',
                id: parsedSkill.skill.id,
                label: `/${parsedSkill.skill.slug || parsedSkill.skill.name}`,
                subtitle: parsedSkill.skill.name !== parsedSkill.skill.slug ? parsedSkill.skill.name : undefined,
              },
            ];
        const stripped = removeTriggerRange(props.draft, trackedMentions(), { start: 0, end: parsedSkill.prefixEnd });
        const { combined, attachmentIds, contextRefs } = buildPayload(stripped.text, stripped.tracked, nextTray);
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
    const { combined, attachmentIds, contextRefs } = buildPayload();
    const fallback = contextRefs.length ? 'Please inspect the referenced context.' : '';
    dispatchSend(combined || fallback, attachmentIds, contextRefs, props.session ? undefined : draftModelOverride());
  }

  function submitSteer() {
    if (disabled() || props.pending || uploading() || !hasPayload() || !inProgress()) return;
    const { combined, attachmentIds, contextRefs } = buildPayload();
    if (!combined && contextRefs.length === 0) return;
    // Mid-turn steer does not carry structured contextRefs; queue via onSend when contextRefs are present.
    const fallback = combined || 'Please inspect the referenced context.';
    if (props.onSteer && contextRefs.length === 0) {
      finalizeSteerSubmit(props.onSteer(combined, attachmentIds));
    } else {
      dispatchSend(fallback, attachmentIds, contextRefs);
    }
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;
    const active = trigger();
    const count = paletteCount();
    if (active && count > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setPaletteIndex((idx) => (idx + 1) % count);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setPaletteIndex((idx) => (idx - 1 + count) % count);
        return;
      }
      if (event.key === 'ArrowRight' && active.mode === 'mention') {
        const focused = mentionItems()[paletteIndex()]?.item;
        if (focused?.kind === 'dir') {
          event.preventDefault();
          setDrillDir(focused.relPath ?? focused.id);
          return;
        }
      }
      if (event.key === 'ArrowLeft' && active.mode === 'mention' && drillDir()) {
        event.preventDefault();
        stepBackDir();
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        if (active.mode === 'slash') {
          const idx = paletteIndex();
          const cmds = slashItems();
          if (idx < cmds.length) {
            const chosen = cmds[idx];
            if (chosen) executeSlashCommand(chosen.id, '', { preserveDraft: syntheticSlashOpen() });
          } else {
            const chosenSkill = slashSkillItems()[idx - cmds.length];
            if (chosenSkill) selectSlashSkill(chosenSkill);
          }
        } else {
          const chosen = mentionItems()[paletteIndex()]?.item;
          if (chosen) selectMentionCandidate(chosen);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (syntheticSlashOpen()) {
          setSyntheticSlashOpen(false);
        } else if (drillDir()) {
          stepBackDir();
        } else {
          setPaletteDismissedFor(props.draft);
        }
        return;
      }
    }
    if (event.key === 'Backspace' && editorHandle) {
      const sel = editorHandle.getSelection();
      if (sel.start === sel.end) {
        if (active?.mode === 'mention' && !active.query && drillDir()) {
          event.preventDefault();
          stepBackDir();
          return;
        }
        const bs = handleAtomicMentionBackspace(props.draft, sel.start, trackedMentions());
        if (bs.handled) {
          event.preventDefault();
          applyDraftWithCaret(bs.text, bs.tracked, bs.caret);
          return;
        }
      }
    }
    if (event.key === 'Tab' && !event.shiftKey && inProgress() && hasPayload()) {
      event.preventDefault();
      submitSteer();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if ((event.metaKey || event.ctrlKey) && document.querySelector('[data-inline-attention-active="true"]')) {
        return;
      }
      event.preventDefault();
      submit();
      return;
    }
    if (event.key === 'Escape') {
      if (syntheticSlashOpen()) {
        event.preventDefault();
        setSyntheticSlashOpen(false);
        return;
      }
      if (active) {
        event.preventDefault();
        setPaletteDismissedFor(props.draft);
        return;
      }
      if (modelPopoverOpen()) {
        event.preventDefault();
        setModelPopoverOpen(false);
        return;
      }
      if (props.replyTo) {
        event.preventDefault();
        props.onClearReply();
        return;
      }
    }
    if (event.key === 'ArrowUp' && props.userHistory.length > 0) {
      const sel = editorHandle?.getSelection() ?? { start: caretPos(), end: selEndPos() };
      const atBoundary =
        sel.start === sel.end &&
        ((!props.draft && sel.start === 0) ||
          (historyIndex() >= 0 && (sel.start === 0 || sel.start === props.draft.length)));
      if (atBoundary) {
        event.preventDefault();
        const nextIndex = Math.min(props.userHistory.length - 1, historyIndex() + 1);
        if (historyIndex() === -1) {
          setSavedDraftBeforeHistory(props.draft);
          setSavedTrackedBeforeHistory(trackedMentions());
        }
        setHistoryIndex(nextIndex);
        const validAttachmentIds = new Set(props.stagedAttachments.map((item) => item.id));
        const hydrated = hydrateWireToDraft(props.userHistory[nextIndex] ?? '', { validAttachmentIds });
        applyDraftWithCaret(hydrated.text, hydrated.tracked, hydrated.text.length);
      }
    } else if (event.key === 'ArrowDown' && historyIndex() >= 0) {
      const sel = editorHandle?.getSelection() ?? { start: caretPos(), end: selEndPos() };
      const atBoundary = sel.start === sel.end && (sel.start === 0 || sel.start === props.draft.length);
      if (atBoundary) {
        event.preventDefault();
        const nextIndex = historyIndex() - 1;
        setHistoryIndex(nextIndex);
        if (nextIndex < 0) {
          const restoredText = savedDraftBeforeHistory();
          applyDraftWithCaret(restoredText, savedTrackedBeforeHistory(), restoredText.length);
        } else {
          const validAttachmentIds = new Set(props.stagedAttachments.map((item) => item.id));
          const hydrated = hydrateWireToDraft(props.userHistory[nextIndex] ?? '', { validAttachmentIds });
          applyDraftWithCaret(hydrated.text, hydrated.tracked, hydrated.text.length);
        }
      }
    }
  }

  function startEditQueued(runId: string, currentText: string) {
    const prev = editingQueued();
    if (prev && prev.runId !== runId) {
      void invoke('runs.lockQueuedEdit', { runId: prev.runId, locked: false }).catch(() => {});
    }
    setEditingQueued({ runId, text: currentText });
    void editQueueAction.execute(() => invoke('runs.lockQueuedEdit', { runId, locked: true }));
  }

  function closeEditQueued() {
    const current = editingQueued();
    setEditingQueued(undefined);
    if (current) {
      void invoke('runs.lockQueuedEdit', { runId: current.runId, locked: false }).catch(() => {});
    }
  }

  function saveQueuedEdit(event: Event) {
    event.preventDefault();
    const current = editingQueued();
    if (!current || !current.text.trim()) return;
    void editQueueAction.execute(
      () => invoke('runs.updateQueued', { runId: current.runId, text: current.text.trim() }),
      () => {
        setEditingQueued(undefined);
        refreshHostViews();
      },
    );
  }

  onCleanup(() => {
    const current = editingQueued();
    if (current) void invoke('runs.lockQueuedEdit', { runId: current.runId, locked: false }).catch(() => {});
  });

  const directAskUserReplyReady = () =>
    Boolean(props.pendingAskUser && hasPayload() && !props.replyTo) &&
    props.stagedAttachments.length + trayContextRefs().length === 0;
  const primaryMode = () => resolveBotComposerPrimaryMode(inProgress(), hasPayload(), directAskUserReplyReady());
  const primaryDisabled = () =>
    primaryMode() === 'stop'
      ? props.activeRun?.status === 'cancelling'
      : !hasPayload() || props.pending || uploading() || disabled();
  const speechState = useSpeechTtsState();
  const speechCollarEnabled = () => props.showSpeechCollar !== false;
  const speechActive = () =>
    speechCollarEnabled() && speechState().status !== 'idle' && Boolean(speechState().messageId);
  const [bgCmdCount, setBgCmdCount] = createSignal(0);
  createEffect(speechCollarEnabled, (enabled) => {
    if (!enabled) return;
    return registerInlineSpeechHost();
  });
  const hasDockedCollar = () =>
    speechActive() || bgCmdCount() > 0 || props.queuedRuns.length > 0 || Boolean(props.replyTo);

  return (
    <div ref={useToastBottomAnchor('bot-composer')} class="composer-wrap">
      <div ref={composerAnchorRef} class={['composer-anchor', { 'has-collar': hasDockedCollar() }]}>
        <div class="composer-collar-stack" style={hasDockedCollar() ? undefined : { display: 'none' }}>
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
            editingRunId={editingQueued()?.runId}
            onStartEdit={startEditQueued}
            onNotice={props.onNotice}
            onError={setQueueError}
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
                      : renderMentionDisplayText(reply().text).trim() || reply().location?.label || '';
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
        <Show when={trigger()}>
          {(active) => (
            <UnifiedMentionPalette
              mode={active().mode}
              isGroupChat={false}
              hasWorkspace={
                (catalogData()?.hasWorkspace ?? Boolean(props.bot.hasWorkspace || props.bot.workspacePath)) ||
                props.stagedAttachments.length > 0
              }
              category={mentionCategory()}
              onCategoryChange={setMentionCategory}
              drillDir={drillDir()}
              onStepBackDir={stepBackDir}
              onDrillDir={(rel) => setDrillDir(rel)}
              mentionItems={mentionItems()}
              slashItems={slashItems()}
              slashSkills={slashSkillItems()}
              botsById={botsById()}
              planMode={props.planMode}
              compacting={props.compacting}
              activeIndex={paletteIndex()}
              loading={active().mode === 'mention' && catalogLoading()}
              onHover={setPaletteIndex}
              onSelectMention={selectMentionCandidate}
              onSelectSlash={(cmd) => executeSlashCommand(cmd.id, '', { preserveDraft: syntheticSlashOpen() })}
              onSelectSlashSkill={selectSlashSkill}
              onSwitchMode={triggerActions.switchPaletteMode}
            />
          )}
        </Show>
        <form class="composer live-composer" onSubmit={submit}>
          <ComposerAttachmentsStrip
            trayContextRefs={trayContextRefs()}
            stagedAttachments={props.stagedAttachments}
            stagedAnnotations={props.stagedAnnotations}
            pastes={pastes()}
            disabled={disabled()}
            onRemoveTrayRef={(kind, id) =>
              setTrayContextRefs((list) => list.filter((entry) => !(entry.kind === kind && entry.id === id)))
            }
            onPreviewAttachment={props.onPreviewAttachment}
            onInsertAttachmentRef={insertAttachmentReference}
            onAnnotateAttachment={props.onAnnotateAttachment}
            onRemoveAttachment={(attId) => {
              if (props.onRemoveAttachment) props.onRemoveAttachment(attId);
              else props.setStagedAttachments((list) => list.filter((item) => item.id !== attId));
            }}
            onEditPaste={setEditingPaste}
            onRemovePaste={(pasteId) => setPastes((list) => list.filter((item) => item.id !== pasteId))}
          />

          <div class={['composer-editor-stack', { 'has-inline-chips': trackedMentions().length > 0 }]}>
            <RichComposerInput
              value={props.draft}
              trackedMentions={trackedMentions()}
              attachmentMetaById={attachmentMetaById()}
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
                lastDraftSeen = nextText;
                if (syntheticSlashOpen()) setSyntheticSlashOpen(false);
                setHistoryIndex(-1);
                setTrackedMentions(nextTracked);
                props.setDraft(nextText);
                setCaretPos(sel.start);
                setSelEndPos(sel.end);
              }}
              onSelectionChange={(sel) => {
                setCaretPos(sel.start);
                setSelEndPos(sel.end);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />
          </div>

          <ErrorNotice
            error={props.error ?? attachError() ?? queueError() ?? editQueueAction.error() ?? modelError()}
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
                onToggleMention={triggerActions.openMentionTrigger}
                onToggleSlash={triggerActions.openSlashTrigger}
                onNewConversation={() => {
                  setPlusMenuOpen(false);
                  props.onNewConversation();
                }}
              />
              <ComposerShortcutTriggers
                activeMode={trigger()?.mode}
                disabled={disabled()}
                showDivider
                mentionTestId="composer-mention-trigger"
                slashTestId="composer-slash-trigger"
                onToggleMention={triggerActions.toggleMentionTrigger}
                onToggleSlash={triggerActions.toggleSlashTrigger}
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
                class={['icon-button send-button composer-primary-btn', { 'stop-button': primaryMode() === 'stop' }]}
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
        queued={editingQueued()}
        pending={editQueueAction.pending()}
        onChangeText={(text) => setEditingQueued((cur) => (cur ? { ...cur, text } : cur))}
        onSave={saveQueuedEdit}
        onClose={closeEditQueued}
      />
    </div>
  );
}
