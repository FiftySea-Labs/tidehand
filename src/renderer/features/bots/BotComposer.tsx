import {
  detectComposerTrigger,
  filterSlashCommands,
  filterSlashSkills,
  getFileVisualKind,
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
  type MentionCandidate,
  type MentionFilterCategory,
  type SlashCommandSpec,
  type SlashSkillItem,
  type StructuredContextRef,
  type TrackedDraftMention,
  type TrayContextRef,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { DictationStateSnapshot } from '../../../shared/dictation';
import type { ModelSelection, Run } from '../../../shared/host';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { modelLabel, ModelPicker } from '../settings/ModelPicker';
import type { ExecutorSkillsPayload } from '../settings/capability-types';
import type { ModelDirectory } from '../settings/model-types';
import { RichComposerInput, type RichComposerHandle } from '../../shared/composer/RichComposerInput';
import { formatBytes } from '../../shared/execution/AttachmentPreviewModal';
import { fileVisualToDesktopIcon } from '../../shared/icons/web-brand-icons';
import { ContextGauge } from './ContextGauge';
import {
  getCachedMentionCatalog,
  type MentionCatalogResponse,
  setCachedMentionCatalog,
  useMentionCatalogEpoch,
} from './mention-catalog-cache';
import { loadMentionRecency, recordMentionUsage } from './mention-recency';
import { PermissionPolicyPill } from './PermissionPolicyPill';
import { formatQueuedRunPreview } from './queued-run-utils';
import { UnifiedMentionPalette } from './UnifiedMentionPalette';
import { SpeechTtsBar } from './SpeechTtsBar';
import { createDictationController } from './useDictation';
import { registerInlineSpeechHost, useSpeechTtsState } from './useSpeechTts';
import type {
  AttachmentMeta,
  Bot,
  Conversation,
  ConversationMessage,
  SteerDeliveryResult,
  SteerMode,
} from './live-types';

const LONG_PASTE_CHARS = 4_000;
const LONG_PASTE_LINES = 24;

type CollapsedPaste = {
  id: string;
  text: string;
  lines: number;
};

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('READ_FAILED'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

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
  onClearReply: () => void;
  onSend: (text: string, attachmentIds: string[], contextRefs?: StructuredContextRef[]) => void;
  onSteer?: (text: string, attachmentIds: string[]) => void;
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
  showSpeechCollar?: boolean;
  pending: boolean;
  error?: unknown;
}) {
  const { t } = usePreferences();
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  const [savedDraftBeforeHistory, setSavedDraftBeforeHistory] = createSignal('');
  const [savedTrackedBeforeHistory, setSavedTrackedBeforeHistory] = createSignal<TrackedDraftMention[]>([]);
  const [pastes, setPastes] = createSignal<CollapsedPaste[]>([]);
  const [editingPaste, setEditingPaste] = createSignal<CollapsedPaste>();
  const [editingQueued, setEditingQueued] = createSignal<{ runId: string; text: string }>();
  const [draggingRunId, setDraggingRunId] = createSignal<string>();
  const [dragOverRunId, setDragOverRunId] = createSignal<string>();
  const [queueAnnouncement, setQueueAnnouncement] = createSignal('');
  const [attachError, setAttachError] = createSignal<unknown>();
  const [uploading, setUploading] = createSignal(false);
  const [modelPopoverOpen, setModelPopoverOpen] = createSignal(false);
  const [helpOpen, setHelpOpen] = createSignal(false);
  const [plusMenuOpen, setPlusMenuOpen] = createSignal(false);
  const [paletteIndex, setPaletteIndex] = createSignal(0);
  const [paletteDismissedFor, setPaletteDismissedFor] = createSignal<string>();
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
  let plusWrapRef: HTMLDivElement | undefined;
  let queueListEl: HTMLUListElement | undefined;
  let editorHandle: RichComposerHandle | undefined;
  let lastDraftSeen = props.draft;
  const queueAction = createHostAction();
  const modelAction = createHostAction();
  const steerCapability = createHostQuery<{ mode: SteerMode }>('runs.steerCapability', () => ({ botId: props.bot.id }));
  const allBotsQuery = createHostQuery<Bot[]>('bots.list', () => ({ includeArchived: false }));
  const botsById = createMemo(() => new Map((allBotsQuery.data() ?? []).map((b) => [b.id, b])));
  const nativeSteer = () => steerCapability.data()?.mode === 'native';

  // Reset inline tracked mentions when draft text is cleared, while preserving Context Tray refs
  // (e.g. picking `@README` from an empty composer clears `@README` to `""` while keeping the chip).
  createEffect(
    () => props.draft,
    (val) => {
      if (!val && trackedMentions().length > 0) {
        setTrackedMentions([]);
        setCaretPos(0);
        setSelEndPos(0);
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
      setCaretPos(0);
      setSelEndPos(0);
    },
  );

  // Caret-aware trigger detection supporting mid-sentence `@`, full-width `＠`, and doc-start `/` or `、`.
  const trigger = createMemo(() => {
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
    if (!plusMenuOpen()) return;
    if (plusWrapRef && !plusWrapRef.contains(event.target as Node)) setPlusMenuOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (plusMenuOpen() && event.key === 'Escape') {
      event.preventDefault();
      setPlusMenuOpen(false);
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
  const selection = () => props.bot.selection ?? props.models?.botSelection;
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

  function formatDictationError(code: string): string {
    if (code.includes('DICTATION_MIC_DENIED')) return t('desktop.bots.microphoneAccessDeniedEnableIt');
    if (code.includes('DICTATION_CLOUD_NOT_CONFIGURED')) return t('desktop.bots.configureASpeechApiOr');
    if (code.includes('DICTATION_LOCAL_NOT_INSTALLED')) return t('desktop.bots.offlineSpeechModelNotDownloaded');
    if (code.includes('DICTATION_AUTH_FAILED')) return t('desktop.bots.speechApiAuthenticationFailedCheck');
    if (code.includes('DICTATION_EMPTY')) return t('desktop.bots.noSpeechDetected');
    return t('desktop.bots.transcriptionFailedYouCanRetry');
  }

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

  function executeSlashCommand(cmdId: SlashCommandSpec['id'], arg = '') {
    lastDraftSeen = '';
    setTrackedMentions([]);
    props.setDraft('');
    setCaretPos(0);
    setSelEndPos(0);
    setPaletteDismissedFor(undefined);
    if (cmdId === 'new') props.onNewConversation();
    else if (cmdId === 'compact') props.onCompact?.(arg || undefined);
    else if (cmdId === 'model') setModelPopoverOpen(true);
    else if (cmdId === 'plan') props.onTogglePlanMode?.();
    else if (cmdId === 'export') props.onExport?.();
    else if (cmdId === 'side') props.onSideQuestion?.(arg || undefined);
    else if (cmdId === 'to-flow') {
      const base = t('desktop.bots.pleaseDistillTheWorkflowWe');
      if (arg) {
        props.onSend(`${base}\n\n${t('desktop.bots.focus')} ${arg}`, []);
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
    const active = trigger();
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
    if (active?.mode === 'slash') {
      const removed = removeTriggerRange(props.draft, trackedMentions(), { start: active.start, end: active.end });
      applyDraftWithCaret(removed.text, removed.tracked, removed.caret);
    } else {
      queueMicrotask(() => editorHandle?.focus());
    }
  }

  function selectMentionCandidate(item: MentionCandidate) {
    const active = trigger();
    if (active?.mode !== 'mention') return;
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

  function stepBackDir() {
    const cur = drillDir();
    if (!cur) return;
    const slash = cur.lastIndexOf('/');
    setDrillDir(slash > 0 ? cur.slice(0, slash) : undefined);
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
        const stripped = removeTriggerRange(props.draft, trackedMentions(), {
          start: 0,
          end: parsedSkill.prefixEnd,
        });
        const { wireText, contextRefs } = serializeDraftToWire(stripped.text, stripped.tracked, nextTray);
        const combined = [wireText, ...pastes().map((item) => item.text)].filter(Boolean).join('\n\n');
        const attachmentIds = props.stagedAttachments.map((item) => item.id);
        setPastes([]);
        setTrackedMentions([]);
        setTrayContextRefs([]);
        setHistoryIndex(-1);
        props.onSend(
          combined || `Use the "${parsedSkill.skill.name}" skill for this request.`,
          attachmentIds,
          contextRefs,
        );
        return;
      }
    }
    const { wireText, contextRefs } = serializeDraftToWire(props.draft, trackedMentions(), trayContextRefs());
    const combined = [wireText, ...pastes().map((item) => item.text)].filter(Boolean).join('\n\n');
    const attachmentIds = props.stagedAttachments.map((item) => item.id);
    setPastes([]);
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setHistoryIndex(-1);
    props.onSend(
      combined || (contextRefs.length ? 'Please inspect the referenced context.' : ''),
      attachmentIds,
      contextRefs,
    );
  }

  function submitSteer() {
    if (disabled() || props.pending || uploading() || !hasPayload() || !inProgress()) return;
    const { wireText, contextRefs } = serializeDraftToWire(props.draft, trackedMentions(), trayContextRefs());
    const combined = [wireText, ...pastes().map((item) => item.text)].filter(Boolean).join('\n\n');
    const attachmentIds = props.stagedAttachments.map((item) => item.id);
    if (!combined && contextRefs.length === 0) return;
    setPastes([]);
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setHistoryIndex(-1);
    // Mid-turn steer does not carry structured contextRefs; queue via onSend when contextRefs are present.
    if (props.onSteer && contextRefs.length === 0) {
      props.onSteer(combined, attachmentIds);
    } else {
      props.onSend(combined || 'Please inspect the referenced context.', attachmentIds, contextRefs);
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
            if (chosen) executeSlashCommand(chosen.id);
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
        if (drillDir()) {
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

  function saveModelSelection(next?: ModelSelection) {
    void modelAction.execute(
      () =>
        invoke('bots.save', {
          id: props.bot.id,
          expectedVersion: props.bot.version,
          name: props.bot.name,
          role: props.bot.role,
          selection: next ?? null,
        }),
      () => {
        refreshHostViews();
      },
    );
  }

  function startEditQueued(runId: string, text: string) {
    setEditingQueued({ runId, text });
    void invoke('runs.lockQueuedEdit', { runId, locked: true }).catch(() => {});
  }

  function closeEditQueued() {
    const target = editingQueued();
    setEditingQueued(undefined);
    if (target) void invoke('runs.lockQueuedEdit', { runId: target.runId, locked: false }).catch(() => {});
  }

  function saveQueuedEdit(event: Event) {
    event.preventDefault();
    const target = editingQueued();
    if (!target?.text.trim()) return;
    void queueAction.execute(
      () => invoke('runs.updateQueued', { runId: target.runId, text: target.text.trim() }),
      () => {
        setEditingQueued(undefined);
        refreshHostViews();
      },
    );
  }

  function reorderQueue(nextIds: string[]) {
    const sid = props.session?.id;
    if (!sid || nextIds.length < 2) return;
    void queueAction.execute(
      () => invoke('runs.reorderQueued', { botId: props.bot.id, sessionId: sid, runIds: nextIds }),
      () => {
        setQueueAnnouncement(t('desktop.bots.reorderedQueuedMessages'));
        refreshHostViews();
      },
    );
  }

  function moveQueuedByKeyboard(runId: string, delta: -1 | 1) {
    const ids = props.queuedRuns.map((r) => r.id);
    const from = ids.indexOf(runId);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    reorderQueue(next);
  }

  function startQueuePointerDrag(runId: string, event: PointerEvent) {
    if (event.button !== 0 || props.queuedRuns.length < 2) return;
    event.preventDefault();
    setDraggingRunId(runId);
    setDragOverRunId(runId);
    const onMove = (moveEvent: PointerEvent) => {
      if (!queueListEl) return;
      const rows = [...queueListEl.querySelectorAll<HTMLLIElement>('[data-queue-run-id]')];
      let targetId = runId;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (moveEvent.clientY >= rect.top && moveEvent.clientY <= rect.bottom) {
          targetId = row.dataset.queueRunId ?? runId;
          break;
        }
        if (moveEvent.clientY > mid) targetId = row.dataset.queueRunId ?? targetId;
      }
      setDragOverRunId(targetId);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const fromId = draggingRunId();
      const toId = dragOverRunId();
      setDraggingRunId(undefined);
      setDragOverRunId(undefined);
      if (!fromId || !toId || fromId === toId) return;
      const ids = props.queuedRuns.map((r) => r.id);
      const from = ids.indexOf(fromId);
      const to = ids.indexOf(toId);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...ids];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      reorderQueue(next);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function promoteQueuedToSteer(runId: string) {
    void queueAction.execute(
      () => invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId }),
      (result) => {
        refreshHostViews();
        if (result.delivery === 'steered') {
          props.onNotice?.(t('desktop.bots.steeredActiveTurn'));
        } else {
          props.onNotice?.(t('desktop.bots.prioritizedToNextTurnEngine'));
        }
      },
    );
  }

  const primaryMode = () => {
    if (inProgress() && !hasPayload()) return 'stop' as const;
    if (inProgress()) return 'queue' as const;
    return 'send' as const;
  };
  const primaryDisabled = () =>
    primaryMode() === 'stop'
      ? props.activeRun?.status === 'cancelling'
      : !hasPayload() || props.pending || uploading() || disabled();
  const speechState = useSpeechTtsState();
  const speechCollarEnabled = () => props.showSpeechCollar !== false;
  const speechActive = () =>
    speechCollarEnabled() && speechState().status !== 'idle' && Boolean(speechState().messageId);
  createEffect(speechCollarEnabled, (enabled) => {
    if (!enabled) return;
    return registerInlineSpeechHost();
  });
  const hasDockedCollar = () => speechActive() || props.queuedRuns.length > 0 || Boolean(props.replyTo);

  return (
    <div class="composer-wrap">
      <div class={['composer-anchor', { 'has-collar': hasDockedCollar() }]}>
        <Show when={hasDockedCollar()}>
          <div class="composer-collar-stack">
            <Show when={speechCollarEnabled()}>
              <SpeechTtsBar variant="collar" />
            </Show>
            <Show when={props.queuedRuns.length > 0}>
              <div class="queue-strip" role="region" aria-label={t('desktop.bots.queuedMessages')}>
                <div class="queue-strip-head">
                  <span class="queue-strip-title muted">
                    <Icon name="clock" />
                    <span>{t('desktop.bots.queued', { count: props.queuedRuns.length })}</span>
                  </span>
                  <Show when={props.queuedRuns.length > 1}>
                    <span class="muted queue-drag-hint">{t('desktop.bots.dragOrAltToReorder')}</span>
                  </Show>
                </div>
                <ul ref={queueListEl} class="queue-list">
                  <For each={props.queuedRuns}>
                    {(qRun) => {
                      const qText = () => String(qRun.request.input?.text ?? '');
                      const qPreview = () => formatQueuedRunPreview(qRun);
                      const isLocked = () => editingQueued()?.runId === qRun.id;
                      return (
                        <li
                          data-queue-run-id={qRun.id}
                          tabindex={0}
                          class={[
                            'queue-item',
                            {
                              'is-dragging': draggingRunId() === qRun.id,
                              'is-drop-target': Boolean(
                                dragOverRunId() === qRun.id && draggingRunId() && draggingRunId() !== qRun.id,
                              ),
                              'is-editing-locked': isLocked(),
                            },
                          ]}
                          onKeyDown={(e) => {
                            if (e.altKey && e.key === 'ArrowUp') {
                              e.preventDefault();
                              moveQueuedByKeyboard(qRun.id, -1);
                            } else if (e.altKey && e.key === 'ArrowDown') {
                              e.preventDefault();
                              moveQueuedByKeyboard(qRun.id, 1);
                            }
                          }}
                        >
                          <Show when={props.queuedRuns.length > 1}>
                            <button
                              type="button"
                              class="queue-drag-handle"
                              aria-label={t('desktop.bots.dragToReorder')}
                              title={t('desktop.bots.dragToReorder')}
                              onPointerDown={(e) => startQueuePointerDrag(qRun.id, e)}
                            >
                              <Icon name="dragHandle" size="sm" />
                            </button>
                          </Show>
                          <span class="queue-item-text" title={qPreview()}>
                            {qPreview()}
                          </span>
                          <div class="queue-item-actions">
                            <Show when={inProgress()}>
                              <button
                                type="button"
                                class="mini-icon-btn"
                                title={nativeSteer() ? t('desktop.bots.steerNow') : t('desktop.bots.moveToNext')}
                                onClick={() => promoteQueuedToSteer(qRun.id)}
                              >
                                <Icon name="send" />
                              </button>
                            </Show>
                            <button
                              type="button"
                              class="mini-icon-btn"
                              title={t('desktop.base.edit')}
                              onClick={() => startEditQueued(qRun.id, qText())}
                            >
                              <Icon name="edit" />
                            </button>
                            <button
                              type="button"
                              class="mini-icon-btn danger"
                              title={t('desktop.base.cancel')}
                              onClick={() =>
                                void queueAction.execute(
                                  () => invoke('runs.cancel', { runId: qRun.id }),
                                  refreshHostViews,
                                )
                              }
                            >
                              <Icon name="close" />
                            </button>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
                <span class="sr-only" role="status" aria-live="polite">
                  {queueAnnouncement()}
                </span>
              </div>
            </Show>

            <Show when={props.replyTo}>
              {(reply) => (
                <div class="reply-quote-bar">
                  <Icon name="reply" size="sm" />
                  <span class="reply-quote-text">
                    <strong>{reply().role === 'user' ? t('desktop.base.user') : props.bot.name}:</strong>{' '}
                    {renderMentionDisplayText(reply().text).slice(0, 140)}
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
        </Show>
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
              onSelectSlash={(cmd) => executeSlashCommand(cmd.id)}
              onSelectSlashSkill={selectSlashSkill}
            />
          )}
        </Show>
        <form class="composer live-composer" onSubmit={submit}>
          <Show when={props.stagedAttachments.length > 0 || pastes().length > 0 || trayContextRefs().length > 0}>
            <div class="composer-attachments-strip">
              <For each={trayContextRefs()}>
                {(refItem) => (
                  <div
                    class="staged-chip ctx-tray-chip"
                    data-context-kind={refItem.kind}
                    title={refItem.subtitle ?? refItem.id}
                  >
                    <span class="staged-chip-main">
                      <Icon name={refItem.kind === 'dir' ? 'folder' : refItem.kind === 'skill' ? 'sparkles' : 'file'} />
                      <span>{refItem.label}</span>
                      <Show when={refItem.subtitle && refItem.subtitle !== refItem.label}>
                        <small class="ctx-tray-sub">{refItem.subtitle}</small>
                      </Show>
                    </span>
                    <button
                      type="button"
                      class="staged-chip-remove"
                      aria-label={t('common.action.remove')}
                      onClick={() =>
                        setTrayContextRefs((list) =>
                          list.filter((entry) => !(entry.kind === refItem.kind && entry.id === refItem.id)),
                        )
                      }
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                )}
              </For>
              <For each={props.stagedAttachments}>
                {(att) => {
                  const markCount = () =>
                    (props.stagedAnnotations?.[att.id]?.length ?? 0) || (att.annotationSummary?.count ?? 0);
                  return (
                    <div class={['staged-chip', { 'is-annotated': markCount() > 0 }]}>
                      <button type="button" class="staged-chip-main" onClick={() => props.onPreviewAttachment(att)}>
                        <Icon
                          name={
                            att.kind === 'image'
                              ? 'image'
                              : fileVisualToDesktopIcon(getFileVisualKind({ name: att.name, mimeType: att.mimeType }))
                          }
                          size="sm"
                        />
                        <span>{att.name}</span>
                        <Show when={markCount() > 0}>
                          <span class="staged-chip-annotated">{t('desktop.bots.marks', { p0: markCount() })}</span>
                        </Show>
                        <small class="muted">{formatBytes(att.bytes)}</small>
                      </button>
                      <button
                        type="button"
                        class="staged-chip-ref"
                        disabled={disabled()}
                        title={t('common.composer.mention.insertRef')}
                        aria-label={t('common.composer.mention.insertRef')}
                        onMouseDown={(e) => {
                          // Keep focus and caret position inside the rich composer when clicking.
                          e.preventDefault();
                        }}
                        onClick={() => insertAttachmentReference(att)}
                      >
                        @
                      </button>
                      <Show when={att.kind === 'image' && props.onAnnotateAttachment}>
                        <button
                          type="button"
                          class="staged-chip-annotate"
                          title={t('desktop.bots.annotateImage')}
                          aria-label={t('desktop.bots.annotateImage')}
                          onClick={() => props.onAnnotateAttachment?.(att)}
                        >
                          <Icon name="edit" />
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="staged-chip-remove"
                        aria-label={t('common.action.remove')}
                        onClick={() => {
                          if (props.onRemoveAttachment) props.onRemoveAttachment(att.id);
                          else props.setStagedAttachments((list) => list.filter((item) => item.id !== att.id));
                        }}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  );
                }}
              </For>
              <For each={pastes()}>
                {(paste) => (
                  <div class="staged-chip">
                    <button type="button" class="staged-chip-main" onClick={() => setEditingPaste(paste)}>
                      <Icon name="file" />
                      <span>{t('desktop.bots.pastedTextLines', { lines: paste.lines })}</span>
                    </button>
                    <button
                      type="button"
                      class="staged-chip-remove"
                      aria-label={t('common.action.remove')}
                      onClick={() => setPastes((list) => list.filter((item) => item.id !== paste.id))}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <div class={['composer-editor-stack', { 'has-inline-chips': trackedMentions().length > 0 }]}>
            <RichComposerInput
              value={props.draft}
              trackedMentions={trackedMentions()}
              attachmentMetaById={attachmentMetaById()}
              ariaLabel={t('desktop.base.message')}
              placeholder={inProgress() ? t('desktop.bots.queueAFollowUpMessage') : t('desktop.base.message')}
              disabled={disabled()}
              editorRef={(h) => {
                editorHandle = h;
              }}
              elementRef={(el) => {
                props.inputRef(el);
              }}
              onChange={(nextText, nextTracked, sel) => {
                lastDraftSeen = nextText;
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

          <ErrorNotice error={props.error ?? attachError() ?? queueAction.error() ?? modelAction.error()} />

          <Show when={props.compacting}>
            <div class="composer-status-bar" role="status" aria-live="polite">
              <StreamingIndicator compact label={t('desktop.bots.compactingConversation')} />
            </div>
          </Show>

          <Show when={dictation.recording() || dictation.transcribing() || dictation.errorCode()}>
            <div class="dictation-bar" role="status" aria-live="polite">
              <Show when={dictation.recording()}>
                <span class="dictation-dot is-recording" aria-hidden="true" />
                <div class="dictation-meter" aria-hidden="true">
                  <div
                    class="dictation-meter-fill"
                    style={{ width: `${Math.max(8, Math.round(dictation.level() * 100))}%` }}
                  />
                </div>
                <span class="dictation-time">{`${Math.floor(dictation.elapsedSec() / 60)}:${String(dictation.elapsedSec() % 60).padStart(2, '0')}`}</span>
                <button type="button" class="side-q-text-btn" onClick={dictation.cancel}>
                  {t('desktop.base.cancel')}
                </button>
                <button type="button" class="dictation-stop-pill" onClick={() => void dictation.stopAndTranscribe()}>
                  {t('desktop.bots.finish')}
                </button>
              </Show>
              <Show when={dictation.transcribing()}>
                <StreamingIndicator compact label={t('desktop.bots.transcribingSpeech')} />
              </Show>
              <Show when={!dictation.recording() && !dictation.transcribing() && dictation.errorCode()}>
                {(code) => (
                  <>
                    <span class="dictation-err-text">{formatDictationError(code())}</span>
                    <Show when={dictation.hasRetry()}>
                      <button type="button" class="dictation-retry-btn" onClick={() => void dictation.retryLast()}>
                        {t('common.action.retry')}
                      </button>
                    </Show>
                    <a class="text-link dictation-settings-link" href={href('settings/voice')}>
                      {t('desktop.bots.voiceSettings')}
                    </a>
                    <button
                      type="button"
                      class="mini-icon-btn"
                      aria-label={t('desktop.base.close')}
                      onClick={dictation.dismissRetry}
                    >
                      <Icon name="close" />
                    </button>
                  </>
                )}
              </Show>
            </div>
          </Show>

          <div class="composer-tools">
            <div class="composer-start">
              <div ref={plusWrapRef} class="composer-plus-wrap">
                <button
                  type="button"
                  class="icon-button composer-tool-btn"
                  aria-expanded={plusMenuOpen() ? 'true' : 'false'}
                  aria-haspopup="menu"
                  disabled={disabled() || uploading()}
                  aria-label={t('desktop.base.attachments')}
                  title={t('desktop.base.attachments')}
                  onClick={() => setPlusMenuOpen((v) => !v)}
                >
                  <Icon name="plus" size="md" />
                </button>
                <Show when={plusMenuOpen()}>
                  <div role="menu" class="action-popover composer-plus-menu">
                    <button type="button" class="nav-link" onClick={() => void pickFilesFromSystem()}>
                      <Icon name="attachment" size="sm" />
                      <span>{t('desktop.bots.attachFilesOrImages')}</span>
                    </button>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        props.onNewConversation();
                      }}
                    >
                      <Icon name="plus" size="sm" />
                      <span>{t('desktop.base.newConversation')}</span>
                    </button>
                  </div>
                </Show>
              </div>

              <button
                type="button"
                class="model-link"
                aria-expanded={modelPopoverOpen() ? 'true' : 'false'}
                onClick={() => setModelPopoverOpen((v) => !v)}
              >
                <Icon name="sparkles" size="sm" />
                <span>{modelLabel(props.models, selection()) || t('desktop.base.workspaceDefault')}</span>
                <Show when={selection()?.effort}>{(eff) => <small class="model-effort-pill">{eff()}</small>}</Show>
                <Icon name="down" size="xs" />
              </button>
              <PermissionPolicyPill bot={props.bot} sessionId={props.session?.id} disabled={disabled()} />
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
              <Show when={inProgress() && hasPayload() && !disabled()}>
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

      <Show when={helpOpen()}>
        <Modal title={t('desktop.bots.commandsShortcuts')} onClose={() => setHelpOpen(false)}>
          <dl class="help-shortcuts">
            <div>
              <dt>
                <code>/new</code>
              </dt>
              <dd>{t('desktop.bots.startANewConversation')}</dd>
            </div>
            <div>
              <dt>
                <code>/compact [focus]</code>
              </dt>
              <dd>{t('desktop.bots.compactOlderTurnsIntoA')}</dd>
            </div>
            <div>
              <dt>
                <code>/model</code>
              </dt>
              <dd>{t('desktop.bots.switchModelOrReasoningEffort')}</dd>
            </div>
            <div>
              <dt>
                <code>/plan</code>
              </dt>
              <dd>{t('desktop.bots.togglePlanModeHelp')}</dd>
            </div>
            <div>
              <dt>
                <code>/export</code>
              </dt>
              <dd>{t('desktop.bots.exportConversationToMarkdown')}</dd>
            </div>
            <div>
              <dt>
                <code>/side [question]</code>
              </dt>
              <dd>{t('desktop.bots.askAnEphemeralSideQuestion')}</dd>
            </div>
            <div>
              <dt>
                <code>/to-flow [focus]</code>
              </dt>
              <dd>{t('desktop.bots.promoteThisConversationIntoA')}</dd>
            </div>
            <div>
              <dt>
                <code>@file</code>
              </dt>
              <dd>{t('desktop.bots.attachAFileFromBound')}</dd>
            </div>
            <Show when={voiceInputEnabled()}>
              <div>
                <dt>
                  <kbd>⌥Space</kbd>
                </dt>
                <dd>{t('desktop.bots.toggleVoiceDictation')}</dd>
              </div>
            </Show>
            <div>
              <dt>
                <kbd>⌘F</kbd>
              </dt>
              <dd>{t('desktop.bots.findWithinCurrentConversation')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Enter</kbd> / <kbd>⇧Enter</kbd>
              </dt>
              <dd>{t('desktop.bots.sendOrInsertANewline')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Tab</kbd>
              </dt>
              <dd>{t('desktop.bots.steerActiveTurnOrPrioritize')}</dd>
            </div>
            <div>
              <dt>
                <kbd>⌥↑</kbd> / <kbd>⌥↓</kbd>
              </dt>
              <dd>{t('desktop.bots.reorderFocusedQueuedMessage')}</dd>
            </div>
            <div>
              <dt>
                <kbd>↑</kbd> / <kbd>↓</kbd>
              </dt>
              <dd>{t('desktop.bots.browsePreviousMessagesWhenEmpty')}</dd>
            </div>
          </dl>
        </Modal>
      </Show>

      <Show when={modelPopoverOpen()}>
        <Modal title={t('desktop.bots.modelReasoning')} class="modal-wide" onClose={() => setModelPopoverOpen(false)}>
          <div class="live-stack">
            <ModelPicker
              label={t('desktop.base.model')}
              emptyLabel={t('desktop.base.inheritDefault')}
              selection={props.bot.selection}
              autoOpen
              onChange={(next) => saveModelSelection(next)}
            />
            <div class="dialog-footer-actions">
              <a
                class="text-link"
                href={href(`settings/models/routes/${props.bot.id}`)}
                onClick={() => setModelPopoverOpen(false)}
              >
                {t('desktop.bots.openSmartRoutingSettings')} <Icon name="next" />
              </a>
              <Action primary onClick={() => setModelPopoverOpen(false)}>
                {t('common.action.done')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={editingPaste()} keyed>
        {(paste) => {
          const [value, setValue] = createSignal(paste.text);
          return (
            <Modal
              title={t('desktop.bots.editPastedText')}
              class="modal-wide"
              onClose={() => setEditingPaste(undefined)}
            >
              <div class="live-stack">
                <textarea
                  class="paste-editor-area"
                  rows={12}
                  value={value()}
                  onInput={(e) => setValue(e.currentTarget.value)}
                />
                <div class="dialog-footer-actions">
                  <Action onClick={() => setEditingPaste(undefined)}>{t('desktop.base.cancel')}</Action>
                  <Action
                    primary
                    onClick={() => {
                      const next = value().trim();
                      setPastes((list) =>
                        next
                          ? list.map((item) =>
                              item.id === paste.id ? { ...item, text: next, lines: next.split(/\r?\n/).length } : item,
                            )
                          : list.filter((item) => item.id !== paste.id),
                      );
                      setEditingPaste(undefined);
                    }}
                  >
                    {t('desktop.base.save')}
                  </Action>
                </div>
              </div>
            </Modal>
          );
        }}
      </Show>

      <Show when={editingQueued()} keyed>
        {(queued) => (
          <Modal title={t('desktop.bots.editQueuedMessage')} onClose={closeEditQueued}>
            <form class="live-stack" onSubmit={saveQueuedEdit}>
              <textarea
                class="paste-editor-area"
                rows={4}
                value={queued.text}
                onInput={(e) => setEditingQueued({ ...queued, text: e.currentTarget.value })}
              />
              <div class="dialog-footer-actions">
                <Action onClick={closeEditQueued}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={!queued.text.trim() || queueAction.pending()} onClick={saveQueuedEdit}>
                  {t('desktop.base.save')}
                </Action>
              </div>
            </form>
          </Modal>
        )}
      </Show>
    </div>
  );
}
