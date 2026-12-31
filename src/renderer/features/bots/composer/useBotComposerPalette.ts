import {
  detectComposerTrigger,
  filterSlashCommands,
  filterSlashSkills,
  insertTrackedMention,
  normalizeSlashSkillToken,
  pruneTrackedAttachmentMentions,
  rankMentionCandidates,
  reconcileTrackedDraftEdit,
  removeTriggerRange,
  serializeDraftToWire,
  type ComposerTrigger,
  type MentionCandidate,
  type MentionFilterCategory,
  type SlashCommandSpec,
  type SlashSkillItem,
  type TrackedDraftMention,
  type TrayContextRef,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { useProjectChatDraft } from '../../../shared/composer/project-chat-draft';
import { createHostQuery } from '../../../app/host';
import type { RichComposerHandle } from '../../../shared/composer/RichComposerInput';
import type { ExecutorSkillsPayload } from '../../settings/capability-types';
import { applyExternalMentionToDraft } from '../files/file-format';
import type { AttachmentMeta } from '../live-types';
import { loadMentionRecency, recordMentionUsage } from '../mention-recency';
import type { CollapsedPaste } from './ComposerHelpAndPasteModals';
import { createComposerTriggerController } from './ComposerShortcutTriggers';
import { createMentionCatalogState } from './useMentionCatalog';

export interface UseBotComposerPaletteParams {
  botId: () => string;
  sessionId: () => string | undefined;
  projectId: () => string | undefined;
  disabled: () => boolean;
  draft: () => string;
  setDraft: (value: string) => void;
  stagedAttachments: () => AttachmentMeta[];
  pastes: () => CollapsedPaste[];
  plusMenuOpen: () => boolean;
  setPlusMenuOpen: (open: boolean) => void;
  setVoiceDictated: (value: boolean) => void;
  getEditorHandle: () => RichComposerHandle | undefined;
  getComposerAnchorEl: () => HTMLDivElement | undefined;
  getPlusWrapEl: () => HTMLDivElement | undefined;
  composerHandleRef?: (handle: {
    insertMention: (ref: { kind: 'file' | 'dir'; id: string; label: string }) => void;
  }) => void;
}

/**
 * Manages `@` mention / `/` slash trigger state, mention catalog fetching, slash skill discovery,
 * tracked inline mention reconciliation, context tray refs, and wire-payload serialization for `BotComposer`.
 */
export function useBotComposerPalette(params: UseBotComposerPaletteParams) {
  const projectDraft = useProjectChatDraft();
  const [paletteIndex, setPaletteIndex] = createSignal(0);
  const [paletteDismissedFor, setPaletteDismissedFor] = createSignal<string>();
  const [syntheticSlashOpen, setSyntheticSlashOpen] = createSignal(false);
  const [caretPos, setCaretPos] = createSignal(0);
  const [selEndPos, setSelEndPos] = createSignal(0);
  const [trackedMentions, setTrackedMentions] = projectDraft?.mentions ?? createSignal<TrackedDraftMention[]>([]);
  const [trayContextRefs, setTrayContextRefs] = projectDraft?.tray ?? createSignal<TrayContextRef[]>([]);
  const [mentionCategory, setMentionCategory] = createSignal<MentionFilterCategory>('all');
  const [drillDir, setDrillDir] = createSignal<string | undefined>(undefined);
  const [recencyMap, setRecencyMap] = createSignal<Record<string, number>>(loadMentionRecency());
  let lastDraftSeen = untrack(() => params.draft());
  const catalog = createMentionCatalogState();
  const { catalogData, catalogLoading } = catalog;

  function markDraftSeen(nextText: string) {
    lastDraftSeen = nextText;
  }

  function applyDraftWithCaret(nextText: string, nextTracked: TrackedDraftMention[], nextCaret: number) {
    lastDraftSeen = nextText;
    setTrackedMentions(nextTracked);
    params.setDraft(nextText);
    setCaretPos(nextCaret);
    setSelEndPos(nextCaret);
    queueMicrotask(() => {
      const editorHandle = params.getEditorHandle();
      if (editorHandle) {
        editorHandle.focus();
        editorHandle.setSelection(nextCaret, nextCaret);
      }
    });
  }

  // Reset inline tracked mentions when draft text is cleared, while preserving Context Tray refs
  // (e.g. picking `@README` from an empty composer clears `@README` to `""` while keeping the chip).
  createEffect(
    () => params.draft(),
    (val) => {
      const currentTracked = untrack(trackedMentions);
      if (!val) {
        params.setVoiceDictated(false);
        if (currentTracked.length > 0) {
          setTrackedMentions([]);
          setCaretPos(0);
          setSelEndPos(0);
        }
        setSyntheticSlashOpen(false);
      }
      if (val !== lastDraftSeen) {
        params.setVoiceDictated(false);
        if (val && currentTracked.length > 0) {
          setTrackedMentions((prev) => reconcileTrackedDraftEdit(lastDraftSeen, val, prev));
        }
        lastDraftSeen = val;
      }
    },
  );

  // Caret-aware trigger detection supporting mid-sentence `@`, full-width `＠`, and doc-start `/` or `、`.
  const typedTrigger = createMemo(() => {
    const val = params.draft();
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

  catalog.bindFetch({
    trigger,
    target: () => ({
      kind: 'bot',
      id: params.botId(),
      projectId: params.projectId(),
    }),
  });

  const triggerActions = createComposerTriggerController({
    disabled: params.disabled,
    draft: params.draft,
    trackedMentions,
    typedTrigger,
    syntheticSlashOpen,
    setSyntheticSlashOpen,
    getSelection: () => params.getEditorHandle()?.getSelection() ?? { start: caretPos(), end: selEndPos() },
    applyDraftWithCaret,
    focusEditor: () => params.getEditorHandle()?.focus(),
    dismissCurrentTrigger: () => setPaletteDismissedFor(params.draft()),
    clearDismissed: () => setPaletteDismissedFor(undefined),
    onBeforeTrigger: () => params.setPlusMenuOpen(false),
  });

  // Clear Context Tray refs and inline mention tracking only when switching BOT or conversation session.
  let lastScopeKey = untrack(() => `${params.botId()}:${params.sessionId() ?? ''}`);
  createEffect(
    () => `${params.botId()}:${params.sessionId() ?? ''}`,
    (scopeKey) => {
      if (projectDraft || scopeKey === lastScopeKey) return;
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

  const executorSkills = createHostQuery<ExecutorSkillsPayload>(
    'skills.listForExecutor',
    () => (params.botId() ? { executor: { kind: 'bot', id: params.botId() } } : undefined),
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
    () => new Map(params.stagedAttachments().map((att) => [att.id, { name: att.name, mimeType: att.mimeType }])),
  );

  const stagedAttachmentCandidates = createMemo<MentionCandidate[]>(() =>
    params.stagedAttachments().map((att) => ({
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
    () =>
      params
        .stagedAttachments()
        .map((att) => att.id)
        .join('\u0000'),
    () => {
      const tracked = untrack(trackedMentions);
      if (!tracked.some((item) => item.kind === 'attachment')) return;
      const validIds = new Set(untrack(() => params.stagedAttachments()).map((att) => att.id));
      const pruned = pruneTrackedAttachmentMentions(
        untrack(() => params.draft()),
        tracked,
        validIds,
      );
      if (pruned.changed) {
        lastDraftSeen = pruned.text;
        setTrackedMentions(pruned.tracked);
        params.setDraft(pruned.text);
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
    const plusWrapRef = params.getPlusWrapEl();
    if (params.plusMenuOpen() && plusWrapRef && !plusWrapRef.contains(target)) {
      params.setPlusMenuOpen(false);
    }
    const composerAnchorRef = params.getComposerAnchorEl();
    if (syntheticSlashOpen() && composerAnchorRef && !composerAnchorRef.contains(target)) {
      setSyntheticSlashOpen(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;
    if (params.plusMenuOpen() && event.key === 'Escape') {
      event.preventDefault();
      params.setPlusMenuOpen(false);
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

  function insertTextAtCursor(snippet: string) {
    const clean = snippet.trim();
    if (!clean) return;
    const current = params.draft();
    const sel = params.getEditorHandle()?.getSelection() ?? { start: current.length, end: current.length };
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

  function insertAttachmentReference(att: AttachmentMeta) {
    const current = params.draft();
    const sel = params.getEditorHandle()?.getSelection() ?? { start: caretPos(), end: selEndPos() };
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
      const removed = removeTriggerRange(params.draft(), trackedMentions(), { start: active.start, end: active.end });
      applyDraftWithCaret(removed.text, removed.tracked, removed.caret);
    } else {
      queueMicrotask(() => params.getEditorHandle()?.focus());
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
      params.draft(),
      trackedMentions(),
      { start: active.start, end: active.end },
      { kind: item.kind, id: item.id, label: item.label },
    );
    applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
  }

  params.composerHandleRef?.({
    insertMention: (ref) => {
      if (params.disabled()) return;
      const sel = params.getEditorHandle()?.getSelection() ?? { start: caretPos(), end: selEndPos() };
      const ins = applyExternalMentionToDraft(params.draft(), trackedMentions(), sel.start, sel.end, ref);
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

  function buildPayload(draftText = params.draft(), tracked = trackedMentions(), tray = trayContextRefs()) {
    const { wireText, contextRefs } = serializeDraftToWire(draftText, tracked, tray);
    return {
      combined: [wireText, ...params.pastes().map((item) => item.text)].filter(Boolean).join('\n\n'),
      attachmentIds: params.stagedAttachments().map((item) => item.id),
      contextRefs,
    };
  }

  return {
    paletteIndex,
    setPaletteIndex,
    setPaletteDismissedFor,
    syntheticSlashOpen,
    setSyntheticSlashOpen,
    caretPos,
    setCaretPos,
    selEndPos,
    setSelEndPos,
    trackedMentions,
    setTrackedMentions,
    trayContextRefs,
    setTrayContextRefs,
    mentionCategory,
    setMentionCategory,
    drillDir,
    setDrillDir,
    catalogData,
    catalogLoading,
    trigger,
    triggerActions,
    availableSlashSkills,
    slashItems,
    slashSkillItems,
    attachmentMetaById,
    mentionItems,
    paletteCount,
    markDraftSeen,
    applyDraftWithCaret,
    insertTextAtCursor,
    insertAttachmentReference,
    selectSlashSkill,
    selectMentionCandidate,
    stepBackDir,
    buildPayload,
  };
}
