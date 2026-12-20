import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyMobileTextChangeWithAtomicMentions,
  detectComposerTrigger,
  filterSlashCommands,
  filterSlashSkills,
  insertTrackedMention,
  insertTriggerAtCaret,
  normalizeSlashSkillToken,
  parseSlashInvocation,
  parseSlashSkillInvocation,
  pruneTrackedAttachmentMentions,
  rankMentionCandidates,
  reconcileTrackedDraftEdit,
  removeBareTriggerAtCaret,
  removeTriggerRange,
  serializeDraftToWire,
  splitDraftDisplaySegments,
  type ComposerTrigger,
  type DraftDisplaySegment,
  type MentionCandidate,
  type MentionFilterCategory,
  type RankedMentionCandidate,
  type SlashCommandSpec,
  type SlashSkillItem,
  type StructuredContextRef,
  type TrackedDraftMention,
  type TrayContextRef,
} from '@tidehand/composer-kit';

export interface MentionCatalogPayload {
  hasWorkspace: boolean;
  truncatedFiles: boolean;
  items: MentionCandidate[];
}

const CATALOG_TTL_MS = 60_000;
const mobileCatalogCache = new Map<string, { fetchedAt: number; data: MentionCatalogPayload }>();
const mobileRecencyMap: Record<string, number> = {};

/** Records mention usage in memory for instant frecency boosting across the mobile session. */
export function recordMobileMentionUsage(kind: string, id: string): Record<string, number> {
  mobileRecencyMap[`${kind}:${id}`] = Date.now();
  return { ...mobileRecencyMap };
}

/** Clears cached mention catalogs (used when switching hosts or in unit tests). */
export function clearMobileMentionCatalogCache(): void {
  mobileCatalogCache.clear();
}

export interface MobileStagedAttachmentRef {
  id: string;
  name: string;
  mimeType?: string;
  kind?: 'image' | 'file';
  size?: number;
}

export interface UseMobileComposerKitParams {
  hostId?: string;
  botId?: string;
  groupChatId?: string;
  projectId?: string;
  isGroupChat: boolean;
  draft: string;
  setDraft: (value: string) => void;
  fallbackItems?: readonly MentionCandidate[];
  stagedAttachments?: readonly MobileStagedAttachmentRef[];
  fetchCatalog: (params: {
    botId?: string;
    groupChatId?: string;
    projectId?: string;
    query?: string;
    fileLimit?: number;
  }) => Promise<MentionCatalogPayload>;
}

export interface MobileComposerKitState {
  trigger: ComposerTrigger | undefined;
  syntheticSlashOpen: boolean;
  category: MentionFilterCategory;
  setCategory: (cat: MentionFilterCategory) => void;
  drillDir: string | undefined;
  setDrillDir: (dir: string | undefined) => void;
  stepBackDir: () => void;
  loading: boolean;
  hasWorkspace: boolean;
  mentionItems: RankedMentionCandidate[];
  slashItems: SlashCommandSpec[];
  slashSkills: SlashSkillItem[];
  trackedMentions: TrackedDraftMention[];
  trayContextRefs: TrayContextRef[];
  draftSegments: DraftDisplaySegment[];
  selection: { start: number; end: number };
  onSelectionChange: (start: number, end: number) => void;
  onChangeText: (nextText: string) => void;
  /** Idempotent `@` insertion/toggle (replaces legacy duplicate-inserting behavior). */
  insertAtTrigger: () => void;
  toggleMentionTrigger: () => { opened: boolean };
  toggleSlashTrigger: () => { opened: boolean; synthetic: boolean };
  openMentionTrigger: () => { opened: boolean };
  openSlashTrigger: () => { opened: boolean; synthetic: boolean };
  switchPaletteMode: (mode: 'mention' | 'slash') => { opened: boolean; synthetic: boolean };
  insertAttachmentRef: (att: MobileStagedAttachmentRef) => void;
  selectMention: (item: MentionCandidate) => void;
  selectSlashSkill: (skill: SlashSkillItem) => void;
  removeTrayRef: (kind: 'file' | 'dir' | 'skill', id: string) => void;
  dismissPalette: () => void;
  clearComposerState: () => void;
  restoreComposerState: (nextDraft: string, mentions: TrackedDraftMention[], trayRefs: TrayContextRef[]) => void;
  serializeForSend: () => {
    wireText: string;
    contextRefs: StructuredContextRef[];
    slashInvocation: ReturnType<typeof parseSlashInvocation>;
  };
}

/**
 * Shared mobile composer controller backed by `@tidehand/composer-kit`.
 * Provides 100% parity with Desktop for `@` (7 entity kinds), full-width `＠`,
 * `/` & `、` commands, 60s cached mention catalog, directory drill-down,
 * top Context Tray (`@file`/`@dir`), and 2-step atomic Backspace deletion.
 */
export function useMobileComposerKit(params: UseMobileComposerKitParams): MobileComposerKitState {
  const {
    hostId,
    botId,
    groupChatId,
    projectId,
    isGroupChat,
    draft,
    setDraft,
    fallbackItems,
    stagedAttachments,
    fetchCatalog,
  } = params;

  const [selection, setSelection] = useState<{ start: number; end: number }>({
    start: draft.length,
    end: draft.length,
  });
  const [trackedMentions, setTrackedMentions] = useState<TrackedDraftMention[]>([]);
  const [trayContextRefs, setTrayContextRefs] = useState<TrayContextRef[]>([]);
  const [category, setCategory] = useState<MentionFilterCategory>('all');
  const [drillDir, setDrillDir] = useState<string | undefined>(undefined);
  const [dismissedKey, setDismissedKey] = useState<string | undefined>(undefined);
  const [syntheticSlashOpen, setSyntheticSlashOpen] = useState(false);
  const [catalogData, setCatalogData] = useState<MentionCatalogPayload | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [recency, setRecency] = useState<Record<string, number>>(() => ({ ...mobileRecencyMap }));

  const prevDraftRef = useRef(draft);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const lastAutoAtRef = useRef<{ text: string; start: number } | undefined>(undefined);

  // Reset tracked mentions and tray when draft is cleared externally (e.g., after sending or switching chats).
  useEffect(() => {
    if (!draft) {
      if (trackedMentions.length > 0) setTrackedMentions([]);
      setSyntheticSlashOpen(false);
      lastAutoAtRef.current = undefined;
      setSelection((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
    }
    prevDraftRef.current = draft;
  }, [draft, trackedMentions.length]);

  // Reset transient palette state when switching entity/host.
  useEffect(() => {
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setCategory('all');
    setDrillDir(undefined);
    setDismissedKey(undefined);
    setSyntheticSlashOpen(false);
    lastAutoAtRef.current = undefined;
    setCatalogData(undefined);
  }, [hostId, botId, groupChatId]);

  const rawTrigger = useMemo(() => {
    const items = catalogData?.items ?? fallbackItems ?? [];
    const candidateNames = items.filter((i) => i.kind === 'bot' || i.kind === 'flow').map((i) => i.label);
    return detectComposerTrigger(draft, selection.start, selection.end, {
      allowSlash: true,
      allowDunhaoSlash: true,
      trackedSpans: trackedMentions,
      candidateNames,
    });
  }, [draft, selection.start, selection.end, trackedMentions, catalogData, fallbackItems]);

  const typedTrigger = useMemo(() => {
    if (!rawTrigger) return undefined;
    const key = `${rawTrigger.mode}:${rawTrigger.start}:${rawTrigger.query}`;
    if (dismissedKey === key) return undefined;
    return rawTrigger;
  }, [rawTrigger, dismissedKey]);

  const trigger = useMemo<ComposerTrigger | undefined>(() => {
    if (syntheticSlashOpen) return { mode: 'slash', query: '', start: 0, end: 0 };
    return typedTrigger;
  }, [typedTrigger, syntheticSlashOpen]);

  useEffect(() => {
    if (!rawTrigger) {
      setDismissedKey(undefined);
      return;
    }
    const key = `${rawTrigger.mode}:${rawTrigger.start}:${rawTrigger.query}`;
    if (dismissedKey && dismissedKey !== key) {
      setDismissedKey(undefined);
    }
  }, [rawTrigger, dismissedKey]);

  useEffect(() => {
    if (trigger?.mode !== 'mention') {
      setDrillDir(undefined);
      setCategory('all');
    }
  }, [trigger?.mode]);

  // Fetch mention catalog with 60s TTL cache + debounced server fallback when workspace files are truncated.
  // Also prefetch on `/` triggers so active global and workspace skills appear in the slash palette.
  useEffect(() => {
    if (trigger?.mode !== 'mention' && trigger?.mode !== 'slash') return;
    const baseScope = isGroupChat ? `group:${groupChatId ?? ''}` : `bot:${botId ?? ''}`;
    const scopeKey = `${hostId ?? 'local'}:${baseScope}${projectId ? `:project:${projectId}` : ''}`;
    const cached = mobileCatalogCache.get(scopeKey);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < CATALOG_TTL_MS) {
      setCatalogData(cached.data);
      if (trigger.mode !== 'mention' || !cached.data.truncatedFiles || !trigger.query.trim()) return;
    }

    let cancelled = false;
    const query = trigger.mode === 'mention' && cached?.data.truncatedFiles ? trigger.query.trim() : '';
    const delay = query ? 200 : 0;
    const timer = setTimeout(() => {
      setLoading(true);
      void fetchCatalog({
        ...(botId ? { botId } : {}),
        ...(groupChatId ? { groupChatId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(query ? { query } : {}),
        fileLimit: 600,
      })
        .then((res) => {
          if (cancelled) return;
          if (!query) mobileCatalogCache.set(scopeKey, { fetchedAt: Date.now(), data: res });
          setCatalogData(res);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trigger, hostId, botId, groupChatId, projectId, isGroupChat, fetchCatalog]);

  const stagedAttachmentCandidates = useMemo<MentionCandidate[]>(
    () =>
      (stagedAttachments ?? []).map((att) => ({
        kind: 'attachment',
        id: att.id,
        label: att.name,
        ...(att.size !== undefined ? { size: att.size } : {}),
        ...(att.mimeType ? { mimeType: att.mimeType } : {}),
        ...(att.kind ? { attachmentKind: att.kind } : {}),
      })),
    [stagedAttachments],
  );

  // Prune orphaned inline `@attachment` spans when a staged attachment is removed.
  const stagedAttachmentIdsKey = useMemo(
    () => (stagedAttachments ?? []).map((a) => a.id).join('\u0000'),
    [stagedAttachments],
  );
  useEffect(() => {
    if (!trackedMentions.some((m) => m.kind === 'attachment')) return;
    const valid = new Set((stagedAttachments ?? []).map((a) => a.id));
    const pruned = pruneTrackedAttachmentMentions(draft, trackedMentions, valid);
    if (pruned.changed) {
      prevDraftRef.current = pruned.text;
      setTrackedMentions(pruned.tracked);
      setDraft(pruned.text);
      setSelection((prev) => ({
        start: Math.min(prev.start, pruned.text.length),
        end: Math.min(prev.end, pruned.text.length),
      }));
    }
  }, [stagedAttachmentIdsKey, stagedAttachments, draft, trackedMentions, setDraft]);

  const mentionItems = useMemo<RankedMentionCandidate[]>(() => {
    if (trigger?.mode !== 'mention') return [];
    const baseItems = catalogData?.items?.length ? catalogData.items : (fallbackItems ?? []);
    const items = stagedAttachmentCandidates.length > 0 ? [...stagedAttachmentCandidates, ...baseItems] : baseItems;
    return rankMentionCandidates(items, trigger.query, {
      category,
      isGroupChat,
      recencyMap: recency,
      directoryPrefix: drillDir,
      limit: 14,
    });
  }, [trigger, catalogData, fallbackItems, stagedAttachmentCandidates, category, isGroupChat, recency, drillDir]);

  const slashItems = useMemo<SlashCommandSpec[]>(() => {
    if (trigger?.mode !== 'slash') return [];
    return filterSlashCommands(trigger.query, { platform: 'mobile', isGroupChat });
  }, [trigger, isGroupChat]);

  const availableSlashSkills = useMemo<SlashSkillItem[]>(() => {
    if (isGroupChat) return [];
    const items = catalogData?.items?.length ? catalogData.items : (fallbackItems ?? []);
    const out: SlashSkillItem[] = [];
    for (const item of items) {
      if (item.kind !== 'skill') continue;
      const slug = normalizeSlashSkillToken(item.label);
      if (!slug) continue;
      out.push({
        id: item.id,
        slug,
        name: item.label,
        ...(item.subtitle ? { description: item.subtitle } : {}),
        ...(item.id.startsWith('ws:') ? { origin: 'workspace' as const } : {}),
      });
    }
    return out;
  }, [catalogData, fallbackItems, isGroupChat]);

  const slashSkills = useMemo<SlashSkillItem[]>(() => {
    if (trigger?.mode !== 'slash' || isGroupChat) return [];
    return filterSlashSkills(availableSlashSkills, trigger.query);
  }, [trigger, availableSlashSkills, isGroupChat]);

  const draftSegments = useMemo<DraftDisplaySegment[]>(
    () => splitDraftDisplaySegments(draft, trackedMentions),
    [draft, trackedMentions],
  );

  const onSelectionChange = useCallback((start: number, end: number) => {
    setSelection((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  const onChangeText = useCallback(
    (nextText: string) => {
      if (syntheticSlashOpen) setSyntheticSlashOpen(false);
      const prevText = prevDraftRef.current;
      const prevSel = selectionRef.current;
      const result = applyMobileTextChangeWithAtomicMentions(prevText, nextText, trackedMentions, prevSel);
      prevDraftRef.current = result.text;
      setTrackedMentions(result.tracked);
      setDraft(result.text);
      const inferredPos = Math.max(
        0,
        Math.min(result.text.length, prevSel.start + (result.text.length - prevText.length)),
      );
      const nextSel = result.selection ?? { start: inferredPos, end: inferredPos };
      setSelection(nextSel);
    },
    [syntheticSlashOpen, trackedMentions, setDraft],
  );

  const toggleMentionTrigger = useCallback(
    (options?: { forceOpen?: boolean }): { opened: boolean } => {
      setSyntheticSlashOpen(false);
      if (typedTrigger?.mode === 'mention') {
        if (options?.forceOpen) {
          setDismissedKey(undefined);
          return { opened: true };
        }
        if (typedTrigger.query === '') {
          const rec = lastAutoAtRef.current;
          const hadLeadSpace = Boolean(rec && rec.text === draft && rec.start === typedTrigger.start);
          const cleaned = removeBareTriggerAtCaret(draft, trackedMentions, typedTrigger, { hadLeadSpace });
          lastAutoAtRef.current = undefined;
          prevDraftRef.current = cleaned.text;
          setDismissedKey(undefined);
          setTrackedMentions(cleaned.tracked);
          setDraft(cleaned.text);
          setSelection({ start: cleaned.caret, end: cleaned.caret });
        } else {
          setDismissedKey(`${typedTrigger.mode}:${typedTrigger.start}:${typedTrigger.query}`);
        }
        return { opened: false };
      }

      let baseText = draft;
      let baseTracked = trackedMentions;
      let sel = selectionRef.current;
      if (typedTrigger?.mode === 'slash' && typedTrigger.query === '') {
        const cleaned = removeBareTriggerAtCaret(baseText, baseTracked, typedTrigger);
        baseText = cleaned.text;
        baseTracked = cleaned.tracked;
        sel = { start: cleaned.caret, end: cleaned.caret };
      }

      const inserted = insertTriggerAtCaret(baseText, baseTracked, sel, '@');
      if (inserted.inserted) {
        lastAutoAtRef.current = inserted.addedLeadSpace
          ? { text: inserted.text, start: inserted.caret - 1 }
          : undefined;
      }
      prevDraftRef.current = inserted.text;
      setDismissedKey(undefined);
      setTrackedMentions(inserted.tracked);
      setDraft(inserted.text);
      setSelection({ start: inserted.caret, end: inserted.caret });
      return { opened: true };
    },
    [draft, trackedMentions, typedTrigger, setDraft],
  );

  const openMentionTrigger = useCallback(() => toggleMentionTrigger({ forceOpen: true }), [toggleMentionTrigger]);

  const insertAtTrigger = useCallback(() => {
    toggleMentionTrigger();
  }, [toggleMentionTrigger]);

  const toggleSlashTrigger = useCallback(
    (options?: { forceOpen?: boolean }): { opened: boolean; synthetic: boolean } => {
      if (syntheticSlashOpen) {
        if (options?.forceOpen) return { opened: true, synthetic: true };
        setSyntheticSlashOpen(false);
        return { opened: false, synthetic: false };
      }
      if (typedTrigger?.mode === 'slash') {
        if (options?.forceOpen) {
          setDismissedKey(undefined);
          return { opened: true, synthetic: false };
        }
        if (typedTrigger.query === '') {
          const cleaned = removeBareTriggerAtCaret(draft, trackedMentions, typedTrigger);
          prevDraftRef.current = cleaned.text;
          setDismissedKey(undefined);
          setTrackedMentions(cleaned.tracked);
          setDraft(cleaned.text);
          setSelection({ start: cleaned.caret, end: cleaned.caret });
        } else {
          setDismissedKey(`${typedTrigger.mode}:${typedTrigger.start}:${typedTrigger.query}`);
        }
        return { opened: false, synthetic: false };
      }

      let baseText = draft;
      let baseTracked = trackedMentions;
      let nextCaret = selectionRef.current.end;
      let dismissedActiveMention = false;
      if (typedTrigger?.mode === 'mention') {
        if (typedTrigger.query === '') {
          const rec = lastAutoAtRef.current;
          const hadLeadSpace = Boolean(rec && rec.text === baseText && rec.start === typedTrigger.start);
          const cleaned = removeBareTriggerAtCaret(baseText, baseTracked, typedTrigger, { hadLeadSpace });
          lastAutoAtRef.current = undefined;
          baseText = cleaned.text;
          baseTracked = cleaned.tracked;
          nextCaret = cleaned.caret;
        } else {
          setDismissedKey(`${typedTrigger.mode}:${typedTrigger.start}:${typedTrigger.query}`);
          dismissedActiveMention = true;
        }
      }

      if (!baseText.trim()) {
        setDismissedKey(undefined);
        const inserted = insertTriggerAtCaret('', [], { start: 0, end: 0 }, '/');
        prevDraftRef.current = inserted.text;
        setTrackedMentions(inserted.tracked);
        setDraft(inserted.text);
        setSelection({ start: inserted.caret, end: inserted.caret });
        return { opened: true, synthetic: false };
      }

      // If the draft already matches a native slash trigger (e.g. `/` or `/co` dismissed via ×),
      // re-open that native slash palette instead of stacking synthetic slash on top.
      if (!dismissedActiveMention) {
        const nativeSlash = detectComposerTrigger(baseText, nextCaret, nextCaret, {
          allowSlash: true,
          allowDunhaoSlash: true,
          trackedSpans: baseTracked,
        });
        if (nativeSlash?.mode === 'slash') {
          setDismissedKey(undefined);
          if (baseText !== draft) {
            prevDraftRef.current = baseText;
            setTrackedMentions(baseTracked);
            setDraft(baseText);
            setSelection({ start: nextCaret, end: nextCaret });
          }
          return { opened: true, synthetic: false };
        }
        setDismissedKey(undefined);
      }

      if (baseText !== draft) {
        prevDraftRef.current = baseText;
        setTrackedMentions(baseTracked);
        setDraft(baseText);
        setSelection({ start: nextCaret, end: nextCaret });
      }
      setSyntheticSlashOpen(true);
      return { opened: true, synthetic: true };
    },
    [draft, trackedMentions, typedTrigger, syntheticSlashOpen, setDraft],
  );

  const openSlashTrigger = useCallback(() => toggleSlashTrigger({ forceOpen: true }), [toggleSlashTrigger]);

  const switchPaletteMode = useCallback(
    (mode: 'mention' | 'slash'): { opened: boolean; synthetic: boolean } => {
      if (mode === 'mention') {
        const res = openMentionTrigger();
        return { opened: res.opened, synthetic: false };
      }
      return openSlashTrigger();
    },
    [openMentionTrigger, openSlashTrigger],
  );

  const stepBackDir = useCallback(() => {
    setDrillDir((cur) => {
      if (!cur) return undefined;
      const idx = cur.lastIndexOf('/');
      return idx > 0 ? cur.slice(0, idx) : undefined;
    });
  }, []);

  const insertAttachmentRef = useCallback(
    (att: MobileStagedAttachmentRef) => {
      const pos = Math.max(0, Math.min(selectionRef.current.start, draft.length));
      const end = Math.max(pos, Math.min(selectionRef.current.end, draft.length));
      const before = draft.slice(0, pos);
      const after = draft.slice(end);
      const needLeadSpace = before.length > 0 && !/[\s\n([{"'（【「]$/.test(before);
      const prefixDraft = needLeadSpace ? `${before} ${after}` : `${before}${after}`;
      const insertOffset = needLeadSpace ? pos + 1 : pos;
      const baseTracked = reconcileTrackedDraftEdit(draft, prefixDraft, trackedMentions, { start: pos, end });
      const inserted = insertTrackedMention(
        prefixDraft,
        baseTracked,
        { start: insertOffset, end: insertOffset },
        { kind: 'attachment', id: att.id, label: att.name },
      );
      prevDraftRef.current = inserted.text;
      setDismissedKey(undefined);
      setTrackedMentions(inserted.tracked);
      setDraft(inserted.text);
      setSelection({ start: inserted.caret, end: inserted.caret });
    },
    [draft, trackedMentions, setDraft],
  );

  const selectMention = useCallback(
    (item: MentionCandidate) => {
      if (typedTrigger?.mode !== 'mention') return;
      setSyntheticSlashOpen(false);
      lastAutoAtRef.current = undefined;
      setRecency(recordMobileMentionUsage(item.kind, item.id));
      setDismissedKey(undefined);
      setDrillDir(undefined);

      // Pure inline model: insert every picked mention (`file`, `dir`, `attachment`, `bot`,
      // `all`, `skill`, `flow`, `session`) inline at the caret so reference relationships stay clear.
      const inserted = insertTrackedMention(
        draft,
        trackedMentions,
        { start: typedTrigger.start, end: typedTrigger.end },
        { kind: item.kind, id: item.id, label: item.label },
      );
      prevDraftRef.current = inserted.text;
      setTrackedMentions(inserted.tracked);
      setDraft(inserted.text);
      setSelection({ start: inserted.caret, end: inserted.caret });
    },
    [typedTrigger, draft, trackedMentions, setDraft],
  );

  const selectSlashSkill = useCallback(
    (skill: SlashSkillItem) => {
      const wasSynthetic = syntheticSlashOpen;
      if (!wasSynthetic && typedTrigger?.mode !== 'slash') return;
      setSyntheticSlashOpen(false);
      setRecency(recordMobileMentionUsage('skill', skill.id));
      setDismissedKey(undefined);
      setTrayContextRefs((prev) => {
        if (prev.some((entry) => entry.kind === 'skill' && entry.id === skill.id)) return prev;
        return [
          ...prev,
          {
            kind: 'skill',
            id: skill.id,
            label: skill.name,
            ...(skill.description ? { subtitle: skill.description } : {}),
          },
        ];
      });
      if (!wasSynthetic && typedTrigger?.mode === 'slash') {
        const removed = removeTriggerRange(draft, trackedMentions, {
          start: typedTrigger.start,
          end: typedTrigger.end,
        });
        prevDraftRef.current = removed.text;
        setTrackedMentions(removed.tracked);
        setDraft(removed.text);
        setSelection({ start: removed.caret, end: removed.caret });
      }
    },
    [syntheticSlashOpen, typedTrigger, draft, trackedMentions, setDraft],
  );

  const removeTrayRef = useCallback((kind: 'file' | 'dir' | 'skill', id: string) => {
    setTrayContextRefs((prev) => prev.filter((item) => !(item.kind === kind && item.id === id)));
  }, []);

  const dismissPalette = useCallback(() => {
    if (syntheticSlashOpen) {
      setSyntheticSlashOpen(false);
      return;
    }
    if (!typedTrigger) return;
    setDismissedKey(`${typedTrigger.mode}:${typedTrigger.start}:${typedTrigger.query}`);
  }, [syntheticSlashOpen, typedTrigger]);

  const clearComposerState = useCallback(() => {
    prevDraftRef.current = '';
    lastAutoAtRef.current = undefined;
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setDrillDir(undefined);
    setDismissedKey(undefined);
    setSyntheticSlashOpen(false);
    setSelection({ start: 0, end: 0 });
  }, []);

  const restoreComposerState = useCallback(
    (nextDraft: string, mentions: TrackedDraftMention[], trayRefs: TrayContextRef[]) => {
      prevDraftRef.current = nextDraft;
      lastAutoAtRef.current = undefined;
      setSyntheticSlashOpen(false);
      setTrackedMentions(mentions);
      setTrayContextRefs(trayRefs);
      setDrillDir(undefined);
      setDismissedKey(undefined);
      setDraft(nextDraft);
      setSelection({ start: nextDraft.length, end: nextDraft.length });
    },
    [setDraft],
  );

  const serializeForSend = useCallback(() => {
    const trimmed = draft.trim();
    const slashInvocation = trayContextRefs.length === 0 ? parseSlashInvocation(trimmed, { isGroupChat }) : undefined;
    if (!slashInvocation && !isGroupChat && trimmed.startsWith('/')) {
      const parsedSkill = parseSlashSkillInvocation(draft, availableSlashSkills, { isGroupChat: false });
      if (parsedSkill) {
        const nextTray: TrayContextRef[] = trayContextRefs.some(
          (entry) => entry.kind === 'skill' && entry.id === parsedSkill.skill.id,
        )
          ? trayContextRefs
          : [
              ...trayContextRefs,
              {
                kind: 'skill',
                id: parsedSkill.skill.id,
                label: parsedSkill.skill.name,
              },
            ];
        const stripped = removeTriggerRange(draft, trackedMentions, { start: 0, end: parsedSkill.prefixEnd });
        const serializedSkill = serializeDraftToWire(stripped.text, stripped.tracked, nextTray);
        return {
          wireText: serializedSkill.wireText || `Use the "${parsedSkill.skill.name}" skill for this request.`,
          contextRefs: serializedSkill.contextRefs,
          slashInvocation: undefined,
        };
      }
    }
    const serialized = serializeDraftToWire(draft, trackedMentions, trayContextRefs);
    return {
      wireText: serialized.wireText,
      contextRefs: serialized.contextRefs,
      slashInvocation,
    };
  }, [draft, trackedMentions, trayContextRefs, isGroupChat, availableSlashSkills]);

  return {
    trigger,
    syntheticSlashOpen,
    category,
    setCategory,
    drillDir,
    setDrillDir,
    stepBackDir,
    loading,
    hasWorkspace: (catalogData?.hasWorkspace ?? false) || stagedAttachmentCandidates.length > 0,
    mentionItems,
    slashItems,
    slashSkills,
    trackedMentions,
    trayContextRefs,
    draftSegments,
    selection,
    onSelectionChange,
    onChangeText,
    insertAtTrigger,
    toggleMentionTrigger,
    toggleSlashTrigger,
    openMentionTrigger,
    openSlashTrigger,
    switchPaletteMode,
    insertAttachmentRef,
    selectMention,
    selectSlashSkill,
    removeTrayRef,
    dismissPalette,
    clearComposerState,
    restoreComposerState,
    serializeForSend,
  };
}
